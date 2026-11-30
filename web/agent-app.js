const SESSION_KEY = 'blackbox-agent-session';
const API_ACTIONS = new Set(['status', 'configure', 'prepare', 'run', 'stop', 'reconcile']);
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
});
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
  BUDGET_INVALID: 'Invalid spending cap. Enter a positive amount within the daily cap, with up to six decimal places.',
  CHECK_PENDING_PAYMENT: 'The previous run has an unknown payment status. Open its record in My runs and check its status.',
  RUN_ALREADY_ATTEMPTED: 'This run was already sent. Check the existing record; it cannot be sent again.',
  ORIGINAL_ACCESS_REQUIRED: 'Connect the same access key used for the original run to check this record.',
  PREVIEW_CHANGED: 'The approval preview changed. Review the task again before running it.',
  MODEL_UNAVAILABLE: 'The selected model is unavailable. Refresh the model list.',
  DAILY_BUDGET_REACHED: 'The daily total cap was reached. You can review existing runs; the cap resets at 00:00 UTC.',
  RECEIPT_BINDING_MISMATCH: 'The gateway payment record did not match this run. Review the existing record before sending anything new.',
  RECEIPT_BUDGET_MISMATCH: 'The gateway payment amount did not match the approved cap. Stop spending and review the existing record.',
  GATEWAY_UNAVAILABLE: 'The FLOP gateway is unavailable. Refresh the connection later.',
  NETWORK_IDENTITY_UNVERIFIED: 'The connected network could not be verified as FLOP Testnet. The run was not sent.',
  LOCAL_STATE_BUSY: 'The local record is locked. Check the active run; the lock is not removed automatically.',
  RUN_IN_PROGRESS: 'A run is in progress. Wait for its result before changing the access key.',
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

