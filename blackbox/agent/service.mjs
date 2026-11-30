import { createHash, randomUUID } from 'node:crypto';
import { AgentStore } from './store.mjs';
import { AgentGateway, TESTNET_GATEWAY, TESTNET_GENESIS } from './gateway.mjs';
import { dailyHeld, flopRaw as raw, pendingSpend as pending, taskPrompt } from './tasks.mjs';
import { WalletService, walletView } from './wallet-service.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

export class AgentService {
  #key = null;
  constructor({ root, gateway = new AgentGateway(), walletAdapter, now = () => Date.now(), dailyLimitFlop = null } = {}) {
    this.store = new AgentStore(root); this.gateway = gateway; this.now = now; this.dailyLimit = dailyLimitFlop === null ? null : raw(dailyLimitFlop);
    this.dailyLimitFlop = dailyLimitFlop; this.controllers = new Map();
    this.wallet = new WalletService({ store: this.store, adapter: walletAdapter, now, dailyLimitFlop });
  }
  configure({ apiKey }) {
    if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{8,4096}$/.test(apiKey)) throw new Error('ACCESS_KEY_INVALID');
    if (this.controllers.size) throw new Error('RUN_IN_PROGRESS');
    this.#key = apiKey; return { credentialConfigured: true };
  }
  async status() {
    const gateway = await this.gateway.status(); const runs = await this.store.list();
    return { network: 'FLOP Testnet', phase: 'NOT_VERIFIED', credentialConfigured: Boolean(this.#key),
      gateway: { ready: gateway.ready, reason: gateway.reason }, models: gateway.models,
      dailyLimitFlop: this.dailyLimitFlop, spendingFrozen: runs.some(pending),
      wallet: this.wallet.connection(),
      runs: runs.slice(0, 50).map(run => this.view(run)) };
  }
  view(run) {
    if (run.funding === 'wallet') return walletView(run);
    const { body: _body, credentialHash: _credentialHash, ...view } = run;
    return view;
  }
  async prepare({ requestId, task, input, model, maxCostFlop }) {
    if (!this.#key) throw new Error('ACCESS_KEY_REQUIRED');
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(requestId ?? '')) throw new Error('TASK_INVALID');
    const amount = raw(maxCostFlop); const gatewayAmount = Number(maxCostFlop);
    // The gateway accepts a JSON number. It must retain the exact approved decimal value.
    if (amount <= 0n || (this.dailyLimit !== null && amount > this.dailyLimit)
      || raw(String(gatewayAmount)) !== amount) throw new Error('BUDGET_INVALID');
    const prompt = taskPrompt({ task, input, model });
    const body = { model, messages: [{ role: 'user', content: prompt }], max_tokens: 1024,
      max_cost_flop: gatewayAmount, max_wait_ms: 30000, stream: false };
    const draftHash = hash(JSON.stringify(body));
    return this.store.transaction(async () => {
      const runs = await this.store.list(); const old = runs.find(run => run.requestId === requestId);
      if (old) { if (old.draftHash !== draftHash || old.credentialHash !== hash(this.#key)) throw new Error('TASK_ID_CONFLICT'); return this.view(old); }
      if (runs.some(pending)) throw new Error('CHECK_PENDING_PAYMENT');
      const run = { id: `agent-${randomUUID()}`, requestId, draftHash, task, input: input.trim(), prompt, model, maxCostFlop,
        credentialHash: hash(this.#key), gateway: TESTNET_GATEWAY, genesisHash: TESTNET_GENESIS, body,
        status: 'PREPARED', receiptStatus: 'UNVERIFIED', rewardStatus: 'NOT_VERIFIED', settlementVerification: 'NOT_CHAIN_VERIFIED',
        postCalls: 0, automaticRetries: 0, createdAt: new Date(this.now()).toISOString() };
      await this.store.save(run); return this.view(run);
    });
  }
  async run({ id }) {
    if (!this.#key) throw new Error('ACCESS_KEY_REQUIRED');
    const key = this.#key; const readiness = await this.gateway.status();
    if (!readiness.ready) throw new Error(readiness.reason);
    const preview = await this.store.read(id);
    if (preview.funding === 'wallet') throw new Error('WALLET_ROUTE_REQUIRED');
    if (preview.status !== 'PREPARED' || preview.postCalls !== 0) throw new Error('RUN_ALREADY_ATTEMPTED');
    await this.gateway.validateAccess(key, preview);
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 45000);
    let run;
    try {
      run = await this.store.transaction(async () => {
        const value = await this.store.read(id);
        if (value.status !== 'PREPARED' || value.postCalls !== 0) throw new Error('RUN_ALREADY_ATTEMPTED');
        if (this.#key !== key || value.credentialHash !== hash(key)) throw new Error('ORIGINAL_ACCESS_REQUIRED');
        if (hash(JSON.stringify(value.body)) !== value.draftHash || value.body.model !== value.model
          || value.body.max_cost_flop !== Number(value.maxCostFlop) || value.gateway !== TESTNET_GATEWAY
          || value.genesisHash !== TESTNET_GENESIS) throw new Error('PREVIEW_CHANGED');
        if (!readiness.models.some(model => model.id === value.model)) throw new Error('MODEL_UNAVAILABLE');
        const runs = await this.store.list(); if (runs.some(pending)) throw new Error('CHECK_PENDING_PAYMENT');
        if (this.dailyLimit !== null) {
          const date = new Date(this.now()).toISOString().slice(0, 10);
          if (dailyHeld(runs, date) + raw(value.maxCostFlop) > this.dailyLimit) throw new Error('DAILY_BUDGET_REACHED');
        }
        value.status = 'SUBMITTING'; value.postCalls = 1; value.startedAt = new Date(this.now()).toISOString();
        await this.store.save(value); this.controllers.set(id, controller); return value;
      });
      try {
        const response = await this.gateway.complete(key, run, controller.signal);
        const output = response.choices?.[0]?.message?.content;
        if (response.model !== run.model || typeof output !== 'string' || !output || Buffer.byteLength(output) > 256000) throw new Error('OUTPUT_UNVERIFIED');
        run.status = 'OUTPUT_RECEIVED'; run.output = output;
      } catch { run.status = 'UNKNOWN'; run.errorCode = controller.signal.aborted ? 'WAIT_STOPPED_OUTCOME_UNKNOWN' : 'REQUEST_OUTCOME_UNKNOWN'; }
      run.finishedAt = new Date(this.now()).toISOString();
      await this.store.transaction(async () => {
        const current = await this.store.read(id);
        current.status = run.status; current.finishedAt = run.finishedAt;
        if (run.output !== undefined) current.output = run.output;
        if (run.errorCode !== undefined) current.errorCode = run.errorCode;
        if (current.status === 'UNKNOWN' && ['settled', 'released'].includes(current.receiptStatus)) current.status = 'PAYMENT_REPORTED';
        await this.store.save(current);
      });
      // Receipt lookup is GET-only and never replays the paid request.
      return await this.reconcile({ id });
    } finally { clearTimeout(timeout); if (this.controllers.get(id) === controller) this.controllers.delete(id); }
  }
  async stop({ id }) {
    if ((await this.store.read(id)).funding === 'wallet') return this.wallet.cancel({ id });
    const controller = this.controllers.get(id);
    if (controller) { controller.abort(); return { ...this.view(await this.store.read(id)), errorCode: 'WAIT_STOPPED_OUTCOME_UNKNOWN' }; }
    return this.store.transaction(async () => {
      const run = await this.store.read(id);
      if (run.status === 'PREPARED') { run.status = 'CANCELED'; await this.store.save(run); }
      return this.view(run);
    });
  }
  async reconcile({ id }) {
    const run = await this.store.read(id);
    if (run.funding === 'wallet') return this.wallet.reconcile({ id });
    if (!this.#key || hash(this.#key) !== run.credentialHash) throw new Error('ORIGINAL_ACCESS_REQUIRED');
    if (run.postCalls !== 1) return this.view(run);
    let receipt;
    try { receipt = await this.gateway.receipt(this.#key, run); }
    catch { return this.view(run); }
    if (receipt.request_id !== run.requestId || receipt.correlation_id !== run.id || receipt.model !== run.model
      || !['reserved', 'estimated', 'settled', 'released'].includes(receipt.state)) throw new Error('RECEIPT_BINDING_MISMATCH');
    if (receipt.settled_spend_raw !== null && (typeof receipt.settled_spend_raw !== 'string' || receipt.settled_spend_raw.length > 40
      || !/^(?:0|[1-9][0-9]*)$/.test(receipt.settled_spend_raw)
      || BigInt(receipt.settled_spend_raw) > raw(run.maxCostFlop))) throw new Error('RECEIPT_BUDGET_MISMATCH');
    // Only bounded public metadata is retained; raw gateway errors and credentials never are.
    const observed = { state: receipt.state, request_id: receipt.request_id, correlation_id: receipt.correlation_id, model: receipt.model,
      settled_spend_raw: receipt.settled_spend_raw, terminal_event: typeof receipt.terminal_event === 'string' ? receipt.terminal_event.slice(0, 200) : null,
      channel_id: typeof receipt.channel_id === 'string' ? receipt.channel_id.slice(0, 200) : null };
    return this.store.transaction(async () => {
      const current = await this.store.read(id);
      if (['settled', 'released'].includes(current.receiptStatus)) return this.view(current);
      current.receipt = observed; current.receiptStatus = receipt.state;
      if (['settled', 'released'].includes(receipt.state) && ['UNKNOWN', 'SUBMITTING'].includes(current.status)) current.status = 'PAYMENT_REPORTED';
      await this.store.save(current); return this.view(current);
    });
  }

  walletConnect(body) { return this.wallet.connect(body); }
  walletDisconnect(body) { return this.wallet.disconnect(body); }
  walletPrepare(body) { return this.wallet.prepare(body); }
  walletRun(body) { return this.wallet.run(body); }
  walletProgress(body) { return this.wallet.progress(body); }
  walletSign(body) { return this.wallet.sign(body); }
  walletCancel(body) { return this.wallet.cancel(body); }
  walletReconcile(body) { return this.wallet.reconcile(body); }
}
