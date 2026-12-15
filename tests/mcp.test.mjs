// MCP stdio 入口测试
//   起一个 stub HTTP 中心（node:http，随机端口）+ 子进程跑 hub/mcp.mjs，
//   往 stdin 逐行写 JSON-RPC，读 stdout 按 id 匹配断言；测完杀子进程、关 stub。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

// stub 中心的固定响应（按路径）
const STUB_ROUTES = {
  '/event': { ok: true, event_id: 'evt_test', entities: [] },
  '/recall': { ok: true, text: '示例汇总文本', items: [] },
  '/search': { ok: true, items: [{ role: 'user', text: '示例原文一条', time: '2026-01-01' }] },
  '/merge': { ok: true, mapping_id: 'm1' },
}

function startStub() {
  const requests = []
  const server = http.createServer((req, res) => {
    let buf = ''
    req.on('data', (c) => { buf += c })
    req.on('end', () => {
      let body = null
      try { body = JSON.parse(buf || '{}') } catch { body = null }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body })
      const path = String(req.url || '').split('?')[0]
      const payload = STUB_ROUTES[path]
      res.writeHead(payload ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload || { ok: false, error: 'not found' }))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }))
  })
}

function spawnMcp(port, envExtra) {
  const child = spawn(process.execPath, ['hub/mcp.mjs'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HUB_URL: `http://127.0.0.1:${port}`,
      HUB_TOKEN: '',
      HUB_PERSONA: 'mcp',
      ...(envExtra || {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const responses = []
  const byId = new Map()
  let stderrText = ''
  let buf = ''
  child.stderr.on('data', (c) => { stderrText += c.toString('utf8') })
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      responses.push(msg)
      if (msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null) byId.set(msg.id, msg)
    }
  })
  child.stdin.on('error', () => { /* 子进程已退时 end() 会 EPIPE，吞掉 */ })
  return { child, responses, byId, get stderr() { return stderrText } }
}

function makeCleanup(child, server) {
  return async () => {
    try { child.stdin.end() } catch { /* ignore */ }
    if (child.exitCode === null && child.signalCode === null) {
      const exited = await Promise.race([
        new Promise((r) => child.once('exit', () => r(true))),
        new Promise((r) => setTimeout(() => r(false), 3000)),
      ])
      if (!exited) { try { child.kill() } catch { /* ignore */ } }
    }
    try { server.closeAllConnections?.() } catch { /* ignore */ }
    await new Promise((r) => server.close(r))
  }
}

async function waitFor(pred, timeoutMs, what) {
  const t0 = Date.now()
  for (;;) {
    if (pred()) return
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时: ' + what)
    await new Promise((r) => setTimeout(r, 50))
  }
}

test('★MCP stdio：initialize/tools-list/tools-call/错误/通知/退出', { timeout: 30000 }, async (t) => {
  const stub = await startStub()
  const mcp = spawnMcp(stub.port)
  const { child } = mcp
  t.after(makeCleanup(child, stub.server))

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')

  // 按顺序写入：请求（有 id）+ 通知（无 id）+ 非法行
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mcp-test', version: '0.0.0' } } })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_write', arguments: { entities: ['甲', '示例项目'], event: '示例事项已完成' } } })
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: '示例', limit: 5 } } })
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } })
  send({ jsonrpc: '2.0', id: 6, method: 'bogus/method' })
  send({ jsonrpc: '2.0', id: 7, method: 'ping' })
  send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'memory_merge', arguments: { names: ['甲', '占位名'] } } })
  child.stdin.write('这不是 JSON {{{\n')

  await waitFor(() => mcp.byId.size >= 8, 10000, '收到全部 8 条响应（stderr: ' + mcp.stderr + '）')

  // initialize
  const r1 = mcp.byId.get(1)
  assert.ok(r1 && r1.result, 'initialize 应有 result')
  assert.equal(r1.result.serverInfo.name, 'memory-sea-hub')
  assert.equal(r1.result.protocolVersion, '2024-11-05')
  assert.ok(r1.result.capabilities && r1.result.capabilities.tools, 'capabilities.tools 应存在')

  // tools/list：4 个工具，名字与 schema 对
  const r2 = mcp.byId.get(2)
  const tools = r2?.result?.tools
  assert.ok(Array.isArray(tools) && tools.length === 4, '应有 4 个工具，实际 ' + (tools ? tools.length : '无'))
  const names = tools.map((x) => x.name).sort()
  assert.deepEqual(names, ['memory_merge', 'memory_recall', 'memory_search', 'memory_write'])
  for (const tl of tools) {
    assert.ok(tl.description, tl.name + ' 应有描述')
    assert.equal(tl.inputSchema?.type, 'object', tl.name + ' inputSchema 应为 object')
    assert.ok(tl.inputSchema?.properties, tl.name + ' 应有 properties')
    assert.ok(Array.isArray(tl.inputSchema?.required), tl.name + ' 应有 required')
  }
  const w = tools.find((x) => x.name === 'memory_write')
  assert.ok(w.inputSchema.required.includes('entities') && w.inputSchema.required.includes('event'),
    'memory_write 必填应含 entities/event')
  assert.equal(w.inputSchema.properties.entities.type, 'array')
  const s = tools.find((x) => x.name === 'memory_search')
  assert.deepEqual(s.inputSchema.required, ['query'])

  // memory_write → stub 收到 POST /event，header 带 x-persona: mcp
  await waitFor(() => stub.requests.some((r) => r.url === '/event'), 5000, 'stub 收到 /event')
  const evReq = stub.requests.find((r) => r.url === '/event')
  assert.equal(evReq.method, 'POST')
  assert.deepEqual(evReq.body.entities, ['甲', '示例项目'])
  assert.equal(evReq.body.event, '示例事项已完成')
  assert.equal(evReq.headers['x-persona'], 'mcp')
  assert.equal(evReq.headers['x-api-key'], undefined, 'HUB_TOKEN 为空时不应带 X-Api-Key')
  const r3 = mcp.byId.get(3)
  assert.equal(r3?.result?.isError, false, 'memory_write 应成功: ' + JSON.stringify(r3))
  assert.equal(r3.result.content?.[0]?.type, 'text')
  assert.ok(r3.result.content[0].text, 'content 应有文本')

  // memory_recall → stub 收到 POST /recall
  await waitFor(() => stub.requests.some((r) => r.url === '/recall'), 5000, 'stub 收到 /recall')
  const rcReq = stub.requests.find((r) => r.url === '/recall')
  assert.equal(rcReq.method, 'POST')
  assert.equal(rcReq.body.query, '示例')
  assert.equal(rcReq.body.limit, 5)
  assert.equal(mcp.byId.get(4)?.result?.isError, false, 'memory_recall 应成功')

  // memory_merge → stub 收到 POST /merge
  await waitFor(() => stub.requests.some((r) => r.url === '/merge'), 5000, 'stub 收到 /merge')
  const mgReq = stub.requests.find((r) => r.url === '/merge')
  assert.equal(mgReq.method, 'POST')
  assert.deepEqual(mgReq.body.names, ['甲', '占位名'])
  assert.equal(mcp.byId.get(8)?.result?.isError, false, 'memory_merge 应成功')

  // 未知工具 → isError + unknown tool 文本
  const r5 = mcp.byId.get(5)
  assert.equal(r5?.result?.isError, true, '未知工具应 isError')
  assert.match(r5.result.content[0].text, /unknown tool/)

  // 未知 method → JSON-RPC error -32601
  const r6 = mcp.byId.get(6)
  assert.equal(r6?.error?.code, -32601)
  assert.equal(r6?.error?.message, 'Method not found')

  // ping → result {}
  assert.deepEqual(mcp.byId.get(7)?.result, {})

  // 通知与非法行不应产生任何输出：静置后响应恰为 8 条
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(mcp.responses.length, 8,
    '响应应恰为 8 条（通知/非法行无输出），实际 ' + mcp.responses.length + '；stderr: ' + mcp.stderr)

  // 关 stdin → 子进程应正常退出（exit 0）
  child.stdin.end()
  const code = await Promise.race([
    new Promise((r) => child.once('exit', (c) => r(c))),
    new Promise((r) => setTimeout(() => r('timeout'), 4000)),
  ])
  assert.equal(code, 0, 'stdin 关闭后应正常退出，实际: ' + code + '；stderr: ' + mcp.stderr)
})

test('MCP：HUB_TOKEN 带 X-Api-Key，HUB_PERSONA 缺省为 mcp', { timeout: 20000 }, async (t) => {
  const stub = await startStub()
  // 只覆盖 HUB_TOKEN，不设 HUB_PERSONA → persona 应缺省为 mcp
  const mcp = spawnMcp(stub.port, { HUB_TOKEN: 'sec-123' })
  const { child } = mcp
  t.after(makeCleanup(child, stub.server))

  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'memory_write', arguments: { entities: ['占位事项'], event: '示例：占位事项完成' } },
  }) + '\n')

  await waitFor(() => stub.requests.some((r) => r.url === '/event'), 8000, 'stub 收到 /event')
  const req = stub.requests.find((r) => r.url === '/event')
  assert.equal(req.headers['x-api-key'], 'sec-123')
  assert.equal(req.headers['x-persona'], 'mcp')
  await waitFor(() => mcp.byId.get(1), 5000, '收到 tools/call 响应')
  assert.equal(mcp.byId.get(1).result.isError, false)
})