// hub L2 测试：ingestL2 幂等入库 + searchL2 词面检索
// 建库方式同 tests/l3.test.mjs（:memory: + 全量 DDL）
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { DDL } from '../src/store/schema.generated.mjs'
import { ingestL2, searchL2 } from '../hub/l2.mjs'

const NS = 'test-ns'
const OWNER = 'tester'

function makeDb() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  return db
}

// ============ ingestL2 ============

test('ingestL2：入库 2 条并自动补建 persona', () => {
  const db = makeDb()
  const r = ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [
      { text: '示例：项目A 采用里程碑计划', ts: 1700000000000 },
      { text: '占位事项已处理', ts: 1700000001000, role: 'assistant' },
    ],
  })
  assert.equal(r.inserted, 2)
  assert.equal(r.total, 2)
  assert.equal(db.prepare('SELECT count(*) c FROM l2_slice').get().c, 2)
  const p = db.prepare('SELECT count(*) c FROM persona WHERE persona_id=?').get(OWNER)
  assert.equal(p.c, 1, 'persona 缺失时应自动补建')
  db.close()
})

test('ingestL2：字段落库正确（role/session_id/scope/status/len）', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [{ text: '占位事项已处理', ts: 1700000001000, role: 'assistant' }],
  })
  const row = db.prepare('SELECT role, session_id, owner_persona_id, namespace, access_scope, status, doc_len, chunk_hash, ts_start, ts_end, created_at FROM l2_slice').get()
  assert.equal(row.role, 'assistant')
  assert.equal(row.session_id, 'hub-' + OWNER, 'session_id 缺省应为 hub-<owner>')
  assert.equal(row.owner_persona_id, OWNER)
  assert.equal(row.namespace, NS)
  assert.equal(row.access_scope, 'shared')
  assert.equal(row.status, 'active')
  assert.equal(row.doc_len, '占位事项已处理'.length)
  assert.ok(row.chunk_hash, 'chunk_hash 应有值')
  assert.equal(row.ts_start, 1700000001000)
  assert.equal(row.ts_end, 1700000001000)
  assert.equal(row.created_at, 1700000000000)
  db.close()
})

test('ingestL2：重复 ingest 同内容幂等（inserted=0）', () => {
  const db = makeDb()
  const slices = [{ text: '示例：重复内容测试', ts: 1700000000000 }]
  const a = ingestL2({ db, namespace: NS, owner: OWNER, now: 1700000000000, slices })
  const b = ingestL2({ db, namespace: NS, owner: OWNER, now: 1700000009999, slices })
  assert.equal(a.inserted, 1)
  assert.equal(b.inserted, 0, '重复 ingest 不应新增')
  assert.equal(db.prepare('SELECT count(*) c FROM l2_slice').get().c, 1)
  db.close()
})

test('ingestL2：空文本与非法 role 跳过，合法条目仍入库', () => {
  const db = makeDb()
  const r = ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [
      { text: '   ', ts: 1700000000000 },            // 空文本 → 跳过
      { text: '合法示例一', ts: 1700000000001, role: 'sys' }, // 非法 role → 跳过
      { text: '合法示例二', ts: 1700000000002 },      // 合法（role 缺省 user）
    ],
  })
  assert.equal(r.inserted, 1)
  assert.equal(r.total, 3)
  const rows = db.prepare('SELECT text, role FROM l2_slice').all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '合法示例二')
  assert.equal(rows[0].role, 'user', 'role 缺省应为 user')
  db.close()
})

test('ingestL2：ts 缺省用 now；session_id 可显式指定', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [{ text: '无时间示例' }, { text: '带会话示例', ts: 1700000005000, session_id: 'sess-9' }],
  })
  const a = db.prepare("SELECT ts_start FROM l2_slice WHERE text='无时间示例'").get()
  const b = db.prepare("SELECT session_id FROM l2_slice WHERE text='带会话示例'").get()
  assert.equal(a.ts_start, 1700000000000, 'ts 缺省应落 now')
  assert.equal(b.session_id, 'sess-9')
  db.close()
})

// ============ searchL2 ============

test('searchL2：词面命中、ts 倒序、中文可匹配', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [
      { text: '项目A 里程碑评审安排', ts: 1700000000000 },
      { text: '项目A 占位资料补充', ts: 1700000005000 },
      { text: '无关事项', ts: 1700000009000 },
    ],
  })
  const items = searchL2({ db, namespace: NS, query: '项目 A' })
  assert.equal(items.length, 2, '只应命中含「项目」「A」的两条')
  assert.ok(items.every((x) => x.text.includes('项目A')))
  assert.equal(items[0].text, '项目A 占位资料补充', 'ts_start 新的应排前')
  assert.ok(items[0].ts >= items[1].ts)
  assert.match(items[0].time, /^\d{4}-\d{2}-\d{2}$/, 'time 应为 YYYY-MM-DD')
  assert.ok(items[0].l2_id && items[0].role && items[0].session_id)
  db.close()
})

test('searchL2：命中词数多者排前（得分=命中词数）', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [
      { text: '仅占位事项', ts: 1700000000000 },
      { text: '占位事项与示例补充', ts: 1700000001000 },
    ],
  })
  const items = searchL2({ db, namespace: NS, query: '占位 示例' })
  assert.equal(items.length, 2)
  assert.equal(items[0].text, '占位事项与示例补充', '命中 2 词的应排第一')
  db.close()
})

test('searchL2：别的 namespace 查不到', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [{ text: '示例独占内容', ts: 1700000000000 }],
  })
  assert.deepEqual(searchL2({ db, namespace: 'other-ns', query: '示例' }), [])
  assert.equal(searchL2({ db, namespace: NS, query: '示例' }).length, 1)
  db.close()
})

test('searchL2：query 空 / 缺省 → []', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [{ text: '示例内容', ts: 1700000000000 }],
  })
  assert.deepEqual(searchL2({ db, namespace: NS, query: '' }), [])
  assert.deepEqual(searchL2({ db, namespace: NS, query: '   ' }), [])
  assert.deepEqual(searchL2({ db, namespace: NS }), [], 'query 缺省也应返回 []')
  db.close()
})

test('searchL2：无命中 → []', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [{ text: '示例内容', ts: 1700000000000 }],
  })
  assert.deepEqual(searchL2({ db, namespace: NS, query: '不存在的词' }), [])
  db.close()
})

test('searchL2：limit 生效', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [
      { text: '示例事项一', ts: 1700000000000 },
      { text: '示例事项二', ts: 1700000001000 },
      { text: '示例事项三', ts: 1700000002000 },
    ],
  })
  const items = searchL2({ db, namespace: NS, query: '示例', limit: 2 })
  assert.equal(items.length, 2)
  assert.equal(items[0].text, '示例事项三', 'ts 最新应排第一')
  db.close()
})

test('searchL2：status 非 active 不出现（软删后查不到）', () => {
  const db = makeDb()
  ingestL2({
    db, namespace: NS, owner: OWNER, now: 1700000000000,
    slices: [{ text: '示例待归档', ts: 1700000000000 }],
  })
  db.prepare("UPDATE l2_slice SET status='archived'").run()
  assert.deepEqual(searchL2({ db, namespace: NS, query: '示例' }), [])
  db.close()
})

test('searchL2：内部异常返回 [] 不抛', () => {
  assert.deepEqual(searchL2({ db: null, namespace: NS, query: '示例' }), [])
})