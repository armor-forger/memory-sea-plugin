#!/usr/bin/env node
// memory-sea hub —— 记忆中心 HTTP 服务
//
// 与单机版插件**同一套核心**（同一份 src/、同一份 26 表 schema）：
//   写：POST /event   {entities, event, time?, note?, share?}   → {ok, event_id, entities}
//   读：POST /recall  {query?, entity?, limit?}                 → {ok, text, items, entities}
//   归一：POST /merge {names, canonical?, reason?}              → {ok, mapping_id, ...}
//   L2入库：POST /l2     {slices:[{text,role?,ts?,session_id?,access_scope?}]} → {ok, inserted}
//   L2检索：POST /search {query, limit?}                        → {ok, items}
//   导出：GET /export （L3 行，给本地空库恢复用）
//   调试：GET /events（最近事件）；GET /health
//
// 鉴权（两种模式，互斥）：
//   - HUB_TERMINALS 非空：终端登记 token 鉴权 —— X-Api-Key / Bearer → verifyToken()；
//     调用方 persona 强制为 token 的 persona（覆盖 X-Persona）；GET /terminals 返回终端列表（脱敏）。
//   - 否则：HUB_TOKEN 非空时要求 X-Api-Key / Bearer 等于它；persona 走 X-Persona 头（缺省用 HUB_PERSONA）。
//   owner 参与 event_id 派生 → 中心与本地同一事件 id 相同 → 可去重。
// 审计：HUB_AUDIT 非空时每个请求追加一条 {terminal_id, persona, op, count}（不记原文；失败忽略）。
//
// 环境变量：HUB_DATA_DIR / HUB_PORT / HUB_TOKEN / HUB_NAMESPACE / HUB_PERSONA
//           HUB_TERMINALS（terminals.json 路径）/ HUB_AUDIT（audit.jsonl 路径）—— 均可选，不设则维持旧行为
import http from 'node:http'
// 注：src/ 在仓库根（不在 hub/ 下），与 hub/l2.mjs 的 '../src/hash.mjs 一致
import { openStore } from '../src/store/index.mjs'
import { createL3 } from '../src/l3/index.mjs'
import { createRecall } from '../src/recall/index.mjs'
import { ingestL2, searchL2 } from './l2.mjs'
import { verifyToken, listTerminals, appendAudit } from './terminals.mjs'

const DATA_DIR = process.env.HUB_DATA_DIR || './data'
const PORT = Number(process.env.HUB_PORT || 8799)
const TOKEN = process.env.HUB_TOKEN || ''
const NS = process.env.HUB_NAMESPACE || 'default'
const OWNER = process.env.HUB_PERSONA || 'hub'
const TERMINALS_FILE = process.env.HUB_TERMINALS || ''
const AUDIT_FILE = process.env.HUB_AUDIT || ''

const logger = { warn() {}, info() {}, error() {}, debug() {} }
const store = openStore({ dataDir: DATA_DIR, logger })
await store.warmup

const BASE_CFG = {
  _namespace: NS,
  _ownerPersonaId: OWNER,
  recall: {
    candidates: 100, topK: 8, budgetChars: 2000, maxDfRatio: 0.05, maxScanRows: 50000,
    lexical: true, timeline: true, entityGraph: true,
    l2FallbackMaxItems: 2, l2FallbackMaxChars: 400,
  },
}

// 按调用方 persona 取实例（owner 影响 event_id 派生 → 与本地同一事件 id 相同）
const instCache = new Map()
function instances(owner) {
  const own = String(owner || '').trim() || OWNER
  let s = instCache.get(own)
  if (!s) {
    const cfg = { ...BASE_CFG, _ownerPersonaId: own }
    const l3i = createL3({ store, config: cfg })
    s = { l3: l3i, recall: createRecall({ store, config: cfg, l3: l3i }) }
    instCache.set(own, s)
  }
  return s
}
const defaultInst = instances(OWNER)

const EXPORT_TABLES = [
  'persona', 'conversation',
  'entity', 'entity_alias', 'event', 'event_entity', 'event_source_ref',
  'event_fold', 'norm_mapping', 'norm_mapping_member',
]

