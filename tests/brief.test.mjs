// S1 brief 测试：建库方式同 l3.test.mjs；数据用词全部为中性占位
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { buildBrief } from '../src/recall/brief.mjs'
import { DDL } from '../src/store/schema.generated.mjs'

const TITLE = '【最近活动｜非当前事实，仅作参考】'
const NOW = 1700000000000            // 固定参考时间（2023-11-14T22:13:20Z）
const DAY = 86400 * 1000
const HOUR = 3600 * 1000

function makeDb() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  // event.owner_persona_id 有外键，测试需预置
  db.exec("INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','Test','ns',1,1)")
  return db
}

let idSeq = 0
function addEntity(db, canonical) {
  const id = `ent_${String(++idSeq).padStart(30, '0')}`
  db.prepare(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,anchor_src,anchor_hash,created_at)
    VALUES(?,?,?,'concept','ns','first_seen',?,1)`)
    .run(id, canonical, canonical.toLowerCase(), `hash_${id}`)
  return id
}

/** 直接 INSERT 一条事件（可控 event_ts）；entities 为 event_entity 关联行 */
function addEvent(db, { ts, essence, entities = [], recordState = 'current', timelineState = 'active' }) {
  const eid = `ev_${String(++idSeq).padStart(30, '0')}`
  // primary_entity_id 非空且有外键：没给实体就补一个占位实体（但不写 event_entity 行）
  const primary = entities[0] ?? addEntity(db, `占位实体${idSeq}`)
  db.prepare(`INSERT INTO event(event_id,request_hash,event_ts,owner_persona_id,namespace,access_scope,
      primary_entity_id,condition_text,decision,essence,event_type,record_state,timeline_state,confidence,created_at)
    VALUES(?,?,?,?,?,'shared',?,'示例条件','示例决策',?,'state',?,?,1,1)`)
    .run(eid, `hash_${eid}`, ts, 'p1', 'ns', primary, essence, recordState, timelineState)
  for (const ent of entities) {
    db.prepare(`INSERT OR IGNORE INTO event_entity(event_id,entity_id,role,confidence) VALUES(?,?,'subject',1)`)
      .run(eid, ent)
  }
  return eid
}

test('3 条事件：标题 + 3 行、最新在前、含实体名与日期', () => {
  const db = makeDb()
  const a = addEntity(db, '事项A')
  const b = addEntity(db, '事项B')
  const e1 = addEvent(db, { ts: NOW - 3 * DAY, essence: '示例事项一', entities: [a] })
  const e2 = addEvent(db, { ts: NOW - 2 * DAY, essence: '示例事项二', entities: [b] })
  const e3 = addEvent(db, { ts: NOW - 1 * DAY, essence: '示例事项三', entities: [a, b] })

  const r = buildBrief({ db, now: NOW })
  assert.ok(r.text.startsWith(TITLE), '应以标题行开头')
  const lines = r.text.split('\n')
  assert.equal(lines.length, 4, '标题 + 3 行')
  assert.equal(r.count, 3)
  assert.deepEqual(r.fps, [e3, e2, e1], 'fps 顺序应最新在前')
  assert.ok(lines[1].includes('示例事项三'), '第一行应是最新事件')
  assert.ok(lines[2].includes('示例事项二'))
  assert.ok(lines[3].includes('示例事项一'))
  assert.ok(lines[1].includes('[事项A、事项B]'), '双实体应用「、」连接')
  assert.ok(lines[3].includes('[事项A]'))
  // 日期格式 YYYY-MM-DD 且取值正确
  const d3 = new Date(NOW - 1 * DAY).toISOString().slice(0, 10)
  assert.ok(lines[1].startsWith(`- ${d3} `), '行首应是 "- 日期 "')
  db.close()
})

test('事件超过 maxItems：只列 maxItems 条，count 与行数一致', () => {
  const db = makeDb()
  const a = addEntity(db, '事项甲')
  const ids = []
  for (let i = 0; i < 5; i++) {
    ids.push(addEvent(db, { ts: NOW - (5 - i) * DAY, essence: `示例事项${i + 1}`, entities: [a] }))
  }
  const r = buildBrief({ db, now: NOW, maxItems: 3 })
  assert.equal(r.count, 3)
  assert.equal(r.fps.length, 3)
  assert.equal(r.text.split('\n').length, 4, '标题 + 3 行')
  assert.deepEqual(r.fps, [ids[4], ids[3], ids[2]], '应是最新的 3 条')
  db.close()
})

test('days 窗口：很旧的事件不出现；恰好边界包含', () => {
  const db = makeDb()
  const a = addEntity(db, '事项甲')
  addEvent(db, { ts: NOW - 10 * DAY, essence: '很旧事项', entities: [a] })
  addEvent(db, { ts: NOW - 3 * DAY, essence: '边界事项', entities: [a] })   // 恰好 >= 边界
  addEvent(db, { ts: NOW - 12 * HOUR, essence: '近期事项', entities: [a] })

  const r = buildBrief({ db, now: NOW, days: 3 })
  assert.equal(r.count, 2, '窗口内应有 2 条')
  assert.ok(r.text.includes('边界事项'), 'event_ts 恰在边界应包含')
  assert.ok(r.text.includes('近期事项'))
  assert.ok(!r.text.includes('很旧事项'), '窗口外不应出现')

  const r2 = buildBrief({ db, now: NOW, days: 1 })
  assert.equal(r2.count, 1)
  assert.ok(r2.text.includes('近期事项'))
  assert.ok(!r2.text.includes('边界事项'))
  db.close()
})

test('空库返回 { text: "", fps: [], count: 0 }', () => {
  const db = makeDb()
  const r = buildBrief({ db, now: NOW })
  assert.deepEqual(r, { text: '', fps: [], count: 0 })
  db.close()
})

test('fps 等于列出事件的 event_id 数组（顺序同文本）', () => {
  const db = makeDb()
  const a = addEntity(db, '事项甲')
  const e1 = addEvent(db, { ts: NOW - 2 * DAY, essence: '事项一', entities: [a] })
  const e2 = addEvent(db, { ts: NOW - 1 * DAY, essence: '事项二', entities: [a] })

  const r = buildBrief({ db, now: NOW })
  assert.deepEqual(r.fps, [e2, e1])
  assert.equal(r.count, r.fps.length)
  // 文本行顺序与 fps 一致
  const lines = r.text.split('\n').slice(1)
  lines.forEach((line, i) => {
    const ev = db.prepare('SELECT essence FROM event WHERE event_id=?').get(r.fps[i])
    assert.ok(line.includes(ev.essence), `第 ${i} 行应对应 fps[${i}]`)
  })
  db.close()
})

test('budgetChars 很小：截断后仍保留标题行', () => {
  const db = makeDb()
  const a = addEntity(db, '事项甲')
  addEvent(db, { ts: NOW - 1 * DAY, essence: '示例事项', entities: [a] })
  const r = buildBrief({ db, now: NOW, budgetChars: 18 })   // 标题 16 字符，事件行放不下
  assert.ok(r.text.startsWith(TITLE), '仍应以标题开头')
  assert.equal(r.text, TITLE, '预算内放不下任何事件行时只保留标题')
  assert.equal(r.count, 0)
  assert.deepEqual(r.fps, [])
  db.close()
})

test('没有实体的事件：行也能输出，且不带 [...] 标签', () => {
  const db = makeDb()
  // entities: [] → 只有 primary_entity_id，没有 event_entity 行
  addEvent(db, { ts: NOW - 1 * DAY, essence: '无实体事项', entities: [] })
  const r = buildBrief({ db, now: NOW })
  assert.equal(r.count, 1)
  const line = r.text.split('\n')[1]
  assert.ok(line.startsWith('- '), '行首应为 "- "')
  assert.ok(!line.includes('['), '没有实体关联时不应出现 [...]')
  assert.ok(line.includes('无实体事项'))
  db.close()
})

test('superseded 与 folded 的事件不出现', () => {
  const db = makeDb()
  const a = addEntity(db, '事项甲')
  addEvent(db, { ts: NOW - 1 * DAY, essence: '当前事项', entities: [a] })
  addEvent(db, { ts: NOW - 2 * DAY, essence: '被取代事项', entities: [a], recordState: 'superseded' })
  addEvent(db, { ts: NOW - 3 * DAY, essence: '已折叠事项', entities: [a], timelineState: 'folded' })
  const r = buildBrief({ db, now: NOW })
  assert.equal(r.count, 1)
  assert.ok(r.text.includes('当前事项'))
  assert.ok(!r.text.includes('被取代事项'))
  assert.ok(!r.text.includes('已折叠事项'))
  db.close()
})

test('essence 超过 80 字被截断', () => {
  const db = makeDb()
  const a = addEntity(db, '事项甲')
  addEvent(db, { ts: NOW - 1 * DAY, essence: '示'.repeat(100), entities: [a] })
  const r = buildBrief({ db, now: NOW })
  const line = r.text.split('\n')[1]
  assert.ok(line.includes('示'.repeat(80)), '应保留前 80 字')
  assert.ok(!line.includes('示'.repeat(81)), '不应超过 80 字')
  db.close()
})

test('总行数不超过 50（含标题行）', () => {
  const db = makeDb()
  const a = addEntity(db, '事项甲')
  for (let i = 0; i < 60; i++) {
    addEvent(db, { ts: NOW - (60 - i) * HOUR, essence: `示例事项${i}`, entities: [a] })
  }
  const r = buildBrief({ db, now: NOW, maxItems: 60 })
  assert.equal(r.text.split('\n').length, 50, '标题 + 49 行')
  assert.equal(r.count, 49)
  assert.equal(r.fps.length, 49)
  db.close()
})

test('坏输入不抛异常：prepare 抛错 / 无 db 都返回空结果', () => {
  assert.deepEqual(buildBrief({ db: null }), { text: '', fps: [], count: 0 })
  const badDb = { prepare() { throw new Error('boom') } }
  assert.deepEqual(buildBrief({ db: badDb }), { text: '', fps: [], count: 0 })
})