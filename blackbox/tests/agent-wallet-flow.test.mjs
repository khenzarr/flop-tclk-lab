import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeAddress } from '@polkadot/util-crypto';
import { AgentService } from '../agent/service.mjs';
import { TESTNET_GENESIS } from '../agent/gateway.mjs';
import { createWalletController } from '../../web/agent-wallet.js';

const account = encodeAddress(new Uint8Array(32).fill(71), 42);
const miner = encodeAddress(new Uint8Array(32).fill(72), 42);
const endpoint = 'https://fixture-miner.example';
const signature = `0x${'ab'.repeat(65)}`;
const channelId = `0x${'17'.repeat(32)}`;
const digest = text => createHash('sha256').update(text).digest('hex');
const input = () => ({ requestId: randomUUID(), task: 'custom', input: 'Summarize these public fixture release notes.',
  model: 'fixture/model', maxCostFlop: '0.01', feeAllowanceFlop: '0.001', miner, endpoint });
const delay = () => new Promise(resolve => setTimeout(resolve, 5));

async function harness({ rejectWallet = false, loseOutcome = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'blackbox-wallet-flow-'));
  const counts = { account: 0, prepare: 0, walletPrompts: 0, chain: 0, post: 0, reconcile: 0 };
  const calls = []; const changes = []; const errors = []; const timers = new Map(); let nextTimer = 0;
  const adapter = {
    async account(address) {
      counts.account++;
      return { address, genesisHash: TESTNET_GENESIS, freeRaw: '1000000000000000000', spendableRaw: '1000000000000000000',
        finalizedBlock: '123', specVersion: 1014040 };
    },
    async prepare(draft, hooks) {
      counts.prepare++;
      const intent = { agent: draft.address, miner, channelId, sessionSeed: `0x${'31'.repeat(32)}`, nonce: '9007199254740999' };
      await hooks.saveIntent(intent);
      const plan = { agentAddress: draft.address, miner, endpoint, model: draft.model, genesisHash: TESTNET_GENESIS,
        channelId, nonce: intent.nonce, escrowRaw: draft.maxCostRaw, feeAllowanceRaw: draft.maxFeeRaw, feeEstimateRaw: '1',
        callHex: '0x01020304', promptSha256: digest(draft.prompt), specVersion: 1014040, accountNonce: '7' };
      return { plan, async dispose() {}, async execute() {
        await hooks.beforeWrite('wallet-sign');
        const signed = await hooks.signPayload({ address: account, genesisHash: TESTNET_GENESIS, method: plan.callHex,
          nonce: '0x07', tip: '0x00', era: '0x4500', version: 4, transactionVersion: '0x02', specVersion: '0x0f7928',
          blockHash: `0x${'45'.repeat(32)}`, blockNumber: '0x7b', signedExtensions: [] });
        assert.equal(signed.signature, signature);
        await hooks.beforeWrite('chain-submit', { txHash: `0x${'29'.repeat(32)}` }); counts.chain++;
        for (const path of ['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']) {
          await hooks.beforeWrite('miner-post', { path }); counts.post++;
        }
        await hooks.saveVerified({ output: '0x01' }, { channelId, agentReceiptSig: 'fixture-claim' });
        if (loseOutcome) throw new Error('Fixture outcome unknown after sending.');
        return { reply: 'Isolated fixture answer.', settlementVerification: 'FINALIZED_EXACT',
          observation: { kind: 'SETTLED', channelId, txHash: `0x${'41'.repeat(32)}` } };
      } };
    },
    async reconcile() {
      counts.reconcile++;
      return { kind: 'UNKNOWN', channelId, settlementVerification: 'NOT_VERIFIED' };
    },
  };
  const service = new AgentService({ root, walletAdapter: adapter,
    gateway: { async status() { return { ready: false, reason: 'GATEWAY_UNAVAILABLE', models: [] }; } } });
  // This is the browser's public action contract, connected directly to the real
  // service. The HTTP pairing/origin boundary has its own connector regressions.
  const request = async (action, body) => {
    calls.push({ action, body: structuredClone(body) });
    assert.ok(['walletConnect', 'walletDisconnect', 'walletPrepare', 'walletRun', 'walletProgress', 'walletSign', 'walletCancel', 'walletReconcile'].includes(action));
    return service[action](structuredClone(body));
  };
  const controller = createWalletController({ request, injectedWeb3: {
    'polkadot-js': { async enable() {
      return { accounts: { async get() { return [{ address: account, name: 'Fixture account', genesisHash: TESTNET_GENESIS }]; } },
        signer: { async signPayload(payload) {
          counts.walletPrompts++;
          assert.equal(payload.address, account); assert.equal(payload.genesisHash, TESTNET_GENESIS); assert.equal(payload.method, '0x01020304');
          if (rejectWallet) throw new Error('Fixture user rejection.');
          return { id: 1, signature };
        }, signRaw() { throw new Error('Raw signing is forbidden.'); } } };
    } },
  }, onChange: value => changes.push(value), onError: value => errors.push(value),
  setTimer: fn => { const id = ++nextTimer; timers.set(id, fn); return id; }, clearTimer: id => timers.delete(id) });
  const pump = async predicate => {
    for (let index = 0; index < 600; index++) {
      if (await predicate()) return;
      const [id, tick] = [...timers][0] ?? [];
      if (tick) { timers.delete(id); await tick(); }
      await delay();
    }
    assert.fail('The isolated browser/service flow did not reach its expected state.');
  };
  return { root, service, controller, counts, calls, changes, errors, timers, pump, async cleanup() {
    controller.dispose(); timers.clear();
    for (const pending of service.wallet.signatures.values()) { clearTimeout(pending.timer); pending.reject(new Error('Fixture cleanup.')); }
    service.wallet.signatures.clear();
    for (const run of await service.store.list()) if (run.status === 'PREPARED') await service.wallet.cancel({ id: run.id });
    await pump(async () => service.wallet.handles.size === 0);
    await rm(root, { recursive: true, force: true });
  } };
}

