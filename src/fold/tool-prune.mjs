/**
 * 工具输出清理（toolPrune）—— 只删「字节能证明已过时」的工具结果
 *
 * 设计来源：CREMATOR 的 L1 规则（Agent-Memory-CREMATOR/core/src/prune/level1.ts）
 *   "L1 removes only what bytes prove. Adding 'no observable use' would need a
 *    byte-observable signal that does not exist."
 *
 * 为什么不用别的办法（都是实测验证过的教训）：
 *   ✗ 整轮折叠：改写前缀 → 缓存全局失效 → 50 天 input +32 倍、prompt +69%、事件 −46%
 *   ✗ 折 reasoning：DSH 硬约束 "assistant/message cannot carry sourceEventSeqs"
 *   ✗ 一刀切关 reasoning：thinking 降 71% 但复杂任务降智
 *   ✗ 按"重要性"猜：无字节证据，会误删还在用的内容
 *
 * 本模块只做三件事，每条都有字节证据：
 *   1. byte-identical-duplicates  两处工具输出字节完全相同 → 删晚的那份
 *   2. stale-exact-reread         同一目标后一次读回的字节涵盖前次 → 删旧的那份
 *   3. failed-search              命令失败 / 输出为空 / 明确的 not found → 删失败输出
 *
 * 绝不碰：user/message（用户原话）、assistant/message（含 reasoning 和结论）
 */

const META_PRUNED = 'toolPrune.pruned.'
const META_COUNT = 'toolPrune.count.'

