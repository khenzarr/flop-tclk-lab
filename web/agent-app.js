import { createWalletController } from './agent-wallet.js';

const SESSION_KEY = 'blackbox-agent-session';
const API_ACTIONS = new Set(['status', 'configure', 'prepare', 'run', 'stop', 'reconcile',
  'walletConnect', 'walletDisconnect', 'walletPrepare', 'walletRun', 'walletProgress', 'walletSign', 'walletCancel', 'walletReconcile']);
const TASKS = Object.freeze({
  custom: { title: 'Custom task', label: 'Your task', placeholder: 'For example: Turn these changes into concise release notes for users…' },
  'release-summary': { title: 'Release summary', label: 'Changes or commit notes', placeholder: 'Paste the changes you want summarized…' },
  'explain-log': { title: 'Explain logs', label: 'Logs to review', placeholder: 'Add the error lines and expected behavior. Remove tokens and private details first…' },
});
const STATUS_COPY = Object.freeze({
  PREPARED: ['Ready for review', 'No inference request has been sent. Review the content and cap, then confirm the run.'],
  SUBMITTING: ['Running', 'The request was sent. Waiting for the result; this run will not be sent again.'],
  OUTPUT_RECEIVED: ['Response received', 'The model response was saved. Review payment and reward status separately in the record below.'],
  PAYMENT_REPORTED: ['Payment status reported', 'The gateway reported a terminal payment status; the model response could not be recovered. This is not independent chain finality verification. The same request will not be sent again.'],
  UNKNOWN: ['Outcome unknown', 'The request outcome could not be verified. It will not be retried. You can check the existing run for an update.'],
  REJECTED: ['Request rejected', 'This run did not complete. Check access and model availability. No automatic retry was made.'],
  CANCELED: ['Stopped', 'Local waiting or preparation was stopped. This does not undo a submitted operation or mean that a payment was refunded.'],
  WALLET_PREPARING: ['Checking session', 'Reading Testnet and preparing an exact session preview. No wallet signature or paid request is made.'],
  WALLET_SIGNING: ['Approve in your wallet', 'Check the exact Testnet transaction in your wallet extension. Refusing it does not trigger another signature request.'],
  WALLET_RUNNING: ['Wallet session running', 'This approved session can open a channel, request one verified turn and send its payment receipt. It will not start another session automatically.'],
  COMPLETE: ['Payment finalized', 'The exact session settlement was matched in a finalized Testnet block. Reward attribution remains unverified.'],
  REFUNDED: ['Refund finalized', 'An exact refund event was matched in finalized Testnet history. Network transaction fees may remain spent.'],
});
const MINER_PHASE_LABELS = Object.freeze({ open: 'session opening', turn: 'the inference turn', ack: 'the acknowledgement',
  checkpoint: 'the checkpoint', close: 'session closing' });
