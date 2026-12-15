// L3 测试：事件提交、幂等、取代、归一化六不变式
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createL3 } from '../src/l3/index.mjs'
import { DDL } from '../src/store/schema.generated.mjs'

function makeStore() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  // 服务版 FK：event.owner_persona_id → persona，测试需预置
  db.exec("INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','Test','ns',1,1)")
  return {
    kind: 'sqlite', db,
    cap: { inverted: true, entityGraph: true, updateInPlace: true, jsonl: false },
    ready: true, dataDir: '/tmp', warmup: Promise.resolve(),
  }
}
const cfg = { _namespace: 'ns', _ownerPersonaId: 'p1' }

test('★commitEvent 能写库（抓占位符/列数不匹配）', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const r = await l3.commitEvent({
    entities: [{ canonical: 'apca-deploy', entity_type: 'project', role: 'subject' }],
    event_ts: Date.now(),
    essence: '部署端口是 8080',
    event_type: 'state',
    slot_key: 'deploy_port',
  })
  assert.ok(r.event_id, '应返回 event_id，实际: ' + JSON.stringify(r))
  assert.equal(store.db.prepare('SELECT count(*) c FROM event').get().c, 1)
  assert.equal(store.db.prepare('SELECT count(*) c FROM entity').get().c, 1)
  assert.equal(store.db.prepare('SELECT count(*) c FROM event_entity').get().c, 1)
  store.db.close()
})

test('commitEvent 幂等：同载荷重复提交返回 duplicate', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const args = {
    entities: [{ canonical: 'x', entity_type: 'concept' }],
    event_ts: 1700000000000,
    essence: 'same',
  }
  const a = await l3.commitEvent(args)
  const b = await l3.commitEvent(args)
  assert.equal(a.duplicate, false)
  assert.equal(b.duplicate, true, '第二次应判重复')
  assert.equal(a.event_id, b.event_id)
  assert.equal(store.db.prepare('SELECT count(*) c FROM event').get().c, 1)
  store.db.close()
})

test('取代语义：同 slot 新事件把旧的置 superseded', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const T = 1700000000000

  await l3.commitEvent({
    entities: [{ canonical: 'svc', entity_type: 'project' }],
    event_ts: T, essence: '端口 8391', event_type: 'state', slot_key: 'port',
  })
  await l3.commitEvent({
    entities: [{ canonical: 'svc', entity_type: 'project' }],
    event_ts: T + 1000, essence: '端口 8080', event_type: 'state', slot_key: 'port',
  })

  const rows = store.db.prepare("SELECT essence,record_state FROM event WHERE slot_key='port' ORDER BY event_ts").all()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].record_state, 'superseded', '旧事件应被取代')
  assert.equal(rows[1].record_state, 'current', '新事件应为 current')
  store.db.close()
})

test('取代语义：晚到的旧事件不篡位', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const T = 1700000000000

  await l3.commitEvent({
    entities: [{ canonical: 'svc2', entity_type: 'project' }],
    event_ts: T + 1000, essence: '新值', event_type: 'state', slot_key: 'port',
  })
  const late = await l3.commitEvent({
    entities: [{ canonical: 'svc2', entity_type: 'project' }],
    event_ts: T, essence: '迟到的旧值', event_type: 'state', slot_key: 'port',
  })
  assert.equal(late.record_state, 'superseded', '晚到的旧事件应直接标 superseded')
  store.db.close()
})

test('history 事件不参与取代', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const T = Date.now()
  await l3.commitEvent({ entities: [{ canonical: 'h1', entity_type: 'concept' }], event_ts: T, essence: 'a', event_type: 'history' })
  await l3.commitEvent({ entities: [{ canonical: 'h1', entity_type: 'concept' }], event_ts: T + 2000, essence: 'b', event_type: 'history' })
  const cur = store.db.prepare("SELECT count(*) c FROM event WHERE record_state='current'").get().c
  assert.equal(cur, 2, 'history 两条都应保持 current')
  store.db.close()
})

test('恰好一个 subject：多个 subject 报错', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  await assert.rejects(
    () => l3.commitEvent({
      entities: [
        { canonical: 'a', entity_type: 'concept', role: 'subject' },
        { canonical: 'b', entity_type: 'concept', role: 'subject' },
      ],
      event_ts: Date.now(), essence: 'x',
    }),
    /exactly one entity may have role=subject/,
  )
  store.db.close()
})

test('实体会复用（同名不重复建）', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const T = 1700000000000
  await l3.commitEvent({ entities: [{ canonical: 'same', entity_type: 'concept' }], event_ts: T, essence: '1' })
  await l3.commitEvent({ entities: [{ canonical: 'same', entity_type: 'concept' }], event_ts: T + 1, essence: '2' })
  assert.equal(store.db.prepare('SELECT count(*) c FROM entity').get().c, 1)
  store.db.close()
})

