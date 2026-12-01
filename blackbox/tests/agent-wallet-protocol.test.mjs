import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import * as official from '@flop-labs/sdk';
import * as crypto from '@polkadot/util-crypto';
import * as util from '@polkadot/util';
import { WalletSdkAdapter, WALLET_RPC, WALLET_SDK_VERSION } from '../agent/wallet-sdk.mjs';
import { TESTNET_GENESIS } from '../agent/gateway.mjs';
import { classifyWalletFailure } from '../agent/wallet-service.mjs';
import { createMinerFetch } from '../agent/wallet-network.mjs';

const entry = import.meta.resolve('@flop-labs/sdk');
const [runtime, http, auth, submitter, compat] = await Promise.all([
  import(new URL('./compute-channel/direct-session-chain.js', entry)),
  import(new URL('./compute-channel/transport-http.js', entry)),
  import(new URL('./compute-channel/session-auth.js', entry)),
  import(new URL('./compute-channel/flop-submitter.js', entry)),
  import(new URL('./runtime-compatibility.js', entry)),
]);
const cc = official.computeChannel;
await crypto.cryptoWaitReady();
const raw = hex => util.hexToU8a(hex);
const hex = value => util.u8aToHex(value);
const codec = value => ({ toString: () => String(value), toJSON: () => typeof value === 'bigint' ? String(value) : value });
const hash = value => ({ toHex: () => value, toU8a: () => raw(value) });
const some = value => ({ isSome: true, unwrap: () => value });
const blockHash = `0x${'a1'.repeat(32)}`;
const openHash = `0x${'a2'.repeat(32)}`;
const settleHash = `0x${'a3'.repeat(32)}`;
const endpoint = 'https://fixture-miner.example';
const challenge = 'fixture-only-auth-challenge';
const reply = 'A verified fixture response.';

