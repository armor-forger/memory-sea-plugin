// hub 鉴权测试（S4b）：终端登记 token 鉴权 / 吊销 / /terminals / 审计 / 旧模式兼容
// 起真实 hub 子进程（spawn hub/hub.mjs），用真实 HTTP 请求断言；
// 测完杀子进程、删临时目录。测试数据用词中性（终端A/甲/示例）。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerTerminal, revokeToken, readAudit } from '../hub/terminals.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

// 随机空闲端口：先 listen(0) 拿到端口再关掉（测试环境竞态窗口极小，可接受）
function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

// 简单 HTTP 请求：返回 {status, json, text}；单请求 5s 超时防挂死
function request(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const h = { ...headers }
    if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = String(data.length) }
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      let buf = ''
      res.on('data', (c) => { buf += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(buf) } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text: buf })
      })
    })
    r.setTimeout(5000, () => r.destroy(new Error('请求超时')))
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
}

// 起 hub 子进程；stdout 排空防阻塞，stderr 收集便于排障
function spawnHub(envExtra) {
  const child = spawn(process.execPath, ['hub/hub.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, ...envExtra },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderrText = ''
  child.stdout.resume()
  child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
  return { child, get stderr() { return stderrText } }
}

// 轮询 GET /health 直到 200（50ms 间隔，最多 8s）
async function waitForHealth(port) {
  const t0 = Date.now()
  for (;;) {
    try {
      const r = await request(port, 'GET', '/health')
      if (r.status === 200) return
    } catch { /* 还没起来 */ }
    if (Date.now() - t0 > 8000) throw new Error('hub 8s 内未就绪')
    await new Promise((r) => setTimeout(r, 50))
  }
}

// 停 hub：SIGTERM → 最多等 3s → 兜底
async function stopHub(hub) {
  const { child } = hub
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill() } catch { /* ignore */ }
    await Promise.race([
      new Promise((r) => child.once('exit', () => r())),
      new Promise((r) => setTimeout(r, 3000)),
    ])
  }
}

test('★hub 鉴权：终端 token 鉴权 / 吊销 / /terminals / 审计', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hubauth-'))
  const dataDir = join(dir, 'data')
  const terminalsFile = join(dir, 'terminals.json')
  const auditFile = join(dir, 'audit.jsonl')
  mkdirSync(dataDir, { recursive: true })

  // 造两个终端 → tokenA / tokenB
  const regA = registerTerminal({ file: terminalsFile, terminal_id: '终端A', persona: '甲', now: 1700000000000 })
  const regB = registerTerminal({ file: terminalsFile, terminal_id: '终端B', persona: '乙', now: 1700000000001 })
  assert.ok(regA.ok && regB.ok, '终端登记应成功: ' + JSON.stringify([regA, regB]))

  const port = await freePort()
  const hub = spawnHub({
    HUB_DATA_DIR: dataDir,
    HUB_PORT: String(port),
    HUB_TERMINALS: terminalsFile,
    HUB_AUDIT: auditFile,
    HUB_TOKEN: '',
  })
  t.after(async () => {
    await stopHub(hub)
    rmSync(dir, { recursive: true, force: true })
  })

  await waitForHealth(port)

  // 1) GET /health 不需要鉴权
  const health = await request(port, 'GET', '/health')
  assert.equal(health.status, 200)
  assert.equal(health.json?.ok, true)

  // 2) POST /event 不带 token → 401
  const noTok = await request(port, 'POST', '/event', {
    body: { entities: ['示例甲'], event: '示例：不带 token 的请求' },
  })
  assert.equal(noTok.status, 401)
  assert.equal(noTok.json?.ok, false)
  assert.equal(noTok.json?.error, 'unauthorized')

  // 3) POST /event 带 tokenA（X-Api-Key）→ 200 ok:true；GET /events 带 tokenA 能查到
  const ev = await request(port, 'POST', '/event', {
    headers: { 'X-Api-Key': regA.token },
    body: { entities: ['示例甲'], event: '示例：终端A 记录了一件事', time: '2026-01-01' },
  })
  assert.equal(ev.status, 200, '带 tokenA 的 POST /event 应 200: ' + ev.text + '；stderr: ' + hub.stderr)
  assert.equal(ev.json?.ok, true)
  assert.ok(ev.json?.event_id, '应返回 event_id')

  const evs = await request(port, 'GET', '/events', { headers: { 'X-Api-Key': regA.token } })
  assert.equal(evs.status, 200)
  assert.ok(Array.isArray(evs.json?.events), 'GET /events 应返回 events 数组')
  assert.ok(evs.json.events.some((e) => e.event_id === ev.json.event_id), '应查到刚写入的事件')

  // 3b) Bearer 方式也可用（tokenB）；且 persona 强制为 token 的 persona：
  //     带 X-Persona: impersonator（冒名）但用 tokenB 写 → 库里 event.owner_persona_id 应为 乙（token 的 persona）
  //     注：HTTP 头只允许 ASCII，冒名值用 ASCII 词
  const evB = await request(port, 'POST', '/event', {
    headers: { Authorization: 'Bearer ' + regB.token, 'X-Persona': 'impersonator' },
    body: { entities: ['示例乙'], event: '示例：终端B 记录了一件事', time: '2026-01-02' },
  })
  assert.equal(evB.status, 200, 'Bearer tokenB 的 POST /event 应 200: ' + evB.text)
  assert.equal(evB.json?.ok, true)
  {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dataDir, 'memory-sea.db'))
    try {
      const row = db.prepare('SELECT owner_persona_id FROM event WHERE event_id=?').get(evB.json.event_id)
      assert.equal(row?.owner_persona_id, '乙', 'persona 应被强制为 token 的 persona（乙），X-Persona 不应生效')
    } finally {
      try { db.close() } catch { /* ignore */ }
    }
  }

  // 4) 吊销：revokeToken(tokenB) → 带 tokenB 的请求 → 401
  const rv = revokeToken({ file: terminalsFile, token: regB.token })
  assert.equal(rv.ok, true, '吊销应成功: ' + JSON.stringify(rv))
  const afterRevoke = await request(port, 'POST', '/event', {
    headers: { 'X-Api-Key': regB.token },
    body: { entities: ['示例乙'], event: '示例：吊销后的请求' },
  })
  assert.equal(afterRevoke.status, 401)
  assert.equal(afterRevoke.json?.error, 'unauthorized')

  // 5) GET /terminals 带 tokenA → 200，2 个终端，token 脱敏（不含完整 token）
  const tl = await request(port, 'GET', '/terminals', { headers: { 'X-Api-Key': regA.token } })
  assert.equal(tl.status, 200, '带 tokenA 的 GET /terminals 应 200: ' + tl.text)
  assert.equal(tl.json?.ok, true)
  assert.equal(tl.json.terminals?.length, 2, '应有 2 个终端')
  assert.ok(!tl.text.includes(regA.token), '响应不得含 tokenA 完整值')
  assert.ok(!tl.text.includes(regB.token), '响应不得含 tokenB 完整值')
  const ta = tl.json.terminals.find((x) => x.terminal_id === '终端A')
  assert.ok(ta, '列表应含 终端A')
  assert.equal(ta.persona, '甲')
  assert.ok(String(ta.token).endsWith('...'), 'token 应脱敏（前 8 位 + ...）')

  // 5b) /terminals 不带 token → 401
  const tlNo = await request(port, 'GET', '/terminals')
  assert.equal(tlNo.status, 401)

  // 6) audit.jsonl 至少一条审计记录，含 op / persona / terminal_id；不记请求原文
  //    （审计在响应后异步落盘，轮询几轮再断言）
  let audit = []
  for (let i = 0; i < 40; i++) {
    audit = readAudit({ auditFile, limit: 200 })
    if (audit.some((a) => a.op === 'POST /event' && a.terminal_id === '终端A')) break
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(audit.length >= 1, 'audit.jsonl 应有审计记录')
  const evAudit = audit.find((a) => a.op === 'POST /event' && a.terminal_id === '终端A')
  assert.ok(evAudit, '应有 终端A 的 POST /event 审计: ' + JSON.stringify(audit))
  assert.equal(evAudit.persona, '甲', '审计 persona 应为最终 persona')
  assert.equal(evAudit.count, 1)
  assert.ok(!JSON.stringify(audit).includes('示例：终端A 记录了一件事'), '审计不得记请求原文')
})

