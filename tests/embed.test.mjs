// 向量化去重测试：有 embedder 走向量、无 embedder 静默回退
import { DatabaseSync } from 'node:sqlite'
import { DDL, SCHEMA_VERSION } from '../src/store/schema.generated.mjs'
import { createL3 } from '../src/l3/index.mjs'
import { cosine, vecToBlob, blobToVec } from '../src/embed.mjs'

const results = []
function check(name, expect, actual) {
  const pass = JSON.stringify(expect) === JSON.stringify(actual)
  results.push({ name, pass })
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}`)
  if (!pass) console.log(`        expect=${JSON.stringify(expect)} actual=${JSON.stringify(actual)}`)
}
function ok(name, cond) { check(name, true, !!cond) }

function makeStore() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys=ON')
  for (const s of DDL) { try { db.exec(s) } catch (e) { if (!/already exists/.test(e.message)) throw e } }
  db.exec(`INSERT INTO schema_meta(key,value) VALUES('schema_version','${SCHEMA_VERSION}')`)
  return { kind: 'sqlite', db, ready: true, warmup: Promise.resolve(), dataDir: '/tmp' }
}
const cfg = { _namespace: 'ns', _ownerPersonaId: 'p1' }
const T = 1766000000000

/**
 * 假 embedder：用一个极简"词袋哈希"模拟语义向量，让同义句相似度高。
 * 关键是要能验证「有 embedder 走向量」的链路，而不是验证真实语义。
 */
function makeFakeEmbedder({ threshold = 0.70 } = {}) {
  const DIM = 64
  function words(s) {
    // 只取实义二字组合，模拟语义 token
    const t = String(s).replace(/[\s，。、；：""''（）()【】]/g, '')
    const out = []
    for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2))
    return out
  }
  function embedOne(s) {
    const v = new Array(DIM).fill(0)
    for (const w of words(s)) {
      let h = 0
      for (let i = 0; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) >>> 0
      v[h % DIM] += 1
    }
    // L2 归一
    const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1
    return v.map((x) => x / n)
  }
  return {
    enabled: true,
    threshold,
    model: 'fake',
    async embed(texts) { return texts.map(embedOne) },
    cosine,
    vecToBlob,
    blobToVec,
    snapshot() { return { enabled: true } },
  }
}

console.log('='.repeat(66))
console.log('VECTOR DEDUP TESTS')
console.log('='.repeat(66))

// ---- 1. 无 embedder → 只精确判重（回退） ----
console.log('\n[1] 无 embedder：同义改写不判重（回退到精确 hash）')
{
  const store = makeStore()
  const l3 = createL3({ store, config: cfg })   // 不传 embedder
  const a = await l3.commitEvent({
    entities: [{ canonical: '甲', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '示例通知：事项已确认，改为单独沟通',
  })
  const b = await l3.commitEvent({
    entities: [{ canonical: '甲', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '甲：群内发布安排，改为单独沟通',
  })
  check('第一条正常', false, a.duplicate)
  check('第二条不判重（无向量能力）', false, b.duplicate)
  check('库里 2 条', 2, store.db.prepare('SELECT count(*) c FROM event').get().c)
  check('无 embedding 行', 0, store.db.prepare('SELECT count(*) c FROM event_embedding').get().c)
  store.db.close()
}

// ---- 2. 有 embedder → 写 embedding ----
console.log('\n[2] 有 embedder：事件写入时同步存向量')
{
  const store = makeStore()
  const emb = makeFakeEmbedder()
  const l3 = createL3({ store, config: cfg, embedder: emb })
  await l3.commitEvent({
    entities: [{ canonical: '乙', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '示例车牌 某地停车费 12.5 元催缴通知',
  })
  const n = store.db.prepare('SELECT count(*) c FROM event_embedding').get().c
  check('embedding 行 1 条', 1, n)
  const row = store.db.prepare('SELECT dimension, vector FROM event_embedding').get()
  check('维度 64', 64, row.dimension)
  ok('vector 可解回', blobToVec(row.vector)?.length === 64)
  store.db.close()
}

// ---- 3. 有 embedder + 同实体组 + 同时间 + 高度相似 → 判重 ----
console.log('\n[3] 有 embedder：同实体组同时间高度相似 → 判重')
{
  const store = makeStore()
  const emb = makeFakeEmbedder({ threshold: 0.5 })
  const l3 = createL3({ store, config: cfg, embedder: emb })
  const a = await l3.commitEvent({
    entities: [{ canonical: '丙', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '示例通知今天不开会问题单独沟通要求负责人跟踪事项',
  })
  const b = await l3.commitEvent({
    entities: [{ canonical: '丙', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '示例通知今天不开会问题单独沟通要求负责人跟踪事项',
  })
  check('第一条正常', false, a.duplicate)
  check('第二条判重', true, b.duplicate)
  check('库里 1 条', 1, store.db.prepare('SELECT count(*) c FROM event').get().c)
  store.db.close()
}

// ---- 4. 有 embedder 但实体组不同 → 不判重 ----
console.log('\n[4] 有 embedder：实体组不同 → 不判重')
{
  const store = makeStore()
  const emb = makeFakeEmbedder({ threshold: 0.5 })
  const l3 = createL3({ store, config: cfg, embedder: emb })
  await l3.commitEvent({
    entities: [{ canonical: '丁', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '完全一样的一句话描述同一件事',
  })
  const b = await l3.commitEvent({
    entities: [{ canonical: '戊', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '完全一样的一句话描述同一件事',
  })
  check('不同实体不判重', false, b.duplicate)
  check('库里 2 条', 2, store.db.prepare('SELECT count(*) c FROM event').get().c)
  store.db.close()
}

// ---- 5. 有 embedder 但时间差超窗 → 不判重 ----
console.log('\n[5] 有 embedder：时间差 > 10 分钟 → 不判重')
{
  const store = makeStore()
  const emb = makeFakeEmbedder({ threshold: 0.5 })
  const l3 = createL3({ store, config: cfg, embedder: emb })
  // 文案必须不同（否则走精确 hash 判重，测不到时间窗逻辑）
  await l3.commitEvent({
    entities: [{ canonical: '己', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '群通知今天不开会问题单独沟通',
  })
  const b = await l3.commitEvent({
    entities: [{ canonical: '己', entity_type: 'person', role: 'participant' }],
    event_ts: T + 20 * 60 * 1000, essence: '群消息：例会取消，有事私聊',
  })
  check('超窗不判重', false, b.duplicate)
  check('库里 2 条', 2, store.db.prepare('SELECT count(*) c FROM event').get().c)
  store.db.close()
}

// ---- 6. 有 embedder 但内容不同 → 不判重 ----
console.log('\n[6] 有 embedder：同实体同时间但内容不同 → 不判重')
{
  const store = makeStore()
  const emb = makeFakeEmbedder({ threshold: 0.9 })
  const l3 = createL3({ store, config: cfg, embedder: emb })
  await l3.commitEvent({
    entities: [{ canonical: '庚', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '示例车牌 停车费 12.5 元催缴',
  })
  const b = await l3.commitEvent({
    entities: [{ canonical: '庚', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '示例车牌 示例路口违停',
  })
  check('不同内容不判重', false, b.duplicate)
  store.db.close()
}

// ---- 7. embedder 抛错 → 静默回退 ----
console.log('\n[7] embedder 抛错 → 静默回退，事件仍写入')
{
  const store = makeStore()
  const bad = {
    enabled: true, threshold: 0.7, model: 'bad',
    async embed() { throw new Error('network down') },
    cosine, vecToBlob, blobToVec,
    snapshot() { return { enabled: true } },
  }
  const l3 = createL3({ store, config: cfg, embedder: bad })
  const r = await l3.commitEvent({
    entities: [{ canonical: '辛', entity_type: 'person', role: 'participant' }],
    event_ts: T, essence: '网络不可用时也要能写进去',
  })
  check('事件写入成功', false, r.duplicate)
  check('库里 1 条', 1, store.db.prepare('SELECT count(*) c FROM event').get().c)
  check('无 embedding（写失败不影响）', 0, store.db.prepare('SELECT count(*) c FROM event_embedding').get().c)
  store.db.close()
}

// ---- 8. 向量工具函数正确性 ----
console.log('\n[8] 向量工具函数')
{
  const v = [0.6, 0.8]
  const blob = vecToBlob(v)
  ok('blob 长度 = 2*4', blob.length === 8)
  const back = blobToVec(blob)
  ok('往返一致', Math.abs(back[0] - 0.6) < 1e-6 && Math.abs(back[1] - 0.8) < 1e-6)
  ok('自身余弦=1', Math.abs(cosine(v, v) - 1) < 1e-6)
  ok('正交余弦=0', Math.abs(cosine([1, 0], [0, 1])) < 1e-6)
  check('长度不等返回 0', 0, cosine([1, 2], [1]))
  check('零向量返回 0', 0, cosine([0, 0], [1, 1]))
}

console.log('\n' + '='.repeat(66))
const passed = results.filter((r) => r.pass).length
console.log(`RESULT: ${passed}/${results.length} passed`)
console.log('='.repeat(66))
if (passed !== results.length) process.exitCode = 1
