// 远程共享接口（可选）：把单机版接到「记忆中心」。
//
// 规则（按设计）：
//   - remote.enabled 且 remote.url 非空 → 启用；否则就是纯单机版（不探测、不回退判定）。
//   - 写（memory_write）→ 本地写成功后，再推一条到中心（共享域）。
//   - 读（memory_recall）→ 本地结果 + 中心结果合并（按 event_id 去重）。
//   - 网络抖动：单次请求带超时；失败只记日志、不影响本地结果（"影响流畅就先放弃，后来补足"）。
//
// 中心接口（与单机版同一套核心代码，26 表同源）：
//   POST /event   {entities, event, time?, note?, share?}   → {ok, event_id, entities}
//   POST /recall  {query?, entity?, limit?}                 → {ok, text, items, entities}
//   POST /merge   {names, canonical?, reason?}              → {ok, mapping_id, ...}
//   GET  /health                                            → {ok, service, events}

export function createRemote({ config, logger } = {}) {
  const rc = config?.remote || {}
  const enabled = !!(rc.enabled && rc.url)
  const base = String(rc.url || '').replace(/\/+$/, '')
  const apiKey = String(rc.apiKey || '')
  // 写共享时用调用方自己的 persona 作 owner —— 与本地派生同一 event_id，合并时可去重
  const owner = String(config?._ownerPersonaId || config?.identity?.personaId || '')
  const timeoutMs = Number.isFinite(Number(rc.timeoutMs)) ? Number(rc.timeoutMs) : 1500
  const share = String(rc.share || 'shared')

  async function call(method, path, body) {
    if (!enabled) return null
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (apiKey) headers['X-Api-Key'] = apiKey
      if (owner) headers['X-Persona'] = owner
      const res = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      })
      if (!res.ok) {
        logger?.warn?.(`memory-sea: remote ${path} HTTP ${res.status}`)
        return null
      }
      return await res.json()
    } catch (err) {
      // 超时/断网/解析失败 → 静默：本地照常
      logger?.warn?.(`memory-sea: remote ${path} failed: ${err?.message || err}`)
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    enabled,
    base,
    share,
    pushOnWrite: rc.pushOnWrite !== false,
    readShared: rc.readShared !== false,
    writeEvent: (p) => call('POST', '/event', { ...p, share }),
    recall: (p) => call('POST', '/recall', p),
    merge: (p) => call('POST', '/merge', p),
    search: (p) => call('POST', '/search', p),
    l2: (p) => call('POST', '/l2', p),
    exportAll: () => call('GET', '/export'),
    health: () => call('GET', '/health'),
  }
}
