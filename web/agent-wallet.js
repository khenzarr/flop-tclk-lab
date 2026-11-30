export const WALLET_TESTNET_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const SS58 = /^[1-9A-HJ-NP-Za-km-z]{45,50}$/;
const HEX = /^0x(?:[0-9a-fA-F]{2})+$/;
const SIGNATURE = /^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130}|[0-9a-fA-F]{132})$/;
const TERMINAL = new Set(['COMPLETE', 'REFUNDED', 'UNKNOWN', 'REJECTED', 'CANCELED', 'FAILED', 'PAYMENT_REPORTED', 'OUTPUT_RECEIVED']);
const PROVIDERS = new Set(['polkadot-js', 'talisman', 'subwallet-js']);
const PAYLOAD_FIELDS = new Set(['address', 'assetId', 'blockHash', 'blockNumber', 'era', 'genesisHash', 'metadataHash',
  'method', 'mode', 'nonce', 'signedExtensions', 'specVersion', 'tip', 'transactionVersion', 'version', 'withSignedTransaction']);
const fail = code => Object.assign(new Error(code), { code });
const clone = value => value == null ? value : structuredClone(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const stable = value => JSON.stringify(value, (_key, item) => plain(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

// The injected wallet keeps custody. This controller never asks for a seed or signs raw bytes.
export function createWalletController({ document, injectedWeb3 = {}, request, onChange = () => {}, onError = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let provider = null; let source = null; let address = null; let extensionAddress = null; let account = null;
  let accounts = []; let active = null; let timer = null; let disposed = false; let epoch = 0; let connectBusy = false; let selecting = false;
  let deadline = 0;
  const attempts = new Set(); const signatureRequests = new Map(); const signedRuns = new Map();
  const providers = () => Object.keys(injectedWeb3).filter(id => PROVIDERS.has(id)
    && typeof injectedWeb3[id]?.enable === 'function').map(id => ({ id, name: id }));
  const notify = (type, value) => onChange({ type, value: clone(value) });
  const error = code => { const value = fail(code); onError(value); return value; };
  const stopPolling = () => { if (timer !== null) clearTimer(timer); timer = null; };
  const view = () => ({ connected: Boolean(provider), source, address, selectedAddress: extensionAddress, accounts: clone(accounts), account: clone(account),
    active: clone(active), providers: providers() });
  const emitAccount = () => notify('account', view());
  const visibleRun = value => {
    const { pendingSignature: _pending, ...run } = value;
    return run;
  };
  const acceptRun = value => {
    if (!plain(value) || typeof value.id !== 'string') throw fail('WALLET_RESPONSE_INVALID');
    active = visibleRun(clone(value)); notify('run', active); return clone(active);
  };
  const listAccounts = async enabled => {
    const rows = await enabled.accounts.get();
    if (!Array.isArray(rows)) throw fail('WALLET_ACCOUNTS_UNAVAILABLE');
    const result = [];
    for (const row of rows.slice(0, 100)) {
      if (!plain(row) || typeof row.address !== 'string' || !SS58.test(row.address)) continue;
      if (row.genesisHash && row.genesisHash !== WALLET_TESTNET_GENESIS) continue;
      if (result.some(item => item.address === row.address)) continue;
      result.push({ address: row.address, source, name: typeof row.name === 'string' ? row.name.slice(0, 80) : '' });
    }
    return result;
  };
  async function select(selected) {
    if (disposed || selecting || !provider || active && !TERMINAL.has(active.status)) throw error('WALLET_BUSY');
    const item = accounts.find(row => row.address === selected);
    if (!item) throw error('WALLET_ACCOUNT_REQUIRED');
    const currentEpoch = epoch; selecting = true;
    try {
      const value = await request('walletConnect', { address: item.address, source });
      if (disposed || epoch !== currentEpoch) throw fail('WALLET_DISCONNECTED');
      const connected = value?.account;
      if (value?.connected !== true || !plain(connected) || typeof connected.address !== 'string' || !SS58.test(connected.address)
        || connected.source !== source) throw error('WALLET_RESPONSE_INVALID');
      account = clone(connected); address = connected.address; extensionAddress = item.address;
      emitAccount(); return clone(account);
    } finally { selecting = false; }
  }
  async function connect(selectedSource) {
    if (disposed || connectBusy || active && !TERMINAL.has(active.status)) throw error('WALLET_BUSY');
    const choices = providers();
    const selected = selectedSource ?? document?.getElementById?.('wallet-provider')?.value ?? (choices.length === 1 ? choices[0].id : null);
    if (!selected || !choices.some(item => item.id === selected)) throw error(choices.length ? 'WALLET_PROVIDER_REQUIRED' : 'WALLET_EXTENSION_REQUIRED');
    connectBusy = true; const currentEpoch = ++epoch; stopPolling();
    try {
      const enabled = await injectedWeb3[selected].enable('TCLK BLACKBOX — FLOP Testnet');
      if (disposed || epoch !== currentEpoch) throw fail('WALLET_DISCONNECTED');
      if (typeof enabled?.accounts?.get !== 'function' || typeof enabled?.signer?.signPayload !== 'function') throw fail('WALLET_PROVIDER_UNSUPPORTED');
      provider = enabled; source = selected; address = null; extensionAddress = null; account = null;
      accounts = await listAccounts(enabled);
      if (!accounts.length) throw fail('WALLET_ACCOUNT_REQUIRED');
      emitAccount();
      if (accounts.length === 1) await select(accounts[0].address);
      return view();
    } catch (cause) {
      if (epoch === currentEpoch) { provider = null; source = null; address = null; extensionAddress = null; account = null; accounts = []; emitAccount(); }
      throw error(['WALLET_DISCONNECTED', 'WALLET_PROVIDER_UNSUPPORTED', 'WALLET_ACCOUNT_REQUIRED'].includes(cause?.code) ? cause.code : 'WALLET_CONNECTION_REFUSED');
    } finally { connectBusy = false; }
  }
  async function prepare(draft) {
    if (disposed || !provider || !address) throw error('WALLET_ACCOUNT_REQUIRED');
    if (active && !TERMINAL.has(active.status) && active.status !== 'PREPARED') throw error('WALLET_BUSY');
    const currentEpoch = epoch;
    const value = await request('walletPrepare', clone(draft));
    if (disposed || epoch !== currentEpoch) throw fail('WALLET_DISCONNECTED');
    return acceptRun(value);
  }
  const bindingValid = (pending, run) => plain(pending) && pending.id === run.id && pending.approvalHash === run.approvalHash
    && typeof pending.requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(pending.requestId)
    && typeof run.approvalHash === 'string' && run.approvalHash.length >= 32
    && run.walletPlan?.agentAddress === address && plain(pending.payload)
    && Object.keys(pending.payload).every(key => PAYLOAD_FIELDS.has(key))
    && pending.payload.withSignedTransaction !== true && pending.payload.address === address
    && pending.payload.genesisHash === WALLET_TESTNET_GENESIS && HEX.test(pending.payload.method ?? '')
    && pending.payload.method.length <= 65538 && pending.payload.method === run.walletPlan.callHex
    && /^0x0+$/.test(pending.payload.tip ?? '') && /^0x[0-9a-fA-F]{4}$/.test(pending.payload.era ?? '')
    && !/^0x0+$/.test(pending.payload.era);
  async function rejectSignature(pending, run) {
    if (typeof pending?.requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(pending.requestId) && pending.id === run.id) {
      try { await request('walletSign', { id: run.id, requestId: pending.requestId, rejected: true }); } catch { /* Refusal does not authorize another attempt. */ }
    }
  }
  async function signPending(pending, run, sessionEpoch) {
    const key = `${run.id}:${pending?.requestId}`;
    const fingerprint = stable(pending);
    if (signatureRequests.has(key)) {
      if (signatureRequests.get(key) !== fingerprint) { await rejectSignature(pending, run); throw fail('WALLET_PAYLOAD_CHANGED'); }
      return;
    }
    if (signedRuns.has(run.id) && signedRuns.get(run.id) !== pending?.requestId) {
      await rejectSignature(pending, run); throw fail('WALLET_SECOND_SIGNATURE_REFUSED');
    }
    signedRuns.set(run.id, pending?.requestId);
    signatureRequests.set(key, fingerprint);
    if (!bindingValid(pending, run) || disposed || sessionEpoch !== epoch || !provider || Date.now() >= deadline) {
      await rejectSignature(pending, run); throw fail('WALLET_PAYLOAD_CHANGED');
    }
    const selectedProvider = provider;
    let stillAvailable = false;
    try { stillAvailable = (await listAccounts(selectedProvider)).some(item => item.address === extensionAddress); } catch { /* Missing account state never authorizes signing. */ }
    if (!stillAvailable || disposed || sessionEpoch !== epoch) { await rejectSignature(pending, run); throw fail('WALLET_ACCOUNT_CHANGED'); }
    let signed; const payload = clone(pending.payload);
    try { signed = await selectedProvider.signer.signPayload(payload); }
    catch { await rejectSignature(pending, run); throw fail('WALLET_SIGNING_REFUSED'); }
    if (disposed || sessionEpoch !== epoch || selectedProvider !== provider || !bindingValid(pending, run) || Date.now() >= deadline
      || stable(payload) !== stable(pending.payload)) {
      await rejectSignature(pending, run); throw fail('WALLET_ACCOUNT_CHANGED');
    }
    if (!plain(signed) || Object.hasOwn(signed, 'signedTransaction') || !SIGNATURE.test(signed.signature ?? '')) {
      await rejectSignature(pending, run); throw fail('WALLET_SIGNATURE_INVALID');
    }
    let stillAuthorized = false;
    try { stillAuthorized = (await listAccounts(selectedProvider)).some(item => item.address === extensionAddress); } catch { /* Revoked access never authorizes forwarding a signature. */ }
    if (!stillAuthorized || disposed || sessionEpoch !== epoch || selectedProvider !== provider || !bindingValid(pending, run)
      || Date.now() >= deadline) {
      await rejectSignature(pending, run); throw fail('WALLET_ACCOUNT_CHANGED');
    }
    await request('walletSign', { id: run.id, requestId: pending.requestId, signature: signed.signature });
  }
  function schedule(run, sessionEpoch) {
    if (disposed || sessionEpoch !== epoch || !provider || TERMINAL.has(run.status)) return;
    if (Date.now() >= deadline) { onError(fail('WALLET_WAIT_LIMIT')); return; }
    timer = setTimer(() => { timer = null; return poll(run, sessionEpoch); }, 1000);
  }
  async function poll(approved, sessionEpoch) {
    if (disposed || epoch !== sessionEpoch || !provider) return;
    if (Date.now() >= deadline) { stopPolling(); onError(fail('WALLET_WAIT_LIMIT')); return; }
    try {
      const value = await request('walletProgress', { id: approved.id });
      if (disposed || epoch !== sessionEpoch || !provider) return;
      const observed = value?.run ?? value;
      if (!plain(observed) || observed.id !== approved.id || observed.approvalHash !== approved.approvalHash
        || stable(observed.walletPlan) !== stable(approved.walletPlan)) {
        await rejectSignature(value?.pendingSignature, approved); throw fail('WALLET_PAYLOAD_CHANGED');
      }
      acceptRun(observed);
      const pending = value.pendingSignature;
      if (pending) await signPending(pending, approved, sessionEpoch);
      schedule(active, sessionEpoch);
    } catch (cause) {
      stopPolling(); onError(fail(['WALLET_PAYLOAD_CHANGED', 'WALLET_ACCOUNT_CHANGED', 'WALLET_SIGNATURE_INVALID', 'WALLET_SIGNING_REFUSED', 'WALLET_SECOND_SIGNATURE_REFUSED'].includes(cause?.code)
        ? cause.code : 'WALLET_PROGRESS_UNAVAILABLE'));
    }
  }
  async function run(value) {
    if (disposed || !provider || !address) throw error('WALLET_ACCOUNT_REQUIRED');
    if (!plain(value) || typeof value.id !== 'string' || !value.approvalHash || value.walletPlan?.agentAddress !== address) throw error('WALLET_APPROVAL_CHANGED');
    if (attempts.has(value.id)) throw error('RUN_ALREADY_ATTEMPTED');
    attempts.add(value.id); stopPolling(); const currentEpoch = epoch; const approved = clone(value);
    try {
      const result = await request('walletRun', { id: approved.id, approvalHash: approved.approvalHash });
      if (disposed || epoch !== currentEpoch) throw fail('WALLET_DISCONNECTED');
      if (result.id !== approved.id || result.approvalHash !== approved.approvalHash
        || stable(result.walletPlan) !== stable(approved.walletPlan)) throw fail('WALLET_APPROVAL_CHANGED');
      acceptRun(result); deadline = Date.now() + 22 * 60 * 1000; schedule(active, currentEpoch); return clone(active);
    } catch { throw error('WALLET_RUN_UNCONFIRMED'); }
  }
  async function cancel(value) {
    if (disposed || !value?.id) throw error('WALLET_RUN_REQUIRED');
    const result = await request('walletCancel', { id: value.id });
    if (active?.id === value.id) stopPolling(); return acceptRun(result);
  }
  async function reconcile(value) {
    if (disposed || !value?.id) throw error('WALLET_RUN_REQUIRED');
    // This explicit action only reads retained/finalized state; it never resumes signing or submission.
    return acceptRun(await request('walletReconcile', { id: value.id }));
  }
  async function disconnect() {
    ++epoch; stopPolling(); provider = null; source = null; address = null; extensionAddress = null; account = null; accounts = [];
    emitAccount();
    try { await request('walletDisconnect', {}); } catch { onError(fail('WALLET_DISCONNECT_UNCONFIRMED')); }
    // Existing work stays auditable. Disconnecting is not cancellation, recovery or a refund.
  }
  function dispose() { disposed = true; ++epoch; stopPolling(); provider = null; signatureRequests.clear(); signedRuns.clear(); }
  return { connect, select, prepare, run, cancel, reconcile, disconnect, dispose, view };
}
