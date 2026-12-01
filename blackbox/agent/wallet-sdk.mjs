import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createMinerFetch } from './wallet-network.mjs';
import { TESTNET_GENESIS } from './gateway.mjs';

export const WALLET_SDK_VERSION = '0.14.0';
export const WALLET_RPC = 'wss://testnet.flop.network/';
const OPEN_VISIBILITY_INTERVAL_MS = 2000;
const hex32 = /^0x[0-9a-f]{64}$/i;
const decimal = /^(?:0|[1-9][0-9]*)$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const fail = code => Object.assign(new Error(code), { code });
const accountSubmissions = new Map();
async function submitForAccount(address, action) {
  // Separate runs may progress together; sequence the account's nonce-consuming
  // sign/send step so two approved previews cannot replace each other's nonce.
  const previous = accountSubmissions.get(address) ?? Promise.resolve();
  let release; const current = new Promise(resolve => { release = resolve; });
  accountSubmissions.set(address, current);
  await previous;
  try { return await action(); }
  finally { release(); if (accountSubmissions.get(address) === current) accountSubmissions.delete(address); }
}
const bytes = value => typeof value === 'string' ? Uint8Array.from(Buffer.from(value.replace(/^0x/, ''), 'hex'))
  : value instanceof Uint8Array ? value : value?.toU8a?.(true);
const hex = value => typeof value === 'string' ? value.toLowerCase() : `0x${Buffer.from(bytes(value)).toString('hex')}`;
const numberString = value => BigInt(value.toString()).toString();
const sameBytes = (a, b) => hex(a) === hex(b);
// The application adds no timer around RPC reads; provider errors and explicit disposal still propagate.
const waitRead = operation => operation;

// The SDK's one retryable open refusal means the worker has not seen the
// finalized channel yet. Read only this small fixed response; never retain it.
async function channelNotVisible(response) {
  if (response.status !== 400 || !response.body) return false;
  const reader = response.body.getReader(); let total = 0; const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 1024) return false;
      chunks.push(Buffer.from(value));
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (text === 'channel not found on-chain') return true;
    try {
      const value = JSON.parse(text);
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === 1 && value.error === 'channel not found on-chain';
    } catch { return false; }
  } catch { return false; }
  finally { try { await reader.cancel(); } catch {} reader.releaseLock(); }
}

// Internal ports are tied to the exact installed package version, never a network-loaded module.
async function loadSdk() {
  const entry = import.meta.resolve('@flop-labs/sdk');
  const manifest = JSON.parse(await readFile(new URL('../package.json', entry), 'utf8'));
  if (manifest.version !== WALLET_SDK_VERSION) throw fail('WALLET_SDK_PIN_MISMATCH');
  const [sdk, runtime, http, auth, submitter, compat, crypto, util] = await Promise.all([
    import('@flop-labs/sdk'), import(new URL('./compute-channel/direct-session-chain.js', entry)),
    import(new URL('./compute-channel/transport-http.js', entry)), import(new URL('./compute-channel/session-auth.js', entry)),
    import(new URL('./compute-channel/flop-submitter.js', entry)), import(new URL('./runtime-compatibility.js', entry)),
    import('@polkadot/util-crypto'), import('@polkadot/util'),
  ]);
  return { ...sdk, ...sdk.computeChannel, ...runtime, ...http, ...auth, ...submitter, ...compat, ...crypto, ...util };
}

async function finalized(api, sdk) {
  if (api.genesisHash.toHex().toLowerCase() !== TESTNET_GENESIS) throw fail('NETWORK_IDENTITY_UNVERIFIED');
  const head = await waitRead(api.rpc.chain.getFinalizedHead());
  const [header, runtime] = await waitRead(Promise.all([
    api.rpc.chain.getHeader(head), api.rpc.state.getRuntimeVersion(head),
  ]));
  const specVersion = Number(runtime.specVersion.toString());
  try { sdk.assertSupportedSpecVersion(specVersion); } catch { throw fail('WALLET_RUNTIME_UNSUPPORTED'); }
  if (!['flop-testnet', 'tzkv-runtime'].includes(runtime.specName.toString())
    || runtime.transactionVersion.toString() !== '2') throw fail('WALLET_RUNTIME_UNSUPPORTED');
  const at = await waitRead(api.at(head, runtime));
  return { head, at, block: BigInt(header.number.toString()), specVersion };
}

async function minimumEscrow(api, sdk, view, miner, duration) {
  const capacity = await waitRead(sdk.readMinerCapacity(api, miner, view.head));
  const tariff = view.at.consts.computeChannel?.unconsentedReservationTariff;
  const maximum = view.at.consts.computeChannel?.maxUnconsentedSessionBlocks;
  if (!capacity?.fits || !tariff || !maximum || duration > BigInt(maximum.toString())
    || capacity.rate <= 0n || BigInt(tariff.toString()) <= 0n) throw fail('WALLET_MINER_CAPACITY_UNAVAILABLE');
  return capacity.rate * (duration > 0n ? duration : 1n) * BigInt(tariff.toString());
}

