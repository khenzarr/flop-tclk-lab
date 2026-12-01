import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blake2AsU8a, cryptoWaitReady, decodeAddress, encodeAddress, signatureVerify, sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import { WalletSdkAdapter, inspectFinalized, WALLET_RPC } from '../agent/wallet-sdk.mjs';
import { TESTNET_GENESIS } from '../agent/gateway.mjs';

await cryptoWaitReady();
const fixturePair = seed => {
  const key = sr25519PairFromSeed(new Uint8Array(32).fill(seed));
  return { address: encodeAddress(key.publicKey, 42), sign: value => Uint8Array.from([1, ...sr25519Sign(value, key)]) };
};
const pair = fixturePair(67); const other = fixturePair(68);
const zero = `0x${'11'.repeat(32)}`; const hash = () => ({ toHex: () => zero });
const val = value => ({ toString: () => String(value) });
const some = value => ({ isSome: true, unwrap: () => value });
const none = { isSome: false };
const intent = { version: 1, genesisHash: TESTNET_GENESIS, agent: pair.address, miner: other.address, model: 'fixture/model',
  registryModel: 'Fixture', registryVersion: '1', channelId: zero, sessionSeed: zero, nonce: '9', escrow: '2000', maxDuration: '1200',
  modelHash: zero, measuredRoot: zero, decodePolicyHash: zero, precision: 1, preparedBlock: '100' };
const draft = { address: pair.address, miner: other.address, endpoint: 'https://fixture-miner.example', model: 'fixture/model', prompt: 'Fixture public task.', maxCostRaw: '2000', maxFeeRaw: '100' };
const { assertFinalizedHeadFresh } = await import(new URL('./compute-channel/flop-submitter.js', import.meta.resolve('@flop-labs/sdk')));