/** 通用 hash（FNV-1a 32 位，够做字节相等判定） */
function hashBytes(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** 取 tool/result 的文本内容 */
function resultText(ev) {
  try {
    const msg = ev.data?.message ?? ev.data
    const c = msg?.content
    if (!Array.isArray(c)) return ''
    return c.map((b) => String(b?.text || '')).join('')
  } catch {
    return ''
  }
}

/** 是否失败的输出（字节可判断） */
function isFailedOutput(text) {
  if (!text || text.trim().length === 0) return true          // 空输出
  const t = text.toLowerCase()
  // 明确的失败标记（都是字面量，不是猜测）
  const FAIL_MARKERS = [
    'no such file or directory',
    'command not found',
    'permission denied',
    'cannot access',
    'does not exist',
    'not found',
    'error:',
    'exit code: 1',
    'exit code: 2',
    'failed to',
    '[exit code:',
  ]
  // 只在输出较短时才认为是"失败"——长输出里出现 error 字样可能是正常内容
  if (text.length > 2000) return false
  return FAIL_MARKERS.some((m) => t.includes(m))
}

/** 从 tool/call 的 arguments 提取"目标"标识（用于 stale-reread 判定） */
function callTarget(call) {
  try {
    const args = typeof call.data?.arguments === 'string'
      ? JSON.parse(call.data.arguments)
      : (call.data?.arguments ?? {})
    const name = call.data?.name || ''
    // read: {path} / bash: {command} / grep: {pattern,path} ...
    const key = args.path || args.file_path || args.filePath || args.command || args.pattern || args.query || ''
    if (!key) return ''
    return `${name}:${String(key).replace(/\s+/g, ' ').trim().slice(0, 120)}`
  } catch {
    return ''
  }
}

export function createToolPrune({ store, config, logger }) {
  const cfg = config.toolPrune || {}
  const enabled = cfg.enabled !== false
  const minResultChars = cfg.minResultChars ?? 200       // 太短的不用清理（省不了多少）
  const maxPrunesPerTurn = cfg.maxPrunesPerTurn ?? 8
  const keepRecentTurns = cfg.keepRecentTurns ?? 2       // 最近 N 轮的输出先不动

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

  function loadPruned(sid) {
    try {
      const raw = metaGet(META_PRUNED + sanitize(sid))
      return new Set(raw ? JSON.parse(raw) : [])
    } catch { return new Set() }
  }

  function savePruned(sid, set) {
    try {
      metaSet(META_PRUNED + sanitize(sid), JSON.stringify([...set].slice(-1000)))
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

  /**
   * 主入口：扫描旧 turn 里的 tool/result，按三条字节证据规则清理。
   * @param {object} session DSH Session
   * @returns {{pruned:number, savedBytes:number, rules:object, reasons:string[]}}
   */
  function maybePrune(session) {
    if (!enabled) return { pruned: 0, reason: 'disabled' }
    if (!session || typeof session.ownEvents !== 'function' || typeof session.append !== 'function') {
      return { pruned: 0, reason: 'no-session-api' }
    }
    const sid = session.id
    if (!sid) return { pruned: 0, reason: 'no-sid' }

    try {
      const own = session.ownEvents()
      const turns = groupTurns(own)
      const closed = turns.filter((t) => t.end !== null)
      if (closed.length <= keepRecentTurns) {
        return { pruned: 0, reason: `too-few-turns(${closed.length})` }
      }
      const candidates = closed.slice(0, closed.length - keepRecentTurns)

      const already = loadPruned(sid)

      // ---- 收集所有 tool/call + tool/result 配对（跨候选 turn）----
      const results = []   // { ev, text, hash, callTarget, turnIdx }
      const callsByCallId = new Map()
      for (const t of candidates) {
        for (const ev of t.events) {
          if (ev.type === 'tool/call') {
            const cid = ev.data?.callId || ev.data?.id
            if (cid) callsByCallId.set(cid, ev)
          }
        }
      }
      for (const t of candidates) {
        for (const ev of t.events) {
          if (ev.type !== 'tool/result') continue
          if (ev.surfaceOp && ev.surfaceOp !== 'append') continue  // 已处理过
          if (already.has(ev.seq)) continue
          const text = resultText(ev)
          if (text.length < minResultChars) continue
          const msg = ev.data?.message ?? ev.data
          const cid = msg?.toolCallId || msg?.source?.callId
          const call = cid ? callsByCallId.get(cid) : null
          results.push({
            ev,
            text,
            hash: hashBytes(text),
            target: call ? callTarget(call) : '',
            callName: call?.data?.name || '',
          })
        }
      }

      if (!results.length) return { pruned: 0, reason: 'no-candidates' }

      // ---- 规则 1: byte-identical-duplicates（保留最早，删后面的）----
      const byHash = new Map()
      const plan = new Map()   // seq -> { rule, reason }
      for (const r of results) {
        if (!byHash.has(r.hash)) byHash.set(r.hash, [])
        byHash.get(r.hash).push(r)
      }
      for (const [, list] of byHash) {
        if (list.length < 2) continue
        // list 已按 seq 升序（因为 own 顺序），保留第一个
        for (let i = 1; i < list.length; i++) {
          plan.set(list[i].ev.seq, { rule: 'duplicate', reason: `same bytes as seq ${list[0].ev.seq}` })
        }
      }

      // ---- 规则 2: stale-exact-reread（同 target 后一次涵盖前次 → 删前次）----
      const byTarget = new Map()
      for (const r of results) {
        if (!r.target) continue
        if (plan.has(r.ev.seq)) continue
        if (!byTarget.has(r.target)) byTarget.set(r.target, [])
        byTarget.get(r.target).push(r)
      }
      for (const [, list] of byTarget) {
        if (list.length < 2) continue
        for (let i = 0; i < list.length - 1; i++) {
          const older = list[i]
          // 后一次的输出是否涵盖前一次（字节包含）→ 前次过时
          for (let j = i + 1; j < list.length; j++) {
            if (list[j].text.includes(older.text) || list[j].hash === older.hash) {
              if (!plan.has(older.ev.seq)) {
                plan.set(older.ev.seq, { rule: 'stale-reread', reason: `superseded by seq ${list[j].ev.seq}` })
              }
              break
            }
          }
        }
      }

      // ---- 规则 3: failed-search（失败/空输出）----
      for (const r of results) {
        if (plan.has(r.ev.seq)) continue
        if (!isFailedOutput(r.text)) continue
        plan.set(r.ev.seq, { rule: 'failed', reason: 'empty or failed output' })
      }

      if (!plan.size) return { pruned: 0, reason: 'nothing-provable' }

      // ---- 执行替换（只替换 tool/result 单节点）----
      let pruned = 0
      let savedBytes = 0
      const rules = { duplicate: 0, 'stale-reread': 0, failed: 0 }
      const reasons = []

      const bySeq = new Map(results.map((r) => [r.ev.seq, r]))
      const seqs = [...plan.keys()].sort((a, b) => a - b)
      for (const seq of seqs) {
        if (pruned >= maxPrunesPerTurn) break
        const entry = plan.get(seq)
        const r = bySeq.get(seq)
        if (!r) continue
        const ev = r.ev

        const before = JSON.stringify(ev.data ?? '').length
        const placeholder = `[工具输出已清理: ${r.text.length} 字符 | ${entry.rule} | ${entry.reason}]`
        const oldMsg = ev.data?.message ?? ev.data
        const newData = {
          turn: ev.data?.turn ?? 0,
          step: ev.data?.step ?? 0,
          message: {
            role: 'tool',
            source: oldMsg?.source ?? { kind: 'tool' },
            toolCallId: oldMsg?.toolCallId ?? oldMsg?.source?.callId ?? '',
            content: [{ type: 'text', text: placeholder }],
            isError: false,
            id: 'pruned_' + seq + '_' + Date.now().toString(36),
          },
        }
        const after = JSON.stringify(newData).length
        const net = before - after
        if (net < 100) continue   // 省不了多少就不动

        try {
          session.append('tool/result', newData, {
            surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
            sourceEventSeqs: [seq],
          })
          already.add(seq)
          pruned++
          savedBytes += net
          rules[entry.rule] = (rules[entry.rule] || 0) + 1
          logger?.info?.(`[memory-sea] toolPrune seq ${seq}: ${entry.rule} (${r.text.length} chars, saved ${net}B)`)
        } catch (err) {
          reasons.push(`seq${seq}: ${err.message.slice(0, 60)}`)
        }
      }

      if (pruned) {
        savePruned(sid, already)
        const cnt = Number(metaGet(META_COUNT + sanitize(sid)) || 0) + pruned
        metaSet(META_COUNT + sanitize(sid), cnt)
      }
      return { pruned, savedBytes, rules, reasons }
    } catch (err) {
      logger?.warn?.('[memory-sea] maybePrune error: ' + err.message)
      return { pruned: 0, reason: 'error: ' + err.message.slice(0, 80) }
    }
  }

  function snapshot() {
    return { enabled, minResultChars, maxPrunesPerTurn, keepRecentTurns }
  }

  return { maybePrune, snapshot, isFailedOutput, callTarget, hashBytes }
}