async function assertFreshHead(api, sdk, head, now) {
  try { await waitRead(sdk.assertFinalizedHeadFresh(api, head, now)); }
  catch (cause) {
    if (cause?.code === 'WALLET_READ_TIMEOUT') throw cause;
    throw Object.assign(fail('WALLET_FINALITY_STALE'), { cause });
  }
}

// Raw RPC results avoid historical metadata lookups before the signing check.
// Match SDK signMortal's order: observe the head, then check its timestamp
// against the local time at that observation, before unrelated RPC work.
async function signingHead(api, sdk, now) {
  if (api.genesisHash.toHex().toLowerCase() !== TESTNET_GENESIS) throw fail('NETWORK_IDENTITY_UNVERIFIED');
  const head = await api.rpc.chain.getFinalizedHead(); const observedAt = now();
  const cached = { consts: api.consts, at: async requested => {
    const requestedHex = typeof requested === 'string' ? requested : requested?.toHex?.();
    if (requestedHex?.toLowerCase() !== head.toHex().toLowerCase()) throw fail('WALLET_FINALITY_STALE');
    return { query: { timestamp: { now: async () => {
      const raw = await api.rpc.state.getStorage.raw(api.query.timestamp.now.key(), head);
      if (typeof raw !== 'string' || !/^0x[0-9a-f]{16}$/i.test(raw)) throw fail('WALLET_FINALITY_STALE');
      const timestamp = Buffer.from(raw.slice(2), 'hex').readBigUInt64LE();
      return { toString: () => timestamp.toString() };
    } } } };
  } };
  const [header, runtime] = await Promise.all([
    api.rpc.chain.getHeader.raw(head), api.rpc.state.getRuntimeVersion.raw(head),
    assertFreshHead(cached, sdk, head, observedAt),
  ]);
  const specVersion = Number(runtime.specVersion);
  try { sdk.assertSupportedSpecVersion(specVersion); } catch { throw fail('WALLET_RUNTIME_UNSUPPORTED'); }
  if (!['flop-testnet', 'tzkv-runtime'].includes(runtime.specName) || String(runtime.transactionVersion) !== '2') throw fail('WALLET_RUNTIME_UNSUPPORTED');
  return { head, block: BigInt(header.number), specVersion };
}