test('不同 distinct_key 的同名实体可共存（走 anchor_hash 区分）', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const T = 1700000000000
  await l3.commitEvent({ entities: [{ canonical: '甲', entity_type: 'person' }], event_ts: T, essence: '1' })
  await l3.commitEvent({ entities: [{ canonical: '甲', entity_type: 'person', distinct_key: '乙方' }], event_ts: T + 1, essence: '2' })
  const n = store.db.prepare("SELECT count(*) c FROM entity WHERE canonical='甲'").get().c
  store.db.close()
  assert.equal(n, 2, '两个甲应共存（靠 anchor_hash 区分），实际 ' + n)
})

test('别名写入（服务版 entity_alias 结构）', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  await l3.commitEvent({
    entities: [{
      canonical: 'memory-sea', entity_type: 'project',
      aliases: ['记忆之海', 'apca-sea'],
    }],
    event_ts: Date.now(), essence: 'x',
  })
  const n = store.db.prepare("SELECT count(*) c FROM entity_alias WHERE namespace='ns'").get().c
  const hit = store.db.prepare("SELECT alias FROM entity_alias WHERE normalized_alias='记忆之海'").get()
  store.db.close()
  assert.ok(n >= 2, '应写入 >=2 条别名，实际 ' + n)
  assert.ok(hit, '应能按 normalized_alias 查到')
})

// ============ 归一化 ============

test('归一化：基本映射与 resolveGroup 展开', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const T = 1700000000000
  await l3.commitEvent({ entities: [{ canonical: 'A', entity_type: 'concept' }], event_ts: T, essence: 'a' })
  await l3.commitEvent({ entities: [{ canonical: 'B', entity_type: 'concept' }], event_ts: T, essence: 'b' })
  const A = await l3.ensureEntity(store.db, { canonical: 'A', entity_type: 'concept' })
  const B = await l3.ensureEntity(store.db, { canonical: 'B', entity_type: 'concept' })

  const r = await l3.normalizeEntities({
    source_entity_ids: [A], canonical_entity_id: B, rationale: 'same thing',
  })
  assert.ok(r.mapping_id)

  const group = l3.resolveGroup(store.db, A)
  assert.ok(group.includes(A) && group.includes(B), '组内应含 A 与 B，实际 ' + JSON.stringify(group.slice(0, 2)))
  store.db.close()
})

test('归一化：canonical 入参也能展开全组', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const A = await l3.ensureEntity(store.db, { canonical: 'A2', entity_type: 'concept' })
  const B = await l3.ensureEntity(store.db, { canonical: 'B2', entity_type: 'concept' })
  await l3.normalizeEntities({ source_entity_ids: [A], canonical_entity_id: B, rationale: 'r' })

  const fromSource = l3.resolveGroup(store.db, A)
  const fromCanonical = l3.resolveGroup(store.db, B)
  assert.deepEqual(fromSource.sort(), fromCanonical.sort(), 'canonical 入参也应展开全组')
  store.db.close()
})

test('归一化不变式：canonical 不能在 sources 里', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const A = await l3.ensureEntity(store.db, { canonical: 'AA', entity_type: 'concept' })
  await assert.rejects(
    () => l3.normalizeEntities({ source_entity_ids: [A], canonical_entity_id: A, rationale: 'r' }),
    /invariant 3/,
  )
  store.db.close()
})

test('归一化不变式：一个 source 不能属于两条 active 映射', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const A = await l3.ensureEntity(store.db, { canonical: 'S', entity_type: 'concept' })
  const B = await l3.ensureEntity(store.db, { canonical: 'C1', entity_type: 'concept' })
  const C = await l3.ensureEntity(store.db, { canonical: 'C2', entity_type: 'concept' })
  await l3.normalizeEntities({ source_entity_ids: [A], canonical_entity_id: B, rationale: 'r1' })
  await assert.rejects(
    () => l3.normalizeEntities({ source_entity_ids: [A], canonical_entity_id: C, rationale: 'r2' }),
    /invariant 1/,
  )
  store.db.close()
})

test('归一化不变式：禁链（source 不能是别人的 canonical）', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const A = await l3.ensureEntity(store.db, { canonical: 'L1', entity_type: 'concept' })
  const B = await l3.ensureEntity(store.db, { canonical: 'L2', entity_type: 'concept' })
  const C = await l3.ensureEntity(store.db, { canonical: 'L3', entity_type: 'concept' })
  await l3.normalizeEntities({ source_entity_ids: [A], canonical_entity_id: B, rationale: 'r1' })
  // B 已是 canonical，不能再当 source
  await assert.rejects(
    () => l3.normalizeEntities({ source_entity_ids: [B], canonical_entity_id: C, rationale: 'r2' }),
    /invariant 2b/,
  )
  store.db.close()
})

test('归一化不变式：实体必须存在', async () => {
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })
  const B = await l3.ensureEntity(store.db, { canonical: 'E1', entity_type: 'concept' })
  await assert.rejects(
    () => l3.normalizeEntities({ source_entity_ids: ['ent_' + 'f'.repeat(32)], canonical_entity_id: B, rationale: 'r' }),
    /invariant 0/,
  )
  store.db.close()
})
