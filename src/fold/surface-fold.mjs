/**
 * L4 原地折叠（surfaceFold）—— 只砍「无意义过程」，保留「人话 + 结论」
 *
 * 实测上下文构成（典型长会话，30 天）：
 *   用户原话      3.5%   ← 必须保留
 *   模型思考     71.1%   ← ★最大浪费，折
 *   模型正文      7.4%   ← 结论，必须保留
 *   工具返回      4.6%   ← 折
 *   工具调用参数 13.4%   ← 折
 *   ─────────────────
 *   可折叠 89.1% / 必保留 10.9%
 *
 * 模式：
 *   'reasoning'  只折 assistant/message 里的 reasoning 块（保留 text 结论）★推荐
 *   'process'    折 reasoning + tool/result（工具输出也压成一行）
 *   'whole-turn' 整轮换摘要（实测有害：input +32倍、output +3.5倍、事件 −46%，仅留作对照）
 *
 * 依赖 DSH 的 surface replacement：
 *   session.append(type, data, { surfaceOp: {op:'replace', startSeq, endSeq}, sourceEventSeqs })
 *
 * 实测约束：
 *   1. node 0 是 system prompt，只能被 system/message 覆盖 → 排除 system/developer
 *   2. sourceEventSeqs 必须含范围内全部 surface 节点
 *   3. tool/result 的替换只能重写**单个**节点
 *   4. 短内容不值得折（替换开销 > 节省）
 *   5. 50 天整轮折叠实测：input +32 倍、prompt +69%、事件 −46%
 */

const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const UNFOLDABLE_TYPES = new Set(['system/message', 'developer/message'])

const META_FOLDED = 'surfaceFold.folded.'
const META_COUNT = 'surfaceFold.count.'

/** 估算一个事件的字节量 */
function eventBytes(ev) {
  try {
    return JSON.stringify(ev.data ?? '').length
  } catch {
    return 0
  }
}

/** 提取 tool/result 的文本长度 */
function toolResultChars(ev) {
  try {
    const msg = ev.data?.message ?? ev.data
    const c = msg?.content
    if (!Array.isArray(c)) return 0
    return c.reduce((a, b) => a + String(b?.text || '').length, 0)
  } catch {
    return 0
  }
}

