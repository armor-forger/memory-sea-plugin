import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { DDL } from '../src/store/schema.generated.mjs'
import { registerTools } from '../src/tools/index.mjs'
import { createIngestor } from '../src/events/ingestor.mjs'
import { createTurnReminder } from '../src/events/turn-reminder.mjs'
import { createL3 } from '../src/l3/index.mjs'
import { createRecall } from '../src/recall/index.mjs'
import { decideAutoRecall, hasHistoryIntent } from '../src/recall/policy.mjs'

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  db.exec("INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','T','ns',1,1)")
  const store = { kind: 'sqlite', db, cap: {}, warmup: Promise.resolve(), dataDir: '/tmp' }
  const config = {
    l2: { userSourceKind: 'user', assistantMergeMode: 'last', excludeInterrupted: true, transformVersion: 1, maxMergeSpanMs: 0 },
    recall: { candidates: 100, topK: 8, budgetChars: 1200, maxDfRatio: 0.05, maxScanRows: 50000, l2FallbackMaxItems: 2, l2FallbackMaxChars: 400 },
    turnReminder: { enabled: true, contextCharsThreshold: 2000, maxTurnsWithoutCommit: 3 },
    _ownerPersonaId: 'p1', _namespace: 'ns',
  }
  return { db, store, config }
}

test('轻量 prompt 不超过 420 字，暴露 4 个工具（三表 + L2 检索）', () => {
  const source = readFileSync(new URL('../src/prompt.mjs', import.meta.url), 'utf8')
  const prompt = source.match(/const WRITE_STANDARD = `([\s\S]*?)`\n/)?.[1] || ''
  assert.ok(prompt.length <= 420)
  const definitions = []
  registerTools({
    defineTool: (definition) => definition,
    ctx: { tools: { register: (definition) => definitions.push(definition) } },
    deps: {},
  })
  // 三表设计：事件表(写/查) + 归一表(合并) = 3 个工具
  const names = definitions.map((d) => d.name)
  assert.ok(names.includes('memory_write') && names.includes('memory_recall') && names.includes('memory_merge'),
    '必须包含 write/recall/merge: ' + names.join(','))
  assert.ok(names.length >= 3 && names.length <= 4, '工具数应为 3 或 4: ' + names.length)
  // 低频能力不注册（底层仍在，只是不占 schema）
  assert.ok(!definitions.some((d) => [
    'memory_forget', 'memory_get_fold', 'memory_stats', 'memory_distill_session',
    'memory_admin', 'memory_timeline', 'memory_find_entities', 'memory_normalize_entities',
  ].includes(d.name)))

  // ★schema 总量硬上限：3-4 个工具必须 < 1600 字符（约 457 token）
  //   A3 加了 memory_search（L2 原文检索），比 A 的 3 工具多 298 字符
  const total = definitions.reduce((a, d) => a + JSON.stringify(d).length, 0)
  assert.ok(total < 1600, `4 个工具 schema 合计 ${total} 字符，超过 1600 上限`)
})

test('自动召回：普通续写不查、历史意图查、同问去重、压缩强制查一次', () => {
  assert.equal(hasHistoryIntent('上次端口是多少'), true)
  assert.equal(decideAutoRecall({ query: '继续跟进项目', queryKey: 1 }).allow, false)
  assert.equal(decideAutoRecall({ query: '上次端口是多少', queryKey: 2 }).allow, true)
  assert.equal(decideAutoRecall({ query: '上次端口是多少', queryKey: 2, lastQueryKey: 2 }).allow, false)
  const compacted = decideAutoRecall({ query: '继续', queryKey: 3, lastQueryKey: 3, compactionTs: 20, injectedCompactionTs: 10 })
  assert.equal(compacted.allow, true)
  assert.equal(compacted.reason, 'compaction')
  assert.equal(decideAutoRecall({ query: '继续', queryKey: 3, lastQueryKey: 3, compactionTs: 20, injectedCompactionTs: 20 }).allow, false)
})

test('reminder 轻量且 compaction 水位落库', async () => {
  const { store, config, db } = makeEnv()
  const reminder = createTurnReminder({ ctx: {}, config, store, logger: { warn() {} } })
  const notice = reminder.buildReminder({ session: { id: 's1' } }, '项'.repeat(2001))
  assert.ok(notice)
  assert.ok(notice.content[0].text.length <= 120)
  const ingestor = createIngestor({ store, config, logger: { warn() {}, info() {} } })
  const session = { id: 's1' }
  ingestor.onSessionEvent(session, { type: 'compaction/summary', seq: 1, time: 12345, data: { shadowedSeqs: [] } })
  await ingestor.onSessionFlush(session)
  assert.equal(db.prepare("SELECT v FROM memory_meta WHERE k='compaction.lastTs.s1'").get().v, 12345)
  db.close()
})

test('召回 L3 优先，L2 仅在无 L3 时限量兜底', async () => {
  const { store, config, db } = makeEnv()
  const ingestor = createIngestor({ store, config, logger: { warn() {}, info() {} } })
  const session = { id: 's1' }
  const events = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: '部署端口是多少；独特原文' + '长'.repeat(800) }], source: { kind: 'user' } } },
    { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const event of events) ingestor.onSessionEvent(session, event)
  await ingestor.onSessionFlush(session)
  const l3 = createL3({ store, config })
  await l3.commitEvent({
    entities: [{ canonical: 'svc', entity_type: 'project' }],
    event_ts: 1700000000000, essence: '部署端口是 8080', event_type: 'history',
  })
  const recall = createRecall({ store, config, l3 })
  const l3First = await recall.recall({ query: '端口', exclude_session_id: 's1' })
  assert.ok(l3First.items.length > 0)
  assert.ok(l3First.items.every((item) => item.kind === 'l3'))
  const fallback = await recall.recall({ query: '独特原文', exclude_session_id: 'another-session' })
  assert.ok(fallback.items.length > 0)
  assert.ok(fallback.items.every((item) => item.kind === 'l2'))
  assert.ok(fallback.items.length <= 2)
  assert.ok(fallback.items.every((item) => item.text.length <= 400))
  assert.ok(fallback.search.mode.includes('l2-fallback'))
  db.close()
})

test('折叠能力保留在底层（不暴露成工具，但 l3 仍支持 fold_event_ids）', async () => {
  const { store, config, db } = makeEnv()
  const l3 = createL3({ store, config })
  const base = { entities: [{ canonical: 'p', entity_type: 'project' }], event_type: 'history' }
  const a = await l3.commitEvent({ ...base, event_ts: 1700000000000, essence: 'a' })
  const b = await l3.commitEvent({ ...base, event_ts: 1700000001000, essence: 'b' })
  const m = await l3.commitEvent({ ...base, event_ts: 1700000001000, ts_start: 1700000000000, ts_end: 1700000001000, essence: 'm', fold_event_ids: [a.event_id, b.event_id] })

  // 折叠成员写进 event_fold 表（底层能力不因工具极简而丢失）
  const members = db.prepare('SELECT member_event_id FROM event_fold WHERE milestone_event_id=?').all(m.event_id)
  assert.equal(members.length, 2)

  // 但工具层不再暴露 admin/get_fold —— schema 保持极简
  const definitions = []
  registerTools({
    defineTool: (definition) => definition,
    ctx: { tools: { register: (definition) => definitions.push(definition) } },
    deps: { l3, recall: createRecall({ store, config, l3 }), store, ingestor: { snapshot: () => ({}) }, backfill: null },
  })
  assert.ok(!definitions.some((d) => d.name === 'memory_admin' || d.name === 'memory_get_fold'))
  db.close()
})
