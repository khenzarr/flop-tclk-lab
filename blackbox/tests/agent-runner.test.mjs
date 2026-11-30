import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentGateway, TESTNET_GATEWAY, TESTNET_GENESIS } from '../agent/gateway.mjs';
import { AgentService } from '../agent/service.mjs';

const ACCESS = 'test-only-access-not-a-production-credential';
const MODEL = 'test-model';
const completion = { model: MODEL, choices: [{ message: { content: 'Isolated test output only.' } }] };
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
};
const receiptFor = (run, changes = {}) => ({ request_id: run.requestId, correlation_id: run.id, model: run.model,
  reserved_spend: Number(run.maxCostFlop), settled_spend: null, settled_spend_raw: null, terminal_event: null,
  channel_id: null, created_at: 1796032800000, state: 'reserved', response_status: null, ...changes });

async function harness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'blackbox-agent-test-'));
  const calls = { post: 0, receipt: 0 }; let now = Date.parse('2026-11-30T10:00:00.000Z');
  const gateway = {
    async validateAccess() {},
    async status() { return { ready: true, reason: 'READY', models: [{ id: MODEL, name: 'Test model' }] }; },
    async complete(key, run, signal) { calls.post += 1; assert.equal(key, ACCESS);
      return options.complete ? options.complete(run, signal) : completion; },
    async receipt(key, run) { calls.receipt += 1; assert.equal(key, ACCESS);
      return options.receipt ? options.receipt(run, calls.receipt) : receiptFor(run, { state: 'settled', settled_spend_raw: '1000000000000000' }); },
  };
  const service = new AgentService({ root, gateway, now: () => now, ...(Object.hasOwn(options, 'dailyLimitFlop') ? { dailyLimitFlop: options.dailyLimitFlop } : {}) });
  service.configure({ apiKey: ACCESS });
  return { root, service, gateway, calls, advance: value => { now += value; },
    restart: () => { const next = new AgentService({ root, gateway, now: () => now, ...(Object.hasOwn(options, 'dailyLimitFlop') ? { dailyLimitFlop: options.dailyLimitFlop } : {}) });
      next.configure({ apiKey: ACCESS }); return next; } };
}
const prepare = (h, changes = {}) => h.service.prepare({ requestId: randomUUID(), task: 'custom', input: 'Explain this change.', model: MODEL, maxCostFlop: '0.1', ...changes });
const cleanup = h => rm(h.root, { recursive: true, force: true });

test('Agent prepare persists the exact preview idempotently without any inference POST', async () => {
  const h = await harness();
  try {
    const requestId = randomUUID(); const first = await prepare(h, { requestId }); const duplicate = await prepare(h, { requestId });
    assert.equal(first.id, duplicate.id); assert.equal(first.status, 'PREPARED');
    assert.equal(h.calls.post, 0); assert.equal(h.calls.receipt, 0);
    const stored = await h.service.store.read(first.id);
    assert.equal(stored.body.messages[0].content, first.prompt);
    assert.match(first.prompt, /in English/); assert.match(first.prompt, /--- User input ---/);
    assert.equal(stored.body.model, MODEL); assert.equal(stored.body.max_cost_flop, 0.1);
    assert.equal(stored.body.stream, false); assert.equal(stored.requestId, requestId);
    assert.equal(stored.genesisHash, TESTNET_GENESIS); assert.equal(stored.gateway, TESTNET_GATEWAY);
    await assert.rejects(() => prepare(h, { requestId, input: 'A different task' }), /TASK_ID_CONFLICT/);
    assert.equal((await h.service.store.list()).length, 1);
  } finally { await cleanup(h); }
});

test('Agent duplicate Run submits once and preserves the original Stop controller', async () => {
  const started = deferred(); let activeSignal;
  const h = await harness({ complete: (_run, signal) => {
    activeSignal = signal; started.resolve();
    return new Promise((_accept, reject) => signal.addEventListener('abort', () => reject(new Error('test abort')), { once: true }));
  }, receipt: () => { throw new Error('test receipt unavailable'); } });
  try {
    const prepared = await prepare(h); const running = h.service.run({ id: prepared.id }); await started.promise;
    await assert.rejects(() => h.service.run({ id: prepared.id }), /RUN_ALREADY_ATTEMPTED/);
    assert.deepEqual(h.service.configure({ apiKey: 'replacement-test-access' }), { credentialConfigured: true });
    h.service.configure({ apiKey: ACCESS });
    await h.service.stop({ id: prepared.id }); assert.equal(activeSignal.aborted, true);
    const result = await running;
    assert.equal(result.status, 'UNKNOWN'); assert.equal(result.postCalls, 1); assert.equal(result.automaticRetries, 0);
    assert.equal(h.calls.post, 1); assert.equal((await h.service.status()).spendingFrozen, false);
    assert.equal((await h.service.status()).pendingPayments, 1);
  } finally { await cleanup(h); }
});

