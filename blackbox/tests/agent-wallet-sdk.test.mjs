import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blake2AsU8a, cryptoWaitReady, decodeAddress, encodeAddress, signatureVerify, sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import { WalletSdkAdapter, inspectFinalized, freshFinalized, WALLET_RPC } from '../agent/wallet-sdk.mjs';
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

test('a successful RPC account read survives the removed local thirty-second timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(); const at = await h.api.at(); const original = at.query.system.account;
  let entered; const started = new Promise(resolve => { entered = resolve; });
  at.query.system.account = async () => { entered(); await new Promise(resolve => setTimeout(resolve, 45000)); return original(); };
  const pending = h.adapter.account(pair.address);
  await started; t.mock.timers.tick(45000);
  assert.equal((await pending).address, pair.address);
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
});

test('sequential reads and independent session leases reuse one RPC without disconnecting other work', async () => {
  const h = harness(); h.adapter.reuseConnection = true;
  // Real ApiPromise namespaces are callable objects with attached RPC/pallets.
  h.api.rpc = Object.assign(() => {}, h.api.rpc); h.api.tx = Object.assign(() => {}, h.api.tx);
  const first = await h.adapter.connection(); const second = await h.adapter.connection();
  assert.equal(first.api.rpc, h.api.rpc); assert.equal(first.api.tx, h.api.tx);
  assert.equal(h.counts.connect, 1);
  await first.api.disconnect(); assert.equal(h.counts.disconnect, 0);
  await assert.rejects(h.adapter.closeConnection(), /WALLET_BUSY/);
  await second.api.disconnect();
  await h.adapter.account(pair.address); await h.adapter.account(pair.address);
  assert.equal(h.counts.connect, 1); assert.equal(h.counts.disconnect, 0);
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
  await h.adapter.closeConnection(); assert.equal(h.counts.disconnect, 1);
});

test('wallet adapter refuses wrong genesis and unsupported runtime before any signature', async () => {
  for (const options of [{ badGenesis: true }, { badSpec: true }]) {
    const h = harness(options); await assert.rejects(() => h.adapter.account(pair.address));
    assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.disconnect, 1);
  }
});

