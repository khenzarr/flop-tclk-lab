import { createHash, randomUUID } from 'node:crypto';
import { dailyHeld, flopRaw, pendingSpend, taskPrompt } from './tasks.mjs';
import { TESTNET_GENESIS } from './gateway.mjs';
import { normalizeMinerEndpoint } from './wallet-network.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textHash = value => createHash('sha256').update(value).digest('hex');
async function dispose(handle) { try { await handle?.dispose?.(); } catch { /* Cleanup cannot undo or replace a durable attempt. */ } }
export const WALLET_SAFE_CODES = new Set(['WALLET_NOT_CONNECTED', 'WALLET_BUSY', 'WALLET_APPROVAL_CHANGED', 'WALLET_APPROVAL_EXPIRED',
  'WALLET_PREVIEW_EXPIRED', 'WALLET_REQUEST_INVALID', 'WALLET_SIGNATURE_REFUSED', 'WALLET_SIGNATURE_INVALID',
  'WALLET_NETWORK_REFUSED', 'WALLET_RUNTIME_UNSUPPORTED', 'WALLET_BALANCE_LOW', 'WALLET_FEE_TOO_HIGH',
  'WALLET_MINER_NOT_READY', 'WALLET_MINER_PROBE_TIMEOUT', 'WALLET_MINER_PROBE_UNAVAILABLE',
  'WALLET_MODEL_UNAVAILABLE', 'MINER_ENDPOINT_REFUSED', 'MINER_ADDRESS_REFUSED',
  'WALLET_SIGNING_EXPIRED', 'WALLET_RECOVERY_REQUIRED', 'WALLET_NETWORK_UNAVAILABLE',
  'WALLET_ACCOUNT_INVALID', 'WALLET_ACCOUNT_NONCE_CHANGED', 'WALLET_AUTOMATIC_RECOVERY_REFUSED',
  'WALLET_BALANCE_INSUFFICIENT', 'WALLET_CALL_CHANGED', 'WALLET_CHANNEL_REFUNDED', 'WALLET_COMMON_CONTROL_MINER_REFUSED',
  'WALLET_DRAFT_INVALID', 'WALLET_ESCROW_TOO_LOW', 'WALLET_EXECUTION_STOPPED', 'WALLET_FEE_ALLOWANCE_EXCEEDED',
  'WALLET_FINALITY_STALE', 'WALLET_INTENT_INVALID', 'WALLET_MINER_CAPACITY_UNAVAILABLE', 'WALLET_MINER_CHALLENGE_MISSING',
  'WALLET_MINER_PATH_REFUSED', 'WALLET_MINER_POST_ALREADY_ATTEMPTED', 'WALLET_PAYLOAD_MISMATCH', 'WALLET_READ_TIMEOUT',
  'WALLET_RUN_ALREADY_ATTEMPTED', 'WALLET_RUNTIME_CHANGED', 'WALLET_SDK_PIN_MISMATCH', 'WALLET_SETTLEMENT_MISMATCH',
  'WALLET_SETTLEMENT_UNKNOWN', 'WALLET_PREPARATION_REFUSED', 'WALLET_EXECUTION_REFUSED', 'WALLET_REQUEST_REFUSED',
  'MINER_DNS_REFUSED', 'MINER_REQUEST_ABORTED', 'MINER_REQUEST_TIMEOUT', 'MINER_REDIRECT_REFUSED', 'MINER_NETWORK_UNAVAILABLE',
  'MINER_RESPONSE_TOO_LARGE', 'MINER_RESPONSE_REFUSED', 'MINER_REQUEST_TOO_LARGE',
  'WALLET_MINER_HTTP_REFUSED', 'WALLET_MINER_OPEN_FAILED', 'WALLET_MINER_ACK_TIMEOUT']);
const safeCodes = WALLET_SAFE_CODES;
const genericFailureCodes = new Set(['WALLET_PREPARATION_REFUSED', 'WALLET_EXECUTION_REFUSED', 'WALLET_REQUEST_REFUSED', 'WALLET_RECOVERY_REQUIRED',
  'WALLET_MINER_OPEN_FAILED', 'WALLET_AUTOMATIC_RECOVERY_REFUSED', 'WALLET_SETTLEMENT_UNKNOWN']);