function harness({ badGenesis = false, badSpec = false, badSignature = false, fee = 2n, balance = 10000n, state = 'Closed', events = [], chainCall, performRecovery = false, endpointFailure, endpointResults = [] } = {}) {
  const counts = { connect: 0, disconnect: 0, signature: 0, broadcast: 0, posts: 0, reads: 0, feeReads: 0, prepares: 0, readOptions: [], hooks: [], saved: [] };
  let height = 100n; let currentFee = fee;
  const encodedPayload = new Uint8Array(300).fill(9);
  const at = { consts: { computeChannel: { unconsentedReservationTariff: val(1), maxUnconsentedSessionBlocks: val(1200) }, balances: { existentialDeposit: val(10) } },
    query: { system: { account: async () => ({ data: { free: val(balance), frozen: val(4) } }), events: async () => events },
      computeChannel: { channels: async () => some({ state: { type: state } }) } } };
  let tx;
  const api = { genesisHash: { toHex: () => badGenesis ? zero : TESTNET_GENESIS },
    consts: { system: { blockHashCount: val(100) } }, at: async () => at,
    rpc: { chain: { getFinalizedHead: async () => hash(), getHeader: async () => ({ number: val(height) }), getBlockHash: async () => hash(),
      getBlock: async () => ({ block: { extrinsics: [chainCall] } }) },
    state: { getRuntimeVersion: async () => ({ specVersion: val(badSpec ? 999 : 1014040), transactionVersion: val(2), specName: val('flop-testnet') }) },
    system: { chain: async () => val('FLOP Testnet'), accountNextIndex: async () => val(7) } },
    registry: { createType: type => type === 'ExtrinsicPayload' ? { toU8a: () => encodedPayload } : { death: birth => birth + 64 } },
    tx: { computeChannel: { forceOpen: () => (tx = { method: { toHex: () => '0x010203' }, hash: hash(), paymentInfo: async () => { counts.feeReads++; return { partialFee: val(currentFee) }; },
      signAsync: async (_address, options) => { counts.signature++; await options.signer.signPayload({ address: pair.address, method: '0x010203', genesisHash: TESTNET_GENESIS, blockHash: zero, transactionVersion: '0x02', nonce: '0x07', specVersion: '1014040', tip: '0x00', version: 4 }); } }) } },
    disconnect: async () => { counts.disconnect++; } };
  const sdk = { decodeAddress, encodeAddress, blake2AsU8a, signatureVerify,
    assertSupportedSpecVersion: value => { if (value !== 1014040) throw new Error('RUNTIME_INCOMPATIBLE'); },
    readMinerCapacity: async () => ({ fits: true, rate: 1n }), assertFinalizedHeadFresh: async () => {},
    SessionKey: { fromSeed: () => ({ publicKey: new Uint8Array(32).fill(3) }) },
    ComputeChannelChainClient: class { constructor(submitter) { this.submitter = submitter; } forceOpen() { return this.submitter.submit('computeChannel', 'forceOpen', []); } },
    createDirectSessionRuntime: async () => ({ snapshot: async () => ({ block: 100n, channel: { state: 'Open' } }) }),
    runDirectSession: async (options, runtime) => {
      counts.prepares++;
      await options.onPrepared({ ...intent, escrow: options.maxFlop.toString() });
      if (performRecovery) return runtime.chain.submitter.submit('computeChannel', 'timeout', []);
      await runtime.chain.forceOpen();
      throw new Error('FIXTURE_DONE_AFTER_ONE_CHAIN_CALL');
    },
    watchTransaction: async (_tx, _signer, options) => { assert.equal(options.alreadySigned, true); assert.equal(options.waitForFinality, true); counts.broadcast++; return { txHash: hash(), status: { asFinalized: hash() }, events: [] }; },
    mapChainEvents: value => value,
  };
  const adapter = new WalletSdkAdapter({ sdk, connect: async rpc => { assert.equal(rpc, WALLET_RPC); counts.connect++; return api; },
    minerFetch: (_endpoint, options) => async (_url, request = {}) => {
      if (request.method === 'GET' && options.allowPost === false) {
        counts.reads++;
        counts.readOptions.push({ timeoutMs: options.timeoutMs, signal: request.signal });
        const result = endpointResults[counts.reads - 1];
        if (result instanceof Error) throw result;
        if (result instanceof Response) return result;
        if (endpointFailure === 'unreachable') throw new Error('fixture DNS/TLS failure');
        return new Response('', { status: endpointFailure === 'unavailable' ? 503 : 401,
          headers: endpointFailure === 'no-challenge' ? {} : { 'x-flop-session-challenge': 'fixture-challenge' } });
      }
      counts.posts++; throw new Error('UNEXPECTED_NETWORK');
    } });
  const hooks = { saveIntent: async value => { counts.saved.push(value); }, beforeWrite: async kind => { counts.hooks.push(kind); },
    signPayload: async () => ({ id: 0, signature: `0x${Buffer.from((badSignature ? other : pair).sign(blake2AsU8a(encodedPayload, 256), { withType: true })).toString('hex')}` }),
    saveVerified: async () => {} };
  return { adapter, api, sdk, counts, hooks, advanceChain: ({ block, fee: nextFee } = {}) => {
    if (block !== undefined) height = block;
    if (nextFee !== undefined) currentFee = nextFee;
  } };
}

test('wallet account lookup is Testnet pinned, finalized, lossless and read-only', async () => {
  const h = harness(); const account = await h.adapter.account(pair.address);
  assert.equal(account.address, pair.address); assert.equal(account.freeRaw, '10000'); assert.equal(account.spendableRaw, '9990');
  assert.equal(account.finalizedBlock, '100'); assert.equal(account.genesisHash, TESTNET_GENESIS); assert.equal(account.rpc, WALLET_RPC);
  assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.posts, 0); assert.equal(h.counts.disconnect, 1);
});

test('wallet adapter refuses wrong genesis and unsupported runtime before any signature', async () => {
  for (const options of [{ badGenesis: true }, { badSpec: true }]) {
    const h = harness(options); await assert.rejects(() => h.adapter.account(pair.address));
    assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.disconnect, 1);
  }
});

