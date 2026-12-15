// 实体组折叠测试：A&B、M&N、A&B&C 多实体组
import { DatabaseSync } from 'node:sqlite'
import { DDL, SCHEMA_VERSION } from '../src/store/schema.generated.mjs'
import { createL3 } from '../src/l3/index.mjs'
import { createRecall } from '../src/recall/index.mjs'
import { createThreadDetector } from '../src/fold/thread-line.mjs'
import { registerTools } from '../src/tools/index.mjs'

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

const cfg = { _namespace: 'ns', _ownerPersonaId: 'p1' }

async function makeEnv(cfgThread = {}) {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const recall = createRecall({ store, config: cfg, l3 })
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650, ...cfgThread } }, logger: {} })
  return { store, l3, recall, det }
}

async function addEvent(l3, names, essence, ts) {
  await l3.commitEvent({
    entities: names.map((n) => ({ canonical: n, entity_type: 'person', role: 'participant' })),
    event_ts: ts, essence,
  })
}

function makeTools(env) {
  const defs = []
  registerTools({
    defineTool: (d) => d,
    ctx: { tools: { register: (d) => defs.push(d) } },
    deps: { l3: env.l3, recall: env.recall, store: env.store, ingestor: { snapshot: () => ({}) }, backfill: null, threadLine: env.det },
  })
  return defs
}

console.log('='.repeat(68))
console.log('ENTITY GROUP FOLD TESTS (A&B, M&N, A&B&C)')
console.log('='.repeat(68))

// ---- 1. 两实体组 A&B ----
console.log('\n[1] 两实体组 {A,B} 共现 6 次 → 生成组')
{
  const env = await makeEnv()
  const T = Date.now() - 10000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['A', 'B'], 'AB' + i, T + i * 1000)
  const gs = env.det.findGroups()
  check('1 个组', 1, gs.length)
  check('组内 2 实体', 2, gs[0]?.members.length)
  check('6 件事', 6, gs[0]?.count)
  env.store.db.close()
}

// ---- 2. 桥梁合并：A&B 6 次 + A&C 6 次 → {A,B,C} 一个组 ----
console.log('\n[2] 桥梁合并 A&B + A&C → 组 {A,B,C}')
{
  const env = await makeEnv()
  const T = Date.now() - 20000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['A', 'B'], 'AB' + i, T + i * 1000)
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['A', 'C'], 'AC' + i, T + 10000 + i * 1000)
  const gs = env.det.findGroups()
  check('合成 1 个组', 1, gs.length)
  check('组内 3 实体', 3, gs[0]?.members.length)
  const names = (gs[0]?.members || []).map((m) => m.name).sort()
  check('成员 A/B/C', ['A', 'B', 'C'], names)
  ok('事件数 >= 12', (gs[0]?.count || 0) >= 12)
  env.store.db.close()
}

// ---- 3. 三实体同组事件 A&B&C ----
console.log('\n[3] 三实体同组事件 A&B&C')
{
  const env = await makeEnv()
  const T = Date.now() - 30000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['A', 'B', 'C'], 'ABC' + i, T + i * 1000)
  const gs = env.det.findGroups()
  check('1 个组', 1, gs.length)
  check('3 实体', 3, gs[0]?.members.length)
  env.store.db.close()
}

// ---- 4. 两个独立组 M&N 和 P&Q ----
console.log('\n[4] 两个独立组 M&N 与 P&Q 互不合并')
{
  const env = await makeEnv()
  const T = Date.now() - 40000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['M', 'N'], 'MN' + i, T + i * 1000)
  for (let i = 0; i < 7; i++) await addEvent(env.l3, ['P', 'Q'], 'PQ' + i, T + 10000 + i * 1000)
  const gs = env.det.findGroups()
  check('2 个独立组', 2, gs.length)
  ok('按事件数降序', (gs[0]?.count || 0) >= (gs[1]?.count || 0))
  env.store.db.close()
}

