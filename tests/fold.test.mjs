// 折叠（L3 fold）测试：对齐服务版 §commit_event 的 milestone 语义
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createL3 } from '../src/l3/index.mjs'
import { createRecall } from '../src/recall/index.mjs'
import { DDL } from '../src/store/schema.generated.mjs'

function makeStore() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  db.exec("INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','Test','ns',1,1)")
  return {
    kind: 'sqlite', db,
    cap: { inverted: true, entityGraph: true, updateInPlace: true, jsonl: false },
    ready: true, dataDir: '/tmp', warmup: Promise.resolve(),
  }
}
const cfg = { _namespace: 'ns', _ownerPersonaId: 'p1' }
const T = 1700000000000

const entityOf = () => [{ canonical: 'proj', entity_type: 'project', role: 'subject' }]

test('折叠：创建 milestone，成员变 folded', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })

  // 三个原子事件
  const a = await l3.commitEvent({ entities: entityOf(), event_ts: T, essence: '事件A', event_type: 'history' })
  const b = await l3.commitEvent({ entities: entityOf(), event_ts: T + 1000, essence: '事件B', event_type: 'history' })
  const c = await l3.commitEvent({ entities: entityOf(), event_ts: T + 2000, essence: '事件C', event_type: 'history' })

  // 折叠成 milestone
  const m = await l3.commitEvent({
    entities: entityOf(),
    event_ts: T + 2000,              // = ts_end
    ts_start: T,
    ts_end: T + 2000,
    essence: '里程碑：三件事',
    event_type: 'history',
    fold_event_ids: [a.event_id, b.event_id, c.event_id],
  })

  // milestone 本身
  const mv = store.db.prepare('SELECT event_kind, timeline_state FROM event WHERE event_id=?').get(m.event_id)
  assert.equal(mv.event_kind, 'milestone', '应为 milestone')
  assert.equal(mv.timeline_state, 'active')

  // 成员变 folded
  const members = store.db.prepare("SELECT event_id, timeline_state, folded_into_event_id FROM event WHERE event_id IN (?,?,?)")
    .all(a.event_id, b.event_id, c.event_id)
  for (const mm of members) {
    assert.equal(mm.timeline_state, 'folded', `${mm.event_id} 应为 folded`)
    assert.equal(mm.folded_into_event_id, m.event_id, '应指回 milestone')
  }

  // event_fold 表
  const folds = store.db.prepare('SELECT member_event_id, ordinal FROM event_fold WHERE milestone_event_id=? ORDER BY ordinal')
    .all(m.event_id)
  assert.equal(folds.length, 3, 'event_fold 应有 3 条')
  assert.deepEqual(folds.map((f) => f.ordinal), [0, 1, 2], 'ordinal 应从 0 递增')

  store.db.close()
})

test('折叠：成员同实体校验', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })

  const a = await l3.commitEvent({ entities: [{ canonical: 'x', entity_type: 'concept' }], event_ts: T, essence: 'A' })
  const b = await l3.commitEvent({ entities: [{ canonical: 'y', entity_type: 'concept' }], event_ts: T + 1, essence: 'B' })

  // 用 x 做 milestone 主实体，但把 y 的事件也折进去 → 服务版要求同 primary_entity
  await assert.rejects(
    () => l3.commitEvent({
      entities: [{ canonical: 'x', entity_type: 'concept' }],
      event_ts: T + 1, ts_start: T, ts_end: T + 1,
      essence: 'M', fold_event_ids: [a.event_id, b.event_id],
    }),
    /fold/i,
  )
  store.db.close()
})

test('折叠：不能重复折叠同一事件', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })

  const a = await l3.commitEvent({ entities: entityOf(), event_ts: T, essence: 'A' })
  await l3.commitEvent({
    entities: entityOf(), event_ts: T, ts_start: T, ts_end: T,
    essence: 'M1', fold_event_ids: [a.event_id],
  })
  await assert.rejects(
    () => l3.commitEvent({
      entities: entityOf(), event_ts: T, ts_start: T, ts_end: T,
      essence: 'M2', fold_event_ids: [a.event_id],
    }),
    /already folded/i,
  )
  store.db.close()
})

