// memory-sea 插件入口
// 职责：建存储 → 挂事件钩子 → 建 L3/召回 → 注册 4 个工具 → 记忆写入标准与自动注入
//
// 硬约束（P0/P1 实测定标）：
//  1. apply 内不阻塞；建库走异步预热（首次 2.7s）
//  2. session/event 只写内存缓冲（p95 <0.5ms），零 I/O
//  3. session/flush 内部 catch 一切、绝不上抛（框架 fail-closed）
//  4. session/disposed 时 session 已非 live，直写自己的 buffer
//  5. sessionQuery 缺失时补账 disabled，不报错

import { defineTool } from '@deepseek-ai/dsh-tools'
import { mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { Config, resolveDataDir } from './src/config.mjs'
import { openStore } from './src/store/index.mjs'
import { createIngestor } from './src/events/ingestor.mjs'
import { createBackfill } from './src/events/backfill.mjs'
import { createTurnReminder } from './src/events/turn-reminder.mjs'
import { createL3 } from './src/l3/index.mjs'
import { createRecall } from './src/recall/index.mjs'
import { buildBrief } from './src/recall/brief.mjs'
import { registerTools } from './src/tools/index.mjs'
import { registerPrompt } from './src/prompt.mjs'
import { hash32 } from './src/hash.mjs'
import { decideAutoRecall, findMentionedEntities } from './src/recall/policy.mjs'
import { createSurfaceFold } from './src/fold/surface-fold.mjs'
import { createToolPrune } from './src/fold/tool-prune.mjs'
import { createThreadDetector } from './src/fold/thread-line.mjs'
import { createEmbedder } from './src/embed.mjs'
import { createRemote } from './src/remote.mjs'
import { bootstrapFromHub, syncL2ToHub } from './src/sync.mjs'

export { Config }
export const name = 'memory-sea'

// ★必须声明 systemPrompt，否则 ctx.systemPrompt 可能未就绪，
//   .section() 抛错被 catch 吞掉 → 记忆写入标准从未送达模型（实测确认）
export const inject = ['tools', 'sessions', 'systemPrompt']

export function apply(ctx, config) {
  const logger = ctx.logger ?? console


  // ---- 身份与作用域 ----
  const namespace = config.identity.namespace === 'auto'
    ? (process.cwd().split(/[\\/]/).filter(Boolean).pop() || 'default')
    : config.identity.namespace
  const ownerPersonaId = config.identity.mode === 'session'
    ? 'session'
    : config.identity.personaId

  const dataDir = resolveDataDir(config)

  // ---- 存储（异步预热）----
  const store = openStore({ dataDir, logger })
  store.dataDir = dataDir

  const cfg = {
    ...config,
    _namespace: namespace,
    _ownerPersonaId: ownerPersonaId,
  }

  // ★跟踪最近活跃 session id（供 memory_search 排除当前会话用）
  let lastSessionId = null

  // ---- 事件摄取 ----
  const ingestor = createIngestor({ store, config: cfg, logger })

  ctx.on('session/event', (session, event) => {
    try { if (session?.id) lastSessionId = session.id; ingestor.onSessionEvent(session, event) } catch { /* 绝不抛 */ }
  })
  ctx.on('session/flush', async (session) => {
    try { await ingestor.onSessionFlush(session) } catch { /* 绝不抛 */ }
  })
  ctx.on('session/disposed', (session) => {
    try { ingestor.onSessionDisposed(session) } catch { /* 绝不抛 */ }
  })

  // ---- 可选向量化（配了 embedding 就启用，否则静默回退）----
  let embedder = null
  try {
    embedder = createEmbedder({ config: cfg, logger })
    // 诊断落盘（DSH 的 logger.info 不进日志，排查向量化是否启用时看这个文件）
    try {
      const dir = cfg.storage?.dataDir || '.'
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'memory-sea-diag.log'),
        `[${new Date().toISOString()}] embedder enabled=${embedder?.enabled} snapshot=${JSON.stringify(embedder?.snapshot?.() || {})}\n`)
    } catch { /* 诊断日志失败不影响主流程 */ }
  } catch (err) {
    logger.warn?.('memory-sea: embedder setup failed: ' + err.message)
  }

  // ---- L3 与召回 ----
  const l3 = createL3({ store, config: cfg, embedder })
  const recall = createRecall({ store, config: cfg, l3 })

  // ---- 补账 ----
  let sessionQuery = null
  try { sessionQuery = ctx.get ? ctx.get('sessionQuery') : null } catch { /* ignore */ }
  const backfill = createBackfill({ sessionQuery, store, config: cfg, ingestor, logger })

  if (cfg.l1?.backfill?.enabled !== false && sessionQuery) {
    store.warmup
      .then(() => backfill.run())
      .then((s) => { if (s.eventsBackfilled > 0) logger.info?.(`memory-sea: backfilled ${s.eventsBackfilled} events`) })
      .catch(() => { /* 内部已吞 */ })
  }

  // ---- 回合结束提醒（方案 B）----
  //   必须在工具注册前创建，因为工具层需要调用 markCommitted()
  let reminder = null
  try {
    reminder = createTurnReminder({ ctx, config: cfg, store, logger })
  } catch (err) {
    logger.warn?.('memory-sea: turn reminder setup failed: ' + err.message)
  }

  // ---- 关系线检测（双实体共同事件 > 5 时注入折叠提醒）----
  let threadLine = null
  if (cfg.threadLine?.enabled !== false) {
    try {
      threadLine = createThreadDetector({ store, config: cfg, logger })
    } catch (err) {
      logger.warn?.('memory-sea: threadLine setup failed: ' + err.message)
    }
  }

  // ---- 远程共享接口（可选）：不配 / enabled:false = 纯单机版 ----
  const remote = createRemote({ config: cfg, logger })
  if (remote.enabled) {
    // 本地空库 → 从中心拉回 L3（"本地没了服务端也能拉回来"）；本地有数据则跳过
    try {
      void (async () => {
        try {
          await store.warmup
          await bootstrapFromHub({ store, remote, logger })
        } catch (e) { logger.warn?.('memory-sea: bootstrap failed: ' + e.message) }
      })()
    } catch { /* 吞 */ }
  }

  // ---- 工具 ----
  try {
    registerTools({
      defineTool,
      ctx,
      deps: {
        l3, recall, ingestor, store, backfill, reminder, threadLine,
        currentSessionId: () => lastSessionId,
        // 远程共享接口（可选）：不配 = 纯单机版
        remote,
      },
    })
  } catch (err) {
    logger.warn?.('memory-sea: tool registration failed: ' + err.message)
  }

  // ---- 记忆写入标准（systemPrompt 章节）----
  try {
    registerPrompt({ ctx, config: cfg, logger })
  } catch (err) {
    logger.warn?.('memory-sea: prompt registration failed: ' + err.message)
  }

  // ---- 工具输出清理（只删字节能证明过时的，零判断、零降智）----
  //   设计来源 CREMATOR L1：只删 byte-identical-duplicates / stale-exact-reread / failed-search
  //   不碰 user/message（人话）和 assistant/message（reasoning + 结论）
  let toolPrune = null
  if (cfg.toolPrune?.enabled) {
    try {
      toolPrune = createToolPrune({ store, config: cfg, logger })
      logger.info?.('memory-sea: toolPrune enabled')
    } catch (err) {
      logger.warn?.('memory-sea: toolPrune setup failed: ' + err.message)
    }
  }


  // ---- L4 原地折叠（已废弃：实测有害，仅保留作对照）----
  let surfaceFold = null
  if (cfg.surfaceFold?.enabled) {
    try {
      surfaceFold = createSurfaceFold({ store, config: cfg, logger })
    } catch (err) {
      logger.warn?.('memory-sea: surfaceFold setup failed: ' + err.message)
    }
  }

  // ---- 自动注入（pre-step 召回 + 记录用户原话供提醒判定）----
  if ((cfg.inject?.mode || 'tool-only') !== 'tool-only' && cfg.inject?.mode !== 'off') {
    try {
      registerInjection({ ctx, config: cfg, recall, store, logger, reminder, surfaceFold, toolPrune, threadLine, remote })
    } catch (err) {
      logger.warn?.('memory-sea: injection setup failed: ' + err.message)
    }
  } else if (surfaceFold) {
    // 即使关闭注入，只要开了折叠也挂一个轻量 pre-step
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        await store.warmup
        surfaceFold.maybeFold(payload?.agent?.session)
      } catch { /* 吞 */ }
      return decision
    })
  }

  logger.info?.(`memory-sea: ready (ns=${namespace}, persona=${ownerPersonaId}, backend=${store.kind})`)
}

