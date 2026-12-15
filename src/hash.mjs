// 共享小工具：哈希
// 独立模块，避免 l3 / events 之间互相 import 造成层级错误

/** 确定性 32-hex 短哈希（FNV-1a 变体，用于去重键与 id 派生，非密码学用途）。 */
export function hash32(s) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const str = String(s)
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0
    h2 = Math.imul(h2 + c, 2246822519) >>> 0
  }
  const a = h1.toString(16).padStart(8, '0')
  const b = h2.toString(16).padStart(8, '0')
  return (a + b + a + b).slice(0, 32)
}