function send(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}
function readJson(req) {
  return new Promise((resolve) => {
    let buf = ''
    req.on('data', (c) => { buf += c; if (buf.length > 2e6) req.destroy() })
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')) } catch { resolve(null) } })
    req.on('error', () => resolve(null))
  })
}
function fmtTime(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  try { return new Date(n).toISOString().slice(0, 10) } catch { return '' }
}
function parseTime(v) {
  if (v === undefined || v === null || v === '') return Date.now()
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : Date.now()
}
function normEntities(arr) {
  const out = []
  for (const e of arr || []) {
    if (typeof e === 'string') {
      const s = e.trim()
      const m = s.match(/^(.+?)\((person|org|project|item|concept|place|event|other)\)$/)
      if (m) out.push({ canonical: m[1].trim(), entity_type: m[2], role: 'participant' })
      else if (s) out.push({ canonical: s, entity_type: 'other', role: 'participant' })
    } else if (e && typeof e === 'object' && e.canonical) {
      out.push({ canonical: String(e.canonical).trim(), entity_type: String(e.entity_type || 'other'), role: String(e.role || 'participant') })
    }
  }
  return out.filter((e) => e.canonical)
}
function mapItem(it) {
  return {
    event_id: it.event_id,
    text: it.essence || it.text || '',
    event_ts: it.event_ts,
    time: fmtTime(it.event_ts),
    entity_names: it.entity_names || [],
    event_kind: it.event_kind || 'atomic',
  }
}
async function resolveEntity(name, rc) {
  try {
    const r = await rc.findEntities({ query: String(name || '').trim(), limit: 5 })
    const list = r?.results || []
    return (list.find((x) => x.canonical === String(name).trim()) || list[0])?.entity_id || null
  } catch { return null }
}

