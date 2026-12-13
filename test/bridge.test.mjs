import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { makeServer } from '../server.mjs'
import { chatgptAnswer, deepseekAnswer, validRequest } from '../core.mjs'

const env = { BRIDGE_TOKEN: randomUUID(), PUBLIC_URL: 'https://bridge.example',
  CHATGPT_MODEL: 'fixture-model', DEEPSEEK_API_KEY: randomUUID() }
const auth = { Authorization: 'Bearer ' + env.BRIDGE_TOKEN }
const input = (provider = 'chatgpt') => ({ provider, task: '比较两种排序算法', request_id: randomUUID() })
const frame = data => 'data: ' + JSON.stringify(data) + '\r\n\r\n'
const delta = frame({ type:'response.output_text.delta', delta:'建议' })
const done = frame({ type:'response.completed', response:{ status:'completed' } })
const ds = { choices:[{ finish_reason:'stop', message:{ content:'完成', reasoning_content:'private' } }] }

async function start(t, upstream, config = env) {
  const server = makeServer(config, upstream, async () => 'oauth-fixture')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const post = (body, headers = auth) => fetch(base + '/reason', {
    method:'POST', headers: { 'Content-Type':'application/json', ...headers }, body: JSON.stringify(body)
  })
  const result = async id => {
    for (let i = 0; i < 50; i++) {
      const r = await fetch(base + '/result/' + id, { headers:auth })
      const data = await r.json()
      if (data.status !== 'pending') return data
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('poll timeout')
  }
  return { post, result, base }
}

test('explicit providers and strict input only', () => {
  assert.ok(validRequest(input()))
  for (const change of [{ task:'  ' }, { task:'a'.repeat(12001) }, { provider:'auto' },
    { request_id:'short' }, { api_key:'invalid' }, { url:'https://example.invalid' }]) {
    assert.ok(!validRequest({ ...input(), ...change }))
  }
  assert.throws(() => makeServer({ ...env, BRIDGE_TOKEN:'1234' }))
  assert.throws(() => makeServer({ ...env, PUBLIC_URL:'http://bridge.example' }))
})

test('schema advertises only enabled providers, protected routes fail closed', async t => {
  let calls = 0
  const { base, post } = await start(t, () => calls++, { ...env, DEEPSEEK_API_KEY:undefined })
  const spec = await (await fetch(base + '/openapi.json')).json()
  assert.ok(!JSON.stringify(spec).includes(env.BRIDGE_TOKEN))
  const schema = spec.paths['/reason'].post.requestBody.content['application/json'].schema
  assert.deepEqual(schema.properties.provider.enum, ['chatgpt'])
  assert.equal((await post(input(), {})).status, 401)
  assert.equal((await fetch(base + '/result/unknown')).status, 401)
  assert.equal((await post(input('deepseek'))).status, 400)
  assert.equal((await post({ ...input(), task:'x'.repeat(65536) })).status, 413)
  assert.equal(calls, 0)
})

test('ChatGPT uses plan token and completed SSE only, duplicates reuse one job', async t => {
  const seen = []
  const { post, result } = await start(t, (url, options) => {
    seen.push([url,options])
    return new Response(frame({type:'response.reasoning.delta', delta:'secret'}) + delta + done)
  })
  const body = input()
  const first = await post(body)
  assert.equal(first.status, 202)
  const {job_id} = await first.json()
  assert.equal((await (await post(body)).json()).job_id, job_id)
  assert.equal((await post({ ...body, task:'changed' })).status, 409)
  assert.equal((await result(job_id)).answer, '建议')
  assert.equal(seen.length, 1)
  const [[url,options]] = seen
  assert.equal(url, 'https://api.openai.com/v1/responses')
  assert.equal(options.headers.Authorization, 'Bearer oauth-fixture')
  const wire = JSON.parse(options.body)
  assert.equal(wire.stream, true)
  assert.equal(wire.store, false)
  assert.equal(wire.input[0].content, body.task)
  assert.equal(wire.model, env.CHATGPT_MODEL)
})

test('DeepSeek sends thinking mode, returns only final content', async t => {
  let seen
  const { post, result } = await start(t, (url, options) => {
    seen = { url, options }
    return Response.json(ds)
  })
  const job = await (await post(input('deepseek'))).json()
  const final = await result(job.job_id)
  assert.equal(final.answer, '完成')
  assert.ok(!JSON.stringify(final).includes('private'))
  assert.equal(seen.url, 'https://api.deepseek.com/chat/completions')
  assert.equal(seen.options.headers.Authorization, 'Bearer ' + env.DEEPSEEK_API_KEY)
  assert.equal(JSON.parse(seen.options.body).thinking.type, 'enabled')
})

test('partial and unsuccessful responses fail closed across chunk boundaries', async () => {
  assert.equal(await chatgptAnswer([...(delta + done)]), '建议')
  await assert.rejects(chatgptAnswer([delta]))
  await assert.rejects(chatgptAnswer([delta, frame({ type:'response.failed' }), done]))
  assert.throws(() => deepseekAnswer({ choices:[{ ...ds.choices[0], finish_reason:'length' }] }))
})

test('no provider fallback, upstream errors and credentials are not passed through', async t => {
  let calls = 0
  const { post, result } = await start(t, () => {
    calls++
    return new Response('secret', {status:429})
  })
  const job = await (await post(input())).json()
  const final = await result(job.job_id)
  assert.equal(final.error, 'usage_limit')
  assert.ok(!JSON.stringify(final).includes('secret'))
  assert.equal(calls, 1)
})

test('concurrent calls capped even with different ids', async t => {
  let finish
  const wait = new Promise(resolve => { finish = resolve })
  const { post } = await start(t, async () => { await wait; return Response.json(ds) })
  try {
    assert.equal((await post(input('deepseek'))).status, 202)
    assert.equal((await post(input('deepseek'))).status, 202)
    assert.equal((await post(input('deepseek'))).status, 429)
  } finally {
    finish()
  }
})