/**
 * pre-step 注入：改写 decision.messages，而不是用 agent.inject()
 * （P0 实测：inject() 进的是下一个 admitted step，在 pre-step 里用会错一拍）
 */
function registerInjection({ ctx, config, recall, store, logger, reminder, surfaceFold, toolPrune, threadLine, remote }) {
  const budget = config.inject?.budgetChars ?? 1200
  const maxItems = config.inject?.maxItems ?? 6
  let lastL2Push = 0   // L2 推送节流（ms）

  ctx.on('agent/pre-step', async (payload, next) => {
    // ★P0-1：绝不 try/catch 包住 next()。
    //   Cordis 的 waterfall 对 next 加了单次守卫，重复调用会抛
    //   "next() called multiple times"，反而把原始错误吞掉并让整条链 fail-closed。
    //   下游异常应原样上抛（dsh-agent-loop 已做 dispose + rethrow）。
    const decision = await next()
    if (!decision || decision.kind === 'reject') return decision
    if (payload?.signal?.aborted) return decision

    try {
      const step = payload?.step
      if (typeof step === 'number' && step > 1) return decision

      const agent = payload?.agent
      const msgs = decision.messages || []

      // ★工具输出清理：只删字节可证明过时的，不碰对话
      if (toolPrune) {
        try {
          await store.warmup
          const pr = toolPrune.maybePrune(agent?.session)
          if (pr.pruned > 0) logger.info?.(`memory-sea: toolPrune pruned=${pr.pruned} saved=${pr.savedBytes}B`)
        } catch { /* 吞 */ }
      }

      // ★L4 原地折叠：先折旧的已归档 turn，再做召回注入
      //   （折叠会 shadow 旧内容，注入的是新内容，互不影响；先折可让本次 prompt 更小）
      if (surfaceFold) {
        try {
          await store.warmup
          const fr = surfaceFold.maybeFold(agent?.session)
          if (fr.folded > 0) logger.info?.(`memory-sea: surfaceFold folded=${fr.folded}`)
        } catch { /* 吞 */ }
      }

      // ★P0-2：decision.messages 只含本 step 新 claim 的消息，step 2+ 常为空。
      //   必须从 session 事件日志回溯本 turn 的用户消息（官方 requestMessages 同样做法）。
      const q = turnUserText(agent, msgs)
      if (q) await store.warmup
      const sid = sessionKey(agent)
      const compactionTs = q ? Number(metaGet(store, `compaction.lastTs.${sid}`) || 0) : 0
      const injectedCompactionTs = q ? Number(metaGet(store, `recall.injectedCompactionTs.${sid}`) || 0) : 0
      const qKey = q ? queryKey(q) : 0
      const lastQueryKey = q ? Number(metaGet(store, `recall.lastQueryKey.${sid}`) ?? -1) : -1
      // ★实体提及检测：query 点到已知实体就召回（修「有记忆但不注入」的缺陷）
      const mentionedEntities = (() => {
        if (!q) return []
        try { return findMentionedEntities(store.db, q) } catch { return [] }
      })()
      const auto = decideAutoRecall({
        query: q,
        mode: config.inject?.autoRecall ?? 'on-demand',
        compactionTs,
        injectedCompactionTs,
        queryKey: qKey,
        lastQueryKey,
        mentionsEntity: mentionedEntities.length > 0,
        entityNames: mentionedEntities,
      })

      const blocks = []
      let recallEntities = []   // ★供关系线检测用

      // ★L2 推送（可选）：把本地新 L2 切片按游标推到中心（节流 10s；失败静默，下次重试）
      if (remote?.enabled && remote.pushOnWrite) {
        try {
          const nowTs = Date.now()
          if (nowTs - lastL2Push > 10000) {
            lastL2Push = nowTs
            void syncL2ToHub({ store, remote, logger }).catch(() => {})
          }
        } catch { /* 吞 */ }
      }

      // ★S1 brief：会话首步「最近活动」便签（每会话只贴一次；之后由 auto-recall 按需补）
      if (config.inject?.brief?.enabled !== false) {
        try {
          await store.warmup
          const sess = payload?.agent?.session
          let hasBrief = false
          if (sess && typeof sess.ownEvents === 'function') {
            for (const ev of sess.ownEvents()) {
              if (ev.type === 'user/message' && ev.data?.source?.kind === 'memory-sea:brief') { hasBrief = true; break }
            }
          } else {
            for (const m of msgs) { if (m?.source?.kind === 'memory-sea:brief') { hasBrief = true; break } }
          }
          if (!hasBrief && store.db) {
            const bb = config.inject?.brief || {}
            const b = buildBrief({
              db: store.db,
              now: Date.now(),
              days: bb.days ?? 3,
              maxItems: bb.maxItems ?? 12,
              budgetChars: bb.budgetChars ?? 2000,
            })
            if (b.text) {
              const fpsPart = b.fps.length ? '\n\n<!-- fps:' + b.fps.join(',') + ' -->' : ''
              blocks.push({
                id: 'msg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10),
                role: 'user',
                content: [{ type: 'text', text: b.text + fpsPart }],
                source: { kind: 'memory-sea:brief' },
              })
            }
          }
        } catch { /* 吞：brief 失败不影响注入链 */ }
      }

      // ★方案 B：记忆整理监控
      //   不依赖 q（headless 下 turnUserText 可能拿不到），
      //   buildReminder 内部直接查 L2 的未归档量，q 仅作单次长度判定的补充。
      try {
        const notice = reminder?.buildReminder?.(payload?.agent, q) ?? null
        if (notice) blocks.push(notice)
      } catch { /* 吞 */ }

      // ★注入去重：必须从 session 日志扫历史注入块
      //   P0 教训：decision.messages 只含本 step 新 claim 的消息，step 2+ 常为空，
      //   拿它扫等于永远扫不到 → 去重形同虚设，每轮重复注入同样的内容。
      //   正确做法：从 agent.session.ownEvents() 里取所有 user/message（含历史注入块）。
      const already = (() => {
        try {
          const sess = agent?.session
          if (sess && typeof sess.ownEvents === 'function') {
            const own = sess.ownEvents()
            const hist = []
            for (const ev of own) {
              if (ev.type !== 'user/message') continue
              const kind = ev.data?.source?.kind
              if (kind !== 'memory-sea:recall' && kind !== 'memory-sea:reminder' && kind !== 'memory-sea:brief') continue
              hist.push({ content: ev.data?.message?.content ?? ev.data?.content, source: ev.data?.source })
            }
            if (hist.length) return scanInjectedFps(hist)
          }
        } catch { /* 吞 */ }
        // 兜底：本 step 的消息（至少覆盖同一 step 内的重复）
        return scanInjectedFps(msgs)
      })()

      // ★远程共享（可选）：拉中心里「其他智能体」写入的共享记忆。
      //   两用：① 并入自动召回（按 event_id/fps 去重）；② query 点到「只在中心有」的实体时，也算实体提及 → 允许自动召回。
      let remoteItems = []
      let remoteEntityNames = []
      if (q && remote?.enabled && remote.readShared) {
        try {
          const rr = await remote.recall({ query: q, limit: maxItems })
          if (rr && rr.ok) {
            remoteEntityNames = (rr.entities || []).map((e) => e?.canonical).filter(Boolean)
            remoteItems = (rr.items || []).filter((it) => it && it.event_id && !already.has(it.event_id))
          }
        } catch { /* 吞：网络抖动不影响本地注入 */ }
      }
      const remoteMention = remoteEntityNames.some((n) => n && q.includes(n))
      const allowRecall = auto.allow || (remoteItems.length > 0 && remoteMention)

      // 自动召回：压缩后预检索或明确历史意图；普通续写不重查。
      if (q && allowRecall) {
        try {
          await store.warmup
          // ★排除当前会话：本次对话的内容已在上下文里，重复注入纯浪费
          const curSid = (() => {
            try { return agent?.session?.id ?? agent?.session?.sessionId ?? null } catch { return null }
          })()
          const r = await recall.recall({
            query: q,
            limit: maxItems,
            budget_chars: budget,
            exclude_session_id: curSid,
          })

          const freshItems = (r.items || r.results || []).filter((it) => {
            const fp = it.event_id || it.l2_id
            return !fp || !already.has(fp)
          })
          const freshEntities = (r.entities || []).filter((e) => !already.has(e.entity_id))
          recallEntities = (r.entities || []).map((e) => e.entity_id)

          // 过滤后的文本：只保留未被注入过的条目
          const freshText = filterFreshText(r.text || '', already)

          // 共享记忆再按本地 event_id 去重（同一件事本地已有 → 不重复列）
          const localIds = new Set((r.items || r.results || []).map((it) => it.event_id || it.l2_id).filter(Boolean))
          remoteItems = remoteItems.filter((it) => !localIds.has(it.event_id))

          if (freshText || freshEntities.length || remoteItems.length) {
            const parts = []
            if (freshText) parts.push(freshText)
            // ★实体指纹：告诉模型这些实体已注册，复用时不要改名
            // ★别名：归一后的实体有多个叫法，必须一并告知 —— 否则模型只用一个名字检索，会漏
            //   实测教训：用户问「某成员今年要做什么」时，实体登记名是「某成员」，但群消息里写的是显示名
            //   → 模型搜登记名搜不到 → 答「没有这个人」
            //   带上别名后，模型可以搜显示名找到真实记录
            if (freshEntities.length) {
              // 别名来源有两处，必须都查：
              //   ① entity_alias：显式登记的别名
              //   ② norm_mapping_member：被归一合并进来的实体名（如显示名并入登记名）
              // 只查 ① 会漏掉归一带来的别名 —— 实测教训
              const getAliases = (entityId) => {
                const out = new Set()
                try {
                  for (const r of store.db.prepare(
                    `SELECT alias FROM entity_alias WHERE entity_id=? AND status='active'`
                  ).all(entityId)) {
                    if (r.alias) out.add(r.alias)
                  }
                } catch { /* 吞 */ }
                try {
                  for (const r of store.db.prepare(`
                    SELECT e.canonical FROM norm_mapping_member m
                    JOIN entity e ON e.entity_id = m.source_fingerprint_id
                    JOIN norm_mapping nm ON nm.mapping_id = m.mapping_id
                    WHERE nm.canonical_entity_id = ? AND nm.status='active' AND m.is_canonical_self = 0
                  `).all(entityId)) {
                    if (r.canonical) out.add(r.canonical)
                  }
                } catch { /* 吞 */ }
                return [...out]
              }
              const list = freshEntities
                .slice(0, 20)
                .map((e) => {
                  const aliases = getAliases(e.entity_id)
                  const aliasTag = aliases.length ? `，别名:${aliases.join('/')}` : ''
                  return `${e.canonical}(${e.entity_type}${aliasTag}, ${e.entity_id})`
                })
                .join('；')
              const hint = freshEntities.some((e) => {
                const a = getAliases(e.entity_id)
                return a.length > 0
              }) ? '\n（实体有多个叫法时，检索请把别名一并带上）' : ''
              parts.push(`[已注册实体] ${list}${hint}`)
            }

            // ★共享记忆块（远程中心里其他智能体写入的；与本地同 id 的已过滤）
            if (remoteItems.length) {
              const rlines = remoteItems.slice(0, maxItems).map((it) => {
                const t = it.time || ''
                const e = (it.entity_names || []).join('、')
                return `- ${t}${t ? ' ' : ''}${e ? '[' + e + '] ' : ''}${String(it.text || it.essence || '').slice(0, 140)}`
              })
              parts.push('── 共享记忆（其他智能体写入，仅作背景）──\n' + rlines.join('\n'))
            }

            // 指纹清单：供下一轮解析去重（HTML 注释，不影响模型理解）
            const fps = [
              ...freshEntities.map((e) => e.entity_id),
              ...freshItems.map((it) => it.event_id || it.l2_id).filter(Boolean),
              ...remoteItems.map((it) => it.event_id).filter(Boolean),
            ]
            if (fps.length) parts.push(`<!-- fps:${fps.join(',')} -->`)

            blocks.push({
              id: 'msg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10),
              role: 'user',
              content: [{
                type: 'text',
                text: '【历史记忆｜非当前事实，仅作参考】\n' + parts.join('\n\n')
                  + '\n【记忆结束】',
              }],
              source: { kind: 'memory-sea:recall' },
            })
          }
          metaSet(store, `recall.lastQueryKey.${sid}`, qKey)
          if (auto.reason === 'compaction') {
            metaSet(store, `recall.injectedCompactionTs.${sid}`, compactionTs)
          }
        } catch { /* 吞 */ }
      }

      // ★关系线注入：双实体共同事件 > 5 时给一条「这两个实体之间已有 N 件事」的概览
      //   （thread 参数的实际落地：不在工具参数里让模型维护，由插件从 event_entity 算出）
      if (threadLine) {
        try {
          await store.warmup
          const focusIds = recallEntities
          const tb = threadLine.buildThreadBlock(agent?.session, focusIds)
          if (tb) blocks.push(tb)
        } catch { /* 吞 */ }
      }

      if (!blocks.length) return decision
      return { ...decision, messages: [...msgs, ...blocks] }
    } catch (err) {
      logger.warn?.('memory-sea: inject failed (swallowed): ' + err.message)
      return decision
    }
  })
}


