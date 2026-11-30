export const WALLET_TESTNET_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const SS58 = /^[1-9A-HJ-NP-Za-km-z]{45,50}$/;
const HEX = /^0x(?:[0-9a-fA-F]{2})+$/;
const SIGNATURE = /^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130}|[0-9a-fA-F]{132})$/;
const TERMINAL = new Set(['COMPLETE', 'REFUNDED', 'UNKNOWN', 'REJECTED', 'CANCELED', 'FAILED', 'PAYMENT_REPORTED', 'OUTPUT_RECEIVED']);
const PROVIDERS = new Set(['polkadot-js', 'talisman', 'subwallet-js']);
const CONNECTION_CODES = new Set(['WALLET_DISCONNECTED', 'WALLET_PROVIDER_UNSUPPORTED', 'WALLET_ACCOUNT_REQUIRED',
  'WALLET_AUTHORIZATION_UNAVAILABLE', 'WALLET_ACCOUNTS_UNAVAILABLE', 'WALLET_ACCOUNT_READ_UNAVAILABLE',
  'WALLET_SITE_NOT_AUTHORIZED', 'WALLET_ACCOUNTS_NOT_SHARED',
  'PAIRING_EXPIRED', 'AGENT_SESSION_REQUIRED', 'AGENT_RESPONSE_INVALID',
  'WALLET_ACCOUNT_INVALID', 'WALLET_NETWORK_UNAVAILABLE', 'WALLET_RUNTIME_UNSUPPORTED', 'WALLET_NETWORK_REFUSED',
  'NETWORK_IDENTITY_UNVERIFIED', 'WALLET_READ_TIMEOUT', 'WALLET_FINALITY_STALE', 'LOCAL_STATE_BUSY',
  'WALLET_REQUEST_INVALID', 'WALLET_RESPONSE_INVALID', 'WALLET_BUSY', 'WALLET_SDK_PIN_MISMATCH']);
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
  let accounts = []; let active = null; let disposed = false; let epoch = 0; let connectBusy = false; let selecting = false; let signing = false;
  let signatureLane = Promise.resolve();
  const watches = new Map();
  const attempts = new Set(); const signatureRequests = new Map(); const signedRuns = new Map();
  const currentRegistry = () => {
    const value = typeof injectedWeb3 === 'function' ? injectedWeb3() : injectedWeb3;
    return value && typeof value === 'object' ? value : {};
  };
  const providers = (registry = currentRegistry()) => Object.keys(registry).filter(id => PROVIDERS.has(id)
    && typeof registry[id]?.enable === 'function').map(id => ({ id, name: id }));
  const notify = (type, value) => onChange({ type, value: clone(value) });
  const error = code => { const value = fail(code); onError(value); return value; };
  const stopPolling = id => {
    for (const [runId, watch] of watches) if (id === undefined || id === runId) {
      if (watch.timer !== null) clearTimer(watch.timer); watches.delete(runId);
    }
  };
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
    let rows;
    try { rows = await enabled.accounts.get(); }
    catch (cause) {
      if (typeof cause?.message === 'string' && /^Site .+ has not been authorised for Talisman yet$/.test(cause.message)) throw fail('WALLET_SITE_NOT_AUTHORIZED');
      if (typeof cause?.message === 'string' && /^No Talisman wallet accounts are authorised to connect to .+$/.test(cause.message)) throw fail('WALLET_ACCOUNTS_NOT_SHARED');
      throw cause;
    }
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
    if (disposed || selecting || signing || !provider) throw error('WALLET_BUSY');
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
    } catch (cause) {
      throw error(CONNECTION_CODES.has(cause?.code) ? cause.code : 'WALLET_ACCOUNT_READ_UNAVAILABLE');
    } finally { selecting = false; }
  }
  async function connect(selectedSource) {
    if (disposed || connectBusy || selecting || signing) throw error('WALLET_BUSY');
    const registry = currentRegistry(); const choices = providers(registry);
    const selected = selectedSource ?? document?.getElementById?.('wallet-provider')?.value ?? (choices.length === 1 ? choices[0].id : null);
    if (!selected || !choices.some(item => item.id === selected)) throw error(choices.length ? 'WALLET_PROVIDER_REQUIRED' : 'WALLET_EXTENSION_REQUIRED');
    const selectedProvider = registry[selected];
    connectBusy = true; const currentEpoch = ++epoch; stopPolling();
    let failureCode = 'WALLET_AUTHORIZATION_UNAVAILABLE';
    try {
      const enabled = await selectedProvider.enable('TCLK BLACKBOX — FLOP Testnet');
      if (disposed || epoch !== currentEpoch) throw fail('WALLET_DISCONNECTED');
      if (typeof enabled?.accounts?.get !== 'function' || typeof enabled?.signer?.signPayload !== 'function') throw fail('WALLET_PROVIDER_UNSUPPORTED');
      provider = enabled; source = selected; address = null; extensionAddress = null; account = null;
      failureCode = 'WALLET_ACCOUNTS_UNAVAILABLE';
      accounts = await listAccounts(enabled);
      if (!accounts.length) throw fail('WALLET_ACCOUNT_REQUIRED');
      emitAccount();
      failureCode = 'WALLET_ACCOUNT_READ_UNAVAILABLE';
      if (accounts.length === 1) await select(accounts[0].address);
      return view();
    } catch (cause) {
      if (epoch === currentEpoch) { provider = null; source = null; address = null; extensionAddress = null; account = null; accounts = []; emitAccount(); }
      throw error(CONNECTION_CODES.has(cause?.code) ? cause.code : failureCode);
    } finally { connectBusy = false; }
  }
  async function prepare(draft) {
    if (disposed || !provider || !address) throw error('WALLET_ACCOUNT_REQUIRED');
    if (connectBusy || selecting) throw error('WALLET_BUSY');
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
  async function signPending(pending, run, watch) {
    if (selecting || connectBusy) return;
    const sessionEpoch = watch.epoch;
    const key = `${run.id}:${pending?.requestId}`;
    const fingerprint = stable(pending);
    if (signatureRequests.has(key)) {
      if (signatureRequests.get(key) !== fingerprint) { await rejectSignature(pending, run); throw fail('WALLET_PAYLOAD_CHANGED'); }
      return;
    }
    if (signedRuns.has(run.id) && signedRuns.get(run.id) !== pending?.requestId) {
      await rejectSignature(pending, run); throw fail('WALLET_SECOND_SIGNATURE_REFUSED');
    }
    if (!bindingValid(pending, run) || disposed || sessionEpoch !== epoch || !provider || watches.get(run.id) !== watch) {
      await rejectSignature(pending, run); throw fail('WALLET_PAYLOAD_CHANGED');
    }
    const previousSignature = signatureLane; let releaseSignature;
    signatureLane = new Promise(resolve => { releaseSignature = resolve; });
    await previousSignature; signing = true;
    try {
      if (selecting || connectBusy) return;
      if (!bindingValid(pending, run) || disposed || sessionEpoch !== epoch || !provider || watches.get(run.id) !== watch) {
        await rejectSignature(pending, run); throw fail('WALLET_PAYLOAD_CHANGED');
      }
      signedRuns.set(run.id, pending?.requestId);
      signatureRequests.set(key, fingerprint);
      const selectedProvider = provider;
      let stillAvailable = false;
      try { stillAvailable = (await listAccounts(selectedProvider)).some(item => item.address === extensionAddress); } catch { /* Missing account state never authorizes signing. */ }
      if (!stillAvailable || disposed || sessionEpoch !== epoch || watches.get(run.id) !== watch) { await rejectSignature(pending, run); throw fail('WALLET_ACCOUNT_CHANGED'); }
      let signed; const payload = clone(pending.payload);
      try { signed = await selectedProvider.signer.signPayload(payload); }
      catch { await rejectSignature(pending, run); throw fail('WALLET_SIGNING_REFUSED'); }
      if (disposed || sessionEpoch !== epoch || selectedProvider !== provider || !bindingValid(pending, run) || watches.get(run.id) !== watch
        || stable(payload) !== stable(pending.payload)) {
        await rejectSignature(pending, run); throw fail('WALLET_ACCOUNT_CHANGED');
      }
      if (!plain(signed) || Object.hasOwn(signed, 'signedTransaction') || !SIGNATURE.test(signed.signature ?? '')) {
        await rejectSignature(pending, run); throw fail('WALLET_SIGNATURE_INVALID');
      }
      let stillAuthorized = false;
      try { stillAuthorized = (await listAccounts(selectedProvider)).some(item => item.address === extensionAddress); } catch { /* Revoked access never authorizes forwarding a signature. */ }
      if (!stillAuthorized || disposed || sessionEpoch !== epoch || selectedProvider !== provider || !bindingValid(pending, run) || watches.get(run.id) !== watch) {
        await rejectSignature(pending, run); throw fail('WALLET_ACCOUNT_CHANGED');
      }
      await request('walletSign', { id: run.id, requestId: pending.requestId, signature: signed.signature });
    } finally { signing = false; releaseSignature(); }
  }
  function schedule(run, watch) {
    if (disposed || watch.epoch !== epoch || !provider || watches.get(run.id) !== watch) return;
    if (TERMINAL.has(run.status)) { stopPolling(run.id); return; }
    watch.timer = setTimer(() => { watch.timer = null; return poll(run, watch); }, 1000);
  }
  async function poll(approved, watch) {
    const sessionEpoch = watch.epoch;
    if (disposed || epoch !== sessionEpoch || !provider || watches.get(approved.id) !== watch) return;
    try {
      const value = await request('walletProgress', { id: approved.id });
      if (disposed || epoch !== sessionEpoch || !provider || watches.get(approved.id) !== watch) return;
      const observed = value?.run ?? value;
      if (!plain(observed) || observed.id !== approved.id || observed.approvalHash !== approved.approvalHash
        || stable(observed.walletPlan) !== stable(approved.walletPlan)) {
        await rejectSignature(value?.pendingSignature, approved); throw fail('WALLET_PAYLOAD_CHANGED');
      }
      acceptRun(observed);
      const pending = value.pendingSignature;
      if (pending) await signPending(pending, approved, watch);
      schedule(observed, watch);
    } catch (cause) {
      if (disposed || epoch !== sessionEpoch || !provider || watches.get(approved.id) !== watch) return;
      stopPolling(approved.id); onError(fail(['WALLET_PAYLOAD_CHANGED', 'WALLET_ACCOUNT_CHANGED', 'WALLET_SIGNATURE_INVALID', 'WALLET_SIGNING_REFUSED', 'WALLET_SECOND_SIGNATURE_REFUSED'].includes(cause?.code)
        ? cause.code : 'WALLET_PROGRESS_UNAVAILABLE'));
    }
  }
  async function run(value) {
    if (disposed || !provider || !address) throw error('WALLET_ACCOUNT_REQUIRED');
    if (!plain(value) || typeof value.id !== 'string' || !value.approvalHash || value.walletPlan?.agentAddress !== address) throw error('WALLET_APPROVAL_CHANGED');
    if (attempts.has(value.id) || value.status !== 'PREPARED') throw error('RUN_ALREADY_ATTEMPTED');
    if (connectBusy || selecting) throw error('WALLET_BUSY');
    attempts.add(value.id); stopPolling(value.id); const currentEpoch = epoch; const approved = clone(value);
    try {
      const result = await request('walletRun', { id: approved.id, approvalHash: approved.approvalHash });
      if (disposed || epoch !== currentEpoch) throw fail('WALLET_DISCONNECTED');
      if (result.id !== approved.id || result.approvalHash !== approved.approvalHash
        || stable(result.walletPlan) !== stable(approved.walletPlan)) throw fail('WALLET_APPROVAL_CHANGED');
      acceptRun(result); const watch = { epoch: currentEpoch, timer: null };
      watches.set(result.id, watch); schedule(result, watch); return clone(result);
    } catch { throw error('WALLET_RUN_UNCONFIRMED'); }
  }
  async function cancel(value) {
    if (disposed || !value?.id) throw error('WALLET_RUN_REQUIRED');
    const result = await request('walletCancel', { id: value.id });
    stopPolling(value.id); return acceptRun(result);
  }
  async function stop(value) {
    if (disposed || !value?.id) throw error('WALLET_RUN_REQUIRED');
    stopPolling(value.id);
    const result = await request('stop', { id: value.id });
    return acceptRun(result);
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
  return { connect, select, prepare, run, cancel, stop, reconcile, disconnect, dispose, view };
}