// ---- 5. 组太大不生成（maxGroupSize）----
console.log('\n[5] maxGroupSize=3 时，4 实体组被跳过')
{
  const env = await makeEnv({ maxGroupSize: 3 })
  const T = Date.now() - 50000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['A', 'B', 'C', 'D'], 'ABCD' + i, T + i * 1000)
  check('组太大被跳过', 0, env.det.findGroups().length)
  env.store.db.close()
}

// ---- 6. fold="fold" 折叠 A&B&C 整组 ----
console.log('\n[6] memory_write fold="fold" 折叠三实体组')
{
  const env = await makeEnv()
  const tools = makeTools(env)
  const write = tools.find((d) => d.name === 'memory_write')
  const T = Date.now() - 60000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['A', 'B', 'C'], 'ABC事件' + i, T + i * 1000)
  const r = await write.execute({ entities: ['A', 'B', 'C'], event: 'ABC 协作阶段收尾', fold: 'fold' })
  check('fold 成功', '', r.error || '')
  ok('折叠数 >= 6', r.folded >= 6)
  const kind = env.store.db.prepare('SELECT event_kind FROM event WHERE event_id=?').get(r.event_id)?.event_kind
  check('里程碑 kind', 'milestone', kind)
  const foldedCnt = env.store.db.prepare("SELECT count(*) c FROM event WHERE timeline_state='folded'").get().c
  ok('成员已折叠', foldedCnt >= 6)
  env.store.db.close()
}

// ---- 7. fold="keep" 标记整组已处理 ----
console.log('\n[7] memory_write fold="keep" 标记三实体组已处理')
{
  const env = await makeEnv()
  const tools = makeTools(env)
  const write = tools.find((d) => d.name === 'memory_write')
  const T = Date.now() - 70000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['A', 'B', 'C'], 'ABC' + i, T + i * 1000)
  check('处理前有组', 1, env.det.findGroups().length)
  const r = await write.execute({ entities: ['A', 'B', 'C'], event: '', fold: 'keep' })
  check('keep 成功', '', r.error || '')
  ok('handled=true', r.handled === true)
  check('处理后无组', 0, env.det.findGroups().length)
  env.store.db.close()
}

// ---- 8. 组键稳定（顺序无关）----
console.log('\n[8] 组键与实体顺序无关')
{
  const env = await makeEnv()
  const k1 = env.det.groupKey(['ent_c', 'ent_a', 'ent_b'])
  const k2 = env.det.groupKey(['ent_a', 'ent_b', 'ent_c'])
  check('组键相同', k1, k2)
  env.store.db.close()
}

// ---- 9. 提醒块含多实体 ----
console.log('\n[9] 折叠提醒块列出全部组内实体')
{
  const env = await makeEnv()
  const T = Date.now() - 80000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['甲', '乙', '丙'], 'e' + i, T + i * 1000)
  const blk = env.det.buildThreadBlock({ id: 's1' }, [])
  ok('有提醒块', blk !== null)
  const text = blk?.content?.[0]?.text || ''
  ok('含三个实体名', text.includes('甲') && text.includes('乙') && text.includes('丙'))
  ok('含实体组标记', text.includes('[实体组]'))
  ok('含折叠指引', text.includes('fold="fold"'))
  ok('含已处理指引', text.includes('fold="keep"'))
  env.store.db.close()
}

// ---- 10. 已处理跨会话生效（memory_meta 持久化）----
console.log('\n[10] 已处理标记跨检测器实例生效')
{
  const env = await makeEnv()
  const T = Date.now() - 90000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['X', 'Y'], 'e' + i, T + i * 1000)
  const gs = env.det.findGroups()
  env.det.markHandled(gs[0].key)
  // 新建一个检测器（模拟重启）
  const det2 = createThreadDetector({ store: env.store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  check('新实例也不再报', 0, det2.findGroups().length)
  env.store.db.close()
}

console.log('\n' + '='.repeat(68))
const passed = results.filter((r) => r.pass).length
console.log(`RESULT: ${passed}/${results.length} passed`)
console.log('='.repeat(68))
if (passed !== results.length) process.exitCode = 1