async function finishMocked(t, pending) {
  let done = false; const result = pending.finally(() => { done = true; });
  for (let step = 0; step < 500 && !done; step++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  assert.equal(done, true, 'the mocked finality polling must complete');
  return result;
}

// Funding and enclave identities are synthetic; no RPC or HTTP request leaves this fixture.
function fixturePair(seed) {
  const pair = crypto.sr25519PairFromSeed(new Uint8Array(32).fill(seed));
  return { address: crypto.encodeAddress(pair.publicKey, 42),
    sign: payload => `0x${Buffer.from([1, ...crypto.sr25519Sign(payload, pair)]).toString('hex')}` };
}

function protocolHarness({ corruptReceipt = false, postFailure, malformedOpen = false, pendingAck = false, wireTurnDelayMs,
  visibilityFailures = 0, openFailureBody, openAttemptsChanged, wireDelayPhase, wireDelayMs,
  holdCloseResponse = false, closeReadFailure = false, closeReportedTxHash = settleHash, reuseConnection = false, rawSigning = false } = {}) {
  const funding = fixturePair(71); const miner = fixturePair(72);
  const enclave = cc.SessionKey.fromSeed(new Uint8Array(32).fill(73));
  const identity = { requestedSlug: 'fixture/model', registryModel: 'Fixture', registryVersion: '1',
    backendModelName: 'fixture-backend', modelHash: new Uint8Array(32).fill(1),
    measuredRoot: new Uint8Array(32).fill(2), decodePolicyHash: new Uint8Array(32).fill(3), precision: 1 };
  const identityWire = { ...identity, modelHash: hex(identity.modelHash), measuredRoot: hex(identity.measuredRoot),
    decodePolicyHash: hex(identity.decodePolicyHash) };
  const counts = { connects: 0, signatures: 0, broadcasts: 0, disconnects: 0, posts: [], authRequests: [], writes: [], saved: [], timeline: [],
    failedBodyReads: 0, failedBodyCancels: 0, snapshots: 0, publicProbes: 0 };
  const seenAuthNonces = new Set();
  let turnStarted;
  const whenTurnStarted = new Promise(resolve => { turnStarted = resolve; });
  const delayedRequests = []; let wireWaiter;
  const waitForDelayedRequest = () => delayedRequests.length ? Promise.resolve(delayedRequests.shift())
    : new Promise(resolve => { wireWaiter = resolve; });
  const encodedPayload = new Uint8Array(300).fill(19);
  let privateIntent; let agentKey; let host; let settledClaim; let generatedReceipt;
  const at = {
    consts: { computeChannel: { unconsentedReservationTariff: codec(1), maxUnconsentedSessionBlocks: codec(1200) },
      balances: { existentialDeposit: codec(10) } },
    query: {
      system: { account: async () => ({ data: { free: codec(10000), frozen: codec(0) } }),
        events: async () => settledClaim ? [{ phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
          event: { section: 'computeChannel', method: 'Settled', data: [raw(privateIntent.channelId), codec(1990), codec(10), codec(settledClaim.aggregateGn), { isTrue: true }] } }] : [] },
      timestamp: { now: async () => codec(Date.now()) },
      computeChannel: { channels: async () => {
        if (closeReadFailure && counts.posts.includes('/session/close')) throw Object.assign(new Error('WALLET_READ_TIMEOUT'), { code: 'WALLET_READ_TIMEOUT' });
        return some({ state: { type: settledClaim ? 'Closed' : 'Open' } });
      } },
    },
  };
  const api = {
    genesisHash: hash(TESTNET_GENESIS), consts: { system: { blockHashCount: codec(100) }, babe: { expectedBlockTime: codec(1000) } },
    at: async () => at,
    rpc: { chain: { getFinalizedHead: async () => hash(blockHash), getHeader: async () => ({ number: codec(settledClaim ? 101 : 100) }),
      getBlockHash: async () => hash(blockHash), getBlock: async () => ({ block: { extrinsics: [{
        isSigned: true, signer: codec(miner.address), hash: hash(settleHash),
        method: { section: 'computeChannel', method: 'settle', args: [settledClaim.channelId, settledClaim.finalRoot,
          codec(settledClaim.aggregateGn), settledClaim.claimedMeasuredRoot, settledClaim.agentReceiptSig, { isSome: false }] },
      }] } }) },
    state: { getRuntimeVersion: async () => ({ specVersion: codec(1014042), transactionVersion: codec(2), specName: codec('flop-testnet') }) },
    system: { accountNextIndex: async () => codec(7) } },
    registry: { createType: type => type === 'ExtrinsicPayload' ? { toU8a: () => encodedPayload } : { death: birth => birth + 64 } },
    tx: { computeChannel: { forceOpen: (...args) => {
      agentKey = args[5];
      return { method: { toHex: () => '0x010203' }, hash: hash(openHash), paymentInfo: async () => ({ partialFee: codec(2) }),
        signAsync: async (address, options) => {
          counts.signatures++;
          assert.equal(address, funding.address); assert.equal(options.nonce, '7'); assert.equal(options.tip, 0);
          await options.signer.signPayload({ address, method: '0x010203', genesisHash: TESTNET_GENESIS,
            blockHash, transactionVersion: '0x02', nonce: '0x07', specVersion: '1014042', tip: '0x00', version: 4 });
        },
        send: callback => {
          counts.broadcasts++; counts.timeline.push('broadcast');
          const data = [codec(privateIntent.channelId), codec(120), codec(2000)];
          data.names = ['channel_id', 'ack_deadline', 'escrow'];
          callback({ txHash: hash(openHash), status: { isFinalized: true, asFinalized: hash(blockHash) },
            events: [{ event: { section: 'computeChannel', method: 'ForceOpenRequested', data } }] });
          return () => {};
        } };
    } } },
    disconnect: async () => { counts.disconnects++; },
  };
  if (rawSigning) {
    api.query = { timestamp: { now: { key: () => '0x1234' } } };
    api.rpc.chain.getHeader.raw = async head => { assert.equal(head.toHex(), blockHash); return { number: '0x64' }; };
    api.rpc.state.getRuntimeVersion.raw = async head => {
      assert.equal(head.toHex(), blockHash); return { specVersion: 1014042, transactionVersion: 2, specName: 'flop-testnet' };
    };
    api.rpc.state.getStorage = { raw: async (key, head) => {
      assert.equal(key, '0x1234'); assert.equal(head.toHex(), blockHash);
      const encoded = Buffer.alloc(8); encoded.writeBigUInt64LE(BigInt(Date.now())); return `0x${encoded.toString('hex')}`;
    } };
  }
  const sdk = { ...official, ...cc, ...runtime, ...http, ...auth, ...submitter, ...compat, ...crypto, ...util,
    // The fixture replaces chain discovery only. Session orchestration, cryptographic
    // receipt verification, transaction watcher and every HTTP codec remain official.
    readMinerCapacity: async () => ({ fits: true, rate: 1n }),
    createDirectSessionRuntime: async () => ({
      agentAddress: funding.address, genesisHash: raw(TESTNET_GENESIS), maxDuration: 1200n, basePerTurn: 1n,
      resolveIdentity: async () => identity, minerCalibrated: async () => true,
      snapshot: async () => ({ block: pendingAck && ++counts.snapshots > 1 ? 121n : 100n, channel: {
        state: pendingAck ? 'PendingAck' : 'Open', miner: miner.address, agentKey, enclaveKey: pendingAck ? new Uint8Array(32) : enclave.publicKey,
        ...identity, escrow: 2000n, openedAt: 100n, authoredOpenedAt: 100n, maxDuration: 1200n,
        snapshotCap: 1000000n, currentCap: 1000000n, pricePerGn: 1n,
      } }),
    }),
  };
  const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fixtureFetch = (_endpoint, access) => async (url, request = {}) => {
    assert.equal(new URL(url).origin, endpoint);
    const path = new URL(url).pathname; const method = request.method ?? 'GET'; const headers = new Headers(request.headers);
    if (method === 'GET' && !headers.has('x-flop-signature')) {
      assert.equal(path, '/session/info');
      counts.publicProbes++;
      return new Response('', { status: 401, headers: { 'x-flop-session-challenge': challenge } });
    }
    assert.equal(access.allowPost, true);
    assert.equal(headers.get('x-flop-channel'), privateIntent.channelId);
    assert.equal(headers.get('x-flop-challenge'), challenge);
    const nonce = headers.get('x-flop-nonce'); assert.equal(seenAuthNonces.has(nonce), false); seenAuthNonces.add(nonce);
    const signed = auth.sessionRequestMessage(privateIntent.channelId, method, path, request.body ?? '',
      headers.get('x-flop-timestamp'), nonce, challenge);
    assert.equal(cc.verify(agentKey, signed, raw(headers.get('x-flop-signature'))), true);
    counts.authRequests.push(`${method} ${path}`);
    if (method === 'GET') {
      assert.equal(path, '/session/info');
      return json({ minerAddress: miner.address, enclaveKey: hex(enclave.publicKey), model: identity.requestedSlug,
        modelHash: hex(identity.modelHash), is_ready: true, maxUnackedGn: '0', modelIdentity: identityWire });
    }
    assert.equal(method, 'POST');
    const previousOpens = counts.posts.filter(value => value === '/session/open').length;
    assert.ok(!counts.posts.includes(path) || (path === '/session/open' && visibilityFailures > 0), 'paid turns and other miner POSTs are one-shot');
    counts.posts.push(path); counts.timeline.push(path);
    const body = JSON.parse(request.body);
    assert.equal(body.channelId, privateIntent.channelId);
    if (path === '/session/open') {
      openAttemptsChanged?.(previousOpens + 1);
      if (previousOpens < visibilityFailures) return new Response(JSON.stringify({ error: 'channel not found on-chain' }), { status: 400 });
      if (openFailureBody !== undefined) return new Response(openFailureBody, { status: 400 });
    }
    if (postFailure && path === `/session/${postFailure.phase}`) {
      const response = new Response('PRIVATE_MINER_TOKEN /private/path {not-json}', { status: postFailure.status });
      const read = response.body.getReader.bind(response.body); const cancel = response.body.cancel.bind(response.body);
      response.body.getReader = (...args) => { counts.failedBodyReads++; return read(...args); };
      response.body.cancel = (...args) => { counts.failedBodyCancels++; return cancel(...args); };
      return response;
    }
    if (malformedOpen && path === '/session/open') return new Response('PRIVATE_MINER_TOKEN {not-json}', { status: 200 });
    if (path === '/session/open') {
      assert.equal(body.agentKey, hex(agentKey));
      host = new cc.MinerSessionHost(raw(privateIntent.channelId), enclave, cc.QWEN2_5_0_5B, 1,
        agentKey, () => BigInt(Date.now()), undefined, identity.decodePolicyHash, 0n, identity);
      return json({ ok: true });
    }
    if (path === '/session/turn') {
      generatedReceipt = await host.serveTurn({ infer: async input => {
        const envelope = cc.decodeChatTurnEnvelope(input);
        assert.equal(envelope.model, identity.requestedSlug);
        assert.equal(envelope.max_tokens, 700, 'the authenticated /session/turn payload reaches the miner below its 1000-token guidance');
        assert.deepEqual(envelope.messages, [{ role: 'user', content: 'A synthetic public task.' }]);
        return { output: new TextEncoder().encode(reply), promptTokens: 2n, generatedTokens: 2n,
          finishReason: 'stop', modelIdentity: identity };
      } }, { input: raw(body.input) });
      const receipt = http.encodeTurnReceipt(generatedReceipt);
      if (corruptReceipt) receipt.enclaveSig = `0x${'00'.repeat(64)}`;
      return json(receipt);
    }
    if (path === '/session/ack') {
      assert.ok(counts.timeline.includes('save-verified'), 'verified output is durable before payment acknowledgement');
      host.recordAck({ ...body, leafHash: raw(body.leafHash), agentSig: raw(body.agentSig), agentSendMs: BigInt(body.agentSendMs),
        agentRecvMs: BigInt(body.agentRecvMs), scoredLatencyMs: BigInt(body.scoredLatencyMs) });
      return json({ ok: true });
    }
    if (path === '/session/checkpoint') {
      host.recordCheckpoint({ ...body, finalRoot: raw(body.finalRoot), aggregateGn: BigInt(body.aggregateGn),
        payable: BigInt(body.payable), agentReceiptSig: raw(body.agentReceiptSig) });
      assert.equal(host.unackedGn(), 0n); assert.equal(host.lastCosignedCheckpoint().throughTurn, 0);
      return json({ ok: true });
    }
    if (path === '/session/close') {
      assert.equal(body.payable, '2000'); assert.equal(body.finalRoot, hex(host.finalRoot()));
      assert.equal(body.aggregateGn, host.aggregateGn().toString());
      assert.equal(host.verifyCooperativeReceipt(raw(body.agentReceiptSig), BigInt(body.payable)), true);
      host.validateCooperativePrefix(raw(body.agentReceiptSig), BigInt(body.payable));
      assert.equal(counts.saved.at(-1).claim.payable, 2000n, 'the exact cooperative claim is saved before close');
      settledClaim = { ...body, channelId: raw(body.channelId), finalRoot: raw(body.finalRoot), aggregateGn: BigInt(body.aggregateGn),
        claimedMeasuredRoot: raw(body.claimedMeasuredRoot), agentReceiptSig: raw(body.agentReceiptSig) };
      if (holdCloseResponse) await new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(Object.assign(new Error('MINER_REQUEST_ABORTED'), { code: 'MINER_REQUEST_ABORTED' })), { once: true });
      });
      return json({ settled: { channelId: body.channelId, minerPaid: '1990', burned: '10',
        aggregateGn: body.aggregateGn, cooperative: true, txHash: closeReportedTxHash } });
    }
    assert.fail(`unexpected fixture endpoint: ${path}`);
  };
  const minerFetch = wireTurnDelayMs === undefined && wireDelayPhase === undefined ? fixtureFetch : (origin, access) => createMinerFetch(origin, {
    ...access, resolver: async () => [{ address: '8.8.8.8', family: 4 }],
    requester: (options, callback) => {
      const request = new EventEmitter(); let timer; let destroyed = false;
      request.destroy = () => { destroyed = true; clearTimeout(timer); };
      request.end = body => {
        const deliver = async () => {
          try {
            const response = await fixtureFetch(origin, access)(`${origin}${options.path}`, {
              method: options.method, headers: options.headers, ...(body ? { body: body.toString() } : {}),
            });
            if (destroyed) return;
            const stream = Readable.fromWeb(response.body);
            stream.statusCode = response.status; stream.headers = Object.fromEntries(response.headers);
            callback(stream);
          } catch (error) { request.emit('error', error); }
        };
        const delayed = wireDelayPhase !== undefined && options.path === `/session/${wireDelayPhase}` && counts.broadcasts > 0;
        if (delayed) {
          timer = setTimeout(deliver, wireDelayMs);
          if (wireWaiter) { const resolve = wireWaiter; wireWaiter = null; resolve(options.path); }
          else delayedRequests.push(options.path);
        }
        else if (options.path === '/session/turn' && wireTurnDelayMs !== undefined) { timer = setTimeout(deliver, wireTurnDelayMs); turnStarted(); }
        else queueMicrotask(deliver);
      };
      return request;
    },
  });
  const adapter = new WalletSdkAdapter({ sdk, connect: async rpc => { assert.equal(rpc, WALLET_RPC); counts.connects++; return api; }, minerFetch, reuseConnection });
  const hooks = { saveIntent: async value => { privateIntent = value; counts.timeline.push('save-intent'); },
    beforeWrite: async (kind, metadata) => { counts.writes.push({ kind, ...metadata }); counts.timeline.push(kind); },
    signPayload: async () => ({ id: 1, signature: funding.sign(crypto.blake2AsU8a(encodedPayload, 256)) }),
    saveVerified: async (receipt, claim, savedReply) => { counts.saved.push({ receipt, claim, reply: savedReply }); counts.timeline.push('save-verified'); } };
  const draft = { address: funding.address, miner: miner.address, endpoint, model: identity.requestedSlug,
    prompt: 'A synthetic public task.', maxCostRaw: '2000', maxFeeRaw: '100' };
  return { adapter, hooks, draft, counts, whenTurnStarted, waitForDelayedRequest, getIntent: () => privateIntent };
}