function minerHttpFailure(run) {
  if (run.errorCode !== 'WALLET_MINER_HTTP_REFUSED' || typeof run.minerPhase !== 'string'
    || !Object.hasOwn(MINER_PHASE_LABELS, run.minerPhase) || !Number.isInteger(run.minerHttpStatus)
    || run.minerHttpStatus < 400 || run.minerHttpStatus > 599) return null;
  return { phase: run.minerPhase, label: MINER_PHASE_LABELS[run.minerPhase], status: run.minerHttpStatus };
}
function walletChannelObservation(run) {
  const value = run.observation;
  if (run.funding !== 'wallet' || run.status !== 'UNKNOWN' || !value || typeof value !== 'object'
    || value.kind !== 'UNKNOWN' || value.settlementVerification !== 'NOT_VERIFIED'
    || typeof value.channelId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value.channelId)
    || value.channelId !== run.walletPlan?.channelId
    || !['PendingAck', 'Open', 'Closed', 'MISSING'].includes(value.channelState)
    || typeof value.finalizedBlock !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value.finalizedBlock)
    || !['EXACT_TERMINAL_EVENT_NOT_OBSERVED', 'HISTORY_WINDOW_UNAVAILABLE'].includes(value.reason)) return null;
  const detail = {
    PendingAck: 'The miner had not acknowledged this channel. The payment outcome remains unresolved.',
    Open: 'The miner acknowledged this channel. This does not establish inference completion or finalized payment.',
    Closed: 'A closed channel alone does not establish settlement or a refund. The payment outcome remains unresolved.',
    MISSING: 'This channel was not found in that finalized state. This alone does not establish settlement or a refund.',
  }[value.channelState];
  return { state: value.channelState, block: value.finalizedBlock,
    explanation: `At finalized block ${value.finalizedBlock}, the observed channel state was ${value.channelState}. ${detail}`,
    history: value.reason === 'HISTORY_WINDOW_UNAVAILABLE' ? 'History window unavailable' : 'Exact terminal event not observed' };
}
const ERROR_COPY = Object.freeze({
  PAIRING_REQUIRED: 'Local connection required. Reopen the BLACKBOX Agent launcher.',
  PAIRING_EXPIRED: 'Your local connection expired. Reopen the BLACKBOX Agent launcher.',
  AGENT_SESSION_REQUIRED: 'Local connection required. Reopen the BLACKBOX Agent launcher.',
  ACCESS_KEY_REQUIRED: 'Connect your FLOP access key first.',
  ACCESS_KEY_INVALID: 'The access key was not accepted. Check your FLOP Testnet gateway key.',
  ACCESS_KEY_REFUSED: 'The gateway refused this access key. Check that it is a valid FLOP Testnet key.',
  ACCESS_EXPIRED: 'This access key has expired. Contact the gateway issuer; renewed access is not guaranteed.',
  ACCESS_SCOPE_REFUSED: 'This access key is not authorized for the selected model or action. Choose an allowed model.',
  ACCESS_QUOTA_LOW: 'The remaining access quota does not cover this run cap. Review the cap and available quota.',
  ACCESS_UNAVAILABLE: 'Gateway access checks are unavailable. The run was not sent; you can check again later.',
  TASK_INVALID: 'The task was not accepted. Check the input length and selected model.',
  BUDGET_INVALID: 'Invalid spending amount. Enter a positive amount with up to six decimal places.',
  CHECK_PENDING_PAYMENT: 'An earlier run has an unknown payment status. Check its original record in My runs. New runs need their own review and approval.',
  RUN_ALREADY_ATTEMPTED: 'This run was already sent. Check the existing record; it cannot be sent again.',
  ORIGINAL_ACCESS_REQUIRED: 'Connect the same access key used for the original run to check this record.',
  PREVIEW_CHANGED: 'The approval preview changed. Review the task again before running it.',
  MODEL_UNAVAILABLE: 'The selected model is unavailable. Refresh the model list.',
  DAILY_BUDGET_REACHED: 'A configured daily cap was reached. Review the existing record and current settings.',
  RECEIPT_BINDING_MISMATCH: 'The gateway payment record did not match this run. Review the existing record before sending anything new.',
  RECEIPT_BUDGET_MISMATCH: 'The gateway payment amount did not match the approved cap. Stop spending and review the existing record.',
  GATEWAY_UNAVAILABLE: 'The FLOP gateway is unavailable. Refresh the connection later.',
  NETWORK_IDENTITY_UNVERIFIED: 'The connected network could not be verified as FLOP Testnet. The run was not sent.',
  LOCAL_STATE_BUSY: 'The local record is locked. Check the active run; the lock is not removed automatically.',
  RUN_IN_PROGRESS: 'A run is in progress. Wait for its result before changing the access key.',
  WALLET_EXTENSION_REQUIRED: 'Install Polkadot.js, Talisman or SubWallet in this browser, then reload. The Work preview may not support wallet extensions.',
  WALLET_PROVIDER_REQUIRED: 'Choose the wallet extension you want to connect.',
  WALLET_PROVIDER_UNSUPPORTED: 'This extension does not provide the supported transaction signer.',
  WALLET_ACCOUNT_REQUIRED: 'Choose a dedicated FLOP Testnet account from your wallet.',
  WALLET_CONNECTION_REFUSED: 'Wallet connection was refused or unavailable. No signing or spending was started.',
  WALLET_AUTHORIZATION_UNAVAILABLE: 'Wallet extension authorization did not complete. Open the extension from this browser\'s toolbar, unlock it and check account access for 127.0.0.1, then choose Connect wallet again. No signing or spending was started.',
  WALLET_ACCOUNTS_UNAVAILABLE: 'The wallet extension responded, but its account list could not be read. Open the extension and check which native SS58 accounts are shared with 127.0.0.1:8787, then reconnect. No signing or spending was started.',
  WALLET_SITE_NOT_AUTHORIZED: 'Talisman has not authorized 127.0.0.1:8787. Choose Connect wallet and approve the account-sharing prompt in Talisman. A new site may not appear in Connected Sites until this succeeds. If no prompt appears, use the browser where your wallet approval window works. Connecting does not sign or spend.',
  WALLET_ACCOUNTS_NOT_SHARED: 'Talisman has no accounts shared with 127.0.0.1:8787. Select your intended native FLOP account in Talisman\'s site connection, then reconnect. Connecting does not sign or spend.',
  WALLET_ACCOUNT_READ_UNAVAILABLE: 'The wallet shared an account, but the local Agent could not finish reading it. Check the local connection and retry. No signing or spending was started.',
  AGENT_RESPONSE_INVALID: 'The local Agent returned an unreadable response. Check the launcher and reconnect.',
  WALLET_NOT_CONNECTED: 'Connect your FLOP Testnet account first.',
  WALLET_BUSY: 'A wallet connection or signature prompt is in progress. Finish that interaction, then try again.',
  WALLET_APPROVAL_CHANGED: 'The wallet session differs from its approved preview. Review it again; nothing new was authorized.',
  WALLET_PREVIEW_EXPIRED: 'This preview expired or the Runner restarted. Cancel it and prepare again; no replacement is created automatically.',
  WALLET_PAYLOAD_CHANGED: 'The transaction did not match the reviewed session. The wallet signature was refused.',
  WALLET_ACCOUNT_CHANGED: 'The selected wallet account changed. The signature was not passed to the Runner.',
  WALLET_SIGNING_REFUSED: 'Signing was refused. No automatic retry or replacement session was started.',
  WALLET_SIGNING_EXPIRED: 'The wallet approval timed out. Inspect the existing run before doing anything else.',
  WALLET_SIGNATURE_INVALID: 'The wallet response could not be verified for the exact transaction.',
  WALLET_RUN_UNCONFIRMED: 'The start response was lost. Check the existing record; do not confirm another session.',
  WALLET_PROGRESS_UNAVAILABLE: 'Local status is unavailable. Reopen the original record in My runs and check its status. No request will be retried.',
  WALLET_RECOVERY_REQUIRED: 'This session needs read-only reconciliation. Check its existing record; no automatic settlement or refund transaction is sent.',
  WALLET_WAIT_LIMIT: 'Local status waiting stopped. Check the original session record; it may still have a payment outcome.',
  WALLET_NETWORK_REFUSED: 'The connected chain does not match the pinned FLOP Testnet. No transaction was authorized.',
  WALLET_NETWORK_UNAVAILABLE: 'The FLOP account or balance read is unavailable. Extension authorization may already have succeeded. Try the account read again; no signing or spending was started.',
  WALLET_ACCOUNT_INVALID: 'This account is not a supported native FLOP account. Choose an SS58 Testnet account.',
  WALLET_SDK_PIN_MISMATCH: 'The installed FLOP SDK does not match the reviewed version. Reinstall the locked dependencies before connecting.',
  WALLET_RUNTIME_UNSUPPORTED: 'This Testnet runtime is not supported by the pinned SDK. No transaction was authorized.',
  MINER_ENDPOINT_REFUSED: 'Use a public HTTPS miner session origin, without a path, query or credentials. Private endpoints are refused.',
  MINER_ADDRESS_REFUSED: 'The miner endpoint did not resolve only to public internet addresses.',
  WALLET_PREPARATION_REFUSED: 'The session could not be prepared. Check the serving miner, exact model, available balance and fee allowance. No transaction was sent.',
  WALLET_EXECUTION_REFUSED: 'This wallet session was refused before a chain or miner submission was recorded. A more specific public reason was not retained. No automatic retry was made.',
  WALLET_AUTOMATIC_RECOVERY_REFUSED: 'Automatic recovery was stopped. The original failure was not retained, so this code does not identify why the miner session failed.',
  WALLET_SETTLEMENT_MISMATCH: 'The finalized payment evidence did not match this run. The saved response is retained; check the original record. No task or payment was restarted.',
  WALLET_MINER_HTTP_REFUSED: 'The miner refused a session HTTP request. No automatic retry was made; check the original payment record.',
  WALLET_MINER_OPEN_FAILED: 'The session-opening response could not be verified. The payment outcome remains unresolved; no automatic retry was made.',
  WALLET_MINER_ACK_TIMEOUT: 'The miner did not acknowledge the session before its deadline. No inference request was sent. Check the original payment record; no automatic refund was sent.',
  WALLET_MINER_NOT_READY: 'The public miner endpoint is unreachable or did not provide its session authentication challenge. No escrow was opened.',
  WALLET_MINER_PROBE_TIMEOUT: 'The miner connection check timed out after two read-only attempts. No escrow, wallet signature or inference request was started. Check the endpoint or try Review run again later.',
  WALLET_MINER_PROBE_UNAVAILABLE: 'The miner connection check failed before a session could be prepared. No escrow, wallet signature or inference request was started. Check the public endpoint and your connection.',
  WALLET_MINER_CAPACITY_UNAVAILABLE: 'This miner has no available calibrated capacity for the requested session. Nothing was sent.',
  WALLET_ESCROW_TOO_LOW: 'The chosen escrow is below the miner’s current force-open minimum. Review capacity and budget; the amount will not be increased automatically.',
  WALLET_FEE_ALLOWANCE_EXCEEDED: 'The estimated chain fee exceeds your allowance. No new transaction was sent.',
  WALLET_BALANCE_INSUFFICIENT: 'Your available Testnet balance does not cover escrow, the fee allowance and the account reserve.',
  WALLET_ACCOUNT_NONCE_CHANGED: 'This account was used by another transaction after review. The old preview cannot be signed; cancel it and review a new session.',
  WALLET_FINALITY_STALE: 'The Testnet finalized head is stale or cannot be verified against the local clock. A new transaction was not broadcast. Check network freshness and the existing record before a new human-approved attempt.',
  WALLET_RUNTIME_CHANGED: 'Testnet upgraded after the preview. The old transaction is refused; prepare a new preview after canceling the unsigned one.',
  WALLET_APPROVAL_EXPIRED: 'The approval or transaction lifetime expired while you reviewed it. It was not broadcast.',
  WALLET_COMMON_CONTROL_MINER_REFUSED: 'Choose a different, independent miner. This account cannot pay itself for this session.',
  WALLET_READ_TIMEOUT: 'A required read timed out. Review the existing record; no automatic transaction retry was made.',
  WALLET_REQUEST_REFUSED: 'This wallet action was refused. Check the account, session fields and existing record. Private diagnostic details are not exposed.',
  MINER_DNS_REFUSED: 'The miner address was not accepted as a public HTTPS destination.',
  MINER_NETWORK_UNAVAILABLE: 'The miner connection failed. Check the original run; its payment status is separate.',
  MINER_REQUEST_ABORTED: 'The miner request was interrupted. The existing session payment may remain locked. Check status only reads the original session; it does not retry work or send a refund transaction.',
  MINER_REQUEST_TIMEOUT: 'The miner did not finish its HTTP response before the request deadline. Check the original session payment status before starting another run.',
  MINER_RESPONSE_TOO_LARGE: 'The miner response exceeded the FLOP SDK response limit. Check the original session payment status.',
  MINER_RESPONSE_REFUSED: 'The miner returned an invalid HTTP response. Check the original session payment status.',
  MINER_REQUEST_TOO_LARGE: 'The session request exceeded the transport body limit. Check the original session payment status.',
});
const RECEIPT_COPY = Object.freeze({
  UNVERIFIED: 'The gateway payment record is unverified. A model response alone is not settlement evidence.',
  reserved: 'The gateway reports funds reserved. Payment is not yet reported as complete.',
  estimated: 'The gateway is calculating spending. Payment is not yet reported as complete.',
  settled: 'The gateway reports payment complete. This is not independently verified finalized chain payment.',
  released: 'The gateway reports reserved funds released. This is not independent verification of an on-chain refund.',
});
function flopFromRaw(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value)) return null;
  const digits = value.padStart(19, '0'); const fraction = digits.slice(-18).replace(/0+$/, '');
  return `${digits.slice(0, -18)}${fraction ? `.${fraction}` : ''}`;
}

