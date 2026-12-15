/**
 * 实体组关系线（thread）：多实体共同事件聚合
 *
 * 设计意图（用户定义）：实体组 A&B、M&N、甚至 A&B&C。
 * 当组内实体之间的共同事件数 > 5 时，注入「折叠提醒」。
 *
 * 为什么是"组"而不是"对"：
 *   A&B 共现 6 次、A&C 共现 7 次，本质是同一条关系（A 在中间），
 *   拆成两个对会让模型折叠两次、产生两条碎片化里程碑。
 *   正确做法：用连通分量把 {A,B} 和 {A,C} 合成 {A,B,C}，一次折叠。
 *
 * 闭环设计：
 *   注入提醒 → 模型二选一
 *     ├─ fold="fold"  折叠整组事件成里程碑（event_kind=milestone, 成员 timeline_state=folded）
 *     └─ fold="keep"  打「已处理」标记（memory_meta: thread.handled.<组键>=1），不再提醒
 *
 * 组键 = 组内实体 id 排序后 join('|')，保证同一组无论发现顺序如何都得到相同键。
 */

const META_INJECTED = 'thread.injected.'
const META_HANDLED = 'thread.handled.'

const DEFAULT_THRESHOLD = 5

export function createThreadDetector({ store, config, logger }) {
  const cfg = config.threadLine || {}
  const enabled = cfg.enabled !== false
  const threshold = cfg.minEvents ?? DEFAULT_THRESHOLD
  const topN = cfg.topN ?? 3
  const maxAgeDays = cfg.maxAgeDays ?? 3650
  const maxGroupSize = cfg.maxGroupSize ?? 6   // 组太大没有折叠价值，也容易误合

  /** 注入去重（进程内；key=sessionId） */
  const injectedBySession = new Map()

  function metaGet(key) {
    try {
      const r = store.db.prepare('SELECT v FROM memory_meta WHERE k=?').get(key)
      return r ? r.v : null
    } catch { return null }
  }

  function metaSet(key, val) {
    try {
      store.db.prepare(`INSERT INTO memory_meta(k,v) VALUES(?,?)
                        ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run(key, Number(val) || 0)
    } catch { /* 吞 */ }
  }

  /** 组键：实体 id 排序后连接，保证稳定 */
  function groupKey(ids) {
    return [...ids].sort().join('|')
  }

  function isHandled(key) {
    try { return metaGet(META_HANDLED + key) != null } catch { return false }
  }

  function markHandled(key) {
    try { metaSet(META_HANDLED + key, 1); return true } catch { return false }
  }

  /**
   * 找实体组：
   *   1) 先算两两共现次数（>= threshold 的边）
   *   2) 用连通分量把边合并成组（最多 maxGroupSize 个实体）
   *   3) 每组统计：组内所有事件（去重）、时间范围、最近摘要
   */
  function findGroups({ sinceTs = 0, limit = 200 } = {}) {
    if (!enabled) return []
    try {
      const conn = store.db
      const cutoff = sinceTs || (Date.now() - maxAgeDays * 86400000)

      // 1) 两两共现 >= threshold 的边
      const edges = conn.prepare(`
        SELECT e1.entity_id AS a, e2.entity_id AS b, COUNT(DISTINCT e1.event_id) AS cnt
        FROM event_entity e1
        JOIN event_entity e2 ON e1.event_id = e2.event_id AND e1.entity_id < e2.entity_id
        JOIN event ev ON ev.event_id = e1.event_id
        WHERE ev.record_state='current' AND ev.timeline_state='active' AND ev.event_ts >= ?
        GROUP BY e1.entity_id, e2.entity_id
        HAVING cnt >= ?
        ORDER BY cnt DESC
        LIMIT 400
      `).all(cutoff, threshold)

      if (!edges.length) return []

      // 2) 连通分量（并查集）
      const parent = new Map()
      const find = (x) => {
        if (!parent.has(x)) parent.set(x, x)
        let p = parent.get(x)
        while (p !== parent.get(p)) p = parent.get(p)
        parent.set(x, p)
        return p
      }
      const union = (a, b) => {
        const ra = find(a), rb = find(b)
        if (ra !== rb) parent.set(ra, rb)
      }
      const edgeCnt = new Map()   // 组内累计共现（用于展示强度）
      for (const e of edges) {
        union(e.a, e.b)
        const k = groupKey([e.a, e.b])
        edgeCnt.set(k, (edgeCnt.get(k) || 0) + e.cnt)
      }

      // 收集每个根的成员
      const groups = new Map()
      for (const id of parent.keys()) {
        const root = find(id)
        if (!groups.has(root)) groups.set(root, new Set())
        groups.get(root).add(id)
      }

      const getEnt = conn.prepare('SELECT canonical, entity_type FROM entity WHERE entity_id=?')
      const stmtEvents = conn.prepare(`
        SELECT DISTINCT ev.event_id, ev.essence, ev.event_ts
        FROM event ev
        JOIN event_entity ee ON ee.event_id = ev.event_id
        WHERE ee.entity_id = ?
          AND ev.record_state='current' AND ev.timeline_state='active' AND ev.event_ts >= ?
      `)

      const out = []
      for (const memberSet of groups.values()) {
        const ids = [...memberSet]
        if (ids.length < 2 || ids.length > maxGroupSize) continue
        const key = groupKey(ids)
        if (isHandled(key)) continue   // 已处理，不再提醒

        // 组内所有事件（去重）
        const seen = new Map()
        for (const id of ids) {
          for (const ev of stmtEvents.all(id, cutoff)) {
            if (!seen.has(ev.event_id)) seen.set(ev.event_id, ev)
          }
        }
        const events = [...seen.values()].sort((a, b) => a.event_ts - b.event_ts)
        if (events.length < threshold) continue   // 组的总事件数也要达标

        const members = ids.map((id) => {
          const e = getEnt.get(id)
          return { id, name: e?.canonical || id.slice(0, 12), type: e?.entity_type || 'other' }
        }).filter((m) => m.name)

        const last = events[events.length - 1]
        out.push({
          key,
          members,
          count: events.length,
          eventIds: events.map((e) => e.event_id),
          firstTs: events[0].event_ts,
          lastTs: last.event_ts,
          recentText: String(last.essence || '').slice(0, 60),
          a: members[0], b: members[1],   // 兼容旧字段
        })
      }

      out.sort((x, y) => y.count - x.count)
      return out.slice(0, limit)
    } catch (err) {
      logger?.warn?.('[memory-sea] findGroups error: ' + err.message)
      return []
    }
  }

  /** 兼容旧名 */
  function findThreads(opts) { return findGroups(opts) }

  /**
   * 生成折叠提醒块（只含还没注入过、且未处理的组）
   * @param {object} session DSH Session
   * @param {string[]} focusEntityIds 本 turn 召回实体（有则只报相关组）
   */
  function buildThreadBlock(session, focusEntityIds = []) {
    if (!enabled) return null
    const sid = session?.id || 'unknown'
    let groups = findGroups()
    if (!groups.length) return null

    if (Array.isArray(focusEntityIds) && focusEntityIds.length) {
      const set = new Set(focusEntityIds)
      groups = groups.filter((g) => g.members.some((m) => set.has(m.id)))
    }
    if (!groups.length) return null

    // ★注入去重：memory_meta.v 是 INTEGER（存不了 JSON），改用进程内 Map。
    //   注入块只需要"同一进程同一会话内不重复"即可，跨进程重启重新提醒一次无害。
    if (!injectedBySession.has(sid)) injectedBySession.set(sid, {})
    const injected = injectedBySession.get(sid)
    const fresh = groups.filter((g) => String(injected[g.key] ?? '') !== String(g.count))
    if (!fresh.length) return null

    const picked = fresh.slice(0, topN)
    const lines = picked.map((g) => {
      const names = g.members.map((m) => m.name).join(' & ')
      const d1 = new Date(g.firstTs).toISOString().slice(0, 10)
      const d2 = new Date(g.lastTs).toISOString().slice(0, 10)
      const span = d1 === d2 ? d1 : `${d1}~${d2}`
      return `[实体组] ${names}：${g.count} 件事（${span}）${g.recentText ? '｜最近：' + g.recentText : ''}`
    })

    for (const g of picked) injected[g.key] = g.count

    const actions = [
      '【合并决策】这组实体之间已积累了 N 件事。过程不需要删，值得做的只有一件事：',
      '  把这些过程**合并出一条结果**（谁做成了什么、最终怎样），过程原文保留、随时可查。',
      '  · 合并出结果：memory_write(entities=["A","B"], event="结果是什么", fold="fold")',
      '    生成一条里程碑；组内过程事件标记为已合并，仍可用 memory_recall 展开',
      '  · 无法合并：memory_write(entities=["A","B"], event="", fold="keep")',
      '    这些事没有共同结果，标记为「无法折叠」，以后不再提醒这一组',
    ].join('\n')

    return {
      id: 'msg_thread_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
      role: 'user',
      content: [{
        type: 'text',
        text: '【合并提醒｜非当前事实，仅作参考】\n' + lines.join('\n') + '\n' + actions,
      }],
      source: {
        kind: 'memory-sea:thread',
        groups: picked.map((g) => ({ key: g.key, names: g.members.map((m) => m.name), count: g.count })),
      },
    }
  }

  /** 按实体 id 集合找到组 */
  function findGroupByKey(key) {
    const all = findGroups()
    return all.find((g) => g.key === key) || null
  }

  /** 按实体名列表找到组（名字 → id → 组键） */
  async function findGroupByNames(names) {
    try {
      const ids = []
      for (const n of names) {
        const r = store.db.prepare(
          'SELECT entity_id FROM entity WHERE canonical_norm=? AND status=\'active\' LIMIT 1'
        ).get(String(n).trim().toLowerCase())
        if (r) ids.push(r.entity_id)
      }
      if (ids.length < 2) return null
      const key = groupKey(ids)
      const all = findGroups()
      return all.find((g) => g.key === key) || null
    } catch { return null }
  }

  function snapshot() {
    return { enabled, threshold, topN, maxAgeDays, maxGroupSize }
  }

  return {
    findGroups, findThreads, buildThreadBlock,
    markHandled, isHandled, findGroupByKey, findGroupByNames,
    groupKey, snapshot, META_HANDLED,
  }
}
