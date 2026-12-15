// 折叠里程碑闭环测试：双实体事件 > 5 → 注入提醒 → 折叠 / 已处理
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
  return { store, l3, recall }
}

console.log('='.repeat(66))
console.log('FOLD MILESTONE TESTS')
console.log('='.repeat(66))

// ---- 1. 达不到阈值不提醒 ----
console.log('\n[1] 事件数 < 5 不生成折叠提醒')
{
  const { store, l3 } = await makeEnv()
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  const T = Date.now() - 1000
  for (let i = 0; i < 3; i++) {
    await l3.commitEvent({
      entities: [
        { canonical: '甲', entity_type: 'person', role: 'participant' },
        { canonical: '乙', entity_type: 'person', role: 'participant' },
      ],
      event_ts: T + i * 1000, essence: 'e' + i,
    })
  }
  check('无提醒', 0, det.findThreads().length)
  store.db.close()
}

// ---- 2. 达到阈值生成提醒，含折叠指引 ----
console.log('\n[2] 事件数 >= 5 生成提醒，且含两种决策指引')
{
  const { store, l3 } = await makeEnv()
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  const T = Date.now() - 10000
  for (let i = 0; i < 6; i++) {
    await l3.commitEvent({
      entities: [
        { canonical: '甲', entity_type: 'person', role: 'participant' },
        { canonical: '示例组织', entity_type: 'org', role: 'participant' },
      ],
      event_ts: T + i * 1000, essence: '第' + i + '件事',
    })
  }
  const blk = det.buildThreadBlock({ id: 's1' }, [])
  ok('生成提醒块', blk !== null)
  if (blk) {
    const text = blk.content?.[0]?.text || ''
    ok('含合并提醒标题', text.includes('合并提醒'))
    ok('含关系线', text.includes('甲') && text.includes('示例组织'))
    ok('含 fold 指引', text.includes('fold="fold"'))
    ok('含无法折叠指引', text.includes('fold="keep"'))
  }
  store.db.close()
}

// ---- 3. markHandled 后不再提醒 ----
console.log('\n[3] keep（已处理）后不再提醒')
{
  const { store, l3 } = await makeEnv()
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  const T = Date.now() - 20000
  for (let i = 0; i < 6; i++) {
    await l3.commitEvent({
      entities: [
        { canonical: '丙', entity_type: 'person', role: 'participant' },
        { canonical: '丁', entity_type: 'person', role: 'participant' },
      ],
      event_ts: T + i * 1000, essence: 'e' + i,
    })
  }
  const before = det.findThreads()
  check('处理前有 1 条', 1, before.length)
  const pairKey = before[0].a.id + '|' + before[0].b.id
  ok('markHandled 成功', det.markHandled(pairKey))
  check('处理后为 0 条', 0, det.findThreads().length)
  ok('isHandled 为真', det.isHandled(pairKey))
  store.db.close()
}

// ---- 4. memory_write fold="fold" 能创建里程碑 ----
console.log('\n[4] memory_write fold="fold" 创建里程碑')
{
  const { store, l3, recall } = await makeEnv()
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  const defs = []
  registerTools({
    defineTool: (d) => d,
    ctx: { tools: { register: (d) => defs.push(d) } },
    deps: { l3, recall, store, ingestor: { snapshot: () => ({}) }, backfill: null, threadLine: det },
  })
  const write = defs.find((d) => d.name === 'memory_write')
  const T = Date.now() - 30000
  for (let i = 0; i < 6; i++) {
    await l3.commitEvent({
      entities: [
        { canonical: '戊', entity_type: 'person', role: 'participant' },
        { canonical: '己', entity_type: 'person', role: 'participant' },
      ],
      event_ts: T + i * 1000, essence: '小事件' + i,
    })
  }
  const r = await write.execute({
    entities: ['戊', '己'],
    event: '戊与己的协作阶段收尾，共 6 件事',
    fold: 'fold',
  })
  check('fold 成功', '', r.error || '')
  ok('折叠了事件', r.folded >= 2)
  // 里程碑事件应存在且成员被标 folded
  const milestone = store.db.prepare("SELECT event_kind FROM event WHERE event_id=?").get(r.event_id)
  check('里程碑 kind', 'milestone', milestone?.event_kind)
  const folded = store.db.prepare("SELECT count(*) c FROM event WHERE timeline_state='folded'").get().c
  ok('成员已折叠', folded >= 2)
  store.db.close()
}

// ---- 5. memory_write fold="keep" 标记已处理 ----
console.log('\n[5] memory_write fold="keep" 标记已处理')
{
  const { store, l3, recall } = await makeEnv()
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  const defs = []
  registerTools({
    defineTool: (d) => d,
    ctx: { tools: { register: (d) => defs.push(d) } },
    deps: { l3, recall, store, ingestor: { snapshot: () => ({}) }, backfill: null, threadLine: det },
  })
  const write = defs.find((d) => d.name === 'memory_write')
  const T = Date.now() - 40000
  for (let i = 0; i < 6; i++) {
    await l3.commitEvent({
      entities: [
        { canonical: '庚', entity_type: 'person', role: 'participant' },
        { canonical: '辛', entity_type: 'person', role: 'participant' },
      ],
      event_ts: T + i * 1000, essence: 'e' + i,
    })
  }
  check('处理前有提醒', 1, det.findThreads().length)
  const r = await write.execute({ entities: ['庚', '辛'], event: '', fold: 'keep' })
  check('keep 成功', '', r.error || '')
  ok('handled=true', r.handled === true)
  check('处理后无提醒', 0, det.findThreads().length)
  store.db.close()
}

// ---- 6. 折叠后关系线自然消失（成员不再是 current/active）----
console.log('\n[6] 折叠后关系线消失')
{
  const { store, l3 } = await makeEnv()
  const det = createThreadDetector({ store, config: { threadLine: { minEvents: 5, maxAgeDays: 3650 } }, logger: {} })
  const T = Date.now() - 50000
  for (let i = 0; i < 6; i++) {
    await l3.commitEvent({
      entities: [
        { canonical: '壬', entity_type: 'person', role: 'participant' },
        { canonical: '癸', entity_type: 'person', role: 'participant' },
      ],
      event_ts: T + i * 1000, essence: 'e' + i,
    })
  }
  const threads = det.findThreads()
  check('折叠前 1 条', 1, threads.length)
  // 手工折叠
  const ids = store.db.prepare(`
    SELECT DISTINCT e.event_id FROM event e
    JOIN event_entity ee1 ON ee1.event_id = e.event_id AND ee1.entity_id = ?
    JOIN event_entity ee2 ON ee2.event_id = e.event_id AND ee2.entity_id = ?
    WHERE e.event_kind='atomic' AND e.timeline_state='active' AND e.record_state='current'
  `).all(threads[0].a.id, threads[0].b.id).map((r) => r.event_id)
  await l3.commitEvent({
    entities: [
      { canonical: '壬', entity_type: 'person', role: 'participant' },
      { canonical: '癸', entity_type: 'person', role: 'participant' },
    ],
    event_ts: T + 100000, essence: '里程碑',
    fold_event_ids: ids,
  })
  check('折叠后 0 条', 0, det.findThreads().length)
  store.db.close()
}

console.log('\n' + '='.repeat(66))
const passed = results.filter((r) => r.pass).length
console.log(`RESULT: ${passed}/${results.length} passed`)
console.log('='.repeat(66))
if (passed !== results.length) process.exitCode = 1
