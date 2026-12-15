// 自动召回的判定门（纯函数，不碰 IO）。
//
// 判定优先级（从高到低）：
//   1. mode=off         → 永不
//   2. mode=always      → 总是
//   3. 压缩后未注入     → 注入（压缩丢了上下文，必须补）
//   4. 强制词（再查/重查）→ 注入
//   5. ★实体提及        → 注入（query 里点到已知实体，就该把相关记忆推上来）
//   6. 同一 query 已注入 → 跳过（去重）
//   7. 历史意图词      → 注入
//   8. 都不满足        → 不注入
//
// ★为什么加「实体提及」：
//   实测发现，用户问「某成员今年要响应、参与、提交本群的哪些行动？」时：
//     - query 里明确出现已知实体名
//     - 实体表里有这个实体（含归一别名 + 备注）
//     - 但 history-intent 正则匹配不到（没有"之前/上次/记得"等词）
//     → 判定 not-needed，不注入 → 模型看不到记忆 → 答"没有这个人"
//   这是判定规则的设计缺陷：**只看问法，不看内容**。
//   凡是 query 点到已知实体，就说明用户在做"实体相关查询"，应该给记忆。

const HISTORY_RE = /(之前|以前|上次|曾经|回忆|记得|history|recall|remember|过去|前[几一二三四五六七八九十]+天|上周|上月|历史)/i
const FORCE_RE = /(再查|重查|重新查|刷新|最新记忆)/i

export function hasHistoryIntent(query) {
  return HISTORY_RE.test(String(query || ''))
}

/** Pure auto-recall gate; compaction has priority over duplicate suppression. */
export function decideAutoRecall({
  query,
  mode = 'on-demand',
  compactionTs = 0,
  injectedCompactionTs = 0,
  queryKey = 0,
  lastQueryKey = -1,
  // ★新增：query 是否提及已知实体（由调用方查实体表后传入）
  mentionsEntity = false,
  // ★新增：命中的实体名，仅用于日志/诊断
  entityNames = [],
} = {}) {
  if (mode === 'off') return { allow: false, reason: 'off' }
  if (mode === 'always') return { allow: true, reason: 'always' }
  if (compactionTs > 0 && compactionTs > injectedCompactionTs) {
    return { allow: true, reason: 'compaction' }
  }
  if (FORCE_RE.test(String(query || ''))) return { allow: true, reason: 'forced' }
  if (mentionsEntity) return { allow: true, reason: 'entity-mention', entityNames }
  if (queryKey === lastQueryKey) return { allow: false, reason: 'duplicate' }
  if (hasHistoryIntent(query)) return { allow: true, reason: 'history-intent' }
  return { allow: false, reason: 'not-needed' }
}

/**
 * 从 query 里找已知实体（用于 decideAutoRecall 的 mentionsEntity）。
 *
 * 匹配规则：
 *   - 只匹配长度 >= 2 的 canonical（单字太容易误命中）
 *   - 排除泛化实体（群名/公司名，如「某公司群」几乎每句话都有）
 *   - 同时匹配 entity_alias（别名层，含用户登记的其他叫法）
 *
 * 为什么排除泛化实体：
 *   「某公司群」在长语料里几乎每条消息都出现，若不排除，
 *   每轮都会触发召回 → token 暴涨 → 抵消自动召回的收益。
 */
export function findMentionedEntities(db, query) {
  const q = String(query || '').trim()
  if (!q) return []
  const out = new Set()
  try {
    const rows = db.prepare(`
      SELECT canonical AS name FROM entity
      WHERE status='active'
        AND length(canonical) >= 2
        AND canonical NOT LIKE '%群%'
        AND canonical NOT LIKE '%公司'
      UNION
      SELECT alias AS name FROM entity_alias
      WHERE status='active'
        AND length(alias) >= 2
        AND alias NOT LIKE '%群%'
        AND alias NOT LIKE '%公司'
    `).all()
    for (const r of rows) {
      const name = String(r.name || '').trim()
      if (name && q.includes(name)) out.add(name)
    }
  } catch { /* 表不存在或查询失败 → 视为无提及 */ }
  return [...out]
}