test('one failed RPC lease cannot disconnect another lease still reading its initial head', async () => {
  const h = harness(); h.adapter.reuseConnection = true;
  let release; let entered; let calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  h.api.rpc.chain.getFinalizedHead = async () => {
    if (++calls === 1) { entered(); await gate; return hash(); }
    throw new Error('FIXTURE_READ_FAILURE');
  };
  const pending = h.adapter.connection(); await started;
  await assert.rejects(h.adapter.connection(), /FIXTURE_READ_FAILURE/);
  assert.equal(h.counts.disconnect, 0);
  release(); const active = await pending;
  assert.equal(h.counts.connect, 1);
  await active.api.disconnect(); await h.adapter.closeConnection();
  assert.equal(h.counts.disconnect, 1);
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

test('a read-only preview may use an older head, while signing still requires the official SDK freshness rule', async () => {
  for (const lagMs of [17000, -17000]) {
    const h = harness(); const now = 1796040000000;
    h.api.consts.babe = { expectedBlockTime: val(1000) };
    (await h.api.at()).query.timestamp = { now: async () => val(now - lagMs) };
    h.sdk.assertFinalizedHeadFresh = assertFinalizedHeadFresh; h.adapter.now = () => now;
    const prepared = await h.adapter.prepare(draft, h.hooks);
    await assert.rejects(freshFinalized(h.api, h.sdk, () => now), error => error.code === 'WALLET_FINALITY_STALE');
    await prepared.dispose();
    assert.equal(h.counts.saved.length, 1); assert.deepEqual(h.counts.hooks, []);
    assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
  }
});

test('a persistently stale signing head waits read-only until explicit cancellation', async () => {
    const h = harness(); let checks = 0;
    let prepared;
    h.sdk.assertFinalizedHeadFresh = async () => { if (++checks === 4) await prepared.dispose(); throw new Error('fixture private RPC diagnostic'); };
    prepared = await h.adapter.prepare(draft, h.hooks);
    await assert.rejects(prepared.execute(), error => error.code === 'WALLET_EXECUTION_STOPPED');
    assert.equal(h.counts.broadcast + h.counts.posts, 0);
    assert.equal(h.counts.signature, 0); assert.equal(checks, 4);
    assert.deepEqual(h.counts.hooks, []);
});

test('transient stale observations refresh the finalized head without repeating a signature or submission', async () => {
  for (const staleSamples of [1, 4]) {
    const h = harness(); let checks = 0;
    h.sdk.assertFinalizedHeadFresh = async () => {
      if (++checks <= staleSamples) { h.advanceChain({ block: 101n }); throw new Error('fixture transient stale head'); }
    };
    const prepared = await h.adapter.prepare(draft, h.hooks);
    await assert.rejects(prepared.execute(), /FIXTURE_DONE_AFTER_ONE_CHAIN_CALL/);
    assert.equal(checks, staleSamples + 1); assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 1);
    assert.deepEqual(h.counts.hooks, ['wallet-sign', 'chain-submit']);
  }
});

test('RPC connection failures retain a fixed public network cause without private diagnostics', async () => {
  const h = harness(); h.adapter.connect = async () => { throw new Error('PRIVATE_RPC_TOKEN connection failed'); };
  await assert.rejects(h.adapter.prepare(draft, h.hooks), error => error.code === 'WALLET_NETWORK_UNAVAILABLE');
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
});

test('freshness uses the already decoded exact-head view instead of repeating metadata RPC reads', async () => {
  const h = harness(); const original = h.api.at; let views = 0; let checks = 0;
  h.api.at = async (head, version) => { views++; assert.equal(version.specVersion.toString(), '1014040'); return original(head); };
  h.sdk.assertFinalizedHeadFresh = async (api, head) => {
    checks++; const before = views; await api.at(head); assert.equal(views, before);
  };
  const prepared = await h.adapter.prepare(draft, h.hooks);
  assert.equal(views, 2); assert.equal(checks, 0);
  await assert.rejects(prepared.execute(), /FIXTURE_DONE_AFTER_ONE_CHAIN_CALL/);
  assert.equal(views, 5); assert.equal(checks, 1);
});

function rawSigningFixture(h, { stamp, runtime = {} }) {
  h.api.consts.babe = { expectedBlockTime: val(1000) };
  h.api.query = { timestamp: { now: { key: () => '0x1234' } } };
  h.api.rpc.chain.getHeader.raw = async head => { assert.equal(head.toHex(), zero); return { number: '0x64' }; };
  h.api.rpc.state.getRuntimeVersion.raw = async head => {
    assert.equal(head.toHex(), zero);
    return { specVersion: 1014040, transactionVersion: 2, specName: 'flop-testnet', ...runtime };
  };
  h.api.rpc.state.getStorage = { raw: async (key, head) => {
    assert.equal(key, '0x1234'); assert.equal(head.toHex(), zero);
    if (typeof stamp === 'string') return stamp;
    const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt(stamp)); return `0x${buffer.toString('hex')}`;
  } };
  h.sdk.assertFinalizedHeadFresh = assertFinalizedHeadFresh;
}

test('signing freshness samples time at head observation while raw metadata reads run in parallel', async () => {
  const h = harness(); const initial = 1796040000000; let clock = initial;
  rawSigningFixture(h, { stamp: initial - 11000 });
  const original = h.api.rpc.state.getRuntimeVersion.raw;
  h.api.rpc.state.getRuntimeVersion.raw = async head => { await new Promise(resolve => setImmediate(resolve)); clock += 9000; return original(head); };
  h.api.at = async () => assert.fail('The signing snapshot must not request historical metadata');
  const view = await freshFinalized(h.api, h.sdk, () => clock);
  assert.equal(view.block, 100n); assert.equal(view.specVersion, 1014040);
  assert.equal(clock, initial + 9000);
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
});

test('raw signing snapshots still reject stale/future/missing timestamps, wrong network and unsupported runtime', async () => {
  const now = 1796040000000;
  for (const [config, code] of [
    [{ stamp: now - 17000 }, 'WALLET_FINALITY_STALE'], [{ stamp: now + 17000 }, 'WALLET_FINALITY_STALE'],
    [{ stamp: '0x00' }, 'WALLET_FINALITY_STALE'], [{ stamp: now, runtime: { specVersion: 999 } }, 'WALLET_RUNTIME_UNSUPPORTED'],
    [{ stamp: now, runtime: { transactionVersion: 3 } }, 'WALLET_RUNTIME_UNSUPPORTED'],
  ]) {
    const h = harness(); rawSigningFixture(h, config);
    await assert.rejects(freshFinalized(h.api, h.sdk, () => now), error => error.code === code);
    assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
  }
  const wrong = harness({ badGenesis: true }); rawSigningFixture(wrong, { stamp: now });
  await assert.rejects(freshFinalized(wrong.api, wrong.sdk, () => now), /NETWORK_IDENTITY_UNVERIFIED/);
});