export async function freshFinalized(api, sdk, now = () => Date.now(), signal) {
  // Retry observations only: a busy RPC can age a snapshot while it is read.
  // Every replacement head must still pass the SDK's unchanged freshness bound.
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw fail('WALLET_EXECUTION_STOPPED');
    if (attempt && signal) await new Promise((resolve, reject) => {
      const stopped = () => { clearTimeout(timer); reject(fail('WALLET_EXECUTION_STOPPED')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', stopped); resolve(); }, 2000);
      signal.addEventListener('abort', stopped, { once: true });
      if (signal.aborted) stopped();
    });
    if (api.rpc.chain.getHeader.raw && api.rpc.state.getRuntimeVersion.raw && api.rpc.state.getStorage?.raw && api.query?.timestamp?.now?.key) {
      try { return await signingHead(api, sdk, now); }
      catch (error) { if (error.code !== 'WALLET_FINALITY_STALE' || (!signal && attempt >= 2)) throw error; else continue; }
    }
    const view = await finalized(api, sdk);
    const cached = { consts: api.consts, at: hash => hash === view.head || hash?.toHex?.() === view.head.toHex()
      ? Promise.resolve(view.at) : api.at(hash) };
    try { await assertFreshHead(cached, sdk, view.head, now()); return view; }
    catch (error) { if (error.code !== 'WALLET_FINALITY_STALE' || (!signal && attempt >= 2)) throw error; }
  }
}

function normalizeAddress(sdk, address) {
  const decoded = sdk.decodeAddress(address);
  if (decoded.length !== 32) throw fail('WALLET_ACCOUNT_INVALID');
  return sdk.encodeAddress(decoded, 42);
}

function forceArgs(intent, sdk) {
  const key = sdk.SessionKey.fromSeed(bytes(intent.sessionSeed));
  return [intent.miner, bytes(intent.modelHash), bytes(intent.measuredRoot), bytes(intent.decodePolicyHash), intent.precision,
    key.publicKey, { max_turns: 1, max_duration: BigInt(intent.maxDuration), reattest_every: 1 }, BigInt(intent.escrow), BigInt(intent.nonce)];
}

/** No private key or password enters this adapter: only public accounts and an external signer callback. */
export class WalletSdkAdapter {
  constructor({ connect, sdk, now = () => Date.now(), minerFetch = createMinerFetch, reuseConnection = connect === undefined } = {}) {
    this.connect = connect; this.sdk = sdk; this.now = now; this.minerFetch = minerFetch;
    this.reuseConnection = reuseConnection; this.sharedConnection = null;
  }
  async connection() {
    const sdk = this.sdk ??= await loadSdk();
    const open = async () => {
      try { return { api: await (this.connect ? this.connect(WALLET_RPC) : sdk.connectFlopApi(WALLET_RPC, undefined,
        { expectedGenesisHash: TESTNET_GENESIS, timeoutMs: 30000 })), users: 0 }; }
      catch (cause) { throw Object.assign(fail('WALLET_NETWORK_UNAVAILABLE'), { cause }); }
    };
    let shared; let acquired = false;
    try {
      shared = await (this.reuseConnection ? this.sharedConnection ??= open() : open());
      shared.users++; acquired = true;
      const view = await finalized(shared.api, sdk);
      if (!this.reuseConnection) return { sdk, api: shared.api, view };
      let released = false;
      // Each session releases its lease. Closing one session must not disconnect
      // other work, and subsequent runs reuse the initialized official RPC client.
      const api = new Proxy({}, { get: (_target, key) => {
        if (key === 'disconnect') return async () => { if (!released) { released = true; shared.users--; } };
        const value = Reflect.get(shared.api, key, shared.api);
        if (['rpc', 'tx', 'query', 'queryMulti', 'consts', 'events', 'errors', 'call'].includes(key)) return value;
        return typeof value === 'function' ? value.bind(shared.api) : value;
      } });
      return { sdk, api, view };
    } catch (error) {
      if (acquired) shared.users--;
      if (this.reuseConnection && (!shared || shared.users === 0)) this.sharedConnection = null;
      if (shared && shared.users === 0) await shared.api.disconnect();
      throw error;
    }
  }
  async closeConnection() {
    if (!this.sharedConnection) return;
    const shared = await this.sharedConnection;
    if (shared.users) throw fail('WALLET_BUSY');
    this.sharedConnection = null; await shared.api.disconnect();
  }
  async account(address) {
    const { sdk, api, view } = await this.connection();
    try {
      const account = normalizeAddress(sdk, address);
      const [info, chainName] = await waitRead(Promise.all([view.at.query.system.account(account), api.rpc.system.chain()]));
      const free = BigInt(info.data.free.toString()); const frozen = BigInt(info.data.frozen?.toString() ?? '0');
      const reserve = BigInt(view.at.consts.balances.existentialDeposit.toString());
      const available = free - (frozen > reserve ? frozen : reserve);
      return { address: account, freeRaw: free.toString(), spendableRaw: (available > 0n ? available : 0n).toString(),
        finalizedBlock: view.block.toString(), genesisHash: TESTNET_GENESIS, specVersion: view.specVersion, chainName: chainName.toString(), rpc: WALLET_RPC };
    } finally { await api.disconnect(); }
  }
  async prepare(draft, hooks) {
    for (const name of ['saveIntent', 'beforeWrite', 'signPayload', 'saveVerified']) if (typeof hooks?.[name] !== 'function') throw fail('WALLET_HOOK_REQUIRED');
    if (!decimal.test(draft.maxCostRaw ?? '') || !decimal.test(draft.maxFeeRaw ?? '')
      || BigInt(draft.maxCostRaw) <= 0n
      || typeof draft.prompt !== 'string' || Buffer.byteLength(draft.prompt) > 16000) throw fail('WALLET_DRAFT_INVALID');
    const { sdk, api } = await this.connection();
    let intent; let plan; let claim; let verifiedReceipt; let observation; let approved = false; let disposed = false; let executionStarted = false;
    let gateResolve; let gateReject; let readyResolve; let readyReject;
    const gate = new Promise((resolve, reject) => { gateResolve = resolve; gateReject = reject; });
    // A preflight failure can happen before onPrepared ever waits on this gate.
    gate.catch(() => {});
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const abort = new AbortController(); const posts = new Set(); let chainSubmitted = false; let walletSigned = false;
    let recoveryBlocked = false; let verificationPending = false;
    const assertActive = () => {
      if (disposed || abort.signal.aborted || !approved) throw fail('WALLET_EXECUTION_STOPPED');
    };
    const oneShot = async (kind, data) => { assertActive(); await hooks.beforeWrite(kind, data); assertActive(); };
    let rawFetch; let openAttempt = 0; let openBodyHash; let retryOpen = false;
    const safeFetch = async (input, options = {}) => {
      assertActive(); const url = new URL(input); const method = (options.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const bodyHash = sha(options.body ?? '');
        const openRetry = url.pathname === '/session/open' && retryOpen && bodyHash === openBodyHash;
        if (posts.has(url.pathname) && !openRetry) throw fail('WALLET_MINER_POST_ALREADY_ATTEMPTED');
        if (!['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close'].includes(url.pathname)) throw fail('WALLET_MINER_PATH_REFUSED');
        retryOpen = false;
        posts.add(url.pathname);
        if (url.pathname === '/session/open') { openAttempt++; openBodyHash ??= bodyHash; }
        await oneShot('miner-post', { path: url.pathname, bodySha256: bodyHash,
          ...(url.pathname === '/session/open' ? { attempt: openAttempt, ...(openRetry ? { retryReason: 'CHANNEL_NOT_VISIBLE' } : {}) } : {}) });
      } else if (method !== 'GET' || url.pathname !== '/session/info') throw fail('WALLET_MINER_PATH_REFUSED');
      try {
        const response = await rawFetch(input, { ...options, signal: options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal });
        if (method === 'POST' && !response.ok && Number.isInteger(response.status) && response.status >= 400 && response.status <= 599) {
          if (url.pathname === '/session/open' && await channelNotVisible(response)) {
            retryOpen = true; throw fail('WALLET_MINER_CHANNEL_NOT_VISIBLE');
          }
          try { await response.body?.cancel(); } catch { /* Response cleanup must not obscure the bounded HTTP failure. */ }
          throw Object.assign(fail('WALLET_MINER_HTTP_REFUSED'), { minerPhase: url.pathname.slice('/session/'.length), minerHttpStatus: response.status });
        }
        return response;
      }
      catch (error) { if (error?.code !== 'WALLET_MINER_CHANNEL_NOT_VISIBLE') recoveryBlocked = true; throw error; }
    };
    const dispose = async () => {
      if (disposed) return;
      disposed = true; abort.abort(); gateReject(fail('WALLET_EXECUTION_STOPPED'));
      await api.disconnect();
    };
    try {
      const agentAddress = normalizeAddress(sdk, draft.address); const miner = normalizeAddress(sdk, draft.miner);
      // DNS, TLS and the worker's authentication surface must respond before any escrow preview.
      // A challenge proves reachability/authentication only; it does not prove serving readiness.
      const readFetch = this.minerFetch(draft.endpoint, { allowPost: false, timeoutMs: 0 });
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await readFetch(`${draft.endpoint}/session/info`, {
            method: 'GET', signal: abort.signal,
          });
          const advertisedChallenge = response.headers.get('x-flop-session-challenge');
          await response.body?.cancel();
          if (![200, 401, 403].includes(response.status) || typeof advertisedChallenge !== 'string'
            || !advertisedChallenge.trim() || advertisedChallenge.length > 4096 || /[\x00-\x1f\x7f]/.test(advertisedChallenge)) throw fail('WALLET_MINER_NOT_READY');
          break;
        } catch (error) {
          const code = error?.code ?? error?.message;
          if (['MINER_REQUEST_TIMEOUT', 'MINER_NETWORK_UNAVAILABLE'].includes(code)) {
            // Only this unfunded GET may reconnect once. No session or payment exists yet.
            if (attempt === 0 && !abort.signal.aborted) continue;
            throw fail(code === 'MINER_REQUEST_TIMEOUT' ? 'WALLET_MINER_PROBE_TIMEOUT' : 'WALLET_MINER_PROBE_UNAVAILABLE');
          }
          if (['MINER_DNS_REFUSED', 'MINER_REDIRECT_REFUSED', 'MINER_REQUEST_ABORTED',
            'MINER_RESPONSE_TOO_LARGE', 'MINER_RESPONSE_REFUSED', 'WALLET_MINER_NOT_READY'].includes(code)) throw error;
          throw fail('WALLET_MINER_PROBE_UNAVAILABLE');
        }
      }
      // Miner HTTP waits have no local deadline. Chain protocol deadlines and
      // explicit user cancellation remain independent of connection latency.
      rawFetch = this.minerFetch(draft.endpoint, { allowPost: true, timeoutMs: 0 });
      const options = { api, signer: { address: agentAddress, signer: { signPayload: () => { throw fail('WALLET_UNAPPROVED_SIGN'); } } },
        miner, endpoint: draft.endpoint, model: draft.model, prompt: draft.prompt,
        maxFlop: BigInt(draft.maxCostRaw), maxTokens: 700, maxDurationSeconds: 1200, via: 'force',
        onPrepared: async value => {
          // A read-only preview does not sign a mortal transaction. Apply the
          // SDK's freshness rule at signing, using a newly read head then.
          const view = await finalized(api, sdk); const args = forceArgs(value, sdk);
          const minimum = await minimumEscrow(api, sdk, view, miner, BigInt(value.maxDuration));
          if (BigInt(value.escrow) < minimum) throw Object.assign(fail('WALLET_ESCROW_TOO_LOW'), { minimumEscrowRaw: minimum.toString() });
          const tx = api.tx.computeChannel.forceOpen(...args); const accountNonce = numberString(await waitRead(api.rpc.system.accountNextIndex(agentAddress)));
          const fee = BigInt((await waitRead(tx.paymentInfo(agentAddress, { tip: 0, nonce: accountNonce }))).partialFee.toString());
          const info = await waitRead(view.at.query.system.account(agentAddress));
          const frozen = BigInt(info.data.frozen?.toString() ?? '0'); const reserve = BigInt(view.at.consts.balances.existentialDeposit.toString());
          const spendable = BigInt(info.data.free.toString()) - (frozen > reserve ? frozen : reserve);
          if (spendable < BigInt(value.escrow) + fee) throw fail('WALLET_BALANCE_INSUFFICIENT');
          intent = { ...value, preparedBlock: view.block.toString(), endpoint: draft.endpoint, accountNonce };
          plan = { channelId: value.channelId, nonce: value.nonce, callHex: tx.method.toHex(), escrowRaw: value.escrow,
            feeEstimateRaw: fee.toString(), feeAllowanceRaw: draft.maxFeeRaw, agentAddress, miner, endpoint: draft.endpoint,
            model: value.model, modelHash: value.modelHash, measuredRoot: value.measuredRoot, decodePolicyHash: value.decodePolicyHash,
            precision: value.precision, maxDuration: value.maxDuration, genesisHash: TESTNET_GENESIS, rpc: WALLET_RPC,
            specVersion: view.specVersion, accountNonce, promptSha256: sha(draft.prompt), finalizedBlock: view.block.toString(),
            minimumEscrowRaw: minimum.toString(), endpointReadiness: 'AUTH_CHALLENGE_ONLY' };
          await hooks.saveIntent(structuredClone(intent));
          readyResolve(structuredClone(plan));
          await gate;
          assertActive();
        },
        onVerified: async (receipt, settlement) => {
          assertActive();
          const reply = new TextDecoder().decode(sdk.decodeTextTurnOutput(receipt.output));
          await hooks.saveVerified(receipt, settlement, reply);
          claim = settlement; verifiedReceipt = receipt; verificationPending = false;
        } };
      const rt = await waitRead(sdk.createDirectSessionRuntime(options));
      rt.chain = new sdk.ComputeChannelChainClient({ submit: (pallet, method, args) => submitForAccount(agentAddress, async () => {
        assertActive();
        if (pallet !== 'computeChannel' || method !== 'forceOpen' || chainSubmitted || walletSigned) throw fail('WALLET_AUTOMATIC_RECOVERY_REFUSED');
        const tx = api.tx[pallet][method](...args);
        if (!plan || tx.method.toHex() !== plan.callHex) throw fail('WALLET_CALL_CHANGED');
        const capacityView = await finalized(api, sdk);
        if (capacityView.specVersion !== plan.specVersion) throw fail('WALLET_RUNTIME_CHANGED');
        if (BigInt(plan.escrowRaw) < await minimumEscrow(api, sdk, capacityView, miner, BigInt(plan.maxDuration))) throw fail('WALLET_ESCROW_TOO_LOW');
        const nonce = numberString(await waitRead(api.rpc.system.accountNextIndex(agentAddress)));
        if (nonce !== plan.accountNonce) throw fail('WALLET_ACCOUNT_NONCE_CHANGED');
        const view = await freshFinalized(api, sdk, this.now, abort.signal);
        if (view.specVersion !== plan.specVersion) throw fail('WALLET_RUNTIME_CHANGED');
        const best = BigInt((await waitRead(api.rpc.chain.getHeader())).number.toString());
        if (best - view.block >= 32n || BigInt(api.consts.system.blockHashCount.toString()) < 64n) throw fail('WALLET_FINALITY_STALE');
        const external = { signPayload: async payload => {
          assertActive();
          if (walletSigned || payload.method !== plan.callHex || payload.address !== agentAddress
            || payload.genesisHash.toLowerCase() !== TESTNET_GENESIS || BigInt(payload.nonce).toString() !== nonce
            || Number(BigInt(payload.specVersion)) !== plan.specVersion || BigInt(payload.tip) !== 0n
            || payload.blockHash?.toLowerCase() !== view.head.toHex().toLowerCase()
            || BigInt(payload.transactionVersion) !== 2n || payload.version !== 4) throw fail('WALLET_PAYLOAD_MISMATCH');
          walletSigned = true;
          await oneShot('wallet-sign', { channelId: plan.channelId, callHex: plan.callHex, accountNonce: nonce });
          const result = await hooks.signPayload(structuredClone(payload));
          if (!result || typeof result.signature !== 'string' || Object.hasOwn(result, 'signedTransaction')
            || !/^0x(?:[0-9a-f]{128}|[0-9a-f]{130}|[0-9a-f]{132})$/i.test(result.signature)) throw fail('WALLET_SIGNATURE_INVALID');
          const encoded = api.registry.createType('ExtrinsicPayload', payload, { version: payload.version }).toU8a({ method: true });
          const signingBytes = encoded.length > 256 ? sdk.blake2AsU8a(encoded, 256) : encoded;
          if (!sdk.signatureVerify(signingBytes, result.signature, agentAddress).isValid) throw fail('WALLET_SIGNATURE_INVALID');
          assertActive(); return { id: result.id ?? 0, signature: result.signature };
        } };
        const era = api.registry.createType('ExtrinsicEra', { current: Number(view.block), period: 64 });
        await tx.signAsync(agentAddress, { signer: external, nonce, blockHash: view.head, era, tip: 0 });
        assertActive();
        // A human wallet prompt can outlive its mortal transaction. Never broadcast stale approval.
        const [afterSigning, afterNonce] = await Promise.all([
          finalized(api, sdk), api.rpc.system.accountNextIndex(agentAddress),
        ]);
        const afterBest = BigInt((await api.rpc.chain.getHeader()).number.toString());
        const eraDeath = typeof era.death === 'function' ? BigInt(era.death(Number(view.block))) : view.block + 64n;
        if (afterSigning.specVersion !== plan.specVersion || afterBest >= eraDeath
          || numberString(afterNonce) !== nonce) throw fail('WALLET_APPROVAL_EXPIRED');
        chainSubmitted = true;
        await oneShot('chain-submit', { channelId: plan.channelId, txHash: tx.hash.toHex(), callHex: plan.callHex,
          accountNonce: nonce, eraBirth: view.block.toString(), eraPeriod: '64' });
        const result = await sdk.watchTransaction(tx, { address: agentAddress, signer: external },
          { api, alreadySigned: true, waitForFinality: true });
        return { txHash: result.txHash.toHex(), events: sdk.mapChainEvents(result.events), blockHash: result.status.asFinalized.toHex() };
      }) });
      rt.pause = async () => { assertActive(); await new Promise(resolve => setTimeout(resolve, 1000)); assertActive(); };
      let challenge;
      const signedHeaders = (id, key) => (method, path, body) => {
        if (!challenge) throw fail('WALLET_MINER_CHALLENGE_MISSING');
        return sdk.signSessionRequest(key, id, method, path, body, challenge);
      };
      rt.info = async (id, key) => {
        try {
          const probe = await safeFetch(`${draft.endpoint}/session/info`, { signal: abort.signal });
          challenge = probe.headers.get('x-flop-session-challenge'); await probe.body?.cancel();
          if (typeof challenge !== 'string' || !challenge || challenge.length > 4096) throw fail('WALLET_MINER_CHALLENGE_MISSING');
          return await sdk.fetchMinerSessionInfo(draft.endpoint, signedHeaders(id, key)('GET', '/session/info', ''), abort.signal, safeFetch);
        } catch (error) { recoveryBlocked = true; throw error; }
      };
      rt.transport = (id, key) => {
        const transport = new sdk.HttpSessionTransport(draft.endpoint, 0, { signal: abort.signal, requestHeaders: signedHeaders(id, key), fetchImpl: safeFetch });
        transport.bind(id);
        const serve = transport.serveTurn.bind(transport);
        transport.serveTurn = async input => { verificationPending = true; return serve(input); };
        for (const method of ['serveTurn', 'recordAck', 'recordCheckpoint']) {
          const original = transport[method].bind(transport);
          transport[method] = async (...args) => { try { return await original(...args); } catch (error) { recoveryBlocked = true; throw error; } };
        }
        return transport;
      };
      rt.open = async (id, key) => {
        const openSignal = abort.signal;
        try {
          for (;;) {
            try { return await sdk.notifyMinerOpen(draft.endpoint, id, key.publicKey, {}, openSignal, signedHeaders(id, key), safeFetch, { waitMs: 0, intervalMs: 0 }); }
            catch (error) {
              if (error?.code !== 'WALLET_MINER_CHANNEL_NOT_VISIBLE') throw error;
              // No channel opening or inference is replayed: this exact refusal
              // precedes the worker's host creation. Fresh auth is signed per call.
              await new Promise((resolve, reject) => {
                const aborted = () => { clearTimeout(timer); openSignal.removeEventListener('abort', aborted);
                  reject(fail(openSignal.reason?.name === 'TimeoutError' ? 'MINER_REQUEST_TIMEOUT' : 'WALLET_EXECUTION_STOPPED')); };
                const timer = setTimeout(() => { openSignal.removeEventListener('abort', aborted); resolve(); }, OPEN_VISIBILITY_INTERVAL_MS);
                openSignal.addEventListener('abort', aborted, { once: true });
                if (openSignal.aborted) aborted();
              });
              assertActive();
            }
          }
        }
        catch (error) {
          recoveryBlocked = true;
          const code = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value
            ?? Object.getOwnPropertyDescriptor(error, 'message')?.value : undefined;
          if (['WALLET_MINER_HTTP_REFUSED', 'MINER_REQUEST_ABORTED', 'MINER_REQUEST_TIMEOUT', 'MINER_NETWORK_UNAVAILABLE', 'MINER_DNS_REFUSED',
            'MINER_RESPONSE_TOO_LARGE', 'MINER_RESPONSE_REFUSED', 'MINER_REQUEST_TOO_LARGE',
            'MINER_REDIRECT_REFUSED', 'WALLET_MINER_PATH_REFUSED', 'WALLET_MINER_POST_ALREADY_ATTEMPTED',
            'WALLET_EXECUTION_STOPPED', 'WALLET_READ_TIMEOUT'].includes(code)) throw error;
          throw Object.assign(fail('WALLET_MINER_OPEN_FAILED'), { cause: error, minerPhase: 'open' });
        }
      };
      rt.close = async (settlement, key, fromBlock) => {
        assertActive();
        // Cooperative settlement signs full escrow; the earlier force-recovery claim differs.
        await hooks.saveVerified(verifiedReceipt, settlement); claim = settlement;
        let deliveryError;
        // The miner may finish on-chain while its HTTP response is still pending.
        // Start delivery once, and observe finality independently without retrying it.
        void sdk.notifyMinerClose(draft.endpoint, settlement, {}, abort.signal, signedHeaders(settlement.channelId, key), safeFetch)
          .catch(error => { deliveryError = error; });
        // A failed delivery is never retried. Finality can still reveal its original outcome.
        let nextBlock = BigInt(fromBlock);
        for (;;) {
          assertActive();
          let result;
          try { result = await inspectFinalized({ api, sdk, intent: { ...intent, scanFrom: String(nextBlock) }, claim: settlement }); }
          catch (error) {
            // Prevent SDK transaction recovery from masking the original read or
            // delivery failure. Only a separate human action may recover payment.
            throw Object.assign(fail('WALLET_SETTLEMENT_UNKNOWN'), { code: 'RECONCILIATION_UNKNOWN',
              cause: deliveryError ? new AggregateError([error, deliveryError]) : error });
          }
          if (result.classification === 'SETTLED') {
            observation = result;
            return { channelId: settlement.channelId, minerPaid: BigInt(result.minerPaidRaw), burned: BigInt(result.burnedRaw), aggregateGn: BigInt(result.aggregateGn), cooperative: true, txHash: result.txHash };
          }
          if (result.classification === 'REFUNDED') throw Object.assign(fail('WALLET_CHANNEL_REFUNDED'), { code: 'TERMINAL_OUTCOME' });
          if (result.finalizedBlock) nextBlock = BigInt(result.finalizedBlock) + 1n;
          if (disposed) throw Object.assign(fail('WALLET_SETTLEMENT_UNKNOWN'), { code: 'RECONCILIATION_UNKNOWN', cause: deliveryError });
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      };
      // Any SDK recovery after a protocol failure must be observational only.
      const snapshot = rt.snapshot;
      rt.snapshot = async id => {
        assertActive();
        if (recoveryBlocked || verificationPending) throw fail('WALLET_AUTOMATIC_RECOVERY_REFUSED');
        if ((await finalized(api, sdk)).specVersion !== plan.specVersion) throw fail('WALLET_RUNTIME_CHANGED');
        return waitRead(snapshot(id));
      };
      const outcome = sdk.runDirectSession(options, rt);
      outcome.catch(error => { readyReject(error); });
      // Preparation follows provider completion and explicit disposal, without a local cumulative timer.
      const publicPlan = await ready;
      return { plan: publicPlan, execute: async () => {
        if (executionStarted || disposed) throw fail('WALLET_RUN_ALREADY_ATTEMPTED');
        executionStarted = true; approved = true;
        gateResolve();
        try {
          const result = await outcome;
          if (!observation || observation.classification !== 'SETTLED') throw fail('WALLET_SETTLEMENT_UNKNOWN');
          return { ...result, settlementVerification: 'FINALIZED_EXACT', observation: projectObservation(observation) };
        }
        finally { await dispose(); }
      }, dispose, reconcile: () => this.reconcile({ intent, claim }) };
    } catch (error) { await dispose(); throw error; }
  }
  async reconcile({ intent, claim }) {
    const { sdk, api } = await this.connection();
    try { return projectObservation(await inspectFinalized({ api, sdk, intent, claim })); }
    finally { await api.disconnect(); }
  }
}

