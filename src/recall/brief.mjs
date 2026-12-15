// S1 brief：会话首步「最近活动」便签（纯函数）
// 只读 db（db.prepare(sql).all(...)），不写库、不发网络、不依赖 DSH；
// 任何异常（空数据 / 坏查询）都返回空结果，绝不抛错。

const DAY_MS = 86400 * 1000
const TITLE = '【最近活动｜非当前事实，仅作参考】'
const MAX_LINES = 50          // 总行数上限（含标题行）
const ESSENCE_MAX = 80        // essence 截断长度
const NAME_MAX = 3            // 每行最多列几个实体名

const empty = () => ({ text: '', fps: [], count: 0 })

/** 安全日期：YYYY-MM-DD；非法时间戳返回 '' */
function fmtDate(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  try {
    return d.toISOString().slice(0, 10)
  } catch {
    return ''
  }
}

/**
 * 生成最近活动便签。
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db  只读使用
 * @param {number} [opts.now=Date.now()]  参考时间（ms）
 * @param {number} [opts.days=3]  时间窗口（天）
 * @param {number} [opts.maxItems=12]  最多取多少条事件
 * @param {number} [opts.budgetChars=2000]  总字符预算（标题行始终保留）
 * @returns {{ text: string, fps: string[], count: number }}
 *   text：拼好的文本（无数据时为 ''）；fps：列出事件的 event_id（顺序同文本）；count：事件条数
 */
export function buildBrief({ db, now = Date.now(), days = 3, maxItems = 12, budgetChars = 2000 } = {}) {
  try {
    if (!db || typeof db.prepare !== 'function') return empty()

    const since = Number(now) - Number(days) * DAY_MS
    const rows = db.prepare(`
      SELECT event_id, event_ts, essence
      FROM event
      WHERE event_ts >= ? AND record_state = 'current' AND timeline_state = 'active'
      ORDER BY event_ts DESC
      LIMIT ?
    `).all(since, maxItems)
    if (!rows.length) return empty()

    // 事件涉及的实体 canonical 名（去重、按名排序、最多 3 个）
    const nameStmt = db.prepare(`
      SELECT DISTINCT e.canonical AS name
      FROM event_entity ee JOIN entity e ON e.entity_id = ee.entity_id
      WHERE ee.event_id = ?
      ORDER BY e.canonical
      LIMIT ?
    `)

    const lines = [TITLE]            // 标题行始终保留
    let used = TITLE.length + 1      // 预留换行位
    const fps = []

    for (const ev of rows) {
      if (lines.length >= MAX_LINES) break

      let names = ''
      try {
        names = nameStmt.all(ev.event_id, NAME_MAX)
          .map((r) => String(r.name ?? '').trim())
          .filter(Boolean)
          .join('、')
      } catch {
        names = ''                   // 实体查询失败不影响出行
      }

      const body = String(ev.essence ?? '').trim().slice(0, ESSENCE_MAX) || '(无)'
      const date = fmtDate(ev.event_ts)
      const line = names
        ? `- ${date} [${names}] ${body}`
        : `- ${date} ${body}`

      if (used + line.length + 1 > budgetChars) break
      lines.push(line)
      used += line.length + 1
      fps.push(ev.event_id)
    }

    return { text: lines.join('\n'), fps, count: fps.length }
  } catch {
    return empty()
  }
}