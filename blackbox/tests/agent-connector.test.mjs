import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { request as httpRequest } from 'node:http';
import { createConnector, CONNECTOR_HOST } from '../hub/connector.mjs';
import { AgentGateway, TESTNET_GATEWAY } from '../agent/gateway.mjs';
import { agentLaunchUrl } from '../agent/start.mjs';
import { createAgentConnector } from '../agent/http.mjs';

test('Agent UI and local APIs reuse pairing and reject remote origins and rebinding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-connector-test-')); let configured = 0;
  const agentService = { async status() { return { network: 'FLOP Testnet', phase: 'UNSCORED', runs: [] }; },
    configure() { configured += 1; return { credentialConfigured: true }; } };
  const connector = await createConnector({ root, port: 0, mode: 'simulated', agentService });
  const server = connector.createServer(); await new Promise(resolve => server.listen(0, CONNECTOR_HOST, resolve));
  const base = `http://${CONNECTOR_HOST}:${server.address().port}`;
  try {
    const page = await fetch(`${base}/agent`);
    assert.equal(page.status, 200); assert.match(await page.text(), /BLACKBOX.*AGENT/);
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.equal((await fetch(`${base}/agent-assets/agent-app.js`)).status, 200);
    const guide = await fetch(`${base}/agent-guide`);
    assert.equal(guide.status, 200); assert.match(await guide.text(), /Choose an existing gateway key or your FLOP Testnet wallet/);
    const fullGuide = await fetch(`${base}/agent-guide.md`);
    assert.equal(fullGuide.status, 200); assert.match(await fullGuide.text(), /step-by-step guide/);
    const post = headers => fetch(`${base}/agent/api/configure`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ apiKey: 'fixture-only-key' }) });
    const authorization = `Bearer ${connector.pairing.record.token}`;
    assert.equal((await post({ origin: base })).status, 401);
    assert.equal((await post({ origin: 'https://tclk-blackbox.vercel.app', authorization })).status, 403);
    assert.equal((await post({ origin: 'https://attacker.example', authorization })).status, 403);
    assert.equal((await post({ authorization })).status, 403);
    const rebound = await new Promise((resolve, reject) => {
      const request = httpRequest(`${base}/agent/api/configure`, { method: 'POST', headers: { origin: base, authorization, host: 'attacker.example' } }, response => {
        response.resume(); response.on('end', () => resolve(response.statusCode));
      }); request.on('error', reject); request.end('{}');
    });
    assert.equal(rebound, 403);
    assert.equal(configured, 0);
    const accepted = await post({ origin: base, authorization }); assert.equal(accepted.status, 200); assert.equal(configured, 1);
    agentService.status = () => { throw new Error('secret fixture-key /private/path'); };
    const error = await fetch(`${base}/agent/api/status`, { method: 'POST', headers: { origin: base, authorization }, body: '{}' });
    assert.deepEqual(await error.json(), { category: 'AGENT_ERROR', code: 'RUNNER_REFUSED' });
    assert.equal((await fetch(`${base}/agent/api/status`, { headers: { origin: base, authorization } })).status, 405);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); }
});

