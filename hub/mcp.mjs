#!/usr/bin/env node
// memory-sea hub MCP 入口 —— 给不支持插件的 MCP 客户端用（stdio）
//
// 协议：MCP over stdio，JSON-RPC 2.0，一行一条消息（换行分隔）。
//   读 stdin → 处理 → 写 stdout；stdout 只允许 JSON-RPC 行，日志一律走 stderr。
//   没有 id 的消息是通知（如 notifications/initialized）→ 不响应。
//
// 4 个工具全部转发到「记忆中心」（hub.mjs 的 HTTP 端点）：
//   memory_write  → POST {HUB_URL}/event
//   memory_recall → POST {HUB_URL}/recall
//   memory_search → POST {HUB_URL}/search
//   memory_merge  → POST {HUB_URL}/merge
//
// 环境变量：
//   HUB_URL      中心地址，默认 http://127.0.0.1:8799
//   HUB_TOKEN    可选；非空时每个请求带 X-Api-Key
//   HUB_PERSONA  可选；调用方 persona，默认 mcp（带 X-Persona 头）
//
// 只用 Node 内置模块（node:readline / 全局 fetch / process），无 npm 依赖。
import readline from 'node:readline'

const HUB_URL = String(process.env.HUB_URL || 'http://127.0.0.1:8799').replace(/\/+$/, '')
const TOKEN = String(process.env.HUB_TOKEN || '')
const PERSONA = String(process.env.HUB_PERSONA || '').trim() || 'mcp'
const FETCH_TIMEOUT_MS = 15000

function log(...args) { console.error('[mcp]', ...args) }
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }) }
function replyError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }

// ---------------- 工具定义（tools/list 用） ----------------

const TOOLS = [
  {
    name: 'memory_write',
    description: '记一条事件（涉及的人/物 + 发生了什么）。最新一条即当前状态。',
    inputSchema: {
      type: 'object',
      properties: {
        entities: {
          type: 'array',
          items: { type: 'string' },
          description: '涉及的人/物，可带类型 如 甲(person)',
        },
        event: { type: 'string', description: '发生了什么，一句话说清' },
        time: { type: 'string', description: '什么时候，如 2026-05-15 14:30；不填=现在' },
        note: { type: 'string', description: '可选：给第一个实体补一句描述性备注（属性不明确的那种）' },
      },
      required: ['entities', 'event'],
    },
  },
  {
    name: 'memory_recall',
    description: '查过去的记忆：query=按意思搜 / entity=拉某实体时间线。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找什么，通常即用户的问题' },
        entity: { type: 'string', description: '实体名，拉完整时间线' },
        limit: { type: 'number', description: '最多返回几条（默认 8）' },
      },
      required: [],
    },
  },
  {
    name: 'memory_search',
    description: '按关键词检索对话原文（收到的消息 + 当时的回答，都带时间和发言人）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找什么，通常即用户的问题' },
        limit: { type: 'number', description: '最多返回几条（默认 8）' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_merge',
    description: '把这些名字标为同一实体（搜任一个都返回合并后的事实）。',
    inputSchema: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description: '指同一实体的名字（至少两个）',
        },
        canonical: { type: 'string', description: '标准名，默认第一个' },
        reason: { type: 'string', description: '为什么是同一个' },
      },
      required: ['names'],
    },
  },
]

// ---------------- 工具转发（tools/call 用） ----------------

const ROUTES = {
  memory_write: { path: '/event', fields: ['entities', 'event', 'time', 'note'] },
  memory_recall: { path: '/recall', fields: ['query', 'entity', 'limit'] },
  memory_search: { path: '/search', fields: ['query', 'limit'] },
  memory_merge: { path: '/merge', fields: ['names', 'canonical', 'reason'] },
}

function fmtDate(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  try { return new Date(n).toISOString().slice(0, 10) } catch { return '' }
}

/** 把中心响应拼成可读文本：有 text/items 就拼条目，否则原样 JSON */
function summarize(data) {
  if (!data || typeof data !== 'object') return String(data)
  const lines = []
  if (typeof data.text === 'string' && data.text.trim()) lines.push(data.text.trim())
  const items = Array.isArray(data.items) ? data.items : []
  for (const it of items) {
    if (!it || typeof it !== 'object') { lines.push('- ' + String(it)); continue }
    const t = it.time || fmtDate(it.event_ts)
    const ent = Array.isArray(it.entity_names) ? it.entity_names.join('、') : ''
    const tag = it.role === 'assistant' ? '[当时回答]' : it.role === 'user' ? '[消息]' : ''
    const body = String(it.text ?? it.essence ?? '').slice(0, 200)
    lines.push(`- ${t}${t ? ' ' : ''}${tag}${tag ? ' ' : ''}${ent ? '[' + ent + '] ' : ''}${body}`)
  }
  if (lines.length) return lines.join('\n')
  return JSON.stringify(data)
}

async function callTool(name, args) {
  const route = ROUTES[name]
  if (!route) {
    return { content: [{ type: 'text', text: 'unknown tool: ' + String(name) }], isError: true }
  }
  // 只带调用方给的字段（undefined/null 不发）
  const body = {}
  for (const f of route.fields) {
    const v = args?.[f]
    if (v !== undefined && v !== null) body[f] = v
  }
  const headers = { 'Content-Type': 'application/json', 'X-Persona': PERSONA }
  if (TOKEN) headers['X-Api-Key'] = TOKEN
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  let res
  try {
    res = await fetch(HUB_URL + route.path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
  } catch (err) {
    return { content: [{ type: 'text', text: '中心调用失败: ' + (err?.message || String(err)) }], isError: true }
  } finally {
    clearTimeout(timer)
  }
  const raw = await res.text().catch(() => '')
  let data = null
  try { data = JSON.parse(raw) } catch { data = null }
  if (!res.ok) {
    return { content: [{ type: 'text', text: `中心返回 HTTP ${res.status}: ${raw.slice(0, 300)}` }], isError: true }
  }
  if (!data || data.ok === false) {
    const msg = data && data.error ? String(data.error) : `中心返回不可用响应: ${raw.slice(0, 300)}`
    return { content: [{ type: 'text', text: msg }], isError: true }
  }
  return { content: [{ type: 'text', text: summarize(data) }], isError: false }
}

// ---------------- JSON-RPC 分发 ----------------

async function dispatch(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
  const id = msg.id
  const hasId = id !== undefined && id !== null
  const method = msg.method
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {}
  if (typeof method !== 'string') {
    if (hasId) replyError(id, -32600, 'Invalid Request')
    return
  }
  if (method === 'initialize') {
    if (hasId) reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'memory-sea-hub', version: '1.0.0' },
    })
    return
  }
  if (method === 'ping') {
    if (hasId) reply(id, {})
    return
  }
  if (method === 'tools/list') {
    if (hasId) reply(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = params.name
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    const result = await callTool(name, args)
    if (hasId) reply(id, result)
    return
  }
  if (hasId) replyError(id, -32601, 'Method not found')
}

// ---------------- 主循环 ----------------

const rl = readline.createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity })
rl.on('line', (line) => {
  const s = String(line || '').trim()
  if (!s) return
  let msg
  try { msg = JSON.parse(s) } catch { log('忽略非法 JSON 行'); return }
  dispatch(msg).catch((err) => log('dispatch 异常:', err?.message || err))
})
rl.on('close', () => { process.exit(0) })
process.stdin.on('error', () => { process.exit(0) })

log(`memory-sea mcp 就绪  hub=${HUB_URL}  persona=${PERSONA}  token=${TOKEN ? '已设置' : '无'}`)