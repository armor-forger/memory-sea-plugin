// 一键跑全部测试：node tests/run-all.mjs
// 逐个文件串行执行，避免跨文件状态泄漏
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const files = readdirSync(here)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()

if (files.length === 0) {
  console.error('no test files found')
  process.exit(1)
}

let totalPass = 0
let totalFail = 0
const failedFiles = []

for (const f of files) {
  console.log(`\n${'='.repeat(60)}\n${f}\n${'='.repeat(60)}`)
  const res = spawnSync(process.execPath, ['--test', '--test-concurrency=1', join(here, f)], {
    stdio: 'inherit',
    env: process.env,
  })
  if (res.status !== 0) {
    totalFail++
    failedFiles.push(f)
  } else {
    totalPass++
  }
}

console.log(`\n${'='.repeat(60)}`)
console.log(`FILES PASS ${totalPass}  FAIL ${totalFail}`)
if (failedFiles.length) {
  console.log('失败文件:')
  for (const f of failedFiles) console.log('  - ' + f)
}
process.exit(totalFail ? 1 : 0)
