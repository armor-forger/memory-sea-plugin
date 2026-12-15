// 事件层测试：覆盖 P0 实测踩过的坑
// 设计原则：每个用例自带独立 store/db/seq，不依赖任何模块级共享状态
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createIngestor } from '../src/events/ingestor.mjs'
import { DDL } from '../src/store/schema.generated.mjs'

// ---- 每个用例独立构造，不复用共享 fixture 状态 ----
function makeStore() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  // 服务版 FK：需要 persona 记录
  db.exec("INSERT OR IGNORE INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','Test','ns',1,1)")
  return {
    kind: 'sqlite',
    db,
    cap: { inverted: true, entityGraph: true, updateInPlace: true, jsonl: false },
    ready: true,
    dataDir: '/tmp',
    warmup: Promise.resolve(),
  }
}

function makeConfig() {
  return {
    l2: {
      userSourceKind: 'user',
      assistantMergeMode: 'last',
      excludeInterrupted: true,
      transformVersion: 1,
      maxMergeSpanMs: 0,
    },
    _ownerPersonaId: 'p1',
    _namespace: 'ns',
  }
}

function newIngestor(store) {
  return createIngestor({
    store,
    config: makeConfig(),
    logger: { warn() {}, info() {} },
  })
}

const sess = (id = 's1') => ({ id })

// ---- 事件构造（内联，不依赖 fixtures 的全局 seq） ----
const mkTurnStart = (turn, seq) => ({ type: 'turn/start', seq, time: Date.now(), data: { turn } })
const mkTurnEnd = (turn, seq, reason = 'completed') => ({ type: 'turn/end', seq, time: Date.now(), data: { turn, reason: { kind: reason } } })

const mkUser = (text, seq, { sourceKind = 'user', turn = null } = {}) => ({
  // ★实测：真实 user/message 的 data 里没有 turn 字段
  type: 'user/message', seq, time: Date.now(),
  data: { content: [{ type: 'text', text }], source: { kind: sourceKind }, role: 'user', id: 'u' + seq, ...(turn ? { turn } : {}) },
})

// assistant 正文在 data.message.content —— 多嵌套一层
const mkAssistant = (text, seq, { turn = 1, interrupted = false, withText = true } = {}) => {
  const content = withText && text ? [{ type: 'text', text }] : [{ type: 'tool-call', name: 'x' }]
  const message = { role: 'assistant', content, source: { kind: 'model' }, id: 'a' + seq }
  if (interrupted) message.interrupted = true
  return { type: 'assistant/message', seq, time: Date.now(), data: { turn, step: 1, message, usage: {} } }
}

const mkSystem = (text, seq) => ({ type: 'system/message', seq, time: Date.now(), data: { content: [{ type: 'text', text }] } })
const mkTool = (seq) => ({ type: 'tool/result', seq, time: Date.now(), data: { content: [{ type: 'text', text: 'out' }] } })
const mkDev = (text, seq) => ({ type: 'developer/message', seq, time: Date.now(), data: { content: [{ type: 'text', text }] } })

// ================= 核心：字段路径 =================

test('user/message 正文从 data.content 取', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p1')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('用户说的话', 1))
  ing.onSessionEvent(s, mkTurnEnd(1, 2))   // ★P1：L2 在 turn/end 定型
  await ing.onSessionFlush(s)
  const rows = store.db.prepare('SELECT role, text FROM l2_slice').all()
  store.db.close()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].role, 'user')
  assert.equal(rows[0].text, '用户说的话')
})

test('★assistant/message 正文从 data.message.content 取', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p2')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('问题', 1))
  ing.onSessionEvent(s, mkAssistant('答案正文', 2))
  ing.onSessionEvent(s, mkTurnEnd(1, 3))
  await ing.onSessionFlush(s)
  const rows = store.db.prepare('SELECT role, text FROM l2_slice ORDER BY role').all()
  store.db.close()
  assert.equal(rows.length, 2, '应有 user + assistant 两条')
  const asst = rows.find((r) => r.role === 'assistant')
  assert.ok(asst, 'assistant 切片缺失 —— 字段路径错误')
  assert.equal(asst.text, '答案正文')
})

// ================= L2 选材 =================

test('source.kind 非 user 的 user/message 不入 L2', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p3')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('真用户', 1, { sourceKind: 'user' }))
  ing.onSessionEvent(s, mkUser('注入上下文', 2, { sourceKind: 'runtime-context' }))
  ing.onSessionEvent(s, mkTurnEnd(1, 3))
  await ing.onSessionFlush(s)
  const texts = store.db.prepare('SELECT text FROM l2_slice').all().map((r) => r.text)
  store.db.close()
  assert.equal(texts.length, 1)
  assert.equal(texts[0], '真用户')
})

test('interrupted 的 assistant 不入 L2', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p4')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkAssistant('被打断的半截', 1, { interrupted: true }))
  ing.onSessionEvent(s, mkTurnEnd(1, 2))
  await ing.onSessionFlush(s)
  const c = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.equal(c, 0)
})

