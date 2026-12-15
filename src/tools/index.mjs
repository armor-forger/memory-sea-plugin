// 3 个对外工具，对应原始三表设计：
//   实体表 { 实体号, 属性 }        —— 写事件时自动建档，查事件时返回
//   归一表 { 多实体号关联, 缘由, 置信度 } —— memory_merge
//   事件表 { 实体组, 事件, 时间, 折叠标记 } —— memory_write / memory_recall
//
// 设计原则（用户定义，逐条落实）：
//   ✗ 不要 role         —— 事件写清"谁对谁做了什么"就够了，事件表只有实体组
//   ✗ 不要 event_type   —— 最新事件即为当前状态，按时间排序自然分出现状
//   ✗ 不要 slot_key     —— 同上，不需要显式"取代"
//   ✗ 不要 aliases      —— 归一表管合并，搜任意名字都返回归一后序列
//   ✗ 不要 attrs        —— 属性就是实体表里的"属性"（名字+类型），不单列
//   ✗ 不要 event_ts 毫秒 —— 人类只说年月日时分
//   ✗ 不要 access_scope / confidence / source_refs / thread —— 单机无需或插件自动填
//
// defineTool 硬约束（实测）：
//   - 可选参数省略 required；output.schema 必须 additionalProperties
//   - parameters 里嵌套 object 必须显式 additionalProperties

const OBJ = (props) => ({ type: 'object', properties: props, additionalProperties: false })
const ARR = (items) => ({ type: 'array', items })
const MAP = (description) =>
  typeof description === 'string' && description
    ? { type: 'object', description, additionalProperties: true }
    : { type: 'object', additionalProperties: true }
const withDesc = (type, description) =>
  typeof description === 'string' && description ? { type, description } : { type }
const STR = (description) => withDesc('string', description)
const NUM = (description) => withDesc('number', description)
const BOOL = (description) => withDesc('boolean', description)

// 实体类型：不再限制枚举（模型会传 group/vehicle/location 等，强制归一成 other 会丢信息）
// 只做基本清洗：小写、去空白、限长
const KNOWN_TYPES = new Set(['person', 'org', 'project', 'item', 'concept', 'other'])
function normType(t) {
  const s = String(t || '').trim().toLowerCase()
  if (!s) return 'other'
  return s.slice(0, 20)
}

/** "示例" / "示例(person)" / "示例车牌(item)" → {canonical, entity_type, role} */
function parseEntitySpec(spec) {
  const s = String(spec ?? '').trim()
  if (!s) return null
  const m = s.match(/^(.+?)\s*[（(]\s*([a-zA-Z_\u4e00-\u9fff]+)\s*[）)]\s*$/)
  if (m) {
    return { canonical: m[1].trim(), entity_type: normType(m[2]), role: 'participant' }
  }
  return { canonical: s, entity_type: 'other', role: 'participant' }
}

/** ["张三(person)","李四"] → [{canonical,...}] */
function parseEntities(list) {
  const arr = Array.isArray(list) ? list : (list ? [list] : [])
  const out = []
  for (const x of arr) {
    const e = parseEntitySpec(typeof x === 'string' ? x : (x?.canonical ?? ''))
    if (e) out.push(e)
  }
  return out
}

/** "2026-05-15" / "2026-05-15 14:30" / "2026/5/15 14:30" / ISO → epoch ms */
function parseTime(str) {
  const s = String(str ?? '').trim()
  if (!s) return Date.now()
  let m = s.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T](\d{1,2})[:：](\d{1,2})(?:[:：](\d{1,2}))?)?/)
  if (m) {
    const [, y, mo, d, h, mi, sec] = m
    const t = new Date(+y, +mo - 1, +d, +(h || 0), +(mi || 0), +(sec || 0)).getTime()
    if (!isNaN(t)) return t
  }
  m = s.match(/^(\d{1,2})[-/月](\d{1,2})日?/)
  if (m) {
    const t = new Date(new Date().getFullYear(), +m[1] - 1, +m[2]).getTime()
    if (!isNaN(t)) return t
  }
  // ★只有时间（素材里常见 "15:56"）：用当天日期 + 该时刻，不退化成 now()
  m = s.match(/^(\d{1,2})[:：](\d{1,2})(?:[:：](\d{1,2}))?$/)
  if (m) {
    const now = new Date()
    const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), +m[1], +m[2], +(m[3] || 0)).getTime()
    if (!isNaN(t)) return t
  }
  const t = Date.parse(s)
  return isNaN(t) ? Date.now() : t
}

