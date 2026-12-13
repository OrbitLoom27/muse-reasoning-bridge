import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Sign in with ChatGPT using only a temporary home, loopback and mock OpenAI', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'muse-auth-'));
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });
  const { login, accessToken } = await import('../chatgpt.mjs?test');
  const file = join(home, '.muse-reasoning-bridge', 'chatgpt.json');
  const read = async () => JSON.parse(await readFile(file, 'utf8'));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256' };
  const issuer = 'https://auth.openai.com';
  const client = 'oaiapp_fixture';
  const scope = 'offline_access resource.invoke chatgpt.tokens.use.direct';
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
  const browser = globalThis.fetch;
  let params, failure, refreshes = 0, exchanges = 0;

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === issuer + '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    assert.equal(url, issuer + '/api/accounts/oauth/token');
    const form = options.body;
    assert.equal(options.method, 'POST');
    assert.equal(form.get('resource'), 'https://api.openai.com/v1');
    assert.equal(form.get('client_id'), client);
    if (form.get('grant_type') === 'refresh_token') {
      refreshes++;
      assert.equal(form.get('refresh_token'), 'old-refresh');
      assert.equal(form.has('scope'), false);
      if (failure === 'upstream') throw new Error('untrusted-upstream-message');
      return Response.json({
        token_type: 'Bearer', expires_in: 3600, access_token: 'fresh', refresh_token: 'rotated',
      });
    }
    exchanges++;
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('redirect_uri'), params.get('redirect_uri'));
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'),
      params.get('code_challenge'));
    if (failure === 'expired') return Response.json({error:'invalid_grant'}, {status:400});
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuer, aud: client, sub: 'fixture', iat: now, exp: now + 600,
      nonce: failure === 'nonce' ? 'mismatch' : params.get('nonce'),
    };
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode(claims);
    const signature = sign('RSA-SHA256', Buffer.from(data), privateKey);
    if (failure === 'signature') signature[0] ^= 1;
    return Response.json({
      token_type: 'Bearer', expires_in: 30, access_token: 'original', refresh_token: 'old-refresh',
      scope: failure === 'scope' ? 'openid' : scope, id_token: data + '.' + signature.toString('base64url'),
    });
  });

  async function authorize(mode) {
    failure = mode;
    let show;
    const start = new Promise(resolve => { show = resolve; });
    const attempt = login(show);
    const local = await Promise.race([start, attempt]);
    assert.match(local, /^http:\/\/127\.0\.0\.1:1455\/[\w-]+$/);
    const redirect = await browser(local, { redirect: 'manual' });
    const url = new URL(redirect.headers.get('location'));
    assert.equal(url.origin + url.pathname, issuer + '/api/accounts/authorize');
    params = url.searchParams;
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.match(params.get('ext_agent_host_id'), /^urn:uuid:/);
    const callback = params.get('redirect_uri');
    assert.equal(callback, 'http://127.0.0.1:1455/auth/callback');
    assert.equal((await browser(callback + '?state=wrong')).status, 400);
    const result = new URLSearchParams({
      state: params.get('state'), code: 'sample', client_id: mode === 'client' ? 'different' : client,
    });
    const settled = mode ? assert.rejects(attempt) : attempt;
    await browser(callback + '?' + result);
    await settled;
  }

  await assert.rejects(accessToken(), /authorization unavailable/);
  await authorize('expired');
  assert.equal(params.get('client_id'), 'dynamic_agent_client');
  assert.equal((await read()).client_id, client);
  await assert.rejects(accessToken(), /authorization unavailable/);
  await authorize();
  assert.equal(params.get('client_id'), client);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const first = await read();
  await authorize('client');
  assert.equal(exchanges, 2);
  assert.equal(params.get('client_id'), client);
  assert.equal(params.get('ext_agent_host_id'), first.ext_agent_host_id);
  assert.equal(params.has('agent_name_hint'), false);
  for (const failure of ['nonce', 'signature', 'scope']) {
    await authorize(failure);
    assert.deepEqual(await read(), first);
  }
  failure = 'upstream';
  await assert.rejects(accessToken(), error => !error.message.includes('untrusted-upstream-message'));
  assert.deepEqual(await read(), first);
  failure = undefined;
  assert.deepEqual(await Promise.all([accessToken(), accessToken(), accessToken()]), ['fresh', 'fresh', 'fresh']);
  assert.equal((await read()).refresh_token, 'rotated');
  assert.equal(await accessToken(), 'fresh');
  assert.equal(refreshes, 2);
  await chmod(file, 0o644);
  await assert.rejects(accessToken(), /authorization unavailable/);
});