test('prepare durably saves private recovery intent but public preview never exposes its seed', async () => {
  const h = harness(); const prepared = await h.adapter.prepare(draft, h.hooks);
  assert.equal(h.counts.saved.length, 1); assert.equal(h.counts.saved[0].sessionSeed, zero);
  assert.equal(prepared.plan.channelId, zero); assert.equal(prepared.plan.callHex, '0x010203');
  assert.equal(prepared.plan.minimumEscrowRaw, '1200'); assert.equal(prepared.plan.accountNonce, '7');
  assert.equal(prepared.plan.endpointReadiness, 'AUTH_CHALLENGE_ONLY'); assert.equal(h.counts.reads, 1);
  assert.equal(Object.hasOwn(prepared.plan, 'sessionSeed'), false);
  assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.posts, 0);
  await prepared.dispose();
});

test('unreachable, unavailable and challenge-less miner endpoints refuse preparation before escrow or signing', async () => {
  for (const endpointFailure of ['unreachable', 'unavailable', 'no-challenge']) {
    const h = harness({ endpointFailure });
    await assert.rejects(() => h.adapter.prepare(draft, h.hooks), {
      code: endpointFailure === 'unreachable' ? 'WALLET_MINER_PROBE_UNAVAILABLE' : 'WALLET_MINER_NOT_READY',
    });
    assert.equal(h.counts.saved.length, 0); assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0);
    assert.equal(h.counts.posts, 0); assert.equal(h.counts.reads, 1); assert.equal(h.counts.disconnect, 1);
  }
});

test('transient miner preflight failures retry only a read and prepare once after a successful probe', async () => {
  for (const code of ['MINER_REQUEST_TIMEOUT', 'MINER_NETWORK_UNAVAILABLE']) {
    const h = harness({ endpointResults: [new Error(code)] });
    const prepared = await h.adapter.prepare(draft, h.hooks);
    try {
      assert.equal(h.counts.reads, 2); assert.equal(h.counts.prepares, 1); assert.equal(h.counts.saved.length, 1);
      assert.equal(prepared.plan.endpointReadiness, 'AUTH_CHALLENGE_ONLY');
      assert.ok(h.counts.readOptions.every(value => value.timeoutMs === 0 && value.signal instanceof AbortSignal));
      assert.deepEqual(h.counts.hooks, []);
      assert.deepEqual([h.counts.signature, h.counts.broadcast, h.counts.posts], [0, 0, 0]);
    } finally { await prepared.dispose(); }
  }
});

test('two transient probe failures retain a safe pre-escrow cause and never allocate intent or paid work', async () => {
  for (const [transport, expected] of [['MINER_REQUEST_TIMEOUT', 'WALLET_MINER_PROBE_TIMEOUT'],
    ['MINER_NETWORK_UNAVAILABLE', 'WALLET_MINER_PROBE_UNAVAILABLE']]) {
    const h = harness({ endpointResults: [new Error(transport), new Error(transport)] });
    await assert.rejects(h.adapter.prepare(draft, h.hooks), error => {
      assert.equal(error.code ?? error.message, expected); return true;
    });
    assert.equal(h.counts.reads, 2); assert.equal(h.counts.prepares, 0); assert.deepEqual(h.counts.saved, []);
    assert.ok(h.counts.readOptions.every(value => value.timeoutMs === 0 && value.signal instanceof AbortSignal));
    assert.deepEqual(h.counts.hooks, []);
    assert.deepEqual([h.counts.signature, h.counts.broadcast, h.counts.posts], [0, 0, 0]);
    assert.equal(h.counts.disconnect, 1);
  }
});