test('hub 鉴权：不设 HUB_TERMINALS → 兼容旧模式（HUB_TOKEN 空则不限，/terminals 不注册）', { timeout: 40000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hubauth2-'))
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir, { recursive: true })

  const port = await freePort()
  const hub = spawnHub({
    HUB_DATA_DIR: dataDir,
    HUB_PORT: String(port),
    HUB_TOKEN: '',
    // 刻意不设 HUB_TERMINALS / HUB_AUDIT
  })
  t.after(async () => {
    await stopHub(hub)
    rmSync(dir, { recursive: true, force: true })
  })

  await waitForHealth(port)

  // 旧模式：带任意 X-Api-Key 也能访问（HUB_TOKEN 为空则不鉴权，行为与现在一致）
  const ev = await request(port, 'POST', '/event', {
    headers: { 'X-Api-Key': 'whatever-key' },
    body: { entities: ['示例丙'], event: '示例：旧模式写入' },
  })
  assert.equal(ev.status, 200, '旧模式应放行: ' + ev.text + '；stderr: ' + hub.stderr)
  assert.equal(ev.json?.ok, true)

  // /terminals 未注册（HUB_TERMINALS 未配置）→ 404
  const tl = await request(port, 'GET', '/terminals')
  assert.equal(tl.status, 404)
})

test('hub 鉴权：不设 HUB_TERMINALS 时 HUB_TOKEN 逻辑保持原样', { timeout: 40000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-hubauth3-'))
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir, { recursive: true })

  const port = await freePort()
  const hub = spawnHub({
    HUB_DATA_DIR: dataDir,
    HUB_PORT: String(port),
    HUB_TOKEN: 'sec-123',
    // 不设 HUB_TERMINALS / HUB_AUDIT
  })
  t.after(async () => {
    await stopHub(hub)
    rmSync(dir, { recursive: true, force: true })
  })

  await waitForHealth(port)

  // 错 token → 401
  const bad = await request(port, 'POST', '/event', {
    headers: { 'X-Api-Key': 'wrong-key' },
    body: { entities: ['示例丁'], event: '示例：错 token 的请求' },
  })
  assert.equal(bad.status, 401)

  // 正确 token（Bearer 方式）→ 200
  const good = await request(port, 'POST', '/event', {
    headers: { Authorization: 'Bearer sec-123' },
    body: { entities: ['示例丁'], event: '示例：正确 token 的请求' },
  })
  assert.equal(good.status, 200, '正确 token 应 200: ' + good.text)
  assert.equal(good.json?.ok, true)
})