// DDL 建库测试（对齐服务版后的 schema）
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { DDL, BASE_DDL, PLUGIN_DDL, SCHEMA_VERSION } from '../src/store/schema.generated.mjs'

// 服务版 17 张表（必须全部存在）
const SERVICE_TABLES = [
  'schema_meta', 'persona', 'conversation', 'entity', 'raw_message', 'raw_block',
  'clean_slice', 'slice_member', 'raw_message_entity', 'entity_alias', 'event',
  'event_entity', 'event_source_ref', 'event_fold', 'event_embedding',
  'norm_mapping', 'norm_mapping_member',
]
// 插件增量 9 张表
const PLUGIN_TABLES = [
  'l1_watermark', 'l1_turn', 'l1_anchor', 'l2_slice', 'l2_slice_member',
  'l2_postings', 'l2_token_stat', 'memory_meta', 'tombstone',
]
// 服务版 12 个不可变触发器
const SERVICE_TRIGGERS = [
  'entity_anchor_immutable', 'event_core_immutable', 'event_entity_no_update',
  'event_entity_no_delete', 'event_kind_immutable', 'event_fold_once',
  'event_fold_no_update', 'event_fold_no_delete', 'norm_mapping_core_immutable',
  'norm_mapping_no_delete', 'norm_member_no_update', 'norm_member_no_delete',
]

function build() {
  const db = new DatabaseSync(':memory:')
  for (const sql of DDL) db.exec(sql)
  return db
}

test('DDL 全部执行成功（基准 + 增量）', () => {
  const db = build()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name)
  db.close()
  assert.equal(tables.length, SERVICE_TABLES.length + PLUGIN_TABLES.length,
    `表数应为 ${SERVICE_TABLES.length}+${PLUGIN_TABLES.length}=${SERVICE_TABLES.length + PLUGIN_TABLES.length}，实际 ${tables.length}`)
  for (const t of SERVICE_TABLES) assert.ok(tables.includes(t), `缺服务版表 ${t}`)
  for (const t of PLUGIN_TABLES) assert.ok(tables.includes(t), `缺插件表 ${t}`)
})

test('服务版不可变触发器全部继承', () => {
  const db = build()
  const trigs = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(r => r.name)
  db.close()
  for (const t of SERVICE_TRIGGERS) assert.ok(trigs.includes(t), `缺触发器 ${t}`)
  assert.equal(trigs.length, SERVICE_TRIGGERS.length, `触发器数应为 ${SERVICE_TRIGGERS.length}，实际 ${trigs.length}`)
})

test('SCHEMA_VERSION 与服务版一致', () => {
  assert.equal(SCHEMA_VERSION, 2)
})

test('DDL 已存在时由 createSchema 跳过（幂等）', async () => {
  const { createSchema } = await import('../src/store/schema.generated.mjs')
  const db = new DatabaseSync(':memory:')
  createSchema(db)
  assert.doesNotThrow(() => createSchema(db), '重复建库应幂等')
  db.close()
})

// ============ 服务版约束 ============

test('entity 身份不可变（触发器）', () => {
  const db = build()
  db.exec(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,anchor_src,anchor_hash,created_at)
           VALUES('ent_a','甲','甲','person','ns','first_seen','h1',1)`)
  assert.throws(
    () => db.exec("UPDATE entity SET canonical='乙' WHERE entity_id='ent_a'"),
    /immutable/,
  )
  db.close()
})

test('event 核心不可变（触发器）', () => {
  const db = build()
  // ★服务版有外键，必须先建 persona 与 entity
  db.exec(`INSERT INTO persona(persona_id,name,namespace,created_at,updated_at)
           VALUES('p','P','ns',1,1)`)
  db.exec(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,anchor_src,anchor_hash,created_at)
           VALUES('ent_b','X','x','concept','ns','first_seen','h2',1)`)
  db.exec(`INSERT INTO event(event_id,request_hash,event_ts,owner_persona_id,namespace,access_scope,
             primary_entity_id,condition_text,process_text,decision,essence,event_type,event_kind,
             timeline_state,record_state,confidence,created_at)
           VALUES('e1','rh1',1000,'p','ns','shared','ent_b','c','p','d','es','history','atomic','active','current',1.0,1)`)
  assert.throws(
    () => db.exec("UPDATE event SET essence='改掉' WHERE event_id='e1'"),
    /immutable/,
  )
  db.close()
})