test('折叠：禁止嵌套（成员是 milestone）', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })

  const a = await l3.commitEvent({ entities: entityOf(), event_ts: T, essence: 'A' })
  const m1 = await l3.commitEvent({
    entities: entityOf(), event_ts: T, ts_start: T, ts_end: T,
    essence: 'M1', fold_event_ids: [a.event_id],
  })
  const b = await l3.commitEvent({ entities: entityOf(), event_ts: T + 1000, essence: 'B' })
  await assert.rejects(
    () => l3.commitEvent({
      entities: entityOf(), event_ts: T + 1000, ts_start: T, ts_end: T + 1000,
      essence: 'M2', fold_event_ids: [m1.event_id, b.event_id],
    }),
    /nested fold/i,
  )
  store.db.close()
})

test('折叠：event_ts 自动对齐 ts_end', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })

  const a = await l3.commitEvent({ entities: entityOf(), event_ts: T, essence: 'A' })
  const b = await l3.commitEvent({ entities: entityOf(), event_ts: T + 5000, essence: 'B' })
  const m = await l3.commitEvent({
    entities: entityOf(),
    event_ts: T,                     // 故意给错
    essence: 'M', fold_event_ids: [a.event_id, b.event_id],
  })
  const mv = store.db.prepare('SELECT event_ts, ts_start, ts_end FROM event WHERE event_id=?').get(m.event_id)
  assert.equal(mv.ts_start, T, 'ts_start 应=最早成员')
  assert.equal(mv.ts_end, T + 5000, 'ts_end 应=最晚成员')
  assert.equal(mv.event_ts, T + 5000, 'event_ts 应自动=ts_end')
  store.db.close()
})

test('折叠：成员从时间线消失，里程碑出现', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const recall = createRecall({ store, config: { ...cfg, recall: { candidates: 100, topK: 8, budgetChars: 2000 } }, l3 })

  const a = await l3.commitEvent({ entities: entityOf(), event_ts: T, essence: '细节事件A', event_type: 'history' })
  const b = await l3.commitEvent({ entities: entityOf(), event_ts: T + 1000, essence: '细节事件B', event_type: 'history' })
  await l3.commitEvent({
    entities: entityOf(), event_ts: T + 1000, ts_start: T, ts_end: T + 1000,
    essence: '里程碑摘要', event_type: 'history', fold_event_ids: [a.event_id, b.event_id],
  })

  const entityId = store.db.prepare("SELECT entity_id FROM entity WHERE canonical='proj'").get().entity_id
  const tl = await recall.timeline({ entity_id: entityId, limit: 100 })
  const texts = tl.events.map((e) => e.text)
  assert.ok(texts.some((t) => t.includes('里程碑摘要')), '时间线应含里程碑')
  assert.ok(!texts.some((t) => t.includes('细节事件A')), '折叠成员不应出现在时间线')
  store.db.close()
})

test('折叠：get_fold 可下钻（走 event_fold 表）', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })

  const a = await l3.commitEvent({ entities: entityOf(), event_ts: T, essence: '成员1' })
  const b = await l3.commitEvent({ entities: entityOf(), event_ts: T + 1, essence: '成员2' })
  const m = await l3.commitEvent({
    entities: entityOf(), event_ts: T + 1, ts_start: T, ts_end: T + 1,
    essence: '里程碑', fold_event_ids: [a.event_id, b.event_id],
  })

  const rows = store.db.prepare(`SELECT e.essence FROM event_fold f JOIN event e ON e.event_id=f.member_event_id
                                 WHERE f.milestone_event_id=? ORDER BY f.ordinal`).all(m.event_id)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((r) => r.essence), ['成员1', '成员2'], '应按 ordinal 顺序返回')
  store.db.close()
})