function walletSettlementRows(run) {
  const value = run.observation;
  if (!['COMPLETE', 'PAYMENT_REPORTED'].includes(run.status) || run.settlementVerification !== 'FINALIZED_EXACT'
    || value?.kind !== 'SETTLED' || value.settlementVerification !== 'FINALIZED_EXACT'
    || !/^0x[0-9a-f]{64}$/i.test(value.channelId ?? '') || value.channelId !== run.walletPlan?.channelId
    || !/^0x[0-9a-f]{64}$/i.test(value.txHash ?? '')
    || typeof value.finalizedBlock !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value.finalizedBlock)) return [];
  const rows = [['Finalized block', value.finalizedBlock], ['Settlement transaction', value.txHash]];
  for (const [label, field] of [['Miner payment', 'minerPaidRaw'], ['Validator fee', 'validatorFeeRaw'], ['Audit earmark', 'auditFeeRaw'], ['Protocol burn', 'burnedRaw']]) {
    const raw = value[field];
    if (typeof raw === 'string' && raw.length <= 40) {
      const amount = flopFromRaw(raw); if (amount !== null) rows.push([label, `${amount} FLOP`]);
    }
  }
  return rows;
}

// Decorative only: pointer movement never starts work or changes execution state.
export function bindAgentMotion({ scene, motionPreference, requestFrame, cancelFrame }) {
  if (!scene || !motionPreference || !requestFrame || !cancelFrame) return () => {};
  let pending = null; let x = 0; let y = 0;
  const paint = () => {
    pending = null;
    scene.style.setProperty('--scene-x', x.toFixed(3));
    scene.style.setProperty('--scene-y', y.toFixed(3));
  };
  const reset = () => {
    if (pending !== null) cancelFrame(pending);
    pending = null; x = 0; y = 0; paint();
  };
  const move = event => {
    if (motionPreference.matches || event.pointerType === 'touch') return;
    const bounds = scene.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    x = Math.max(-1, Math.min(1, ((event.clientX - bounds.left) / bounds.width - 0.5) * 2));
    y = Math.max(-1, Math.min(1, ((event.clientY - bounds.top) / bounds.height - 0.5) * 2));
    if (pending === null) pending = requestFrame(paint);
  };
  scene.addEventListener('pointermove', move, { passive: true });
  scene.addEventListener('pointerleave', reset);
  motionPreference.addEventListener?.('change', reset);
  return () => {
    reset(); scene.removeEventListener('pointermove', move); scene.removeEventListener('pointerleave', reset);
    motionPreference.removeEventListener?.('change', reset);
  };
}

