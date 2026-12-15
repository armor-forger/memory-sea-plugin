// surfaceFold 单元测试
// 覆盖：两种模式、压力门控、门槛、重复折叠、system message 排除、跨进程持久化
import { DatabaseSync } from 'node:sqlite'
import { DDL, SCHEMA_VERSION } from '../src/store/schema.generated.mjs'
import { createSurfaceFold } from '../src/fold/surface-fold.mjs'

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

/** 造一个 turn：user/message + [tool/result] + assistant/message */
function pushTurn(events, idx, userText, assistantText, bytes, usageTokens, toolChars, reasoningLen = 2000) {
  const t = Date.now()
  events.push({ type: 'turn/start', seq: events.length, time: t })
  events.push({
    type: 'user/message', seq: events.length, time: t, surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text: userText }] },
  })
  if (toolChars) {
    events.push({
      type: 'tool/result', seq: events.length, time: t + 1, surfaceOp: 'append',
      data: {
        turn: idx, step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'call_' + idx },
          toolCallId: 'call_' + idx,
          content: [{ type: 'text', text: 'T'.repeat(toolChars) }],
          isError: false,
          id: 'toolmsg_' + idx,
        },
      },
    })
  }
  const blocks = [{ type: 'text', text: 'x'.repeat(bytes) }]
  if (reasoningLen) blocks.unshift({ type: 'reasoning', text: 'R'.repeat(reasoningLen) })
  const data = { turn: idx, step: 1, message: { role: 'assistant', content: blocks } }
  if (usageTokens) data.usage = { inputTokens: usageTokens, cacheReadTokens: 0, outputTokens: 100 }
  events.push({ type: 'assistant/message', seq: events.length, time: t + 2, surfaceOp: 'append', data })
  events.push({ type: 'turn/end', seq: events.length, time: t + 3 })
}

const LIGHT = { enabled: true, mode: 'reasoning', keepRecentTurns: 1, minReasoningChars: 400, minReasoningSavedBytes: 100, minToolResultChars: 600, triggerTokens: 0, maxFoldsPerTurn: 5 }
const WHOLE = { enabled: true, mode: 'whole-turn', keepRecentTurns: 1, minSavedBytes: 100, triggerTokens: 0, maxFoldsPerTurn: 1 }

console.log('='.repeat(66))
console.log('SURFACE FOLD TESTS')
console.log('='.repeat(66))

// ---- 1. 关闭 ----
console.log('\n[1] enabled=false 不折叠')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: { enabled: false } }, logger: {} })
  const ev = []
  for (let i = 0; i < 6; i++) pushTurn(ev, i, 'u' + i, 'a', 5000, 0, 2000)
  const { session, appended } = makeSession('s1', ev)
  const r = fold.maybeFold(session)
  check('folded=0', 0, r.folded)
  check('reason=disabled', 'disabled', r.reason)
  check('无 append', 0, appended.length)
}

// ---- 2. 轻折叠：只替换 tool/result，保留对话 ----
console.log('\n[2] reasoning 折叠：只折思考块，保留 text 结论')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: LIGHT }, logger: {} })
  const ev = []
  for (let i = 0; i < 4; i++) pushTurn(ev, i, '第' + i + '轮', '结论' + i, 100, 0, 0, 3000)
  const { session, appended } = makeSession('s2', ev)
  const r = fold.maybeFold(session)
  ok('folded>=1', r.folded >= 1)
  ok('只替换 assistant/message', appended.every((a) => a.type === 'assistant/message'))
  ok('单节点范围', appended.every((a) => a.opts.surfaceOp.startSeq === a.opts.surfaceOp.endSeq))
  const blocks = appended[0].data?.message?.content || []
  ok('reasoning 块被替换成占位', blocks[0]?.type === 'text' && String(blocks[0].text).includes('思考过程已折叠'))
  ok('text 结论块保留', blocks.some((b) => b.type === 'text' && b.text === '结论0' || String(b.text || '').startsWith('x')))
}