test('every wallet route requires local pairing and preserves safe wallet error classification', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-wallet-http-test-')); const called = [];
  const actions = ['walletConnect', 'walletDisconnect', 'walletPrepare', 'walletRun', 'walletProgress', 'walletSign', 'walletCancel', 'walletReconcile'];
  const agentService = Object.fromEntries(actions.map(action => [action, async () => { called.push(action); return { action }; }]));
  const connector = await createAgentConnector({ root, port: 0, agentService });
  const server = connector.createServer(); await new Promise(resolve => server.listen(0, CONNECTOR_HOST, resolve));
  const base = `http://${CONNECTOR_HOST}:${server.address().port}`;
  const authorization = `Bearer ${connector.pairing.record.token}`;
  const post = (action, headers = {}) => fetch(`${base}/agent/api/${action}`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  try {
    for (const action of actions) {
      assert.equal((await post(action, { origin: base })).status, 401);
      assert.equal((await post(action, { origin: 'https://attacker.example', authorization })).status, 403);
      assert.equal((await post(action, { authorization })).status, 403);
    }
    assert.deepEqual(called, []);
    for (const action of actions) {
      assert.deepEqual(await (await post(action, { origin: base, authorization })).json(), { action });
    }
    assert.deepEqual(called, actions);
    for (let read = 0; read < 130; read++) {
      assert.equal((await post('walletProgress', { origin: base, authorization })).status, 200);
    }
    agentService.walletPrepare = () => { throw new Error('WALLET_RUNTIME_UNSUPPORTED'); };
    assert.deepEqual(await (await post('walletPrepare', { origin: base, authorization })).json(),
      { category: 'WALLET_ERROR', code: 'WALLET_RUNTIME_UNSUPPORTED' });
    agentService.walletPrepare = () => { throw Object.assign(new Error('WALLET_ESCROW_TOO_LOW'),
      { minimumEscrowRaw: '1200', privateIntent: 'fixture-secret' }); };
    assert.deepEqual(await (await post('walletPrepare', { origin: base, authorization })).json(),
      { category: 'WALLET_ERROR', code: 'WALLET_ESCROW_TOO_LOW', minimumEscrowRaw: '1200' });
    agentService.walletPrepare = () => { throw Object.assign(new Error('WALLET_ESCROW_TOO_LOW'),
      { minimumEscrowRaw: 'fixture-secret /private/path' }); };
    assert.deepEqual(await (await post('walletPrepare', { origin: base, authorization })).json(),
      { category: 'WALLET_ERROR', code: 'WALLET_ESCROW_TOO_LOW' });
    agentService.walletPrepare = () => { throw Object.assign(new Error('WALLET_FEE_ALLOWANCE_EXCEEDED'),
      { feeEstimateRaw: '12345678912345678', minimumEscrowRaw: '999', privateIntent: 'fixture-secret' }); };
    assert.deepEqual(await (await post('walletPrepare', { origin: base, authorization })).json(),
      { category: 'WALLET_ERROR', code: 'WALLET_FEE_ALLOWANCE_EXCEEDED', feeEstimateRaw: '12345678912345678' });
    for (const estimate of [101, '0', '01', '-1', '1e18', '9'.repeat(41), 'fixture-secret /private/path']) {
      agentService.walletPrepare = () => { throw Object.assign(new Error('WALLET_FEE_ALLOWANCE_EXCEEDED'), { feeEstimateRaw: estimate }); };
      assert.deepEqual(await (await post('walletPrepare', { origin: base, authorization })).json(),
        { category: 'WALLET_ERROR', code: 'WALLET_FEE_ALLOWANCE_EXCEEDED' });
    }
    agentService.walletPrepare = () => { throw Object.assign(new Error('WALLET_MODEL_UNAVAILABLE'), { feeEstimateRaw: '101' }); };
    assert.deepEqual(await (await post('walletPrepare', { origin: base, authorization })).json(),
      { category: 'WALLET_ERROR', code: 'WALLET_MODEL_UNAVAILABLE' });
    agentService.walletSign = () => { throw new Error('fixture-secret /private/path'); };
    assert.deepEqual(await (await post('walletSign', { origin: base, authorization })).json(),
      { category: 'WALLET_ERROR', code: 'WALLET_REQUEST_REFUSED' });
    agentService.walletPrepare = () => { throw Object.assign(new Error('WALLET_MINER_HTTP_REFUSED'),
      { minerPhase: 'open', minerHttpStatus: 409, responseBody: 'PRIVATE_RESPONSE' }); };
    assert.deepEqual(await (await post('walletPrepare', { origin: base, authorization })).json(),
      { category: 'WALLET_ERROR', code: 'WALLET_MINER_HTTP_REFUSED', minerPhase: 'open', minerHttpStatus: 409 });
    assert.equal((await post('walletBurnArbitraryNonce', { origin: base, authorization })).status, 404);
    assert.equal((await fetch(`${base}/agent-assets/agent-wallet.js`)).status, 200);
    const guide = await fetch(`${base}/agent-wallet-guide.md`);
    assert.equal(guide.status, 200); assert.match(await guide.text(), /wallet/i);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); }
});

