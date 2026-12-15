// 记忆整理监控（方案 B·第五版）：用 L2 用户切片计算未归档量
//
// 核心思想（用户提出）：
//   L2 里每轮用户原话本来就有记录。不需要额外维护计数器，
//   直接查 "L2 中 role='user' 且 created_at > 上次整理时间" 的总字符数即可。
//
// 优点：
//   - 零额外写入（L2 本来就在写）
//   - 单一数据源，不会出现计数与事实不一致
//   - 语义天然正确："L2 里有多少用户原话还没被整理进 L3"
//   - 崩溃后不会丢状态（数据都在库里）
//
// 触发条件（任一）：
//   1. 单条用户输入 >= 2K 字符（信息量集中）
//   2. 未归档用户输入累计 >= 2K 字符（信息量累积）
//   3. 连续 N 轮未提交记忆
//
// 清零方式：模型调用 memory_commit_event 时，把 watermark 推进到当前时间。

const REMINDER_SOURCE = { kind: 'memory-sea:reminder', form: 'notice' }

function createNotice(text, summary) {
  return {
    id: 'msg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { ...REMINDER_SOURCE, summary },
  }
}

// 纯应答词：不触发提醒
const PURE_ACK_RE = /^[\s　]*(收到|好的?|好嘞|嗯+|哦+|啊+|谢谢|感谢|多谢|在吗|你好|您好|早|晚安|辛苦了?|ok|okay|Ok|OK|行|可以|没问题|知道了|了解|明白|是的?|对|1|2|3|👍|🙏|抱拳)[\s!！。.,，~～、]*$/i