async function handle(req, res, ctx) {
  const u = new URL(req.url, 'http://x')
  const path = u.pathname

  if (req.method === 'GET' && path === '/health') {
    try {
      const c = store.db.prepare('SELECT count(*) AS c FROM event').get().c
      return send(res, 200, { ok: true, service: 'memory-sea-hub', events: c })
    } catch { return send(res, 200, { ok: true, service: 'memory-sea-hub' }) }
  }

  // 调用方 persona（插件 remote 会带 X-Persona；缺省用 HUB_PERSONA）
  let persona = String(req.headers['x-persona'] || '').trim() || OWNER

  // 鉴权：HUB_TERMINALS 非空 → 终端登记 token（persona 强制为 token 的 persona，覆盖 X-Persona）；
  // 否则走原 HUB_TOKEN 逻辑（为空则不限，兼容旧模式）
  if (TERMINALS_FILE) {
    const k = String(req.headers['x-api-key'] || '') || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
    const v = verifyToken({ file: TERMINALS_FILE, token: k })
    if (!v.ok) {
      ctx.terminal_id = ''
      ctx.persona = ''
      return send(res, 401, { ok: false, error: 'unauthorized' })
    }
    ctx.terminal_id = v.terminal_id
    persona = v.persona
    ctx.persona = persona
  } else {
    if (TOKEN) {
      const k = String(req.headers['x-api-key'] || '') || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      if (k !== TOKEN) return send(res, 401, { ok: false, error: 'unauthorized' })
    }
    ctx.persona = persona
  }

  // 终端列表（仅 HUB_TERMINALS 配置时注册；已过上方鉴权；token 脱敏）
  if (TERMINALS_FILE && req.method === 'GET' && path === '/terminals') {
    return send(res, 200, { ok: true, terminals: listTerminals({ file: TERMINALS_FILE }) })
  }

  const I = instances(persona)

  // L2 切片入库（插件 remote 写会话切片；幂等，同载荷重复传不重复插）
  if (req.method === 'POST' && path === '/l2') {
    const body = await readJson(req)
    if (!body || !Array.isArray(body.slices)) return send(res, 400, { ok: false, error: 'slices required' })
    try {
      const owner = persona // 终端模式下已被强制为 token 的 persona；旧模式等于 X-Persona || OWNER
      const r = ingestL2({ db: store.db, namespace: NS, owner, slices: body.slices, now: Date.now() })
      return send(res, 200, { ok: true, inserted: r.inserted })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  // L2 词面检索（得分=命中词数，ts 倒序）
  if (req.method === 'POST' && path === '/search') {
    const body = await readJson(req) || {}
    const q = String(body.query ?? '').trim()
    if (!q) return send(res, 400, { ok: false, error: 'query required' })
    try {
      const limit = Math.min(50, Math.max(1, Number(body.limit) || 8))
      const items = searchL2({ db: store.db, namespace: NS, query: q, limit })
      return send(res, 200, { ok: true, items })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  if (req.method === 'POST' && path === '/event') {
    const body = await readJson(req)
    if (!body) return send(res, 400, { ok: false, error: 'bad json' })
    const entities = normEntities(body.entities)
    const text = String(body.event ?? '').trim()
    if (!entities.length) return send(res, 400, { ok: false, error: 'entities required' })
    if (!text) return send(res, 400, { ok: false, error: 'event required' })
    try {
      const r = await I.l3.commitEvent({ entities, essence: text, event_ts: parseTime(body.time) })
      if (body.note && entities[0]) {
        try {
          await I.l3.setEntityNote({
            canonical: entities[0].canonical, entity_type: entities[0].entity_type,
            note: String(body.note), event_ts: parseTime(body.time),
          })
        } catch { /* ignore */ }
      }
      return send(res, 200, { ok: true, event_id: r.event_id, duplicate: !!r.duplicate, entities: r.entities || [] })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  if (req.method === 'POST' && path === '/recall') {
    const body = await readJson(req) || {}
    const q = String(body.query ?? '').trim()
    const ent = String(body.entity ?? '').trim()
    const limit = Math.min(50, Math.max(1, Number(body.limit) || 8))
    try {
      if (ent) {
        const eid = await resolveEntity(ent, I.recall)
        if (!eid) return send(res, 200, { ok: true, text: '', items: [], entities: [] })
        const tl = await I.recall.timeline({ entity_id: eid, limit: 100 })
        const items = (tl.events || []).map((e) => mapItem({ ...e, entity_names: [ent] }))
        return send(res, 200, { ok: true, text: `## ${ent} 的时间线（${items.length} 条）`, items, entities: [] })
      }
      if (!q) return send(res, 400, { ok: false, error: 'need query or entity' })
      const r = await I.recall.recall({ query: q, limit })
      const items = (r.items || []).map(mapItem)
      return send(res, 200, { ok: true, text: r.text || '', items, entities: r.entities || [] })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  if (req.method === 'POST' && path === '/merge') {
    const body = await readJson(req) || {}
    const names = (Array.isArray(body.names) ? body.names : [body.names]).map((s) => String(s || '').trim()).filter(Boolean)
    if (names.length < 2) return send(res, 400, { ok: false, error: 'need >= 2 names' })
    try {
      const ids = []
      for (const n of names) {
        let eid = await resolveEntity(n, I.recall)
        if (!eid) { try { eid = I.l3.ensureEntity(store.db, { canonical: n, entity_type: 'other' }) } catch { /* ignore */ } }
        ids.push({ name: n, id: eid })
      }
      const valid = ids.filter((x) => x.id)
      if (valid.length < 2) return send(res, 200, { ok: false, error: 'not enough entities' })
      const canonName = String(body.canonical || '').trim() || names[0]
      const canon = valid.find((x) => x.name === canonName) || valid[0]
      const sourceIds = valid.map((x) => x.id).filter((id) => id !== canon.id)
      if (!sourceIds.length) return send(res, 200, { ok: true, mapping_id: '', canonical_entity_id: canon.id, members: [] })
      const r = await I.l3.normalizeEntities({
        source_entity_ids: sourceIds,
        canonical_entity_id: canon.id,
        rationale: String(body.reason || '').trim() || 'hub merge',
      })
      return send(res, 200, { ok: true, mapping_id: r.mapping_id, canonical_entity_id: r.canonical_entity_id, members: r.members || [] })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  if (req.method === 'GET' && path === '/export') {
    try {
      const tables = {}
      for (const t of EXPORT_TABLES) {
        try { tables[t] = store.db.prepare('SELECT * FROM ' + t).all() } catch { tables[t] = [] }
      }
      return send(res, 200, { ok: true, tables })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  if (req.method === 'GET' && path === '/events') {
    try {
      const rows = store.db.prepare(`
        SELECT event_id, event_ts, essence, event_kind, record_state FROM event
        ORDER BY event_ts DESC LIMIT 50`).all()
      return send(res, 200, { ok: true, events: rows.map((r) => ({ event_id: r.event_id, time: fmtTime(r.event_ts), text: r.essence, kind: r.event_kind })) })
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  return send(res, 404, { ok: false, error: 'not found' })
}

http.createServer((req, res) => {
  const ctx = { terminal_id: '', persona: '' }
  handle(req, res, ctx)
    .catch((err) => { try { send(res, 500, { ok: false, error: String(err?.message || err) }) } catch { /* ignore */ } })
    .finally(() => {
      // 审计：成功/失败都记；失败绝不影响响应（appendAudit 自身不抛，仍兜底 try/catch）
      if (!AUDIT_FILE) return
      try {
        let p = req.url
        try { p = new URL(req.url, 'http://x').pathname } catch { /* 用原始 url */ }
        appendAudit({
          auditFile: AUDIT_FILE,
          entry: { terminal_id: ctx.terminal_id || '', persona: ctx.persona || '', op: req.method + ' ' + p, count: 1 },
        })
      } catch { /* 审计失败忽略 */ }
    })
}).listen(PORT, '0.0.0.0', () => {
  console.log(`memory-sea hub listening on :${PORT}  data=${DATA_DIR}  ns=${NS}  persona=${OWNER}`)
})