test('official client sends exactly one bounded paid request and uses GET-only bound receipt lookup', async () => {
  const calls = []; const credential = 'test-only-gateway-access';
  const run = { id: 'agent-test-correlation', requestId: 'test-request-1', model: 'test-model',
    body: { model: 'test-model', messages: [{ role: 'user', content: 'A useful fixture task' }], max_tokens: 100,
      max_cost_flop: 0.01, max_wait_ms: 30000, stream: false } };
  const gateway = new AgentGateway({ fetcher: async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit');
    if (options.method === 'POST') return new Response(JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion', created: 1796000000, model: run.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'A useful fixture result' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200 });
    return new Response(JSON.stringify({ request_id: run.requestId, correlation_id: run.id, model: run.model,
      reserved_spend: 0.01, settled_spend: null, settled_spend_raw: null, terminal_event: null, channel_id: null,
      created_at: 1796000000000, state: 'reserved', response_status: 200 }), { status: 200 });
  } });
  const completion = await gateway.complete(credential, run, AbortSignal.timeout(1000));
  assert.equal(completion.choices[0].message.content, 'A useful fixture result');
  assert.equal(calls.length, 1); assert.equal(calls[0].url, `${TESTNET_GATEWAY}/v1/chat/completions`);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${credential}`);
  assert.equal(calls[0].options.headers['Idempotency-Key'], run.requestId);
  assert.equal(calls[0].options.headers['X-Correlation-ID'], run.id);
  assert.equal(calls[0].options.headers['X-Request-ID'], undefined);
  assert.deepEqual(JSON.parse(calls[0].options.body), run.body);
  assert.equal((await gateway.receipt(credential, run)).state, 'reserved');
  assert.equal(calls[1].options.method, 'GET');
  assert.equal(calls[1].url, `${TESTNET_GATEWAY}/v1/keys/me/receipts/${run.requestId}`);
  await assert.rejects(() => gateway.fetcher('https://attacker.example', { method: 'GET' }), /GATEWAY_ORIGIN_REFUSED/);
  assert.equal(calls.length, 2);
});

test('launch handoff uses only the trusted local origin and is never placed in query parameters', () => {
  const url = new URL(agentLaunchUrl({ connectorUrl: 'http://127.0.0.1:8787', token: 'fixture-token', expiresAt: '2099-01-01' }));
  assert.equal(url.origin, 'http://127.0.0.1:8787'); assert.equal(url.pathname, '/agent'); assert.equal(url.search, '');
  assert.equal(new URLSearchParams(url.hash.slice(1)).get('token'), 'fixture-token');
  assert.throws(() => agentLaunchUrl({ connectorUrl: 'https://attacker.example' }), /LOCAL_AGENT_ORIGIN_REQUIRED/);
});

test('standalone local Agent serves the same authenticated API without starting legacy signing or deal services', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-standalone-test-'));
  const connector = await createAgentConnector({ root, port: 0, agentService: { async status() { return { phase: 'UNSCORED' }; } } });
  const server = connector.createServer(); await new Promise(resolve => server.listen(0, CONNECTOR_HOST, resolve));
  const base = `http://${CONNECTOR_HOST}:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/agent`)).status, 200);
    const status = await fetch(`${base}/agent/api/status`, { method: 'POST', headers: { origin: base,
      authorization: `Bearer ${connector.pairing.record.token}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(status.status, 200); assert.deepEqual(await status.json(), { phase: 'UNSCORED' });
    assert.equal((await fetch(`${base}/identity`, { headers: { origin: base,
      authorization: `Bearer ${connector.pairing.record.token}` } })).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); }
});