test('an explicitly configured finite daily cap still rejects invalid costs and counts prior attempts', async () => {
  const h = await harness({ dailyLimitFlop: '1', receipt: run => receiptFor(run, { state: 'released' }) });
  try {
    for (const maxCostFlop of ['0', '-1', '1e-3', '0.0000001', '1.1', ' 0.1', '01', 0.1]) {
      await assert.rejects(() => prepare(h, { maxCostFlop }), /BUDGET_INVALID/);
    }
    const first = await prepare(h, { maxCostFlop: '0.6' }); await h.service.run({ id: first.id });
    const second = await prepare(h, { maxCostFlop: '0.5' });
    await assert.rejects(() => h.service.run({ id: second.id }), /DAILY_BUDGET_REACHED/);
    assert.equal(h.calls.post, 1);
    const stored = await h.service.store.read(first.id);
    assert.equal(stored.receiptStatus, 'released'); assert.equal(stored.receipt.settled_spend_raw, null);
  } finally { await cleanup(h); }
});

test('default Agent has no daily cap across multiple approved runs or restart and retains exact per-run budgets', async () => {
  const h = await harness();
  try {
    assert.equal((await h.service.status()).dailyLimitFlop, null);
    const first = await prepare(h, { maxCostFlop: '3.5' });
    assert.equal(h.calls.post, 0); assert.equal(first.maxCostFlop, '3.5');
    await h.service.run({ id: first.id });
    h.service = h.restart();
    const second = await prepare(h, { maxCostFlop: '7' });
    assert.equal(h.calls.post, 1); await h.service.run({ id: second.id });
    assert.equal(h.calls.post, 2); assert.equal((await h.service.status()).dailyLimitFlop, null);
    assert.equal((await h.service.store.read(first.id)).body.max_cost_flop, 3.5);
    assert.equal((await h.service.store.read(second.id)).body.max_cost_flop, 7);
    await assert.rejects(h.service.run({ id: first.id }), /RUN_ALREADY_ATTEMPTED/);
    assert.equal(h.calls.post, 2);
    for (const maxCostFlop of ['0', '-1', '1e3', '0.0000001', '9007199254740993', 7]) {
      await assert.rejects(prepare(h, { maxCostFlop }), /BUDGET_INVALID/);
    }
    assert.equal(h.calls.post, 2);
  } finally { await cleanup(h); }
});

test('Agent uncertain outcomes survive restart without blocking an independent run or replaying the old one', async () => {
  const h = await harness({ complete: () => { throw new Error('test lost response'); }, receipt: () => { throw new Error('test not found'); } });
  try {
    const first = await prepare(h); const result = await h.service.run({ id: first.id });
    assert.equal(result.status, 'UNKNOWN'); assert.equal(h.calls.post, 1);
    h.service = h.restart();
    const original = await readFile(join(h.root, 'agent', `${first.id}.json`), 'utf8');
    assert.equal((await h.service.status()).spendingFrozen, false);
    assert.equal((await h.service.status()).pendingPayments, 1);
    const next = await prepare(h); assert.notEqual(next.id, first.id); await h.service.run({ id: next.id });
    assert.equal(await readFile(join(h.root, 'agent', `${first.id}.json`), 'utf8'), original);
    await assert.rejects(() => h.service.run({ id: first.id }), /RUN_ALREADY_ATTEMPTED/);
    assert.equal(h.calls.post, 2); assert.equal((await h.service.status()).pendingPayments, 2);
  } finally { await cleanup(h); }
});

test('Agent a mismatched receipt cannot resolve the original uncertain paid work', async () => {
  let mismatch = false;
  const h = await harness({ complete: () => { throw new Error('test lost response'); }, receipt: run => {
    if (!mismatch) throw new Error('test unavailable');
    return receiptFor(run, { state: 'settled', request_id: 'another-request', settled_spend_raw: '1' });
  } });
  try {
    const first = await prepare(h); await h.service.run({ id: first.id }); mismatch = true;
    await assert.rejects(() => h.service.reconcile({ id: first.id }), /RECEIPT_BINDING_MISMATCH/);
    assert.equal((await h.service.store.read(first.id)).status, 'UNKNOWN');
    assert.equal((await h.service.status()).spendingFrozen, false); assert.equal((await h.service.status()).pendingPayments, 1); assert.equal(h.calls.post, 1);
  } finally { await cleanup(h); }
});