test('miner preflight never retries a refused destination, nontransient response or malformed challenge', async () => {
  for (const [result, expected] of [
    ...['MINER_DNS_REFUSED', 'MINER_REDIRECT_REFUSED', 'MINER_RESPONSE_REFUSED', 'MINER_RESPONSE_TOO_LARGE', 'MINER_REQUEST_ABORTED']
      .map(code => [new Error(code), code]),
    [new Response('', { status: 503, headers: { 'x-flop-session-challenge': 'fixture-challenge' } }), 'WALLET_MINER_NOT_READY'],
    [new Response('', { status: 401 }), 'WALLET_MINER_NOT_READY'],
    [new Response('', { status: 401, headers: { 'x-flop-session-challenge': ' ' } }), 'WALLET_MINER_NOT_READY'],
    [new Response('', { status: 401, headers: { 'x-flop-session-challenge': 'x'.repeat(4097) } }), 'WALLET_MINER_NOT_READY'],
  ]) {
    const h = harness({ endpointResults: [result] });
    await assert.rejects(h.adapter.prepare(draft, h.hooks), error => {
      assert.equal(error.code ?? error.message, expected); return true;
    });
    assert.equal(h.counts.reads, 1); assert.equal(h.counts.prepares, 0); assert.deepEqual(h.counts.saved, []);
    assert.deepEqual(h.counts.hooks, []);
    assert.deepEqual([h.counts.signature, h.counts.broadcast, h.counts.posts], [0, 0, 0]);
    assert.equal(h.counts.disconnect, 1);
  }
});

test('official stale or future finalized timestamp refuses before an approval preview is saved', async () => {
  for (const lagMs of [17000, -17000]) {
    const h = harness(); const now = 1796040000000;
    h.api.consts.babe = { expectedBlockTime: val(1000) };
    (await h.api.at()).query.timestamp = { now: async () => val(now - lagMs) };
    h.sdk.assertFinalizedHeadFresh = assertFinalizedHeadFresh; h.adapter.now = () => now;
    await assert.rejects(h.adapter.prepare(draft, h.hooks), error => error.code === 'WALLET_FINALITY_STALE');
    assert.equal(h.counts.saved.length, 0); assert.deepEqual(h.counts.hooks, []);
    assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
  }
});

test('freshness refusal keeps its safe code before signing and after a wallet prompt without broadcasting', async () => {
  for (const failOnCheck of [2, 3]) {
    const h = harness(); let checks = 0;
    h.sdk.assertFinalizedHeadFresh = async () => { if (++checks >= failOnCheck) throw new Error('fixture private RPC diagnostic'); };
    const prepared = await h.adapter.prepare(draft, h.hooks);
    await assert.rejects(prepared.execute(), error => error.code === 'WALLET_FINALITY_STALE');
    assert.equal(h.counts.broadcast + h.counts.posts, 0);
    assert.equal(h.counts.signature, failOnCheck === 3 ? 1 : 0);
    assert.deepEqual(h.counts.hooks, failOnCheck === 3 ? ['wallet-sign'] : []);
  }
});

test('transient stale observations refresh the finalized head without repeating a signature or submission', async () => {
  for (const staleCheck of [1, 2, 3]) {
    const h = harness(); let checks = 0;
    h.sdk.assertFinalizedHeadFresh = async () => {
      if (++checks === staleCheck) { h.advanceChain({ block: 101n }); throw new Error('fixture transient stale head'); }
    };
    const prepared = await h.adapter.prepare(draft, h.hooks);
    await assert.rejects(prepared.execute(), /FIXTURE_DONE_AFTER_ONE_CHAIN_CALL/);
    assert.equal(checks, 4); assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 1);
    assert.deepEqual(h.counts.hooks, ['wallet-sign', 'chain-submit']);
  }
});

test('RPC connection failures retain a fixed public network cause without private diagnostics', async () => {
  const h = harness(); h.adapter.connect = async () => { throw new Error('PRIVATE_RPC_TOKEN connection failed'); };
  await assert.rejects(h.adapter.prepare(draft, h.hooks), error => error.code === 'WALLET_NETWORK_UNAVAILABLE');
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
});

