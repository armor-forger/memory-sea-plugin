// 分词器：中文 2-gram + 英文词切分
// 独立成模块，供 ingestor（建索引）与 recall（查询）共用，且避免循环依赖

const STOP = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of', 'and', 'or',
  'in', 'on', 'at', 'for', 'with', 'by', 'from', 'as', 'it', 'this', 'that', 'these', 'those',
  'i', 'you', 'we', 'they', 'he', 'she', 'me', 'my', 'your', 'our', 'their',
  'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'may',
  'if', 'then', 'so', 'but', 'not', 'no', 'yes', 'just', 'also', 'very', 'more', 'most',
])

/**
 * 切分为 token 数组（保留重复以表示词频）。
 * 中文：连续汉字段切 2-gram，首尾各补 1 个单字（便于短查询命中）
 * 英文：连续字母数字串，小写，去停用词
 */
export function tokenize(text) {
  if (!text) return []
  const norm = String(text).normalize('NFKC').toLowerCase()
  const out = []

  for (const m of norm.matchAll(/[a-z0-9_]+/g)) {
    const w = m[0]
    if (w.length < 2) continue
    if (STOP.has(w)) continue
    out.push(w)
  }

  const cjkRuns = norm.match(/[\u4e00-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    if (run.length === 1) { out.push(run); continue }
    out.push(run.slice(0, 1))
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2))
    if (run.length > 2) out.push(run.slice(-1))
  }
  return out
}

/** 粗略词数：中文按字 + 英文按词 */
export function countTokens(text) {
  const s = String(text || '')
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  const words = (s.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length
  return cjk + words
}
