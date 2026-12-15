/**
 * 可选向量化客户端。
 *
 * 设计原则（用户定义）：
 *   有配置 → 用向量化匹配（语义去重、语义召回）
 *   无配置 → 静默回退（保持"零外部依赖"的默认形态）
 *   就一个接口 + 一个 key 的问题，不引入任何 npm 依赖。
 *
 * 支持的接口形态（兼容 memory-sea toolbox `/call` 契约）：
 *   POST <url>
 *   headers: { 'X-API-Key': <key>, 'Content-Type': 'application/json' }
 *   body:    { "tool": "embed", "args": { "input": ["文本1", "文本2"] } }
 *   resp:    { "ok": true, "result": { "vectors": [[...], [...]] } }
 *
 * 也兼容 OpenAI 风格（body 为 { input, model }，resp 为 { data: [{embedding}] }）：
 *   由 config.embedding.style 指定 'toolbox' | 'openai'，默认按响应结构自动识别。
 */

const DEFAULTS = {
  enabled: true,
  url: '',
  apiKey: '',
  apiKeyEnv: '',
  model: '',
  style: 'auto',        // 'toolbox' | 'openai' | 'auto'
  timeoutMs: 8000,
  batchSize: 16,        // 单次最多送多少条文本
  threshold: 0.70,      // 同实体组内余弦 >= 该值 → 视为同一件事
  dim: 512,
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i]
    dot += x * y; na += x * x; nb += y * y
  }
  if (!na || !nb) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** float32 数组 ↔ BLOB */
export function vecToBlob(vec) {
  const f = new Float32Array(vec)
  return new Uint8Array(f.buffer)
}
export function blobToVec(blob) {
  if (!blob) return null
  const buf = Buffer.from(blob)
  if (buf.length % 4 !== 0) return null
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length))
}

export function createEmbedder({ config, logger }) {
  const raw = config?.embedding || {}
  const cfg = { ...DEFAULTS, ...raw }

  // apiKey 可以直接给，也可以用环境变量名（避免把 key 写进配置文件）
  let apiKey = String(cfg.apiKey || '').trim()
  if (!apiKey && cfg.apiKeyEnv) {
    try { apiKey = String(process.env[cfg.apiKeyEnv] || '').trim() } catch { /* 吞 */ }
  }
  const url = String(cfg.url || '').trim()
  const enabled = cfg.enabled !== false && !!url && !!apiKey

  const stats = { calls: 0, texts: 0, errors: 0, hits: 0, misses: 0 }

  function snapshot() {
    return { enabled, url: enabled ? url : '', style: cfg.style, model: cfg.model || '(default)', ...stats }
  }

  /** 调接口拿向量；失败返回 null（调用方回退） */
  async function embed(texts) {
    if (!enabled || !Array.isArray(texts) || !texts.length) return null
    const out = []
    const bs = Math.max(1, Number(cfg.batchSize) || 16)
    try {
      for (let i = 0; i < texts.length; i += bs) {
        const chunk = texts.slice(i, i + bs).map((t) => String(t ?? ''))
        if (!chunk.length) continue
        const vecs = await embedChunk(chunk)
        if (!vecs) return null
        out.push(...vecs)
      }
      stats.calls++
      stats.texts += texts.length
      return out
    } catch (err) {
      stats.errors++
      logger?.warn?.('[memory-sea] embed failed, falling back: ' + err.message)
      return null
    }
  }

  async function embedChunk(chunk) {
    const style = cfg.style === 'auto' ? 'toolbox' : cfg.style
    const body = style === 'openai'
      ? JSON.stringify({ input: chunk, ...(cfg.model ? { model: cfg.model } : {}) })
      : JSON.stringify({ tool: 'embed', args: { input: chunk } })
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), Math.max(1000, Number(cfg.timeoutMs) || 8000))
    let resp
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
        body,
        signal: ac.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    if (!resp || !resp.ok) throw new Error('HTTP ' + (resp?.status ?? 'n/a'))
    const json = await resp.json()

    // 兼容多种返回结构
    const cands = [
      json?.result?.vectors, json?.vectors, json?.result?.embeddings,
      json?.embeddings, json?.data?.map?.((d) => d?.embedding), json?.result?.data?.map?.((d) => d?.embedding),
      json?.result, json?.data,
    ]
    for (const c of cands) {
      if (Array.isArray(c) && c.length && Array.isArray(c[0]) && typeof c[0][0] === 'number') {
        return c.map((v) => Array.from(v, Number))
      }
    }
    throw new Error('unsupported embed response shape: ' + Object.keys(json || {}).join(','))
  }

  return { enabled, embed, cosine, vecToBlob, blobToVec, threshold: cfg.threshold, dim: cfg.dim, snapshot }
}