test('an unaccepted open waits for miner chain visibility using the same body and fresh auth without replaying funding or inference', { timeout: 15000 }, async t => {
  const h = protocolHarness({ visibilityFailures: 1 });
  const prepared = await h.adapter.prepare(h.draft, h.hooks);
  t.after(() => prepared.dispose());
  const outcome = await prepared.execute();
  assert.equal(outcome.reply, reply); assert.equal(outcome.settlementVerification, 'FINALIZED_EXACT');
  assert.deepEqual(h.counts.posts, ['/session/open', '/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']);
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
  const opens = h.counts.writes.filter(value => value.path === '/session/open');
  assert.equal(opens.length, 2); assert.equal(opens[0].bodySha256, opens[1].bodySha256);
  assert.equal(opens[0].attempt, 1); assert.equal(opens[1].attempt, 2);
  assert.equal(opens[1].retryReason, 'CHANNEL_NOT_VISIBLE');
});

test('other open 400 bodies never authorize replay or disclose response diagnostics', { timeout: 15000 }, async t => {
  for (const openFailureBody of ['PRIVATE_TOKEN channel not found on-chain', '{"error":"capacity unavailable"}',
    '{"error":"channel not found on-chain but already accepted"}', '{"error":"channel not found on-chain","accepted":true}', 'x'.repeat(1025)]) {
    const h = protocolHarness({ openFailureBody }); const prepared = await h.adapter.prepare(h.draft, h.hooks);
    try {
      await assert.rejects(prepared.execute(), error => {
        assert.deepEqual(classifyWalletFailure(error), { code: 'WALLET_MINER_HTTP_REFUSED', minerPhase: 'open', minerHttpStatus: 400 }); return true;
      });
      assert.deepEqual(h.counts.posts, ['/session/open']);
      assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
    } finally { await prepared.dispose(); }
  }
});