export function createSurfaceFold({ store, config, logger }) {
  const cfg = config.surfaceFold || {}
  const enabled = cfg.enabled !== false
  const mode = cfg.mode ?? 'reasoning'         // ★默认只折思考，保留结论
  const keepRecentTurns = cfg.keepRecentTurns ?? 3
  const minSavedBytes = cfg.minSavedBytes ?? 1500
  const maxFoldsPerTurn = cfg.maxFoldsPerTurn ?? 2
  const summaryMaxChars = cfg.summaryMaxChars ?? 200
  // 工具输出折叠：只折文本长度超过此值的（太短的不划算）
  const minToolResultChars = cfg.minToolResultChars ?? 600
  const minReasoningChars = cfg.minReasoningChars ?? 400
  // 压力触发：上下文达到 triggerTokens 才折叠
  const triggerTokens = cfg.triggerTokens ?? 100_000
  const triggerRatio = cfg.triggerRatio ?? 0
  const contextWindowTokens = cfg.contextWindowTokens ?? 307200
  const pressureThreshold = triggerTokens > 0
    ? triggerTokens
    : Math.floor(contextWindowTokens * triggerRatio)

  function metaGet(key) {
    try {
      const r = store.db.prepare('SELECT v FROM memory_meta WHERE k=?').get(key)
      return r ? r.v : null
    } catch { return null }
  }

  function metaSet(key, val) {
    try {
      store.db.prepare(`INSERT INTO memory_meta(k,v) VALUES(?,?)
                        ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run(key, String(val))
    } catch { /* 吞 */ }
  }

  function sanitize(sid) {
    return String(sid || '').replace(/[^a-zA-Z0-9_-]/g, '_')
  }

  function loadFolded(sid) {
    try {
      const raw = metaGet(META_FOLDED + sanitize(sid))
      return new Set(raw ? JSON.parse(raw) : [])
    } catch { return new Set() }
  }

  function saveFolded(sid, set) {
    try {
      const arr = [...set].slice(-800)
      metaSet(META_FOLDED + sanitize(sid), JSON.stringify(arr))
    } catch { /* 吞 */ }
  }

  function groupTurns(events) {
    const turns = []
    let cur = null
    for (const ev of events) {
      if (ev.type === 'turn/start') { cur = { start: ev.seq, end: null, events: [] }; turns.push(cur); continue }
      if (ev.type === 'turn/end') { if (cur) cur.end = ev.seq; cur = null; continue }
      if (cur) cur.events.push(ev)
    }
    return turns
  }

  /** 估算当前模型可见上下文 token */
  function currentContextTokens(session, own) {
    for (let i = own.length - 1; i >= 0; i--) {
      const ev = own[i]
      if (ev.type === 'assistant/message') {
        const u = ev.data?.usage
        if (u && (u.inputTokens !== undefined || u.cacheReadTokens !== undefined)) {
          return (u.inputTokens || 0) + (u.cacheReadTokens || 0)
        }
      }
    }
    try {
      let bytes = 0
      for (const ev of own) {
        if (!SURFACE_TYPES.has(ev.type)) continue
        if (ev.surfaceOp && ev.surfaceOp !== 'append') continue
        bytes += JSON.stringify(ev.data ?? '').length
      }
      return Math.floor(bytes / 2.5)
    } catch {
      return 0
    }
  }

  // ============ 模式 ①：折思考（reasoning），保留结论 ============

  /** 取 assistant/message 的 content 块数组（兼容 data.message.content 和 data.content） */
  function contentBlocks(ev) {
    const d = ev.data ?? {}
    const c = d.message?.content ?? d.content
    return Array.isArray(c) ? c : []
  }

  /** reasoning 块总字符数 */
  function reasoningChars(ev) {
    return contentBlocks(ev)
      .filter((b) => b && (b.type === 'reasoning' || b.type === 'thinking'))
      .reduce((a, b) => a + String(b.text || '').length, 0)
  }

  /**
   * 只把 reasoning/thinking 块换成一行占位，**保留 text 结论块和整条消息结构**。
   * 这是收益最大且最安全的折叠：模型仍能看到自己说过什么，只是看不到当时怎么想的。
   */
  function foldReasoning(session, candidates, folded, opts = {}) {
    const alsoTool = !!opts.alsoTool
    let done = 0
    let savedBytes = 0
    const reasons = []
    const minReasoningChars = cfg.minReasoningChars ?? 400

    for (const turn of candidates) {
      if (done >= maxFoldsPerTurn) break

      for (const ev of turn.events) {
        if (done >= maxFoldsPerTurn) break

        // --- 折 reasoning ---
        if (ev.type === 'assistant/message') {
          if (ev.surfaceOp && ev.surfaceOp !== 'append') continue
          if (folded.has(ev.seq)) continue
          const rc = reasoningChars(ev)
          if (rc < minReasoningChars) { if (rc > 0) reasons.push(`reasoning-short(${rc})`); continue }

          const blocks = contentBlocks(ev)
          const newBlocks = blocks.map((b) => {
            if (b && (b.type === 'reasoning' || b.type === 'thinking')) {
              return { type: 'text', text: `[思考过程已折叠: ${String(b.text || '').length} 字符]` }
            }
            return b
          })
          // ★保留原 data 结构，只换掉 content 所在的那一层
          //   实测坑：若同时保留 ...oldData 又塞 message.content，旧 content 仍在，净增
          const oldData = ev.data ?? {}
          const newData = oldData.message
            ? { ...oldData, message: { ...oldData.message, content: newBlocks } }
            : { ...oldData, content: newBlocks }
          const before = eventBytes(ev)
          const after = JSON.stringify(newData).length
          const net = before - after
          if (net < (cfg.minReasoningSavedBytes ?? 500)) { reasons.push(`reasoning-no-gain(${net})`); continue }

          try {
            session.append('assistant/message', newData, {
              surfaceOp: { op: 'replace', startSeq: ev.seq, endSeq: ev.seq },
              sourceEventSeqs: [ev.seq],
            })
            folded.add(ev.seq)
            done++
            savedBytes += net
            logger?.info?.(`[memory-sea] folded reasoning seq ${ev.seq}: ${rc} chars → placeholder (saved ${net}B)`)
          } catch (err) {
            reasons.push('reasoning-failed: ' + err.message.slice(0, 60))
            logger?.warn?.(`[memory-sea] fold reasoning failed: ${err.message}`)
          }
          continue
        }

        // --- 可选：同时折工具输出 ---
        if (alsoTool && ev.type === 'tool/result') {
          if (ev.surfaceOp && ev.surfaceOp !== 'append') continue
          if (folded.has(ev.seq)) continue
          const chars = toolResultChars(ev)
          if (chars < minToolResultChars) { reasons.push(`tool-short(${chars})`); continue }

          const oldMsg = ev.data?.message ?? ev.data
          const newData = {
            turn: ev.data?.turn ?? 0,
            step: ev.data?.step ?? 0,
            message: {
              role: 'tool',
              source: oldMsg?.source ?? { kind: 'tool' },
              toolCallId: oldMsg?.toolCallId ?? oldMsg?.source?.callId ?? '',
              content: [{ type: 'text', text: `[工具输出已折叠: 原 ${chars} 字符]` }],
              isError: false,
              id: 'fold_tool_' + ev.seq + '_' + Date.now().toString(36),
            },
          }
          const net = eventBytes(ev) - JSON.stringify(newData).length
          if (net < 200) { reasons.push(`tool-no-gain(${net})`); continue }
          try {
            session.append('tool/result', newData, {
              surfaceOp: { op: 'replace', startSeq: ev.seq, endSeq: ev.seq },
              sourceEventSeqs: [ev.seq],
            })
            folded.add(ev.seq)
            done++
            savedBytes += net
          } catch (err) {
            reasons.push('tool-failed: ' + err.message.slice(0, 60))
          }
        }
      }
    }
    return { folded: done, savedBytes, reasons }
  }

  // ============ 模式 ②：整轮摘要（默认不用） ============

  function foldableNodes(turn) {
    return turn.events.filter(
      (e) => SURFACE_TYPES.has(e.type) && !UNFOLDABLE_TYPES.has(e.type) && e.surfaceOp === 'append',
    )
  }

  function buildSummary(sid, turn) {
    try {
      const lo = turn.firstTs ?? 0
      const hi = turn.lastTs ?? Date.now() + 86400000
      let evs = []
      try {
        evs = store.db.prepare(`
          SELECT e.event_id, e.essence FROM event e
          WHERE e.event_ts >= ? AND e.event_ts <= ?
          ORDER BY e.event_ts
        `).all(lo, hi)
      } catch { /* 吞 */ }

      const date = turn.firstTs ? new Date(turn.firstTs).toISOString().slice(0, 10) : ''
      const evtIds = evs.map((e) => e.event_id)
      const fps = evtIds.length ? `｜${evtIds.map((x) => x.slice(0, 10)).join(',')}` : ''

      let body = ''
      if (evs.length) {
        const perEvent = Math.max(40, Math.floor(summaryMaxChars / evs.length))
        body = evs.map((e) => String(e.essence || '').replace(/\s+/g, ' ').trim().slice(0, perEvent)).filter(Boolean).join('；')
      } else {
        try {
          const rows = store.db.prepare(`
            SELECT role, text FROM l2_slice
            WHERE session_id = ? AND ts_start >= ? AND ts_start <= ?
            ORDER BY ts_start LIMIT 10
          `).all(sid, lo, hi)
          const userLine = rows.find((r) => r.role === 'user')?.text || ''
          body = userLine.replace(/\s+/g, ' ').trim().slice(0, summaryMaxChars)
        } catch { /* 吞 */ }
      }
      if (!body) body = '（本轮内容已归档）'
      return { text: `[已归档${date ? ' ' + date : ''}${fps}] ${body}`, evtIds }
    } catch {
      return { text: '[已归档] 本轮内容已收进长期记忆。', evtIds: [] }
    }
  }

  function foldWholeTurns(session, candidates, folded) {
    let done = 0
    let savedBytes = 0
    const reasons = []

    for (const turn of candidates) {
      if (done >= maxFoldsPerTurn) break
      const nodes = foldableNodes(turn)
      if (nodes.length < 2) { reasons.push('no-nodes'); continue }
      if (nodes.every((n) => folded.has(n.seq))) { reasons.push('already'); continue }

      const firstUser = turn.events.find((e) => e.type === 'user/message')
      const lastAny = turn.events[turn.events.length - 1]
      turn.firstTs = firstUser?.time ?? turn.events[0]?.time ?? 0
      turn.lastTs = lastAny?.time ?? turn.lastTs ?? Date.now()

      const saved = nodes.reduce((a, n) => a + eventBytes(n), 0)
      const summary = buildSummary(session.id, turn)
      const replacementBytes = summary.text.length + 120
      const net = saved - replacementBytes
      if (net < minSavedBytes) { reasons.push(`too-small(${net})`); continue }

      const startSeq = nodes[0].seq
      const endSeq = nodes[nodes.length - 1].seq
      try {
        session.append(
          'user/message',
          {
            id: 'fold_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
            role: 'user',
            content: [{ type: 'text', text: summary.text }],
            source: { kind: 'memory-sea:folded', foldedSeqs: nodes.map((n) => n.seq), eventIds: summary.evtIds },
          },
          {
            surfaceOp: { op: 'replace', startSeq, endSeq },
            sourceEventSeqs: nodes.map((n) => n.seq),
          },
        )
        for (const n of nodes) folded.add(n.seq)
        done++
        savedBytes += net
      } catch (err) {
        reasons.push('append-failed: ' + err.message.slice(0, 60))
      }
    }
    return { folded: done, savedBytes, reasons }
  }

  // ============ 主入口 ============

  function maybeFold(session) {
    if (!enabled) return { folded: 0, reason: 'disabled' }
    if (!session || typeof session.ownEvents !== 'function' || typeof session.append !== 'function') {
      return { folded: 0, reason: 'no-session-api' }
    }
    const sid = session.id
    if (!sid) return { folded: 0, reason: 'no-sid' }

    try {
      const own = session.ownEvents()

      const ctxTokens = currentContextTokens(session, own)
      if (pressureThreshold > 0 && ctxTokens < pressureThreshold) {
        return { folded: 0, reason: `pressure-low(${ctxTokens}/${pressureThreshold})`, ctxTokens }
      }

      const turns = groupTurns(own)
      const closed = turns.filter((t) => t.end !== null)
      if (closed.length <= keepRecentTurns) {
        return { folded: 0, reason: `too-few-turns(${closed.length})`, ctxTokens }
      }

      const candidates = closed.slice(0, closed.length - keepRecentTurns)
      const folded = loadFolded(sid)

      let result
      if (mode === 'whole-turn') result = foldWholeTurns(session, candidates, folded)
      else if (mode === 'process') result = foldReasoning(session, candidates, folded, { alsoTool: true })
      else result = foldReasoning(session, candidates, folded)

      if (result.folded) {
        saveFolded(sid, folded)
        const cnt = Number(metaGet(META_COUNT + sanitize(sid)) || 0) + result.folded
        metaSet(META_COUNT + sanitize(sid), cnt)
        logger?.info?.(`[memory-sea] surfaceFold(${mode}): pressure=${ctxTokens}/${pressureThreshold}, folded=${result.folded}, saved=${result.savedBytes}B`)
      }
      return {
        folded: result.folded,
        reason: result.reasons.join(',') || 'ok',
        ctxTokens,
        savedBytes: result.savedBytes,
        mode,
      }
    } catch (err) {
      logger?.warn?.('[memory-sea] maybeFold error: ' + err.message)
      return { folded: 0, reason: 'error: ' + err.message.slice(0, 80) }
    }
  }

  function snapshot() {
    return { enabled, mode, keepRecentTurns, minSavedBytes, minToolResultChars, triggerTokens, triggerRatio, contextWindowTokens, pressureThreshold }
  }

  return { maybeFold, snapshot }
}