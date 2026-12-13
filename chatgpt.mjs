// Single-user, single-process Sign in with ChatGPT client for a personal Unix host.
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const callback = 'http://127.0.0.1:1455/auth/callback';
const permission = 'chatgpt.tokens.use.direct';
const dir = join(homedir(), '.muse-reasoning-bridge');
const file = join(dir, 'chatgpt.json');
const random = () => randomBytes(32).toString('base64url');
const nonempty = value => typeof value === 'string' && !!value.trim();

function check(ok) {
  if (!ok) throw new Error('ChatGPT authorization unavailable');
}

async function load() {
  check(process.platform !== 'win32');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const folder = await lstat(dir);
  check(folder.isDirectory() && folder.uid === process.getuid() && !(folder.mode & 0o077));
  const info = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return null;
  check(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077));
  const data = JSON.parse(await readFile(file, 'utf8'));
  check(nonempty(data.ext_agent_host_id));
  return data;
}

async function save(data) {
  const temp = join(dir, random());
  await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
}

async function request(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
  check(response.ok);
  return response.json();
}

function exchange(fields) {
  return request(issuer + '/api/accounts/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ resource, ...fields }),
  });
}

async function validateIdentity(jwt, client, nonce) {
  const parts = jwt.split('.');
  check(parts.length === 3 && parts.every(part => /^[A-Za-z0-9_-]+$/.test(part)));
  const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  const header = decode(parts[0]);
  check(header.alg === 'RS256' && nonempty(header.kid) && !header.crit);
  const { keys } = await request(issuer + '/.well-known/jwks.json');
  const matches = keys.filter(key => key.kid === header.kid);
  const [key] = matches;
  check(matches.length === 1 && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256')
    && (!key.use || key.use === 'sig'));
  check(verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]),
    createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2], 'base64url')));
  const claims = decode(parts[1]);
  const now = Date.now() / 1000;
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  check(claims.iss === issuer && audience.includes(client) && claims.nonce === nonce
    && (audience.length === 1 && claims.azp === undefined || claims.azp === client)
    && Number.isFinite(claims.exp) && claims.exp > now && nonempty(claims.sub)
    && Number.isFinite(claims.iat) && claims.iat <= now + 30
    && (claims.nbf === undefined || Number.isFinite(claims.nbf) && claims.nbf <= now + 30));
  return claims.sub;
}

async function persist(session, tokens) {
  const scope = tokens.scope === undefined ? session.scope : tokens.scope;
  const refresh = tokens.refresh_token ?? session.refresh_token;
  check(scope?.split(/\s+/).includes(permission) && nonempty(tokens.access_token)
    && nonempty(refresh) && tokens.token_type?.toLowerCase() === 'bearer'
    && Number.isFinite(tokens.expires_in) && tokens.expires_in > 0);
  await save({
    ...session, scope, access_token: tokens.access_token, refresh_token: refresh,
    expires_at: Date.now() + tokens.expires_in * 1000,
  });
  return tokens.access_token;
}

// The terminal only displays a short-lived loopback URL. A retained ID token
// may be in the redirect to OpenAI, never in terminal output or callback logs.
async function authorize(params, show) {
  const start = '/' + random();
  const server = createServer();
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Login timed out')), 300000);
      server.on('error', reject);
      server.on('request', (req, res) => {
        res.setHeader('Connection', 'close');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:1455') {
          return res.writeHead(400).end();
        }
        if (req.url === start) {
          return res.writeHead(302, { Location: issuer + '/api/accounts/authorize?' + params }).end();
        }
        if (!req.url.startsWith('/auth/callback?')) return res.writeHead(404).end();
        const result = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
        if (result.get('state') !== params.get('state') || result.getAll('state').length !== 1) {
          return res.writeHead(400).end();
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('请返回终端查看授权结果。');
        resolve(result);
      });
      server.listen(1455, '127.0.0.1', () => show('http://127.0.0.1:1455' + start));
    });
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

export async function login(show = console.log) {
  let session = await load();
  if (!session) {
    session = { ext_agent_host_id: 'urn:uuid:' + randomUUID() };
    await save(session);
  }
  const verifier = random();
  const params = new URLSearchParams({
    client_id: session.client_id ?? 'dynamic_agent_client',
    ext_agent_host_id: session.ext_agent_host_id,
    response_type: 'code', redirect_uri: callback, resource,
    scope: 'openid profile email offline_access resource.invoke ' + permission,
    state: random(), nonce: random(), code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  if (!session.client_id) params.set('agent_name_hint', 'Muse Reasoning Bridge');
  else if (session.id_token) params.set('id_token_hint', session.id_token);

  const result = await authorize(params, show);
  const client = result.get('client_id') ?? session.client_id;
  const code = result.get('code');
  check(!result.has('error') && nonempty(code) && result.getAll('code').length === 1
    && result.getAll('client_id').length <= 1 && nonempty(client) && client !== 'dynamic_agent_client'
    && (!session.client_id || client === session.client_id));
  // Reuse the issued registration even if token exchange fails or the code expires.
  if (!session.client_id) await save({ ...session, client_id: client });
  const tokens = await exchange({
    grant_type: 'authorization_code', client_id: client, code,
    code_verifier: verifier, redirect_uri: callback,
  });
  const subject = await validateIdentity(tokens.id_token, client, params.get('nonce'));
  check(!session.subject || session.subject === subject);
  await persist({
    ext_agent_host_id: session.ext_agent_host_id, client_id: client, subject, id_token: tokens.id_token,
  }, tokens);
}

async function currentToken() {
  const session = await load();
  check(nonempty(session?.client_id) && nonempty(session.subject) && nonempty(session.refresh_token)
    && session.scope.split(/\s+/).includes(permission));
  if (session.expires_at > Date.now() + 60000 && nonempty(session.access_token)) return session.access_token;
  const tokens = await exchange({
    grant_type: 'refresh_token', client_id: session.client_id, refresh_token: session.refresh_token,
  });
  return persist(session, tokens);
}

let pending;
export async function accessToken() {
  pending ??= currentToken().catch(() => {
    throw new Error('ChatGPT authorization unavailable. Run node chatgpt.mjs login.');
  }).finally(() => { pending = undefined; });
  return pending;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'login') {
      console.log('Continue with ChatGPT · 请在 5 分钟内打开下方地址，确认授权使用 ChatGPT 订阅额度。');
      await login();
      console.log('ChatGPT 授权成功。');
    } else if (process.argv[2] === 'models') {
      const { models } = await request(resource + '/models', {
        headers: { Authorization: 'Bearer ' + await accessToken() },
      });
      for (const model of models) {
        if (model.visibility === 'list' && /^[\w.-]+$/.test(model.slug)) {
          console.log(model.slug, JSON.stringify(model.display_name));
        }
      }
    } else {
      console.error('Usage: node chatgpt.mjs login|models');
      process.exitCode = 2;
    }
  } catch {
    console.error('ChatGPT 操作失败。请检查登录授权、网络、目录权限及回环端口 1455。');
    process.exitCode = 1;
  }
}
