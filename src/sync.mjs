// 本地 ↔ 中心：bootstrap（本地空库时从中心拉回 L3 记忆）+ L2 增量上推（syncL2ToHub）
//
// 场景：本地库丢了 / 新终端 → 从记忆中心把 L3（实体/事件/归一）整份拉回来 → 本地立即可查。
// 说明：L1/L2 原话不随 /export 回流（它们是本地证据面）；L3 恢复后可正常 recall / 时间线。
// L2 上推：本地 l2_slice 里 status='active' 且 ts_start > 游标 的片段，按批 POST /l2；
//         游标存 memory_meta（k='sync.l2PushedTs'），只在推送成功后推进（失败下次重推同批）。
//
// 规则：只从中心拉「本地没有的」（按主键 INSERT OR IGNORE）；中心返回行与本地同 schema。

const EXPORT_TABLES = [
  'persona',
  'conversation',
  'entity',
  'entity_alias',
  'event',
  'event_entity',
  'event_source_ref',
  'event_fold',
  'norm_mapping',
  'norm_mapping_member',
]

/**
 * 本地空库时从中心拉回 L3。返回 { ok, inserted } 。
 * @param {{ store:any, remote:any, logger?:any }} p
 */
export async function bootstrapFromHub({ store, remote, logger } = {}) {
  const out = { ok: false, inserted: 0, reason: '' }
  if (!remote?.enabled || !remote.exportAll) { out.reason = 'remote disabled'; return out }
  try {
    await store.warmup
    const db = store.db
    if (!db) { out.reason = 'no local db'; return out }
    let localEvents = 0
    try { localEvents = db.prepare('SELECT count(*) AS c FROM event').get().c } catch { localEvents = 0 }
    if (localEvents > 0) { out.reason = 'local not empty'; out.ok = true; return out }

    const data = await remote.exportAll()
    if (!data || !data.ok || !data.tables) { out.reason = 'hub export failed'; return out }

    let inserted = 0
    for (const table of EXPORT_TABLES) {
      const rows = Array.isArray(data.tables[table]) ? data.tables[table] : []
      if (!rows.length) continue
      const cols = Object.keys(rows[0])
      if (!cols.length) continue
      const sql = `INSERT OR IGNORE INTO ${table} (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`
      let stmt
      try { stmt = db.prepare(sql) } catch (err) { logger?.warn?.(`memory-sea: bootstrap prepare ${table} failed: ${err.message}`); continue }
      for (const r of rows) {
        try {
          const res = stmt.run(...cols.map((c) => (r[c] === undefined ? null : r[c])))
          if (res && typeof res.changes === 'number') inserted += res.changes
        } catch { /* 单行坏不影响整体 */ }
      }
    }
    out.ok = true
    out.inserted = inserted
    logger?.info?.(`memory-sea: bootstrap from hub inserted ${inserted} rows`)
    return out
  } catch (err) {
    out.reason = String(err?.message || err)
    logger?.warn?.(`memory-sea: bootstrap failed: ${out.reason}`)
    return out
  }
}

const L2_CURSOR_KEY = 'sync.l2PushedTs'

/**
 * 本地 L2 增量上推到中心（POST /l2）。只推 status='active' 且 ts_start > 游标 的行，按 ts_start 升序、最多 limit 条。
 * 推送成功才推进游标（memory_meta 的 sync.l2PushedTs）；失败不推进，下次重推同批。
 * 返回 { ok, pushed, inserted, cursor } 或 { ok:false, reason }（不抛）。
 * @param {{ store:any, remote:any, logger?:any, limit?:number }} p
 */
export async function syncL2ToHub({ store, remote, logger, limit = 200 } = {}) {
  if (!remote?.enabled || typeof remote.l2 !== 'function') return { ok: false, reason: 'remote disabled' }
  try {
    await store.warmup
    const db = store.db
    const curRow = db.prepare(`SELECT v FROM memory_meta WHERE k=?`).get(L2_CURSOR_KEY)
    const cursor = curRow ? Number(curRow.v) : 0
    const rows = db
      .prepare(
        `SELECT l2_id, session_id, role, text, ts_start FROM l2_slice WHERE status='active' AND ts_start > ? ORDER BY ts_start ASC LIMIT ?`
      )
      .all(cursor, limit)
    if (!rows.length) return { ok: true, pushed: 0, inserted: 0, cursor }

    const slices = rows.map((r) => ({ text: r.text, role: r.role, ts: r.ts_start, session_id: r.session_id }))
    const res = await remote.l2({ slices })
    if (!res || !res.ok) return { ok: false, reason: 'push failed' }

    const newCursor = rows.reduce((m, r) => Math.max(m, r.ts_start), cursor)
    db.prepare(
      `INSERT INTO memory_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`
    ).run(L2_CURSOR_KEY, newCursor)
    logger?.info?.(`memory-sea: l2 push sent ${rows.length} slices, cursor=${newCursor}`)
    return { ok: true, pushed: rows.length, inserted: res.inserted ?? 0, cursor: newCursor }
  } catch (err) {
    const reason = String(err?.message || err)
    logger?.warn?.(`memory-sea: l2 push failed: ${reason}`)
    return { ok: false, reason }
  }
}