test('a definitive channel-visibility refusal can wait beyond the removed local minute without replaying funding', { timeout: 15000 }, async t => {
  let now = Date.now();
  const h = protocolHarness({ visibilityFailures: 1, openAttemptsChanged: () => { now += 60001; } });
  h.adapter.now = () => now;
  const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
  const result = await prepared.execute();
  assert.equal(result.settlementVerification, 'FINALIZED_EXACT');
  assert.deepEqual(h.counts.posts, ['/session/open', '/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']);
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
});

test('stopping a miner visibility wait cancels its backoff before another HTTP attempt', { timeout: 15000 }, async t => {
  let openStarted; const firstOpen = new Promise(resolve => { openStarted = resolve; });
  const h = protocolHarness({ visibilityFailures: 100, openAttemptsChanged: openStarted });
  const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
  const outcome = prepared.execute().then(result => ({ result }), error => ({ error }));
  await firstOpen; await new Promise(resolve => setImmediate(resolve));
  await prepared.dispose();
  assert.equal(classifyWalletFailure((await outcome).error).code, 'WALLET_EXECUTION_STOPPED');
  assert.deepEqual(h.counts.posts, ['/session/open']);
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
});

test('a verified answer reaches durable persistence before an acknowledgement failure leaves payment unknown', { timeout: 15000 }, async t => {
  const h = protocolHarness({ postFailure: { phase: 'ack', status: 503 } });
  const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
  await assert.rejects(prepared.execute(), error => {
    assert.deepEqual(classifyWalletFailure(error), { code: 'WALLET_MINER_HTTP_REFUSED', minerPhase: 'ack', minerHttpStatus: 503 }); return true;
  });
  assert.equal(h.counts.saved.length, 1); assert.equal(h.counts.saved[0].reply, reply);
  assert.deepEqual(h.counts.posts, ['/session/open', '/session/turn', '/session/ack']);
  assert.ok(h.counts.timeline.indexOf('save-verified') < h.counts.timeline.indexOf('/session/ack'));
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
});