const ownData = (value, key) => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
};
function minerAckTimedOut(value) {
  if (ownData(value, 'name') !== 'DirectSessionError') return false;
  const diagnostics = ownData(value, 'diagnostics');
  const failure = ownData(diagnostics, 'failure'); const recovery = ownData(diagnostics, 'recovery');
  return ownData(diagnostics, 'version') === 1
    && ownData(failure, 'stage') === 'acknowledgement' && ownData(failure, 'code') === 'ACK_TIMEOUT'
    && ['inspect_finalized', 'expire_force_open', 'timeout', 'force_settle', 'cooperative_settlement'].includes(ownData(recovery, 'stage'))
    && ['FORCE_OPEN_EXPIRED', 'TIMED_OUT_REFUNDED', 'SETTLEMENT_POSTED', 'TRANSACTION_FINALIZED_FAILED',
      'TRANSACTION_UNCONFIRMED', 'RECONCILIATION_UNKNOWN', 'TERMINAL_OUTCOME', 'UNCLASSIFIED'].includes(ownData(recovery, 'code'))
    && ['confirmed', 'rejected', 'unknown'].includes(ownData(recovery, 'outcome'));
}
function minerFailureFields(value, code) {
  if (code === 'WALLET_MINER_OPEN_FAILED') return { minerPhase: 'open' };
  if (code !== 'WALLET_MINER_HTTP_REFUSED') return {};
  const phase = ownData(value, 'minerPhase'); const status = ownData(value, 'minerHttpStatus');
  return ['open', 'turn', 'ack', 'checkpoint', 'close'].includes(phase) && Number.isInteger(status) && status >= 400 && status <= 599
    ? { minerPhase: phase, minerHttpStatus: status } : {};
}

// Only known public codes escape SDK wrappers. Never inspect getters, stacks or raw diagnostic text.
export function classifyWalletFailure(error, fallback = 'WALLET_EXECUTION_REFUSED') {
  const stack = [{ value: error, depth: 0 }]; const seen = new Set(); let generic;
  for (let count = 0; stack.length && count < 12; count++) {
    const { value, depth } = stack.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (minerAckTimedOut(value)) return { code: 'WALLET_MINER_ACK_TIMEOUT' };
    for (const key of ['code', 'message']) {
      const code = ownData(value, key);
      if (typeof code !== 'string' || !safeCodes.has(code)) continue;
      const minimum = code === 'WALLET_ESCROW_TOO_LOW' ? ownData(value, 'minimumEscrowRaw') : undefined;
      const fee = code === 'WALLET_FEE_ALLOWANCE_EXCEEDED' ? ownData(value, 'feeEstimateRaw') : undefined;
      const result = { code, ...minerFailureFields(value, code), ...(typeof minimum === 'string' && /^[1-9][0-9]{0,39}$/.test(minimum) ? { minimumEscrowRaw: minimum } : {}),
        ...(typeof fee === 'string' && /^[1-9][0-9]{0,39}$/.test(fee) ? { feeEstimateRaw: fee } : {}) };
      if (!genericFailureCodes.has(code)) return result;
      generic ??= result;
    }
    if (depth >= 4) continue;
    const errors = ownData(value, 'errors');
    let aggregate = false; try { aggregate = Array.isArray(errors); } catch { /* Revoked proxies are not diagnostic data. */ }
    if (aggregate) {
      const length = ownData(errors, 'length');
      for (let index = Math.min(Number.isSafeInteger(length) ? length : 0, 4) - 1; index >= 0; index--) {
        stack.push({ value: ownData(errors, String(index)), depth: depth + 1 });
      }
    }
    stack.push({ value: ownData(value, 'cause'), depth: depth + 1 });
  }
  return generic ?? { code: safeCodes.has(fallback) ? fallback : 'WALLET_EXECUTION_REFUSED' };
}
const publicPlanFields = ['channelId', 'nonce', 'callHex', 'escrowRaw', 'feeEstimateRaw', 'feeAllowanceRaw', 'agentAddress',
  'miner', 'endpoint', 'model', 'modelHash', 'measuredRoot', 'decodePolicyHash', 'precision', 'maxDuration', 'genesisHash',
  'rpc', 'specVersion', 'accountNonce', 'promptSha256', 'finalizedBlock', 'minimumEscrowRaw', 'endpointReadiness'];
const serialize = value => JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString()
  : item instanceof Uint8Array ? `0x${Buffer.from(item).toString('hex')}` : item));