function projectObservation(value) {
  return { ...value, kind: value.classification,
    settlementVerification: ['SETTLED', 'REFUNDED'].includes(value.classification) ? 'FINALIZED_EXACT' : 'NOT_VERIFIED' };
}

/** Reconciliation never broadcasts: Closed storage by itself is not a payment result. */
export async function inspectFinalized({ api, sdk, intent, claim }) {
  if (!intent || intent.genesisHash !== TESTNET_GENESIS || !hex32.test(intent.channelId)
    || !decimal.test(intent.preparedBlock ?? '') || !decimal.test(intent.escrow ?? '')) throw fail('WALLET_INTENT_INVALID');
  const view = await finalized(api, sdk);
  let start = BigInt(intent.scanFrom ?? intent.preparedBlock); const first = BigInt(intent.preparedBlock);
  const rawChannel = await waitRead(view.at.query.computeChannel.channels(bytes(intent.channelId)));
  const state = rawChannel.isSome ? rawChannel.unwrap().state.type : 'MISSING';
  const pending = { classification: 'UNKNOWN', channelId: intent.channelId, channelState: state, finalizedBlock: view.block.toString() };
  if (start < first || start > view.block) return { ...pending, reason: 'HISTORY_WINDOW_UNAVAILABLE' };
  // An unclosed finalized channel cannot already have a finalized settlement or
  // refund. Report its state directly instead of scanning thousands of old blocks.
  if (state === 'PendingAck' || state === 'Open') return { ...pending, reason: 'EXACT_TERMINAL_EVENT_NOT_OBSERVED' };
  const eventKey = api.query?.system?.events?.key?.();
  const channelBytes = intent.channelId.slice(2).toLowerCase();
  for (; start <= view.block; start += 8n) {
    const heights = []; for (let i = 0n; i < 8n && start + i <= view.block; i++) heights.push(start + i);
    const pages = await waitRead(Promise.all(heights.map(async height => {
      const blockHash = await api.rpc.chain.getBlockHash(height);
      if (eventKey && typeof api.rpc.state.getStorage === 'function') {
        const raw = await api.rpc.state.getStorage(eventKey, blockHash);
        if (!raw.toHex().toLowerCase().includes(channelBytes)) return { blockHash, height, events: [] };
      }
      const at = await api.at(blockHash);
      return { blockHash, height, events: await at.query.system.events() };
    })));
    for (const page of pages) for (const { event, phase } of page.events) {
      if (event.section !== 'computeChannel' || !['Settled', 'TimedOutRefunded', 'ForceOpenExpired'].includes(event.method)
        || !sameBytes(event.data[0], intent.channelId)) continue;
      if (!phase.isApplyExtrinsic) throw fail('WALLET_SETTLEMENT_MISMATCH');
      const block = await waitRead(api.rpc.chain.getBlock(page.blockHash));
      const tx = block.block.extrinsics[phase.asApplyExtrinsic.toNumber()]; const call = tx.method;
      const result = { finalizedBlock: page.height.toString(), blockHash: page.blockHash.toHex(), txHash: tx.hash.toHex(), channelId: intent.channelId };
      if (event.method !== 'Settled') {
        const expected = event.method === 'TimedOutRefunded' ? 'timeout' : 'expireForceOpen';
        if (call.section !== 'computeChannel' || call.method !== expected || !sameBytes(call.args[0], intent.channelId)) throw fail('WALLET_SETTLEMENT_MISMATCH');
        return { ...result, classification: 'REFUNDED', terminalEvent: event.method, refundedRaw: numberString(event.data[1]) };
      }
      if (!claim || call.section !== 'computeChannel' || call.method !== 'settle' || !tx.isSigned
        || normalizeAddress(sdk, tx.signer.toString()) !== normalizeAddress(sdk, intent.miner)
        || !sameBytes(call.args[0], intent.channelId) || !sameBytes(claim.channelId, intent.channelId)
        || !sameBytes(call.args[1], claim.finalRoot) || BigInt(call.args[2].toString()) !== BigInt(claim.aggregateGn)
        || !sameBytes(call.args[3], claim.claimedMeasuredRoot) || !sameBytes(call.args[4], claim.agentReceiptSig)
        || BigInt(event.data[3].toString()) !== BigInt(claim.aggregateGn) || !event.data[4].isTrue) throw fail('WALLET_SETTLEMENT_MISMATCH');
      const reference = call.args[5]; const published = reference?.isSome ? reference.unwrap() : null;
      if (claim.transcriptRef !== null && (!published || !sameBytes(published.commitment, claim.transcriptRef.commitment)
        || Number(published.providerId.toString()) !== Number(claim.transcriptRef.providerId)
        || published.retention.toString() !== claim.transcriptRef.retention)) throw fail('WALLET_SETTLEMENT_MISMATCH');
      const paid = BigInt(event.data[1].toString()); const burned = BigInt(event.data[2].toString());
      let validatorFee = 0n; let auditFee = 0n;
      // Current Testnet earmarks validator/audit fees separately from Settled's
      // minerPaid and burned amounts. Count only this channel in this extrinsic;
      // never infer a missing fee from a percentage or an unrelated event.
      for (const item of page.events) {
        const fee = item.event;
        if (fee.section !== 'computeChannel' || !['ValidatorFeeAccrued', 'AuditFeeEarmarked'].includes(fee.method)
          || !item.phase.isApplyExtrinsic || item.phase.asApplyExtrinsic.toNumber() !== phase.asApplyExtrinsic.toNumber()
          || !sameBytes(fee.data[0], intent.channelId)) continue;
        const rawAmount = fee.data[fee.method === 'ValidatorFeeAccrued' ? 3 : 1]?.toString();
        if (!decimal.test(rawAmount ?? '')) continue;
        const amount = BigInt(rawAmount);
        if (fee.method === 'ValidatorFeeAccrued') validatorFee += amount;
        else auditFee += amount;
      }
      // The finalized runtime event and exact co-signed call establish payment.
      // New protocol fee allocations must not invalidate an otherwise exact claim.
      return { ...result, classification: 'SETTLED', terminalEvent: 'Settled', minerPaidRaw: paid.toString(), burnedRaw: burned.toString(),
        validatorFeeRaw: validatorFee.toString(), auditFeeRaw: auditFee.toString(), aggregateGn: BigInt(claim.aggregateGn).toString(), cooperative: true };
    }
  }
  return { ...pending, reason: 'EXACT_TERMINAL_EVENT_NOT_OBSERVED' };
}