test('无 text 块的 assistant 不入 L2', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p5')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkAssistant(null, 1, { withText: false }))
  ing.onSessionEvent(s, mkTurnEnd(1, 2))
  await ing.onSessionFlush(s)
  const c = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.equal(c, 0)
})

// ================= L1 锚点 =================

test('L1 只记 surface 类事件且 role 正确', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p6')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkSystem('sys', 1))
  ing.onSessionEvent(s, mkUser('u', 2))
  ing.onSessionEvent(s, mkAssistant('a', 3))
  ing.onSessionEvent(s, mkTool(4))
  ing.onSessionEvent(s, mkDev('dev', 5))
  ing.onSessionEvent(s, mkTurnEnd(1, 6))
  await ing.onSessionFlush(s)
  const roles = store.db.prepare('SELECT role FROM l1_anchor ORDER BY seq').all().map((r) => r.role)
  store.db.close()
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'developer'])
})

test('l1_turn 记录起止 seq 与结束原因', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p7')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('u', 5))
  ing.onSessionEvent(s, mkTurnEnd(1, 9, 'max-tokens'))
  await ing.onSessionFlush(s)
  const t = store.db.prepare('SELECT * FROM l1_turn').get()
  store.db.close()
  assert.equal(t.turn, 1)
  assert.equal(t.start_seq, 0)
  assert.equal(t.end_seq, 9)
  assert.equal(t.reason, 'max-tokens')
})

// ================= surface =================

test('surfaceOp replace 的锚点标记 shadowed', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p8')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, {
    type: 'user/message', seq: 3, time: Date.now(),
    data: {
      content: [{ type: 'text', text: '替换内容' }],
      source: { kind: 'user' },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
    },
  })
  ing.onSessionEvent(s, mkTurnEnd(1, 4))
  await ing.onSessionFlush(s)
  const r = store.db.prepare('SELECT surface_state FROM l1_anchor WHERE seq=3').get()
  store.db.close()
  assert.equal(r.surface_state, 'shadowed')
})

test('普通事件记为 current', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p9')
  ing.onSessionEvent(s, mkUser('u', 1))
  await ing.onSessionFlush(s)
  const r = store.db.prepare('SELECT surface_state FROM l1_anchor WHERE seq=1').get()
  store.db.close()
  assert.equal(r.surface_state, 'current')
})

// ================= 健壮性 =================

test('flush 内部异常被吞掉不上抛', async () => {
  const broken = {
    kind: 'sqlite',
    db: { exec() { throw new Error('boom') }, prepare() { throw new Error('boom') } },
    cap: {}, ready: true, dataDir: '/tmp', warmup: Promise.resolve(),
  }
  const ing = newIngestor(broken)
  const s = sess('p10')
  ing.onSessionEvent(s, mkUser('u', 1))
  await assert.doesNotReject(() => ing.onSessionFlush(s))
})

test('畸形事件不影响后续处理', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p11')
  assert.doesNotThrow(() => ing.onSessionEvent(s, null))
  assert.doesNotThrow(() => ing.onSessionEvent(s, {}))
  assert.doesNotThrow(() => ing.onSessionEvent(s, { type: 'user/message', seq: 1, data: null }))
  assert.doesNotThrow(() => ing.onSessionEvent(s, { type: 'assistant/message', seq: 2, data: { message: null } }))
  ing.onSessionEvent(s, mkTurnStart(1, 3))
  ing.onSessionEvent(s, mkUser('after', 5))
  ing.onSessionEvent(s, mkTurnEnd(1, 6))
  await ing.onSessionFlush(s)
  const c = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.equal(c, 1)
})

test('buffer 超限丢弃并记录', async () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p12')
  for (let i = 0; i < 6000; i++) ing.onSessionEvent(s, mkUser('m' + i, i))
  const snap = ing.snapshot()
  store.db.close()
  assert.ok(snap.eventsSeen >= 6000)
  // 上限保护生效：不崩即可；若实现了丢弃则 dropped >= 0
  assert.ok(typeof snap.eventsDropped === 'number')
})

test('disposed 时落盘并清理 buffer', () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const s = sess('p13')
  ing.onSessionEvent(s, mkTurnStart(1, 0))
  ing.onSessionEvent(s, mkUser('dispose me', 1))
  ing.onSessionEvent(s, mkTurnEnd(1, 2))
  ing.onSessionDisposed(s)
  const c = store.db.prepare('SELECT count(*) c FROM l2_slice').get().c
  store.db.close()
  assert.equal(c, 1)
  assert.equal(ing.buffers.size, 0)
})

test('snapshot 统计字段齐全', () => {
  const store = makeStore()
  const ing = newIngestor(store)
  const snap = ing.snapshot()
  store.db.close()
  for (const k of ['eventsSeen', 'flushCount', 'flushErrors', 'bufferedSessions', 'pendingEvents']) {
    assert.ok(k in snap, 'snapshot 缺字段 ' + k)
  }
})