function closed(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error('WALLET_REQUEST_INVALID');
}

// Explicit projection: private recovery seeds, claims and signing material never reach the UI.
export function walletView(run) {
  const fields = ['id', 'requestId', 'funding', 'task', 'input', 'prompt', 'model', 'maxCostFlop', 'feeAllowanceFlop',
    'status', 'createdAt', 'startedAt', 'finishedAt', 'approvalHash', 'approvalExpiresAt', 'walletPlan', 'output',
    'receiptStatus', 'settlementVerification', 'rewardStatus', 'automaticRetries', 'errorCode', 'observation'];
  const view = Object.fromEntries(fields.filter(key => run[key] !== undefined).map(key => [key, run[key]]));
  Object.assign(view, minerFailureFields(run, run.errorCode));
  view.journal = (run.journal ?? []).map(({ kind, at, path, txHash }) => ({ kind, at, ...(path ? { path } : {}), ...(txHash ? { txHash } : {}) }));
  return structuredClone(view);
}

export class WalletService {
  constructor({ store, adapter, now = () => Date.now(), dailyLimitFlop = null, signingTimeoutMs = 120000 } = {}) {
    this.store = store; this.adapter = adapter; this.now = now; this.limit = dailyLimitFlop === null ? null : flopRaw(dailyLimitFlop);
    this.signingTimeoutMs = signingTimeoutMs; this.selected = null; this.connectionGeneration = 0; this.handles = new Map(); this.signatures = new Map();
  }
  async sdk() {
    if (!this.adapter) { const { WalletSdkAdapter } = await import('./wallet-sdk.mjs'); this.adapter = new WalletSdkAdapter(); }
    return this.adapter;
  }
  connection() { return { connected: Boolean(this.selected), ...(this.selected ? { account: this.selected } : {}) }; }
  async connect(body) {
    closed(body, ['address', 'source']);
    if (typeof body.address !== 'string' || body.address.length > 80 || !['polkadot-js', 'talisman', 'subwallet-js'].includes(body.source)) throw new Error('WALLET_REQUEST_INVALID');
    const generation = ++this.connectionGeneration;
    let account;
    try { account = await (await this.sdk()).account(body.address); }
    catch (error) { throw new Error(classifyWalletFailure(error, 'WALLET_NETWORK_UNAVAILABLE').code, { cause: error }); }
    if (account.genesisHash !== TESTNET_GENESIS) throw new Error('WALLET_NETWORK_REFUSED');
    await this.store.transaction(async () => {
      if (generation !== this.connectionGeneration) throw new Error('WALLET_NOT_CONNECTED');
      this.selected = { address: account.address, source: body.source, freeRaw: account.freeRaw, spendableRaw: account.spendableRaw,
        finalizedBlock: account.finalizedBlock, genesisHash: account.genesisHash, specVersion: account.specVersion };
    });
    return this.connection();
  }
  async disconnect(body) {
    closed(body, []);
    // Disconnecting is not cancellation, a refund, or authorization to replace work.
    ++this.connectionGeneration; this.selected = null; return this.connection();
  }
  async prepare(body) {
    closed(body, ['requestId', 'task', 'input', 'model', 'maxCostFlop', 'feeAllowanceFlop', 'miner', 'endpoint']);
    if (!this.selected) throw new Error('WALLET_NOT_CONNECTED');
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(body.requestId ?? '') || typeof body.miner !== 'string' || body.miner.length > 80) throw new Error('WALLET_REQUEST_INVALID');
    const endpoint = normalizeMinerEndpoint(body.endpoint); const prompt = taskPrompt(body);
    const escrow = flopRaw(body.maxCostFlop); const fees = flopRaw(body.feeAllowanceFlop);
    if (escrow <= 0n || fees <= 0n || (this.limit !== null && escrow + fees > this.limit)) throw new Error('BUDGET_INVALID');
    const selected = structuredClone(this.selected);
    const draft = { agentAddress: selected.address, address: selected.address, miner: body.miner, endpoint,
      model: body.model, prompt, maxCostRaw: escrow.toString(), maxFeeRaw: fees.toString() };
    const draftHash = hash(draft);
    const initial = await this.store.transaction(async () => {
      const runs = await this.store.list(); const old = runs.find(run => run.requestId === body.requestId);
      if (old) { if (old.funding !== 'wallet' || old.draftHash !== draftHash) throw new Error('TASK_ID_CONFLICT'); return { run: old, reused: true }; }
      const run = { id: `agent-${randomUUID()}`, requestId: body.requestId, funding: 'wallet', draftHash,
        task: body.task, input: body.input.trim(), prompt, model: body.model, maxCostFlop: body.maxCostFlop, feeAllowanceFlop: body.feeAllowanceFlop,
        status: 'WALLET_PREPARING', createdAt: new Date(this.now()).toISOString(),
        automaticRetries: 0, rewardStatus: 'NOT_VERIFIED', settlementVerification: 'NOT_CHAIN_VERIFIED', receiptStatus: 'UNVERIFIED', journal: [] };
      await this.store.save(run); return { run, reused: false };
    });
    const id = initial.run.id;
    if (initial.reused) return walletView(initial.run);
    try {
      const hooks = {
        saveIntent: intent => this.update(id, value => { value.privateIntent = serialize(intent); }),
        beforeWrite: (kind, metadata = {}) => this.beforeWrite(id, kind, metadata),
        signPayload: payload => this.requestSignature(id, payload),
        saveVerified: (receipt, claim, reply) => this.update(id, value => {
          if (reply !== undefined && (typeof reply !== 'string' || Buffer.byteLength(reply) > 256000)) throw new Error('WALLET_REQUEST_INVALID');
          value.privateReceipt = serialize(receipt); value.privateClaim = serialize(claim);
          // Receipt verification and payment finality are independent. Keep the
          // useful answer even when a later acknowledgement or close fails.
          if (reply !== undefined) { value.output = reply; value.receiptStatus = 'verified'; }
        }),
      };
      const handle = await (await this.sdk()).prepare(draft, hooks);
      this.handles.set(id, handle);
      const result = await this.update(id, value => {
        if (value.status !== 'WALLET_PREPARING' || !value.privateIntent) throw new Error('WALLET_PREVIEW_EXPIRED');
        const plan = serialize(handle.plan);
        if (plan.genesisHash !== TESTNET_GENESIS || plan.agentAddress !== selected.address || plan.model !== body.model
          || plan.endpoint !== endpoint || plan.escrowRaw !== escrow.toString() || plan.feeAllowanceRaw !== fees.toString()
          || typeof plan.callHex !== 'string' || !/^0x[0-9a-f]+$/i.test(plan.callHex)
          || plan.channelId !== value.privateIntent.channelId || plan.miner !== value.privateIntent.miner
          || plan.promptSha256 !== textHash(prompt) || plan.agentAddress !== value.privateIntent.agent) throw new Error('WALLET_APPROVAL_CHANGED');
        value.walletPlan = Object.fromEntries(publicPlanFields.filter(key => plan[key] !== undefined).map(key => [key, plan[key]]));
        value.approvalExpiresAt = new Date(this.now() + 5 * 60000).toISOString();
        value.approvalHash = hash({ draftHash, plan: value.walletPlan, expiresAt: value.approvalExpiresAt }); value.status = 'PREPARED';
      });
      return walletView(result);
    } catch (error) {
      await dispose(this.handles.get(id)); this.handles.delete(id);
      const failure = classifyWalletFailure(error, 'WALLET_PREPARATION_REFUSED');
      const value = await this.update(id, run => { if (!pendingSpend(run) && !['CANCELED', 'REJECTED'].includes(run.status)) {
        run.status = 'REJECTED'; run.errorCode = failure.code; Object.assign(run, minerFailureFields(failure, failure.code));
      } });
      if (value.status === 'REJECTED') throw Object.assign(new Error(value.errorCode, { cause: error }),
        value.errorCode === 'WALLET_ESCROW_TOO_LOW' && failure.minimumEscrowRaw ? { minimumEscrowRaw: failure.minimumEscrowRaw } : {},
        value.errorCode === 'WALLET_FEE_ALLOWANCE_EXCEEDED' && failure.feeEstimateRaw ? { feeEstimateRaw: failure.feeEstimateRaw } : {},
        minerFailureFields(failure, value.errorCode));
      throw error;
    }
  }
  update(id, action) {
    return this.store.transaction(async () => {
      const run = await this.store.read(id); if (run.funding !== 'wallet') throw new Error('WALLET_ROUTE_REQUIRED');
      await action(run); await this.store.save(run); return run;
    });
  }
  approvalValid(run) {
    if (!run.walletPlan || hash({ draftHash: run.draftHash, plan: run.walletPlan, expiresAt: run.approvalExpiresAt }) !== run.approvalHash) throw new Error('WALLET_APPROVAL_CHANGED');
  }
  async run(body) {
    closed(body, ['id', 'approvalHash']);
    const handle = this.handles.get(body.id);
    const result = await this.update(body.id, async run => {
      this.approvalValid(run);
      if (run.status !== 'PREPARED' || run.walletAttempted) throw new Error('RUN_ALREADY_ATTEMPTED');
      if (!this.selected || this.selected.address !== run.walletPlan.agentAddress) throw new Error('WALLET_NOT_CONNECTED');
      if (body.approvalHash !== run.approvalHash) throw new Error('WALLET_APPROVAL_CHANGED');
      if (!handle || this.now() >= Date.parse(run.approvalExpiresAt)) {
        run.status = 'CANCELED'; run.errorCode = 'WALLET_PREVIEW_EXPIRED'; return;
      }
      if (this.limit !== null) {
        const runs = await this.store.list();
        const date = new Date(this.now()).toISOString().slice(0, 10);
        if (dailyHeld(runs, date) + flopRaw(run.maxCostFlop) + flopRaw(run.feeAllowanceFlop) > this.limit) throw new Error('DAILY_BUDGET_REACHED');
      }
      run.walletAttempted = true; run.status = 'WALLET_RUNNING'; run.startedAt = new Date(this.now()).toISOString();
    });
    if (result.status !== 'WALLET_RUNNING') { await dispose(handle); this.handles.delete(body.id); return walletView(result); }
    // The HTTP call returns immediately. Only the explicit run starts execution; polling reads state.
    const job = (async () => {
      try {
        const output = await handle.execute();
        await this.update(body.id, run => {
          if (output?.settlementVerification !== 'FINALIZED_EXACT') throw new Error('WALLET_RECOVERY_REQUIRED');
          if (typeof output.reply === 'string' && Buffer.byteLength(output.reply) <= 256000) run.output = output.reply;
          run.status = run.output ? 'COMPLETE' : 'PAYMENT_REPORTED'; run.receiptStatus = 'settled'; run.settlementVerification = 'FINALIZED_EXACT';
          run.observation = serialize(output.observation); run.finishedAt = new Date(this.now()).toISOString();
        });
      } catch (error) {
        await this.update(body.id, run => {
          // A local stop is durable; unwinding the aborted request must not
          // replace it with a later signature refusal or downgrade finality.
          if (run.errorCode === 'WALLET_EXECUTION_STOPPED'
            || (run.settlementVerification === 'FINALIZED_EXACT' && ['COMPLETE', 'PAYMENT_REPORTED', 'REFUNDED'].includes(run.status))) return;
          const submitted = run.journal.some(item => item.kind === 'chain-submit' || item.kind === 'miner-post');
          run.status = submitted ? 'UNKNOWN' : 'REJECTED';
          const failure = classifyWalletFailure(error, submitted ? 'WALLET_RECOVERY_REQUIRED' : 'WALLET_EXECUTION_REFUSED');
          run.errorCode = failure.code; Object.assign(run, minerFailureFields(failure, failure.code));
          run.finishedAt = new Date(this.now()).toISOString();
        });
      } finally {
        const signing = this.signatures.get(body.id); if (signing) { signing.reject(new Error('WALLET_SIGNATURE_REFUSED')); clearTimeout(signing.timer); this.signatures.delete(body.id); }
        await dispose(handle); this.handles.delete(body.id);
      }
    })();
    // Retain errors as safe durable state without unhandled background rejections.
    job.catch(() => {}); return walletView(result);
  }
  async beforeWrite(id, kind, metadata) {
    return this.update(id, run => {
      this.approvalValid(run);
      if (!run.walletAttempted || !['WALLET_RUNNING', 'WALLET_SIGNING'].includes(run.status)) throw new Error('WALLET_APPROVAL_CHANGED');
      if (!['wallet-sign', 'chain-submit', 'miner-post'].includes(kind)) throw new Error('WALLET_REQUEST_INVALID');
      const path = kind === 'miner-post' ? metadata.path : null;
      if (kind === 'miner-post' && !['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close'].includes(path)) throw new Error('WALLET_REQUEST_INVALID');
      const previous = run.journal.filter(item => item.kind === kind && (!path || item.path === path));
      const bodyHash = typeof metadata.bodySha256 === 'string' && /^[0-9a-f]{64}$/.test(metadata.bodySha256) ? metadata.bodySha256 : undefined;
      const visibilityRetry = kind === 'miner-post' && path === '/session/open'
        && metadata.retryReason === 'CHANNEL_NOT_VISIBLE' && previous.length > 0 && previous.length < 31
        && metadata.attempt === previous.length + 1 && bodyHash !== undefined
        && previous.every(item => item.bodySha256 === bodyHash)
        && !run.journal.some(item => item.kind === 'miner-post' && item.path !== '/session/open');
      if (previous.length && !visibilityRetry) throw new Error('RUN_ALREADY_ATTEMPTED');
      if (!previous.length && (metadata.retryReason !== undefined || (metadata.attempt !== undefined && metadata.attempt !== 1))) throw new Error('WALLET_REQUEST_INVALID');
      if (['wallet-sign', 'chain-submit'].includes(kind) && this.now() >= Date.parse(run.approvalExpiresAt)) throw new Error('WALLET_APPROVAL_EXPIRED');
      if (kind === 'chain-submit' && !run.signatureReceived) throw new Error('WALLET_SIGNATURE_REFUSED');
      run.journal.push({ kind, at: new Date(this.now()).toISOString(), ...(path ? { path } : {}),
        ...(bodyHash ? { bodySha256: bodyHash } : {}), ...(path === '/session/open' ? { attempt: previous.length + 1 } : {}),
        ...(visibilityRetry ? { retryReason: 'CHANNEL_NOT_VISIBLE' } : {}),
        ...(typeof metadata.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(metadata.txHash) ? { txHash: metadata.txHash } : {}) });
    });
  }
  async requestSignature(id, payload) {
    const run = await this.update(id, value => {
      this.approvalValid(value);
      if (value.status !== 'WALLET_RUNNING' || !value.journal.some(item => item.kind === 'wallet-sign') || this.signatures.has(id)
        || value.signatureReceived || payload?.address !== value.walletPlan.agentAddress || payload.genesisHash !== TESTNET_GENESIS
        || payload.method !== value.walletPlan.callHex) throw new Error('WALLET_SIGNATURE_REFUSED');
      value.status = 'WALLET_SIGNING';
    });
    return new Promise((resolve, reject) => {
      const requestId = randomUUID(); const expiresAt = Math.min(this.now() + this.signingTimeoutMs, Date.parse(run.approvalExpiresAt));
      const timer = setTimeout(() => { this.signatures.delete(id); reject(new Error('WALLET_SIGNING_EXPIRED')); }, Math.max(1, expiresAt - this.now()));
      this.signatures.set(id, { requestId, payload: serialize(payload), approvalHash: run.approvalHash, expiresAt, timer, resolve, reject });
    });
  }
  async sign(body) {
    closed(body, ['id', 'requestId', 'signature', 'rejected']);
    const request = this.signatures.get(body.id);
    if (!request || request.requestId !== body.requestId) throw new Error('WALLET_SIGNATURE_REFUSED');
    if (body.rejected !== true && (typeof body.signature !== 'string' || !/^0x(?:[0-9a-f]{128}|[0-9a-f]{130}|[0-9a-f]{132})$/i.test(body.signature))) throw new Error('WALLET_SIGNATURE_INVALID');
    await this.update(body.id, run => {
      this.approvalValid(run);
      if (run.status !== 'WALLET_SIGNING' || this.now() >= request.expiresAt || !this.selected || this.selected.address !== run.walletPlan.agentAddress) throw new Error('WALLET_SIGNING_EXPIRED');
      run.status = 'WALLET_RUNNING'; if (body.rejected !== true) run.signatureReceived = true;
    });
    this.signatures.delete(body.id); clearTimeout(request.timer);
    if (body.rejected === true) request.reject(new Error('WALLET_SIGNATURE_REFUSED'));
    else request.resolve({ signature: body.signature });
    return { accepted: true };
  }
  async progress(body) {
    closed(body, ['id']); const run = await this.store.read(body.id);
    if (run.funding !== 'wallet') throw new Error('WALLET_ROUTE_REQUIRED');
    const request = this.signatures.get(body.id);
    return { ...walletView(run), ...(request && this.now() < request.expiresAt ? { pendingSignature: {
      id: run.id, requestId: request.requestId, payload: request.payload, approvalHash: request.approvalHash,
    } } : {}) };
  }
  async cancel(body) {
    closed(body, ['id']);
    const run = await this.update(body.id, value => {
      if (!['PREPARED', 'WALLET_PREPARING', 'CANCELED', 'REJECTED'].includes(value.status) || value.walletAttempted) throw new Error('WALLET_RECOVERY_REQUIRED');
      value.status = 'CANCELED';
    });
    await dispose(this.handles.get(body.id)); this.handles.delete(body.id); return walletView(run);
  }
  async stop(body) {
    closed(body, ['id']);
    const stored = await this.store.read(body.id);
    if (stored.funding !== 'wallet') throw new Error('WALLET_ROUTE_REQUIRED');
    if (!stored.walletAttempted) return this.cancel(body);
    const handle = this.handles.get(body.id);
    // Stopping a historical unresolved record does not change or replay it.
    if (!handle) return walletView(stored);
    await this.update(body.id, run => {
      if (!['WALLET_RUNNING', 'WALLET_SIGNING'].includes(run.status)) return;
      const submitted = run.journal.some(item => item.kind === 'chain-submit' || item.kind === 'miner-post');
      run.status = submitted ? 'UNKNOWN' : 'REJECTED';
      run.errorCode = 'WALLET_EXECUTION_STOPPED'; run.finishedAt = new Date(this.now()).toISOString();
    });
    const signing = this.signatures.get(body.id);
    if (signing) {
      clearTimeout(signing.timer); this.signatures.delete(body.id);
      signing.reject(new Error('WALLET_EXECUTION_STOPPED'));
    }
    await dispose(handle);
    if (this.handles.get(body.id) === handle) this.handles.delete(body.id);
    return walletView(await this.store.read(body.id));
  }
  async reconcile(body) {
    closed(body, ['id']); const stored = await this.store.read(body.id);
    if (stored.funding !== 'wallet') throw new Error('WALLET_ROUTE_REQUIRED');
    if (!stored.walletAttempted || !stored.privateIntent) return walletView(stored);
    if (this.handles.has(body.id)) return this.progress(body);
    const observation = await (await this.sdk()).reconcile({ intent: stored.privateIntent, claim: stored.privateClaim });
    return walletView(await this.update(body.id, run => {
      if (run.settlementVerification === 'FINALIZED_EXACT' && ['COMPLETE', 'PAYMENT_REPORTED', 'REFUNDED'].includes(run.status)) return;
      if (observation?.settlementVerification === 'FINALIZED_EXACT' && ['SETTLED', 'REFUNDED'].includes(observation.kind)) {
        run.status = observation.kind === 'SETTLED' ? (run.output ? 'COMPLETE' : 'PAYMENT_REPORTED') : 'REFUNDED';
        run.receiptStatus = observation.kind === 'SETTLED' ? 'settled' : 'released';
        run.settlementVerification = 'FINALIZED_EXACT'; run.observation = serialize(observation);
      } else {
        const pending = pendingObservation(observation, run.walletPlan?.channelId);
        const previousBlock = run.observation?.finalizedBlock;
        if (pending && (typeof previousBlock !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(previousBlock)
          || BigInt(pending.finalizedBlock) >= BigInt(previousBlock))) run.observation = pending;
      }
      // Observing PendingAck, Open or bare Closed never invents a payment result.
    }));
  }
}

function pendingObservation(value, channelId) {
  if (ownData(value, 'kind') !== 'UNKNOWN' || ownData(value, 'settlementVerification') !== 'NOT_VERIFIED'
    || !/^0x[0-9a-f]{64}$/i.test(channelId ?? '') || ownData(value, 'channelId') !== channelId) return null;
  const state = ownData(value, 'channelState'); const block = ownData(value, 'finalizedBlock'); const reason = ownData(value, 'reason');
  if (!['PendingAck', 'Open', 'Closed', 'MISSING'].includes(state) || typeof block !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(block)
    || !['EXACT_TERMINAL_EVENT_NOT_OBSERVED', 'HISTORY_WINDOW_UNAVAILABLE'].includes(reason)) return null;
  return { kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED', channelId, channelState: state, finalizedBlock: block, reason };
}