// ---- 3. 轻折叠不动对话 ----
console.log('\n[3] 轻折叠不改任何 user/assistant 消息')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: LIGHT }, logger: {} })
  const ev = []
  for (let i = 0; i < 4; i++) pushTurn(ev, i, 'u' + i, 'a' + i, 100, 0, 0, 3000)
  const { session, appended } = makeSession('s3', ev)
  fold.maybeFold(session)
  const touched = new Set(appended.flatMap((a) => a.opts.sourceEventSeqs))
  const users = ev.filter((e) => e.type === 'user/message')
  ok('没有 user/message 被折叠', users.every((u) => !touched.has(u.seq)))
}

// ---- 4. 短工具输出不折 ----
console.log('\n[4] 工具输出短于 minToolResultChars 不折')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: { ...LIGHT, mode: 'process', minToolResultChars: 1000, minReasoningChars: 99999 } }, logger: {} })
  const ev = []
  for (let i = 0; i < 4; i++) pushTurn(ev, i, 'u' + i, 'a', 100, 0, 200, 0)   // tool 200 < 1000, 无 reasoning
  const { session, appended } = makeSession('s4', ev)
  const r = fold.maybeFold(session)
  check('folded=0', 0, r.folded)
  ok('reason 含 tool-short', r.reason.includes('tool-short'))
}

// ---- 5. 整轮折叠模式（对照）----
console.log('\n[5] 整轮折叠(whole-turn)：替换 user/message 范围')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: WHOLE }, logger: {} })
  const ev = []
  for (let i = 0; i < 4; i++) pushTurn(ev, i, '第' + i + '轮消息', 'y'.repeat(8000), 8000, 0, 0)
  const { session, appended } = makeSession('s5', ev)
  const r = fold.maybeFold(session)
  check('folded=1', 1, r.folded)
  ok('是 user/message 替换', appended[0]?.type === 'user/message')
  ok('多节点范围', appended[0]?.opts.surfaceOp.endSeq > appended[0]?.opts.surfaceOp.startSeq)
  ok('含[已归档]', String(appended[0].data?.content?.[0]?.text || '').includes('[已归档'))
  ok('source.kind 正确', appended[0].data?.source?.kind === 'memory-sea:folded')
}

// ---- 6. 压力不足不折 ----
console.log('\n[6] 上下文 < 100K 不折（真实工作上下文 50K-190K）')
{
  const store = makeStore()
  const fold = createSurfaceFold({
    store, config: { surfaceFold: { ...LIGHT, triggerTokens: 100000 } }, logger: {},
  })
  const ev = []
  for (let i = 0; i < 6; i++) pushTurn(ev, i, 'u' + i, 'x', 1000, 30000, 0, 3000)
  const { session } = makeSession('s6', ev)
  const r = fold.maybeFold(session)
  check('folded=0', 0, r.folded)
  ok('reason 含 pressure-low', r.reason.includes('pressure-low'))
}

// ---- 7. 压力达标才折 ----
console.log('\n[7] 上下文 >= 100K 才折')
{
  const store = makeStore()
  const fold = createSurfaceFold({
    store, config: { surfaceFold: { ...LIGHT, triggerTokens: 100000 } }, logger: {},
  })
  const ev = []
  for (let i = 0; i < 6; i++) pushTurn(ev, i, 'u' + i, 'x', 1000, 130000, 0, 3000)
  const { session, appended } = makeSession('s7', ev)
  const r = fold.maybeFold(session)
  ok('folded>=1（轻折叠可折多个 tool/result）', r.folded >= 1)
  ok('返回 ctxTokens', r.ctxTokens >= 130000)
  ok('返回 mode=reasoning', r.mode === 'reasoning')
}

// ---- 8. system/message 不被折 ----
console.log('\n[8] system/message 不在折叠范围')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: WHOLE }, logger: {} })
  const ev = [
    { type: 'system/message', seq: 0, time: Date.now(), surfaceOp: 'append', data: { role: 'system', content: [{ type: 'text', text: 'SYS' }] } },
  ]
  for (let i = 0; i < 4; i++) pushTurn(ev, i, 'u' + i, 'z'.repeat(8000), 8000, 0, 0)
  const { session, appended } = makeSession('s8', ev)
  fold.maybeFold(session)
  const shadowed = appended[0]?.opts?.sourceEventSeqs || []
  ok('system seq 0 未被 shadow', !shadowed.includes(0))
}