test('read-only preparation may exceed a minute without starting signing or payment', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(); const original = h.sdk.runDirectSession;
  let started; const entering = new Promise(resolve => { started = resolve; });
  h.sdk.runDirectSession = async (...args) => {
    started(); await new Promise(resolve => setTimeout(resolve, 90000)); return original(...args);
  };
  const pending = h.adapter.prepare(draft, h.hooks);
  await entering; t.mock.timers.tick(90000);
  const prepared = await pending;
  assert.equal(prepared.plan.channelId, zero);
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
  await prepared.dispose();
});

test('explicit execution verifies the exact external signature then submits exactly one signed call', async () => {
  const h = harness(); const prepared = await h.adapter.prepare(draft, h.hooks);
  await assert.rejects(() => prepared.execute(), /FIXTURE_DONE_AFTER_ONE_CHAIN_CALL/);
  assert.deepEqual(h.counts.hooks, ['wallet-sign', 'chain-submit']);
  assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 1); assert.equal(h.counts.posts, 0);
  await assert.rejects(() => prepared.execute(), /WALLET_RUN_ALREADY_ATTEMPTED/);
  assert.equal(h.counts.broadcast, 1);
});

test('an independent transaction consuming the prepared nonce refuses the stale preview before signing', async () => {
  const h = harness(); const prepared = await h.adapter.prepare(draft, h.hooks);
  assert.equal(prepared.plan.accountNonce, '7');
  h.api.rpc.system.accountNextIndex = async () => val(8);
  await assert.rejects(prepared.execute(), error => error.code === 'WALLET_ACCOUNT_NONCE_CHANGED');
  assert.equal(prepared.plan.accountNonce, '7'); assert.deepEqual(h.counts.hooks, []);
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
  await assert.rejects(prepared.execute(), error => error.code === 'WALLET_RUN_ALREADY_ATTEMPTED');
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
});

test('a different-wallet signature cannot broadcast the prepared call', async () => {
  const h = harness({ badSignature: true }); const prepared = await h.adapter.prepare(draft, h.hooks);
  await assert.rejects(() => prepared.execute(), /WALLET_SIGNATURE_INVALID/);
  assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 0);
  assert.deepEqual(h.counts.hooks, ['wallet-sign']);
});

test('independent same-account submissions recheck the consumed nonce before the next wallet prompt', async () => {
  const first = harness(); const second = harness(); let release; let entered;
  const waiting = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  const originalWatch = first.sdk.watchTransaction;
  first.sdk.watchTransaction = async (...args) => { entered(); await gate; second.api.rpc.system.accountNextIndex = async () => val(8); return originalWatch(...args); };
  const a = await first.adapter.prepare(draft, first.hooks); const b = await second.adapter.prepare(draft, second.hooks);
  const one = assert.rejects(a.execute(), /FIXTURE_DONE_AFTER_ONE_CHAIN_CALL/);
  await waiting; const two = assert.rejects(b.execute(), error => error.code === 'WALLET_ACCOUNT_NONCE_CHANGED');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.counts.signature, 1); assert.equal(second.counts.signature, 0);
  release(); await Promise.all([one, two]);
  assert.equal(first.counts.broadcast, 1); assert.equal(second.counts.broadcast + second.counts.posts, 0);
  assert.equal(b.plan.accountNonce, '7');
});

test('a mortal transaction expiring while the wallet prompt is pending is never broadcast or replaced', async () => {
  const h = harness(); const originalSign = h.hooks.signPayload;
  let release; let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  h.hooks.signPayload = async payload => { entered(); await gate; return originalSign(payload); };
  const prepared = await h.adapter.prepare(draft, h.hooks);
  const executing = prepared.execute(); await waiting;
  assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 0);
  h.advanceChain({ block: 164n }); // The 64-block era born at block 100 has died.
  release();
  await assert.rejects(() => executing, /WALLET_APPROVAL_EXPIRED/);
  assert.deepEqual(h.counts.hooks, ['wallet-sign']);
  assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.posts, 0); assert.equal(h.counts.disconnect, 1);
  await assert.rejects(() => prepared.execute(), /WALLET_RUN_ALREADY_ATTEMPTED/);
  assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 0);
});

