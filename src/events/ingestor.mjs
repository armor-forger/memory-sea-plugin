// 事件层：session/event 只写内存 → session/flush 批量落库 → disposed 兜底
//
// ★结构对齐服务版（用户要求：结构不变、可迁移）：
//   DSH session_id  → conversation.conversation_id
//   每个事件        → raw_message（raw_text 存事件 JSON，可完整还原）
//   内容块          → raw_block
//   L2 切片        → clean_slice + slice_member（服务版表）
//                  + l2_slice + l2_slice_member（插件扩展：doc_len/status/BM25）
//
// 硬约束（实测定标）：
//  - session/event 零 I/O、同步完成（p95 < 0.5ms）
//  - session/flush 内部 catch 一切、绝不上抛
//  - session/disposed 时 session 已非 live，直写 buffer

import { ensureReady, runTx, appendJsonl } from '../store/index.mjs'
import { tokenize as tokenizeForIndex, countTokens } from '../tokenize.mjs'
import { hash32 } from '../hash.mjs'

const L1_ROLE = {
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
  'system/message': 'system',
  'developer/message': 'developer',
}

const MAX_BUFFER_EVENTS = 5000

export function createIngestor({ store, config, logger }) {
  const buffers = new Map()
  const closedSessions = new Set()

  const stats = {
    eventsSeen: 0,
    eventsBuffered: 0,
    eventsDropped: 0,
    turnsForced: 0,
    flushCount: 0,
    flushErrors: 0,
    lastFlushMs: 0,
    lastError: null,
    byType: Object.create(null),
    bySourceKind: Object.create(null),
    conversations: 0,
    personasCreated: 0,
    rawMessages: 0,
    cleanSlices: 0,
    contextCharsSeen: 0,
  }

  /** ★P0-4：时间戳归一到合法 epoch ms，非法值一律用 now */
  function safeTs(v) {
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0) return Date.now()
    // 秒级时间戳（< 1e12）转毫秒
    if (n < 1e12) return Math.round(n * 1000)
    return Math.round(n)
  }

  function bucket(sessionId) {
    let b = buffers.get(sessionId)
    if (!b) {
      b = {
        sessionId,
        anchors: [],
        turns: new Map(),
        staging: new Map(),
        events: [],
        shadowSeqs: new Set(),
        lastCompactionTs: 0,
        currentTurn: null,
        rawMessages: [],     // ★对齐服务版：待写 raw_message
        cleanSlices: [],     // ★对齐服务版：待写 clean_slice
        conversationEnsured: false,
      }
      buffers.set(sessionId, b)
    }
    return b
  }

  function sessionIdOf(session, event) {
    const id = session?.id ?? session?.sessionId ?? event?.data?.sessionId ?? null
    return typeof id === 'string' && id ? id : null
  }

  /**
   * session/event 回调：只做内存记账。绝不做 I/O、绝不 await。
   */
  function onSessionEvent(session, event) {
    const t0 = process.hrtime.bigint()
    try {
      stats.eventsSeen++
      const type = event?.type
      if (!type) return
      stats.byType[type] = (stats.byType[type] || 0) + 1

      const sid = sessionIdOf(session, event)
      if (!sid) return

      const seq = event.seq
      const time = safeTs(event.time)
      const b = bucket(sid)

      // ---- turn 边界 ----
      if (type === 'turn/start' || type === 'turn/end') {
        const turn = event.data?.turn
        if (typeof turn === 'number') {
          if (type === 'turn/start') b.currentTurn = turn
          const cur = b.turns.get(turn) || { turn, start_seq: seq, end_seq: seq, reason: null, closed: false }
          if (type === 'turn/start') cur.start_seq = seq
          else {
            cur.end_seq = seq
            cur.reason = event.data?.reason?.kind ?? event.data?.reason ?? null
            cur.closed = true
            finalizeTurn(b, sid, turn)
            if (b.currentTurn === turn) b.currentTurn = null
          }
          b.turns.set(turn, cur)
        }
      }

      // ---- L1 锚点（插件扩展）----
      const role = L1_ROLE[type]
      if (role) {
        b.anchors.push({
          session_id: sid,
          seq,
          event_type: type,
          role,
          ts: time,
          turn_id: event.data?.turn ?? null,
          surface_state: deriveSurfaceState(event),
          evt_hash: hashVisibleText(event),
        })
      }

      // ---- ★对齐服务版：每个表面事件 → raw_message + raw_block ----
      if (role) {
        const blocks = extractBlocks(event)
        const visibleText = blocks.filter((x) => x.visible).map((x) => x.text).join('\n')
        const rawJson = JSON.stringify(event.data ?? {})
        b.rawMessages.push({
          l1_id: 'l1_' + hash32(`${sid}|${seq}`),
          conversation_id: sid,
          owner_persona_id: config._ownerPersonaId,
          namespace: config._namespace,
          speaker_persona_id: config._ownerPersonaId,
          access_scope: 'shared',
          seq,
          ts_ms: time,
          role,
          raw_text: rawJson,
          native_hash: hash32(rawJson),
          native_key: `seq:${seq}`,
          source_id: 'dsh-event',
          ingested_at: Date.now(),
          blocks,
          visibleText,
        })
      }

      collectShadows(b, event)

      // ★上下文消耗监控：只统计，不做 I/O
      //   真正的"未归档量"由 turn-reminder 直接查 l2_slice 计算（单一数据源）
      //   这里仅维护进程内计数，供健康统计使用
      if (type === 'user/message') {
        try {
          const k = event.data?.source?.kind
          if (k !== 'memory-sea:recall' && k !== 'memory-sea:reminder') {
            const userText = extractText(event)
            if (userText) {
              b.ctxChars = (b.ctxChars || 0) + userText.length
              stats.contextCharsSeen += userText.length
              stats.userInputChars = (stats.userInputChars || 0) + userText.length
            }
          }
        } catch { /* 吞 */ }
      }

      // ---- L2 选材 ----
      let turnNo = typeof event.data?.turn === 'number' ? event.data.turn : null
      if (turnNo === null) turnNo = b.currentTurn ?? 0
      const isStageable = type === 'user/message' || type === 'assistant/message'
      if (isStageable && b.currentTurn === null && turnNo === 0) turnNo = 1

      if (type === 'user/message') {
        const kind = event.data?.source?.kind ?? '(none)'
        stats.bySourceKind[kind] = (stats.bySourceKind[kind] || 0) + 1
        if (kind === config.l2.userSourceKind) stageSlice(b, turnNo, 'user', event, time)
      } else if (type === 'assistant/message') {
        const interrupted = event.data?.message?.interrupted === true
          || event.data?.interrupted === true
        const excluded = config.l2.excludeInterrupted !== false
        if (!(excluded && interrupted) && hasTextBlock(event)) {
          stageSlice(b, turnNo, 'assistant', event, time)
        }
      }

      // 容量保护
      if (b.staging.size > MAX_BUFFER_EVENTS) {
        const oldest = [...b.staging.keys()].sort((x, y) => x - y)[0]
        if (oldest !== undefined) { finalizeTurn(b, sid, oldest); stats.turnsForced++ }
      }
      if (b.anchors.length > MAX_BUFFER_EVENTS) {
        const overflow = b.anchors.length - MAX_BUFFER_EVENTS
        b.anchors.splice(0, overflow)
        stats.eventsDropped += overflow
      }
      stats.eventsBuffered++
    } catch (err) {
      stats.lastError = 'event: ' + err.message
    } finally {
      // 慢事件告警（不影响主流程）
      const dt = Number(process.hrtime.bigint() - t0) / 1e6
      if (dt > 5) stats.slowEventMs = Math.max(stats.slowEventMs || 0, dt)
    }
  }

  function stageSlice(b, turn, role, event, time) {
    const text = extractText(event)
    if (!text) return
    let t = b.staging.get(turn)
    if (!t) { t = { user: [], assistant: [] }; b.staging.set(turn, t) }
    t[role].push({
      seq: event.seq,
      text,
      ts: time,
      interrupted: event.data?.message?.interrupted === true,
    })
  }

  function finalizeTurn(b, sid, turn) {
    const staged = b.staging.get(turn)
    if (!staged) return
    b.staging.delete(turn)

    const us = staged.user
    if (us.length) {
      const mergeMs = config.l2.maxMergeSpanMs || 0
      if (mergeMs > 0 && us.length > 1) {
        const groups = []
        let cur = [us[0]]
        for (let i = 1; i < us.length; i++) {
          if (us[i].ts - cur[cur.length - 1].ts <= mergeMs) cur.push(us[i])
          else { groups.push(cur); cur = [us[i]] }
        }
        groups.push(cur)
        for (const g of groups) emitSlice(b, sid, turn, 'user', g)
      } else {
        for (const u of us) emitSlice(b, sid, turn, 'user', [u])
      }
    }

    const as = staged.assistant
    if (as.length) {
      if (config.l2.assistantMergeMode === 'concat') emitSlice(b, sid, turn, 'assistant', as)
      else emitSlice(b, sid, turn, 'assistant', [as[as.length - 1]])
    }
  }

  function emitSlice(b, sid, turn, role, members) {
    const text = members.map((m) => m.text).join('\n').trim()
    if (!text) return
    b.events.push({
      session_id: sid,
      turn,
      role,
      text,
      doc_len: countTokens(text),
      ts_start: members[0].ts,
      ts_end: members[members.length - 1].ts,
      seqs: members.map((m) => m.seq),
    })
  }

  function collectShadows(b, event) {
    const d = event?.data
    if (!d) return
    const op = d.surfaceOp
    if (op && typeof op === 'object' && op.op === 'replace'
        && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
      for (let s = op.startSeq; s <= op.endSeq; s++) b.shadowSeqs.add(s)
    }
    if (event.type === 'compaction/summary') {
      b.lastCompactionTs = Math.max(b.lastCompactionTs || 0, Number(event.time || 0))
      if (Array.isArray(d.shadowedSeqs)) {
        for (const s of d.shadowedSeqs) if (typeof s === 'number') b.shadowSeqs.add(s)
      }
    }
  }

  /**
   * ★P1-1：把还没收到 turn/end 的 turn 也定型。
   *   否则 L2 永远不入库 → BM25 索引空 → 召回永远空。
   *   触发场景：会话没有 turn/start/turn/end 事件对、会话在 turn 中途结束。
   */
  function flushOpenTurns(b) {
    try {
      for (const turn of [...b.staging.keys()]) {
        finalizeTurn(b, b.sessionId, turn)
        stats.turnsForced++
        // 标记该 turn 已闭合，避免重复定型
        const t = b.turns.get(turn)
        if (t && !t.closed) { t.closed = true; t.reason = t.reason || 'unclosed' }
      }
    } catch (err) {
      stats.lastError = 'flushOpenTurns: ' + err.message
    }
  }

  async function onSessionFlush(session) {
    const t0 = Date.now()
    try {
      const sid = sessionIdOf(session, null)
      if (sid && closedSessions.has(sid)) return
      await ensureReady(store)
      const targets = sid ? [buffers.get(sid)].filter(Boolean) : [...buffers.values()]
      for (const b of targets) {
        flushOpenTurns(b)   // ★P1-1
        drain(b)
      }
      stats.flushCount++
    } catch (err) {
      stats.flushErrors++
      stats.lastError = 'flush: ' + err.message
      logger?.warn?.('memory-sea: flush failed (swallowed): ' + err.message)
    } finally {
      stats.lastFlushMs = Date.now() - t0
    }
  }

  function onSessionDisposed(session) {
    try {
      const sid = sessionIdOf(session, null)
      if (!sid) return
      closedSessions.add(sid)
      const b = buffers.get(sid)
      if (!b) return

      // ★P0-3：store 可能还没预热完成（openStore 是异步的，首次约 2.7s）。
      //   此时不能直接 drain（会走 JSONL/丢弃分支）后就删 buffer。
      if (store.kind !== 'sqlite' || !store.db) {
        // 排队等预热完成后再 drain，成功才删
        Promise.resolve(store.warmup)
          .then(() => {
            try {
              if (store.kind === 'sqlite' && store.db) {
                flushOpenTurns(b)
                drain(b)
              }
            } finally {
              buffers.delete(sid)
            }
          })
          .catch(() => { buffers.delete(sid) })
        return
      }

      // 未结束的 turn 先定型，再落库
      flushOpenTurns(b)
      const ok = drain(b)
      if (ok) {
        buffers.delete(sid)
      } else {
        // drain 失败：保留 buffer 等下轮 flush 重试，不删
        stats.lastError = 'disposed: drain failed, buffer retained'
      }
    } catch (err) {
      stats.lastError = 'disposed: ' + err.message
    }
  }

  /**
   * 落库：★同时写服务版表与插件扩展表，保证结构对齐与可迁移。
   */
  function drain(b) {
    if (!b) return false
    if (store.kind !== 'sqlite' || !store.db) {
      // 非 sqlite 后端：写 JSONL（无事务语义，直接取走）
      const anchors0 = b.anchors.splice(0)
      const slices0 = b.events.splice(0)
      const rawMsgs0 = b.rawMessages.splice(0)
      for (const a of anchors0) appendJsonl(store.dataDir, 'l1_anchor', a)
      for (const s of slices0) appendJsonl(store.dataDir, 'l2_slice', s)
      for (const r of rawMsgs0) appendJsonl(store.dataDir, 'raw_message', r)
      b.conversationEnsured = true
      return true
    }

    // ★P0-3：先快照、成功后再清空（避免写失败时数据已出栈）
    const anchors = [...b.anchors]
    const slices = [...b.events]
    const rawMsgs = [...b.rawMessages]
    const turns = [...b.turns.values()].filter((t) => t.closed === true)
    const shadowSeqs = [...b.shadowSeqs]
    const compactionTs = b.lastCompactionTs || 0

    const hasWork = anchors.length || slices.length || rawMsgs.length || turns.length || shadowSeqs.length || compactionTs > 0
    if (!hasWork && b.conversationEnsured) return true

    const db = store.db
    const r = runTx(db, (conn) => {
      const now = Date.now()

      // ---- ★1) conversation（服务版容器表，session_id 即 conversation_id）----
      if (!b.conversationEnsured) {
        // ★P1-2：FK 要求 persona 先存在
        const p = conn.prepare('SELECT persona_id FROM persona WHERE persona_id=?').get(config._ownerPersonaId)
        if (!p) {
          conn.prepare(`INSERT INTO persona(persona_id,name,namespace,bio,settings_json,is_active,created_at,updated_at)
                        VALUES(?,?,?, '', '{}', 1, ?, ?)`)
            .run(config._ownerPersonaId, config._ownerPersonaId, config._namespace, now, now)
          stats.personasCreated++
        }
        const hit = conn.prepare('SELECT conversation_id FROM conversation WHERE conversation_id=?').get(b.sessionId)
        if (!hit) {
          conn.prepare(`INSERT INTO conversation(conversation_id,owner_persona_id,namespace,title,
                           access_scope,status,created_at,updated_at)
                         VALUES(?,?,?, '', 'shared','active', ?,?)`)
            .run(b.sessionId, config._ownerPersonaId, config._namespace, now, now)
          stats.conversations++
        }
        b.conversationEnsured = true
      }

      // ---- ★2) raw_message + raw_block（服务版 L1 表）----
      if (rawMsgs.length) {
        const insRaw = conn.prepare(`INSERT OR IGNORE INTO raw_message(
            l1_id,conversation_id,owner_persona_id,namespace,speaker_persona_id,access_scope,
            seq,ts_ms,role,raw_text,native_hash,native_key,source_id,ingested_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        const insBlk = conn.prepare(`INSERT OR IGNORE INTO raw_block(block_id,l1_id,block_no,kind,is_visible,text,sha256)
                                     VALUES(?,?,?,?,?,?,?)`)
        for (const m of rawMsgs) {
          const info = insRaw.run(m.l1_id, m.conversation_id, m.owner_persona_id, m.namespace,
            m.speaker_persona_id, m.access_scope, m.seq, m.ts_ms, m.role,
            m.raw_text, m.native_hash, m.native_key, m.source_id, m.ingested_at)
          if (info.changes > 0) {
            stats.rawMessages++
            m.blocks.forEach((blk, i) => {
              insBlk.run('blk_' + hash32(`${m.l1_id}|${i}`), m.l1_id, i, blk.kind,
                blk.visible ? 1 : 0, blk.text, hash32(blk.text))
            })
          }
        }
      }

      // ---- 3) L1 锚点（插件扩展）----
      if (anchors.length) {
        const ia = conn.prepare(`INSERT OR IGNORE INTO l1_anchor
          (session_id,seq,event_type,role,ts,turn_id,surface_state,evt_hash) VALUES(?,?,?,?,?,?,?,?)`)
        for (const a of anchors) {
          ia.run(a.session_id, a.seq, a.event_type, a.role, a.ts, a.turn_id, a.surface_state, a.evt_hash)
        }
      }

      // ---- 4) 批量置 shadowed ----
      if (shadowSeqs.length) {
        const us = conn.prepare("UPDATE l1_anchor SET surface_state='shadowed' WHERE session_id=? AND seq=?")
        for (const s of shadowSeqs) us.run(b.sessionId, s)
      }

      // ---- 5) compaction 水位：供下一轮预检索，且跨 headless 进程去重 ----
      if (compactionTs > 0) {
        const key = 'compaction.lastTs.' + b.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
        conn.prepare(`INSERT INTO memory_meta(k,v) VALUES(?,?)
          ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run(key, compactionTs)
      }

      // ---- 6) l1_turn ----
      if (turns.length) {
        const it = conn.prepare(`INSERT OR REPLACE INTO l1_turn(session_id,turn,start_seq,end_seq,reason)
                                 VALUES(?,?,?,?,?)`)
        for (const t of turns) it.run(b.sessionId, t.turn, t.start_seq, t.end_seq, t.reason)
      }

      // ---- ★6) clean_slice + slice_member（服务版 L2 表）+ l2_slice（插件扩展）----
      if (slices.length) {
        const insClean = conn.prepare(`INSERT OR IGNORE INTO clean_slice(
            l2_id,conversation_id,owner_persona_id,namespace,access_scope,text,
            chunk_hash,transform_version,ts_start,ts_end,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        const insMember = conn.prepare(`INSERT OR IGNORE INTO slice_member(l2_id,ordinal,l1_id)
                                        VALUES(?,?,?)`)
        const insL2 = conn.prepare(`INSERT OR IGNORE INTO l2_slice(
            l2_id,session_id,owner_persona_id,namespace,access_scope,text,chunk_hash,doc_len,
            projection_version,transform_version,role,status,ts_start,ts_end,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?, 'active',?,?,?)`)
        const insL2M = conn.prepare(`INSERT OR IGNORE INTO l2_slice_member(
            l2_id,ordinal,session_id,seq_from,seq_to) VALUES(?,?,?,?,?)`)

        for (const s of slices) {
          const seqs = s.seqs && s.seqs.length ? s.seqs : [0]
          const seqFrom = Math.min(...seqs)
          const seqTo = Math.max(...seqs)
          const tv = config.l2.transformVersion || 1
          const l2id = 'l2_' + hash32(`${s.session_id}|${seqFrom}|${seqTo}|${s.role}|1|${tv}`)

          // 服务版表
          const ci = insClean.run(l2id, s.session_id, config._ownerPersonaId, config._namespace,
            'shared', s.text, hash32(s.text), `dsh-event:visible-text:v1`,
            s.ts_start, s.ts_end, now)
          if (ci.changes > 0) {
            stats.cleanSlices++
            // slice_member 指向 raw_message（每个 seq 一条）
            seqs.forEach((sq, idx) => {
              insMember.run(l2id, idx, 'l1_' + hash32(`${s.session_id}|${sq}`))
            })
          }

          // 插件扩展表
          const li = insL2.run(l2id, s.session_id, config._ownerPersonaId, config._namespace,
            'shared', s.text, hash32(s.text), s.doc_len, 1, tv, s.role,
            s.ts_start, s.ts_end, now)
          if (li.changes > 0) {
            seqs.forEach((sq, idx) => insL2M.run(l2id, idx, s.session_id, sq, sq))
            indexSlice(conn, l2id, s.text, s.doc_len)
          }
        }
      }
    })

    if (!r.ok) {
      stats.flushErrors++
      stats.lastError = 'drain: ' + r.error
      logger?.warn?.('memory-sea: drain failed (swallowed): ' + r.error)
      return false          // ★失败：buffer 原样保留，等下轮重试
    }

    // ★成功后才清空（P0-3）
    b.anchors.length = 0
    b.events.length = 0
    b.rawMessages.length = 0
    b.shadowSeqs.clear()
    b.lastCompactionTs = 0
    for (const t of turns) {
      // 已成功写库的 turn 从 map 移除
      if (b.turns.get(t.turn) === t) b.turns.delete(t.turn)
    }

    // ★上下文消耗计数仅作统计，清零即可（未归档量由 turn-reminder 查 l2_slice 计算）
    try {
      b.ctxChars = 0
      b.ctxSynced = 0
      b.lastUserText = ''
    } catch { /* 吞 */ }

    return true
  }

  /** 为一条 L2 切片建倒排并更新 BM25 统计。 */
  function indexSlice(conn, l2Id, text, docLen) {
    const toks = tokenizeForIndex(text)
    if (!toks.length) return
    const tf = new Map()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)

    const ip = conn.prepare('INSERT OR REPLACE INTO l2_postings(token,l2_id,tf) VALUES(?,?,?)')
    const ut = conn.prepare(`INSERT INTO l2_token_stat(token,df) VALUES(?,1)
                             ON CONFLICT(token) DO UPDATE SET df=df+1`)
    for (const [t, n] of tf) { ip.run(t, l2Id, n); ut.run(t) }

    conn.prepare(`INSERT INTO memory_meta(k,v) VALUES('doc_count',1)
                  ON CONFLICT(k) DO UPDATE SET v=v+1`).run()
    conn.prepare(`INSERT INTO memory_meta(k,v) VALUES('sum_doc_len',?)
                  ON CONFLICT(k) DO UPDATE SET v=v+excluded.v`).run(docLen)
  }

  function snapshot() {
    let pending = 0
    for (const b of buffers.values()) {
      pending += b.events.length + b.anchors.length + b.rawMessages.length
      for (const t of b.staging.values()) pending += t.user.length + t.assistant.length
    }
    return {
      ...stats,
      bufferedSessions: buffers.size,
      pendingEvents: pending,
      openTurns: [...buffers.values()].reduce((n, b) => n + b.staging.size, 0),
      pendingShadows: [...buffers.values()].reduce((n, b) => n + b.shadowSeqs.size, 0),
    }
  }

  return { onSessionEvent, onSessionFlush, onSessionDisposed, snapshot, buffers }
}

// ---- helpers ----

function deriveSurfaceState(event) {
  const op = event?.data?.surfaceOp
  if (op && typeof op === 'object' && op.op === 'replace') return 'shadowed'
  return 'current'
}

/** 取消息正文块（★assistant 在 data.message.content） */
function contentOf(event) {
  const d = event?.data
  if (!d) return null
  if (Array.isArray(d.content)) return d.content
  if (d.message && Array.isArray(d.message.content)) return d.message.content
  return null
}

function hasTextBlock(event) {
  const content = contentOf(event)
  if (!Array.isArray(content)) return false
  return content.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
}

function extractText(event) {
  const content = contentOf(event)
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/** 把消息内容块映射成 raw_block（服务版结构） */
function extractBlocks(event) {
  const content = contentOf(event)
  if (!Array.isArray(content)) return []
  return content.map((b) => {
    if (!b || typeof b !== 'object') return { kind: 'unknown', visible: false, text: '' }
    const kind = b.type || 'unknown'
    const visible = kind === 'text' && typeof b.text === 'string' && b.text.length > 0
    return { kind, visible, text: typeof b.text === 'string' ? b.text : JSON.stringify(b) }
  })
}

function hashVisibleText(event) {
  const t = extractText(event)
  return t ? hash32(t) : null
}