test('Agent a delayed unresolved receipt cannot overwrite output or newer terminal evidence', async () => {
  const started = deferred(); const finish = deferred(); const earlyStarted = deferred(); const earlyReceipt = deferred();
  const h = await harness({ complete: async () => { started.resolve(); await finish.promise; return completion; },
    receipt: (run, call) => {
      if (call === 1) { earlyStarted.resolve(); return earlyReceipt.promise; }
      return receiptFor(run, { state: 'settled', settled_spend_raw: '1000000000000000', terminal_event: 'test-finalized:0' });
    } });
  try {
    const first = await prepare(h); const running = h.service.run({ id: first.id }); await started.promise;
    const early = h.service.reconcile({ id: first.id }); await earlyStarted.promise;
    finish.resolve(); const completed = await running;
    assert.equal(completed.output, completion.choices[0].message.content); assert.equal(completed.receiptStatus, 'settled');
    earlyReceipt.resolve(receiptFor(await h.service.store.read(first.id)));
    await early;
    const final = await h.service.store.read(first.id);
    assert.equal(final.output, completion.choices[0].message.content); assert.equal(final.receiptStatus, 'settled');
    assert.equal(final.receipt.terminal_event, 'test-finalized:0'); assert.equal(final.status, 'OUTPUT_RECEIVED');
    assert.equal(h.calls.post, 1);
  } finally { finish.resolve(); earlyReceipt.resolve({}); await cleanup(h); }
});

test('Agent credentials stay out of returned views and durable records', async () => {
  const h = await harness();
  try {
    assert.deepEqual(h.service.configure({ apiKey: ACCESS }), { credentialConfigured: true });
    const first = await prepare(h); const result = await h.service.run({ id: first.id }); const status = await h.service.status();
    for (const value of [first, result, status]) {
      assert.doesNotMatch(JSON.stringify(value), new RegExp(ACCESS));
      assert.equal(Object.hasOwn(value, 'credentialHash'), false); assert.equal(Object.hasOwn(value, 'body'), false);
    }
    const storedText = await readFile(h.service.store.path(first.id), 'utf8');
    assert.doesNotMatch(storedText, new RegExp(ACCESS));
    assert.equal(result.rewardStatus, 'NOT_VERIFIED'); assert.equal(result.settlementVerification, 'NOT_CHAIN_VERIFIED');
  } finally { await cleanup(h); }
});

test('Agent canceling an unsubmitted preview and failed gateway readiness both produce zero POSTs', async () => {
  const h = await harness();
  try {
    const first = await prepare(h); assert.equal((await h.service.stop({ id: first.id })).status, 'CANCELED');
    await assert.rejects(() => h.service.run({ id: first.id }), /RUN_ALREADY_ATTEMPTED/);
    const second = await prepare(h);
    h.gateway.status = async () => ({ ready: false, reason: 'NETWORK_IDENTITY_UNVERIFIED', models: [] });
    await assert.rejects(() => h.service.run({ id: second.id }), /NETWORK_IDENTITY_UNVERIFIED/);
    assert.equal(h.calls.post, 0);
  } finally { await cleanup(h); }
});

test('Agent gateway refuses a healthy-looking wrong genesis and does not query models', async () => {
  const calls = [];
  const gateway = new AgentGateway({ fetcher: async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ status: 'ok', connected: true, syncing: false,
      network: { network: 'testnet', expected_genesis_hash: TESTNET_GENESIS, observed_genesis_hash: `0x${'0'.repeat(64)}` },
      dependencies: Object.fromEntries(['backing_service', 'catalog', 'settlement', 'storage'].map(name => [name, { ok: true }])) }),
    { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const status = await gateway.status();
  assert.equal(status.ready, false); assert.equal(status.reason, 'NETWORK_IDENTITY_UNVERIFIED'); assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${TESTNET_GATEWAY}/health`); assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'error'); assert.equal(calls[0].options.credentials, 'omit');
});

test('Agent access preflight refuses expired, insufficient and out-of-scope keys using GET only', async () => {
  const requests = []; let response = { credential: 'owner', remaining_quota: 1, expires_at: null };
  const gateway = new AgentGateway({ fetcher: async (url, options) => {
    requests.push({ url, method: options.method }); return new Response(JSON.stringify(response), { status: 200 });
  } });
  const run = { model: MODEL, body: { max_cost_flop: 0.1 } };
  await gateway.validateAccess(ACCESS, run);
  response = { ...response, expires_at: 1 }; await assert.rejects(() => gateway.validateAccess(ACCESS, run), /ACCESS_EXPIRED/);
  response = { credential: 'owner', remaining_quota: 0.01, expires_at: null }; await assert.rejects(() => gateway.validateAccess(ACCESS, run), /ACCESS_QUOTA_LOW/);
  response = { credential: 'ephemeral', remaining_quota: 1, expires_at: Date.now() + 60000, scope: {} };
  await assert.rejects(() => gateway.validateAccess(ACCESS, run), /ACCESS_SCOPE_REFUSED/);
  assert.equal(requests.length, 4); assert.ok(requests.every(item => item.method === 'GET' && item.url === `${TESTNET_GATEWAY}/v1/keys/me`));
});

test('Agent invalid access is refused before spending or sending and can be corrected in the same preview', async () => {
  const h = await harness();
  try {
    const run = await prepare(h); h.gateway.validateAccess = async () => { throw new Error('ACCESS_KEY_REFUSED'); };
    await assert.rejects(() => h.service.run({ id: run.id }), /ACCESS_KEY_REFUSED/);
    assert.equal((await h.service.store.read(run.id)).status, 'PREPARED'); assert.equal(h.calls.post, 0);
  } finally { await cleanup(h); }
});