test('fee growth while the wallet prompt is pending is rechecked after signing and prevents broadcast', async () => {
  const h = harness(); const originalSign = h.hooks.signPayload;
  let release; let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  h.hooks.signPayload = async payload => { entered(); await gate; return originalSign(payload); };
  const prepared = await h.adapter.prepare(draft, h.hooks);
  assert.equal(prepared.plan.feeAllowanceRaw, '100'); assert.equal(h.counts.feeReads, 1);
  const executing = prepared.execute(); await waiting;
  assert.equal(h.counts.feeReads, 2); assert.equal(h.counts.broadcast, 0);
  h.advanceChain({ block: 101n, fee: 101n });
  release();
  await assert.rejects(() => executing, error => {
    assert.equal(error.code, 'WALLET_FEE_ALLOWANCE_EXCEEDED'); assert.equal(error.feeEstimateRaw, '101'); return true;
  });
  assert.equal(h.counts.feeReads, 3); assert.deepEqual(h.counts.hooks, ['wallet-sign']);
  assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.posts, 0);
  await assert.rejects(() => prepared.execute(), /WALLET_RUN_ALREADY_ATTEMPTED/);
  assert.equal(h.counts.broadcast, 0);
});

test('automatic SDK recovery calls are refused without signing or broadcasting', async () => {
  const h = harness({ performRecovery: true }); const prepared = await h.adapter.prepare(draft, h.hooks);
  await assert.rejects(() => prepared.execute(), /WALLET_AUTOMATIC_RECOVERY_REFUSED/);
  assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.posts, 0);
});

test('fee growth before a wallet prompt reports the exact estimate with no signing or broadcast', async () => {
  const h = harness(); const prepared = await h.adapter.prepare(draft, h.hooks);
  h.advanceChain({ fee: 101n });
  await assert.rejects(prepared.execute(), error => {
    assert.equal(error.code, 'WALLET_FEE_ALLOWANCE_EXCEEDED'); assert.equal(error.feeEstimateRaw, '101'); return true;
  });
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0); assert.deepEqual(h.counts.hooks, []);
});

test('fee allowance, minimum escrow and available balance refuse before preview or signature', async () => {
  for (const [config, changes, code] of [[{ fee: 101n }, {}, 'WALLET_FEE_ALLOWANCE_EXCEEDED'], [{}, { maxCostRaw: '1199' }, 'WALLET_ESCROW_TOO_LOW'], [{ balance: 2100n }, {}, 'WALLET_BALANCE_INSUFFICIENT']]) {
    const h = harness(config); await assert.rejects(() => h.adapter.prepare({ ...draft, ...changes }, h.hooks), error => {
      assert.match(error.message, new RegExp(code));
      if (code === 'WALLET_ESCROW_TOO_LOW') assert.equal(error.minimumEscrowRaw, '1200');
      if (code === 'WALLET_FEE_ALLOWANCE_EXCEEDED') assert.equal(error.feeEstimateRaw, '101');
      return true;
    });
    assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.saved.length, 0);
  }
});

test('Closed channel storage alone never becomes finalized settlement evidence', async () => {
  const h = harness(); const observed = await h.adapter.reconcile({ intent });
  assert.equal(observed.kind, 'UNKNOWN'); assert.equal(observed.channelState, 'Closed');
  assert.equal(observed.settlementVerification, 'NOT_VERIFIED'); assert.equal(h.counts.broadcast, 0);
});