function sessionKey(agent) {
  try {
    const sid = agent?.session?.id ?? agent?.session?.sessionId ?? 'default'
    return String(sid).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
  } catch { return 'default' }
}

function queryKey(text) {
  const normalized = String(text || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
  return Number.parseInt(hash32(normalized).slice(0, 8), 16)
}

function metaGet(store, key) {
  try {
    if (!store?.db) return null
    return store.db.prepare('SELECT v FROM memory_meta WHERE k=?').get(key)?.v ?? null
  } catch { return null }
}

function metaSet(store, key, value) {
  try {
    if (!store?.db) return
    store.db.prepare(`INSERT INTO memory_meta(k,v) VALUES(?,?)
      ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run(key, Number(value))
  } catch { /* 吞 */ }
}

function extractTextFromMessage(msg) {
  if (!msg || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * ★注入去重：扫描当前上下文里所有 memory-sea 注入块，提取已注入的指纹。
 *   指纹来源：
 *   1) `<!-- fps:ent_xxx,evt_yyy -->` 显式标记
 *   2) `[已注册实体] 名字(type, ent_xxx)` 里的 entity_id
 *   3) 记忆行的内容前缀（用于无法拿到 id 的历史块）
 * @returns {Set<string>} 已注入指纹集合
 */
/**
 * 记忆行的双指纹：
 *   head = 时间|类型|正文前30字   （快，但表述微变就失配）
 *   full = 归一化全文 hash        （容忍标点/空格差异，能抓住"同一件事换了个说法"的大部分）
 * 只用一个不够：实测模型对同一件事重复提交会产生不同 event_id，
 * 且正文略有差异（标点、语序），单靠 head 会漏判。
 */
function lineFingerprints(line) {
  const mt = line.match(/^\[记忆[｜|]([^｜|]*)[｜|]([^\]]*)\]\s*(.*)$/)
  if (!mt) return null
  const body = mt[3]
  const norm = body.replace(/[\s　，。、；：""''（）()【】\[\]…—\-·]/g, '')
  return {
    head: `m:${mt[1]}|${mt[2]}|${body.trim().slice(0, 30)}`,
    full: `h:${hash32(norm)}`,
  }
}

function scanInjectedFps(messages) {
  const fps = new Set()
  try {
    for (const m of messages || []) {
      const kind = m?.source?.kind
      if (kind !== 'memory-sea:recall' && kind !== 'memory-sea:reminder' && kind !== 'memory-sea:brief') continue
      const text = extractTextFromMessage(m)
      if (!text) continue

      // 1) 显式 fps 标记
      for (const mt of text.matchAll(/<!--\s*fps:([^>]+?)\s*-->/g)) {
        for (const fp of mt[1].split(',')) {
          const v = fp.trim()
          if (v) fps.add(v)
        }
      }
      // 2) 已注册实体行里的 entity_id（完整 32 hex）
      for (const mt of text.matchAll(/ent_[0-9a-f]{32}/g)) fps.add(mt[0])
      // 3) 记忆行双指纹
      for (const line of text.split('\n')) {
        const fp = lineFingerprints(line)
        if (fp) { fps.add(fp.head); fps.add(fp.full) }
      }
    }
  } catch { /* 吞 */ }
  return fps
}

/**
 * 过滤召回文本：丢掉已注入过的记忆行。
 * @param {string} text recall 返回的文本
 * @param {Set<string>} already 已注入指纹
 * @returns {string} 剩余的新内容（可能为空）
 */
function filterFreshText(text, already) {
  if (!text) return ''
  try {
    if (!already.size) return text
    const kept = []
    for (const line of text.split('\n')) {
      const fp = lineFingerprints(line)
      if (fp && (already.has(fp.head) || already.has(fp.full))) continue   // 已注入过
      kept.push(line)
    }
    return kept.join('\n').trim()
  } catch {
    return text
  }
}

/**
 * 取本 turn 最后一条真实用户消息的文本。
 *
 * ★P0-2：pre-step 的 decision.messages 只含本 step 新 claim 的消息，
 *   step 2+ 经常为空。必须从 session 事件日志回溯到本 turn 起点。
 *   回溯失败时退回 decision.messages（至少 step 1 可用）。
 */
function turnUserText(agent, fallbackMessages) {
  // 1) 回溯 session 事件日志
  try {
    const session = agent?.session
    if (session && typeof session.seq === 'number' && typeof session.eventAt === 'function') {
      const found = []
      for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
        const ev = session.eventAt(seq)
        if (!ev) continue
        if (ev.type === 'turn/start') break          // 回到本 turn 起点
        if (ev.type === 'user/message') {
          const d = ev.data
          const text = (d?.content ?? [])
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
            .trim()
          // 排除我们自己注入的块（recall/reminder），只取真实用户输入
          const kind = d?.source?.kind
          if (text && kind !== 'memory-sea:recall' && kind !== 'memory-sea:reminder' && kind !== 'memory-sea:brief') {
            found.push(text)
          }
        }
      }
      if (found.length) return found[found.length - 1]
    }
  } catch { /* 吞，走 fallback */ }

  // 2) 退回 decision.messages
  try {
    const users = (fallbackMessages || []).filter(
      (m) => m && m.role === 'user'
        && m.source?.kind !== 'memory-sea:recall'
        && m.source?.kind !== 'memory-sea:reminder'
        && m.source?.kind !== 'memory-sea:brief',
    )
    return extractTextFromMessage(users[users.length - 1])
  } catch {
    return ''
  }
}