test('a valid slow miner response survives the former 15-second inner deadline and completes exact settlement', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = protocolHarness({ wireTurnDelayMs: 20000 });
  const prepared = await h.adapter.prepare(h.draft, h.hooks);
  t.after(() => prepared.dispose());
  const execution = prepared.execute().then(result => ({ result }), error => ({ error }));
  await h.whenTurnStarted;
  t.mock.timers.tick(20000);
  const outcome = await finishMocked(t, execution);
  assert.ifError(outcome.error);
  assert.equal(outcome.result.reply, reply);
  assert.equal(outcome.result.settlementVerification, 'FINALIZED_EXACT');
  assert.equal(h.counts.broadcasts, 1);
  assert.deepEqual(h.counts.posts, ['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']);
});

test('miner information, inference and close waits survive the removed local HTTP and session deadlines', { timeout: 15000 }, async t => {
  for (const [phase, delayMs, calls] of [['info', 20000, 2], ['turn', 90000, 1], ['close', 23 * 60 * 1000, 1]]) {
    await t.test(phase, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const h = protocolHarness({ wireDelayPhase: phase, wireDelayMs: delayMs });
      const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
      const pending = prepared.execute().then(result => ({ result }), error => ({ error }));
      for (let index = 0; index < calls; index++) {
        await h.waitForDelayedRequest();
        if (phase === 'close') assert.equal(h.counts.saved[0].reply, reply, 'the answer remains saved while close waits');
        t.mock.timers.tick(delayMs);
      }
      const outcome = await finishMocked(t, pending);
      assert.ifError(outcome.error); assert.equal(outcome.result.reply, reply);
      assert.equal(outcome.result.settlementVerification, 'FINALIZED_EXACT');
      assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
      assert.deepEqual(h.counts.posts, ['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']);
    });
  }
});

