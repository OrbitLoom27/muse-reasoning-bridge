import { createServer } from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { accessToken } from './chatgpt.mjs'
import { validRequest, payload, deepseekAnswer, chatgptAnswer } from './core.mjs'
import { schema } from './schema.mjs'

const digest = s => createHash('sha256').update(s).digest()

export function makeServer(env, request = fetch, token = accessToken) {
  const { BRIDGE_TOKEN, CHATGPT_MODEL, DEEPSEEK_API_KEY, PUBLIC_URL } = env
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(BRIDGE_TOKEN ?? '') || BRIDGE_TOKEN === DEEPSEEK_API_KEY) {
    throw new Error('Set a separate random BRIDGE_TOKEN')
  }
  if (!CHATGPT_MODEL && !DEEPSEEK_API_KEY) throw new Error('Configure at least one provider')
  const providers = {
    chatgpt: { model: CHATGPT_MODEL, url: 'https://api.openai.com/v1/responses' },
    deepseek: { model: DEEPSEEK_API_KEY && (env.DEEPSEEK_MODEL || 'deepseek-v4-pro'),
      url: 'https://api.deepseek.com/chat/completions' }
  }
  const enabled = Object.keys(providers).filter(key => providers[key].model)
  const spec = schema(PUBLIC_URL, enabled)
  const expected = digest('Bearer ' + BRIDGE_TOKEN)
  const jobs = new Map()
  const starts = []
  let running = 0

  async function run(job, task) {
    running++
    const { provider, model } = job.result
    const signal = AbortSignal.timeout(180000)
    try {
      const key = provider === 'chatgpt' ? await token() : DEEPSEEK_API_KEY
      if (!key) throw new Error('Missing credential')
      const res = await request(providers[provider].url, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload(provider, model, task))
      })
      if (!res.ok) {
        await res.body?.cancel()
        job.result.error = ({401:'check_credentials', 403:'access_denied', 402:'check_balance',
          429:'usage_limit'})[res.status] || 'upstream_error'
        job.result.status = 'failed'
        return
      }
      const answer = provider === 'chatgpt'
        ? await chatgptAnswer(res.body.pipeThrough(new TextDecoderStream()))
        : deepseekAnswer(await res.json())
      Object.assign(job.result, { status: 'completed', answer })
    } catch {
      Object.assign(job.result, { status: 'failed', error: signal.aborted ? 'timeout' : 'provider_failed' })
    } finally {
      running--
      setTimeout(() => jobs.delete(job.result.job_id), 600000).unref()
    }
  }

  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    function send(code, body) {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && req.url === '/openapi.json') return send(200, spec)
      if (!timingSafeEqual(expected, digest(req.headers.authorization || ''))) return send(401, {error:'unauthorized'})
      if (req.method === 'GET' && req.url.startsWith('/result/')) {
        const job = jobs.get(req.url.slice(8))
        return job ? send(200, job.result) : send(404, {error:'unknown_or_expired'})
      }
      if (req.method !== 'POST' || req.url !== '/reason') return send(404, {error:'not_found'})
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return send(415, {error:'expected_json'})
      let size = 0
      const chunks = []
      for await (const c of req) {
        size += c.length
        if (size > 65536) return send(413, {error:'too_large'})
        chunks.push(c)
      }
      const data = JSON.parse(Buffer.concat(chunks).toString())
      if (!validRequest(data) || !enabled.includes(data.provider)) return send(400, {error:'invalid_request'})
      const { provider, task, request_id } = data
      const hash = digest(JSON.stringify([provider,task]))
      for (const job of jobs.values()) {
        if (job.id === request_id) {
          if (!hash.equals(job.hash)) return send(409, {error:'request_id_conflict'})
          return send(200, job.result)
        }
      }
      const now = Date.now()
      while (starts.length && starts[0] <= now - 60000) starts.shift()
      if (running >= 2 || starts.length >= 6) return send(429, {error:'busy'})
      starts.push(now)
      const result = { job_id: randomUUID(), provider, model: providers[provider].model, status:'pending' }
      const job = { id:request_id, hash, result }
      jobs.set(result.job_id, job)
      send(202, result)
      void run(job, task)
    } catch {
      if (!res.headersSent) send(400, {error:'bad_request'})
    }
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  makeServer(process.env).listen(8787, '127.0.0.1', () => console.log('Listening on 127.0.0.1:8787'))
}