/** epoch ms → "2026-05-15 14:30" */
function fmtTime(ts) {
  if (!ts) return ''
  try {
    const d = new Date(Number(ts))
    if (isNaN(d.getTime())) return ''
    const p = (n) => String(n).padStart(2, '0')
    const hm = (d.getHours() || d.getMinutes()) ? ` ${p(d.getHours())}:${p(d.getMinutes())}` : ''
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}${hm}`
  } catch { return '' }
}

/**
 * 别名自动展开：query 里出现的实体名 → 该实体的所有别名。
 *
 * ★为什么必须在工具层做（而不是让模型在 prompt 里记着带别名）：
 *   `memory_search` 走的是 l2_postings 的 BM25 字面匹配，**不认实体归一**。
 *   实测：搜实体登记名命中的是模型自己的回答（回答里写了登记名），
 *        搜群聊显示名才命中真实群消息 —— 因为群消息里写的是显示名。
 *   把"请带上别名"写进 prompt 是错的：
 *     · 模型不知道哪些是别名
 *     · 每次都要自己查实体表，浪费 context
 *     · 模型会忘
 *   → 工具层直接展开，模型无感。
 *
 * 别名来源两处：
 *   ① entity_alias.alias
 *   ② norm_mapping_member 里被归一合并进来的实体名（如显示名并入登记名）
 */
function expandQueryAliases(db, query) {
  const extra = new Set()
  const matched = []
  const q = String(query || '')
  if (!q) return { extra: [], matched }
  try {
    const byEntity = new Map()
    for (const r of db.prepare(`
      SELECT e.entity_id, e.canonical, a.alias
      FROM entity e
      LEFT JOIN entity_alias a ON a.entity_id = e.entity_id AND a.status='active'
      WHERE e.status='active'
    `).all()) {
      if (!byEntity.has(r.entity_id)) byEntity.set(r.entity_id, { canonical: r.canonical, names: new Set([r.canonical]) })
      if (r.alias) byEntity.get(r.entity_id).names.add(r.alias)
    }
    for (const r of db.prepare(`
      SELECT nm.canonical_entity_id eid, e2.canonical name
      FROM norm_mapping_member m
      JOIN norm_mapping nm ON nm.mapping_id = m.mapping_id AND nm.status='active'
      JOIN entity e2 ON e2.entity_id = m.source_fingerprint_id
      WHERE m.is_canonical_self = 0
    `).all()) {
      const e = byEntity.get(r.eid)
      if (e && r.name) e.names.add(r.name)
    }
    for (const [, info] of byEntity) {
      const names = [...info.names].filter((n) => n && n.length >= 2)
      if (!names.length) continue
      if (names.some((n) => q.includes(n))) {
        matched.push(info.canonical)
        for (const n of names) extra.add(n)
      }
    }
  } catch { /* 表缺失 → 不展开 */ }
  return { extra: [...extra], matched }
}

/**
 * L2 原文检索（BM25 优先 + LIKE 兜底）。
 *
 * ★L2 范围：user + assistant（都是"界面上能看到的非折叠内容"）。
 * ★别名自动展开：见 expandQueryAliases。
 * ★排除当前会话：本次对话的内容已在上下文里，重复返回纯浪费，且会造成
 *   "检索自己的上一轮回答"的自指污染（C 组实测 60% 结果是模型自己的回答）。
 */
function searchL2(db, { query, limit = 8, maxCharsPerItem = 400, extraTerms = [], excludeSessionId = null }) {
  const q = String(query || '').trim()
  if (!q) return []
  const out = []
  const seen = new Set()

  // 拆词：原 query + 别名展开词
  const segments = q.split(/[\s，。、；：""''（）()【】\[\]…—\-·,.;:!?~`|]+/).filter(Boolean)
  const tokens = new Set()
  const pushTokens = (text) => {
    for (const seg of String(text).split(/[\s，。、；：""''（）()【】\[\]…—\-·,.;:!?~`|]+/).filter(Boolean)) {
      if (/^[a-zA-Z0-9]+$/.test(seg)) { tokens.add(seg.toLowerCase()); continue }
      if (seg.length <= 4) tokens.add(seg)
      for (let i = 0; i < seg.length - 1; i++) tokens.add(seg.slice(i, i + 2))
    }
  }
  pushTokens(q)
  for (const t of extraTerms) pushTokens(t)
  const tk = [...tokens].slice(0, 24)

  const sessFilter = excludeSessionId ? ' AND s.session_id <> ?' : ''
  const sessArg = excludeSessionId ? [excludeSessionId] : []

  // 1) BM25
  try {
    if (tk.length) {
      const ph = tk.map(() => '?').join(',')
      const rows = db.prepare(`
        SELECT p.l2_id, SUM(p.tf) AS tf, s.text, s.ts_start, s.role
        FROM l2_postings p
        JOIN l2_slice s ON s.l2_id = p.l2_id
        WHERE p.token IN (${ph}) AND s.status='active'${sessFilter.replace('s.session_id', 's.session_id')}
        GROUP BY p.l2_id
        ORDER BY tf DESC, s.ts_start DESC
        LIMIT ?
      `).all(...tk, ...sessArg, Math.max(limit * 3, 20))
      for (const r of rows) {
        if (seen.has(r.l2_id)) continue
        seen.add(r.l2_id)
        out.push({
          l2_id: r.l2_id, role: r.role,
          text: String(r.text || '').slice(0, maxCharsPerItem),
          time: fmtTime(r.ts_start), ts: r.ts_start, hits: r.tf,
        })
      }
    }
  } catch { /* 倒排缺失时走 LIKE */ }

  // 2) LIKE 兜底（用原 query 的词，别名词不参与，避免召回太散）
  if (out.length < limit) {
    try {
      const likeTerms = segments.slice(0, 3).map((s) => '%' + s + '%')
      if (likeTerms.length) {
        const where = likeTerms.map(() => 'text LIKE ?').join(' AND ')
        const rows = db.prepare(`
          SELECT l2_id, text, ts_start, role
          FROM l2_slice
          WHERE ${where} AND status='active'${excludeSessionId ? ' AND session_id <> ?' : ''}
          ORDER BY ts_start DESC
          LIMIT ?
        `).all(...likeTerms, ...sessArg, Math.max(limit * 2, 10))
        for (const r of rows) {
          if (seen.has(r.l2_id)) continue
          seen.add(r.l2_id)
          out.push({
            l2_id: r.l2_id, role: r.role,
            text: String(r.text || '').slice(0, maxCharsPerItem),
            time: fmtTime(r.ts_start), ts: r.ts_start, hits: 0,
          })
        }
      }
    } catch { /* 吞 */ }
  }

  out.sort((a, b) => (b.ts || 0) - (a.ts || 0))
  return out.slice(0, limit)
}

/** 远程共享记忆 → 注入/展示用文本块（其他智能体的共享事件，仅作背景） */
function formatRemoteRecall(rr, localIds) {
  if (!rr || !rr.ok) return ''
  const skip = localIds instanceof Set ? localIds : new Set()
  const all = Array.isArray(rr.items) ? rr.items : []
  // 去重：本地已有同一 event_id（同一件事）→ 不再重复列
  const items = all.filter((it) => !(it && it.event_id && skip.has(it.event_id)))
  const fresh = items.filter((it) => it)
  const lines = ['── 共享记忆（其他智能体写入，仅作背景）──']
  for (const it of fresh.slice(0, 12)) {
    const t = it.time || (it.event_ts ? fmtTime(it.event_ts) : '')
    const e = (it.entity_names || []).join('、')
    lines.push(`- ${t}${t ? ' ' : ''}${e ? '[' + e + '] ' : ''}${String(it.text || it.essence || '').slice(0, 140)}`)
  }
  if (!fresh.length && rr.text && !all.length) lines.push(String(rr.text).slice(0, 800))
  if (lines.length === 1) return ''
  return lines.join('\n')
}

export function registerTools({ defineTool, ctx, deps }) {
  const { l3, recall, stats, ingestor, store, backfill, reminder, threadLine, remote } = deps
  const registered = []

  function reg(def) {
    try {
      ctx.tools.register(defineTool(def))
      registered.push(def.name)
    } catch (err) {
      console.warn?.('memory-sea: register ' + def.name + ' failed: ' + err.message)
    }
  }

  /** 按名字查实体 id（★recall.findEntities 是 async，必须 await） */
  async function resolveByName(name) {
    try {
      const r = await recall.findEntities({ query: String(name || '').trim(), limit: 5 })
      const list = r?.results || []
      if (!list.length) return null
      const exact = list.find((e) => e.canonical === String(name).trim())
      return (exact || list[0])?.entity_id || null
    } catch { return null }
  }

  // ---------------- 事件表：写 ----------------

  reg({
    name: 'memory_write',
    description: '记一条事实。最新一条即当前状态。可附带实体备注，或折叠关系线。',
    parameters: {
      entities: ARR(STR('涉及的人/物，可带类型 如 张三(person)')),
      event: withDesc('string', '发生了什么，一句话说清'),
      note: STR('可选：给第一个实体补一句描述性备注（属性不明确的那种）'),
      time: STR('什么时候，如 2026-05-15 14:30；不填=现在'),
      fold: STR('可选：fold=把这几个实体间的事件折叠成里程碑；keep=标记已处理不再提醒'),
    },
    output: {
      schema: MAP('result'),
      render: (_a, v) => {
        if (v.error) return [{ type: 'text', text: 'FAILED: ' + v.error }]
        const n = (v.entities || []).length
        const dup = v.duplicate ? ' [dup]' : ''
        const noteTag = v.noteSaved ? ' +note' : ''
        const foldTag = v.folded ? ` +folded(${v.folded})` : (v.handled ? ' +handled' : '')
        const line = `ok ${(v.event_id || '').slice(0, 18)} ${n}ent${noteTag}${foldTag}${dup}`
        const fresh = (v.entities || []).filter((e) => e && e.created && e.canonical)
        if (!fresh.length) return [{ type: 'text', text: line }]
        const names = fresh.slice(0, 3).map((e) => e.canonical).join('、')
        return [{ type: 'text', text: line + `\n（新实体: ${names}）` }]
      },
    },
    async execute(args) {
      try {
        const entities = parseEntities(args.entities)
        if (!entities.length) return { event_id: '', duplicate: false, entities: [], error: 'entities 不能为空（至少一个涉及的人或物）' }
        const text = String(args.event ?? '').trim()
        const foldMode = String(args.fold ?? '').trim().toLowerCase()

        // ★fold="keep"：不折叠，打「已处理」标记（支持实体组 A&B&C）
        if (foldMode === 'keep') {
          if (entities.length < 2) return { event_id: '', duplicate: false, entities: [], error: 'keep 需要至少两个实体（标记这个实体组）' }
          const ids = []
          for (const e of entities) { const id = await resolveByName(e.canonical); if (id) ids.push(id) }
          if (ids.length < 2) return { event_id: '', duplicate: false, entities: [], error: '找不到这些实体' }
          const key = threadLine?.groupKey?.(ids) ?? [...ids].sort().join('|')
          const ok = threadLine?.markHandled?.(key) ?? false
          return { event_id: '', duplicate: false, entities: [], handled: ok, error: ok ? '' : '标记失败' }
        }

        // ★fold="fold"：把**整组**实体的 current 事件折叠成一条里程碑（支持 A&B&C）
        //   先查 threadLine 算出的组事件清单（组内并集，去重）；
        //   查不到（如组尚未达到提醒阈值）就退化成"这些实体涉及的并集"。
        let foldIds = []
        if (foldMode === 'fold') {
          if (!text) return { event_id: '', duplicate: false, entities: [], error: 'fold 需要 event 写里程碑摘要' }
          if (entities.length < 2) return { event_id: '', duplicate: false, entities: [], error: 'fold 需要至少两个实体' }
          await store.warmup
          const ids = []
          for (const e of entities) { const id = await resolveByName(e.canonical); if (id) ids.push(id) }
          if (ids.length < 2) return { event_id: '', duplicate: false, entities: [], error: '找不到这些实体' }

          // ★事件选择：只折叠「primary entity 与里程碑相同」的事件
          //
          // 为什么：折叠「甲 × 示例组织」这条线，讲的应该是甲做了什么。
          //   实测 6 条共同事件里混进了 primary=乙 的一条（乙请求延期被拒），
          //   它属于乙的线，折叠进来会把两条线揉成一团。
          //
          // 里程碑 primary = entities[0]（模型写的第一个实体）。
          // 加上这条过滤后成员 primary 天然一致，严格约束反而成立。
          const primaryEid = ids[0]
          const placeholders = ids.map(() => '?').join(',')
          try {
            const rows = store.db.prepare(`
              SELECT DISTINCT e.event_id FROM event e
              JOIN event_entity ee ON ee.event_id = e.event_id
              WHERE ee.entity_id IN (${placeholders})
                AND e.primary_entity_id = ?
                AND e.event_kind='atomic' AND e.timeline_state='active' AND e.record_state='current'
              ORDER BY e.event_ts DESC LIMIT 200
            `).all(...ids, primaryEid)
            foldIds = rows.map((r) => r.event_id)
          } catch { /* 吞 */ }
          if (foldIds.length < 2) {
            return {
              event_id: '', duplicate: false, entities: [],
              error: `主实体「${entities[0].canonical}」名下只有 ${foldIds.length} 条可折叠事件（需要至少 2 条）`,
            }
          }
        }

        const r = await l3.commitEvent({
          entities,
          essence: text || '(空)',
          event_ts: parseTime(args.time),
          ...(foldIds.length ? { fold_event_ids: foldIds, event_kind: 'milestone' } : {}),
        })

        // 备注
        let noteSaved = false
        const note = String(args.note ?? '').trim()
        if (note && entities[0]) {
          try {
            const nr = await l3.setEntityNote({
              canonical: entities[0].canonical,
              entity_type: entities[0].entity_type,
              note,
              event_ts: parseTime(args.time),
            })
            noteSaved = !!(nr && nr.event_id)
          } catch { /* 吞 */ }
        }
        try { reminder?.markCommitted?.() } catch { /* 吞 */ }
        // 远程共享（可选）：本地写成功后顺手推一条到中心（共享域）；失败不影响本地结果
        let shared = false
        if (remote?.enabled && remote.pushOnWrite) {
          try {
            const rr = await remote.writeEvent({
              entities: entities.map((e) => ({ canonical: e.canonical, entity_type: e.entity_type })),
              event: text || '(空)',
              time: args.time || undefined,
              note: note || undefined,
            })
            shared = !!(rr && rr.ok && rr.event_id)
          } catch { /* 吞：网络抖动不影响本地 */ }
        }
        return {
          event_id: r.event_id,
          duplicate: !!r.duplicate,
          entities: r.entities || [],
          noteSaved,
          folded: foldIds.length || 0,
          shared,
          error: '',
        }
      } catch (err) {
        return { event_id: '', duplicate: false, entities: [], error: err.message }
      }
    },
  })

  // ---------------- 事件表：查 ----------------

  reg({
    name: 'memory_recall',
    description: '查过去的记忆。query=按意思搜，entity=拉某实体的时间线。',
    parameters: {
      query: STR('要找什么，通常即用户的问题'),
      entity: STR('实体名，拉完整时间线'),
    },
    output: {
      schema: MAP('result'),
      render: (_a, v) => {
        if (v.error) return [{ type: 'text', text: 'FAILED: ' + v.error }]
        const lines = []
        if (v.text) lines.push(v.text)
        if (Array.isArray(v.items) && v.items.length) {
          for (const it of v.items) {
            const t = it.time || fmtTime(it.event_ts) || ''
            const e = (it.entity_names || []).join('、')
            const tag = it.event_kind === 'milestone' ? '[结果] ' : ''
            lines.push(`- ${t}${t ? ' ' : ''}${tag}${e ? '[' + e + '] ' : ''}${(it.text || it.essence || '').slice(0, 120)}`)
            // ★合并出的结果后面附过程摘要，让"过程保留"看得见
            if (it.event_kind === 'milestone' && it.process_count) {
              const preview = (it.process || []).map((p) => p.text).join('；')
              const more = it.process_count > (it.process || []).length
                ? `…（共 ${it.process_count} 条过程，仍完整保留可查）`
                : `（共 ${it.process_count} 条过程，仍完整保留可查）`
              lines.push(`    ↳ 过程：${preview}${more}`)
            }
          }
        }
        if (v.remoteText) {
          lines.push('')
          lines.push(v.remoteText)
        }
        if (Array.isArray(v.entities) && v.entities.length) {
          lines.push('')
          lines.push('[已注册实体]')
          for (const e of v.entities.slice(0, 20)) {
            const note = e.note ? `  — ${e.note}` : ''
            lines.push(`  ${e.canonical}(${e.entity_type || '?'})${note}`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') || '(没有找到相关记忆)' }]
      },
    },
    async execute(args) {
      try {
        const q = String(args.query ?? '').trim()
        const ent = String(args.entity ?? '').trim()
        if (!q && !ent) return { text: '', entities: [], items: [], mode: 'error', error: '至少给 query 或 entity' }

        // 给 entity → 拉时间线（★折叠后仍保留过程：里程碑会自动附过程摘要）
        if (ent) {
          const eid = await resolveByName(ent)
          if (!eid) return { text: '', entities: [], items: [], mode: 'timeline', error: `没找到实体「${ent}」` }
          const r = await recall.timeline({ entity_id: eid, limit: 100 })
          await store.warmup
          const items = []
          for (const e of (r.events || [])) {
            const it = {
              event_id: e.event_id,
              text: e.text || e.essence || '',
              time: fmtTime(e.event_ts),
              event_ts: e.event_ts,
              entity_names: [ent],
              event_kind: e.event_kind || 'atomic',
            }
            // 里程碑 → 补过程摘要（过程事件本身仍在库里，只是默认不单列）
            if (e.event_kind === 'milestone') {
              try {
                const members = store.db.prepare(`
                  SELECT ev.essence, ev.event_ts FROM event_fold f
                  JOIN event ev ON ev.event_id = f.member_event_id
                  WHERE f.milestone_event_id = ?
                  ORDER BY f.ordinal ASC
                `).all(e.event_id)
                it.process_count = members.length
                it.process = members.slice(0, 8).map((m) => ({
                  time: fmtTime(m.event_ts), text: String(m.essence || '').slice(0, 80),
                }))
              } catch { /* 吞 */ }
            }
            items.push(it)
          }
          // 远程共享（可选）：拉中心里其他智能体写的共享记忆（与本地同 event_id 的不重复列）
          let remoteText = ''
          if (remote?.enabled && remote.readShared) {
            try { remoteText = formatRemoteRecall(await remote.recall({ entity: ent, limit: 20 }), new Set(items.map((x) => x.event_id).filter(Boolean))) } catch { /* 吞 */ }
          }
          return { text: `## ${ent} 的时间线（${items.length} 条）`, entities: [], items, mode: 'timeline', remoteText, error: '' }
        }

        // 给 query → 按意思搜
        const r = await recall.recall({ query: q, limit: args.limit || 8 })
        const items = (r.items || []).map((it) => ({
          // L3 事件有 event_id；L2 兜底条目只有 l2_id —— 用 null 兜底，避免 undefined 让工具结果不是「无损 JSON」
          event_id: it.event_id || it.l2_id || null,
          text: it.essence || it.text || '',
          time: fmtTime(it.event_ts),
          event_ts: it.event_ts,
          entity_names: it.entity_names || [],
        }))
        // 填充实体备注（实体表的「备注」字段）
        let ents = r.entities || []
        try {
          const notes = l3.getEntityNotes ? l3.getEntityNotes(ents.map((e) => e.entity_id)) : {}
          ents = ents.map((e) => ({ ...e, note: notes[e.entity_id] || '' }))
        } catch { /* 吞 */ }
        // 远程共享（可选）：本地结果之外，再拉一份中心的共享记忆（同 event_id 去重）
        let remoteText = ''
        if (remote?.enabled && remote.readShared) {
          try { remoteText = formatRemoteRecall(await remote.recall({ query: q, limit: args.limit || 8 }), new Set(items.map((x) => x.event_id).filter(Boolean))) } catch { /* 吞 */ }
        }
        return {
          text: r.text || '',
          entities: ents,
          items,
          mode: 'search',
          remoteText,
          error: '',
        }
      } catch (err) {
        return { text: '', entities: [], items: [], mode: 'error', error: err.message }
      }
    },
  })

  // ---------------- 归一表：合并 ----------------

  // ---------------- 工具：L2 原文检索（D 组新增） ----------------
  //   prompt 里写「工具支持原文查询」，没有这个工具就对不上。
  //   L2 = 用户说的话 + 模型对用户的最终可见回答（ingestor 已过滤 reasoning/工具调用）。

  reg({
    name: 'memory_search',
    description: '按关键词检索对话原文（收到的消息 + 当时的回答，都带时间和发言人）。查历史细节用。',
    parameters: {
      query: withDesc('string', '要找什么，通常即用户的问题'),
      limit: NUM('最多返回几条（默认 8）'),
    },
    output: {
      schema: MAP('result'),
      render: (_a, v) => {
        if (v.error) return [{ type: 'text', text: 'FAILED: ' + v.error }]
        const items = v.items || []
        const remoteItems = v.remoteItems || []
        if (!items.length && !remoteItems.length) return [{ type: 'text', text: '（原文里没有找到相关内容）' }]
        const lines = items.map((it) => {
          const tag = it.role === 'assistant' ? '[当时回答]' : '[消息]'
          return `- ${it.time} ${tag} ${it.text}`
        })
        const expanded = (v.aliasesExpanded || []).length
          ? `（已自动展开别名：${v.aliasesExpanded.slice(0, 6).join('/')}）\n`
          : ''
        let out = `找到 ${items.length} 条原文：\n` + expanded + lines.join('\n')
        if (remoteItems.length) {
          const rlines = remoteItems.map((it) => {
            const tag = it.role === 'assistant' ? '[当时回答]' : '[消息]'
            return `- ${it.time || ''} ${tag} [共享] ${it.text}`
          })
          out += '\n── 共享原文（其他智能体写入，仅作背景）──\n' + rlines.join('\n')
        }
        return [{ type: 'text', text: out }]
      },
    },
    async execute(args) {
      try {
        const q = String(args.query ?? '').trim()
        if (!q) return { items: [], error: 'query 不能为空' }
        await store.warmup

        // ★别名自动展开：query 点到已知实体时，把它所有叫法加进检索词
        //   否则搜登记名搜不到群消息里的显示名
        const { extra, matched } = expandQueryAliases(store.db, q)

        // ★排除当前会话：本次对话已在上下文里，重复返回纯浪费
        const curSid = (() => {
          try { return deps.currentSessionId?.() ?? null } catch { return null }
        })()

        const items = searchL2(store.db, {
          query: q,
          limit: Math.min(Math.max(Number(args.limit) || 8, 1), 20),
          extraTerms: extra,
          excludeSessionId: curSid,
        })

        // 远程共享（可选）：合并中心里其他智能体写入的 L2 原文（按 l2_id 去重）
        let remoteItems = []
        if (remote?.enabled && remote.readShared && typeof remote.search === 'function') {
          try {
            const rr = await remote.search({ query: q, limit: Math.min(Math.max(Number(args.limit) || 8, 1), 20) })
            if (rr && rr.ok && Array.isArray(rr.items)) {
              const seen = new Set(items.map((x) => x.l2_id).filter(Boolean))
              remoteItems = rr.items.filter((it) => it && it.l2_id && !seen.has(it.l2_id))
            }
          } catch { /* 吞：网络抖动不影响本地检索 */ }
        }

        return { items, remoteItems, error: '', aliasesExpanded: extra, matchedEntities: matched }
      } catch (err) {
        return { items: [], error: err.message }
      }
    },
  })
  reg({
    name: 'memory_merge',
    description: '把这些名字标记为同一实体，搜任一个都返回合并后的事实。',
    parameters: {
      names: ARR(STR('指同一实体的名字')),
      canonical: STR('标准名，默认第一个'),
      reason: STR('为什么是同一个'),
    },
    output: {
      schema: MAP('result'),
      render: (_a, v) => [{
        type: 'text',
        text: v.error ? 'FAILED: ' + v.error
          : `ok merged ${(v.members || []).length} -> ${(v.canonical_entity_id || '').slice(0, 18)}`,
      }],
    },
    async execute(args) {
      try {
        const names = (Array.isArray(args.names) ? args.names : [args.names])
          .map((x) => String(x || '').trim()).filter(Boolean)
        if (names.length < 2) return { mapping_id: '', canonical_entity_id: '', members: [], error: '至少给两个名字才能合并' }

        await store.warmup
        // ★顺序很重要：先建/查齐所有实体，再确定 canonical，再算要合并哪些。
        //   旧代码先定 canon 再建实体，导致「canonical=甲 但甲还没建」时
        //   canon 回退到「乙」，方向反了 → sourceIds 算空 → 报"没有需要合并的其他实体"。
        const ids = []
        for (const n of names) {
          let eid = await resolveByName(n)
          if (!eid) {
            try { eid = l3.ensureEntity(store.db, { canonical: n, entity_type: 'other' }) } catch { /* 吞 */ }
          }
          ids.push({ name: n, id: eid })
        }
        const valid = ids.filter((x) => x.id)
        if (valid.length < 2) {
          return { mapping_id: '', canonical_entity_id: '', members: [], error: `只能找到 ${valid.length} 个实体，无法合并` }
        }
        // canonical：优先用模型指定的名字，其次第一个
        const canonName = String(args.canonical || '').trim() || names[0]
        const canon = valid.find((x) => x.name === canonName) || valid[0]
        const sourceIds = valid.map((x) => x.id).filter((id) => id !== canon.id)
        if (!sourceIds.length) {
          return { mapping_id: '', canonical_entity_id: canon.id, members: [], error: '这些名字已经是同一个实体' }
        }

        const r = await l3.normalizeEntities({
          source_entity_ids: sourceIds,
          canonical_entity_id: canon.id,
          rationale: String(args.reason || '').trim() || '模型判断这些名字指同一个实体',
        })
        // 远程共享（可选）：把合并也同步到中心
        let shared = false
        if (remote?.enabled && remote.pushOnWrite) {
          try {
            const rr = await remote.merge({ names, canonical: canon.name, reason: String(args.reason || '').trim() || undefined })
            shared = !!(rr && rr.ok)
          } catch { /* 吞 */ }
        }
        return { mapping_id: r.mapping_id, canonical_entity_id: r.canonical_entity_id, members: r.members, shared, error: '' }
      } catch (err) {
        return { mapping_id: '', canonical_entity_id: '', members: [], error: err.message }
      }
    },
  })

  // ---------------- 内部：不注册给模型 ----------------
  // stats / distill / forget / get_fold / find_entities / timeline / normalize 的完整能力
  // 都还在底层模块里，需要时可从这里调用；不暴露是为了让 schema 保持极简。

  return registered
}
