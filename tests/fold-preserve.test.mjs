// 验证：折叠不是目的，保留过程 + 合并结果才是目的
//   1. 合并后：查实体时间线 → 看到「结果」（里程碑）
//   2. 结果后面附「过程摘要」，证明过程没丢
//   3. 过程事件在库里仍然完整（timeline_state='folded'，不是删除）
//   4. keep（无法折叠）→ 不再提醒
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

async function makeEnv() {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const recall = createRecall({ store, config: cfg, l3 })
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  const defs = []
  registerTools({
    defineTool: (d) => d,
    ctx: { tools: { register: (d) => defs.push(d) } },
    deps: { l3, recall, store, ingestor: { snapshot: () => ({}) }, backfill: null, threadLine: det },
  })
  const get = (n) => defs.find((d) => d.name === n)
  return { store, l3, recall, det, write: get('memory_write'), read: get('memory_recall'), merge: get('memory_merge') }
}

async function addEvent(l3, names, essence, ts) {
  await l3.commitEvent({
    entities: names.map((n) => ({ canonical: n, entity_type: 'person', role: 'participant' })),
    event_ts: ts, essence,
  })
}

const render = (tool, v) => { try { return (tool.output.render({}, v) || []).map((c) => c.text).join('\n') } catch { return '' } }

console.log('='.repeat(70))
console.log('PROCESS-PRESERVING FOLD TESTS')
console.log('='.repeat(70))

// ---- 1. 合并后过程事件仍在库里 ----
console.log('\n[1] 合并后过程事件不是删除，只是标 folded')
{
  const env = await makeEnv()
  const T = Date.now() - 10000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['甲', '项目A'], '过程' + i, T + i * 1000)
  const before = env.store.db.prepare("SELECT count(*) c FROM event WHERE timeline_state='active'").get().c
  check('合并前 6 条 active', 6, before)
  const r = await env.write.execute({ entities: ['甲', '项目A'], event: '项目A阶段完成，结果确认', fold: 'fold' })
  check('合并成功', '', r.error || '')
  const folded = env.store.db.prepare("SELECT count(*) c FROM event WHERE timeline_state='folded'").get().c
  check('6 条标 folded（仍在库里）', 6, folded)
  // 关键：物理行还在
  const total = env.store.db.prepare('SELECT count(*) c FROM event').get().c
  check('总事件数 = 6 过程 + 1 结果', 7, total)
  env.store.db.close()
}

// ---- 2. 查时间线 → 看到结果 + 过程摘要 ----
console.log('\n[2] 查实体时间线：返回结果，且附过程摘要')
{
  const env = await makeEnv()
  const T = Date.now() - 20000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['乙', '项目B'], '过程' + i + '：做了什么', T + i * 1000)
  await env.write.execute({ entities: ['乙', '项目B'], event: '项目B阶段完成，交付清单', fold: 'fold' })
  const r = await env.read.execute({ entity: '乙' })
  check('查询成功', '', r.error || '')
  const text = render(env.read, r)
  ok('看到结果', text.includes('项目B阶段完成'))
  ok('标注[结果]', text.includes('[结果]'))
  ok('附过程摘要', text.includes('↳ 过程'))
  ok('过程条数可见', text.includes('6 条过程'))
  ok('保留声明', text.includes('仍完整保留可查'))
  env.store.db.close()
}

// ---- 3. 过程可以被显式查回（include_folded）----
console.log('\n[3] 过程事件可显式查回（底层 timeline include_folded）')
{
  const env = await makeEnv()
  const T = Date.now() - 30000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['丙', '项目C'], '细节' + i, T + i * 1000)
  await env.write.execute({ entities: ['丙', '项目C'], event: '项目C结果', fold: 'fold' })
  const eid = env.store.db.prepare("SELECT entity_id FROM entity WHERE canonical='丙'").get().entity_id
  const withFolded = await env.recall.timeline({ entity_id: eid, include_folded: true, limit: 100 })
  ok('带 folded 能查到全部', (withFolded.events || []).length >= 7)
  const withoutFolded = await env.recall.timeline({ entity_id: eid, limit: 100 })
  ok('不带时只有结果', (withoutFolded.events || []).length <= 1)
  env.store.db.close()
}

// ---- 4. 「无法折叠」标记的语义 ----
console.log('\n[4] fold="keep" 表示「无法折叠」，不是「已处理」')
{
  const env = await makeEnv()
  const T = Date.now() - 40000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['甲', '乙'], '零散事' + i, T + i * 1000)
  check('提醒前有组', 1, env.det.findGroups().length)
  const r = await env.write.execute({ entities: ['甲', '乙'], event: '', fold: 'keep' })
  check('keep 成功', '', r.error || '')
  ok('handled=true', r.handled === true)
  check('不再提醒', 0, env.det.findGroups().length)
  // 过程事件一条都没被标 folded（无法折叠 = 什么都不改）
  const folded = env.store.db.prepare("SELECT count(*) c FROM event WHERE timeline_state='folded'").get().c
  check('过程一条没动', 0, folded)
  env.store.db.close()
}

// ---- 5. 合并出的结果本身可被语义召回 ----
console.log('\n[5] 合并出的结果能被 memory_recall 按意思搜到')
{
  const env = await makeEnv()
  const T = Date.now() - 50000
  for (let i = 0; i < 6; i++) await addEvent(env.l3, ['丁', '验收项目'], '准备材料' + i, T + i * 1000)
  await env.write.execute({ entities: ['丁', '验收项目'], event: '验收流程完成，确认无误', fold: 'fold' })
  const r = await env.read.execute({ query: '验收通过了吗' })
  const text = render(env.read, r)
  ok('能搜到结果', text.includes('验收流程完成'))
  env.store.db.close()
}

// ---- 6. 里程碑带 process_count 字段 ----
console.log('\n[6] 里程碑 item 带 process_count / process[]')
{
  const env = await makeEnv()
  const T = Date.now() - 60000
  for (let i = 0; i < 7; i++) await addEvent(env.l3, ['戊', '交付'], '步骤' + i, T + i * 1000)
  await env.write.execute({ entities: ['戊', '交付'], event: '阶段完成', fold: 'fold' })
  const r = await env.read.execute({ entity: '戊' })
  const ms = (r.items || []).find((x) => x.event_kind === 'milestone')
  ok('有里程碑 item', !!ms)
  check('process_count=7', 7, ms?.process_count)
  ok('process 数组非空', Array.isArray(ms?.process) && ms.process.length > 0)
  env.store.db.close()
}

console.log('\n' + '='.repeat(70))
const passed = results.filter((r) => r.pass).length
console.log(`RESULT: ${passed}/${results.length} passed`)
console.log('='.repeat(70))
if (passed !== results.length) process.exitCode = 1
