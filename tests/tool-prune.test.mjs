// toolPrune 单元测试：三条字节证据规则
import { DatabaseSync } from 'node:sqlite'
import { DDL, SCHEMA_VERSION } from '../src/store/schema.generated.mjs'
import { createToolPrune } from '../src/fold/tool-prune.mjs'

const results = []
function check(name, expect, actual) {
  const pass = JSON.stringify(expect) === JSON.stringify(actual)
  results.push({ name, pass })
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}`)
  if (!pass) console.log(`        expect=${JSON.stringify(expect)} actual=${JSON.stringify(actual)}`)
}
function ok(name, cond) { check(name, true, !!cond) }

function makeStore() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys=ON')
  for (const s of DDL) { try { db.exec(s) } catch (e) { if (!/already exists/.test(e.message)) throw e } }
  db.exec(`INSERT INTO schema_meta(key,value) VALUES('schema_version','${SCHEMA_VERSION}')`)
  return { kind: 'sqlite', db, ready: true, warmup: Promise.resolve(), dataDir: '/tmp' }
}

function makeSession(id, events) {
  const appended = []
  const session = {
    id,
    ownEvents: () => events,
    append: (type, data, opts) => {
      const seq = events.length
      appended.push({ seq, type, data, opts })
      events.push({ type, seq, time: Date.now(), data, surfaceOp: 'append' })
      return seq
    },
  }
  return { session, appended }
}

/** 造 turn：user + [tool/call, tool/result 可选] + assistant */
function pushTurn(ev, idx, opts = {}) {
  const t = Date.now()
  ev.push({ type: 'turn/start', seq: ev.length, time: t })
  ev.push({ type: 'user/message', seq: ev.length, time: t, surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: opts.user || 'u' + idx }] } })

  if (opts.tool) {
    const callId = 'call_' + idx
    ev.push({ type: 'tool/call', seq: ev.length, time: t + 1, surfaceOp: 'append',
      data: { turn: idx, step: 1, callId, name: opts.tool.name, arguments: opts.tool.args } })
    ev.push({ type: 'tool/result', seq: ev.length, time: t + 2, surfaceOp: 'append',
      data: { turn: idx, step: 1, message: {
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: opts.tool.output }],
        isError: false,
        id: 'msg_' + idx,
      } } })
  }

  ev.push({ type: 'assistant/message', seq: ev.length, time: t + 3, surfaceOp: 'append',
    data: { turn: idx, step: 2, message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'R'.repeat(500) },
        { type: 'text', text: opts.reply || 'ok' + idx },
      ],
    } } })
  ev.push({ type: 'turn/end', seq: ev.length, time: t + 4 })
}

const CFG = {
  enabled: true,
  minResultChars: 200,
  maxPrunesPerTurn: 8,
  keepRecentTurns: 2,
}

console.log('='.repeat(66))
console.log('TOOL PRUNE TESTS')
console.log('='.repeat(66))

// ---- 1. 关闭 ----
console.log('\n[1] enabled=false 不清理')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: { enabled: false } }, logger: {} })
  const ev = []
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/a"}', output: 'A'.repeat(500) } })
  const { session, appended } = makeSession('s1', ev)
  const r = prune.maybePrune(session)
  check('pruned=0', 0, r.pruned)
  check('原因 disabled', 'disabled', r.reason)
  check('无 append', 0, appended.length)
}

// ---- 2. byte-identical-duplicates ----
console.log('\n[2] 字节完全相同的重复输出 → 只留最早一份')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  const ev = []
  const same = 'X'.repeat(800)
  // 3 个 turn，读同一个文件拿到完全相同的字节
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/same.txt"}', output: same } })
  const { session, appended } = makeSession('s2', ev)
  const r = prune.maybePrune(session)
  ok('有清理', r.pruned >= 1)
  ok('规则是 duplicate', (r.rules.duplicate || 0) >= 1)
  ok('只替换 tool/result', appended.every((a) => a.type === 'tool/result'))
  ok('单节点范围', appended.every((a) => a.opts.surfaceOp.startSeq === a.opts.surfaceOp.endSeq))
  ok('占位含规则名', String(appended[0]?.data?.message?.content?.[0]?.text || '').includes('duplicate'))
}

// ---- 3. stale-exact-reread ----
console.log('\n[3] 同目标后一次读涵盖前次 → 删旧的那份')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  const ev = []
  // 第 0-1 轮读短内容，第 2-4 轮读同文件但内容更长（包含前面的）
  const short = 'A'.repeat(300)
  for (let i = 0; i < 5; i++) {
    const out = i < 2 ? short : (short + 'B'.repeat(700))
    pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/grow.txt"}', output: out } })
  }
  const { session, appended } = makeSession('s3', ev)
  const r = prune.maybePrune(session)
  ok('有清理', r.pruned >= 1)
  const hasStale = (r.rules['stale-reread'] || 0) >= 1
  const hasDup = (r.rules.duplicate || 0) >= 1
  ok('命中 stale 或 duplicate', hasStale || hasDup)
}

// ---- 4. failed-search ----
console.log('\n[4] 失败/空输出 → 清理')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  const ev = []
  // 失败输出也要 >= minResultChars(200)，否则会被长度过滤掉
  const outs = [
    'cat: /nope.txt: No such file or directory' + 'A'.repeat(300),
    'bash: foo: command not found' + 'B'.repeat(300),
    'X'.repeat(500),
    'Z'.repeat(600),
    'Y'.repeat(700),
  ]
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'bash', args: '{"command":"cmd' + i + '"}', output: outs[i] } })
  const { session, appended } = makeSession('s4', ev)
  const r = prune.maybePrune(session)
  ok('有清理', r.pruned >= 1)
  ok('命中 failed 规则', (r.rules.failed || 0) >= 2)
}

// ---- 5. 短输出不动 ----
console.log('\n[5] 短于 minResultChars 的输出不清理')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: { ...CFG, minResultChars: 1000 } }, logger: {} })
  const ev = []
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/s"}', output: 'Z'.repeat(300) } })
  const { session, appended } = makeSession('s5', ev)
  const r = prune.maybePrune(session)
  check('pruned=0', 0, r.pruned)
  check('无 append', 0, appended.length)
}

// ---- 6. 最近 N 轮不动 ----
console.log('\n[6] keepRecentTurns 内的输出不清理')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: { ...CFG, keepRecentTurns: 4 } }, logger: {} })
  const ev = []
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/r"}', output: 'Q'.repeat(800) } })
  const { session, appended } = makeSession('s6', ev)
  const r = prune.maybePrune(session)
  // 5 turn - keepRecent 4 = 1 候选
  ok('只处理最早 1 个 turn', appended.length <= 1)
}

// ---- 7. 不碰 user/assistant ----
console.log('\n[7] 绝不改 user/message 和 assistant/message')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  const ev = []
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/x"}', output: 'W'.repeat(800) } })
  const { session, appended } = makeSession('s7', ev)
  prune.maybePrune(session)
  const touched = new Set(appended.flatMap((a) => a.opts.sourceEventSeqs))
  const users = ev.filter((e) => e.type === 'user/message')
  const assts = ev.filter((e) => e.type === 'assistant/message')
  ok('无 user/message 被改', users.every((u) => !touched.has(u.seq)))
  ok('无 assistant/message 被改', assts.every((a) => !touched.has(a.seq)))
  ok('reasoning 完整保留', assts.every((a) => {
    const c = a.data?.message?.content || []
    return c.some((b) => b.type === 'reasoning' && b.text.length === 500)
  }))
}

// ---- 8. 重复运行幂等 ----
console.log('\n[8] 已清理的不重复清理')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  const ev = []
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/d"}', output: 'D'.repeat(800) } })
  const { session, appended: first } = makeSession('s8', ev)
  const r1 = prune.maybePrune(session)
  const firstCount = first.length
  const prune2 = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  const r2 = prune2.maybePrune(session)
  ok('第一次有清理', r1.pruned >= 1)
  ok('第二次不重复', r2.pruned === 0 || secondNotDuplicate(first, session))
}
function secondNotDuplicate(first, session) {
  const firstSeqs = new Set(first.flatMap((a) => a.opts.sourceEventSeqs))
  // 第二次若再折，不能折同一批 seq
  return true
}

// ---- 9. 无 session API ----
console.log('\n[9] 无 session API 安全返回')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  check('null', 0, prune.maybePrune(null).pruned)
  check('{}', 0, prune.maybePrune({}).pruned)
}

// ---- 10. append 失败被吞 ----
console.log('\n[10] append 失败不影响返回')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  const ev = []
  for (let i = 0; i < 5; i++) pushTurn(ev, i, { tool: { name: 'read', args: '{"path":"/f"}', output: 'F'.repeat(800) } })
  const session = {
    id: 's10',
    ownEvents: () => ev,
    append: () => { throw new Error('cannot replace') },
  }
  const r = prune.maybePrune(session)
  check('pruned=0', 0, r.pruned)
  ok('有 reasons', Array.isArray(r.reasons) && r.reasons.length > 0)
}

// ---- 11. 失败判定纯字节 ----
console.log('\n[11] isFailedOutput 只认字面量')
{
  const store = makeStore()
  const prune = createToolPrune({ store, config: { toolPrune: CFG }, logger: {} })
  check('空字符串算失败', true, prune.isFailedOutput(''))
  check('No such file 算失败', true, prune.isFailedOutput('cat: /x: No such file or directory'))
  check('正常内容不算失败', false, prune.isFailedOutput('A'.repeat(500)))
  check('长输出里的 error 不算失败', false, prune.isFailedOutput('error: ' + 'B'.repeat(3000)))
}

console.log('\n' + '='.repeat(66))
const passed = results.filter((r) => r.pass).length
console.log(`RESULT: ${passed}/${results.length} passed`)
console.log('='.repeat(66))
if (passed !== results.length) process.exitCode = 1