export function createAgentApp({ document, location, history, sessionStorage, fetch, crypto, injectedWeb3 = {}, now = () => Date.now() }) {
  const byId = id => document.getElementById(id);
  const state = { session: null, funding: 'gateway', task: 'custom', remote: null, prepared: null, draft: null, shownRun: null, busy: false, preparing: false, walletConnecting: false, activeId: null, runs: [] };
  const make = (tag, text, className = '') => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
  function dailyLimit() {
    const text = state.remote?.dailyLimitFlop;
    if (typeof text !== 'string' || text.length > 40 || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(text)) return null;
    const [whole, fraction = ''] = text.split('.'); const raw = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
    return raw > 0n ? { text, raw } : null;
  }

  function message(text, tone = '') { const node = byId('agent-message'); node.textContent = text; node.dataset.tone = tone; node.dataset.errorCode = ''; node.dataset.errorScope = ''; node.hidden = false; }
  function safeError(error, scope = '') {
    const minimum = error?.code === 'WALLET_ESCROW_TOO_LOW' && typeof error.minimumEscrowRaw === 'string'
      && /^[1-9][0-9]{0,39}$/.test(error.minimumEscrowRaw) ? flopFromRaw(error.minimumEscrowRaw) : null;
    const feeEstimate = error?.code === 'WALLET_FEE_ALLOWANCE_EXCEEDED' && typeof error.feeEstimateRaw === 'string'
      && /^[1-9][0-9]{0,39}$/.test(error.feeEstimateRaw) ? flopFromRaw(error.feeEstimateRaw) : null;
    const limit = dailyLimit();
    const overLimit = minimum && limit !== null && BigInt(error.minimumEscrowRaw) > limit.raw;
    const text = minimum ? `This miner currently requires at least ${minimum} FLOP in escrow. Chain fees are extra. ${overLimit
      ? `The minimum also exceeds the local daily limit of ${limit.text} FLOP. This miner cannot be used within the current limit. No amount or limit was changed.`
      : 'Choose an amount explicitly within your budget; nothing was sent.'}`
      : feeEstimate ? `The current estimated chain fee is ${feeEstimate} FLOP. Review this estimate and explicitly choose a fee allowance. Your allowance was not changed. The allowance is not an on-chain fee cap.`
        : error?.code === 'BUDGET_INVALID' && limit ? `${ERROR_COPY.BUDGET_INVALID} Keep it within the configured daily cap of ${limit.text} FLOP.`
        : error?.code === 'DAILY_BUDGET_REACHED' && limit ? `The daily total cap of ${limit.text} FLOP was reached. You can review existing runs; the cap resets at 00:00 UTC.`
          : ERROR_COPY[error?.code] ?? 'The action could not complete. Check your local connection and FLOP access.';
    message(text, 'error'); byId('agent-message').dataset.errorCode = Object.hasOwn(ERROR_COPY, error?.code ?? '') ? error.code : '';
    byId('agent-message').dataset.errorScope = scope; return text;
  }
  const wallet = createWalletController({ document, injectedWeb3, request, onError: safeError,
    onChange: ({ type, value }) => {
      if (type === 'account') {
        const banner = byId('agent-message');
        if (value.account?.address && banner.dataset.errorScope === 'wallet-connection'
          && ['WALLET_BUSY', 'WALLET_CONNECTION_REFUSED', 'WALLET_PROVIDER_REQUIRED', 'WALLET_EXTENSION_REQUIRED', 'WALLET_ACCOUNT_REQUIRED',
            'WALLET_AUTHORIZATION_UNAVAILABLE', 'WALLET_ACCOUNTS_UNAVAILABLE', 'WALLET_ACCOUNT_READ_UNAVAILABLE',
            'WALLET_SITE_NOT_AUTHORIZED', 'WALLET_ACCOUNTS_NOT_SHARED',
            'WALLET_NETWORK_UNAVAILABLE', 'WALLET_READ_TIMEOUT', 'WALLET_NETWORK_REFUSED', 'WALLET_RUNTIME_UNSUPPORTED', 'WALLET_ACCOUNT_INVALID'].includes(banner.dataset.errorCode)) banner.hidden = true;
        renderWallet();
      }
      else if (type === 'run') {
        upsertRun(value);
        if (!state.preparing && state.shownRun?.id === value.id) renderRun(value, { approve: state.prepared?.id === value.id });
      }
    } });
  function isSession(value) { return value && /^[A-Za-z0-9_-]{40,64}$/.test(value.token ?? '') && Number.isFinite(Date.parse(value.expiresAt)) && now() < Date.parse(value.expiresAt); }
  function readSession() {
    if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' || location.port !== '8787') throw Object.assign(new Error(), { code: 'AGENT_SESSION_REQUIRED' });
    const params = new URLSearchParams(location.hash.slice(1));
    if (params.has('token') || params.has('expiresAt')) {
      history.replaceState(null, '', location.pathname);
      const incoming = { token: params.get('token'), expiresAt: params.get('expiresAt') };
      if (!isSession(incoming)) { sessionStorage.removeItem(SESSION_KEY); throw Object.assign(new Error(), { code: 'AGENT_SESSION_REQUIRED' }); }
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(incoming)); return incoming;
    }
    let saved; try { saved = JSON.parse(sessionStorage.getItem(SESSION_KEY)); } catch {}
    if (!isSession(saved)) { sessionStorage.removeItem(SESSION_KEY); throw Object.assign(new Error(), { code: 'AGENT_SESSION_REQUIRED' }); }
    return saved;
  }

  async function request(action, body = {}) {
    if (!API_ACTIONS.has(action) || !isSession(state.session)) throw Object.assign(new Error(), { code: 'AGENT_SESSION_REQUIRED' });
    const response = await fetch(`/agent/api/${action}`, { method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Bearer ${state.session.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let value; try { value = await response.json(); } catch { throw Object.assign(new Error(), { code: 'AGENT_RESPONSE_INVALID' }); }
    if (!response.ok) {
      const code = value.code ?? value.error;
      if (response.status === 401) { sessionStorage.removeItem(SESSION_KEY); state.session = null; }
      throw Object.assign(new Error(), { code: response.status === 401 ? 'PAIRING_EXPIRED' : code,
        ...(code === 'WALLET_ESCROW_TOO_LOW' && typeof value.minimumEscrowRaw === 'string' && /^[1-9][0-9]{0,39}$/.test(value.minimumEscrowRaw)
          ? { minimumEscrowRaw: value.minimumEscrowRaw } : {}),
        ...(code === 'WALLET_FEE_ALLOWANCE_EXCEEDED' && typeof value.feeEstimateRaw === 'string' && /^[1-9][0-9]{0,39}$/.test(value.feeEstimateRaw)
          ? { feeEstimateRaw: value.feeEstimateRaw } : {}) });
    }
    return value;
  }

  function updateControls() {
    const walletMode = state.funding === 'wallet';
    const walletState = wallet.view();
    const ready = state.session && (walletMode ? Boolean(wallet.view().account?.address)
      : state.remote?.credentialConfigured === true && state.remote?.gateway?.ready === true);
    byId('prepare-task').disabled = state.busy || state.walletConnecting || !ready;
    byId('prepare-task').textContent = state.preparing ? state.funding === 'wallet' ? 'Checking session…' : 'Preparing review…' : 'Review run';
    byId('task-form').setAttribute('aria-busy', String(state.preparing));
    byId('configure-key').disabled = state.busy || !state.session;
    for (const id of ['task-input', 'agent-model', 'max-cost']) byId(id).disabled = state.busy || (id === 'agent-model' && !state.remote?.models?.length);
    for (const button of document.querySelectorAll('[data-task]')) button.disabled = state.busy;
    byId('confirm-run').disabled = state.busy || !state.prepared || state.shownRun?.id !== state.prepared.id;
    byId('refresh-status').disabled = !state.session;
    byId('agent-model').required = !walletMode; byId('gateway-model-label').hidden = walletMode;
    byId('wallet-run-fields').hidden = !walletMode; byId('wallet-setup').hidden = !walletMode;
    byId('agent-setup').hidden = walletMode;
    for (const id of ['wallet-miner', 'wallet-endpoint', 'wallet-model', 'wallet-fee', 'wallet-connect', 'wallet-provider', 'wallet-account']) byId(id).disabled = state.busy;
    for (const id of ['wallet-provider', 'wallet-account']) byId(id).disabled = state.busy || state.walletConnecting;
    const sameWallet = Boolean(walletState.account?.address && walletState.source === byId('wallet-provider').value);
    byId('wallet-connect').disabled = state.busy || state.walletConnecting || !state.session || sameWallet;
    byId('wallet-connect').textContent = state.walletConnecting ? 'Connecting…' : sameWallet ? 'Connected' : 'Connect wallet';
    for (const mode of ['gateway', 'wallet']) {
      byId(`funding-${mode}`).setAttribute('aria-pressed', String(state.funding === mode)); byId(`funding-${mode}`).disabled = state.busy || state.walletConnecting;
    }
  }

  function renderStage() {
    const status = state.shownRun?.status;
    const stage = state.preparing ? 'review' : ['SUBMITTING', 'WALLET_RUNNING', 'WALLET_SIGNING'].includes(status) ? 'running' : status === 'UNKNOWN' ? 'unknown'
      : ['OUTPUT_RECEIVED', 'PAYMENT_REPORTED', 'COMPLETE', 'REFUNDED'].includes(status) ? 'result'
        : status === 'PREPARED' && state.prepared?.id === state.shownRun.id ? 'review' : 'idle';
    if (document.body) document.body.dataset.agentStage = stage;
  }

  function scrollToResult() {
    const reducedMotion = document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
    byId('result-title').scrollIntoView?.({ behavior: reducedMotion?.matches ? 'instant' : 'smooth', block: 'center' });
  }

  function showReviewFeedback(text, pending = false) {
    state.preparing = pending; state.prepared = null; state.shownRun = null;
    byId('task-feedback').hidden = false; byId('task-feedback').textContent = text;
    byId('task-feedback').dataset.tone = pending ? 'pending' : 'error';
    byId('result-empty').hidden = true; byId('run-preview').hidden = false;
    byId('run-preview').dataset.previewState = pending ? 'checking' : 'refused';
    byId('result-title').textContent = pending ? 'Checking your review.' : 'Review needs attention.';
    byId('run-status').hidden = false; byId('run-status').textContent = pending ? 'Checking session' : 'Not ready';
    byId('run-status').dataset.state = pending ? 'PREVIEW_CHECKING' : 'PREVIEW_REFUSED';
    byId('run-explanation').textContent = text;
    byId('run-facts').replaceChildren(); byId('record-facts').replaceChildren(); byId('run-prompt').textContent = '';
    for (const id of ['approval-actions', 'active-actions', 'run-output', 'receipt-note', 'reconcile-run', 'wallet-cancel-preview']) byId(id).hidden = true;
    renderStage(); scrollToResult();
  }

  function renderConnection() {
    const value = state.remote; const credential = value?.credentialConfigured === true; const ready = value?.gateway?.ready === true;
    byId('connection-dot').dataset.ready = String(Boolean(state.session && credential && ready));
    byId('connection-title').textContent = !state.session ? 'BLACKBOX connection required' : !value ? 'Local connection ready' : !ready ? 'FLOP connection unavailable' : !credential ? 'Connect FLOP access' : 'Gateway ready · access key added';
    byId('connection-copy').textContent = !state.session ? 'Open this page with the Agent launcher. If automatic pairing did not work, choose the local file above.' : !value ? 'Gateway status could not be loaded. Use Refresh to check again.' : !ready ? 'The gateway is unavailable. You can draft a task; review becomes available when it is ready.' : !credential ? 'After setup, you can review and run tasks from this screen.' : 'Before running, key validity, expiry, model access and quota are checked. Review your task to continue.';
    byId('pairing-fallback').hidden = Boolean(state.session);
    byId('setup-state').textContent = credential ? 'Added for this launch' : 'First-time setup';
    byId('agent-setup').open = !credential;
    byId('agent-network').textContent = value?.network ?? 'FLOP TESTNET';
    byId('agent-phase').textContent = 'Reward credit unverified';
    const limit = dailyLimit();
    byId('daily-budget-note').textContent = limit ? `Daily total cap: ${limit.text} FLOP. Resets at 00:00 UTC.` : 'No local daily cap. Review and approve each run.';
    if (state.funding === 'wallet') {
      const account = wallet.view().account;
      byId('connection-title').textContent = !state.session ? 'BLACKBOX connection required' : account ? 'FLOP Testnet account selected' : 'Connect your FLOP wallet';
      byId('connection-copy').textContent = account ? 'Each session needs an exact review and a transaction approval in your wallet. Connecting does not prove reward eligibility.' : 'Your keys stay in the extension. Account and balance checks are read-only.';
      byId('connection-dot').dataset.ready = String(Boolean(state.session && account));
    }
    const pending = Number.isSafeInteger(value?.pendingPayments) && value.pendingPayments > 0 ? value.pendingPayments
      : state.runs.filter(item => ['UNKNOWN', 'SUBMITTING', 'WALLET_RUNNING', 'WALLET_SIGNING'].includes(item.status)
        || (item.status === 'OUTPUT_RECEIVED' && !['settled', 'released'].includes(item.receiptStatus))).length;
    if (state.session && pending > 0) byId('connection-copy').textContent += ` ${pending} earlier ${pending === 1 ? 'run still needs' : 'runs still need'} a payment status check. New runs remain available with separate review and approval.`;
    updateControls();
  }

  function renderWallet() {
    const value = wallet.view(); const provider = byId('wallet-provider'); const selected = provider.value;
    const providerPlaceholder = make('option', value.providers.length ? 'Choose a wallet' : 'No supported extension detected'); providerPlaceholder.value = '';
    provider.replaceChildren(providerPlaceholder);
    for (const item of value.providers) { const option = make('option', item.name); option.value = item.id; provider.append(option); }
    if (value.providers.some(item => item.id === selected)) provider.value = selected;
    else if (value.providers.length === 1) provider.value = value.providers[0].id;
    byId('wallet-extension-note').textContent = value.providers.length ? 'The wallet will ask which accounts this local app may see. No signing or spending occurs when you connect.' : 'Install Polkadot.js, Talisman or SubWallet in this browser, then reload. A browser without extensions can still use gateway mode.';
    const accounts = byId('wallet-account'); const accountPlaceholder = make('option', 'Choose your Testnet account'); accountPlaceholder.value = '';
    accounts.replaceChildren(accountPlaceholder);
    for (const item of value.accounts) { const option = make('option', `${item.name || 'Account'} · ${item.address}`); option.value = item.address; accounts.append(option); }
    accounts.value = value.accounts.some(item => item.address === value.selectedAddress) ? value.selectedAddress : '';
    byId('wallet-account-label').hidden = !value.accounts.length;
    byId('wallet-disconnect').hidden = !value.connected;
    byId('wallet-account-facts').hidden = !value.account;
    if (value.account) factRows(byId('wallet-account-facts'), [['Account', value.account.address], ['Spendable (reported)', `${flopFromRaw(value.account.spendableRaw) ?? '—'} test FLOP`], ['Finalized block', value.account.finalizedBlock], ['Network', 'FLOP Testnet'], ['Ownership', 'Transaction approval required']]);
    renderConnection();
  }

  function renderModels(models) {
    const select = byId('agent-model'); const selected = select.value; select.replaceChildren();
    for (const model of models) {
      if (typeof model.id !== 'string' || !model.id) continue;
      const option = make('option', model.name || model.id); option.value = model.id; select.append(option);
    }
    if (!select.children.length) { const option = make('option', 'Waiting for an available model'); option.value = ''; select.append(option); }
    if (models.some(item => item.id === selected)) select.value = selected;
    else select.value = models[0]?.id ?? '';
  }

  function factRows(target, rows) {
    target.replaceChildren();
    for (const [label, value] of rows) { const row = make('div'); row.append(make('dt', label), make('dd', String(value ?? '—'))); target.append(row); }
  }
  function upsertRun(run) {
    state.runs = [run, ...state.runs.filter(item => item.id !== run.id)];
    if (state.remote) state.remote.pendingPayments = state.runs.filter(item => ['UNKNOWN', 'SUBMITTING'].includes(item.status)
      || ['WALLET_RUNNING', 'WALLET_SIGNING'].includes(item.status)
      || (item.status === 'OUTPUT_RECEIVED' && !['settled', 'released'].includes(item.receiptStatus))).length;
    renderHistory(); renderConnection();
  }
  function renderRun(run, { approve = false } = {}) {
    state.shownRun = run;
    byId('run-preview').dataset.previewState = 'record';
    renderStage();
    const publicErrorCode = typeof run.errorCode === 'string' && Object.hasOwn(ERROR_COPY, run.errorCode) ? run.errorCode : null;
    const minerFailure = minerHttpFailure(run);
    const channelObservation = walletChannelObservation(run);
    const verifiedWalletOutput = run.funding === 'wallet' && run.receiptStatus === 'verified'
      && typeof run.output === 'string' && run.output.length > 0;
    const openVisibilityWaits = Math.max(0, (run.journal ?? []).filter(item => item.kind === 'miner-post' && item.path === '/session/open').length - 1);
    let [label, explanation] = run.funding === 'wallet' && run.status === 'PAYMENT_REPORTED'
      ? ['Payment finalized · output unavailable', 'The exact settlement was matched in finalized Testnet history, but the model response was not recovered. This session will not be sent again. Reward credit remains unverified.']
      : STATUS_COPY[run.status] ?? ['Status unverified', 'Check the run record. It will not be retried automatically.'];
    if (run.funding === 'wallet' && run.status === 'REJECTED') {
      label = 'Wallet session refused';
      explanation = publicErrorCode ? ERROR_COPY[publicErrorCode]
        : 'This wallet session was refused. No specific public failure reason is available. No automatic retry was made.';
    } else if (run.funding === 'wallet' && run.status === 'UNKNOWN') {
      label = 'Wallet outcome unknown';
      explanation = 'The wallet session outcome is unconfirmed. A chain submission or miner request may have happened. Check this original record and its stored error code. This operation will not be resubmitted; a new run requires separate review and approval. No automatic retry was made.';
      if (['MINER_REQUEST_ABORTED', 'MINER_REQUEST_TIMEOUT', 'MINER_RESPONSE_TOO_LARGE', 'MINER_RESPONSE_REFUSED', 'MINER_REQUEST_TOO_LARGE'].includes(publicErrorCode)) explanation += ` ${ERROR_COPY[publicErrorCode]}`;
      else if (minerFailure) explanation += ` Miner refused ${minerFailure.label} (HTTP ${minerFailure.status}).`;
      else if (['WALLET_MINER_HTTP_REFUSED', 'WALLET_MINER_OPEN_FAILED', 'WALLET_MINER_ACK_TIMEOUT', 'WALLET_AUTOMATIC_RECOVERY_REFUSED', 'WALLET_SETTLEMENT_MISMATCH'].includes(publicErrorCode)) explanation += ` ${ERROR_COPY[publicErrorCode]}`;
      if (channelObservation) explanation += ` ${channelObservation.explanation}`;
    }
    if (verifiedWalletOutput && ['WALLET_RUNNING', 'UNKNOWN'].includes(run.status)) {
      label = run.status === 'UNKNOWN' ? 'Response saved · payment unknown' : 'Response saved · payment pending';
      explanation = `The model response was verified and saved. Payment finality is still unconfirmed. ${explanation}`;
    }
    if (openVisibilityWaits > 0) {
      explanation = explanation.replace('No automatic retry was made.', 'No task or payment was automatically restarted.');
      explanation += ` The worker initially could not see the channel; its opening notification was checked again ${openVisibilityWaits} ${openVisibilityWaits === 1 ? 'time' : 'times'}.`;
    }
    byId('result-empty').hidden = true; byId('run-preview').hidden = false;
    byId('result-title').textContent = run.status === 'PREPARED' ? 'One final check.' : run.status === 'OUTPUT_RECEIVED' ? 'Your response is ready.' : label;
    byId('run-status').hidden = false; byId('run-status').textContent = label; byId('run-status').dataset.state = run.status;
    byId('run-explanation').textContent = explanation;
    factRows(byId('run-facts'), [['Task', TASKS[run.task]?.title ?? 'Task'], ['Model', run.model], ['Spending cap', `${run.maxCostFlop ?? '—'} FLOP`]]);
    byId('run-prompt').textContent = run.prompt ?? run.input ?? '';
    byId('approval-actions').hidden = run.status !== 'PREPARED' || !approve;
    byId('wallet-cancel-preview').hidden = run.funding !== 'wallet' || !['PREPARED', 'WALLET_PREPARING'].includes(run.status);
    byId('active-actions').hidden = run.status !== 'SUBMITTING' && !(run.funding === 'wallet' && ['WALLET_RUNNING', 'WALLET_SIGNING'].includes(run.status));
    byId('run-wait-label').textContent = verifiedWalletOutput ? 'Waiting for payment finality' : 'Waiting for response';
    byId('run-output').hidden = typeof run.output !== 'string' || !run.output;
    byId('output-text').textContent = typeof run.output === 'string' ? run.output : '';
    byId('receipt-note').hidden = !['OUTPUT_RECEIVED', 'UNKNOWN', 'CANCELED', 'PAYMENT_REPORTED'].includes(run.status);
    byId('receipt-note').textContent = RECEIPT_COPY[run.receiptStatus] ?? RECEIPT_COPY.UNVERIFIED;
    byId('reconcile-run').hidden = !(['UNKNOWN', 'SUBMITTING', 'WALLET_RUNNING', 'WALLET_SIGNING'].includes(run.status) || (run.status === 'OUTPUT_RECEIVED' && !['settled', 'released'].includes(run.receiptStatus)));
    const amount = flopFromRaw(run.receipt?.settled_spend_raw);
    factRows(byId('record-facts'), [['Run ID', run.id], ['Created (UTC)', run.createdAt], ['Status', run.status], ['Gateway receipt', run.receiptStatus ?? 'UNVERIFIED'], ...(amount === null ? [] : [['Reported spending', `${amount} FLOP`]]), ...(run.receipt?.channel_id ? [['Channel', run.receipt.channel_id]] : []), ['Chain finality', 'Not independently verified'], ['Reward credit', 'Unverified']]);
    if (run.funding === 'wallet') {
      const plan = run.walletPlan ?? {};
      factRows(byId('run-facts'), [['Payment source', 'Your FLOP Testnet wallet'], ['Account', plan.agentAddress], ['Miner', plan.miner], ['Endpoint', plan.endpoint], ['Model', run.model], ['Escrow (full payment)', `${run.maxCostFlop} FLOP`], ['Minimum escrow (read)', `${flopFromRaw(plan.minimumEscrowRaw) ?? '—'} FLOP`], ['Estimated chain fee', `${flopFromRaw(plan.feeEstimateRaw) ?? '—'} FLOP`], ['Fee allowance', `${run.feeAllowanceFlop} FLOP (not an on-chain cap)`], ['Channel lifetime', `${plan.maxDuration ?? '—'} blocks`], ['Model hash', plan.modelHash], ['Channel', plan.channelId], ['Approval expires', run.approvalExpiresAt]]);
      factRows(byId('record-facts'), [['Run ID', run.id], ['Status', run.status], ['Stored error code', publicErrorCode ?? 'Not available'], ...(minerFailure ? [['Miner request phase', minerFailure.label], ['Miner HTTP status', minerFailure.status]] : []), ['Channel', plan.channelId], ...(channelObservation ? [['Observed channel state', channelObservation.state], ['Observed finalized block', channelObservation.block], ['Observed history', channelObservation.history]] : []), ['Finality', run.settlementVerification === 'FINALIZED_EXACT' ? 'Exact finalized event matched' : 'Not verified'], ...walletSettlementRows(run), ['Reward credit', 'Unverified'], [openVisibilityWaits ? 'Automatic task restarts' : 'Automatic retries', '0'], ...(openVisibilityWaits ? [['Open visibility waits', openVisibilityWaits]] : []), ['Wallet signature requests', (run.journal ?? []).filter(item => item.kind === 'wallet-sign').length], ['Chain submission attempts', (run.journal ?? []).filter(item => item.kind === 'chain-submit').length], ['Miner HTTP attempts', (run.journal ?? []).filter(item => item.kind === 'miner-post').length]]);
      byId('receipt-note').hidden = false; byId('receipt-note').textContent = 'Wallet sessions open escrow, request one verified turn and attempt cooperative settlement. Any additional on-chain recovery requires a separate human action; Check status is read-only. Reward attribution is not established by a wallet connection.';
      if (verifiedWalletOutput) byId('receipt-note').textContent = `The verified model response is saved. Payment finality is separate. ${byId('receipt-note').textContent}`;
    }
    updateControls();
  }

  function renderHistory() {
    const list = byId('history-list'); list.replaceChildren(); byId('history-empty').hidden = state.runs.length > 0;
    byId('history-count').textContent = `${state.runs.length.toLocaleString('en-US')} ${state.runs.length === 1 ? 'run' : 'runs'}`;
    for (const run of state.runs) {
      const button = make('button', undefined, 'agent-history-item'); button.type = 'button';
      const refusedWallet = run.funding === 'wallet' && run.status === 'REJECTED';
      const publicCode = refusedWallet && typeof run.errorCode === 'string' && Object.hasOwn(ERROR_COPY, run.errorCode) ? run.errorCode : null;
      const copy = make('div'); copy.append(make('strong', TASKS[run.task]?.title ?? 'Task'), make('small', `${run.model ?? 'Model'} · ${run.createdAt ?? ''}`));
      if (publicCode) copy.append(make('small', `${publicCode}: ${ERROR_COPY[publicCode]}`));
      button.append(copy, make('span', refusedWallet ? 'Wallet session refused' : STATUS_COPY[run.status]?.[0] ?? 'Status unknown'));
      button.addEventListener('click', () => {
        if (state.busy) return;
        renderRun(run, { approve: run.id === state.prepared?.id });
        scrollToResult();
      });
      list.append(button);
    }
  }

  async function refresh() {
    const value = await request('status'); state.remote = value;
    state.runs = Array.isArray(value.runs) ? value.runs : [];
    renderModels(Array.isArray(value.models) ? value.models : []); renderWallet(); renderHistory();
    return value;
  }
  function currentDraft() {
    return { task: state.task, input: byId('task-input').value.trim(), model: byId(state.funding === 'wallet' ? 'wallet-model' : 'agent-model').value,
      maxCostFlop: byId('max-cost').value.trim(), ...(state.funding === 'wallet' ? { feeAllowanceFlop: byId('wallet-fee').value.trim(), miner: byId('wallet-miner').value.trim(), endpoint: byId('wallet-endpoint').value.trim() } : {}) };
  }
  function dirtyPreview() {
    if (state.prepared && state.draft && JSON.stringify(currentDraft()) !== JSON.stringify(state.draft)) {
      const old = state.prepared; state.prepared = null; byId('approval-actions').hidden = true;
      if (old.funding === 'wallet') wallet.cancel(old).catch(safeError);
      message('The task changed. Review the updated content to continue.'); renderStage(); updateControls();
    }
  }
  function selectTask(task) {
    if (!TASKS[task] || state.busy) return;
    state.task = task;
    for (const button of document.querySelectorAll('[data-task]')) button.setAttribute('aria-pressed', String(button.dataset.task === task));
    byId('task-input-label').textContent = TASKS[task].label; byId('task-input').placeholder = TASKS[task].placeholder; dirtyPreview();
  }

  async function start() {
    renderStage();
    renderWallet();
    for (const funding of ['gateway', 'wallet']) byId(`funding-${funding}`).addEventListener('click', async () => {
      if (state.busy || state.walletConnecting || state.funding === funding) return;
      if (state.prepared?.funding === 'wallet') { try { await wallet.cancel(state.prepared); } catch (error) { safeError(error); return; } }
      state.funding = funding; state.prepared = null; byId('approval-actions').hidden = true; renderConnection(); renderStage();
    });
    byId('wallet-provider').addEventListener('change', updateControls);
    byId('wallet-connect').addEventListener('click', async () => {
      if (state.busy || state.walletConnecting || byId('wallet-connect').disabled) return;
      state.walletConnecting = true; updateControls();
      try { await wallet.connect(byId('wallet-provider').value || undefined); }
      catch (error) { safeError(error, 'wallet-connection'); }
      finally { state.walletConnecting = false; updateControls(); }
    });
    byId('wallet-account').addEventListener('change', async () => {
      if (state.busy || state.walletConnecting) { renderWallet(); return; }
      state.walletConnecting = true; updateControls();
      try { await wallet.select(byId('wallet-account').value); }
      catch (error) { safeError(error, 'wallet-connection'); renderWallet(); }
      finally { state.walletConnecting = false; updateControls(); }
    });
    byId('wallet-disconnect').addEventListener('click', async () => { await wallet.disconnect(); renderConnection(); });
    byId('wallet-cancel-preview').addEventListener('click', async () => {
      if (state.busy || !state.shownRun || state.shownRun.funding !== 'wallet') return;
      try { await wallet.cancel(state.shownRun); state.prepared = null; renderStage(); updateControls(); }
      catch (error) { safeError(error); }
    });
    for (const id of ['wallet-model', 'wallet-fee', 'wallet-miner', 'wallet-endpoint']) byId(id).addEventListener('input', dirtyPreview);
    byId('task-form').addEventListener('invalid', () => {
      if (!state.busy) showReviewFeedback('Check the required task fields, model and positive spending amount. Nothing was sent.');
    }, true);
    byId('pairing-file').addEventListener('change', async () => {
      if (state.session) return;
      const field = byId('pairing-file'); const file = field.files?.[0]; field.value = '';
      try {
        if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' || location.port !== '8787') throw new Error('LOCAL_PAGE_REQUIRED');
        if (!file || file.size > 8192) throw new Error('PAIRING_FILE_INVALID');
        const value = JSON.parse(await file.text()); const endpoint = new URL(value.connectorUrl);
        if (value.schema !== 'tclk-blackbox/connector-pairing/v1' || endpoint.origin !== 'http://127.0.0.1:8787'
          || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password || !isSession(value)) throw new Error('PAIRING_FILE_INVALID');
        const session = { token: value.token, expiresAt: value.expiresAt };
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(session)); state.session = session;
        await refresh(); message('Local connection ready.', 'success');
      } catch (error) { state.session = null; sessionStorage.removeItem(SESSION_KEY); message('The pairing file is invalid or expired. Choose the current file shown by the launcher.', 'error'); renderConnection(); }
    });
    for (const button of document.querySelectorAll('[data-task]')) button.addEventListener('click', () => selectTask(button.dataset.task));
    byId('task-input').addEventListener('input', () => { byId('input-count').textContent = `${byId('task-input').value.length.toLocaleString('en-US')} / 12,000`; dirtyPreview(); });
    byId('agent-model').addEventListener('change', dirtyPreview);
    byId('max-cost').addEventListener('input', () => { byId('budget-label').textContent = `${byId('max-cost').value} FLOP`; dirtyPreview(); });
    byId('refresh-status').addEventListener('click', async () => { try { await refresh(); } catch (error) { safeError(error); renderConnection(); } });
    byId('credential-form').addEventListener('submit', async event => {
      event.preventDefault(); if (state.busy) return;
      const field = byId('gateway-key'); const apiKey = field.value.trim(); field.value = '';
      if (!apiKey) return message('Enter your access key.', 'error');
      state.busy = true; updateControls();
      try { await request('configure', { apiKey }); await refresh(); message('Access key added for this launch. Validity and quota are checked before running.', 'success'); }
      catch (error) { safeError(error); }
      finally { state.busy = false; updateControls(); }
    });
    byId('task-form').addEventListener('submit', async event => {
      event.preventDefault(); if (state.busy || byId('prepare-task').disabled) return;
      const draft = currentDraft();
      if (!draft.input || draft.input.length > 12000 || !draft.model || draft.maxCostFlop.length > 40
        || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(draft.maxCostFlop) || !/[1-9]/.test(draft.maxCostFlop)) {
        showReviewFeedback('A task, model and positive spending cap are required. Nothing was sent.'); updateControls(); return;
      }
      state.busy = true;
      showReviewFeedback(state.funding === 'wallet'
        ? 'Checking the miner, model, required escrow and chain fee. No transaction or inference request has been sent.'
        : 'Preparing the exact prompt, model and spending cap. No inference request has been sent.', true);
      byId('agent-message').hidden = true; updateControls();
      try {
        const run = state.funding === 'wallet' ? await wallet.prepare({ requestId: crypto.randomUUID(), ...draft }) : await request('prepare', { requestId: crypto.randomUUID(), ...draft });
        state.prepared = run; state.draft = draft; upsertRun(run); renderRun(run, { approve: true });
        byId('agent-message').hidden = true; byId('task-feedback').hidden = true; scrollToResult();
      } catch (error) { showReviewFeedback(safeError(error)); }
      finally { state.busy = false; state.preparing = false; renderStage(); updateControls(); }
    });
    byId('confirm-run').addEventListener('click', async () => {
      if (state.busy || !state.prepared || state.shownRun?.id !== state.prepared.id) return;
      if (JSON.stringify(currentDraft()) !== JSON.stringify(state.draft)) return dirtyPreview();
      const run = state.prepared; state.prepared = null; state.activeId = run.id; state.busy = true;
      if (run.funding === 'wallet') {
        try { const value = await wallet.run(run); upsertRun(value); renderRun(value); }
        catch (error) { safeError(error); try { const value = await request('walletProgress', { id: run.id }); upsertRun(value); renderRun(value); } catch { renderRun({ ...run, status: 'UNKNOWN' }); } }
        finally { state.busy = false; state.activeId = null; updateControls(); }
        return;
      }
      renderRun({ ...run, status: 'SUBMITTING' });
      try { const value = await request('run', { id: run.id }); upsertRun(value); renderRun(value); }
      catch (error) {
        let stored = null;
        if (error?.code) {
          try { const value = await refresh(); stored = value.runs?.find(item => item.id === run.id) ?? null; } catch {}
        }
        const result = stored ?? { ...run, status: 'UNKNOWN' }; upsertRun(result); renderRun(result); safeError(error);
      }
      finally { state.busy = false; state.activeId = null; updateControls(); }
    });
    byId('edit-task').addEventListener('click', async () => { if (state.busy) return; if (state.prepared?.funding === 'wallet') { try { await wallet.cancel(state.prepared); } catch (error) { safeError(error); return; } } state.prepared = null; byId('approval-actions').hidden = true; renderStage(); updateControls(); byId('task-input').focus(); });
    byId('stop-run').addEventListener('click', async () => {
      const walletRun = state.shownRun?.funding === 'wallet' ? state.shownRun : null;
      const id = walletRun?.id ?? state.activeId;
      if (!id) return;
      byId('stop-run').disabled = true;
      try { const run = walletRun ? await wallet.stop(walletRun) : await request('stop', { id }); upsertRun(run); renderRun(run); message('Local waiting stopped. Payment status must be checked separately.'); }
      catch (error) { safeError(error); }
      finally { byId('stop-run').disabled = false; }
    });
    byId('reconcile-run').addEventListener('click', async () => {
      if (!state.shownRun || state.busy) return;
      state.busy = true; byId('reconcile-run').disabled = true; updateControls();
      try { const run = state.shownRun.funding === 'wallet' ? await wallet.reconcile(state.shownRun) : await request('reconcile', { id: state.shownRun.id }); upsertRun(run); renderRun(run); }
      catch (error) { safeError(error); }
      finally { state.busy = false; byId('reconcile-run').disabled = false; updateControls(); }
    });
    try { state.session = readSession(); renderConnection(); await refresh(); }
    catch (error) { safeError(error); renderConnection(); }
  }
  return { start, dispose: () => wallet.dispose() };
}

if (typeof document !== 'undefined') {
  try {
    bindAgentMotion({ scene: document.getElementById('agent-scene'),
      motionPreference: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)'),
      requestFrame: globalThis.requestAnimationFrame?.bind(globalThis), cancelFrame: globalThis.cancelAnimationFrame?.bind(globalThis) });
  } catch { /* Decorative motion cannot block the local workflow. */ }
  const startupFailure = () => {
    const title = document.getElementById('connection-title'); const copy = document.getElementById('connection-copy');
    if (title) title.textContent = 'Agent could not start';
    if (copy) copy.textContent = 'Reload this local page or reopen Agent.cmd. If the problem continues, use the setup guide.';
    for (const id of ['prepare-task', 'configure-key', 'confirm-run']) { const button = document.getElementById(id); if (button) button.disabled = true; }
  };
  try { createAgentApp({ document, location, history, sessionStorage, fetch, crypto, injectedWeb3: () => globalThis.injectedWeb3 ?? {} }).start().catch(startupFailure); }
  catch { startupFailure(); }
}
