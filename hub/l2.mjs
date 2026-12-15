// hub/l2.mjs —— L2 切片入库 + 词面检索（纯函数模块，便于单测）
//
// ingestL2：把插件侧传来的会话切片写入 l2_slice。
//   - l2_id 确定性派生：'l2_' + hash32(namespace|session_id|role|ts|text)
//     → 同一载荷重复传 / 中心与本地同载荷，得到同一 id，配合 INSERT OR IGNORE 幂等去重
//   - owner persona 缺失时先补建（保持中心库 persona 一致，语义上 owner 指向 persona）
//
// searchL2：按空白拆词的词面 LIKE 检索，得分 = 命中词数，(得分 DESC, ts_start DESC)。
//   任何异常都返回 []，绝不抛。
import { hash32 } from '../src/hash.mjs'

const ROLES = ['user', 'assistant']
const SCOPES = ['private', 'shared', 'public']

/**
 * L2 切片入库（幂等）。
 * @param {object} p
 * @param {import('node:sqlite').DatabaseSync} p.db
 * @param {string} p.namespace
 * @param {string} p.owner            owner persona id（缺失时自动补建 persona 行）
 * @param {Array<{text:string, role?:'user'|'assistant', ts?:number, session_id?:string, access_scope?:string}>} p.slices
 * @param {number} [p.now=Date.now()] created_at 时间戳
 * @returns {{inserted:number, total:number}} inserted=实际新增行数；total=入参切片条数
 */
export function ingestL2({ db, namespace, owner, slices, now = Date.now() }) {
  const ns = String(namespace ?? '').trim() || 'default'
  const own = String(owner ?? '').trim() || 'hub'
  const list = Array.isArray(slices) ? slices : []

  // persona 缺失先补建（外键/一致性）；已存在则 IGNORE
  db.prepare(`INSERT OR IGNORE INTO persona(persona_id,name,namespace,created_at,updated_at)
              VALUES(?,?,?,?,?)`).run(own, own, ns, now, now)

  const ins = db.prepare(`INSERT OR IGNORE INTO l2_slice(
      l2_id,session_id,owner_persona_id,namespace,access_scope,text,chunk_hash,doc_len,
      projection_version,transform_version,role,status,ts_start,ts_end,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?, 'active',?,?,?)`)

  let inserted = 0
  let total = 0
  for (const s of list) {
    total++
    if (!s || typeof s !== 'object') continue
    const text = String(s.text ?? '').trim()
    if (!text) continue                                   // 空文本：跳过
    let role = s.role
    role = (role === undefined || role === null || role === '') ? 'user' : String(role).trim()
    if (!ROLES.includes(role)) continue                   // 非法 role：跳过
    const tsN = Number(s.ts)
    const ts = Number.isFinite(tsN) && tsN > 0 ? tsN : now
    const sessionId = String(s.session_id ?? '').trim() || `hub-${own}`
    const scope = SCOPES.includes(s.access_scope) ? s.access_scope : 'shared'
    const l2id = 'l2_' + hash32(`${ns}|${sessionId}|${role}|${ts}|${text}`)
    const r = ins.run(l2id, sessionId, own, ns, scope, text, hash32(text), text.length,
      1, 1, role, ts, ts, now)
    if (r.changes > 0) inserted++
  }
  return { inserted, total }
}

/**
 * 词面检索：query 按空白拆词，text LIKE '%词%' 命中任意一词即入选；得分=命中词数。
 * 排序 (得分 DESC, ts_start DESC)，取 limit 条。query 空 / 无命中 / 异常 → []。
 * @param {object} p
 * @param {import('node:sqlite').DatabaseSync} p.db
 * @param {string} p.namespace
 * @param {string} p.query
 * @param {number} [p.limit=8]
 * @returns {Array<{l2_id:string, text:string, role:string, session_id:string, ts:number, time:string}>}
 */
export function searchL2({ db, namespace, query, limit = 8 }) {
  try {
    const q = String(query ?? '').trim()
    if (!q) return []
    const words = q.split(/\s+/).filter(Boolean)
    if (!words.length) return []
    const ns = String(namespace ?? '').trim() || 'default'
    const lim = Math.min(50, Math.max(1, Math.floor(Number(limit) || 8)))

    // 词面里的 LIKE 通配符按字面转义（词面匹配，不当通配符用）
    const conds = words.map(() => `text LIKE ? ESCAPE '\\'`).join(' OR ')
    const rows = db.prepare(
      `SELECT l2_id, text, role, session_id, ts_start FROM l2_slice
       WHERE namespace=? AND status='active' AND (${conds})
       ORDER BY ts_start DESC`
    ).all(ns, ...words.map((w) => '%' + String(w).replace(/[%_\\]/g, '\\$&') + '%'))

    const scored = []
    for (const r of rows) {
      const t = String(r.text ?? '').toLowerCase()
      let score = 0
      for (const w of words) if (t.includes(String(w).toLowerCase())) score++
      if (score > 0) scored.push({ ...r, score })
    }
    scored.sort((a, b) => (b.score - a.score) || (Number(b.ts_start) - Number(a.ts_start)))

    return scored.slice(0, lim).map((r) => ({
      l2_id: r.l2_id,
      text: r.text,
      role: r.role,
      session_id: r.session_id,
      ts: r.ts_start,
      time: fmtDay(r.ts_start),
    }))
  } catch {
    return []
  }
}

function fmtDay(ms) {
  try { return new Date(Number(ms)).toISOString().slice(0, 10) } catch { return '' }
}