test('PendingAck and Open reconciliation reports finalized state without an expensive terminal scan', async () => {
  for (const state of ['PendingAck', 'Open']) {
    const h = harness({ state });
    h.api.rpc.chain.getBlockHash = async () => assert.fail('An unclosed finalized channel needs no historical scan');
    h.advanceChain({ block: 5000n });
    const result = await h.adapter.reconcile({ intent });
    assert.equal(result.kind, 'UNKNOWN'); assert.equal(result.channelState, state); assert.equal(result.channelId, intent.channelId);
    assert.equal(result.finalizedBlock, '5000'); assert.equal(result.settlementVerification, 'NOT_VERIFIED');
    assert.equal(result.reason, 'EXACT_TERMINAL_EVENT_NOT_OBSERVED');
    assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
  }
});

test('reconciliation requires the exact finalized cooperative claim and miner-signed transaction', async () => {
  const claim = { channelId: zero, finalRoot: zero, aggregateGn: '10', claimedMeasuredRoot: zero, agentReceiptSig: `0x${'44'.repeat(64)}`, transcriptRef: null };
  const args = [zero, zero, val(10), zero, claim.agentReceiptSig, none];
  const tx = { isSigned: true, signer: val(other.address), hash: hash(), method: { section: 'computeChannel', method: 'settle', args } };
  const events = [{ phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
    event: { section: 'computeChannel', method: 'Settled', data: [zero, val(1990), val(10), val(10), { isTrue: true }] } }];
  const h = harness({ chainCall: tx, events });
  const observed = await h.adapter.reconcile({ intent, claim });
  assert.equal(observed.kind, 'SETTLED'); assert.equal(observed.settlementVerification, 'FINALIZED_EXACT');
  assert.equal(observed.minerPaidRaw, '1990'); assert.equal(h.counts.signature, 0); assert.equal(h.counts.posts, 0);
  const mismatch = harness({ chainCall: { ...tx, signer: val(pair.address) }, events });
  await assert.rejects(() => inspectFinalized({ api: mismatch.api, sdk: mismatch.sdk, intent, claim }), /WALLET_SETTLEMENT_MISMATCH/);
});

test('finalized escrow accounting includes only exact same-channel same-extrinsic validator and audit fees', async () => {
  const claim = { channelId: zero, finalRoot: zero, aggregateGn: '10', claimedMeasuredRoot: zero,
    agentReceiptSig: `0x${'44'.repeat(64)}`, transcriptRef: null };
  const tx = { isSigned: true, signer: val(other.address), hash: hash(), method: { section: 'computeChannel', method: 'settle',
    args: [zero, zero, val(10), zero, claim.agentReceiptSig, none] } };
  const entry = (method, data, index = 0) => ({ phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => index } },
    event: { section: 'computeChannel', method, data } });
  const settled = entry('Settled', [zero, val(1700), val(0), val(10), { isTrue: true }]);
  const validator = (amount = 280, channel = zero, index = 0) => entry('ValidatorFeeAccrued', [channel, val(pair.address), val(other.address), val(amount)], index);
  const audit = (amount = 20, channel = zero, index = 0) => entry('AuditFeeEarmarked', [channel, val(amount)], index);
  const valid = harness({ chainCall: tx, events: [validator(), audit(), settled] });
  const observed = await valid.adapter.reconcile({ intent, claim });
  assert.equal(observed.settlementVerification, 'FINALIZED_EXACT');
  assert.equal(observed.minerPaidRaw, '1700'); assert.equal(observed.burnedRaw, '0');
  assert.equal(observed.validatorFeeRaw, '280'); assert.equal(observed.auditFeeRaw, '20');
  assert.equal(valid.counts.signature + valid.counts.broadcast + valid.counts.posts, 0);
  for (const fees of [[validator()], [validator(281), audit()], [validator(-280), audit(580)],
    [validator(280, `0x${'22'.repeat(32)}`), audit()], [validator(280, zero, 1), audit()], [validator(), audit(20, zero, 1)]]) {
    const invalid = harness({ chainCall: tx, events: [...fees, settled] });
    await assert.rejects(invalid.adapter.reconcile({ intent, claim }), /WALLET_SETTLEMENT_MISMATCH/);
    assert.equal(invalid.counts.signature + invalid.counts.broadcast + invalid.counts.posts, 0);
  }
});
