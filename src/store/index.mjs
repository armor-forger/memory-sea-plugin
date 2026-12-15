// 存储层：node:sqlite 优先，失败降级 JSONL（能力受限）
// 关键约束（§8 / §20）：
//  - 必须动态 import（静态 import 会让 try/catch 降级永不生效）
//  - 建库必须预热（首次约 2.7s，不能让 flush 承担）
//  - synchronous=NORMAL（WAL 下安全，默认 FULL 每次 fsync 太慢）

import { mkdirSync, existsSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DDL, SCHEMA_VERSION } from './schema.generated.mjs'

export const CAP = {
  sqlite: { inverted: true, entityGraph: true, updateInPlace: true, jsonl: false },
  jsonl: { inverted: false, entityGraph: false, updateInPlace: false, jsonl: true },
}

const PRAGMAS = [
  'PRAGMA journal_mode=WAL',
  'PRAGMA synchronous=NORMAL',
  'PRAGMA busy_timeout=5000',
  // ★P1-2：与服务版一致开启外键约束。
  //   关闭时插件能写出服务版读不了的数据（persona 缺失、孤儿 conversation 等）。
  'PRAGMA foreign_keys=ON',
]

/**
 * 打开存储。永不抛：失败降级为 jsonl 或 memory。
 * @returns {{kind:'sqlite'|'jsonl'|'memory', db:any|null, cap:object, ready:boolean, error?:string, warmup:Promise<void>}}
 */
export function openStore({ dataDir, logger }) {
  const state = {
    kind: 'memory',
    db: null,
    cap: CAP.jsonl,
    ready: false,
    error: null,
    warmup: Promise.resolve(),
  }

  // JSONL / 内存兜底
  const fallback = (reason) => {
    state.kind = existsSync(dataDir) ? 'jsonl' : 'memory'
    state.cap = CAP.jsonl
    state.error = reason
    state.ready = true
    logger?.warn?.(`memory-sea: store degraded to ${state.kind}: ${reason}`)
    return state
  }

  if (!dataDir) return fallback('no dataDir')

  try {
    mkdirSync(dataDir, { recursive: true })
  } catch (err) {
    return fallback('dataDir not writable: ' + err.message)
  }

  const dbPath = join(dataDir, 'memory-sea.db')

  // 预热：异步建库，不阻塞 apply
  state.warmup = (async () => {
    let DatabaseSync
    try {
      ;({ DatabaseSync } = await import('node:sqlite'))
    } catch (err) {
      return fallback('node:sqlite unavailable: ' + (err?.code || err?.message))
    }

    let db
    try {
      db = new DatabaseSync(dbPath)
    } catch (err) {
      return fallback('open failed: ' + err.message)
    }

    try {
      for (const p of PRAGMAS) {
        try { db.exec(p) } catch { /* 某些 pragma 在不支持的介质上会失败，忽略 */ }
      }
      // 幂等建对象：DDL 里都是 CREATE TABLE/INDEX/TRIGGER，已存在会抛，逐个 try
      for (const sql of DDL) {
        try { db.exec(sql) } catch (err) {
          if (!/already exists/i.test(err.message)) throw err
        }
      }
      // ★对齐服务版：写 schema_meta.schema_version（服务版 initialize() 同样动作）
      db.exec(`INSERT INTO schema_meta(key,value) VALUES('schema_version','${SCHEMA_VERSION}')
               ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      // 健康查询（顺带把页缓存/B 树热起来）
      db.prepare('SELECT count(*) AS c FROM l1_anchor').get()
      db.exec(`INSERT OR REPLACE INTO memory_meta(k,v) VALUES('schema_version',${SCHEMA_VERSION})`)
      state.kind = 'sqlite'
      state.db = db
      state.cap = CAP.sqlite
      state.ready = true
      logger?.info?.(`memory-sea: sqlite ready at ${dbPath}`)
    } catch (err) {
      try { db.close() } catch { /* ignore */ }
      return fallback('schema init failed: ' + err.message)
    }
  })()

  return state
}

/** 等待预热完成（flush 落库前调用）。 */
export async function ensureReady(state) {
  if (!state.ready) await state.warmup
  return state
}

/** 简易 JSONL 追加（降级路径）。 */
export function appendJsonl(dataDir, table, row) {
  try {
    const f = join(dataDir, table + '.jsonl')
    mkdirSync(dirname(f), { recursive: true })
    appendFileSync(f, JSON.stringify(row) + '\n')
  } catch { /* 降级路径不允许抛 */ }
}

/** 单事务执行；失败不抛，返回 {ok,error}。 */
export function runTx(db, fn) {
  try {
    db.exec('BEGIN')
    fn(db)
    db.exec('COMMIT')
    return { ok: true }
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    return { ok: false, error: err.message }
  }
}
