import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentService } from '../agent/service.mjs';
import { classifyWalletFailure, WalletService, walletView } from '../agent/wallet-service.mjs';
import { TESTNET_GENESIS } from '../agent/gateway.mjs';

const address = `5${'A'.repeat(47)}`; const miner = `5${'B'.repeat(47)}`;
const endpoint = 'https://miner.example'; const signature = `0x${'11'.repeat(65)}`;
const digest = text => createHash('sha256').update(text).digest('hex');
const later = () => new Promise(resolve => setImmediate(resolve));
async function until(action, predicate) { let value; for (let i = 0; i < 300; i++) { value = await action(); if (predicate(value)) return value; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error(`Fixture state did not arrive: ${JSON.stringify(value)}`); }
const draft = changes => ({ requestId: randomUUID(), task: 'custom', input: 'Explain a public test change.', model: 'fixture/model',
  maxCostFlop: '0.1', feeAllowanceFlop: '0.01', miner, endpoint, ...changes });

async function harness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wallet-service-fixture-')); const calls = { prepare: 0, signature: 0, chain: 0, post: 0, reconcile: 0, dispose: 0 };
  let now = Date.parse('2026-11-30T08:00:00Z'); let lastPlan;
  const adapter = {
    async account(account) { if (options.account) return options.account(account); return { address: account, freeRaw: '1000000000000000000', spendableRaw: '1000000000000000000', finalizedBlock: '123', genesisHash: TESTNET_GENESIS, specVersion: 1014040 }; },
    async prepare(value, hooks) {
      calls.prepare++;
      const intent = { sessionSeed: `0x${'a1'.repeat(32)}`, agent: value.address, miner, channelId: `0x${'c1'.repeat(32)}`, nonce: '9007199254740999' };
      await hooks.saveIntent(intent);
      const plan = { agentAddress: value.address, miner, endpoint, model: value.model, genesisHash: TESTNET_GENESIS, channelId: intent.channelId, nonce: intent.nonce,
        escrowRaw: value.maxCostRaw, feeAllowanceRaw: value.maxFeeRaw, feeEstimateRaw: '1', callHex: '0x010203', promptSha256: digest(value.prompt), specVersion: 1014040, ...options.plan };
      lastPlan = plan;
      if (options.prepared) await options.prepared();
      let disposed = false; let rejectWaiting;
      const waitForStop = () => new Promise((_resolve, reject) => {
        if (disposed) reject(new Error('WALLET_EXECUTION_STOPPED'));
        else rejectWaiting = reject;
      });
      return { plan, async execute() {
        if (options.executeError) throw options.executeError;
        await hooks.beforeWrite('wallet-sign'); calls.signature++;
        const signed = await hooks.signPayload({ address: value.address, genesisHash: TESTNET_GENESIS, method: plan.callHex, era: '0x8500', tip: '0x00', ...options.payload });
        assert.equal(signed.signature, signature);
        await hooks.beforeWrite('chain-submit', { txHash: `0x${'12'.repeat(32)}` }); calls.chain++;
        if (options.waitAfterChain) await waitForStop();
        if (options.failAfterChain) throw options.afterChainError ?? new Error('SECRET ambiguous network details');
        for (const path of ['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']) { await hooks.beforeWrite('miner-post', { path }); calls.post++; }
        await hooks.saveVerified({ output: '0x01' }, { agentReceiptSig: '0x02' }, options.verifiedReply);
        if (options.waitAfterVerify) await waitForStop();
        if (options.failAfterVerify) throw new Error('PRIVATE_LATE_SETTLEMENT_FAILURE');
        if (options.duplicatePost) await hooks.beforeWrite('miner-post', { path: '/session/turn' });
        return { reply: 'Fixture verified reply.', settlementVerification: 'FINALIZED_EXACT', observation: { kind: 'SETTLED', txHash: `0x${'d1'.repeat(32)}` } };
      }, async dispose() {
        if (disposed) return;
        disposed = true; calls.dispose++; rejectWaiting?.(new Error('WALLET_EXECUTION_STOPPED'));
        if (options.disposeError) throw new Error('Fixture cleanup failure');
      } };
    },
    async reconcile() { calls.reconcile++; return options.observation ?? { kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED' }; },
  };
  const gateway = { async status() { return { ready: true, reason: 'READY', models: [{ id: 'fixture/model' }] }; } };
  const service = new AgentService({ root, walletAdapter: adapter, gateway, now: () => now,
    ...(Object.hasOwn(options, 'dailyLimitFlop') ? { dailyLimitFlop: options.dailyLimitFlop } : {}) });
  const wallet = service.wallet; await wallet.connect({ address, source: 'talisman' });
  return { root, calls, adapter, service, wallet, advance: ms => { now += ms; }, get plan() { return lastPlan; },
    restart: () => new WalletService({ store: service.store, adapter, now: () => now,
      ...(Object.hasOwn(options, 'dailyLimitFlop') ? { dailyLimitFlop: options.dailyLimitFlop } : {}) }),
    async cleanup() { for (const request of wallet.signatures.values()) { clearTimeout(request.timer); request.reject(new Error('Fixture cleanup')); } await later(); await rm(root, { recursive: true, force: true }); } };
}
async function approve(h, run) {
  const starting = await h.wallet.run({ id: run.id, approvalHash: run.approvalHash }); assert.equal(starting.status, 'WALLET_RUNNING');
  const waiting = await until(() => h.wallet.progress({ id: run.id }), value => Boolean(value.pendingSignature));
  await h.wallet.sign({ id: run.id, requestId: waiting.pendingSignature.requestId, signature });
  return until(() => h.wallet.progress({ id: run.id }), value => ['COMPLETE', 'UNKNOWN', 'REJECTED'].includes(value.status));
}

test('wallet connection and idempotent exact preview perform zero signature, chain or miner writes', async () => {
  const h = await harness();
  try {
    const input = draft(); const one = await h.wallet.prepare(input); const two = await h.wallet.prepare(input);
    assert.equal(one.id, two.id); assert.equal(h.calls.prepare, 1); assert.equal(one.walletPlan.nonce, '9007199254740999');
    assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    const stored = await h.service.store.read(one.id); assert.ok(stored.privateIntent.sessionSeed);
    assert.doesNotMatch(JSON.stringify(one), /sessionSeed|privateIntent|privateClaim/);
    assert.doesNotMatch(JSON.stringify(await h.service.status()), /sessionSeed|privateIntent/);
    await assert.rejects(h.wallet.prepare({ ...input, input: 'Different' }), /TASK_ID_CONFLICT/);
  } finally { await h.cleanup(); }
});

test('known wallet codes survive bounded SDK cause and AggregateError wrappers without diagnostic leakage', () => {
  const cause = Object.assign(new Error('WALLET_ACCOUNT_NONCE_CHANGED'), { stack: 'PRIVATE_STACK', password: 'PRIVATE_PASSWORD' });
  const sdk = new Error('open submission outcome unknown (channel PRIVATE_CHANNEL)', { cause }); sdk.name = 'DirectSessionError';
  assert.deepEqual(classifyWalletFailure(sdk), { code: 'WALLET_ACCOUNT_NONCE_CHANGED' });
  const aggregate = new AggregateError([sdk, new Error('WALLET_AUTOMATIC_RECOVERY_REFUSED')], 'PRIVATE_AGGREGATE');
  assert.deepEqual(classifyWalletFailure(aggregate), { code: 'WALLET_ACCOUNT_NONCE_CHANGED' });
  assert.deepEqual(classifyWalletFailure(new Error('WALLET_EXECUTION_REFUSED', { cause })), { code: 'WALLET_ACCOUNT_NONCE_CHANGED' });
  const minimum = Object.assign(new Error('WALLET_ESCROW_TOO_LOW'), { minimumEscrowRaw: '1248759920605350000', privateState: 'PRIVATE_SEED' });
  assert.deepEqual(classifyWalletFailure(new Error('PRIVATE_OUTER', { cause: minimum })),
    { code: 'WALLET_ESCROW_TOO_LOW', minimumEscrowRaw: '1248759920605350000' });
  assert.doesNotMatch(JSON.stringify(classifyWalletFailure(aggregate)), /PRIVATE_/);
});

test('typed SDK acknowledgement timeout diagnostics outrank blocked recovery without exposing diagnostic data', () => {
  const diagnostics = { version: 1, failure: { stage: 'acknowledgement', code: 'ACK_TIMEOUT', privateState: 'PRIVATE_SEED' },
    recovery: { stage: 'expire_force_open', code: 'UNCLASSIFIED', outcome: 'unknown' }, privateState: 'PRIVATE_SESSION' };
  const sdk = Object.assign(new Error('PRIVATE_CHANNEL'), { name: 'DirectSessionError', diagnostics,
    cause: new AggregateError([new Error('PRIVATE_ACK'), new Error('WALLET_AUTOMATIC_RECOVERY_REFUSED')]) });
  assert.deepEqual(classifyWalletFailure(sdk), { code: 'WALLET_MINER_ACK_TIMEOUT' });
  assert.deepEqual(classifyWalletFailure(new Error('PRIVATE_OUTER', { cause: sdk })), { code: 'WALLET_MINER_ACK_TIMEOUT' });
  assert.doesNotMatch(JSON.stringify(classifyWalletFailure(sdk)), /PRIVATE_|diagnostics|recovery|failure/);
});

test('malformed, inherited and accessor SDK acknowledgement diagnostics are ignored without invoking getters', () => {
  const valid = () => ({ version: 1, failure: { stage: 'acknowledgement', code: 'ACK_TIMEOUT' },
    recovery: { stage: 'inspect_finalized', code: 'UNCLASSIFIED', outcome: 'unknown' } });
  const wrap = diagnostics => Object.assign(new Error('PRIVATE_WRAPPER'), { name: 'DirectSessionError', diagnostics,
    cause: new Error('WALLET_AUTOMATIC_RECOVERY_REFUSED') });
  for (const mutate of [value => { value.version = '1'; }, value => { value.failure.stage = 'session'; },
    value => { value.failure.code = 'ACK_TIMEOUT PRIVATE_SEED'; }, value => { value.recovery.stage = 'PRIVATE_STAGE'; },
    value => { value.recovery.code = 'PRIVATE_CODE'; }, value => { value.recovery.outcome = 'PRIVATE_OUTCOME'; },
    value => { delete value.recovery; }]) {
    const value = valid(); mutate(value);
    assert.deepEqual(classifyWalletFailure(wrap(value)), { code: 'WALLET_AUTOMATIC_RECOVERY_REFUSED' });
  }
  const inherited = wrap(valid()); delete inherited.diagnostics; Object.setPrototypeOf(inherited, { diagnostics: valid() });
  assert.deepEqual(classifyWalletFailure(inherited), { code: 'WALLET_AUTOMATIC_RECOVERY_REFUSED' });
  const unnamed = wrap(valid()); delete unnamed.name;
  assert.deepEqual(classifyWalletFailure(unnamed), { code: 'WALLET_AUTOMATIC_RECOVERY_REFUSED' });
  let touched = 0;
  for (const target of ['diagnostics', 'version', 'failure', 'failure-stage', 'recovery', 'recovery-code']) {
    const diagnostics = valid(); const error = wrap(diagnostics);
    const owner = target === 'diagnostics' ? error : target.startsWith('failure-') ? diagnostics.failure
      : target.startsWith('recovery-') ? diagnostics.recovery : diagnostics;
    const key = target.includes('-') ? target.split('-')[1] : target;
    Object.defineProperty(owner, key, { get() { touched++; throw new Error('PRIVATE_GETTER'); } });
    assert.deepEqual(classifyWalletFailure(error), { code: 'WALLET_AUTOMATIC_RECOVERY_REFUSED' });
  }
  assert.equal(touched, 0);
});

test('wallet connection reports the safe account-read cause instead of a generic extension refusal', async () => {
  const h = await harness();
  try {
    for (const [failure, code] of [[new Error('PRIVATE_RPC_UNREACHABLE'), 'WALLET_NETWORK_UNAVAILABLE'],
      [new Error('PRIVATE_WRAPPER', { cause: new Error('WALLET_READ_TIMEOUT') }), 'WALLET_READ_TIMEOUT']]) {
      h.adapter.account = async () => { throw failure; };
      await assert.rejects(h.wallet.connect({ address, source: 'talisman' }), error => { assert.equal(error.message, code); return true; });
    }
    assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    assert.doesNotMatch(JSON.stringify(await h.service.status()), /PRIVATE_RPC|PRIVATE_WRAPPER/);
  } finally { await h.cleanup(); }
});

test('distinct wallet previews coexist and a failed new run leaves the existing unknown run unchanged', async () => {
  const options = { failAfterChain: true }; const h = await harness(options);
  try {
    const old = await h.wallet.prepare(draft()); await approve(h, old);
    const original = JSON.stringify(await h.service.store.read(old.id));
    options.executeError = new Error('WALLET_MINER_NOT_READY');
    const [first, second] = await Promise.all([h.wallet.prepare(draft()), h.wallet.prepare(draft())]);
    assert.notEqual(first.id, second.id); assert.equal(first.status, 'PREPARED'); assert.equal(second.status, 'PREPARED');
    await h.wallet.run({ id: first.id, approvalHash: first.approvalHash });
    await until(() => h.wallet.progress({ id: first.id }), value => value.status === 'REJECTED');
    assert.equal((await h.service.store.read(second.id)).status, 'PREPARED');
    assert.equal(JSON.stringify(await h.service.store.read(old.id)), original);
    assert.equal(h.calls.signature, 1); assert.equal(h.calls.chain, 1); assert.equal(h.calls.post, 0);
    await h.wallet.cancel({ id: second.id });
  } finally { await h.cleanup(); }
});

test('classification terminates on cycles and ignores getters, unknown strings and over-deep causes', () => {
  let touched = 0; const cyclic = {}; Object.defineProperty(cyclic, 'cause', { value: cyclic });
  for (const name of ['message', 'code', 'errors', 'stack']) Object.defineProperty(cyclic, name, { get() { touched++; throw new Error('PRIVATE_GETTER'); } });
  assert.deepEqual(classifyWalletFailure(cyclic), { code: 'WALLET_EXECUTION_REFUSED' }); assert.equal(touched, 0);
  assert.deepEqual(classifyWalletFailure(new Error('PRIVATE_SECRET WALLET_FEE_ALLOWANCE_EXCEEDED')), { code: 'WALLET_EXECUTION_REFUSED' });
  let deep = new Error('WALLET_ACCOUNT_NONCE_CHANGED'); for (let i = 0; i < 8; i++) deep = new Error('PRIVATE_WRAPPER', { cause: deep });
  assert.deepEqual(classifyWalletFailure(deep, 'WALLET_RECOVERY_REQUIRED'), { code: 'WALLET_RECOVERY_REQUIRED' });
  const aggregate = new AggregateError(Array.from({ length: 100 }, () => new Error('PRIVATE_ARRAY')), 'PRIVATE_AGGREGATE');
  aggregate.errors[99] = new Error('WALLET_ACCOUNT_NONCE_CHANGED');
  assert.deepEqual(classifyWalletFailure(aggregate), { code: 'WALLET_EXECUTION_REFUSED' });
});

test('the primary miner error outranks blocked recovery and exposes only a valid phase and HTTP status', () => {
  const code = 'WALLET_MINER_HTTP_REFUSED'; const blocked = new Error('WALLET_AUTOMATIC_RECOVERY_REFUSED');
  const primary = Object.assign(new Error(code), { minerPhase: 'open', minerHttpStatus: 409, responseBody: 'PRIVATE_RESPONSE', auth: 'PRIVATE_AUTH' });
  const wrapped = new Error('PRIVATE_WRAPPER', { cause: new AggregateError([primary, blocked], 'PRIVATE_AGGREGATE') });
  assert.deepEqual(classifyWalletFailure(wrapped), { code, minerPhase: 'open', minerHttpStatus: 409 });
  const malformed = new Error('WALLET_MINER_OPEN_FAILED', { cause: new SyntaxError('PRIVATE_JSON') });
  assert.deepEqual(classifyWalletFailure(new AggregateError([malformed, blocked])), { code: 'WALLET_MINER_OPEN_FAILED', minerPhase: 'open' });
  for (const [minerPhase, minerHttpStatus] of [['PRIVATE_PATH', 409], ['open', '409'], ['open', 399], ['open', 600], ['open', 409.5]]) {
    const invalid = Object.assign(new Error(code), { minerPhase, minerHttpStatus });
    assert.deepEqual(classifyWalletFailure(invalid), { code });
    const view = walletView({ id: 'fixture', errorCode: code, minerPhase, minerHttpStatus });
    assert.equal(view.minerPhase, undefined); assert.equal(view.minerHttpStatus, undefined);
  }
  let touched = 0; const getter = new Error(code);
  for (const key of ['minerPhase', 'minerHttpStatus']) Object.defineProperty(getter, key, { get() { touched++; throw new Error('PRIVATE_GETTER'); } });
  assert.deepEqual(classifyWalletFailure(getter), { code }); assert.equal(touched, 0);
});

test('a primary miner refusal is durable after submission without changing or replaying the unknown payment', async () => {
  const failure = Object.assign(new Error('WALLET_MINER_HTTP_REFUSED'), { minerPhase: 'open', minerHttpStatus: 409, privateDiagnostic: 'PRIVATE_RESPONSE' });
  const h = await harness({ failAfterChain: true, afterChainError: new AggregateError([failure, new Error('WALLET_AUTOMATIC_RECOVERY_REFUSED')]) });
  try {
    const run = await h.wallet.prepare(draft()); const result = await approve(h, run);
    assert.equal(result.status, 'UNKNOWN'); assert.equal(result.errorCode, 'WALLET_MINER_HTTP_REFUSED');
    assert.equal(result.minerPhase, 'open'); assert.equal(result.minerHttpStatus, 409);
    assert.deepEqual((await h.service.store.read(run.id)).journal, result.journal);
    const checked = await h.restart().reconcile({ id: run.id });
    assert.equal(checked.status, 'UNKNOWN'); assert.equal(checked.minerHttpStatus, 409);
    assert.equal((await h.service.status()).spendingFrozen, false);
    assert.deepEqual([h.calls.signature, h.calls.chain, h.calls.post], [1, 1, 0]);
    assert.doesNotMatch(JSON.stringify(await h.service.status()), /PRIVATE_|privateDiagnostic|responseBody/);
  } finally { await h.cleanup(); }
});

test('fee estimates escape wrapped failures only as bounded positive integers on the exact code', () => {
  const code = 'WALLET_FEE_ALLOWANCE_EXCEEDED';
  const fee = Object.assign(new Error(code), { feeEstimateRaw: '12345678912345678', minimumEscrowRaw: '999', privateState: 'PRIVATE_SEED' });
  assert.deepEqual(classifyWalletFailure(new Error('PRIVATE_OUTER', { cause: fee })), { code, feeEstimateRaw: '12345678912345678' });
  for (const value of [0, 101, '', '0', '-1', '01', '1e18', '9'.repeat(41), 'PRIVATE_SEED']) {
    assert.deepEqual(classifyWalletFailure(Object.assign(new Error(code), { feeEstimateRaw: value })), { code });
  }
  assert.deepEqual(classifyWalletFailure(Object.assign(new Error('WALLET_ESCROW_TOO_LOW'), { feeEstimateRaw: '101' })), { code: 'WALLET_ESCROW_TOO_LOW' });
  let touched = 0; const getter = new Error(code);
  Object.defineProperty(getter, 'feeEstimateRaw', { get() { touched++; throw new Error('PRIVATE_GETTER'); } });
  assert.deepEqual(classifyWalletFailure(getter), { code }); assert.equal(touched, 0);
});

test('wrapped pre-sign refusal retains a public code and zero-side-effect journal without resetting its attempt', async () => {
  const cause = new Error('WALLET_ACCOUNT_NONCE_CHANGED');
  const wrapped = new Error('open submission outcome unknown PRIVATE_PATH PRIVATE_SEED', { cause }); wrapped.name = 'DirectSessionError';
  const h = await harness({ executeError: wrapped, dailyLimitFlop: '1' });
  try {
    const run = await h.wallet.prepare(draft()); await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
    const refused = await until(() => h.wallet.progress({ id: run.id }), value => value.status === 'REJECTED');
    assert.equal(refused.errorCode, 'WALLET_ACCOUNT_NONCE_CHANGED'); assert.deepEqual(refused.journal, []);
    assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    assert.equal((await h.service.store.read(run.id)).walletAttempted, true);
    assert.doesNotMatch(JSON.stringify(refused), /PRIVATE_|cause|stack|sessionSeed/);
    await assert.rejects(h.wallet.run({ id: run.id, approvalHash: run.approvalHash }), /RUN_ALREADY_ATTEMPTED/);
    const next = await h.wallet.prepare(draft({ maxCostFlop: '0.95' }));
    const independent = await h.wallet.run({ id: next.id, approvalHash: next.approvalHash });
    assert.equal(independent.status, 'WALLET_RUNNING');
    await until(() => h.wallet.progress({ id: next.id }), value => value.status === 'REJECTED');
  } finally { await h.cleanup(); }
});

test('a wrapped cause after submission stays UNKNOWN with its existing journal and safe stored reason', async () => {
  const h = await harness({ failAfterChain: true, afterChainError: new Error('PRIVATE_WRAPPER', { cause: new Error('WALLET_RUNTIME_CHANGED') }) });
  try {
    const run = await h.wallet.prepare(draft()); const unknown = await approve(h, run);
    assert.equal(unknown.status, 'UNKNOWN'); assert.equal(unknown.errorCode, 'WALLET_RUNTIME_CHANGED');
    assert.equal(unknown.journal.filter(item => item.kind === 'chain-submit').length, 1);
    assert.equal(h.calls.signature, 1); assert.equal(h.calls.chain, 1); assert.equal(h.calls.post, 0);
    assert.equal((await h.service.status()).spendingFrozen, false); assert.equal((await h.service.status()).pendingPayments, 1);
    assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE_|cause|stack/);
  } finally { await h.cleanup(); }
});

test('insufficient escrow exposes only the bounded public minimum and never raises an amount', async () => {
  const h = await harness();
  try {
    h.adapter.prepare = async () => { throw Object.assign(new Error('WALLET_ESCROW_TOO_LOW'),
      { minimumEscrowRaw: '20000000000000000', fixtureSecret: 'must-not-leak' }); };
    await assert.rejects(h.wallet.prepare(draft()), error => {
      assert.equal(error.message, 'WALLET_ESCROW_TOO_LOW'); assert.equal(error.minimumEscrowRaw, '20000000000000000');
      assert.equal(error.fixtureSecret, undefined); return true;
    });
    assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    assert.equal((await h.service.store.list())[0].maxCostFlop, '0.1');
  } finally { await h.cleanup(); }
});

test('a wrapped preparation fee error reports only its public estimate and preserves the chosen allowance', async () => {
  const h = await harness();
  try {
    h.adapter.prepare = async () => { throw new Error('PRIVATE_OUTER', { cause: Object.assign(new Error('WALLET_FEE_ALLOWANCE_EXCEEDED'),
      { feeEstimateRaw: '12345678912345678', fixtureSecret: 'must-not-leak' }) }); };
    await assert.rejects(h.wallet.prepare(draft()), error => {
      assert.equal(error.message, 'WALLET_FEE_ALLOWANCE_EXCEEDED'); assert.equal(error.feeEstimateRaw, '12345678912345678');
      assert.equal(error.fixtureSecret, undefined); return true;
    });
    const [stored] = await h.service.store.list();
    assert.equal(stored.feeAllowanceFlop, '0.01'); assert.equal(stored.errorCode, 'WALLET_FEE_ALLOWANCE_EXCEEDED');
    assert.deepEqual(stored.journal, []); assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    assert.doesNotMatch(JSON.stringify(await h.service.status()), /PRIVATE_|must-not-leak/);
  } finally { await h.cleanup(); }
});

test('wallet exact approval journals before one signer, one chain submission and each miner phase', async () => {
  const h = await harness();
  try {
    const run = await h.wallet.prepare(draft()); const completed = await approve(h, run);
    assert.equal(completed.status, 'COMPLETE'); assert.equal(completed.settlementVerification, 'FINALIZED_EXACT');
    assert.equal(completed.rewardStatus, 'NOT_VERIFIED');
    h.adapter.reconcile = async () => assert.fail('Exact finalized evidence needs no new RPC request');
    assert.equal((await h.restart().reconcile({ id: run.id })).status, 'COMPLETE');
    assert.deepEqual([h.calls.signature, h.calls.chain, h.calls.post], [1, 1, 5]);
    assert.deepEqual(completed.journal.map(item => item.kind), ['wallet-sign', 'chain-submit', ...Array(5).fill('miner-post')]);
    await assert.rejects(h.wallet.run({ id: run.id, approvalHash: run.approvalHash }), /RUN_ALREADY_ATTEMPTED/);
    assert.doesNotMatch(JSON.stringify(completed), /sessionSeed|privateClaim|agentReceiptSig/);
  } finally { await h.cleanup(); }
});

test('uncapped default allows multiple separately approved wallet sessions above one FLOP without changing old records', async () => {
  const h = await harness();
  try {
    assert.equal((await h.service.status()).dailyLimitFlop, null);
    const first = await h.wallet.prepare(draft({ maxCostFlop: '3.5', feeAllowanceFlop: '0.1' }));
    assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    await approve(h, first);
    const firstBytes = JSON.stringify(await h.service.store.read(first.id));
    const second = await h.wallet.prepare(draft({ maxCostFlop: '7', feeAllowanceFlop: '0.1' }));
    assert.equal(h.calls.signature, 1); assert.equal(second.status, 'PREPARED');
    await approve(h, second);
    assert.equal(h.calls.signature, 2); assert.equal(h.calls.chain, 2); assert.equal(h.calls.post, 10);
    assert.equal(JSON.stringify(await h.service.store.read(first.id)), firstBytes);
    await assert.rejects(h.wallet.run({ id: first.id, approvalHash: first.approvalHash }), /RUN_ALREADY_ATTEMPTED/);
    const restarted = h.restart(); await restarted.connect({ address, source: 'talisman' });
    const third = await restarted.prepare(draft({ maxCostFlop: '2' }));
    assert.equal(third.status, 'PREPARED'); assert.equal(h.calls.signature, 2);
    await restarted.cancel({ id: third.id });
  } finally { await h.cleanup(); }
});

test('a prior refused 0.91-FLOP allowance does not block an explicit new preview when the daily cap is absent', async () => {
  const options = { executeError: new Error('WALLET_FINALITY_STALE') };
  const h = await harness(options);
  try {
    const first = await h.wallet.prepare(draft({ maxCostFlop: '0.9', feeAllowanceFlop: '0.01' }));
    await h.wallet.run({ id: first.id, approvalHash: first.approvalHash });
    await until(() => h.wallet.progress({ id: first.id }), value => value.status === 'REJECTED');
    await until(async () => h.wallet.handles.size, size => size === 0);
    const original = JSON.stringify(await h.service.store.read(first.id));
    delete options.executeError;
    const next = await h.wallet.prepare(draft({ maxCostFlop: '0.9', feeAllowanceFlop: '0.01' }));
    assert.equal(next.status, 'PREPARED'); assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    await approve(h, next);
    assert.equal(h.calls.signature, 1); assert.equal(h.calls.chain, 1);
    assert.equal(JSON.stringify(await h.service.store.read(first.id)), original);
  } finally { await h.cleanup(); }
});

test('wrong approval and changed plans refuse, while an unchanged preview may be approved after five minutes', async () => {
  const h = await harness();
  try {
    const run = await h.wallet.prepare(draft());
    await assert.rejects(h.wallet.run({ id: run.id, approvalHash: 'wrong' }), /WALLET_APPROVAL_CHANGED/);
    h.advance(300001); const accepted = await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
    assert.equal(accepted.status, 'WALLET_RUNNING');
    await until(() => h.wallet.progress({ id: run.id }), value => value.pendingSignature);
    await h.wallet.stop({ id: run.id });
    const next = await h.wallet.prepare(draft());
    await h.wallet.update(next.id, stored => { stored.walletPlan.callHex = '0xff'; });
    await assert.rejects(h.wallet.run({ id: next.id, approvalHash: next.approvalHash }), /WALLET_APPROVAL_CHANGED/);
    assert.equal(h.calls.chain + h.calls.post, 0);
  } finally { await h.cleanup(); }
});

test('a wallet prompt has no local expiry and can still be explicitly stopped without a submission', async () => {
  const h = await harness();
  try {
    const run = await h.wallet.prepare(draft()); await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
    await until(() => h.wallet.progress({ id: run.id }), value => value.pendingSignature);
    h.advance(30 * 60000);
    assert.ok((await h.wallet.progress({ id: run.id })).pendingSignature);
    await h.wallet.stop({ id: run.id });
    await until(() => h.wallet.progress({ id: run.id }), value => !value.pendingSignature);
    assert.equal(h.calls.chain + h.calls.post, 0);
  } finally { await h.cleanup(); }
});

test('unknown wallet work survives reconnect and restart without blocking independent gateway or wallet runs', async () => {
  const options = { failAfterChain: true }; const h = await harness(options);
  try {
    const run = await h.wallet.prepare(draft()); const unknown = await approve(h, run);
    assert.equal(unknown.status, 'UNKNOWN'); assert.equal(unknown.errorCode, 'WALLET_RECOVERY_REQUIRED');
    const original = JSON.stringify(await h.service.store.read(run.id));
    assert.equal((await h.service.status()).spendingFrozen, false); assert.equal((await h.service.status()).pendingPayments, 1);
    h.service.configure({ apiKey: 'fixture-only-key' });
    const gatewayPreview = await h.service.prepare(draft()); assert.equal(gatewayPreview.status, 'PREPARED');
    await h.wallet.disconnect({}); await h.wallet.connect({ address, source: 'talisman' });
    const next = await h.wallet.prepare(draft()); assert.notEqual(next.id, run.id);
    options.failAfterChain = false; assert.equal((await approve(h, next)).status, 'COMPLETE');
    assert.equal(JSON.stringify(await h.service.store.read(run.id)), original);
    await assert.rejects(h.wallet.run({ id: run.id, approvalHash: run.approvalHash }), /RUN_ALREADY_ATTEMPTED/);
    const restarted = h.restart(); const checked = await restarted.reconcile({ id: run.id });
    assert.equal(checked.status, 'UNKNOWN'); assert.equal(h.calls.chain, 2); assert.equal(h.calls.post, 5);
    await restarted.connect({ address, source: 'talisman' });
    const third = await restarted.prepare(draft()); assert.equal(third.status, 'PREPARED');
    assert.equal(JSON.stringify(await h.service.store.read(run.id)), original);
    await restarted.cancel({ id: third.id });
  } finally { await h.cleanup(); }
});

test('bare closed or unknown evidence never resolves the original record, exact refund may', async () => {
  const h = await harness({ failAfterChain: true, observation: { kind: 'CLOSED', settlementVerification: 'FINALIZED_EXACT' } });
  try {
    const run = await h.wallet.prepare(draft()); await approve(h, run);
    const restarted = h.restart(); assert.equal((await restarted.reconcile({ id: run.id })).status, 'UNKNOWN');
    h.adapter.reconcile = async () => ({ kind: 'REFUNDED', settlementVerification: 'FINALIZED_EXACT', channelId: run.walletPlan.channelId });
    assert.equal((await restarted.reconcile({ id: run.id })).status, 'REFUNDED');
    assert.equal(h.calls.signature, 1); assert.equal(h.calls.chain, 1);
  } finally { await h.cleanup(); }
});

test('finalized settlement recovered without an answer never claims complete inference', async () => {
  const h = await harness({ failAfterChain: true });
  try {
    const run = await h.wallet.prepare(draft()); await approve(h, run);
    const before = { signature: h.calls.signature, chain: h.calls.chain, post: h.calls.post };
    h.adapter.reconcile = async () => ({ kind: 'SETTLED', settlementVerification: 'FINALIZED_EXACT', channelId: run.walletPlan.channelId });
    const recovered = await h.restart().reconcile({ id: run.id });
    assert.equal(recovered.status, 'PAYMENT_REPORTED'); assert.equal(recovered.output, undefined);
    assert.equal(recovered.settlementVerification, 'FINALIZED_EXACT'); assert.equal(recovered.receiptStatus, 'settled');
    assert.equal((await h.service.status()).spendingFrozen, false);
    assert.deepEqual({ signature: h.calls.signature, chain: h.calls.chain, post: h.calls.post }, before);
  } finally { await h.cleanup(); }
});

test('a verified answer survives a later payment failure and restart reconciliation completes without replay', async () => {
  const reply = 'TCLK_TEST_OK | result=42';
  const h = await harness({ verifiedReply: reply, failAfterVerify: true });
  try {
    const run = await h.wallet.prepare(draft()); const unknown = await approve(h, run);
    assert.equal(unknown.status, 'UNKNOWN'); assert.equal(unknown.output, reply);
    assert.equal(unknown.receiptStatus, 'verified'); assert.notEqual(unknown.settlementVerification, 'FINALIZED_EXACT');
    const stored = await h.service.store.read(run.id);
    assert.deepEqual(stored.privateReceipt, { output: '0x01' });
    assert.deepEqual(stored.privateClaim, { agentReceiptSig: '0x02' });
    assert.doesNotMatch(JSON.stringify(unknown), /privateReceipt|privateClaim|agentReceiptSig|PRIVATE_LATE|sessionSeed/);
    assert.doesNotMatch(JSON.stringify(await h.service.status()), /privateReceipt|privateClaim|agentReceiptSig|PRIVATE_LATE|sessionSeed/);
    const before = { ...h.calls }; const restarted = h.restart();
    const retained = await restarted.progress({ id: run.id });
    assert.equal(retained.status, 'UNKNOWN'); assert.equal(retained.output, reply); assert.equal(retained.receiptStatus, 'verified');
    h.adapter.reconcile = async ({ claim }) => {
      h.calls.reconcile++; assert.deepEqual(claim, stored.privateClaim);
      return { kind: 'SETTLED', settlementVerification: 'FINALIZED_EXACT', channelId: run.walletPlan.channelId };
    };
    const complete = await restarted.reconcile({ id: run.id });
    assert.equal(complete.status, 'COMPLETE'); assert.equal(complete.output, reply);
    assert.equal(complete.receiptStatus, 'settled'); assert.equal(complete.settlementVerification, 'FINALIZED_EXACT');
    assert.doesNotMatch(JSON.stringify(complete), /privateReceipt|privateClaim|agentReceiptSig|sessionSeed/);
    assert.equal(h.calls.reconcile, before.reconcile + 1);
    for (const key of ['prepare', 'signature', 'chain', 'post']) assert.equal(h.calls[key], before[key]);
    await assert.rejects(restarted.run({ id: run.id, approvalHash: run.approvalHash }), /RUN_ALREADY_ATTEMPTED/);
    for (const key of ['prepare', 'signature', 'chain', 'post']) assert.equal(h.calls[key], before[key]);
  } finally { await h.cleanup(); }
});

test('only identical sequential session-open visibility retries extend the durable write journal', async () => {
  const h = await harness(); const bodySha256 = digest('exact fixture open body');
  const retry = attempt => ({ path: '/session/open', bodySha256, retryReason: 'CHANNEL_NOT_VISIBLE', attempt });
  try {
    const run = await h.wallet.prepare(draft());
    await h.wallet.update(run.id, stored => { stored.walletAttempted = true; stored.status = 'WALLET_RUNNING'; });
    await h.wallet.beforeWrite(run.id, 'miner-post', { path: '/session/open', bodySha256, attempt: 1 });
    await h.wallet.beforeWrite(run.id, 'miner-post', retry(2));
    const two = (await h.service.store.read(run.id)).journal;
    assert.deepEqual(two.map(({ path, bodySha256: hash, attempt, retryReason }) => ({ path, hash, attempt, retryReason })), [
      { path: '/session/open', hash: bodySha256, attempt: 1, retryReason: undefined },
      { path: '/session/open', hash: bodySha256, attempt: 2, retryReason: 'CHANNEL_NOT_VISIBLE' },
    ]);
    for (const metadata of [
      { ...retry(3), bodySha256: digest('changed body') },
      { ...retry(3), bodySha256: 'A'.repeat(64) },
      { ...retry(3), bodySha256: 'short' },
      { ...retry(3), attempt: 2 }, { ...retry(3), attempt: 4 }, { ...retry(3), attempt: '3' },
      { path: '/session/open', bodySha256, attempt: 3 },
      { ...retry(3), retryReason: 'GENERIC_RETRY' },
      { ...retry(3), path: '/session/turn' },
      { ...retry(3), path: '/session/unknown' },
    ]) {
      await assert.rejects(h.wallet.beforeWrite(run.id, 'miner-post', metadata), /RUN_ALREADY_ATTEMPTED|WALLET_REQUEST_INVALID/);
      assert.deepEqual((await h.service.store.read(run.id)).journal, two);
    }
    for (let attempt = 3; attempt <= 33; attempt++) await h.wallet.beforeWrite(run.id, 'miner-post', retry(attempt));
    const maximum = (await h.service.store.read(run.id)).journal;
    assert.equal(maximum.length, 33); assert.equal(maximum.at(-1).attempt, 33);
    await assert.rejects(h.wallet.beforeWrite(run.id, 'miner-post', retry(33)), /RUN_ALREADY_ATTEMPTED/);
    assert.deepEqual((await h.service.store.read(run.id)).journal, maximum);
    assert.deepEqual([h.calls.signature, h.calls.chain, h.calls.post], [0, 0, 0]);
  } finally { await h.cleanup(); }
});

test('session-open retries cannot resume legacy unhashed opens or follow any later miner request', async () => {
  const h = await harness(); const bodySha256 = digest('exact fixture open body');
  try {
    for (const laterPath of [null, '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']) {
      const run = await h.wallet.prepare(draft());
      await h.wallet.update(run.id, stored => { stored.walletAttempted = true; stored.status = 'WALLET_RUNNING'; });
      await h.wallet.beforeWrite(run.id, 'miner-post', { path: '/session/open', ...(laterPath ? { bodySha256, attempt: 1 } : {}) });
      if (laterPath) await h.wallet.beforeWrite(run.id, 'miner-post', { path: laterPath });
      const before = (await h.service.store.read(run.id)).journal;
      await assert.rejects(h.wallet.beforeWrite(run.id, 'miner-post', {
        path: '/session/open', bodySha256, retryReason: 'CHANNEL_NOT_VISIBLE', attempt: 2,
      }), /RUN_ALREADY_ATTEMPTED/);
      assert.deepEqual((await h.service.store.read(run.id)).journal, before);
      if (laterPath) {
        await assert.rejects(h.wallet.beforeWrite(run.id, 'miner-post', { path: laterPath }), /RUN_ALREADY_ATTEMPTED/);
        assert.deepEqual((await h.service.store.read(run.id)).journal, before);
      }
    }
    assert.deepEqual([h.calls.signature, h.calls.chain, h.calls.post], [0, 0, 0]);
  } finally { await h.cleanup(); }
});

test('wallet cancellation is durable, idempotent and cannot cancel an attempted session', async () => {
  const h = await harness({ disposeError: true });
  try {
    const run = await h.wallet.prepare(draft());
    assert.equal((await h.wallet.cancel({ id: run.id })).status, 'CANCELED');
    assert.equal((await h.wallet.cancel({ id: run.id })).status, 'CANCELED');
    assert.equal((await h.restart().progress({ id: run.id })).status, 'CANCELED');
    assert.equal(h.calls.signature + h.calls.post, 0);
    const next = await h.wallet.prepare(draft()); await approve(h, next);
    await assert.rejects(h.wallet.cancel({ id: next.id }), /WALLET_RECOVERY_REQUIRED/);
  } finally { await h.cleanup(); }
});

test('explicit local stop rejects a pending wallet prompt and prevents its late signature or submission', async () => {
  const h = await harness();
  try {
    const unsigned = await h.wallet.prepare(draft());
    assert.equal((await h.service.stop({ id: unsigned.id })).status, 'CANCELED');
    const run = await h.wallet.prepare(draft());
    await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
    const pending = await until(() => h.wallet.progress({ id: run.id }), value => Boolean(value.pendingSignature));
    const stopped = await h.service.stop({ id: run.id });
    assert.equal(stopped.status, 'REJECTED'); assert.equal(stopped.errorCode, 'WALLET_EXECUTION_STOPPED');
    assert.equal(h.wallet.signatures.has(run.id), false);
    await assert.rejects(h.wallet.sign({ id: run.id, requestId: pending.pendingSignature.requestId, signature }), /WALLET_SIGNATURE_REFUSED/);
    await until(async () => h.wallet.handles.has(run.id), value => !value);
    const final = await h.wallet.progress({ id: run.id });
    assert.equal(final.errorCode, 'WALLET_EXECUTION_STOPPED'); assert.equal(final.status, 'REJECTED');
    assert.deepEqual([h.calls.signature, h.calls.chain, h.calls.post], [1, 0, 0]);
    await assert.rejects(h.wallet.run({ id: run.id, approvalHash: run.approvalHash }), /RUN_ALREADY_ATTEMPTED/);
    await assert.rejects(h.wallet.beforeWrite(run.id, 'chain-submit', {}), /WALLET_APPROVAL_CHANGED/);
  } finally { await h.cleanup(); }
});

test('explicit local stop aborts an unbounded read after submission without refunding or replaying it', async () => {
  const h = await harness({ waitAfterChain: true });
  try {
    const run = await h.wallet.prepare(draft());
    await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
    const pending = await until(() => h.wallet.progress({ id: run.id }), value => Boolean(value.pendingSignature));
    await h.wallet.sign({ id: run.id, requestId: pending.pendingSignature.requestId, signature });
    await until(async () => h.calls.chain, value => value === 1);
    h.advance(30 * 60 * 1000);
    assert.equal((await h.wallet.progress({ id: run.id })).status, 'WALLET_RUNNING');
    const stopped = await h.service.stop({ id: run.id });
    assert.equal(stopped.status, 'UNKNOWN'); assert.equal(stopped.errorCode, 'WALLET_EXECUTION_STOPPED');
    assert.equal(stopped.settlementVerification, 'NOT_CHAIN_VERIFIED');
    await until(async () => h.wallet.handles.has(run.id), value => !value);
    await later();
    const final = await h.wallet.progress({ id: run.id });
    assert.equal(final.status, 'UNKNOWN'); assert.equal(final.errorCode, 'WALLET_EXECUTION_STOPPED');
    assert.equal(h.calls.dispose, 1); assert.equal(h.calls.chain, 1); assert.equal(h.calls.post, 0);
    const journal = structuredClone(final.journal);
    assert.deepEqual((await h.service.stop({ id: run.id })).journal, journal);
    assert.equal(h.calls.chain, 1); assert.equal(h.calls.post, 0);
  } finally { await h.cleanup(); }
});

test('local stop preserves a verified answer and exact terminal evidence during concurrent unwinding', async () => {
  for (const exactTerminal of [false, true]) {
    const h = await harness({ waitAfterVerify: true, verifiedReply: 'A verified saved fixture answer.' });
    try {
      const run = await h.wallet.prepare(draft());
      await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
      const pending = await until(() => h.wallet.progress({ id: run.id }), value => Boolean(value.pendingSignature));
      await h.wallet.sign({ id: run.id, requestId: pending.pendingSignature.requestId, signature });
      await until(() => h.wallet.progress({ id: run.id }), value => Boolean(value.output));
      if (exactTerminal) await h.wallet.update(run.id, value => {
        value.status = 'COMPLETE'; value.receiptStatus = 'settled'; value.settlementVerification = 'FINALIZED_EXACT';
        value.observation = { kind: 'SETTLED', channelId: run.walletPlan.channelId, txHash: `0x${'d1'.repeat(32)}` };
      });
      const before = await h.wallet.progress({ id: run.id });
      await h.service.stop({ id: run.id }); await later();
      const final = await h.wallet.progress({ id: run.id });
      assert.equal(final.output, 'A verified saved fixture answer.');
      assert.equal(final.status, exactTerminal ? 'COMPLETE' : 'UNKNOWN');
      assert.equal(final.settlementVerification, exactTerminal ? 'FINALIZED_EXACT' : 'NOT_CHAIN_VERIFIED');
      assert.equal(final.receiptStatus, exactTerminal ? 'settled' : 'verified');
      assert.deepEqual(final.journal, before.journal);
      if (exactTerminal) assert.deepEqual(final.observation, before.observation);
      else assert.equal(final.errorCode, 'WALLET_EXECUTION_STOPPED');
      assert.equal(h.calls.chain, 1); assert.equal(h.calls.post, 5); assert.equal(h.calls.dispose, 1);
      assert.doesNotMatch(JSON.stringify(final), /privateReceipt|privateClaim|agentReceiptSig/);
    } finally { await h.cleanup(); }
  }
});

test('stopping an older unresolved record is a read-only no-op and does not replace its original cause', async () => {
  const h = await harness({ failAfterChain: true, afterChainError: new Error('MINER_REQUEST_TIMEOUT') });
  try {
    const run = await h.wallet.prepare(draft());
    await approve(h, run);
    await until(async () => h.wallet.handles.has(run.id), value => !value);
    const before = await h.wallet.progress({ id: run.id });
    assert.equal(before.status, 'UNKNOWN'); assert.equal(before.errorCode, 'MINER_REQUEST_TIMEOUT');
    const counts = structuredClone(h.calls);
    assert.deepEqual(await h.service.stop({ id: run.id }), before);
    assert.deepEqual(await h.wallet.progress({ id: run.id }), before);
    assert.deepEqual(h.calls, counts);
  } finally { await h.cleanup(); }
});

test('refusing wallet signature sends no chain transaction, miner POST or replacement', async () => {
  const h = await harness();
  try {
    const run = await h.wallet.prepare(draft()); await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
    const waiting = await until(() => h.wallet.progress({ id: run.id }), value => Boolean(value.pendingSignature));
    await assert.rejects(h.wallet.sign({ id: run.id, requestId: 'wrong', signature }), /WALLET_SIGNATURE_REFUSED/);
    await h.wallet.sign({ id: run.id, requestId: waiting.pendingSignature.requestId, rejected: true });
    const terminal = await until(() => h.wallet.progress({ id: run.id }), value => value.status === 'REJECTED');
    assert.equal(terminal.errorCode, 'WALLET_SIGNATURE_REFUSED'); assert.equal(h.calls.chain + h.calls.post, 0); assert.equal(h.calls.prepare, 1);
  } finally { await h.cleanup(); }
});

test('signature request with wrong account, method or genesis never reaches wallet bridge', async () => {
  for (const payload of [{ address: miner }, { method: '0xff' }, { genesisHash: `0x${'00'.repeat(32)}` }]) {
    const h = await harness({ payload });
    try {
      const run = await h.wallet.prepare(draft()); await h.wallet.run({ id: run.id, approvalHash: run.approvalHash });
      const terminal = await until(() => h.wallet.progress({ id: run.id }), value => value.status === 'REJECTED');
      assert.equal(terminal.pendingSignature, undefined); assert.equal(h.calls.chain + h.calls.post, 0);
    } finally { await h.cleanup(); }
  }
});

test('arbitrary custody fields and private endpoints are refused without preparing', async () => {
  const h = await harness();
  try {
    for (const input of [draft({ keystore: 'C:/secret' }), draft({ endpoint: 'http://127.0.0.1:8645' }), draft({ feeAllowanceFlop: '1e2' })]) await assert.rejects(h.wallet.prepare(input));
    await assert.rejects(h.wallet.connect({ address, source: 'talisman', seed: 'forbidden' }), /WALLET_REQUEST_INVALID/);
    assert.equal(h.calls.prepare, 0); assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
  } finally { await h.cleanup(); }
});

test('legacy daily-budget configuration no longer blocks an independent gateway run after wallet spending', async () => {
  const h = await harness({ dailyLimitFlop: '1' });
  try {
    const run = await h.wallet.prepare(draft({ maxCostFlop: '0.9', feeAllowanceFlop: '0.1' })); await approve(h, run);
    h.service.configure({ apiKey: 'fixture-only-key' });
    const next = await h.service.prepare(draft({ maxCostFlop: '0.01' }));
    h.service.gateway.validateAccess = async () => {};
    await h.service.run({ id: next.id });
    assert.equal((await h.service.status()).dailyLimitFlop, null);
  } finally { await h.cleanup(); }
});

test('restart cannot resume an unsigned preview or allocate its replacement automatically', async () => {
  const h = await harness();
  try {
    const run = await h.wallet.prepare(draft()); const restarted = h.restart();
    await restarted.disconnect({}); restarted.selected = { address, source: 'talisman' };
    assert.equal((await restarted.run({ id: run.id, approvalHash: run.approvalHash })).status, 'CANCELED');
    assert.equal(h.calls.prepare, 1); assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
  } finally { await h.cleanup(); }
});

test('late account read cannot undo disconnect and changing accounts preserves another account preview', async () => {
  const h = await harness();
  try {
    let finish; h.adapter.account = () => new Promise(resolve => { finish = resolve; });
    const connecting = h.wallet.connect({ address: miner, source: 'talisman' }); await until(async () => typeof finish, value => value === 'function');
    await h.wallet.disconnect({}); finish({ address: miner, genesisHash: TESTNET_GENESIS });
    await assert.rejects(connecting, /WALLET_NOT_CONNECTED/); assert.equal(h.wallet.connection().connected, false);
    h.wallet.selected = { address, source: 'talisman' };
    finish = null; const second = h.wallet.connect({ address: miner, source: 'talisman' }); await until(async () => typeof finish, value => value === 'function');
    const run = await h.wallet.prepare(draft()); const original = JSON.stringify(await h.service.store.read(run.id));
    finish({ address: miner, genesisHash: TESTNET_GENESIS }); await second; assert.equal(h.wallet.selected.address, miner);
    assert.equal(JSON.stringify(await h.service.store.read(run.id)), original);
    await assert.rejects(h.wallet.run({ id: run.id, approvalHash: run.approvalHash }), /WALLET_NOT_CONNECTED/);
    assert.equal(h.calls.signature + h.calls.chain + h.calls.post, 0);
    await h.wallet.cancel({ id: run.id });
  } finally { await h.cleanup(); }
});

test('cancel while preparation is pending preserves CANCELED after its late result', async () => {
  let release; const waiting = new Promise(resolve => { release = resolve; }); const h = await harness({ prepared: () => waiting });
  try {
    const pending = h.wallet.prepare(draft());
    const run = await until(async () => (await h.service.store.list())[0], value => value?.privateIntent);
    await h.wallet.cancel({ id: run.id }); release();
    await assert.rejects(pending, /WALLET_PREVIEW_EXPIRED/);
    assert.equal((await h.service.store.read(run.id)).status, 'CANCELED'); assert.equal(h.calls.chain + h.calls.post, 0);
  } finally { release(); await h.cleanup(); }
});

test('read-only channel observations retain UNKNOWN and cannot invent payment or expose private fields', async () => {
  const h = await harness({ failAfterChain: true });
  try {
    const run = await h.wallet.prepare(draft()); await approve(h, run);
    const journal = JSON.stringify((await h.service.store.read(run.id)).journal);
    for (const [index, channelState] of ['PendingAck', 'Open', 'Closed', 'MISSING'].entries()) {
      h.adapter.reconcile = async () => ({ kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED', channelId: run.walletPlan.channelId,
        channelState, finalizedBlock: String(100 + index), reason: 'EXACT_TERMINAL_EVENT_NOT_OBSERVED', privateState: 'PRIVATE_SEED' });
      const result = await h.restart().reconcile({ id: run.id });
      assert.equal(result.status, 'UNKNOWN'); assert.equal(result.observation.channelState, channelState);
      assert.equal(result.observation.finalizedBlock, String(100 + index)); assert.equal(result.settlementVerification, 'NOT_CHAIN_VERIFIED');
      assert.equal(JSON.stringify(result.journal), journal); assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|privateState/);
    }
    assert.deepEqual([h.calls.signature, h.calls.chain, h.calls.post], [1, 1, 0]);
    assert.equal((await h.service.status()).spendingFrozen, false);
  } finally { await h.cleanup(); }
});