test('event 必填字段非空（CHECK）', () => {
  const db = build()
  db.exec(`INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p','P','ns',1,1)`)
  db.exec(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,anchor_src,anchor_hash,created_at)
           VALUES('ent_c','Y','y','concept','ns','first_seen','h3',1)`)
  assert.throws(
    () => db.exec(`INSERT INTO event(event_id,request_hash,event_ts,owner_persona_id,namespace,access_scope,
             primary_entity_id,condition_text,process_text,decision,essence,event_type,event_kind,
             timeline_state,record_state,confidence,created_at)
           VALUES('e2','rh2',1000,'p','ns','shared','ent_c','','p','d','es','history','atomic','active','current',1.0,1)`),
    /CHECK/,
    'condition_text 为空应被拒',
  )
  db.close()
})

test('confidence 范围检查', () => {
  const db = build()
  db.exec(`INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p','P','ns',1,1)`)
  db.exec(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,anchor_src,anchor_hash,created_at)
           VALUES('ent_d','Z','z','concept','ns','first_seen','h4',1)`)
  assert.throws(
    () => db.exec(`INSERT INTO event(event_id,request_hash,event_ts,owner_persona_id,namespace,access_scope,
             primary_entity_id,condition_text,process_text,decision,essence,event_type,event_kind,
             timeline_state,record_state,confidence,created_at)
           VALUES('e3','rh3',1000,'p','ns','shared','ent_d','c','p','d','es','history','atomic','active','current',1.5,1)`),
    /CHECK/,
    'confidence>1 应被拒',
  )
  db.close()
})

test('entity_alias 需要 alias_id 与 normalized_alias', () => {
  const db = build()
  db.exec(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,anchor_src,anchor_hash,created_at)
           VALUES('ent_e','memory-sea','apca','project','ns','first_seen','h5',1)`)
  assert.doesNotThrow(() => {
    db.exec(`INSERT INTO entity_alias(alias_id,alias,normalized_alias,entity_id,namespace,status,confidence)
             VALUES('als_1','记忆之海','记忆之海','ent_e','ns','active',1.0)`)
  })
  db.close()
})

test('norm_mapping 服务版必填列齐全', () => {
  const db = build()
  db.exec(`INSERT INTO persona(persona_id,name,namespace,created_at,updated_at) VALUES('p','P','ns',1,1)`)
  db.exec(`INSERT INTO entity(entity_id,canonical,canonical_norm,entity_type,namespace,anchor_src,anchor_hash,created_at)
           VALUES('ent_f','A','a','concept','ns','first_seen','h6',1),
                  ('ent_g','B','b','concept','ns','first_seen','h7',1)`)
  assert.doesNotThrow(() => {
    db.exec(`INSERT INTO norm_mapping(mapping_id,request_hash,canonical_entity_id,canonical_origin,
               rationale_json,band,confidence,status,created_by,owner_persona_id,namespace,created_at)
             VALUES('m1','rh','ent_g','existing','{}','normalize',1.0,'active','agent','p','ns',1)`)
  })
  db.close()
})

// ============ 插件增量表 ============

test('插件专有表可写', () => {
  const db = build()
  db.exec(`INSERT INTO l1_anchor(session_id,seq,event_type,role,ts) VALUES('s1',0,'user/message','user',1)`)
  db.exec(`INSERT INTO l1_turn(session_id,turn,start_seq,end_seq) VALUES('s1',1,0,2)`)
  db.exec(`INSERT INTO l1_watermark(session_id,through_seq,updated_at) VALUES('s1',10,1)`)
  db.exec(`INSERT INTO l2_token_stat(token,df) VALUES('abc',1)`)
  db.exec(`INSERT INTO memory_meta(k,v) VALUES('doc_count',1)`)
  db.exec(`INSERT INTO tombstone(target_table,target_id,forgotten_at) VALUES('event','e1',1)`)
  db.close()
})

test('l2_slice 需 text 非空', () => {
  const db = build()
  assert.throws(
    () => db.exec(`INSERT INTO l2_slice(l2_id,session_id,owner_persona_id,namespace,role,text,doc_len,
             projection_version,transform_version,ts_start,ts_end,created_at)
           VALUES('l1','s1','p','ns','user','   ',0,1,1,1,1,1)`),
    /CHECK/,
  )
  db.close()
})