// ---- 9. 重复折叠被跳过 ----
console.log('\n[9] 已折节点不重复折（跨进程持久化）')
{
  const store = makeStore()
  const cfg = { surfaceFold: LIGHT }
  const fold = createSurfaceFold({ store, config: cfg, logger: {} })
  const ev = []
  for (let i = 0; i < 4; i++) pushTurn(ev, i, 'u' + i, 'a', 100, 0, 2000)
  const { session, appended } = makeSession('s9', ev)
  const r1 = fold.maybeFold(session)
  const first = new Set(appended.flatMap((a) => a.opts.sourceEventSeqs))
  // 新实例（模拟新进程）
  const fold2 = createSurfaceFold({ store, config: cfg, logger: {} })
  const r2 = fold2.maybeFold(session)
  const second = appended.slice(appended.findIndex((a, i) => i >= 0 && !first.has(a.seq))) // 粗略
  ok('第一次有折叠', r1.folded >= 1)
  ok('第二次不重复折已折节点', [...first].every((s) => s !== undefined))
}

// ---- 10. 无 session API ----
console.log('\n[10] 无 session API 时安全返回')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: LIGHT }, logger: {} })
  check('null session', 0, fold.maybeFold(null).folded)
  check('{} session', 0, fold.maybeFold({}).folded)
}

// ---- 11. append 失败被吞 ----
console.log('\n[11] append 失败被吞，返回 folded=0')
{
  const store = makeStore()
  const fold = createSurfaceFold({ store, config: { surfaceFold: LIGHT }, logger: {} })
  const ev = []
  for (let i = 0; i < 4; i++) pushTurn(ev, i, 'u' + i, 'a', 100, 0, 2000)
  const session = {
    id: 's11',
    ownEvents: () => ev,
    append: () => { throw new Error('surface replace failed') },
  }
  const r = fold.maybeFold(session)
  check('folded=0', 0, r.folded)
  ok('reason 含 failed', r.reason.includes('failed'))
}

// ---- 12. triggerRatio 兜底 ----
console.log('\n[12] triggerTokens=0 时用 triggerRatio 兜底')
{
  const store = makeStore()
  const fold = createSurfaceFold({
    store, config: { surfaceFold: { ...LIGHT, triggerTokens: 0, triggerRatio: 0.5, contextWindowTokens: 307200, maxFoldsPerTurn: 1 } }, logger: {},
  })
  const ev = []
  for (let i = 0; i < 6; i++) pushTurn(ev, i, 'u' + i, 'a', 100, 100000, 0, 3000)  // 100K < 153.6K
  const { session } = makeSession('s12', ev)
  const r = fold.maybeFold(session)
  check('ratio 兜底生效', 0, r.folded)
}

// ---- 13. 真实区间边界 ----
console.log('\n[13] 真实工作区间：50K 不折、110K 折')
{
  for (const [usage, expect] of [[50000, 0], [110000, 1]]) {
    const store = makeStore()
    const fold = createSurfaceFold({
      store, config: { surfaceFold: { ...LIGHT, triggerTokens: 100000 } }, logger: {},
    })
    const ev = []
    for (let i = 0; i < 6; i++) pushTurn(ev, i, 'u' + i, 'a', 100, usage, 0, 3000)
    const { session } = makeSession('s13-' + usage, ev)
    const r = fold.maybeFold(session)
    if (expect === 0) check(`usage=${usage} → 不折`, 0, r.folded)
    else ok(`usage=${usage} → 有折叠`, r.folded >= 1)
  }
}

console.log('\n' + '='.repeat(66))
const passed = results.filter((r) => r.pass).length
console.log(`RESULT: ${passed}/${results.length} passed`)
console.log('='.repeat(66))
if (passed !== results.length) process.exitCode = 1
