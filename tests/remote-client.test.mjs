// 远程共享客户端测试：自起 stub HTTP 服务器，验证 createRemote 的
// 各方法路由/请求头/返回值，以及禁用与失败（500/超时）路径。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRemote } from '../src/remote.mjs'

// ---- stub 服务器：记录收到的请求，按路径回 JSON；可切换 500 / 挂起 ----
const received = []
const behavior = { failEvent: false, hangEvent: false }
const sockets = new Set()

function sendJSON(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body })
    const url = req.url
    if (url === '/event' && req.method === 'POST') {
      if (behavior.hangEvent) return // 挂起不响应（测客户端超时）
      if (behavior.failEvent) return sendJSON(res, 500, { ok: false })
      return sendJSON(res, 200, { ok: true, event_id: 'evt_x', duplicate: false })
    }
    if (url === '/recall' && req.method === 'POST') return sendJSON(res, 200, { ok: true, text: '示例', items: [] })
    if (url === '/merge' && req.method === 'POST') return sendJSON(res, 200, { ok: true, mapping_id: 'm1' })
    if (url === '/search' && req.method === 'POST') return sendJSON(res, 200, { ok: true, items: [] })
    if (url === '/export' && req.method === 'GET') return sendJSON(res, 200, { ok: true, tables: {} })
    if (url === '/health' && req.method === 'GET') return sendJSON(res, 200, { ok: true })
    sendJSON(res, 404, { ok: false })
  })
})
server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

// 收尾：断开所有连接（含 keep-alive）再关服务器，别挂死
after(async () => {
  behavior.hangEvent = false
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  for (const s of sockets) s.destroy()
  await new Promise((resolve) => server.close(resolve))
})

function makeRemote(over = {}) {
  return createRemote({
    config: {
      _ownerPersonaId: 'verify',
      remote: { enabled: true, url: base, timeoutMs: 800, ...over },
    },
  })
}
function lastReq() { return received[received.length - 1] }

test('enabled === true（enabled 且 url 非空）', () => {
  assert.equal(makeRemote().enabled, true)
})

test('writeEvent：POST /event、带 x-persona、返回 stub 的 JSON', async () => {
  received.length = 0
  const r = await makeRemote().writeEvent({
    entities: [{ canonical: '示例', entity_type: 'other' }],
    event: '示例事件',
  })
  const req = lastReq()
  assert.equal(req.method, 'POST')
  assert.equal(req.url, '/event')
  assert.equal(req.headers['x-persona'], 'verify')
  const sent = JSON.parse(req.body)
  assert.deepEqual(sent.entities, [{ canonical: '示例', entity_type: 'other' }])
  assert.equal(sent.event, '示例事件')
  assert.deepEqual(r, { ok: true, event_id: 'evt_x', duplicate: false })
})

test('recall / merge / search / exportAll / health 各打到对应路径', async () => {
  received.length = 0
  const rem = makeRemote()

  const r1 = await rem.recall({ query: '示例' })
  assert.equal(lastReq().method, 'POST')
  assert.equal(lastReq().url, '/recall')
  assert.equal(JSON.parse(lastReq().body).query, '示例')
  assert.deepEqual(r1, { ok: true, text: '示例', items: [] })

  const r2 = await rem.merge({ names: ['甲', '乙'] })
  assert.equal(lastReq().method, 'POST')
  assert.equal(lastReq().url, '/merge')
  assert.deepEqual(JSON.parse(lastReq().body).names, ['甲', '乙'])
  assert.deepEqual(r2, { ok: true, mapping_id: 'm1' })

  const r3 = await rem.search({ query: '示例' })
  assert.equal(lastReq().method, 'POST')
  assert.equal(lastReq().url, '/search')
  assert.equal(JSON.parse(lastReq().body).query, '示例')
  assert.deepEqual(r3, { ok: true, items: [] })

  const r4 = await rem.exportAll()
  assert.equal(lastReq().method, 'GET')
  assert.equal(lastReq().url, '/export')
  assert.equal(lastReq().body, '', 'GET /export 不应带 body')
  assert.deepEqual(r4, { ok: true, tables: {} })

  const r5 = await rem.health()
  assert.equal(lastReq().method, 'GET')
  assert.equal(lastReq().url, '/health')
  assert.deepEqual(r5, { ok: true })
})

test('apiKey 配置时请求头带 x-api-key', async () => {
  received.length = 0
  await makeRemote({ apiKey: 'k' }).recall({ query: '示例' })
  assert.equal(lastReq().headers['x-api-key'], 'k')
})

test('enabled:false 或 url 为空 → enabled=false、writeEvent 返回 null、stub 零请求', async () => {
  received.length = 0
  const a = createRemote({ config: { _ownerPersonaId: 'verify', remote: { enabled: false, url: base } } })
  const b = createRemote({ config: { _ownerPersonaId: 'verify', remote: { enabled: true, url: '' } } })
  assert.equal(a.enabled, false)
  assert.equal(b.enabled, false)
  assert.equal(await a.writeEvent({ entities: [], event: '事项' }), null)
  assert.equal(await b.writeEvent({ entities: [], event: '事项' }), null)
  assert.equal(received.length, 0, '禁用时不应发出任何请求')
})

test('失败路径：/event 返回 500 → writeEvent 返回 null', async () => {
  received.length = 0
  behavior.failEvent = true
  try {
    const r = await makeRemote().writeEvent({
      entities: [{ canonical: '事项', entity_type: 'other' }],
      event: '示例事项',
    })
    assert.equal(r, null)
  } finally {
    behavior.failEvent = false
  }
})

test('失败路径：服务器挂起 → 超时后返回 null（timeoutMs=120，2 秒内）', async () => {
  received.length = 0
  behavior.hangEvent = true
  try {
    const t0 = Date.now()
    const rem = createRemote({
      config: { _ownerPersonaId: 'verify', remote: { enabled: true, url: base, timeoutMs: 120 } },
    })
    const r = await rem.writeEvent({
      entities: [{ canonical: '事项', entity_type: 'other' }],
      event: '示例事项',
    })
    assert.equal(r, null)
    const dt = Date.now() - t0
    assert.ok(dt < 2000, '超时路径应在 2 秒内返回，实际 ' + dt + 'ms')
  } finally {
    behavior.hangEvent = false
  }
})