test('exact finalized settlement completes while the original close HTTP response remains pending', { timeout: 15000 }, async t => {
  const h = protocolHarness({ holdCloseResponse: true });
  const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
  const result = await prepared.execute();
  assert.equal(result.reply, reply); assert.equal(result.settlementVerification, 'FINALIZED_EXACT');
  assert.equal(result.observation.txHash, settleHash);
  assert.equal(h.counts.posts.filter(path => path === '/session/close').length, 1);
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
});

test('an unexpected HTTP settlement hash cannot override an exact finalized on-chain claim', { timeout: 15000 }, async t => {
  const h = protocolHarness({ closeReportedTxHash: `0x${'f1'.repeat(32)}` });
  const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
  const result = await prepared.execute();
  assert.equal(result.settlementVerification, 'FINALIZED_EXACT');
  assert.equal(result.observation.txHash, settleHash);
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
});

test('a finality read failure retains its primary cause without SDK recovery or a second close', { timeout: 15000 }, async t => {
  const h = protocolHarness({ closeReadFailure: true });
  const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
  await assert.rejects(prepared.execute(), error => {
    assert.deepEqual(classifyWalletFailure(error), { code: 'WALLET_READ_TIMEOUT' }); return true;
  });
  assert.equal(h.counts.saved[0].reply, reply);
  assert.equal(h.counts.posts.filter(path => path === '/session/close').length, 1);
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
});

