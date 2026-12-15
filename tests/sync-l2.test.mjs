// syncL2ToHub 测试：本地 L2 增量上推中心（/l2）+ 游标推进/失败不推进
// 建库方式同 tests/hub-l2.test.mjs（:memory: + 全量 DDL）
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { DDL } from '../src/store/schema.generated.mjs'
import { syncL2ToHub } from '../src/sync.mjs'

const NS = 'test-ns'
const OWNER = 'p1'

function makeDb() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  db.prepare(
    `INSERT OR IGNORE INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','Test','ns',1,1)`
  ).run()
  return db
}

// 直接插一条 l2_slice（必填列齐全，status 可覆盖）
function insertSlice(db, { l2_id, text, ts, role = 'user', status = 'active', session_id = 'sess-1' }) {
  db.prepare(
    `INSERT INTO l2_slice(l2_id, session_id, owner_persona_id, namespace, access_scope, text, doc_len, role, status, ts_start, ts_end, created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(l2_id, session_id, OWNER, NS, 'shared', text, text.length, role, status, ts, ts, ts)
}

function makeRemote(calls, { enabled = true, respond } = {}) {
  const remote = {
    enabled,
    l2: async (p) => {
      calls.push(p)
      return respond ? respond(p) : { ok: true, inserted: p.slices.length }
    },
  }
  if (!enabled) delete remote.l2
  return remote
}

// ============ 正常增量推送 ============

test('syncL2ToHub：推 2 条 → pushed=2，字段对得上，游标推进到最大 ts_start', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一', ts: 1700000000000, role: 'user' })
  insertSlice(db, { l2_id: 'l2', text: '示例事项二（assistant）', ts: 1700000005000, role: 'assistant' })
  const calls = []
  const remote = makeRemote(calls)

  const r = await syncL2ToHub({ store: { warmup: Promise.resolve(), db }, remote })
  assert.equal(r.ok, true)
  assert.equal(r.pushed, 2)
  assert.equal(r.inserted, 2)
  assert.equal(r.cursor, 1700000005000)

  assert.equal(calls.length, 1)
  const slices = calls[0].slices
  assert.equal(slices.length, 2)
  assert.deepEqual(
    slices.map((s) => [s.text, s.role, s.ts, s.session_id]),
    [
      ['示例事项一', 'user', 1700000000000, 'sess-1'],
      ['示例事项二（assistant）', 'assistant', 1700000005000, 'sess-1'],
    ],
    '按 ts_start 升序，text/role/ts/session_id 逐条对上'
  )

  const cur = db.prepare(`SELECT v FROM memory_meta WHERE k='sync.l2PushedTs'`).get()
  assert.equal(cur.v, 1700000005000, '游标应写回 memory_meta')
  db.close()
})

test('syncL2ToHub：再调一次 → pushed=0（游标生效，不重复推）', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一', ts: 1700000000000 })
  insertSlice(db, { l2_id: 'l2', text: '示例事项二', ts: 1700000005000 })
  const calls = []
  const remote = makeRemote(calls)
  const store = { warmup: Promise.resolve(), db }

  const a = await syncL2ToHub({ store, remote })
  assert.equal(a.pushed, 2)
  const b = await syncL2ToHub({ store, remote })
  assert.equal(b.ok, true)
  assert.equal(b.pushed, 0)
  assert.equal(b.cursor, 1700000005000, '无新行时游标保持不变')
  assert.equal(calls.length, 1, '第二次不应再调用 remote.l2')
  db.close()
})

test('syncL2ToHub：新增更晚的 1 条 → 只推这 1 条', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一', ts: 1700000000000 })
  insertSlice(db, { l2_id: 'l2', text: '示例事项二', ts: 1700000005000 })
  const calls = []
  const remote = makeRemote(calls)
  const store = { warmup: Promise.resolve(), db }

  await syncL2ToHub({ store, remote })
  insertSlice(db, { l2_id: 'l3', text: '示例事项三（新增）', ts: 1700000009000, role: 'assistant' })

  const r = await syncL2ToHub({ store, remote })
  assert.equal(r.ok, true)
  assert.equal(r.pushed, 1)
  assert.equal(r.cursor, 1700000009000)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].slices, [
    { text: '示例事项三（新增）', role: 'assistant', ts: 1700000009000, session_id: 'sess-1' },
  ])
  db.close()
})

// ============ 远端不可用 / 推送失败 ============

test('syncL2ToHub：remote 未启用或没有 l2 方法 → ok:false 且不调用', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一', ts: 1700000000000 })
  const calls = []
  const store = { warmup: Promise.resolve(), db }

  const r1 = await syncL2ToHub({ store, remote: { enabled: false } })
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, 'remote disabled')

  const r2 = await syncL2ToHub({ store, remote: { enabled: true } }) // 没有 l2 方法
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'remote disabled')

  const r3 = await syncL2ToHub({ store, remote: null })
  assert.equal(r3.ok, false)

  assert.equal(calls.length, 0, '不应调用 remote.l2')
  assert.equal(db.prepare(`SELECT count(*) c FROM memory_meta WHERE k='sync.l2PushedTs'`).get().c, 0, '游标不应被写')
  db.close()
})

test('syncL2ToHub：push 返回 {ok:false} → ok:false，游标未推进（下次重推同批）', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一', ts: 1700000000000 })
  insertSlice(db, { l2_id: 'l2', text: '示例事项二', ts: 1700000005000 })
  const calls = []
  let fail = true
  const remote = makeRemote(calls, {
    respond: () => (fail ? { ok: false } : { ok: true, inserted: 2 }),
  })
  const store = { warmup: Promise.resolve(), db }

  const a = await syncL2ToHub({ store, remote })
  assert.equal(a.ok, false)
  assert.equal(a.reason, 'push failed')
  assert.equal(db.prepare(`SELECT count(*) c FROM memory_meta WHERE k='sync.l2PushedTs'`).get().c, 0, '失败后不应写游标')

  fail = false
  const b = await syncL2ToHub({ store, remote })
  assert.equal(b.ok, true)
  assert.equal(b.pushed, 2, '游标未推进，应重推同样 2 条')
  assert.equal(b.cursor, 1700000005000)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].slices.map((s) => s.l2_id ?? s.text), ['示例事项一', '示例事项二'])
  db.close()
})

test('syncL2ToHub：remote.l2 抛异常 → ok:false 不抛，游标未推进', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一', ts: 1700000000000 })
  const calls = []
  const remote = {
    enabled: true,
    l2: async () => {
      calls.push(1)
      throw new Error('模拟网络异常')
    },
  }
  const r = await syncL2ToHub({ store: { warmup: Promise.resolve(), db }, remote })
  assert.equal(r.ok, false)
  assert.match(r.reason, /模拟网络异常/)
  assert.equal(db.prepare(`SELECT count(*) c FROM memory_meta WHERE k='sync.l2PushedTs'`).get().c, 0)
  db.close()
})

// ============ 边界 ============

test('syncL2ToHub：空表 → ok:true, pushed:0，不推不调用', async () => {
  const db = makeDb()
  const calls = []
  const remote = makeRemote(calls)
  const r = await syncL2ToHub({ store: { warmup: Promise.resolve(), db }, remote })
  assert.equal(r.ok, true)
  assert.equal(r.pushed, 0)
  assert.equal(r.inserted, 0)
  assert.equal(r.cursor, 0)
  assert.equal(calls.length, 0, '空表不应调用 remote.l2')
  db.close()
})

test('syncL2ToHub：非 active 的 l2_slice 不推', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一（已归档）', ts: 1700000000000, status: 'archived' })
  insertSlice(db, { l2_id: 'l2', text: '示例事项二（已合并）', ts: 1700000005000, status: 'merged' })
  insertSlice(db, { l2_id: 'l3', text: '示例事项三（正常）', ts: 1700000009000 })
  const calls = []
  const remote = makeRemote(calls)
  const r = await syncL2ToHub({ store: { warmup: Promise.resolve(), db }, remote })
  assert.equal(r.ok, true)
  assert.equal(r.pushed, 1)
  assert.deepEqual(calls[0].slices.map((s) => s.text), ['示例事项三（正常）'])
  db.close()
})

test('syncL2ToHub：limit 生效（只推前 limit 条，游标停在第 limit 条）', async () => {
  const db = makeDb()
  insertSlice(db, { l2_id: 'l1', text: '示例事项一', ts: 1700000000000 })
  insertSlice(db, { l2_id: 'l2', text: '示例事项二', ts: 1700000005000 })
  insertSlice(db, { l2_id: 'l3', text: '示例事项三', ts: 1700000009000 })
  const calls = []
  const remote = makeRemote(calls)
  const store = { warmup: Promise.resolve(), db }

  const a = await syncL2ToHub({ store, remote, limit: 2 })
  assert.equal(a.pushed, 2)
  assert.equal(a.cursor, 1700000005000)
  const b = await syncL2ToHub({ store, remote, limit: 2 })
  assert.equal(b.pushed, 1, '剩下的 1 条下次推')
  assert.equal(b.cursor, 1700000009000)
  db.close()
})