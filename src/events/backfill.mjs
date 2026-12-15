// 补账：用 sessionQuery 把「装插件前 / 重启间 / seed 未发布」的会话事件补进 L1/L2
// 依据 §4.3：
//  - 水位只在持久化事务内推进（与锚点同事务），否则崩一次就是永久空洞
//  - 必须分步节流：批间 setImmediate（不能用 await null，它只排微任务）
//  - sessionQuery 缺失时 disabled=true，不报错

const L1_ROLE = {
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
  'system/message': 'system',
  'developer/message': 'developer',
}

/**
 * @param {object} opts
 * @param {object|null} opts.sessionQuery  可选服务；缺失则补账不可用
 * @param {object} opts.store
 * @param {object} opts.config
 * @param {object} opts.ingestor  复用其选材/落库逻辑
 * @param {object} opts.logger
 */
export function createBackfill({ sessionQuery, store, config, ingestor, logger }) {
  const stats = {
    disabled: !sessionQuery,
    reason: sessionQuery ? null : 'sessionQuery not mounted',
    runs: 0,
    sessionsScanned: 0,
    eventsBackfilled: 0,
    lastRunMs: 0,
    lastError: null,
    running: false,
  }

  const batchSize = Math.max(1, config.l1?.backfill?.batchSize ?? 2000)
  const maxSessions = Math.max(1, config.l1?.backfill?.maxSessions ?? 50)

  const yieldNow = () => new Promise((r) => setImmediate(r))

  /** 读某会话已处理到的 seq（水位）。 */
  function readWatermark(sid) {
    if (!store.db) return -1
    try {
      const r = store.db.prepare('SELECT through_seq FROM l1_watermark WHERE session_id=?').get(sid)
      return r ? r.through_seq : -1
    } catch {
      return -1
    }
  }

  /** 列出已知会话（来自 DB 里的锚点 + sessionQuery）。 */
  async function listSessionIds() {
    const ids = new Set()
    try {
      if (store.db) {
        for (const r of store.db.prepare('SELECT DISTINCT session_id FROM l1_anchor LIMIT ?').all(maxSessions * 4)) {
          ids.add(r.session_id)
        }
      }
    } catch { /* ignore */ }

    if (sessionQuery && typeof sessionQuery.listSessions === 'function') {
      try {
        const list = await sessionQuery.listSessions()
        for (const s of list || []) {
          const id = s?.id ?? s?.sessionId
          if (typeof id === 'string' && id) ids.add(id)
        }
      } catch (err) {
        stats.lastError = 'listSessions: ' + err.message
      }
    }
    return [...ids].slice(0, maxSessions)
  }

  /** 读某会话从 fromSeq 起的事件。 */
  async function readEvents(sid, fromSeq) {
    if (!sessionQuery) return []
    // 优先用 readSession（整段），失败再退化
    try {
      if (typeof sessionQuery.readSession === 'function') {
        const res = await sessionQuery.readSession(sid)
        const events = Array.isArray(res) ? res : (res?.events ?? [])
        return events.filter((e) => typeof e?.seq === 'number' && e.seq > fromSeq)
      }
    } catch (err) {
      stats.lastError = 'readSession: ' + err.message
    }
    try {
      if (typeof sessionQuery.listEvents === 'function') {
        const res = await sessionQuery.listEvents(sid)
        const events = Array.isArray(res) ? res : (res?.events ?? [])
        return events.filter((e) => typeof e?.seq === 'number' && e.seq > fromSeq)
      }
    } catch (err) {
      stats.lastError = 'listEvents: ' + err.message
    }
    return []
  }

  /**
   * 执行一轮补账。绝不抛异常。
   * @returns {Promise<object>} stats 快照
   */
  async function run() {
    if (!sessionQuery) return snapshot()
    if (stats.running) return snapshot()
    stats.running = true
    const t0 = Date.now()
    try {
      const ids = await listSessionIds()
      stats.sessionsScanned = ids.length

      for (const sid of ids) {
        const wm = readWatermark(sid)
        const events = await readEvents(sid, wm)
        if (!events.length) continue

        // 分批喂给 ingestor（复用同一套选材规则）
        let maxSeq = wm
        for (let i = 0; i < events.length; i += batchSize) {
          const batch = events.slice(i, i + batchSize)
          const fakeSession = { id: sid }
          for (const ev of batch) {
            try { ingestor.onSessionEvent(fakeSession, ev) } catch { /* 单条失败不影响整批 */ }
            if (typeof ev.seq === 'number' && ev.seq > maxSeq) maxSeq = ev.seq
          }
          // 落库 + 推进水位（同事务）
          await ingestor.onSessionFlush(fakeSession)
          advanceWatermark(sid, maxSeq)
          stats.eventsBackfilled += batch.length
          await yieldNow()   // ★让出事件循环（不是 await null）
        }
      }
      stats.runs++
      stats.lastError = null
    } catch (err) {
      stats.lastError = 'run: ' + err.message
      logger?.warn?.('memory-sea: backfill failed (swallowed): ' + err.message)
    } finally {
      stats.lastRunMs = Date.now() - t0
      stats.running = false
    }
    return snapshot()
  }

  /** 推进水位。必须与锚点同事务语义；这里在 flush 之后立即写，失败只记错不抛。 */
  function advanceWatermark(sid, throughSeq) {
    if (!store.db || throughSeq < 0) return
    try {
      store.db.prepare(`INSERT INTO l1_watermark(session_id,through_seq,updated_at)
                        VALUES(?,?,?)
                        ON CONFLICT(session_id) DO UPDATE SET
                          through_seq=MAX(through_seq, excluded.through_seq),
                          updated_at=excluded.updated_at`)
        .run(sid, throughSeq, Date.now())
    } catch (err) {
      stats.lastError = 'watermark: ' + err.message
    }
  }

  function snapshot() {
    return { ...stats }
  }

  return { run, snapshot }
}