test('pinned real SDK composes wallet funding, authenticated turn verification and exact finalized cooperative settlement', { timeout: 15000 }, async t => {
  assert.equal(WALLET_SDK_VERSION, '0.14.0');
  const h = protocolHarness(); const prepared = await h.adapter.prepare(h.draft, h.hooks);
  t.after(() => prepared.dispose());
  assert.equal(h.counts.signatures, 0); assert.equal(h.counts.broadcasts, 0); assert.deepEqual(h.counts.posts, []);
  assert.ok(h.getIntent().sessionSeed); assert.equal(Object.hasOwn(prepared.plan, 'sessionSeed'), false);
  assert.equal(JSON.stringify(prepared.plan).includes(h.getIntent().sessionSeed), false);
  const result = await prepared.execute();
  assert.equal(result.reply, reply); assert.equal(result.settlementVerification, 'FINALIZED_EXACT');
  assert.equal(result.observation.kind, 'SETTLED'); assert.equal(result.observation.txHash, settleHash);
  assert.equal(result.observation.minerPaidRaw, '1990'); assert.equal(result.observation.burnedRaw, '10');
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1); assert.equal(h.counts.disconnects, 1);
  assert.deepEqual(h.counts.posts, ['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']);
  assert.equal(h.counts.authRequests.length, 6); assert.equal(h.counts.saved.length, 2);
  assert.equal(h.counts.writes.filter(value => value.kind === 'wallet-sign').length, 1);
  assert.equal(h.counts.writes.filter(value => value.kind === 'chain-submit').length, 1);
  assert.equal(h.counts.writes.filter(value => value.kind === 'miner-post').length, 5);
  assert.ok(h.counts.timeline.indexOf('save-intent') < h.counts.timeline.indexOf('wallet-sign'));
  assert.ok(h.counts.timeline.indexOf('chain-submit') < h.counts.timeline.indexOf('broadcast'));
  await assert.rejects(() => prepared.execute(), /WALLET_RUN_ALREADY_ATTEMPTED/);
  assert.equal(h.counts.broadcasts, 1);
});

test('the real session SDK completes with a reused RPC lease and raw signing snapshot, releasing only its own connection', { timeout: 15000 }, async t => {
  const h = protocolHarness({ reuseConnection: true, rawSigning: true });
  const observer = await h.adapter.connection();
  const prepared = await h.adapter.prepare(h.draft, h.hooks); t.after(() => prepared.dispose());
  const result = await prepared.execute();
  assert.equal(result.settlementVerification, 'FINALIZED_EXACT');
  assert.equal(h.counts.connects, 1); assert.equal(h.counts.disconnects, 0);
  await assert.rejects(h.adapter.closeConnection(), /WALLET_BUSY/);
  await observer.api.disconnect(); await h.adapter.closeConnection();
  assert.equal(h.counts.disconnects, 1);
});

test('the real SDK rejects a corrupted enclave receipt without ACK, close or automatic chain recovery', { timeout: 15000 }, async t => {
  const h = protocolHarness({ corruptReceipt: true }); const prepared = await h.adapter.prepare(h.draft, h.hooks);
  t.after(() => prepared.dispose());
  await assert.rejects(() => prepared.execute(), /direct session failed/);
  assert.deepEqual(h.counts.posts, ['/session/open', '/session/turn']);
  assert.equal(h.counts.saved.length, 0); assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
  assert.equal(h.counts.writes.filter(value => value.kind === 'chain-submit').length, 1);
  assert.equal(h.counts.disconnects, 1);
});

