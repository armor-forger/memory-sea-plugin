// 完全对齐验收：26 张表（服务版 17 + 插件 9）哪些被真实写入
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { DDL, SCHEMA_VERSION } from '../src/store/schema.generated.mjs'
import { createIngestor } from '../src/events/ingestor.mjs'
import { createL3 } from '../src/l3/index.mjs'
import { createRecall } from '../src/recall/index.mjs'

const SERVICE_TABLES = ['schema_meta', 'persona', 'conversation', 'entity', 'raw_message',
  'raw_block', 'clean_slice', 'slice_member', 'raw_message_entity', 'entity_alias', 'event',
  'event_entity', 'event_source_ref', 'event_fold', 'event_embedding', 'norm_mapping',
  'norm_mapping_member']
const PLUGIN_TABLES = ['l1_watermark', 'l1_turn', 'l1_anchor', 'l2_slice', 'l2_slice_member',
  'l2_postings', 'l2_token_stat', 'memory_meta', 'tombstone']
const ALL_TABLES = [...SERVICE_TABLES, ...PLUGIN_TABLES]

// 这些表按设计在"无向量/无遗忘"时本就为空
const EXPECTED_EMPTY = new Set(['event_embedding', 'tombstone', 'norm_mapping_member', 'l1_watermark'])

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  db.exec(`INSERT INTO schema_meta(key,value) VALUES('schema_version','${SCHEMA_VERSION}')
           ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
  db.exec("INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p1','T','ns',1,1)")
  const store = {
    kind: 'sqlite', db,
    cap: { inverted: true, entityGraph: true, updateInPlace: true, jsonl: false },
    ready: true, dataDir: '/tmp', warmup: Promise.resolve(),
  }
  const config = {
    l2: { userSourceKind: 'user', assistantMergeMode: 'last', excludeInterrupted: true, transformVersion: 1, maxMergeSpanMs: 0 },
    recall: { candidates: 100, topK: 8, budgetChars: 2000, maxDfRatio: 0.05, maxScanRows: 50000 },
    _ownerPersonaId: 'p1', _namespace: 'ns',
  }
  return { db, store, config }
}

test('★26 张表全部存在（服务版 17 + 插件 9）', () => {
  const { db } = makeEnv()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name)
  db.close()
  assert.equal(tables.length, 26, `应为 26 张表，实际 ${tables.length}`)
  for (const t of ALL_TABLES) assert.ok(tables.includes(t), `缺表 ${t}`)
})

test('★schema_meta 建成即写版本号（对齐服务版 initialize）', () => {
  const { db } = makeEnv()
  const r = db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()
  db.close()
  assert.equal(r.value, String(SCHEMA_VERSION))
})

test('★真实写入流后，服务版表被填充', async () => {
  const { db, store, config } = makeEnv()
  const ingestor = createIngestor({ store, config, logger: { warn() {}, info() {} } })
  const l3 = createL3({ store, config })

  // 1) 事件流（L1/L2）
  const session = { id: 'sess-1' }
  const evs = [
    { type: 'turn/start', seq: 0, time: 1700000000000, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 1700000000001, data: { content: [{ type: 'text', text: '部署端口是多少' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, time: 1700000000002, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '端口是 8080' }], source: { kind: 'model' } }, usage: {} } },
    { type: 'turn/end', seq: 3, time: 1700000000003, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const e of evs) ingestor.onSessionEvent(session, e)
  await ingestor.onSessionFlush(session)

  // 2) L3 事件（含 source_refs 以触发 raw_message_entity）
  const a = await l3.commitEvent({
    entities: [{ canonical: 'proj', entity_type: 'project', role: 'subject' }],
    event_ts: 1700000000001,
    essence: '端口是 8080',
    event_type: 'history',
    source_refs: [{ layer: 'L1', session_id: 'sess-1', seq: 1 }],
  })
  const b = await l3.commitEvent({
    entities: [{ canonical: 'proj', entity_type: 'project', role: 'subject' }],
    event_ts: 1700000000002,
    essence: '另一件事',
    event_type: 'history',
  })

  // 3) 折叠（触发 event_fold）
  await l3.commitEvent({
    entities: [{ canonical: 'proj', entity_type: 'project', role: 'subject' }],
    event_ts: 1700000000002,
    ts_start: 1700000000001, ts_end: 1700000000002,
    essence: '里程碑',
    event_type: 'history',
    fold_event_ids: [a.event_id, b.event_id],
  })

  // 4) 归一化（触发 norm_mapping/member）
  const e1 = db.prepare("SELECT entity_id FROM entity WHERE canonical='proj'").get().entity_id
  await l3.commitEvent({ entities: [{ canonical: 'project-alias', entity_type: 'project' }], event_ts: 1700000000003, essence: 'x' })
  const e2 = db.prepare("SELECT entity_id FROM entity WHERE canonical='project-alias'").get().entity_id
  await l3.normalizeEntities({ source_entity_ids: [e2], canonical_entity_id: e1, rationale: 'same' })

  // 5) 统计
  const counts = {}
  for (const t of ALL_TABLES) {
    try { counts[t] = db.prepare(`SELECT count(*) c FROM ${t}`).get().c } catch { counts[t] = -1 }
  }
  db.close()

  // 断言：除了设计上本就为空的表，服务版表都必须有数据
  for (const t of SERVICE_TABLES) {
    if (EXPECTED_EMPTY.has(t)) continue
    assert.ok(counts[t] > 0, `服务版表 ${t} 应有数据，实际 ${counts[t]}`)
  }
  for (const t of PLUGIN_TABLES) {
    if (EXPECTED_EMPTY.has(t)) continue
    assert.ok(counts[t] > 0, `插件表 ${t} 应有数据，实际 ${counts[t]}`)
  }

  // 打印填充情况
  const filled = ALL_TABLES.filter(t => counts[t] > 0)
  console.log(`\n  填充: ${filled.length}/26 张表`)
  for (const t of ALL_TABLES) {
    const mark = counts[t] > 0 ? '✓' : (EXPECTED_EMPTY.has(t) ? '○' : '✗')
    console.log(`    ${mark} ${t.padEnd(22)} ${counts[t]}`)
  }
})

test('★recall.counts() 覆盖全部 26 张表', async () => {
  const { db, store, config } = makeEnv()
  const l3 = createL3({ store, config })
  const recall = createRecall({ store, config, l3 })
  const c = await recall.counts()
  db.close()
  assert.equal(Object.keys(c).length, 26, `counts 应含 26 张表，实际 ${Object.keys(c).length}`)
  for (const t of ALL_TABLES) assert.ok(t in c, `counts 缺 ${t}`)
})
