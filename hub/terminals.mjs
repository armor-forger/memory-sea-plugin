// memory-sea hub —— 终端登记 / token / 审计（S4）
//
// 纯 Node 内置模块，文件存储，无依赖：
//   tokens.json  { tokens: [ { token, terminal_id, persona, created_at, revoked, revoked_at, last_seen_at } ] }
//   audit.jsonl  一行一条：{ ts, ...entry }（只记操作，不记原文）
// 所有函数都接受可选 now（毫秒时间戳）便于测试；异常时返回安全值，不抛。
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

function ensureDir(file) {
  try { mkdirSync(dirname(file), { recursive: true }) } catch { /* 已存在则忽略 */ }
}

export function loadTerminals({ file }) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (!data || !Array.isArray(data.tokens)) return { tokens: [] }
    return { tokens: data.tokens.filter((t) => t && typeof t === 'object') }
  } catch {
    return { tokens: [] }
  }
}

export function saveTerminals({ file, data }) {
  try {
    ensureDir(file)
    writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

export function registerTerminal({ file, terminal_id, persona, now = Date.now() }) {
  try {
    if (typeof terminal_id !== 'string' || !terminal_id.trim()) {
      return { ok: false, error: 'terminal_id required (non-empty string)' }
    }
    if (typeof persona !== 'string' || !persona.trim()) {
      return { ok: false, error: 'persona required (non-empty string)' }
    }
    const data = loadTerminals({ file })
    // token：randomBytes(24) → 48 位 hex；理论上撞车时重生成，保证同一 token 不重复
    let token = randomBytes(24).toString('hex')
    for (let i = 0; i < 10 && data.tokens.some((t) => t.token === token); i++) {
      token = randomBytes(24).toString('hex')
    }
    const entry = {
      token,
      terminal_id: terminal_id.trim(),
      persona: persona.trim(),
      created_at: now,
      revoked: false,
      revoked_at: null,
      last_seen_at: null,
    }
    data.tokens.push(entry)
    if (!saveTerminals({ file, data })) return { ok: false, error: 'write failed' }
    return { ok: true, terminal_id: entry.terminal_id, persona: entry.persona, token }
  } catch {
    return { ok: false, error: 'register failed' }
  }
}

export function verifyToken({ file, token, now = Date.now() }) {
  try {
    if (typeof token !== 'string' || !token) return { ok: false, error: 'invalid or revoked token' }
    const data = loadTerminals({ file })
    const t = data.tokens.find((x) => x.token === token)
    if (!t || t.revoked === true) return { ok: false, error: 'invalid or revoked token' }
    t.last_seen_at = now
    saveTerminals({ file, data })
    return { ok: true, terminal_id: t.terminal_id, persona: t.persona }
  } catch {
    return { ok: false, error: 'invalid or revoked token' }
  }
}

export function revokeToken({ file, token, now = Date.now() }) {
  try {
    if (typeof token !== 'string' || !token) return { ok: false, error: 'not found' }
    const data = loadTerminals({ file })
    // 按 token 或 terminal_id 都能吊销
    const t = data.tokens.find((x) => x.token === token || x.terminal_id === token)
    if (!t) return { ok: false, error: 'not found' }
    t.revoked = true
    t.revoked_at = now
    saveTerminals({ file, data })
    return { ok: true, revoked: true }
  } catch {
    return { ok: false, error: 'not found' }
  }
}

export function listTerminals({ file }) {
  try {
    const data = loadTerminals({ file })
    return data.tokens.map((t) => ({
      terminal_id: t.terminal_id,
      persona: t.persona,
      created_at: t.created_at,
      revoked: t.revoked === true,
      last_seen_at: t.last_seen_at === undefined ? null : t.last_seen_at,
      token: typeof t.token === 'string' && t.token ? t.token.slice(0, 8) + '...' : '',
    }))
  } catch {
    return []
  }
}

export function appendAudit({ auditFile, entry, now = Date.now() }) {
  try {
    if (!entry || typeof entry !== 'object') return false
    ensureDir(auditFile)
    appendFileSync(auditFile, JSON.stringify({ ts: now, ...entry }) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

export function readAudit({ auditFile, limit = 50 }) {
  try {
    const lines = readFileSync(auditFile, 'utf8').split('\n').filter((l) => l.trim())
    const out = []
    for (const line of lines) {
      try {
        const obj = JSON.parse(line)
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj)
      } catch { /* 坏行跳过 */ }
    }
    let n = Number(limit)
    if (!Number.isFinite(n)) n = 50
    n = Math.max(0, Math.floor(n))
    return n === 0 ? [] : out.slice(-n)
  } catch {
    return []
  }
}