test('a force-open that remains PendingAck reports its acknowledgement deadline without starting a miner session', { timeout: 15000 }, async t => {
  const h = protocolHarness({ pendingAck: true }); const prepared = await h.adapter.prepare(h.draft, h.hooks);
  t.after(() => prepared.dispose());
  assert.equal(h.counts.signatures, 0); assert.equal(h.counts.broadcasts, 0);
  await assert.rejects(prepared.execute(), error => {
    assert.deepEqual(official.computeChannel.getDirectSessionDiagnostics(error), {
      version: 1, failure: { stage: 'acknowledgement', code: 'ACK_TIMEOUT' },
      recovery: { stage: 'expire_force_open', code: 'UNCLASSIFIED', outcome: 'unknown' },
    });
    assert.deepEqual(classifyWalletFailure(error), { code: 'WALLET_MINER_ACK_TIMEOUT' }); return true;
  });
  assert.ok(h.counts.snapshots >= 3, 'the finalized observations cross the force-open acknowledgement deadline');
  assert.equal(h.counts.publicProbes, 1); assert.deepEqual(h.counts.authRequests, []); assert.deepEqual(h.counts.posts, []);
  assert.equal(h.counts.saved.length, 0); assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
  assert.deepEqual(h.counts.writes.map(value => value.kind), ['wallet-sign', 'chain-submit']);
  await assert.rejects(prepared.execute(), /WALLET_RUN_ALREADY_ATTEMPTED/); assert.equal(h.counts.broadcasts, 1);
});

test('the real SDK retains safe miner HTTP refusal details without reading error bodies or replaying paid work', { timeout: 15000 }, async t => {
  for (const postFailure of [{ phase: 'open', status: 409 }, { phase: 'turn', status: 413 }]) {
    await t.test(`${postFailure.phase} HTTP ${postFailure.status}`, async t => {
      const h = protocolHarness({ postFailure }); const prepared = await h.adapter.prepare(h.draft, h.hooks);
      t.after(() => prepared.dispose());
      await assert.rejects(prepared.execute(), error => {
        const failure = classifyWalletFailure(error);
        assert.deepEqual(failure, { code: 'WALLET_MINER_HTTP_REFUSED', minerPhase: postFailure.phase, minerHttpStatus: postFailure.status });
        assert.doesNotMatch(JSON.stringify(failure), /PRIVATE_|private\/path|not-json/); return true;
      });
      assert.deepEqual(h.counts.posts, postFailure.phase === 'open' ? ['/session/open'] : ['/session/open', '/session/turn']);
      assert.equal(h.counts.failedBodyReads, 0); assert.equal(h.counts.failedBodyCancels, 1);
      assert.equal(h.counts.saved.length, 0); assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
      assert.equal(h.counts.writes.filter(value => value.kind === 'chain-submit').length, 1);
      await assert.rejects(prepared.execute(), /WALLET_RUN_ALREADY_ATTEMPTED/);
      assert.equal(h.counts.broadcasts, 1);
    });
  }
});

test('a malformed successful miner open response retains its fixed primary failure instead of the blocked recovery', { timeout: 15000 }, async t => {
  const h = protocolHarness({ malformedOpen: true }); const prepared = await h.adapter.prepare(h.draft, h.hooks);
  t.after(() => prepared.dispose());
  await assert.rejects(prepared.execute(), error => {
    const failure = classifyWalletFailure(error);
    assert.deepEqual(failure, { code: 'WALLET_MINER_OPEN_FAILED', minerPhase: 'open' });
    assert.doesNotMatch(JSON.stringify(failure), /PRIVATE_|not-json/); return true;
  });
  assert.deepEqual(h.counts.posts, ['/session/open']); assert.equal(h.counts.saved.length, 0);
  assert.equal(h.counts.signatures, 1); assert.equal(h.counts.broadcasts, 1);
  assert.equal(h.counts.writes.filter(value => value.kind === 'chain-submit').length, 1);
});
