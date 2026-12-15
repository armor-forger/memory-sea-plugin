// P1 测试：turn 级归组、合并模式、surface 批量 shadow、补账
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createIngestor } from '../src/events/ingestor.mjs'
import { createBackfill } from '../src/events/backfill.mjs'
import { DDL } from '../src/store/schema.generated.mjs'

function makeStore() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  // 服务版 FK：需要 persona 记录
  db.exec("INSERT OR IGNORE INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','Test','ns',1,1)")
  return {
    kind: 'sqlite', db,
    cap: { inverted: true, entityGraph: true, updateInPlace: true, jsonl: false },
    ready: true, dataDir: '/tmp', warmup: Promise.resolve(),
  }
}

function makeConfig(over = {}) {
  return {
    l2: {
      userSourceKind: 'user',
      assistantMergeMode: 'last',
      excludeInterrupted: true,
      transformVersion: 1,
      maxMergeSpanMs: 0,
      ...(over.l2 || {}),
    },
    l1: { backfill: { enabled: true, batchSize: 2, maxSessions: 10 }, ...(over.l1 || {}) },
    _ownerPersonaId: 'p1',
    _namespace: 'ns',
  }
}

const newIngestor = (store, cfg = makeConfig()) =>
  createIngestor({ store, config: cfg, logger: { warn() {}, info() {} } })

const sess = (id = 's1') => ({ id })
const ts = { t: 1000 }

const mkTurnStart = (turn, seq) => ({ type: 'turn/start', seq, time: ts.t++, data: { turn } })
const mkTurnEnd = (turn, seq) => ({ type: 'turn/end', seq, time: ts.t++, data: { turn, reason: { kind: 'completed' } } })
const mkUser = (text, seq, src = 'user', turn = 1) => ({
  type: 'user/message', seq, time: ts.t++,
  data: { content: [{ type: 'text', text }], source: { kind: src }, turn, id: 'u' + seq },
})
const mkAssistant = (text, seq, { turn = 1, interrupted = false } = {}) => {
  const message = { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' }, id: 'a' + seq }
  if (interrupted) message.interrupted = true
  return { type: 'assistant/message', seq, time: ts.t++, data: { turn, step: 1, message, usage: {} } }
}

// ============ turn 级归组 ============

test('★P1-1：turn 未结束时 flush 也会定型（否则 L2 永空，召回失效）', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('t1')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('第一句', 1))
  // 尚未 turn/end，flush 应强制定型
  await ing.onSessionFlush(s)
  const afterFlush = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.equal(afterFlush, 1, 'flush 时应把未闭合 turn 定型为 L2')
})

test('turn/end 后正常定型，不重复计数', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('t1b')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('第一句', 1))
  ing.onSessionEvent(s, mkTurnEnd(1, 2))
  await ing.onSessionFlush(s)
  await ing.onSessionFlush(s)   // 再 flush 一次不应重复
  const n = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.equal(n, 1, '同一 turn 只应产生 1 条 L2')
})

test('多 turn 各自成条', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('t2')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('第一轮', 1, 'user', 1))
  ing.onSessionEvent(s, mkTurnEnd(1, 2))
  ing.onSessionEvent(s, mkTurnStart(2, 3))
  ing.onSessionEvent(s, mkUser('第二轮', 4, 'user', 2))
  ing.onSessionEvent(s, mkTurnEnd(2, 5))
  await ing.onSessionFlush(s)
  const rows = store.db.prepare('SELECT text FROM l2_slice ORDER BY ts_start').all()
  store.db.close()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].text, '第一轮')
  assert.equal(rows[1].text, '第二轮')
})

// ============ assistant 合并模式 ============

test('assistantMergeMode=last 只取最后一条含 text 的', async () => {
  const store = makeStore()
  const ing = newIngestor(store, makeConfig({ l2: { assistantMergeMode: 'last' } }))
  const s = sess('t3')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkAssistant('中间回复', 1))
  ing.onSessionEvent(s, mkAssistant('最终回复', 2))
  ing.onSessionEvent(s, mkTurnEnd(1, 3))
  await ing.onSessionFlush(s)
  const rows = store.db.prepare("SELECT text FROM l2_slice WHERE role='assistant'").all()
  store.db.close()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '最终回复')
})

test('assistantMergeMode=concat 拼接该 turn 全部含 text 的', async () => {
  const store = makeStore()
  const ing = newIngestor(store, makeConfig({ l2: { assistantMergeMode: 'concat' } }))
  const s = sess('t4')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkAssistant('第一段', 1))
  ing.onSessionEvent(s, mkAssistant('第二段', 2))
  ing.onSessionEvent(s, mkTurnEnd(1, 3))
  await ing.onSessionFlush(s)
  const rows = store.db.prepare("SELECT text FROM l2_slice WHERE role='assistant'").all()
  store.db.close()
  assert.equal(rows.length, 1)
  assert.ok(rows[0].text.includes('第一段') && rows[0].text.includes('第二段'))
})

// ============ user 合并 ============

test('maxMergeSpanMs=0 时多条 user 各自成条', async () => {
  const store = makeStore()
  const ing = newIngestor(store, makeConfig({ l2: { maxMergeSpanMs: 0 } }))
  const s = sess('t5')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, { type: 'user/message', seq: 1, time: 1700000000000, data: { content: [{ type: 'text', text: 'A' }], source: { kind: 'user' }, turn: 1 } })
  ing.onSessionEvent(s, { type: 'user/message', seq: 2, time: 1700000000100, data: { content: [{ type: 'text', text: 'B' }], source: { kind: 'user' }, turn: 1 } })
  ing.onSessionEvent(s, mkTurnEnd(1, 3))
  await ing.onSessionFlush(s)
  const rows = store.db.prepare("SELECT text FROM l2_slice WHERE role='user'").all()
  store.db.close()
  assert.equal(rows.length, 2, '间隔 100ms 但阈值为 0 → 不合并')
})

