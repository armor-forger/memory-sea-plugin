// terminals 测试：登记 / 验证 / 吊销 / 脱敏 / 审计（S4）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadTerminals, saveTerminals, registerTerminal, verifyToken,
  revokeToken, listTerminals, appendAudit, readAudit,
} from '../hub/terminals.mjs'

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'ms-term-'))
}

test('registerTerminal：返回 ok + 48 位 hex token，文件里有一条', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'tokens.json')
    const r = registerTerminal({ file, terminal_id: '终端A', persona: '甲', now: 1700000000000 })
    assert.equal(r.ok, true, '应返回 ok，实际: ' + JSON.stringify(r))
    assert.equal(r.terminal_id, '终端A')
    assert.equal(r.persona, '甲')
    assert.match(r.token, /^[0-9a-f]{48}$/, 'token 应为 48 位 hex，实际: ' + r.token)
    const data = loadTerminals({ file })
    assert.equal(data.tokens.length, 1)
    const t = data.tokens[0]
    assert.equal(t.token, r.token)
    assert.equal(t.terminal_id, '终端A')
    assert.equal(t.persona, '甲')
    assert.equal(t.created_at, 1700000000000)
    assert.equal(t.revoked, false)
    assert.equal(t.revoked_at, null)
    assert.equal(t.last_seen_at, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('registerTerminal：校验——空/非字符串 terminal_id 或 persona 返回 ok:false', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'tokens.json')
    assert.equal(registerTerminal({ file, terminal_id: '', persona: '甲' }).ok, false)
    assert.equal(registerTerminal({ file, terminal_id: '终端A', persona: '' }).ok, false)
    assert.equal(registerTerminal({ file, terminal_id: '终端A', persona: 123 }).ok, false)
    assert.equal(loadTerminals({ file }).tokens.length, 0, '失败的登记不应写文件')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('registerTerminal：登记两个终端，token 不重复', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'tokens.json')
    const a = registerTerminal({ file, terminal_id: '终端B', persona: '乙', now: 1 })
    const b = registerTerminal({ file, terminal_id: '终端C', persona: '丙', now: 2 })
    assert.ok(a.ok && b.ok)
    assert.notEqual(a.token, b.token, '两个终端的 token 应不同')
    assert.equal(loadTerminals({ file }).tokens.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('saveTerminals/loadTerminals：往返一致（父目录自动创建）', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'nested', 'tokens.json')
    saveTerminals({ file, data: { tokens: [{ token: 'f'.repeat(48), terminal_id: '终端D', persona: '丁', created_at: 1, revoked: false, revoked_at: null, last_seen_at: 2 }] } })
    const data = loadTerminals({ file })
    assert.equal(data.tokens.length, 1)
    assert.equal(data.tokens[0].terminal_id, '终端D')
    assert.equal(data.tokens[0].last_seen_at, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyToken：正确 token 返回 ok 并更新 last_seen_at', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'tokens.json')
    const reg = registerTerminal({ file, terminal_id: '终端E', persona: '戊', now: 1000 })
    const v = verifyToken({ file, token: reg.token, now: 2000 })
    assert.equal(v.ok, true)
    assert.equal(v.terminal_id, '终端E')
    assert.equal(v.persona, '戊')
    const t = loadTerminals({ file }).tokens[0]
    assert.equal(t.last_seen_at, 2000, 'last_seen_at 应更新为 now')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyToken：错 token / 空 token 返回 ok:false', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'tokens.json')
    registerTerminal({ file, terminal_id: '终端F', persona: '己', now: 1000 })
    const wrong = verifyToken({ file, token: 'f'.repeat(48), now: 2000 })
    assert.equal(wrong.ok, false)
    assert.equal(wrong.error, 'invalid or revoked token')
    const empty = verifyToken({ file, token: '', now: 2000 })
    assert.equal(empty.ok, false)
    assert.equal(loadTerminals({ file }).tokens[0].last_seen_at, null, '失败验证不应动 last_seen_at')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('revokeToken：吊销后 verifyToken 返回 ok:false；按 terminal_id 也能吊销', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'tokens.json')
    const reg = registerTerminal({ file, terminal_id: '终端G', persona: '庚', now: 1000 })
    const rv = revokeToken({ file, token: reg.token, now: 2000 })
    assert.equal(rv.ok, true)
    assert.equal(rv.revoked, true)
    const v = verifyToken({ file, token: reg.token, now: 3000 })
    assert.equal(v.ok, false, '吊销后验证应失败')
    assert.equal(v.error, 'invalid or revoked token')
    const t = loadTerminals({ file }).tokens[0]
    assert.equal(t.revoked, true)
    assert.equal(t.revoked_at, 2000)

    // 按 terminal_id 吊销
    const reg2 = registerTerminal({ file, terminal_id: '终端H', persona: '辛', now: 1000 })
    assert.equal(revokeToken({ file, token: '终端H', now: 2500 }).ok, true)
    assert.equal(verifyToken({ file, token: reg2.token }).ok, false)
    // 不存在的吊销 → not found
    const miss = revokeToken({ file, token: 'no-such-token', now: 3000 })
    assert.equal(miss.ok, false)
    assert.equal(miss.error, 'not found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listTerminals：token 脱敏（前 8 位 + ...，不含完整 token）', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'tokens.json')
    const reg = registerTerminal({ file, terminal_id: '终端I', persona: '壬', now: 1000 })
    registerTerminal({ file, terminal_id: '终端J', persona: '癸', now: 2000 })
    const list = listTerminals({ file })
    assert.equal(list.length, 2)
    const item = list.find((x) => x.terminal_id === '终端I')
    assert.ok(item, '应找到 终端I')
    assert.equal(item.token, reg.token.slice(0, 8) + '...', '应显示前 8 位 + ...')
    assert.ok(item.token.endsWith('...'))
    assert.ok(!JSON.stringify(list).includes(reg.token), '列表不得含完整 token')
    assert.equal(item.persona, '壬')
    assert.equal(item.created_at, 1000)
    assert.equal(item.revoked, false)
    assert.equal(item.last_seen_at, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('appendAudit + readAudit：2 条、ts 正确、limit 生效、坏行跳过、空文件 → []', () => {
  const dir = makeDir()
  try {
    const auditFile = join(dir, 'sub', 'audit.jsonl') // 父目录不存在，应自动创建
    appendAudit({ auditFile, entry: { terminal_id: '终端K', persona: '子', op: 'recall', count: 2 }, now: 1000 })
    appendAudit({ auditFile, entry: { terminal_id: '终端K', persona: '子', op: 'commit', count: 1 }, now: 2000 })
    const all = readAudit({ auditFile })
    assert.equal(all.length, 2)
    assert.equal(all[0].ts, 1000)
    assert.equal(all[0].op, 'recall')
    assert.equal(all[1].ts, 2000)
    assert.equal(all[1].op, 'commit')
    const last1 = readAudit({ auditFile, limit: 1 })
    assert.equal(last1.length, 1)
    assert.equal(last1[0].ts, 2000, 'limit 应取最后 N 条')
    // 坏行跳过
    writeFileSync(auditFile, '{坏行不是 JSON', { flag: 'a' })
    assert.equal(readAudit({ auditFile }).length, 2, '坏行应被跳过')
    // 空文件 → []
    const emptyFile = join(dir, 'empty.jsonl')
    writeFileSync(emptyFile, '')
    assert.deepEqual(readAudit({ auditFile: emptyFile }), [])
    // 不存在的文件 → []
    assert.deepEqual(readAudit({ auditFile: join(dir, 'nope.jsonl') }), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('文件不存在/坏文件：loadTerminals/verifyToken/listTerminals/revokeToken 不崩', () => {
  const dir = makeDir()
  try {
    const file = join(dir, 'no-such-tokens.json')
    assert.deepEqual(loadTerminals({ file }), { tokens: [] })
    assert.equal(verifyToken({ file, token: 'abc' }).ok, false)
    assert.deepEqual(listTerminals({ file }), [])
    assert.equal(revokeToken({ file, token: 'abc' }).ok, false)
    // 坏文件同样不崩
    writeFileSync(file, 'not json {{{')
    assert.deepEqual(loadTerminals({ file }), { tokens: [] })
    assert.equal(verifyToken({ file, token: 'abc' }).ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