export function createAgentApp({ document, location, history, sessionStorage, fetch, crypto, now = () => Date.now() }) {
  const byId = id => document.getElementById(id);
  const state = { session: null, task: 'custom', remote: null, prepared: null, draft: null, shownRun: null, busy: false, activeId: null, runs: [] };
  const make = (tag, text, className = '') => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };

  function message(text, tone = '') { const node = byId('agent-message'); node.textContent = text; node.dataset.tone = tone; node.hidden = false; }
  function safeError(error) { message(ERROR_COPY[error?.code] ?? 'The action could not complete. Check your local connection and FLOP access.', 'error'); }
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
      ...(action === 'status' ? { signal: AbortSignal.timeout(15000) } : {}),
      headers: { Authorization: `Bearer ${state.session.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let value; try { value = await response.json(); } catch { throw new Error('AGENT_RESPONSE_INVALID'); }
    if (!response.ok) {
      const code = value.code ?? value.error;
      if (response.status === 401) { sessionStorage.removeItem(SESSION_KEY); state.session = null; }
      throw Object.assign(new Error(), { code: response.status === 401 ? 'PAIRING_EXPIRED' : code });
    }
    return value;
  }

  function updateControls() {
    const ready = state.session && state.remote?.credentialConfigured === true && state.remote?.gateway?.ready === true && state.remote?.spendingFrozen !== true;
    byId('prepare-task').disabled = state.busy || !ready;
    byId('configure-key').disabled = state.busy || !state.session;
    for (const id of ['task-input', 'agent-model', 'max-cost']) byId(id).disabled = state.busy || (id === 'agent-model' && !state.remote?.models?.length);
    for (const button of document.querySelectorAll('[data-task]')) button.disabled = state.busy;
    byId('confirm-run').disabled = state.busy || !state.prepared || state.shownRun?.id !== state.prepared.id;
    byId('refresh-status').disabled = !state.session;
  }

  function renderStage() {
    const status = state.shownRun?.status;
    const stage = status === 'SUBMITTING' ? 'running' : status === 'UNKNOWN' ? 'unknown'
      : ['OUTPUT_RECEIVED', 'PAYMENT_REPORTED'].includes(status) ? 'result'
        : status === 'PREPARED' && state.prepared?.id === state.shownRun.id ? 'review' : 'idle';
    if (document.body) document.body.dataset.agentStage = stage;
  }

  function scrollToResult() {
    const reducedMotion = document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
    byId('result-title').scrollIntoView?.({ behavior: reducedMotion?.matches ? 'instant' : 'smooth', block: 'center' });
  }

  function renderConnection() {
    const value = state.remote; const credential = value?.credentialConfigured === true; const ready = value?.gateway?.ready === true; const frozen = value?.spendingFrozen === true;
    byId('connection-dot').dataset.ready = String(Boolean(state.session && credential && ready && !frozen));
    byId('connection-title').textContent = !state.session ? 'BLACKBOX connection required' : !value ? 'Local connection ready' : frozen ? 'Previous payment status pending' : !ready ? 'FLOP connection unavailable' : !credential ? 'Connect FLOP access' : 'Gateway ready · access key added';
    byId('connection-copy').textContent = !state.session ? 'Open this page with the Agent launcher. If automatic pairing did not work, choose the local file above.' : !value ? 'Gateway status could not be loaded. Use Refresh to check again.' : frozen ? 'New spending is paused. Open the uncertain record in My runs and check its payment status.' : !ready ? 'The gateway is unavailable. You can draft a task; review becomes available when it is ready.' : !credential ? 'After setup, you can review and run tasks from this screen.' : 'Before running, key validity, expiry, model access and quota are checked. Review your task to continue.';
    byId('pairing-fallback').hidden = Boolean(state.session);
    byId('setup-state').textContent = credential ? 'Added for this launch' : 'First-time setup';
    byId('agent-setup').open = !credential;
    byId('agent-network').textContent = value?.network ?? 'FLOP TESTNET';
    byId('agent-phase').textContent = 'Reward credit unverified';
    byId('daily-budget-note').textContent = `Daily total cap: ${value?.dailyLimitFlop ?? '1'} FLOP. Resets at 00:00 UTC.`;
    updateControls();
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
    if (state.remote) state.remote.spendingFrozen = state.runs.some(item => ['UNKNOWN', 'SUBMITTING'].includes(item.status)
      || (item.status === 'OUTPUT_RECEIVED' && !['settled', 'released'].includes(item.receiptStatus)));
    renderHistory(); renderConnection();
  }
  function renderRun(run, { approve = false } = {}) {
    state.shownRun = run;
    renderStage();
    const [label, explanation] = STATUS_COPY[run.status] ?? ['Status unverified', 'Check the run record. It will not be retried automatically.'];
    byId('result-empty').hidden = true; byId('run-preview').hidden = false;
    byId('result-title').textContent = run.status === 'PREPARED' ? 'One final check.' : run.status === 'OUTPUT_RECEIVED' ? 'Your response is ready.' : label;
    byId('run-status').hidden = false; byId('run-status').textContent = label; byId('run-status').dataset.state = run.status;
    byId('run-explanation').textContent = explanation;
    factRows(byId('run-facts'), [['Task', TASKS[run.task]?.title ?? 'Task'], ['Model', run.model], ['Spending cap', `${run.maxCostFlop ?? '—'} FLOP`]]);
    byId('run-prompt').textContent = run.prompt ?? run.input ?? '';
    byId('approval-actions').hidden = run.status !== 'PREPARED' || !approve;
    byId('active-actions').hidden = run.status !== 'SUBMITTING';
    byId('run-output').hidden = typeof run.output !== 'string' || !run.output;
    byId('output-text').textContent = typeof run.output === 'string' ? run.output : '';
    byId('receipt-note').hidden = !['OUTPUT_RECEIVED', 'UNKNOWN', 'CANCELED', 'PAYMENT_REPORTED'].includes(run.status);
    byId('receipt-note').textContent = RECEIPT_COPY[run.receiptStatus] ?? RECEIPT_COPY.UNVERIFIED;
    byId('reconcile-run').hidden = !(['UNKNOWN', 'SUBMITTING'].includes(run.status) || (run.status === 'OUTPUT_RECEIVED' && !['settled', 'released'].includes(run.receiptStatus)));
    const amount = flopFromRaw(run.receipt?.settled_spend_raw);
    factRows(byId('record-facts'), [['Run ID', run.id], ['Created (UTC)', run.createdAt], ['Status', run.status], ['Gateway receipt', run.receiptStatus ?? 'UNVERIFIED'], ...(amount === null ? [] : [['Reported spending', `${amount} FLOP`]]), ...(run.receipt?.channel_id ? [['Channel', run.receipt.channel_id]] : []), ['Chain finality', 'Not independently verified'], ['Reward credit', 'Unverified']]);
    updateControls();
  }

  function renderHistory() {
    const list = byId('history-list'); list.replaceChildren(); byId('history-empty').hidden = state.runs.length > 0;
    byId('history-count').textContent = `${state.runs.length.toLocaleString('en-US')} ${state.runs.length === 1 ? 'run' : 'runs'}`;
    for (const run of state.runs) {
      const button = make('button', undefined, 'agent-history-item'); button.type = 'button';
      const copy = make('div'); copy.append(make('strong', TASKS[run.task]?.title ?? 'Task'), make('small', `${run.model ?? 'Model'} · ${run.createdAt ?? ''}`));
      button.append(copy, make('span', STATUS_COPY[run.status]?.[0] ?? 'Status unknown'));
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
    renderModels(Array.isArray(value.models) ? value.models : []); renderConnection(); renderHistory();
    return value;
  }
  function currentDraft() { return { task: state.task, input: byId('task-input').value.trim(), model: byId('agent-model').value, maxCostFlop: byId('max-cost').value.trim() }; }
  function dirtyPreview() {
    if (state.prepared && state.draft && JSON.stringify(currentDraft()) !== JSON.stringify(state.draft)) {
      state.prepared = null; byId('approval-actions').hidden = true;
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
      if (!draft.input || draft.input.length > 12000 || !draft.model || !/^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/.test(draft.maxCostFlop) || !/[1-9]/.test(draft.maxCostFlop)) return message('A task, model and positive spending cap are required.', 'error');
      state.busy = true; updateControls();
      try {
        const run = await request('prepare', { requestId: crypto.randomUUID(), ...draft });
        state.prepared = run; state.draft = draft; upsertRun(run); renderRun(run, { approve: true });
        byId('agent-message').hidden = true; scrollToResult();
      } catch (error) { safeError(error); }
      finally { state.busy = false; updateControls(); }
    });
    byId('confirm-run').addEventListener('click', async () => {
      if (state.busy || !state.prepared || state.shownRun?.id !== state.prepared.id) return;
      if (JSON.stringify(currentDraft()) !== JSON.stringify(state.draft)) return dirtyPreview();
      const run = state.prepared; state.prepared = null; state.activeId = run.id; state.busy = true;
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
    byId('edit-task').addEventListener('click', () => { if (state.busy) return; state.prepared = null; byId('approval-actions').hidden = true; renderStage(); updateControls(); byId('task-input').focus(); });
    byId('stop-run').addEventListener('click', async () => {
      if (!state.activeId) return;
      byId('stop-run').disabled = true;
      try { const run = await request('stop', { id: state.activeId }); upsertRun(run); renderRun(run); message('Local waiting stopped. Payment status must be checked separately.'); }
      catch (error) { safeError(error); }
      finally { byId('stop-run').disabled = false; }
    });
    byId('reconcile-run').addEventListener('click', async () => {
      if (!state.shownRun || state.busy) return;
      state.busy = true; byId('reconcile-run').disabled = true; updateControls();
      try { const run = await request('reconcile', { id: state.shownRun.id }); upsertRun(run); renderRun(run); }
      catch (error) { safeError(error); }
      finally { state.busy = false; byId('reconcile-run').disabled = false; updateControls(); }
    });
    try { state.session = readSession(); renderConnection(); await refresh(); }
    catch (error) { safeError(error); renderConnection(); }
  }
  return { start };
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
  try { createAgentApp({ document, location, history, sessionStorage, fetch, crypto }).start().catch(startupFailure); }
  catch { startupFailure(); }
}