test('maxMergeSpanMs 大于间隔时合并为一条', async () => {
  const store = makeStore()
  const ing = newIngestor(store, makeConfig({ l2: { maxMergeSpanMs: 5000 } }))
  const s = sess('t6')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, { type: 'user/message', seq: 1, time: 1700000000000, data: { content: [{ type: 'text', text: 'A' }], source: { kind: 'user' }, turn: 1 } })
  ing.onSessionEvent(s, { type: 'user/message', seq: 2, time: 1700000000100, data: { content: [{ type: 'text', text: 'B' }], source: { kind: 'user' }, turn: 1 } })
  ing.onSessionEvent(s, mkTurnEnd(1, 3))
  await ing.onSessionFlush(s)
  const rows = store.db.prepare("SELECT text FROM l2_slice WHERE role='user'").all()
  store.db.close()
  assert.equal(rows.length, 1)
  assert.ok(rows[0].text.includes('A') && rows[0].text.includes('B'))
})

test('合并后 member 表记录多条 seq', async () => {
  const store = makeStore()
  const ing = newIngestor(store, makeConfig({ l2: { maxMergeSpanMs: 5000 } }))
  const s = sess('t7')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, { type: 'user/message', seq: 10, time: 1700000000000, data: { content: [{ type: 'text', text: 'A' }], source: { kind: 'user' }, turn: 1 } })
  ing.onSessionEvent(s, { type: 'user/message', seq: 11, time: 1700000000100, data: { content: [{ type: 'text', text: 'B' }], source: { kind: 'user' }, turn: 1 } })
  ing.onSessionEvent(s, mkTurnEnd(1, 12))
  await ing.onSessionFlush(s)
  const members = store.db.prepare('SELECT count(*) c FROM l2_slice_member').get().c
  store.db.close()
  assert.equal(members, 2, '合并后应有 2 条 member')
})

// ============ surface 批量 shadow ============

test('compaction shadowedSeqs 批量置 shadowed', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('t8')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('a', 1))
  ing.onSessionEvent(s, mkUser('b', 2))
  ing.onSessionEvent(s, mkUser('c', 3))
  ing.onSessionEvent(s, mkTurnEnd(1, 4))
  await ing.onSessionFlush(s)
  // 压缩遮蔽 1 和 2
  ing.onSessionEvent(s, { type: 'compaction/summary', seq: 5, time: ts.t++, data: { shadowedSeqs: [1, 2] } })
  await ing.onSessionFlush(s)
  const rows = store.db.prepare('SELECT seq, surface_state FROM l1_anchor ORDER BY seq').all()
  store.db.close()
  const bySeq = Object.fromEntries(rows.filter(r => [1, 2, 3].includes(r.seq)).map(r => [r.seq, r.surface_state]))
  assert.equal(bySeq[1], 'shadowed')
  assert.equal(bySeq[2], 'shadowed')
  assert.equal(bySeq[3], 'current')
})

// ============ 补账 ============

test('补账：无 sessionQuery 时 disabled 且不报错', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const bf = createBackfill({ sessionQuery: null, store, config: makeConfig(), ingestor: ing, logger: { warn() {} } })
  assert.equal(bf.snapshot().disabled, true)
  await assert.doesNotReject(() => bf.run())
  store.db.close()
})

test('补账：从 sessionQuery 读事件并落库，推进水位', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const events = [
    mkTurnStart(1, 0),
    mkUser('补账的用户话', 1),
    mkTurnEnd(1, 2),
  ]
  const fakeQuery = {
    async listSessions() { return [{ id: 'bf1' }] },
    async readSession(id) { return events },
  }
  const bf = createBackfill({ sessionQuery: fakeQuery, store, config: makeConfig(), ingestor: ing, logger: { warn() {} } })
  const st = await bf.run()
  const wm = store.db.prepare('SELECT through_seq FROM l1_watermark WHERE session_id=?').get('bf1')
  const slices = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.ok(st.eventsBackfilled >= 3, '应补进 >=3 事件，实际 ' + st.eventsBackfilled)
  assert.ok(wm, '水位应被写入')
  assert.equal(wm.through_seq, 2)
  assert.ok(slices >= 1, '应产生 L2 切片')
})

test('补账：水位推进后不重复补', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const events = [mkTurnStart(1, 0), mkUser('x', 1), mkTurnEnd(1, 2)]
  const fakeQuery = {
    async listSessions() { return [{ id: 'bf2' }] },
    async readSession() { return events },
  }
  const bf = createBackfill({ sessionQuery: fakeQuery, store, config: makeConfig(), ingestor: ing, logger: { warn() {} } })
  await bf.run()
  const first = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  await bf.run()   // 第二次：水位已是 2，应无新事件
  const second = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.equal(first, second, '第二次补账不应新增切片')
})

// ============ snapshot ============

test('snapshot 暴露 P1 新字段', () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const snap = ing.snapshot()
  store.db.close()
  for (const k of ['openTurns', 'pendingShadows', 'turnsForced']) {
    assert.ok(k in snap, 'snapshot 缺字段 ' + k)
  }
})