test('mismatched, malformed and older channel observations cannot replace retained evidence', async () => {
  const h = await harness({ failAfterChain: true });
  try {
    const run = await h.wallet.prepare(draft()); await approve(h, run);
    const valid = { kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED', channelId: run.walletPlan.channelId,
      channelState: 'PendingAck', finalizedBlock: '200', reason: 'EXACT_TERMINAL_EVENT_NOT_OBSERVED' };
    h.adapter.reconcile = async () => valid; await h.restart().reconcile({ id: run.id });
    for (const changes of [{ channelId: `0x${'91'.repeat(32)}` }, { channelState: 'PRIVATE_SEED' }, { finalizedBlock: '01' },
      { finalizedBlock: '9'.repeat(21) }, { finalizedBlock: '199' }, { reason: 'PRIVATE_RESPONSE' }, { settlementVerification: 'FINALIZED_EXACT' }]) {
      h.adapter.reconcile = async () => ({ ...valid, ...changes });
      assert.deepEqual((await h.restart().reconcile({ id: run.id })).observation, valid);
    }
  } finally { await h.cleanup(); }
});

test('a late pending observation cannot downgrade a concurrent finalized refund', async () => {
  const h = await harness({ failAfterChain: true }); let release;
  try {
    const run = await h.wallet.prepare(draft()); await approve(h, run);
    h.adapter.reconcile = () => new Promise(resolve => { release = resolve; });
    const oldRead = h.restart().reconcile({ id: run.id });
    await until(async () => Boolean(release), Boolean);
    const refund = { kind: 'REFUNDED', settlementVerification: 'FINALIZED_EXACT', channelId: run.walletPlan.channelId, finalizedBlock: '201' };
    h.adapter.reconcile = async () => refund; await h.restart().reconcile({ id: run.id });
    release({ kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED', channelId: run.walletPlan.channelId,
      channelState: 'Open', finalizedBlock: '200', reason: 'EXACT_TERMINAL_EVENT_NOT_OBSERVED' });
    const result = await oldRead;
    assert.equal(result.status, 'REFUNDED'); assert.equal(result.settlementVerification, 'FINALIZED_EXACT'); assert.deepEqual(result.observation, refund);
    assert.deepEqual([h.calls.signature, h.calls.chain, h.calls.post], [1, 1, 0]);
  } finally { await h.cleanup(); }
});