export function createTurnReminder({ ctx, config, store, logger }) {
  if (config.turnReminder?.enabled === false) {
    return { buildReminder: () => null, snapshot: () => ({ disabled: true }), markCommitted() {} }
  }

  const THRESHOLD = config.turnReminder?.contextCharsThreshold ?? 2000
  const MAX_TURNS_WITHOUT_COMMIT = config.turnReminder?.maxTurnsWithoutCommit ?? 3

  const stats = {
    reminded: 0,
    skippedAck: 0,
    bySingle: 0,
    byAccumulated: 0,
    byTurns: 0,
    commits: 0,
    lastPendingChars: 0,
  }

  // ---- 会话隔离：水位按 sessionId 分 key ----
  //   理由：多个窗口（不同项目）同时对话时，未归档量不应互相干扰。
  //   模型仍可用 memory_recall 跨会话回溯未整理的内容，然后一起整理。
  let currentSession = 'default'

  function setSession(sid) {
    if (typeof sid === 'string' && sid) {
      currentSession = sid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
    }
  }

  function skey(base) {
    return `${base}.${currentSession}`
  }

  function metaGet(key) {
    try {
      if (!store?.db) return null
      const r = store.db.prepare('SELECT v FROM memory_meta WHERE k=?').get('reminder.' + key)
      return r ? r.v : null
    } catch { return null }
  }

  function metaSet(key, val) {
    try {
      if (!store?.db) return
      store.db.prepare(`INSERT INTO memory_meta(k,v) VALUES(?,?)
                        ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run('reminder.' + key, String(val))
    } catch { /* 吞 */ }
  }

  /** 当前最大 created_at（毫秒）——仅本会话 */
  function currentMaxTs() {
    try {
      if (!store?.db) return 0
      return store.db.prepare(
        'SELECT COALESCE(MAX(created_at),0) AS m FROM l2_slice WHERE session_id=?',
      ).get(currentSession)?.m ?? 0
    } catch { return 0 }
  }

  /** 上次整理时的时间戳水位（按会话隔离） */
  function watermark() {
    try {
      if (!store?.db) return 0
      const w = metaGet(skey('l2WatermarkTs'))
      if (w !== null) return Number(w)
      const max = currentMaxTs()
      metaSet(skey('l2WatermarkTs'), max)
      return max
    } catch { return 0 }
  }

  /** 水位之后新增的本会话用户切片：条数 + 总字符 + 单条最大长度 */
  function pendingUserInput() {
    try {
      if (!store?.db) return { count: 0, chars: 0, maxLen: 0 }
      const w = watermark()
      const r = store.db.prepare(`
        SELECT COUNT(*) AS c,
               COALESCE(SUM(LENGTH(text)),0) AS n,
               COALESCE(MAX(LENGTH(text)),0) AS mx
        FROM l2_slice
        WHERE role='user' AND session_id=? AND created_at > ?
      `).get(currentSession, w)
      return { count: r?.c ?? 0, chars: r?.n ?? 0, maxLen: r?.mx ?? 0 }
    } catch { return { count: 0, chars: 0, maxLen: 0 } }
  }

  /** 连续未提交轮数（按会话隔离） */
  function bumpTurnsWithoutCommit() {
    const n = Number(metaGet(skey('turnsWithoutCommit')) ?? 0) + 1
    metaSet(skey('turnsWithoutCommit'), n)
    return n
  }

  /**
   * 提交记忆：推进本会话水位。
   *
   * ★只有在"提醒被发出过"的情况下才推进水位（promptedTs > 0）。
   *   否则模型随意提交一条记忆就会把水位推到最新，
   *   导致 L2 里大量未整理的细节被永久跳过（实测 pending 恒为 0 的根因）。
   *
   *   语义：水位 = "上次提醒你整理时，L2 已经累积到哪里"
   *         模型整理完后，从那个点之后的新内容才重新累计。
   */
  function markCommitted() {
    try {
      if (!store?.db) return
      const prompted = Number(metaGet(skey('promptedTs')) ?? 0)
      stats.commits++

      if (prompted <= 0) {
        // 没有发过提醒 → 不推进水位（模型自发提交，不代表已归档全部 L2）
        return
      }

      // 发过提醒 → 推进到提醒发出时的水位
      const snap = Number(metaGet(skey('snapshotTs')) ?? 0)
      const target = snap > 0 ? snap : prompted
      metaSet(skey('l2WatermarkTs'), target)
      metaSet(skey('snapshotTs'), 0)
      metaSet(skey('promptedTs'), 0)
      metaSet(skey('turnsWithoutCommit'), 0)
      metaSet(skey('lastCommitAt'), Date.now())
      stats.watermarkAdvanced = (stats.watermarkAdvanced || 0) + 1
    } catch { /* 吞 */ }
  }

  /**
   * pre-step 调用：判断是否需要注入整理提示。
   * @returns {object|null} notice 或 null
   */
  /** 取最近一条本会话用户输入（用于纯应答判定），L2 数据源 */
  function latestUserText() {
    try {
      if (!store?.db) return ''
      const r = store.db.prepare(
        `SELECT text FROM l2_slice WHERE role='user' AND session_id=? ORDER BY created_at DESC LIMIT 1`,
      ).get(currentSession)
      return (r?.text ?? '').trim()
    } catch { return '' }
  }

  function buildReminder(agent, userText) {
    try {
      // ★会话隔离：按当前会话 id 分水位
      setSession(agent?.session?.id ?? agent?.session?.sessionId ?? null)

      // 优先用传入的 userText，拿不到就读 L2 最近一条
      const t = (userText || '').trim() || latestUserText()

      const pending = pendingUserInput()
      stats.lastPendingChars = pending.chars

      // 纯应答：既无新内容也无待整理量时跳过
      if (!t && pending.chars === 0) { stats.skippedAck++; return null }
      if (t && PURE_ACK_RE.test(t) && pending.chars === 0) { stats.skippedAck++; return null }

      // 记录快照：模型整理完后只推进到这里，期间新到的消息不会被误判（攻击 6）
      const snapshot = () => { const ts = currentMaxTs(); metaSet(skey('snapshotTs'), ts); metaSet(skey('promptedTs'), ts) }

      // ---- 判定 0：单条输入达阈值 ----
      if (t.length >= THRESHOLD) {
        stats.reminded++
        stats.bySingle++
        snapshot()
        metaSet(skey('turnsWithoutCommit'), 0)
        return createNotice(buildText('single', t.length, pending), '整理记忆（单次大量输入）')
      }

      // ---- 判定 1：本会话未归档累计达阈值 ----
      if (pending.chars >= THRESHOLD) {
        stats.reminded++
        stats.byAccumulated++
        snapshot()
        metaSet(skey('turnsWithoutCommit'), 0)
        return createNotice(buildText('accumulated', pending.chars, pending), '上下文整理')
      }

      // ---- 判定 2：连续 N 轮未提交 ----
      const turns = bumpTurnsWithoutCommit()
      if (turns >= MAX_TURNS_WITHOUT_COMMIT) {
        stats.reminded++
        stats.byTurns++
        snapshot()
        metaSet(skey('turnsWithoutCommit'), 0)
        return createNotice(buildText('turns', pending.chars, pending), '记忆检查')
      }

      return null
    } catch {
      return null
    }
  }

  function buildText(reason, chars, pending) {
    if (reason === 'single') {
      return `【先记忆】本条约 ${chars} 字。先提交关键新事实、决定和责任变化（写人先查实体），再回答；无长期价值则继续。`
    }
    if (reason === 'accumulated') {
      return `【轻提醒】约 ${chars} 字新输入未整理。先批量提交关键事件；可变事实用 state+slot_key，阶段收尾才折叠；不要重查全量历史。`
    }
    return `【轻提醒】连续多轮未整理。只补记仍有效的决定、进展和责任，不重复记录；无长期价值则继续。`
  }

  function snapshot() {
    const pending = pendingUserInput()
    return {
      enabled: true,
      threshold: THRESHOLD,
      maxTurnsWithoutCommit: MAX_TURNS_WITHOUT_COMMIT,
      session: currentSession,
      watermarkTs: watermark(),
      pendingCount: pending.count,
      pendingChars: pending.chars,
      turnsWithoutCommit: Number(metaGet(skey('turnsWithoutCommit')) ?? 0),
      ...stats,
    }
  }

  return { buildReminder, markCommitted, snapshot }
}
