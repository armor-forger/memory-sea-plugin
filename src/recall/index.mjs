// 召回层（P3）：BM25 词法 + L4 派生串 + 实体图
// 依据 §12：BM25 公式、df 截断、扫描上限；§3.8：L4 trace 与 resolve_group

import { tokenize, countTokens } from '../tokenize.mjs'

const K1 = 1.2
const B = 0.75

export { tokenize, countTokens }

export function createRecall({ store, config, l3 }) {
  const stats = { queries: 0, lastMs: 0, lastScanned: 0, bm25Queries: 0, timelineQueries: 0, entityQueries: 0 }
  const ns = config._namespace
  const owner = config._ownerPersonaId
  const maxDfRatio = config.recall?.maxDfRatio ?? 0.05
  const maxScanRows = config.recall?.maxScanRows ?? 50000
  const candidates = config.recall?.candidates ?? 100
  const topK = config.recall?.topK ?? 8

  function db() {
    if (!store.db) throw new Error('store not ready')
    return store.db
  }

  /** 读 memory_meta 里的 N / sum_doc_len */
  function readMeta(conn) {
    const rows = conn.prepare("SELECT k,v FROM memory_meta WHERE k IN ('doc_count','sum_doc_len')").all()
    const m = Object.fromEntries(rows.map((r) => [r.k, r.v]))
    const N = m.doc_count ?? 0
    const sum = m.sum_doc_len ?? 0
    return { N, sum, avgdl: N ? sum / N : 1 }
  }

  /** BM25 候选检索 */
  function searchLexical(conn, query, { limit = candidates, scope = 'shared' } = {}) {
    const toks = tokenize(query)
    if (!toks.length) return []
    const tf = new Map()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)

    const { N, avgdl } = readMeta(conn)
    if (!N) return []

    // 取 df 最小的若干 token，并丢弃高频
    // ★小语料修正：doc_count 很小时 df/N 会普遍偏高，阈值不应生效
    //   （例：N=10 时 df=1 就是 0.1 > 0.05，会把所有 token 丢掉）
    const applyDfFilter = N >= 50
    const dfRows = []
    const q = conn.prepare('SELECT token,df FROM l2_token_stat WHERE token=?')
    for (const t of tf.keys()) {
      const r = q.get(t)
      if (!r) continue
      if (applyDfFilter && r.df / N > maxDfRatio) continue
      dfRows.push({ token: t, df: r.df, qtf: tf.get(t) })
    }
    if (!dfRows.length) return []
    dfRows.sort((a, b) => a.df - b.df)
    const useTokens = dfRows.slice(0, 8)

    // 逐 token 聚合（用 idx_post_by_l2 反向不现实，直接按 token 查 postings）
    const scores = new Map()
    let scanned = 0
    const getPost = conn.prepare(`SELECT p.l2_id, p.tf, s.doc_len, s.session_id, s.created_at
      FROM l2_postings p JOIN l2_slice s ON s.l2_id=p.l2_id
      WHERE p.token=? AND s.status='active'
        AND (s.access_scope='public' OR s.namespace=?)
      LIMIT ?`)
    for (const { token, df, qtf } of useTokens) {
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      const rows = getPost.all(token, ns, maxScanRows)
      scanned += rows.length
      for (const r of rows) {
        const denom = r.tf + K1 * (1 - B + B * (r.doc_len / avgdl))
        const s = idf * ((r.tf * (K1 + 1)) / denom) * qtf
        scores.set(r.l2_id, (scores.get(r.l2_id) || 0) + s)
      }
    }
    stats.lastScanned = scanned
    stats.bm25Queries++

    // ★相关性下限：过滤掉低分噪声（否则无关查询也会返回垃圾）
    //   阈值经验值：BM25 分数 < 0.15 基本是单字偶然命中
    const MIN_SCORE = 0.15
    const filtered = [...scores.entries()].filter(([, s]) => s >= MIN_SCORE)

    return filtered
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([l2_id, score]) => ({ l2_id, score }))
  }

  /**
   * L3 事件词法检索（服务版 recall 的主路径）。
   * 用 token 拆词做 LIKE 匹配 + 简单计分，避免为 event 建额外倒排表。
   */
  function searchEventsLexical(conn, query, { limit = 50 } = {}) {
    const toks = [...new Set(tokenize(query))].filter((t) => t.length >= 2).slice(0, 8)
    if (!toks.length) return []

    const where = toks.map(() => "(essence LIKE ? OR decision LIKE ? OR condition_text LIKE ?)").join(' OR ')
    const args = []
    for (const t of toks) { const p = `%${t}%`; args.push(p, p, p) }

    const rows = conn.prepare(`SELECT event_id,event_ts,essence,decision,condition_text,event_type,
                                     record_state,slot_key,primary_entity_id,owner_persona_id
      FROM event
      WHERE namespace=? AND timeline_state='active'
        AND (${where})
      ORDER BY (record_state='current') DESC, event_ts DESC LIMIT ?`).all(ns, ...args, limit * 3)

    // 计分：命中的 token 数 / 总 token 数
    const scored = rows.map((r) => {
      const hay = `${r.essence || ''} ${r.decision || ''} ${r.condition_text || ''}`.toLowerCase()
      const matched = toks.filter((t) => hay.includes(t)).length
      return {
        event_id: r.event_id,
        event_ts: r.event_ts,
        event_type: r.event_type,
        record_state: r.record_state,
        slot_key: r.slot_key,
        primary_entity_id: r.primary_entity_id,
        owner_persona_id: r.owner_persona_id,
        text: r.essence || r.decision || r.condition_text || '',
        score: matched / toks.length,
      }
    }).filter((x) => x.score > 0)

    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  }

  /** L4 派生串：实体 → 事件序列 */
  function traceL4(conn, entityIds, { sinceTs, untilTs, includeSuperseded = false, includeFolded = false, limit = 200 } = {}) {
    if (!entityIds.length) return []
    const ph = entityIds.map(() => '?').join(',')
    const guards = ["e.owner_persona_id=?", "e.namespace=?"]
    const args = [owner, ns]
    if (!includeSuperseded) guards.push("e.record_state='current'")
    if (!includeFolded) guards.push("e.timeline_state='active'")
    // 服务版无 forgotten_at；已由 record_state 表达
    if (typeof sinceTs === 'number') { guards.push('e.event_ts>=?'); args.push(sinceTs) }
    if (typeof untilTs === 'number') { guards.push('e.event_ts<=?'); args.push(untilTs) }

    const sql = `SELECT DISTINCT e.event_id, e.event_ts, e.essence, e.decision,
                        e.condition_text, e.event_type, e.event_kind,
                        e.slot_key, e.record_state, e.timeline_state, e.primary_entity_id
                 FROM event e JOIN event_entity ee ON ee.event_id=e.event_id
                 WHERE ee.entity_id IN (${ph}) AND ${guards.join(' AND ')}
                 ORDER BY e.event_ts ASC LIMIT ?`
    const rows = conn.prepare(sql).all(...entityIds, ...args, limit)
    stats.timelineQueries++
    return rows
  }

  /** 把事件渲染成注入用的文本行 */
  function renderEvents(rows, budgetChars) {
    const lines = []
    let used = 0
    let truncated = false
    for (const r of rows) {
      const ts = fmtDate(r.event_ts)
      const body = r.essence || r.decision || r.condition_text || '(无摘要)'
      const line = `[记忆｜${ts}] ${body}`
      if (used + line.length + 1 > budgetChars) { truncated = true; break }
      lines.push(line)
      used += line.length + 1
    }
    return { text: lines.join('\n'), used, truncated }
  }

  /** 主召回：混合 BM25 + 实体锚定 + 时间线 */
  async function recall({
    query, anchor_entity_ids, owner_persona_id, limit, budget_chars,
    include_superseded, include_folded,
    exclude_session_id,   // ★排除该会话的 L2 切片（当前对话已在上下文里，不必重注）
  }) {
    const t0 = Date.now()
    await store.warmup
    const conn = db()
    const budget = budget_chars ?? config.recall?.budgetChars ?? 2000
    const k = limit ?? topK
    const persistOwner = owner_persona_id || owner
    const items = []
    let mode = []
    let fallbackUsed = false

    // 1) 实体集合（含归一展开）
    let groupIds = []
    if (Array.isArray(anchor_entity_ids) && anchor_entity_ids.length) {
      const set = new Set()
      for (const id of anchor_entity_ids) {
        for (const g of l3.resolveGroup(conn, id, ns)) set.add(g)
      }
      groupIds = [...set]
      mode.push('entity')
    }

    // 2) 实体锚定的 L4 事件串
    // ★严格锚点模式：一旦给出实体锚点，只返回该实体的 L3 事件。
    //   理由：锚点的语义是"我要这个实体的记忆"，混入全库 BM25 的 L2 切片
    //   会引入无关实体的内容（实测：问"门禁调试项目"却首条返回"搬迁项目2026"）。
    const hasAnchor = groupIds.length > 0

    if (hasAnchor) {
      const rows = traceL4(conn, groupIds, {
        includeSuperseded: !!include_superseded,
        includeFolded: !!include_folded,
        limit: Math.max(k * 4, 40),
      })
      for (const r of rows) {
        items.push({
          kind: 'l3',
          event_id: r.event_id,
          text: r.essence || r.decision || r.condition_text || '',
          event_ts: r.event_ts,
          event_type: r.event_type,
          record_state: r.record_state,
          slot_key: r.slot_key,
          primary_entity_id: r.primary_entity_id,
          perspective: 'self',
          score: 1.0,
        })
      }
      mode.push('entity')

      // 锚点存在时，用 query 在【锚点事件集合内】做词法加权排序
      if (query && items.length) {
        const toks = [...new Set(tokenize(query))].filter((t) => t.length >= 2)
        if (toks.length) {
          for (const it of items) {
            const hay = String(it.text || '').toLowerCase()
            const matched = toks.filter((t) => hay.includes(t.toLowerCase())).length
            // 锚点内相关度：命中越多分越高，但都保持 > 0.5 的基础分
            it.score = 0.5 + 0.5 * (matched / toks.length)
          }
          mode.push('anchored-lexical')
        }
      }
    } else if (config.recall?.lexical !== false && query) {
      // L3 永远优先；只有 L3 为空时才付出跨会话 L2 的 token 成本。
      const evHits = searchEventsLexical(conn, query, { limit: candidates })
      for (const h of evHits.slice(0, k)) {
        items.push({
          kind: 'l3', event_id: h.event_id, text: h.text, event_ts: h.event_ts,
          event_type: h.event_type, record_state: h.record_state, slot_key: h.slot_key,
          primary_entity_id: h.primary_entity_id, score: h.score,
          perspective: h.owner_persona_id === persistOwner ? 'self' : 'query',
        })
      }
      if (evHits.length) {
        mode.push('lexical')
      } else {
        const hits = searchLexical(conn, query, { limit: candidates })
        const getSlice = conn.prepare('SELECT l2_id,session_id,role,text,ts_start,ts_end FROM l2_slice WHERE l2_id=?')
        const maxL2Items = config.recall?.l2FallbackMaxItems ?? 2
        const maxL2Chars = config.recall?.l2FallbackMaxChars ?? 400
        let skippedCurrent = 0
        let l2Added = 0
        for (const h of hits.slice(0, k * 3)) {
          if (l2Added >= maxL2Items) break
          const s = getSlice.get(h.l2_id)
          if (!s) continue
          if (exclude_session_id && s.session_id === exclude_session_id) { skippedCurrent++; continue }
          items.push({
            kind: 'l2', l2_id: s.l2_id, session_id: s.session_id, role: s.role,
            text: String(s.text || '').slice(0, maxL2Chars), event_ts: s.ts_start,
            score: h.score, perspective: 'self',
          })
          l2Added++
        }
        if (skippedCurrent) stats.skippedCurrentSession = (stats.skippedCurrentSession || 0) + skippedCurrent
        if (l2Added) mode.push('l2-fallback')
        fallbackUsed = true
      }
    }

    // 4) 兜底
    // ★分两种：
    //   a) 有 query 但无命中 → 返回空（不要拉最近记忆来充数，否则无关问题也会"有记忆"）
    //   b) 无 query（纯时间线查询）→ 返回最近记忆
    const hasQuery = typeof query === 'string' && query.trim().length > 0
    if (!items.length && !hasQuery && config.recall?.timeline !== false) {
      const rows = conn.prepare(`SELECT event_id,event_ts,essence,decision,condition_text,event_type
        FROM event WHERE owner_persona_id=? AND namespace=? AND record_state='current'
          AND timeline_state='active'
        ORDER BY event_ts DESC LIMIT ?`).all(persistOwner, ns, k)
      for (const r of rows) {
        items.push({
          kind: 'l3', event_id: r.event_id,
          text: r.essence || r.decision || r.condition_text || '',
          event_ts: r.event_ts, event_type: r.event_type,
          perspective: 'self', score: 0.1,
        })
      }
      if (rows.length) { mode.push('timeline'); fallbackUsed = true }
    }

    // 5) 去重 + 排序 + 截断
    const seen = new Set()
    const dedup = []
    for (const it of items) {
      const key = it.event_id || it.l2_id
      if (seen.has(key)) continue
      seen.add(key)
      dedup.push(it)
    }

    // ★统一排序（修复"recall 返回被取代的旧值"）
    //   问题：L2 切片的 BM25 分数量纲（可 >1）远大于 L3 事件的相关度（0-1），
    //         导致包含"端口是 8393"的历史对话压过新的"8394"事件。
    //   修法：L2 切片统一归一化到 0-1 区间；L3 事件给"当前状态"加成。
    for (const it of dedup) {
      if (it.kind === 'l2') {
        // BM25 分数做饱和归一，保证与 L3 同量纲
        it._rank = (it.score ?? 0) / (1 + (it.score ?? 0))
      } else {
        // L3 事件：相关度 + 当前状态加成（current 优先于 superseded）
        const rel = it.score ?? 0
        const curBonus = it.record_state === 'superseded' ? 0 : 0.15
        it._rank = Math.min(1, rel * 0.85 + curBonus)
      }
    }
    dedup.sort((a, b) => {
      const ra = a._rank ?? 0
      const rb = b._rank ?? 0
      if (Math.abs(rb - ra) > 1e-6) return rb - ra
      return (b.event_ts ?? 0) - (a.event_ts ?? 0)   // 同分时新的在前
    })

    const { text, used, truncated } = renderItems(dedup, budget)

    // ★返回本次召回涉及的实体清单（带 entity_id）
    //   目的：让模型知道"这些实体已经注册过、id 是什么"，
    //         下次 commit_event 时可以直接复用 canonical 名，避免重复建实体。
    let entitiesMentioned = []
    try {
      const eventIds = dedup.filter((d) => d.event_id).map((d) => d.event_id).slice(0, 40)
      if (eventIds.length) {
        const ph = eventIds.map(() => '?').join(',')
        const rows = conn.prepare(`
          SELECT DISTINCT e.entity_id, e.canonical, e.entity_type, ee.role
          FROM event_entity ee JOIN entity e ON e.entity_id = ee.entity_id
          WHERE ee.event_id IN (${ph})
          ORDER BY e.entity_type, e.canonical
          LIMIT 50
        `).all(...eventIds)
        const seen = new Set()
        for (const r of rows) {
          if (seen.has(r.entity_id)) continue
          seen.add(r.entity_id)
          entitiesMentioned.push({
            entity_id: r.entity_id,
            canonical: r.canonical,
            entity_type: r.entity_type,
          })
        }
      }
    } catch { /* 吞，不影响主流程 */ }

    stats.queries++
    stats.lastMs = Date.now() - t0
    return {
      text,
      entities: entitiesMentioned,     // ★新增：实体指纹清单
      items: dedup.slice(0, k),
      search: {
        mode: mode.length ? [...new Set(mode)].join('+') : 'none',
        candidate_count: dedup.length,
        fallback_used: fallbackUsed,
        scanned: stats.lastScanned,
        ms: stats.lastMs,
      },
      truncated,
    }
  }

  /**
   * 渲染召回结果。
   * ★修复卡点 3：同一 (实体, slot) 的多条事件聚合成"当前值 + 变更次数"，
   *   避免模型面对 20 条 deploy_port 历史时推理过载（100 轮测试中单轮曾达 277s）。
   */
  function renderItems(items, budget) {
    // 1) 按 (primary_entity, slot_key) 聚合
    const groups = new Map()   // key -> { current, history: [], other }
    const passThrough = []     // 无 slot 的条目（L2 切片、history 事件）

    for (const it of items) {
      const slot = it.slot_key
      const ent = it.primary_entity_id
      if (!slot || !ent) { passThrough.push(it); continue }
      const key = `${ent}|${slot}`
      let g = groups.get(key)
      if (!g) { g = { current: null, history: [], slot, ent }; groups.set(key, g) }
      if (it.record_state === 'current') {
        if (!g.current || (it.event_ts ?? 0) > (g.current.event_ts ?? 0)) g.current = it
      } else {
        g.history.push(it)
      }
    }

    const lines = []
    let used = 0
    let truncated = false
    const push = (line) => {
      if (used + line.length + 1 > budget) { truncated = true; return false }
      lines.push(line); used += line.length + 1; return true
    }

    // 2) 先渲染聚合组（当前值优先展示）
    const groupList = [...groups.values()].sort((a, b) =>
      (b.current?.event_ts ?? 0) - (a.current?.event_ts ?? 0))
    for (const g of groupList) {
      const cur = g.current
      const body = (cur?.text || '').replace(/\s+/g, ' ').trim()
      if (!body) continue
      const ts = fmtDate(cur?.event_ts)
      // 历史摘要：只给次数 + 最近一次被取代的值，不逐条平铺
      let histNote = ''
      if (g.history.length) {
        const sorted = g.history.sort((a, b) => (b.event_ts ?? 0) - (a.event_ts ?? 0))
        const lastOld = (sorted[0]?.text || '').replace(/\s+/g, ' ').trim().slice(0, 40)
        histNote = `（历史另有 ${g.history.length} 条已被取代${lastOld ? `，上一条：${lastOld}` : ''}）`
      }
      if (!push(`[记忆｜${ts}｜当前] ${body}${histNote}`)) break
    }

    // 3) 再渲染无 slot 的条目
    for (const it of passThrough) {
      const body = (it.text || '').replace(/\s+/g, ' ').trim()
      if (!body) continue
      const ts = fmtDate(it.event_ts)
      const tag = it.kind === 'l2' ? (it.role === 'user' ? '我说' : '助手说') : '事件'
      if (!push(`[记忆｜${ts}｜${tag}] ${body}`)) break
    }

    return { text: lines.join('\n'), used, truncated }
  }

  /** 实体时间线 */
  async function timeline({ entity_id, anchor_entity_ids, since_ts, until_ts, limit, budget_chars, include_superseded, include_folded }) {
    const t0 = Date.now()
    await store.warmup
    const conn = db()
    const ids = new Set()
    const seeds = anchor_entity_ids || (entity_id ? [entity_id] : [])
    for (const id of seeds) for (const g of l3.resolveGroup(conn, id, ns)) ids.add(g)
    if (!ids.size) return { events: [], truncated: false }

    const rows = traceL4(conn, [...ids], {
      sinceTs: since_ts, untilTs: until_ts,
      includeSuperseded: !!include_superseded,
      includeFolded: !!include_folded,
      limit: limit ?? 200,
    })
    stats.lastMs = Date.now() - t0
    return {
      events: rows.map((r) => ({
        event_id: r.event_id, event_ts: r.event_ts,
        text: r.essence || r.decision || r.condition_text || '',
        essence: r.essence || '',
        event_type: r.event_type, event_kind: r.event_kind || 'atomic',
        slot_key: r.slot_key,
        record_state: r.record_state, timeline_state: r.timeline_state,
      })),
      truncated: rows.length >= (limit ?? 200),
    }
  }

  /** 实体模糊查找（双向匹配 + 别名 + 核心名） */
  async function findEntities({ query, limit = 10, namespace }) {
    const t0 = Date.now()
    await store.warmup
    const conn = db()
    const n = String(query || '').normalize('NFKC').trim()
    if (!n) return { results: [] }
    const nsArg = namespace || ns
    const nNorm = n.toLowerCase()

    // ★核心名：剥离占位前缀，用于跨前缀匹配
    //   例："示例-某人" -> "某人"
    const PREFIX_RE = /^(?:示例|占位)[- ]?/i
    const core = n.replace(PREFIX_RE, '').trim() || n
    const coreNorm = core.toLowerCase()

    // 双向 LIKE：
    //   canonical LIKE %query%   （实体名包含查询）
    //   ? LIKE %canonical%       （查询包含实体名，用于"示例-某人"查"某人"）
    const rows = conn.prepare(`
      SELECT entity_id, canonical, canonical_norm, entity_type, status
      FROM entity
      WHERE namespace = ?
        AND (
          canonical LIKE ? OR canonical_norm LIKE ?
          OR ? LIKE '%' || canonical || '%'
          OR canonical LIKE ? OR canonical_norm LIKE ?
        )
      ORDER BY (canonical_norm = ?) DESC,
               (canonical_norm = ?) DESC,
               length(canonical) ASC
      LIMIT ?
    `).all(
      nsArg,
      `%${n}%`, `%${nNorm}%`,              // 实体名包含查询
      n,                                    // 查询包含实体名
      `%${core}%`, `%${coreNorm}%`,        // 用核心名匹配（跨前缀）
      nNorm, coreNorm,
      limit,
    )

    // 别名补充匹配
    const aliasRows = conn.prepare(`
      SELECT DISTINCT e.entity_id, e.canonical, e.canonical_norm, e.entity_type, e.status
      FROM entity_alias a JOIN entity e ON e.entity_id = a.entity_id
      WHERE a.namespace = ? AND a.status='active'
        AND (a.normalized_alias LIKE ? OR ? LIKE '%' || a.normalized_alias || '%')
      LIMIT ?
    `).all(nsArg, `%${nNorm}%`, nNorm, limit)

    // 合并去重
    const seen = new Set()
    const merged = []
    for (const r of [...rows, ...aliasRows]) {
      if (seen.has(r.entity_id)) continue
      seen.add(r.entity_id)
      merged.push(r)
    }
    const finalRows = merged.slice(0, limit)

    const getAlias = conn.prepare("SELECT alias FROM entity_alias WHERE entity_id=? AND status='active' LIMIT 8")
    const results = finalRows.map((r) => {
      const resolved = l3.resolveOne(conn, r.entity_id, nsArg)
      return {
        entity_id: r.entity_id,
        canonical: r.canonical,
        entity_type: r.entity_type,
        status: r.status,
        resolved_entity_id: resolved,
        norm_group: l3.resolveGroup(conn, r.entity_id, nsArg),
        aliases: getAlias.all(r.entity_id).map((a) => a.alias),
      }
    })

    // ★主动检测未合并变体：结果里出现多个"核心名相同但 entity_id 不同"的实体时明确提示
    //   动机：实测模型不会主动做库维护，必须由工具返回直接指出"这里有重复待合并"
    let duplicateHint = null
    try {
      const PREFIX_RE = /^(?:示例|占位)[-\s]?/i
      const coreOf = (s) => String(s)
        .replace(PREFIX_RE, '')
        .trim()
        .toLowerCase()
        .replace(/[\s　_\-·.,，。、()（）\[\]【】*]/g, '')
      const byCore = new Map()
      for (const r of results) {
        const k = coreOf(r.canonical)
        if (!byCore.has(k)) byCore.set(k, [])
        byCore.get(k).push(r)
      }
      const dupGroups = [...byCore.values()]
        .filter((list) => list.length > 1)
        .map((list) => {
          // 对每组，检查是否已在同一 norm_group（已合并则不算待处理）
          const groups = new Set(list.map((x) => x.resolved_entity_id || x.entity_id))
          return { entities: list, merged: groups.size === 1 }
        })
        .filter((g) => !g.merged)

      if (dupGroups.length) {
        duplicateHint = {
          count: dupGroups.length,
          groups: dupGroups.map((g) => ({
            core: coreOf(g.entities[0].canonical),
            entities: g.entities.map((e) => ({
              entity_id: e.entity_id,
              canonical: e.canonical,
              entity_type: e.entity_type,
            })),
            suggestion: 'call memory_normalize_entities: source_entity_ids = 次要叫法, canonical_entity_id = 主名',
          })),
        }
      }
    } catch { /* 吞 */ }

    stats.lastMs = Date.now() - t0
    stats.entityQueries++
    return { results, duplicate_hint: duplicateHint }
  }

  /** 记忆库统计（覆盖服务版 17 张 + 插件增量 9 张全部表） */
  async function counts() {
    await store.warmup
    const conn = db()
    const out = {}
    const ALL = [
      // 服务版 17 张
      'schema_meta', 'persona', 'conversation', 'entity', 'raw_message', 'raw_block',
      'clean_slice', 'slice_member', 'raw_message_entity', 'entity_alias', 'event',
      'event_entity', 'event_source_ref', 'event_fold', 'event_embedding',
      'norm_mapping', 'norm_mapping_member',
      // 插件增量 9 张
      'l1_watermark', 'l1_turn', 'l1_anchor', 'l2_slice', 'l2_slice_member',
      'l2_postings', 'l2_token_stat', 'memory_meta', 'tombstone',
    ]
    for (const t of ALL) {
      try { out[t] = conn.prepare(`SELECT count(*) c FROM ${t}`).get().c } catch { out[t] = null }
    }
    return out
  }

  function snapshot() { return { ...stats } }

  return { recall, timeline, findEntities, counts, snapshot }
}

/**
 * ★P0-4：安全格式化时间戳。
 *   库里可能存有非法值（TEXT 亲和性、旧版本写入、外部数据），
 *   直接 new Date(x).toISOString() 会抛 RangeError 让整个 recall 崩掉。
 */
function fmtDate(ms) {
  if (ms === null || ms === undefined) return ''
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)
}