test('real wallet controller and service complete one explicitly approved isolated session', async () => {
  const h = await harness();
  try {
    await h.controller.connect('polkadot-js');
    const run = await h.controller.prepare(input());
    assert.equal(run.status, 'PREPARED'); assert.equal(run.walletPlan.agentAddress, account);
    assert.equal(h.counts.walletPrompts + h.counts.chain + h.counts.post, 0);
    assert.equal(h.timers.size, 0);
    assert.doesNotMatch(JSON.stringify(run), /sessionSeed|privateIntent|privateClaim/);
    await h.controller.run(run);
    await assert.rejects(() => h.controller.run(run), { code: 'RUN_ALREADY_ATTEMPTED' });
    await h.pump(() => h.controller.view().active.status === 'COMPLETE');
    const result = h.controller.view().active;
    assert.equal(result.output, 'Isolated fixture answer.'); assert.equal(result.settlementVerification, 'FINALIZED_EXACT');
    assert.equal(h.counts.prepare, 1); assert.equal(h.counts.walletPrompts, 1); assert.equal(h.counts.chain, 1); assert.equal(h.counts.post, 5);
    assert.deepEqual(result.journal.map(entry => entry.kind), ['wallet-sign', 'chain-submit', ...Array(5).fill('miner-post')]);
    assert.deepEqual(result.journal.filter(entry => entry.kind === 'miner-post').map(entry => entry.path),
      ['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']);
    assert.equal(h.calls.filter(call => call.action === 'walletRun').length, 1);
    assert.equal(h.calls.filter(call => call.action === 'walletSign' && !call.body.rejected).length, 1);
    assert.deepEqual(h.errors.map(error => error.code), ['RUN_ALREADY_ATTEMPTED']); assert.equal(h.timers.size, 0);
    assert.doesNotMatch(JSON.stringify(h.changes), /sessionSeed|privateIntent|privateClaim|pendingSignature/);
  } finally { await h.cleanup(); }
});

test('wallet popup rejection crosses the real bridge without any chain or miner submission', async () => {
  const h = await harness({ rejectWallet: true });
  try {
    await h.controller.connect('polkadot-js'); const run = await h.controller.prepare(input());
    await h.controller.run(run);
    await h.pump(async () => (await h.service.walletProgress({ id: run.id })).status === 'REJECTED');
    const refused = await h.service.walletProgress({ id: run.id });
    assert.equal(refused.errorCode, 'WALLET_SIGNATURE_REFUSED');
    assert.equal(h.counts.walletPrompts, 1); assert.equal(h.counts.chain, 0); assert.equal(h.counts.post, 0); assert.equal(h.counts.prepare, 1);
    assert.equal(h.calls.filter(call => call.action === 'walletSign' && call.body.rejected === true).length, 1);
    assert.equal(h.errors.at(-1).code, 'WALLET_SIGNING_REFUSED'); assert.equal(h.timers.size, 0);
    await assert.rejects(() => h.controller.run(run), { code: 'RUN_ALREADY_ATTEMPTED' });
  } finally { await h.cleanup(); }
});

test('unknown submitted result reconciles read-only through the real controller after restart', async () => {
  const h = await harness({ loseOutcome: true });
  try {
    await h.controller.connect('polkadot-js'); const run = await h.controller.prepare(input());
    await h.controller.run(run); await h.pump(() => h.controller.view().active.status === 'UNKNOWN');
    // UNKNOWN is persisted before asynchronous cleanup releases its live handle.
    // While it is still held, Check status correctly reads progress instead of opening another chain reader.
    await h.pump(() => h.service.wallet.handles.size === 0);
    assert.equal((await h.service.status()).spendingFrozen, false); assert.equal((await h.service.status()).pendingPayments, 1);
    const before = structuredClone(h.counts);
    const checked = await h.controller.reconcile(run);
    assert.equal(checked.status, 'UNKNOWN'); assert.equal(h.counts.reconcile, before.reconcile + 1);
    assert.equal(h.counts.walletPrompts, before.walletPrompts); assert.equal(h.counts.chain, before.chain); assert.equal(h.counts.post, before.post);
    assert.equal(h.timers.size, 0);
    await assert.rejects(() => h.controller.run(run), { code: 'RUN_ALREADY_ATTEMPTED' });
    const restarted = new AgentService({ root: h.root, walletAdapter: h.service.wallet.adapter,
      gateway: { async status() { return { ready: false, models: [] }; } } });
    assert.equal((await restarted.walletReconcile({ id: run.id })).status, 'UNKNOWN');
    assert.equal((await restarted.status()).spendingFrozen, false); assert.equal((await restarted.status()).pendingPayments, 1);
    assert.equal(h.counts.prepare, 1); assert.equal(h.counts.walletPrompts, 1); assert.equal(h.counts.chain, 1); assert.equal(h.counts.post, 5);
  } finally { await h.cleanup(); }
});
