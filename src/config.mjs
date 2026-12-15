// Config schema —— 用 schemastery（DSH 自带），与 §15 配置示例一一对应
// 注意：所有可调项都要暴露，用户改 cordis.patch.yml 即生效且跨升级保留

import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  storage: z.object({
    backend: z.union([z.const('auto'), z.const('sqlite'), z.const('jsonl')]).default('auto'),
    dataDir: z.string().default(''),
    busyTimeoutMs: z.natural().default(5000),
    synchronous: z.union([z.const('FULL'), z.const('NORMAL'), z.const('OFF')]).default('NORMAL'),
  }).default({}),

  identity: z.object({
    mode: z.union([z.const('static'), z.const('session')]).default('static'),
    personaId: z.string().default('default'),
    namespace: z.string().default('auto'),
  }).default({}),

  l1: z.object({
    verifyHash: z.boolean().default(true),
    backfill: z.object({
      enabled: z.boolean().default(true),
      maxSessions: z.natural().default(50),
      maxEventsPerSession: z.natural().default(20000),
      batchSize: z.natural().default(2000),
    }).default({}),
  }).default({}),

  l2: z.object({
    userSourceKind: z.string().default('user'),
    assistantMergeMode: z.union([z.const('last'), z.const('concat')]).default('last'),
    excludeInterrupted: z.boolean().default(true),
    transformVersion: z.natural().default(1),
  }).default({}),

  recall: z.object({
    candidates: z.natural().default(100),
    topK: z.natural().default(8),
    budgetChars: z.natural().default(2000),
    maxDfRatio: z.number().min(0).max(1).default(0.05),
    maxScanRows: z.natural().default(50000),
    lexical: z.boolean().default(true),
    timeline: z.boolean().default(true),
    entityGraph: z.boolean().default(true),
    l2FallbackMaxItems: z.natural().default(2),
    l2FallbackMaxChars: z.natural().default(400),
  }).default({}),

  prompt: z.object({
    enabled: z.boolean().default(true),
    order: z.number().default(1500),
  }).default({}),

  inject: z.object({
    mode: z.union([z.const('off'), z.const('tool-only'), z.const('pre-step')]).default('pre-step'),
    budgetChars: z.natural().default(800),
    maxItems: z.natural().default(4),
    autoRecall: z.union([z.const('on-demand'), z.const('always'), z.const('off')]).default('on-demand'),
    // 会话首步「最近活动」便签（S1）：每会话只贴一次；之后按需 auto-recall 补
    brief: z.object({
      enabled: z.boolean().default(true),
      days: z.natural().default(3),
      maxItems: z.natural().default(12),
      budgetChars: z.natural().default(2000),
    }).default({}),
  }).default({}),

  // 记忆整理监控（方案 B）：用户输入达阈值 → 强制先记忆再干活
  turnReminder: z.object({
    enabled: z.boolean().default(true),
    // 用户输入字符阈值：单次输入超过、或累计超过，都触发强制整理
    // （只计用户真实输入，不含工具结果/模型回复/插件注入）
    contextCharsThreshold: z.natural().default(2000),
    // 连续 N 轮未提交记忆 → 提醒
    maxTurnsWithoutCommit: z.natural().default(3),
  }).default({}),

  // 可选向量化：有配置就启用语义去重/召回，没配置就静默回退（保持零外部依赖）
  //   接口形态见 src/embed.mjs：一个 URL + 一个 key，不需要任何 npm 依赖
  embedding: z.object({
    enabled: z.boolean().default(true),
    url: z.string().default(''),              // 如 http://127.0.0.1:8392/call
    apiKey: z.string().default(''),           // 直接给 key（不推荐写进配置文件）
    apiKeyEnv: z.string().default(''),        // 或用环境变量名（推荐）
    model: z.string().default(''),
    style: z.string().default('auto'),        // toolbox | openai | auto
    timeoutMs: z.natural().default(8000),
    batchSize: z.natural().default(16),
    threshold: z.number().default(0.70),      // 同实体组内余弦 >= 此值 → 判为同一件事
    dim: z.natural().default(512),
  }).default({}),

  // 关系线（thread）：双实体共同事件 > minEvents 时，注入「这两个实体之间已有 N 件事」的概览
  //   设计意图：A&B、M&N 之间的关系线，让模型知道这是一条有历史的关系，而不是孤立单次交互
  //   为什么不在工具参数里让模型传：模型维护"哪些事件属于同一条线"负担重且易错，
  //   插件从 event_entity 直接算出，零调用成本
  threadLine: z.object({
    enabled: z.boolean().default(true),
    minEvents: z.natural().default(5),        // 共同事件数达到多少才算关系线
    topN: z.natural().default(3),             // 每次最多注入几条
    maxAgeDays: z.natural().default(3650),    // 只看最近 N 天的事件（默认等于不限，老关系线也要提醒）
  }).default({}),

  // 工具输出清理：只删「字节能证明已过时」的工具结果（CREMATOR L1 思路）
  //   三条规则：byte-identical-duplicates / stale-exact-reread / failed-search
  //   零判断、零降智：不碰 thinking、不碰用户原话、不碰结论
  //   实测对照：整轮折叠 input +32 倍；本方案只做字节证据删除
  toolPrune: z.object({
    enabled: z.boolean().default(true),
    minResultChars: z.natural().default(200),      // 太短的输出不处理（省不了多少）
    maxPrunesPerTurn: z.natural().default(8),      // 每轮最多处理几处
    keepRecentTurns: z.natural().default(2),       // 最近 N 轮的输出先不动
  }).default({}),

  // L4 原地折叠：把已归档的旧 turn 在上下文里换成一行摘要（原文仍在 L1/L2）
  //   ⚠ 实测有害，默认关闭：50 天 input +32 倍、prompt +69%、事件 −46%
  // 用 DSH 的 surfaceOp replace API，会话日志不改写，模型看不到被遮蔽内容
  surfaceFold: z.object({
    enabled: z.boolean().default(false),        // 默认关闭，验证后再开
    // 折叠模式（实测上下文构成：用户话 3.5% / 思考 71.1% / 结论 7.4% / 工具 18%）
    //   'reasoning'  只折 assistant 的 reasoning 块，保留 text 结论 ★推荐，砍 71%
    //   'process'    折 reasoning + tool/result，砍 89%
    //   'whole-turn' 整轮换摘要（实测有害：input +32倍、output +3.5倍、事件 -46%）
    mode: z.union([z.const('reasoning'), z.const('process'), z.const('whole-turn')]).default('reasoning'),
    // reasoning 块短于此值不折
    minReasoningChars: z.natural().default(400),
    // 净节省字节低于此值不折
    minReasoningSavedBytes: z.natural().default(500),
    // 工具输出短于此值不折（mode=process 时生效）
    minToolResultChars: z.natural().default(600),
    // ★按上下文压力触发：上下文达到 triggerTokens 才折叠。
    //   10 天 A/B 实测：每轮折叠会让前缀缓存反复失效，
    //   便宜的 cacheRead 被换成贵的 inputTokens，净 token 不降。
    //   默认 100_000，对齐 CREMATOR 的 DEFAULT_TIERED_COMPACTION.pruneThresholdTokens；
    //   真实工作上下文 50K-190K（均值 105K-130K），100K 触发一次最合适。
    //   triggerTokens > 0 优先；设为 0 则退回 triggerRatio × contextWindowTokens。
    triggerTokens: z.natural().default(100000),
    triggerRatio: z.number().min(0).max(1).default(0),
    contextWindowTokens: z.natural().default(307200),
    keepRecentTurns: z.natural().default(3),
    minSavedBytes: z.natural().default(1500),
    maxFoldsPerTurn: z.natural().default(2),
    summaryMaxChars: z.natural().default(200),
  }).default({}),

  // 远程共享接口（可选）—— 不配 / 不开 = 纯单机版；配了 = 能拉其他智能体的共享记忆 + 写共享记忆
  //   ★ 只有开关：enabled 且 url 非空才启用；否则就是单机版（不做回退判定）
  remote: z.object({
    enabled: z.boolean().default(false),
    url: z.string().default(''),               // 如 http://<hub>:8799
    apiKey: z.string().default(''),            // 可选：中心鉴权（HTTP header X-Api-Key）
    share: z.union([z.const('shared'), z.const('private'), z.const('public')]).default('shared'),
    timeoutMs: z.natural().default(1500),
    pushOnWrite: z.boolean().default(true),    // memory_write 成功后顺手推中心
    readShared: z.boolean().default(true),     // memory_recall 时合并中心的共享记忆
  }).default({}),
})

/** 解析 dataDir 三级回退（§15）。 */
export function resolveDataDir(config, env = process.env) {
  if (config.storage.dataDir) return config.storage.dataDir
  const profileDir = env.DSH_PROFILE_DIR
    || (env.DSH_HOME ? env.DSH_HOME + '/profiles/' + (env.DSH_PROFILE || 'default') : '')
  if (profileDir) return profileDir + '/memory-sea'
  const home = env.HOME || env.USERPROFILE || ''
  return home ? home + '/.dsh/memory-sea' : ''
}