test('raw signing timestamp success cannot bypass the best-versus-finalized block guard', async () => {
  const h = harness(); const now = 1796040000000;
  rawSigningFixture(h, { stamp: now }); h.adapter.now = () => now;
  const prepared = await h.adapter.prepare(draft, h.hooks);
  h.advanceChain({ block: 140n });
  await assert.rejects(prepared.execute(), /WALLET_FINALITY_STALE/);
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

test('fee growth while the wallet prompt is pending does not activate the removed local allowance gate', async () => {
  const h = harness(); const originalSign = h.hooks.signPayload;
  let release; let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  h.hooks.signPayload = async payload => { entered(); await gate; return originalSign(payload); };
  const prepared = await h.adapter.prepare(draft, h.hooks);
  assert.equal(prepared.plan.feeAllowanceRaw, '100'); assert.equal(h.counts.feeReads, 1);
  const executing = prepared.execute(); await waiting;
  assert.equal(h.counts.feeReads, 1); assert.equal(h.counts.broadcast, 0);
  h.advanceChain({ block: 101n, fee: 101n });
  release();
  await assert.rejects(() => executing, /FIXTURE_DONE_AFTER_ONE_CHAIN_CALL/);
  assert.equal(h.counts.feeReads, 1); assert.deepEqual(h.counts.hooks, ['wallet-sign', 'chain-submit']);
  assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 1); assert.equal(h.counts.posts, 0);
  await assert.rejects(() => prepared.execute(), /WALLET_RUN_ALREADY_ATTEMPTED/);
  assert.equal(h.counts.broadcast, 1);
});

test('automatic SDK recovery calls are refused without signing or broadcasting', async () => {
  const h = harness({ performRecovery: true }); const prepared = await h.adapter.prepare(draft, h.hooks);
  await assert.rejects(() => prepared.execute(), /WALLET_AUTOMATIC_RECOVERY_REFUSED/);
  assert.equal(h.counts.signature, 0); assert.equal(h.counts.broadcast, 0); assert.equal(h.counts.posts, 0);
});

test('fee estimates above a legacy allowance do not reject preparation or an approved opening', async () => {
  const h = harness(); const prepared = await h.adapter.prepare(draft, h.hooks);
  h.advanceChain({ fee: 101n });
  await assert.rejects(prepared.execute(), /FIXTURE_DONE_AFTER_ONE_CHAIN_CALL/);
  assert.equal(h.counts.signature, 1); assert.equal(h.counts.broadcast, 1);
  const expensive = harness({ fee: 101n }); const preview = await expensive.adapter.prepare(draft, expensive.hooks);
  assert.equal(preview.plan.feeEstimateRaw, '101'); await preview.dispose();
});

test('chain minimum escrow and available balance refuse before preview or signature', async () => {
  for (const [config, changes, code] of [[{}, { maxCostRaw: '1199' }, 'WALLET_ESCROW_TOO_LOW'], [{ balance: 2011n }, {}, 'WALLET_BALANCE_INSUFFICIENT']]) {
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

test('historical reconciliation skips decoding unrelated raw event blocks without an application history cutoff', async () => {
  const h = harness(); h.advanceChain({ block: 4200n });
  let metadataReads = 0; let storageReads = 0;
  const originalAt = h.api.at;
  h.api.at = async (...args) => { metadataReads++; return originalAt(...args); };
  h.api.query = { system: { events: { key: () => '0x1234' } } };
  h.api.rpc.state.getStorage = async () => { storageReads++; return { toHex: () => '0x0000' }; };
  const result = await inspectFinalized({ api: h.api, sdk: h.sdk, intent });
  assert.equal(result.reason, 'EXACT_TERMINAL_EVENT_NOT_OBSERVED');
  assert.equal(storageReads, 4101); assert.equal(metadataReads, 1);
  assert.equal(h.counts.signature + h.counts.broadcast + h.counts.posts, 0);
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

test('fee projections use same-channel same-extrinsic events without gating an exact finalized claim on fee allocation shape', async () => {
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
    const changed = harness({ chainCall: tx, events: [...fees, settled] });
    const result = await changed.adapter.reconcile({ intent, claim });
    assert.equal(result.settlementVerification, 'FINALIZED_EXACT');
    assert.equal(changed.counts.signature + changed.counts.broadcast + changed.counts.posts, 0);
  }
});
