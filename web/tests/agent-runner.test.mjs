import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { bindAgentMotion, createAgentApp } from '../agent-app.js';

const markup = await readFile(new URL('../agent.html', import.meta.url), 'utf8');
const token = 't'.repeat(43);
const expiresAt = '2099-01-01T00:00:00.000Z';
const key = 'fixture-gateway-key-not-a-production-credential';
const model = 'fixture/model';
const baseRun = { id: 'agent-fixture-run', status: 'PREPARED', task: 'custom', model, input: 'Explain this change.', prompt: 'Explain this change.', maxCostFlop: '0.01', createdAt: '2026-11-30T10:00:00.000Z', receiptStatus: 'UNVERIFIED' };

function element(tag = 'div') {
  return { tagName: tag.toUpperCase(), textContent: '', className: '', value: '', children: [], listeners: {}, dataset: {}, hidden: false, disabled: false, open: false,
    append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
    addEventListener(name, handler) { this.listeners[name] = handler; }, setAttribute(name, value) { this[name] = value; },
    focus() {}, scrollIntoView() {} };
}
const submitEvent = () => ({ preventDefault() {} });

async function harness({ paired = true, credentialConfigured = true, runResponse, stopResponse, configureResponse, initialRuns = [], spendingFrozen = false, dailyLimitFlop = null, omitDailyLimit = false, prepareError, statusError, savedSession, hash, reducedMotion = false, injectedWeb3 = {}, walletRequest } = {}) {
  const elements = new Map(Array.from(markup.matchAll(/id="([^"]+)"/g), ([, id]) => [id, element()]));
  const presets = ['custom', 'release-summary', 'explain-log'].map(task => { const node = element('button'); node.dataset.task = task; return node; });
  const body = element('body'); const scrolls = [];
  elements.get('result-title').scrollIntoView = value => scrolls.push(value);
  const document = { body, defaultView: { matchMedia: () => ({ matches: reducedMotion }) }, getElementById: id => elements.get(id), createElement: tag => element(tag), querySelectorAll: selector => selector === '[data-task]' ? presets : [] };
  const values = new Map(); const sessionStorage = { getItem: name => values.get(name) ?? null, setItem: (name, value) => values.set(name, value), removeItem: name => values.delete(name) };
  if (savedSession) values.set('blackbox-agent-session', JSON.stringify(savedSession));
  const location = { protocol: 'http:', hostname: '127.0.0.1', port: '8787', pathname: '/agent', hash: hash ?? (paired ? `#token=${token}&expiresAt=${encodeURIComponent(expiresAt)}` : '') };
  const replaced = []; const history = { replaceState(...args) { replaced.push(args); location.hash = ''; } };
  const calls = []; let credential = credentialConfigured;
  const request = async (path, options) => {
    assert.equal(options.method, 'POST'); assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${token}`); assert.ok(path.startsWith('/agent/api/'));
    const body = JSON.parse(options.body); calls.push({ path, body });
    let value;
    if (path.includes('/wallet') && walletRequest) { value = await walletRequest(path.split('/').at(-1), body); if (value instanceof Response) return value; }
    else if (path.endsWith('/status')) { assert.equal(options.signal, undefined); if (statusError) throw statusError; value = { network: 'FLOP Testnet', phase: 'NOT_VERIFIED', credentialConfigured: credential, gateway: { ready: true }, ...(omitDailyLimit ? {} : { dailyLimitFlop }), spendingFrozen, models: [{ id: model, name: 'Fixture model' }], runs: initialRuns }; }
    else if (path.endsWith('/configure')) { credential = true; value = configureResponse ?? { credentialConfigured: true }; }
    else if (path.endsWith('/prepare')) { if (prepareError) return { ok: false, status: 409, json: async () => ({ error: prepareError }) }; value = { ...baseRun, ...body }; }
    else if (path.endsWith('/run')) { if (runResponse) return runResponse(body); value = { ...baseRun, status: 'OUTPUT_RECEIVED', output: 'A useful fixture result.' }; }
    else if (path.endsWith('/reconcile')) value = { ...baseRun, status: 'UNKNOWN' };
    else if (path.endsWith('/stop')) value = stopResponse ?? { ...baseRun, status: 'UNKNOWN' };
    else throw new Error('UNEXPECTED_REQUEST');
    return { ok: true, status: 200, json: async () => value };
  };
  elements.get('max-cost').value = '0.01'; elements.get('task-input').value = baseRun.input;
  const app = createAgentApp({ document, location, history, sessionStorage, fetch: request, crypto: { randomUUID: () => 'fixture-idempotency-key' }, injectedWeb3 });
  await app.start();
  return { app, body, scrolls, elements, presets, values, calls, replaced, submit: id => elements.get(id).listeners.submit(submitEvent()), click: id => elements.get(id).listeners.click() };
}

test('local Runner consumes its launch capability and requires authentication without any automatic inference', async () => {
  const h = await harness();
  assert.deepEqual(h.replaced, [[null, '', '/agent']]);
  assert.deepEqual(JSON.parse(h.values.get('blackbox-agent-session')), { token, expiresAt });
  assert.deepEqual(h.calls.map(item => item.path), ['/agent/api/status']);
  assert.equal(h.elements.get('agent-phase').textContent, 'Reward credit unverified');
  assert.equal(h.elements.get('connection-title').textContent, 'Gateway ready · access key added');
  assert.match(h.elements.get('connection-copy').textContent, /Before running.*validity.*quota are checked/);
  const unauthenticated = await harness({ paired: false });
  assert.equal(unauthenticated.calls.length, 0); assert.equal(unauthenticated.elements.get('prepare-task').disabled, true);
});

test('API credential field is cleared immediately and never persisted in browser storage or preview', async () => {
  const h = await harness({ credentialConfigured: false });
  h.elements.get('gateway-key').value = key;
  await h.submit('credential-form');
  assert.equal(h.elements.get('gateway-key').value, '');
  assert.deepEqual(h.calls[1], { path: '/agent/api/configure', body: { apiKey: key } });
  assert.doesNotMatch(JSON.stringify([...h.values]), /fixture-gateway-key/);
  assert.equal(h.elements.get('agent-setup').open, false);
});

test('prepare does not run inference; exact preview needs a separate confirmation and a double click sends once', async () => {
  let release; const pending = new Promise(resolve => { release = resolve; });
  const h = await harness({ runResponse: async () => pending });
  await h.submit('task-form');
  assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 0);
  assert.equal(h.elements.get('approval-actions').hidden, false);
  assert.equal(h.elements.get('run-prompt').textContent, baseRun.prompt);
  const running = h.click('confirm-run'); await h.click('confirm-run');
  assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 1);
  assert.equal(h.elements.get('active-actions').hidden, false);
  release({ ok: true, status: 200, json: async () => ({ ...baseRun, status: 'OUTPUT_RECEIVED', output: '<script>unsafe remote content</script>' }) });
  await running;
  assert.equal(h.elements.get('output-text').textContent, '<script>unsafe remote content</script>');
  assert.equal(h.elements.get('output-text').children.length, 0);
  assert.match(h.elements.get('receipt-note').textContent, /A model response alone is not settlement evidence/);
});

test('editing a reviewed task invalidates confirmation before any inference is sent', async () => {
  const h = await harness(); await h.submit('task-form');
  h.elements.get('task-input').value = 'Different unapproved task.';
  await h.click('confirm-run');
  assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 0);
  assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.match(h.elements.get('agent-message').textContent, /task changed/);
});

test('an uncertain request never retries and exposes only reconciliation', async () => {
  const h = await harness({ runResponse: async () => { throw new Error('SECRET diagnostic must stay private'); } });
  await h.submit('task-form'); await h.click('confirm-run'); await h.click('confirm-run');
  assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 1);
  assert.equal(h.elements.get('run-status').textContent, 'Outcome unknown');
  assert.equal(h.elements.get('reconcile-run').hidden, false);
  assert.doesNotMatch(h.elements.get('agent-message').textContent, /SECRET/);
  await h.click('reconcile-run');
  assert.equal(h.calls.at(-1).path, '/agent/api/reconcile');
  assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 1);
});

test('an active wallet record exposes explicit Stop waiting and preserves its unknown payment without restarting work', async () => {
  const run = { ...baseRun, funding: 'wallet', status: 'WALLET_RUNNING', walletPlan: {},
    journal: [{ kind: 'wallet-sign' }, { kind: 'chain-submit' }] };
  const stopped = { ...run, status: 'UNKNOWN', errorCode: 'WALLET_EXECUTION_STOPPED' };
  const h = await harness({ initialRuns: [run], stopResponse: stopped });
  try {
    await h.elements.get('history-list').children[0].listeners.click();
    assert.equal(h.elements.get('active-actions').hidden, false);
    await h.click('stop-run');
    assert.deepEqual(h.calls.at(-1), { path: '/agent/api/stop', body: { id: run.id } });
    assert.equal(h.elements.get('active-actions').hidden, true);
    assert.equal(h.elements.get('run-status').textContent, 'Wallet outcome unknown');
    assert.match(h.elements.get('agent-message').textContent, /Local waiting stopped.*checked separately/);
    assert.equal(h.calls.filter(call => /walletRun|walletSign|walletReconcile/.test(call.path)).length, 0);
  } finally { h.app.dispose(); }
});

test('pending payment is advisory and does not block a separately reviewed new run', async () => {
  const old = { ...baseRun, id: 'old-unknown', status: 'UNKNOWN' };
  const h = await harness({ spendingFrozen: true, initialRuns: [old] });
  assert.equal(h.elements.get('prepare-task').disabled, false);
  assert.match(h.elements.get('connection-copy').textContent, /earlier run still needs a payment status check.*New runs remain available/);
  assert.equal(h.elements.get('daily-budget-note').textContent, 'No local daily cap. Review and approve each run.');
  await h.submit('task-form');
  assert.equal(h.calls.filter(item => item.path.endsWith('/prepare')).length, 1);
  assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 0);
  assert.equal(old.status, 'UNKNOWN'); h.app.dispose();
});

test('gateway settled metadata is displayed without claiming chain finality or recovered output', async () => {
  const reported = { ...baseRun, status: 'PAYMENT_REPORTED', receiptStatus: 'settled', receipt: { settled_spend_raw: '1234567891234567', channel_id: 'channel-fixture' } };
  const h = await harness({ runResponse: async () => ({ ok: true, status: 200, json: async () => reported }) });
  await h.submit('task-form'); await h.click('confirm-run');
  assert.equal(h.elements.get('run-status').textContent, 'Payment status reported');
  assert.match(h.elements.get('run-explanation').textContent, /model response could not be recovered/);
  assert.match(h.elements.get('receipt-note').textContent, /not independently verified finalized chain payment/);
  const facts = h.elements.get('record-facts').children.flatMap(row => row.children.map(child => child.textContent)).join(' ');
  assert.match(facts, /settled/); assert.match(facts, /0.001234567891234567 FLOP/); assert.match(facts, /channel-fixture/);
  assert.equal(h.elements.get('run-output').hidden, true);
});

test('a recovered wallet payment shows finalized evidence without inventing a model answer', async () => {
  const paid = { ...baseRun, funding: 'wallet', status: 'PAYMENT_REPORTED', receiptStatus: 'settled',
    settlementVerification: 'FINALIZED_EXACT', walletPlan: { channelId: `0x${'a1'.repeat(32)}` } };
  const h = await harness({ initialRuns: [paid] });
  await h.elements.get('history-list').children[0].listeners.click();
  assert.equal(h.elements.get('run-status').textContent, 'Payment finalized · output unavailable');
  assert.match(h.elements.get('run-explanation').textContent, /exact settlement.*finalized Testnet history.*response was not recovered/);
  assert.doesNotMatch(h.elements.get('run-explanation').textContent, /gateway reported|not independent chain/);
  assert.equal(h.elements.get('run-output').hidden, true);
  assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.equal(h.calls.length, 1); h.app.dispose();
});

test('backend error codes become actionable English copy without exposing diagnostics', async () => {
  const h = await harness({ prepareError: 'CHECK_PENDING_PAYMENT' });
  await h.submit('task-form');
  assert.match(h.elements.get('agent-message').textContent, /earlier run has an unknown payment status/);
  assert.doesNotMatch(h.elements.get('agent-message').textContent, /CHECK_PENDING_PAYMENT/);
});

test('wallet settlement shows the exact fee breakdown only for finalized matching-channel evidence', async () => {
  const channelId = `0x${'a1'.repeat(32)}`;
  const completed = { ...baseRun, funding: 'wallet', status: 'COMPLETE', receiptStatus: 'settled',
    settlementVerification: 'FINALIZED_EXACT', output: 'A verified answer.', walletPlan: { channelId },
    observation: { kind: 'SETTLED', settlementVerification: 'FINALIZED_EXACT', channelId, finalizedBlock: '123',
      txHash: `0x${'a2'.repeat(32)}`, minerPaidRaw: '3400000000000000000', validatorFeeRaw: '560000000000000000',
      auditFeeRaw: '40000000000000000', burnedRaw: '0' } };
  for (const altered of [null, { channelId: `0x${'b1'.repeat(32)}` }, { settlementVerification: 'NOT_VERIFIED' }]) {
    const run = { ...completed, observation: { ...completed.observation, ...altered } };
    const h = await harness({ initialRuns: [run] });
    try {
      await h.elements.get('history-list').children[0].listeners.click();
      const facts = h.elements.get('record-facts').children.flatMap(row => row.children.map(node => node.textContent)).join(' ');
      if (altered) assert.doesNotMatch(facts, /Settlement transaction|Miner payment|Validator fee|Audit earmark/);
      else assert.match(facts, /Finalized block 123.*Settlement transaction.*Miner payment 3.4 FLOP Validator fee 0.56 FLOP Audit earmark 0.04 FLOP Protocol burn 0 FLOP/);
      assert.equal(h.calls.length, 1);
    } finally { h.app.dispose(); }
  }
});

test('fallback pairing is available only without a session and reads its file locally', async () => {
  const h = await harness({ paired: false });
  assert.equal(h.elements.get('pairing-fallback').hidden, false);
  h.elements.get('pairing-file').files = [{ size: 500, text: async () => JSON.stringify({ schema: 'tclk-blackbox/connector-pairing/v1', connectorUrl: 'http://127.0.0.1:8787/', token, expiresAt }) }];
  await h.elements.get('pairing-file').listeners.change();
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].path, '/agent/api/status');
  assert.equal(h.elements.get('pairing-fallback').hidden, true);
  assert.deepEqual(h.calls[0].body, {});
  assert.equal(h.elements.get('pairing-file').value, '');
  assert.deepEqual(JSON.parse(h.values.get('blackbox-agent-session')), { token, expiresAt });
});

test('a definitive run refusal reads persisted state instead of inventing an uncertain payment', async () => {
  const h = await harness({ initialRuns: [baseRun], runResponse: async () => ({ ok: false, status: 409, json: async () => ({ error: 'ORIGINAL_ACCESS_REQUIRED' }) }) });
  await h.submit('task-form'); await h.click('confirm-run');
  assert.equal(h.elements.get('run-status').textContent, 'Ready for review');
  assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.match(h.elements.get('agent-message').textContent, /same access key/);
  assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 1);
  assert.equal(h.calls.at(-1).path, '/agent/api/status');
});

test('Runner setup explains gateway access and identity limits in English with the global developer credit', () => {
  assert.match(markup, /<html lang="en">/);
  assert.match(markup, /Access, identity &amp; rewards/);
  assert.match(markup, /existing issuer-provided FLOP Testnet key/);
  assert.match(markup, /Gateway mode connects a credential, not a DID key or a chain wallet/);
  assert.match(markup, /id="funding-wallet"/); assert.match(markup, /No gateway API key is needed/);
  assert.match(markup, /does not prove reward credit for your wallet/);
  assert.match(markup, /href="\/agent-guide"/);
  assert.match(markup, /href="https:\/\/x\.com\/khenzarweb3" target="_blank" rel="noopener noreferrer">@khenzarweb3/);
  assert.doesNotMatch(markup, /[çğıöşüÇĞİÖŞÜ]|cryptokhenzar|03\.00/);
});

test('ordinary navigation anchors preserve the saved authenticated session on reload', async () => {
  for (const hash of ['#agent-task', '#agent-history']) {
    const h = await harness({ paired: false, savedSession: { token, expiresAt }, hash });
    assert.deepEqual(h.replaced, []);
    assert.deepEqual(h.calls.map(item => item.path), ['/agent/api/status']);
    assert.deepEqual(JSON.parse(h.values.get('blackbox-agent-session')), { token, expiresAt });
    assert.equal(h.elements.get('connection-title').textContent, 'Gateway ready · access key added');
  }
});

test('failed initial status checks surface safe recovery guidance and keep inference disabled', async () => {
  const h = await harness({ statusError: new Error('SECRET startup failure') });
  assert.equal(h.elements.get('connection-title').textContent, 'Local connection ready');
  assert.match(h.elements.get('connection-copy').textContent, /could not be loaded.*Refresh/);
  assert.equal(h.elements.get('prepare-task').disabled, true);
  assert.equal(h.elements.get('agent-message').hidden, false);
  assert.doesNotMatch(h.elements.get('agent-message').textContent, /SECRET/);
  assert.equal(h.calls.length, 1);
});

test('English input counts use comma thousands separators', async () => {
  const h = await harness();
  h.elements.get('task-input').value = 'x'.repeat(1200);
  h.elements.get('task-input').listeners.input();
  assert.equal(h.elements.get('input-count').textContent, '1,200 / 12,000');
});

test('visual stages follow the real approval and result without starting extra work', async () => {
  let finish;
  const h = await harness({ reducedMotion: true, runResponse: async () => new Promise(resolve => { finish = resolve; }) });
  assert.equal(h.body.dataset.agentStage, 'idle');
  await h.submit('task-form');
  assert.equal(h.body.dataset.agentStage, 'review');
  assert.equal(h.scrolls.at(-1).behavior, 'instant');
  await h.click('edit-task');
  assert.equal(h.body.dataset.agentStage, 'idle');
  await h.submit('task-form');
  const running = h.click('confirm-run');
  assert.equal(h.body.dataset.agentStage, 'running');
  finish({ ok: true, status: 200, json: async () => ({ ...baseRun, status: 'OUTPUT_RECEIVED', output: 'Fixture only.' }) });
  await running;
  assert.equal(h.body.dataset.agentStage, 'result');
  assert.equal(h.calls.filter(call => call.path.endsWith('/run')).length, 1);
  const unknown = await harness({ runResponse: async () => { throw new Error('fixture lost response'); } });
  await unknown.submit('task-form'); await unknown.click('confirm-run');
  assert.equal(unknown.body.dataset.agentStage, 'unknown');
  assert.equal(unknown.calls.filter(call => call.path.endsWith('/run')).length, 1);
});

test('decorative pointer motion batches frames and stops immediately for reduced motion', () => {
  const listeners = new Map(); const properties = new Map(); const frames = new Map(); let next = 0; let preferenceChange;
  const scene = { style: { setProperty: (name, value) => properties.set(name, value) },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) };
  const preference = { matches: false, addEventListener: (_name, fn) => { preferenceChange = fn; }, removeEventListener: () => { preferenceChange = null; } };
  const dispose = bindAgentMotion({ scene, motionPreference: preference,
    requestFrame: fn => { frames.set(++next, fn); return next; }, cancelFrame: id => frames.delete(id) });
  listeners.get('pointermove')({ clientX: 100, clientY: 50, pointerType: 'mouse' });
  listeners.get('pointermove')({ clientX: 200, clientY: 0, pointerType: 'mouse' });
  assert.equal(frames.size, 1);
  const [id, paint] = [...frames][0]; frames.delete(id); paint();
  assert.equal(properties.get('--scene-x'), '1.000'); assert.equal(properties.get('--scene-y'), '-1.000');
  listeners.get('pointermove')({ clientX: 300, clientY: -100, pointerType: 'mouse' });
  preference.matches = true; preferenceChange();
  assert.equal(frames.size, 0); assert.equal(properties.get('--scene-x'), '0.000');
  listeners.get('pointermove')({ clientX: 200, clientY: 0, pointerType: 'mouse' });
  assert.equal(frames.size, 0);
  preference.matches = false;
  listeners.get('pointermove')({ clientX: 200, clientY: 0, pointerType: 'touch' });
  assert.equal(frames.size, 0);
  dispose(); assert.equal(listeners.size, 0); assert.equal(preferenceChange, null);
});

test('wallet funding screen connects and reviews without gateway credentials or automatic signing', async () => {
  const address = '5'.repeat(48); let signs = 0;
  const walletRun = { ...baseRun, funding: 'wallet', feeAllowanceFlop: '0.01', approvalHash: 'a'.repeat(64),
    walletPlan: { agentAddress: address, miner: '6'.repeat(48), endpoint: 'https://miner.example', callHex: '0x0102',
      channelId: `0x${'b'.repeat(64)}`, feeEstimateRaw: '1', escrowRaw: '10000000000000000' } };
  const h = await harness({ credentialConfigured: false, injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address, name: 'Fixture wallet' }] },
      signer: { signPayload: async () => { signs++; return {}; } } }) },
  }, walletRequest: async (action, body) => {
    if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source, spendableRaw: '1000000000000000000', genesisHash: 'fixture' } };
    if (action === 'walletPrepare') return { ...walletRun, ...body };
    if (action === 'walletCancel') return { ...walletRun, status: 'CANCELED' };
    throw new Error('Unexpected wallet action');
  } });
  await h.click('funding-wallet'); assert.equal(h.elements.get('wallet-setup').hidden, false);
  assert.equal(h.elements.get('agent-setup').hidden, true); assert.equal(h.elements.get('agent-model').required, false);
  await h.click('wallet-connect'); assert.equal(h.elements.get('prepare-task').disabled, false);
  assert.equal(h.elements.get('wallet-account').value, address);
  h.elements.get('wallet-miner').value = '6'.repeat(48); h.elements.get('wallet-endpoint').value = 'https://miner.example';
  h.elements.get('wallet-model').value = model; h.elements.get('wallet-fee').value = '0.01';
  await h.submit('task-form'); assert.equal(h.elements.get('approval-actions').hidden, false);
  h.elements.get('wallet-account').value = '6'.repeat(48);
  await h.elements.get('wallet-account').listeners.change();
  assert.equal(h.elements.get('wallet-account').value, address);
  assert.equal(h.calls.filter(item => item.path.endsWith('/walletConnect')).length, 1);
  assert.equal(signs, 0); assert.equal(h.calls.filter(item => item.path.endsWith('/run') || item.path.endsWith('/walletRun')).length, 0);
  assert.match(h.elements.get('run-facts').children.map(row => row.children.map(node => node.textContent).join(' ')).join(' '), /Escrow.*Estimated chain fee/);
  await h.click('wallet-cancel-preview'); assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.equal(h.calls.filter(item => item.path.endsWith('/walletCancel')).length, 1);
  h.app.dispose();
});

test('wallet without a supported extension stays blocked and does not invent an account', async () => {
  const h = await harness({ credentialConfigured: false });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  assert.equal(h.elements.get('prepare-task').disabled, true);
  assert.match(h.elements.get('agent-message').textContent, /Install Polkadot.js, Talisman or SubWallet/);
  assert.equal(h.calls.length, 1); h.app.dispose();
});

test('an insufficient wallet escrow displays the exact minimum without increasing the budget', async () => {
  const address = '5'.repeat(48);
  const h = await harness({ credentialConfigured: false, injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signature during review') } }) },
  }, walletRequest: async (action, body) => {
    if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
    if (action === 'walletPrepare') return new Response(JSON.stringify({ category: 'WALLET_ERROR', code: 'WALLET_ESCROW_TOO_LOW',
      minimumEscrowRaw: '20000000000000000', privateDiagnostic: 'must-not-leak' }), { status: 409 });
    throw new Error('Unexpected wallet action');
  } });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  h.elements.get('wallet-model').value = model; h.elements.get('wallet-miner').value = '6'.repeat(48);
  h.elements.get('wallet-endpoint').value = 'https://miner.example'; h.elements.get('wallet-fee').value = '0.001';
  await h.submit('task-form');
  assert.match(h.elements.get('agent-message').textContent, /at least 0.02 FLOP in escrow.*Chain fees are extra/);
  assert.equal(h.elements.get('task-feedback').hidden, false);
  assert.match(h.elements.get('task-feedback').textContent, /at least 0.02 FLOP in escrow/);
  assert.match(h.elements.get('run-explanation').textContent, /at least 0.02 FLOP in escrow/);
  assert.equal(h.elements.get('result-empty').hidden, true);
  assert.equal(h.elements.get('run-preview').dataset.previewState, 'refused');
  assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.equal(h.elements.get('prepare-task').textContent, 'Review run');
  assert.equal(h.elements.get('prepare-task').disabled, false);
  assert.doesNotMatch(h.elements.get('agent-message').textContent, /must-not-leak/);
  assert.equal(h.elements.get('max-cost').value, '0.01');
  assert.equal(h.calls.filter(item => /walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
});

test('wallet review shows visible read-only progress before preparation resolves without inventing a run record', async () => {
  const address = '5'.repeat(48); let resolve;
  const h = await harness({ credentialConfigured: false, reducedMotion: true, injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signature during review') } }) },
  }, walletRequest: async (action, body) => {
    if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
    if (action === 'walletPrepare') return new Promise(accept => { resolve = accept; });
    throw new Error('Unexpected wallet action');
  } });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  h.elements.get('wallet-model').value = model; h.elements.get('wallet-miner').value = '6'.repeat(48);
  h.elements.get('wallet-endpoint').value = 'https://miner.example'; h.elements.get('wallet-fee').value = '0.01';
  const reviewing = h.submit('task-form');
  assert.equal(h.elements.get('prepare-task').disabled, true);
  assert.equal(h.elements.get('prepare-task').textContent, 'Checking session…');
  assert.equal(h.elements.get('task-form')['aria-busy'], 'true');
  assert.equal(h.elements.get('task-feedback').hidden, false);
  assert.match(h.elements.get('run-explanation').textContent, /Checking the miner.*No transaction or inference request has been sent/);
  assert.equal(h.elements.get('run-preview').dataset.previewState, 'checking');
  assert.equal(h.elements.get('record-facts').children.length, 0);
  assert.equal(h.elements.get('history-count').textContent, '0 runs');
  assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.equal(h.scrolls.at(-1).behavior, 'instant');
  resolve({ ...baseRun, funding: 'wallet', approvalHash: 'a'.repeat(64), walletPlan: { agentAddress: address, callHex: '0x0102' } });
  await reviewing;
  assert.equal(h.elements.get('task-feedback').hidden, true);
  assert.equal(h.elements.get('task-form')['aria-busy'], 'false');
  assert.equal(h.elements.get('run-preview').dataset.previewState, 'record');
  assert.equal(h.elements.get('approval-actions').hidden, false);
  assert.equal(h.elements.get('prepare-task').textContent, 'Review run');
  assert.equal(h.calls.filter(item => /walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
});

test('a miner minimum above the local daily limit is explicit beside the form and in the workspace', async () => {
  const address = '5'.repeat(48);
  const h = await harness({ credentialConfigured: false, dailyLimitFlop: '1', injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signature during review') } }) },
  }, walletRequest: async (action, body) => {
    if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
    if (action === 'walletPrepare') return new Response(JSON.stringify({ code: 'WALLET_ESCROW_TOO_LOW', minimumEscrowRaw: '1248759920605350000' }), { status: 409 });
    throw new Error('Unexpected wallet action');
  } });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  h.elements.get('wallet-model').value = model; h.elements.get('wallet-miner').value = '6'.repeat(48);
  h.elements.get('wallet-endpoint').value = 'https://miner.example'; h.elements.get('wallet-fee').value = '0.01';
  await h.submit('task-form');
  for (const id of ['task-feedback', 'run-explanation']) {
    assert.match(h.elements.get(id).textContent, /at least 1\.24875992060535 FLOP/);
    assert.match(h.elements.get(id).textContent, /exceeds the local daily limit of 1 FLOP.*cannot be used within the current limit.*No amount or limit was changed/);
  }
  assert.equal(h.elements.get('max-cost').value, '0.01'); assert.equal(h.elements.get('wallet-fee').value, '0.01');
  assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.equal(h.calls.filter(item => /walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
});

test('invalid review input stays visible and cannot revive an earlier approval', async () => {
  const h = await harness(); await h.submit('task-form');
  const requests = h.calls.length;
  h.elements.get('max-cost').value = '0'; await h.submit('task-form');
  assert.equal(h.elements.get('task-feedback').hidden, false);
  assert.match(h.elements.get('run-explanation').textContent, /positive spending cap.*Nothing was sent/);
  assert.equal(h.elements.get('approval-actions').hidden, true);
  await h.click('confirm-run'); assert.equal(h.calls.length, requests);
  h.elements.get('task-form').listeners.invalid();
  assert.match(h.elements.get('task-feedback').textContent, /Check the required task fields/);
  assert.equal(h.calls.length, requests); h.app.dispose();
});

test('refused wallet records display only the retained safe cause and actual attempt counters', async () => {
  const refused = { ...baseRun, funding: 'wallet', status: 'REJECTED', errorCode: 'WALLET_FINALITY_STALE',
    walletPlan: { channelId: `0x${'a1'.repeat(32)}` }, journal: [] };
  const h = await harness({ initialRuns: [refused] });
  await h.elements.get('history-list').children[0].listeners.click();
  assert.equal(h.elements.get('run-status').textContent, 'Wallet session refused');
  assert.match(h.elements.get('run-explanation').textContent, /finalized head is stale.*not broadcast/);
  assert.doesNotMatch(h.elements.get('run-explanation').textContent, /Check access and model/);
  const facts = h.elements.get('record-facts').children.map(row => row.children.map(node => node.textContent).join(' ')).join(' ');
  assert.match(facts, /Stored error code WALLET_FINALITY_STALE/);
  assert.match(facts, /Wallet signature requests 0.*Chain submission attempts 0.*Miner HTTP attempts 0/);
  assert.equal(h.elements.get('approval-actions').hidden, true); assert.equal(h.calls.length, 1); h.app.dispose();
});

test('unknown wallet records never turn a pre-sign error label into proof that no submission happened', async () => {
  const unknown = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', errorCode: 'WALLET_FEE_ALLOWANCE_EXCEEDED',
    walletPlan: {}, journal: [{ kind: 'chain-submit' }] };
  const h = await harness({ initialRuns: [unknown] });
  await h.elements.get('history-list').children[0].listeners.click();
  assert.match(h.elements.get('run-explanation').textContent, /submission or miner request may have happened.*operation will not be resubmitted.*new run requires separate review/);
  assert.doesNotMatch(h.elements.get('run-explanation').textContent, /No new transaction was sent/);
  assert.equal(h.elements.get('reconcile-run').hidden, false); h.app.dispose();
});

test('unknown wallet diagnostics stay private and historical generic refusal remains explicitly unknown', async () => {
  for (const errorCode of ['PRIVATE_PATH SECRET_TOKEN WALLET_FINALITY_STALE', 'WALLET_EXECUTION_REFUSED']) {
    const h = await harness({ initialRuns: [{ ...baseRun, funding: 'wallet', status: 'REJECTED', errorCode, walletPlan: {}, journal: [] }] });
    await h.elements.get('history-list').children[0].listeners.click();
    const display = h.elements.get('run-explanation').textContent + h.elements.get('record-facts').children.map(row => row.children.map(node => node.textContent).join(' ')).join(' ');
    assert.doesNotMatch(display, /PRIVATE_PATH|SECRET_TOKEN|Check access and model/);
    assert.match(h.elements.get('run-explanation').textContent, /specific public .*reason.*not retained|specific public failure reason is available/);
    assert.equal(h.calls.length, 1); h.app.dispose();
  }
});

test('wallet connection shows pending state and ignores duplicate connect or selection clicks', async () => {
  const address = '5'.repeat(48); let release; let enables = 0;
  const h = await harness({ credentialConfigured: false, injectedWeb3: {
    talisman: { enable: async () => { enables++; return { accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }; } },
  }, walletRequest: async (action, body) => {
    assert.equal(action, 'walletConnect');
    return new Promise(resolve => { release = () => resolve({ connected: true, account: { address: body.address, source: body.source } }); });
  } });
  await h.click('funding-wallet'); const connecting = h.click('wallet-connect');
  while (!release) await Promise.resolve();
  assert.equal(h.elements.get('wallet-connect').textContent, 'Connecting…');
  for (const id of ['wallet-connect', 'wallet-provider', 'wallet-account', 'prepare-task', 'funding-gateway', 'funding-wallet']) assert.equal(h.elements.get(id).disabled, true);
  await h.click('wallet-connect'); await h.elements.get('wallet-account').listeners.change();
  await h.click('funding-gateway'); assert.equal(h.elements.get('wallet-setup').hidden, false);
  assert.equal(enables, 1); assert.equal(h.calls.filter(item => item.path.endsWith('/walletConnect')).length, 1);
  release(); await connecting;
  assert.equal(h.elements.get('wallet-connect').textContent, 'Connected'); assert.equal(h.elements.get('wallet-connect').disabled, true);
  await h.click('wallet-connect'); assert.equal(enables, 1);
  assert.notEqual(h.elements.get('agent-message').dataset.tone, 'error');
  assert.equal(h.calls.filter(item => /walletPrepare|walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
});

test('Refresh discovers a delayed or replaced extension registry without connecting or signing automatically', async () => {
  const address = '5'.repeat(48); let registry; let firstEnables = 0; let latestEnables = 0;
  const enabled = () => ({ accounts: { get: async () => [{ address }] },
    signer: { signPayload: async () => assert.fail('Refresh and connection never sign') } });
  const h = await harness({ credentialConfigured: false, injectedWeb3: () => registry,
    walletRequest: async (action, body) => {
      assert.equal(action, 'walletConnect');
      return { connected: true, account: { address: body.address, source: body.source } };
    } });
  try {
    await h.click('funding-wallet');
    assert.match(h.elements.get('wallet-extension-note').textContent, /Install Polkadot.js/);
    assert.equal(h.elements.get('wallet-provider').children[0].textContent, 'No supported extension detected');
    registry = { talisman: { enable: async () => { firstEnables++; return enabled(); } } };
    await h.click('refresh-status');
    assert.equal(h.elements.get('wallet-provider').value, 'talisman');
    assert.match(h.elements.get('wallet-extension-note').textContent, /wallet will ask which accounts/);
    assert.equal(firstEnables, 0); assert.equal(h.calls.filter(call => call.path.includes('/wallet')).length, 0);
    registry = { 'polkadot-js': { enable: async () => { latestEnables++; return enabled(); } } };
    await h.click('refresh-status');
    assert.equal(h.elements.get('wallet-provider').value, 'polkadot-js');
    assert.equal(firstEnables, 0); assert.equal(latestEnables, 0);
    assert.equal(h.calls.filter(call => call.path.includes('/wallet')).length, 0);
    await h.click('wallet-connect');
    assert.equal(firstEnables, 0); assert.equal(latestEnables, 1);
    assert.equal(h.elements.get('wallet-connect').textContent, 'Connected');
    assert.equal(h.elements.get('wallet-account').value, address);
    assert.equal(h.calls.filter(call => call.path.endsWith('/walletConnect')).length, 1);
    assert.equal(h.calls.filter(call => /walletPrepare|walletRun|walletSign/.test(call.path)).length, 0);
  } finally { h.app.dispose(); }
});

test('failed wallet connection permits one explicit retry and clears only its stale error after account success', async () => {
  const address = '5'.repeat(48); let connects = 0;
  const h = await harness({ injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }) },
  }, walletRequest: async (action, body) => {
    assert.equal(action, 'walletConnect');
    if (++connects === 1) return new Response(JSON.stringify({ code: 'WALLET_BUSY' }), { status: 409 });
    return { connected: true, account: { address: body.address, source: body.source } };
  } });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  assert.equal(h.elements.get('wallet-connect').disabled, false); assert.equal(h.elements.get('wallet-connect').textContent, 'Connect wallet');
  assert.equal(h.elements.get('agent-message').hidden, false); assert.equal(h.elements.get('agent-message').dataset.errorScope, 'wallet-connection');
  await h.click('wallet-connect');
  assert.equal(connects, 2); assert.equal(h.elements.get('agent-message').hidden, true);
  assert.equal(h.elements.get('wallet-account').value, address); h.app.dispose();
});

test('wallet connection stage errors show safe recovery copy and clear after an explicit successful reconnect', async () => {
  const address = '5'.repeat(48); const privateDetail = 'PRIVATE_WALLET_TOKEN /private/extension/path';
  for (const [stage, code, copy] of [
    ['authorize', 'WALLET_AUTHORIZATION_UNAVAILABLE', /authorization did not complete/],
    ['accounts', 'WALLET_ACCOUNTS_UNAVAILABLE', /account list could not be read/],
    ['malformed-accounts', 'WALLET_ACCOUNTS_UNAVAILABLE', /account list could not be read/],
    ['account-read', 'WALLET_ACCOUNT_READ_UNAVAILABLE', /local Agent could not finish reading it/],
  ]) {
    let repaired = false; let enables = 0; let signatures = 0;
    const h = await harness({ credentialConfigured: false, injectedWeb3: { talisman: { enable: async () => {
      enables++;
      if (!repaired && stage === 'authorize') throw new Error(privateDetail);
      return { accounts: { get: async () => {
        if (!repaired && stage === 'accounts') throw new Error(privateDetail);
        return !repaired && stage === 'malformed-accounts' ? { privateDetail } : [{ address }];
      } }, signer: { signPayload: async () => { signatures++; assert.fail('Connection must not sign'); } } };
    } } }, walletRequest: async (action, body) => {
      assert.equal(action, 'walletConnect');
      if (!repaired && stage === 'account-read') throw new TypeError(privateDetail);
      return { connected: true, account: { address: body.address, source: body.source } };
    } });
    try {
      await h.click('funding-wallet'); await h.click('wallet-connect');
      const banner = h.elements.get('agent-message');
      assert.equal(banner.hidden, false); assert.equal(banner.dataset.errorCode, code);
      assert.equal(banner.dataset.errorScope, 'wallet-connection'); assert.match(banner.textContent, copy);
      assert.doesNotMatch(banner.textContent, /PRIVATE_WALLET_TOKEN|private\/extension\/path|connection was refused/);
      assert.equal(h.elements.get('wallet-connect').disabled, false);
      assert.equal(h.elements.get('prepare-task').disabled, true);
      assert.equal(h.calls.filter(call => call.path.endsWith('/walletConnect')).length, stage === 'account-read' ? 1 : 0);
      assert.equal(enables, 1); assert.equal(signatures, 0);
      repaired = true; await h.click('wallet-connect');
      assert.equal(enables, 2); assert.equal(banner.hidden, true);
      assert.equal(h.elements.get('wallet-connect').textContent, 'Connected');
      assert.equal(h.elements.get('wallet-account').value, address);
      assert.equal(h.calls.filter(call => /walletPrepare|walletRun|walletSign/.test(call.path)).length, 0);
      assert.equal(signatures, 0);
    } finally { h.app.dispose(); }
  }
});

test('pairing expiry during wallet account read remains a local connection error and starts no payment', async () => {
  const address = '5'.repeat(48); let enables = 0;
  const h = await harness({ injectedWeb3: { talisman: { enable: async () => {
    enables++; return { accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } };
  } } }, walletRequest: async action => {
    assert.equal(action, 'walletConnect');
    return new Response(JSON.stringify({ error: 'PAIRING_REQUIRED', message: 'PRIVATE_PAIRING_TOKEN' }), { status: 401 });
  } });
  try {
    await h.click('funding-wallet'); await h.click('wallet-connect');
    const banner = h.elements.get('agent-message');
    assert.equal(banner.dataset.errorCode, 'PAIRING_EXPIRED');
    assert.match(banner.textContent, /local connection expired/);
    assert.doesNotMatch(banner.textContent, /PRIVATE_PAIRING_TOKEN|connection was refused|authorization did not complete/);
    assert.equal(h.values.has('blackbox-agent-session'), false);
    assert.equal(h.elements.get('wallet-connect').disabled, true);
    assert.equal(h.elements.get('prepare-task').disabled, true);
    await h.click('wallet-connect'); assert.equal(enables, 1);
    assert.equal(h.calls.filter(call => call.path.endsWith('/walletConnect')).length, 1);
    assert.equal(h.calls.filter(call => /walletPrepare|walletRun|walletSign/.test(call.path)).length, 0);
  } finally { h.app.dispose(); }
});

test('successful wallet selection preserves an unrelated payment error', async () => {
  const address = '5'.repeat(48);
  const h = await harness({ prepareError: 'RECEIPT_BINDING_MISMATCH', injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }) },
  }, walletRequest: async (_action, body) => ({ connected: true, account: { address: body.address, source: body.source } }) });
  await h.submit('task-form'); const previous = h.elements.get('agent-message').textContent;
  await h.click('funding-wallet'); await h.click('wallet-connect');
  assert.equal(h.elements.get('agent-message').hidden, false); assert.equal(h.elements.get('agent-message').textContent, previous);
  assert.match(previous, /payment record did not match/); h.app.dispose();
});

test('a prepared session does not block wallet reconnection or resubmit that session', async () => {
  const address = '5'.repeat(48); let enables = 0;
  const enabled = async () => { enables++; return { accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }; };
  const h = await harness({ injectedWeb3: { talisman: { enable: enabled }, 'polkadot-js': { enable: enabled } },
    walletRequest: async (action, body) => {
      if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
      if (action === 'walletPrepare') return { ...baseRun, ...body, funding: 'wallet', approvalHash: 'a'.repeat(64), walletPlan: { agentAddress: address, callHex: '0x0102' } };
      assert.fail('No other wallet action');
    } });
  await h.click('funding-wallet'); h.elements.get('wallet-provider').value = 'talisman'; await h.click('wallet-connect');
  h.elements.get('wallet-model').value = model; h.elements.get('wallet-miner').value = '6'.repeat(48);
  h.elements.get('wallet-endpoint').value = 'https://miner.example'; h.elements.get('wallet-fee').value = '0.01';
  await h.submit('task-form');
  h.elements.get('wallet-provider').value = 'polkadot-js'; await h.elements.get('wallet-provider').listeners.change();
  await h.click('wallet-connect');
  assert.equal(enables, 2); assert.equal(h.calls.filter(item => item.path.endsWith('/walletConnect')).length, 2);
  assert.equal(h.elements.get('wallet-connect').textContent, 'Connected');
  assert.equal(h.calls.filter(item => /walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
});

test('wallet history uses truthful refusal labels and only fixed public error copy', async () => {
  const h = await harness({ initialRuns: [
    { ...baseRun, funding: 'wallet', status: 'REJECTED', errorCode: 'WALLET_FINALITY_STALE' },
    { ...baseRun, id: 'private-error', funding: 'wallet', status: 'REJECTED', errorCode: 'SECRET_TOKEN private-path' },
  ] });
  const rows = h.elements.get('history-list').children;
  assert.equal(rows[0].children[1].textContent, 'Wallet session refused');
  assert.match(rows[0].children[0].children[2].textContent, /WALLET_FINALITY_STALE:.*finalized head is stale/);
  assert.equal(rows[1].children[1].textContent, 'Wallet session refused');
  assert.doesNotMatch(rows[1].children[0].children[1].textContent, /SECRET_TOKEN|private-path/); h.app.dispose();
});

test('an idle connected wallet can explicitly switch to another installed provider', async () => {
  const address = '5'.repeat(48); let enables = 0;
  const enable = async () => { enables++; return { accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }; };
  const h = await harness({ injectedWeb3: { talisman: { enable }, 'polkadot-js': { enable } },
    walletRequest: async (action, body) => {
      assert.equal(action, 'walletConnect'); return { connected: true, account: { address: body.address, source: body.source } };
    } });
  await h.click('funding-wallet'); h.elements.get('wallet-provider').value = 'talisman'; await h.click('wallet-connect');
  assert.equal(h.elements.get('wallet-connect').disabled, true);
  h.elements.get('wallet-provider').value = 'polkadot-js'; await h.elements.get('wallet-provider').listeners.change();
  assert.equal(h.elements.get('wallet-connect').disabled, false); assert.equal(h.elements.get('wallet-connect').textContent, 'Connect wallet');
  await h.click('wallet-connect'); assert.equal(enables, 2);
  assert.equal(h.calls.filter(item => item.path.endsWith('/walletConnect')).at(-1).body.source, 'polkadot-js');
  assert.equal(h.elements.get('wallet-connect').textContent, 'Connected'); h.app.dispose();
});

test('null or absent daily cap has no reset time or invented infinite amount', async () => {
  for (const options of [{ dailyLimitFlop: null }, { omitDailyLimit: true }]) {
    const h = await harness(options); const note = h.elements.get('daily-budget-note').textContent;
    assert.equal(note, 'No local daily cap. Review and approve each run.');
    assert.doesNotMatch(note, /1 FLOP|UTC|reset|Infinity|NaN|null|undefined/i);
    h.elements.get('max-cost').value = '2'; await h.submit('task-form');
    assert.equal(h.calls.filter(item => item.path.endsWith('/prepare')).length, 1);
    assert.equal(h.elements.get('approval-actions').hidden, false);
    assert.equal(h.calls.filter(item => item.path.endsWith('/run')).length, 0); h.app.dispose();
  }
  const finite = await harness({ dailyLimitFlop: '3.5' });
  assert.equal(finite.elements.get('daily-budget-note').textContent, 'Daily total cap: 3.5 FLOP. Resets at 00:00 UTC.'); finite.app.dispose();
});

test('no daily cap still requires a positive finite per-run amount and truthful budget errors', async () => {
  const h = await harness();
  for (const amount of ['0', '-1', 'Infinity', 'NaN', '1.0000001']) {
    h.elements.get('max-cost').value = amount; await h.submit('task-form');
    assert.match(h.elements.get('task-feedback').textContent, /positive spending cap/);
    assert.equal(h.elements.get('approval-actions').hidden, true);
  }
  assert.equal(h.calls.filter(item => item.path.endsWith('/prepare') || item.path.endsWith('/run')).length, 0); h.app.dispose();
  for (const dailyLimitFlop of [null, '2']) {
    const refused = await harness({ dailyLimitFlop, prepareError: 'BUDGET_INVALID' }); await refused.submit('task-form');
    const copy = refused.elements.get('agent-message').textContent;
    assert.match(copy, /positive amount.*six decimal places/);
    if (dailyLimitFlop === null) assert.doesNotMatch(copy, /daily|UTC|Infinity/);
    else assert.match(copy, /configured daily cap of 2 FLOP/);
    refused.app.dispose();
  }
});

test('wallet minimum above one FLOP is reported without an invented daily restriction', async () => {
  const address = '5'.repeat(48);
  const h = await harness({ injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }) },
  }, walletRequest: async (action, body) => {
    if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
    if (action === 'walletPrepare') return new Response(JSON.stringify({ code: 'WALLET_ESCROW_TOO_LOW', minimumEscrowRaw: '1248759920605350000' }), { status: 409 });
    assert.fail('No other wallet action');
  } });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  h.elements.get('wallet-model').value = model; h.elements.get('wallet-miner').value = '6'.repeat(48);
  h.elements.get('wallet-endpoint').value = 'https://miner.example'; h.elements.get('wallet-fee').value = '0.01';
  await h.submit('task-form');
  const copy = h.elements.get('task-feedback').textContent;
  assert.match(copy, /at least 1\.24875992060535 FLOP.*Chain fees are extra/);
  assert.doesNotMatch(copy, /daily|cannot be used|Infinity/);
  assert.equal(h.elements.get('max-cost').value, '0.01');
  assert.equal(h.calls.filter(item => /walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
});

test('fee allowance refusal displays the exact safe estimate without changing the chosen allowance', async () => {
  const address = '5'.repeat(48);
  const h = await harness({ injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }) },
  }, walletRequest: async (action, body) => {
    if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
    if (action === 'walletPrepare') return new Response(JSON.stringify({ code: 'WALLET_FEE_ALLOWANCE_EXCEEDED',
      feeEstimateRaw: '12345678912345678', privateDiagnostic: 'PRIVATE_TOKEN local-secret-path' }), { status: 409 });
    assert.fail('No other wallet action');
  } });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  h.elements.get('wallet-model').value = model; h.elements.get('wallet-miner').value = '6'.repeat(48);
  h.elements.get('wallet-endpoint').value = 'https://miner.example'; h.elements.get('wallet-fee').value = '0.001';
  await h.submit('task-form');
  for (const id of ['agent-message', 'task-feedback', 'run-explanation']) {
    assert.equal(h.elements.get(id).hidden, false);
    assert.match(h.elements.get(id).textContent, /current estimated chain fee is 0\.012345678912345678 FLOP.*explicitly choose a fee allowance.*not changed.*not an on-chain fee cap/);
    assert.doesNotMatch(h.elements.get(id).textContent, /PRIVATE_TOKEN|local-secret-path/);
  }
  assert.equal(h.elements.get('wallet-fee').value, '0.001'); assert.equal(h.elements.get('max-cost').value, '0.01');
  assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.equal(h.calls.filter(item => /walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
});

test('fee estimates are ignored when malformed or attached to a different error code', async () => {
  const address = '5'.repeat(48);
  for (const [code, feeEstimateRaw] of [
    ['WALLET_FEE_ALLOWANCE_EXCEEDED', 'SECRET_TOKEN'],
    ['WALLET_FEE_ALLOWANCE_EXCEEDED', '12345678912345678912345678912345678912345'],
    ['WALLET_FEE_ALLOWANCE_EXCEEDED', 12345678912345678],
    ['WALLET_FEE_ALLOWANCE_EXCEEDED', '0'],
    ['WALLET_FEE_ALLOWANCE_EXCEEDED', '-1'],
    ['WALLET_FEE_ALLOWANCE_EXCEEDED', '01'],
    ['WALLET_FEE_ALLOWANCE_EXCEEDED', '1e18'],
    ['WALLET_MINER_NOT_READY', '12345678912345678'],
  ]) {
    const h = await harness({ injectedWeb3: {
      talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No signing') } }) },
    }, walletRequest: async (action, body) => {
      if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
      if (action === 'walletPrepare') return new Response(JSON.stringify({ code, feeEstimateRaw, message: 'PRIVATE_TOKEN' }), { status: 409 });
      assert.fail('No other wallet action');
    } });
    await h.click('funding-wallet'); await h.click('wallet-connect');
    h.elements.get('wallet-model').value = model; h.elements.get('wallet-miner').value = '6'.repeat(48);
    h.elements.get('wallet-endpoint').value = 'https://miner.example'; h.elements.get('wallet-fee').value = '0.001';
    await h.submit('task-form');
    for (const id of ['agent-message', 'task-feedback', 'run-explanation']) {
      const text = h.elements.get(id).textContent;
      assert.doesNotMatch(text, /current estimated chain fee is|0\.012345678912345678|SECRET_TOKEN|PRIVATE_TOKEN/);
      assert.match(text, code === 'WALLET_FEE_ALLOWANCE_EXCEEDED' ? /estimated chain fee exceeds your allowance/ : /miner endpoint is unreachable/);
    }
    assert.equal(h.elements.get('wallet-fee').value, '0.001');
    assert.equal(h.calls.filter(item => /walletRun|walletSign/.test(item.path)).length, 0); h.app.dispose();
  }
});

test('an interrupted miner request preserves the unknown payment and displays its retained safe cause', async () => {
  const interrupted = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', errorCode: 'MINER_REQUEST_ABORTED',
    walletPlan: { channelId: `0x${'a1'.repeat(32)}` }, journal: [{ kind: 'wallet-sign' }, { kind: 'chain-submit' }] };
  const h = await harness({ initialRuns: [interrupted], spendingFrozen: true });
  await h.elements.get('history-list').children[0].listeners.click();
  assert.equal(h.elements.get('run-status').textContent, 'Wallet outcome unknown');
  assert.match(h.elements.get('run-explanation').textContent, /miner request was interrupted.*payment may remain locked.*Check status only reads.*does not retry work or send a refund transaction/);
  assert.doesNotMatch(h.elements.get('run-explanation').textContent, /was refunded|payment finalized|No transaction was sent/);
  const facts = h.elements.get('record-facts').children.map(row => row.children.map(node => node.textContent).join(' ')).join(' ');
  assert.match(facts, /Stored error code MINER_REQUEST_ABORTED/);
  assert.match(facts, /Wallet signature requests 1.*Chain submission attempts 1.*Miner HTTP attempts 0/);
  assert.equal(h.elements.get('reconcile-run').hidden, false); assert.equal(h.elements.get('approval-actions').hidden, true);
  assert.equal(h.elements.get('prepare-task').disabled, false);
  assert.equal(interrupted.status, 'UNKNOWN'); assert.equal(h.calls.length, 1); h.app.dispose();
});

test('typed miner HTTP refusals show the exact safe phase and status while keeping the payment unknown', async () => {
  for (const [phase, label] of [['open', 'session opening'], ['turn', 'the inference turn'], ['ack', 'the acknowledgement'],
    ['checkpoint', 'the checkpoint'], ['close', 'session closing']]) {
    const refused = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', errorCode: 'WALLET_MINER_HTTP_REFUSED',
      minerPhase: phase, minerHttpStatus: 409, minerResponseBody: 'SENSITIVE_FIXTURE_VALUE',
      minerHeaders: { authorization: 'SENSITIVE_FIXTURE_VALUE' }, walletPlan: {},
      journal: [{ kind: 'wallet-sign' }, { kind: 'chain-submit' }, { kind: 'miner-post', path: `/session/${phase}` }] };
    const original = structuredClone(refused); const h = await harness({ initialRuns: [refused], spendingFrozen: true });
    await h.elements.get('history-list').children[0].listeners.click();
    assert.equal(h.elements.get('run-status').textContent, 'Wallet outcome unknown');
    assert.ok(h.elements.get('run-explanation').textContent.includes(`Miner refused ${label} (HTTP 409).`));
    const facts = h.elements.get('record-facts').children.map(row => row.children.map(node => node.textContent).join(' ')).join(' ');
    assert.ok(facts.includes(`Miner request phase ${label}`)); assert.match(facts, /Miner HTTP status 409/);
    assert.match(facts, /Wallet signature requests 1.*Chain submission attempts 1.*Miner HTTP attempts 1/);
    assert.doesNotMatch(h.elements.get('run-explanation').textContent + facts, /SENSITIVE_FIXTURE_VALUE|was refunded|Payment finalized/);
    assert.equal(h.elements.get('prepare-task').disabled, false); assert.equal(h.elements.get('approval-actions').hidden, true);
    assert.equal(h.elements.get('reconcile-run').hidden, false); assert.equal(h.calls.length, 1);
    assert.deepEqual(refused, original); h.app.dispose();
  }
});

test('malformed miner HTTP metadata and metadata attached to another code never appear as diagnostics', async () => {
  for (const changes of [
    { minerPhase: 'https://private.invalid/SENSITIVE_FIXTURE_VALUE' }, { minerPhase: 'constructor' },
    { minerHttpStatus: '409' }, { minerHttpStatus: 200 }, { minerHttpStatus: 399 }, { minerHttpStatus: 600 },
    { minerHttpStatus: { authorization: 'SENSITIVE_FIXTURE_VALUE' } }, { errorCode: 'MINER_REQUEST_ABORTED' },
    { errorCode: 'WALLET_MINER_OPEN_FAILED' },
  ]) {
    const refused = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', errorCode: 'WALLET_MINER_HTTP_REFUSED',
      minerPhase: 'open', minerHttpStatus: 409, walletPlan: {}, journal: [], ...changes };
    const h = await harness({ initialRuns: [refused] }); await h.elements.get('history-list').children[0].listeners.click();
    const facts = h.elements.get('record-facts').children.map(row => row.children.map(node => node.textContent).join(' ')).join(' ');
    assert.doesNotMatch(facts, /Miner request phase|Miner HTTP status/);
    assert.doesNotMatch(h.elements.get('run-explanation').textContent + facts, /SENSITIVE_FIXTURE_VALUE|https:\/\/private|\(HTTP 409\)/);
    assert.equal(refused.status, 'UNKNOWN'); assert.equal(h.calls.length, 1); h.app.dispose();
  }
});

test('unverified open responses and historical blocked recovery remain unresolved without inventing an HTTP cause', async () => {
  for (const [code, reason] of [['WALLET_MINER_OPEN_FAILED', /session-opening response could not be verified/],
    ['WALLET_AUTOMATIC_RECOVERY_REFUSED', /Automatic recovery was stopped.*original failure was not retained/]]) {
    const run = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', errorCode: code, walletPlan: {},
      journal: [{ kind: 'chain-submit' }, { kind: 'miner-post', path: '/session/open' }] };
    const h = await harness({ initialRuns: [run] }); await h.elements.get('history-list').children[0].listeners.click();
    assert.match(h.elements.get('run-explanation').textContent, reason);
    assert.doesNotMatch(h.elements.get('run-explanation').textContent, /\(HTTP|was refunded|Payment finalized|Nothing was sent/);
    assert.equal(h.elements.get('run-status').textContent, 'Wallet outcome unknown');
    assert.equal(h.elements.get('prepare-task').disabled, false); assert.equal(run.status, 'UNKNOWN');
    assert.equal(h.calls.length, 1); h.app.dispose();
  }
});

test('read-only wallet observations show the exact channel state and finalized block without resolving payment', async () => {
  const channelId = `0x${'b2'.repeat(32)}`;
  for (const [channelState, detail] of [
    ['PendingAck', /miner had not acknowledged this channel/],
    ['Open', /miner acknowledged this channel.*does not establish inference completion or finalized payment/],
    ['Closed', /closed channel alone does not establish settlement or a refund/],
    ['MISSING', /channel was not found.*does not establish settlement or a refund/],
  ]) {
    const run = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED',
      walletPlan: { channelId }, journal: [{ kind: 'wallet-sign' }, { kind: 'chain-submit' }],
      observation: { kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED', channelId, channelState,
        finalizedBlock: '478123', reason: 'EXACT_TERMINAL_EVENT_NOT_OBSERVED', privateDetail: 'SENSITIVE_FIXTURE_VALUE' } };
    const original = structuredClone(run); const h = await harness({ initialRuns: [run] });
    await h.elements.get('history-list').children[0].listeners.click();
    const explanation = h.elements.get('run-explanation').textContent;
    const facts = h.elements.get('record-facts').children.flatMap(row => row.children.map(node => node.textContent)).join(' ');
    assert.ok(explanation.includes(`At finalized block 478123, the observed channel state was ${channelState}.`));
    assert.match(explanation, detail); assert.ok(facts.includes(`Observed channel state ${channelState}`));
    assert.match(facts, /Observed finalized block 478123.*Observed history Exact terminal event not observed.*Finality Not verified/);
    assert.match(facts, /Wallet signature requests 1.*Chain submission attempts 1.*Miner HTTP attempts 0/);
    assert.doesNotMatch(explanation + facts, /SENSITIVE_FIXTURE_VALUE|was refunded|Exact finalized event matched/);
    assert.equal(h.elements.get('run-status').textContent, 'Wallet outcome unknown');
    assert.equal(h.elements.get('prepare-task').disabled, false); assert.equal(h.elements.get('reconcile-run').hidden, false);
    assert.equal(h.elements.get('approval-actions').hidden, true); assert.equal(h.calls.length, 1);
    assert.deepEqual(run, original); h.app.dispose();
  }
});

test('wallet observation diagnostics reject wrong channels and malformed states, blocks or evidence labels', async () => {
  const channelId = `0x${'c3'.repeat(32)}`;
  const observation = { kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED', channelId, channelState: 'PendingAck',
    finalizedBlock: '478124', reason: 'EXACT_TERMINAL_EVENT_NOT_OBSERVED' };
  for (const changes of [
    { channelId: `0x${'d4'.repeat(32)}` }, { channelId: 'SENSITIVE_FIXTURE_VALUE' },
    { channelState: 'https://private.invalid/SENSITIVE_FIXTURE_VALUE' }, { channelState: 'constructor' },
    { finalizedBlock: 478124 }, { finalizedBlock: '0478124' }, { finalizedBlock: '-1' },
    { finalizedBlock: '1e6' }, { finalizedBlock: '9'.repeat(21) },
    { finalizedBlock: { secret: 'SENSITIVE_FIXTURE_VALUE' } }, { kind: 'FINALIZED_EXACT' },
    { settlementVerification: 'FINALIZED_EXACT' }, { reason: 'SENSITIVE_FIXTURE_VALUE' },
  ]) {
    const run = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', walletPlan: { channelId },
      observation: { ...observation, ...changes } };
    const h = await harness({ initialRuns: [run] }); await h.elements.get('history-list').children[0].listeners.click();
    const facts = h.elements.get('record-facts').children.flatMap(row => row.children.map(node => node.textContent)).join(' ');
    assert.doesNotMatch(facts, /Observed channel state|Observed finalized block|Observed history/);
    assert.doesNotMatch(h.elements.get('run-explanation').textContent + facts, /SENSITIVE_FIXTURE_VALUE|https:\/\/private|At finalized block/);
    assert.equal(run.status, 'UNKNOWN'); assert.equal(h.calls.length, 1); h.app.dispose();
  }
});

test('wallet acknowledgement timeout names the unaccepted session and keeps missing terminal history unresolved', async () => {
  const channelId = `0x${'e5'.repeat(32)}`;
  const run = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', errorCode: 'WALLET_MINER_ACK_TIMEOUT',
    walletPlan: { channelId }, journal: [{ kind: 'wallet-sign' }, { kind: 'chain-submit' }],
    observation: { kind: 'UNKNOWN', settlementVerification: 'NOT_VERIFIED', channelId, channelState: 'PendingAck',
      finalizedBlock: '478125', reason: 'HISTORY_WINDOW_UNAVAILABLE' } };
  const h = await harness({ initialRuns: [run] }); await h.elements.get('history-list').children[0].listeners.click();
  assert.match(h.elements.get('run-explanation').textContent, /miner did not acknowledge.*before its deadline.*No inference request was sent.*no automatic refund was sent/);
  assert.match(h.elements.get('run-explanation').textContent, /At finalized block 478125.*PendingAck.*payment outcome remains unresolved/);
  const facts = h.elements.get('record-facts').children.flatMap(row => row.children.map(node => node.textContent)).join(' ');
  assert.match(facts, /Stored error code WALLET_MINER_ACK_TIMEOUT.*Observed history History window unavailable.*Finality Not verified/);
  assert.match(facts, /Wallet signature requests 1.*Chain submission attempts 1.*Miner HTTP attempts 0/);
  assert.equal(h.elements.get('run-status').textContent, 'Wallet outcome unknown');
  assert.equal(h.elements.get('prepare-task').disabled, false); assert.equal(run.status, 'UNKNOWN');
  assert.equal(h.calls.length, 1); h.app.dispose();
});

test('old wallet history does not block connection or a large independently reviewed amount', async () => {
  const address = '5'.repeat(48); const old = { ...baseRun, id: 'old-wallet-run', funding: 'wallet', status: 'UNKNOWN' };
  const h = await harness({ initialRuns: [old], spendingFrozen: true, injectedWeb3: {
    talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('Review never signs') } }) },
  }, walletRequest: async (action, body) => {
    if (action === 'walletConnect') return { connected: true, account: { address, source: body.source } };
    if (action === 'walletPrepare') return { ...baseRun, ...body, id: 'new-wallet-run', funding: 'wallet' };
    assert.fail('Review never executes work');
  } });
  await h.click('funding-wallet'); await h.click('wallet-connect');
  h.elements.get('wallet-model').value = model; h.elements.get('max-cost').value = '1000000';
  await h.submit('task-form');
  assert.equal(h.calls.filter(item => item.path.endsWith('/walletConnect')).length, 1);
  assert.equal(h.calls.find(item => item.path.endsWith('/walletPrepare')).body.maxCostFlop, '1000000');
  assert.equal(h.elements.get('approval-actions').hidden, false); assert.equal(old.status, 'UNKNOWN');
  assert.doesNotMatch(h.elements.get('connection-copy').textContent, /paused|blocked/); h.app.dispose();
});

test('verified wallet output remains visible while payment is unknown and visibility notifications are counted separately', async () => {
  const run = { ...baseRun, funding: 'wallet', status: 'UNKNOWN', output: '<b>A verified answer</b>', receiptStatus: 'verified',
    errorCode: 'MINER_REQUEST_TIMEOUT', settlementVerification: 'NOT_VERIFIED', walletPlan: {},
    journal: [{ kind: 'wallet-sign' }, { kind: 'chain-submit' }, { kind: 'miner-post', path: '/session/open' },
      { kind: 'miner-post', path: '/session/open' }, { kind: 'miner-post', path: '/session/turn' }] };
  const h = await harness({ initialRuns: [run] });
  try {
    await h.elements.get('history-list').children[0].listeners.click();
    assert.equal(h.elements.get('run-output').hidden, false);
    assert.equal(h.elements.get('output-text').textContent, run.output);
    assert.equal(h.elements.get('output-text').children.length, 0);
    assert.equal(h.elements.get('run-status').textContent, 'Response saved · payment unknown');
    assert.match(h.elements.get('run-explanation').textContent, /verified and saved.*Payment finality is still unconfirmed/);
    assert.match(h.elements.get('run-explanation').textContent, /did not finish its HTTP response/);
    assert.match(h.elements.get('run-explanation').textContent, /opening notification was checked again 1 time/);
    const facts = h.elements.get('record-facts').children.flatMap(row => row.children.map(node => node.textContent)).join(' ');
    assert.match(facts, /Automatic task restarts 0 Open visibility waits 1.*Wallet signature requests 1.*Chain submission attempts 1.*Miner HTTP attempts 3/);
    assert.equal(h.calls.length, 1);
    assert.equal(run.settlementVerification, 'NOT_VERIFIED');
  } finally { h.app.dispose(); }
});

test('wallet account-read errors retain their cause instead of appearing as extension rejection', async () => {
  const address = '5'.repeat(48);
  for (const [code, expected] of [['WALLET_NETWORK_UNAVAILABLE', /account or balance read is unavailable/], ['WALLET_READ_TIMEOUT', /required read timed out/]]) {
    const h = await harness({ injectedWeb3: {
      talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('Connecting never signs') } }) },
    }, walletRequest: async () => new Response(JSON.stringify({ code, message: 'PRIVATE_RPC_PATH' }), { status: 409 }) });
    await h.click('funding-wallet'); await h.click('wallet-connect');
    assert.match(h.elements.get('agent-message').textContent, expected);
    assert.doesNotMatch(h.elements.get('agent-message').textContent, /connection was refused|PRIVATE_RPC/);
    assert.equal(h.elements.get('wallet-connect').disabled, false); h.app.dispose();
  }
});

test('miner probe failures explain the pre-escrow outcome without exposing diagnostics or starting a payment', async () => {
  const address = '5'.repeat(48);
  for (const [code, expected] of [['WALLET_MINER_PROBE_TIMEOUT', /timed out|deadline|time limit/i],
    ['WALLET_MINER_PROBE_UNAVAILABLE', /connection|connect|unavailable|reach/i]]) {
    const h = await harness({ credentialConfigured: false, injectedWeb3: {
      talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] },
        signer: { signPayload: async () => assert.fail('Probe failures never sign') } }) },
    }, walletRequest: async (action, body) => {
      if (action === 'walletConnect') return { connected: true, account: { address, source: body.source } };
      assert.equal(action, 'walletPrepare');
      return new Response(JSON.stringify({ code, message: 'PRIVATE_PROBE_TOKEN /private/network/path' }), { status: 409 });
    } });
    try {
      await h.click('funding-wallet'); await h.click('wallet-connect');
      h.elements.get('wallet-miner').value = '6'.repeat(48); h.elements.get('wallet-endpoint').value = 'https://miner.example';
      h.elements.get('wallet-model').value = model; h.elements.get('wallet-fee').value = '0.01';
      await h.submit('task-form');
      const banner = h.elements.get('agent-message'); const explanation = h.elements.get('run-explanation').textContent;
      assert.equal(banner.dataset.errorCode, code); assert.match(banner.textContent, expected);
      assert.match(banner.textContent, /no escrow|before.*escrow/i);
      assert.match(banner.textContent, /no.*sign|sign.*not/i);
      assert.equal(explanation, banner.textContent);
      assert.doesNotMatch(explanation, /PRIVATE_PROBE_TOKEN|private\/network\/path/);
      assert.equal(h.elements.get('result-title').textContent, 'Review needs attention.');
      assert.equal(h.elements.get('approval-actions').hidden, true);
      assert.equal(h.calls.filter(call => call.path.endsWith('/walletPrepare')).length, 1);
      assert.equal(h.calls.filter(call => /walletRun|walletSign/.test(call.path)).length, 0);
    } finally { h.app.dispose(); }
  }
});

test('background wallet progress leaves a new review and the selected run in view', async () => {
  const realSet = globalThis.setTimeout; const realClear = globalThis.clearTimeout; const frames = new Map(); let timerId = 0;
  globalThis.setTimeout = (fn, ms, ...args) => { if (ms !== 1000) return realSet(fn, ms, ...args); const id = { fixture: ++timerId }; frames.set(id, fn); return id; };
  globalThis.clearTimeout = id => { if (!frames.delete(id)) realClear(id); };
  const address = '5'.repeat(48); let release; let prepared = 0;
  const one = { ...baseRun, id: 'first-run', funding: 'wallet', approvalHash: 'a'.repeat(64), walletPlan: { agentAddress: address, callHex: '0x0102' } };
  const two = { ...one, id: 'second-run', approvalHash: 'b'.repeat(64), walletPlan: { agentAddress: address, callHex: '0x0304' } };
  let h;
  try {
    h = await harness({ injectedWeb3: { talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] }, signer: { signPayload: async () => assert.fail('No pending signatures') } }) } },
      walletRequest: async (action, body) => {
        if (action === 'walletConnect') return { connected: true, account: { address, source: body.source } };
        if (action === 'walletPrepare') {
          if (++prepared === 1) return one;
          return prepared === 2 ? new Promise(resolve => { release = resolve; })
            : new Response(JSON.stringify({ code: 'WALLET_MINER_NOT_READY' }), { status: 409 });
        }
        if (action === 'walletRun' || action === 'walletProgress') return { ...(body.id === one.id ? one : two), status: 'WALLET_RUNNING' };
        assert.fail(`Unexpected ${action}`);
      } });
    const tickOld = async () => { const [id, fn] = frames.entries().next().value; frames.delete(id); await fn(); };
    await h.click('funding-wallet'); await h.click('wallet-connect'); h.elements.get('wallet-model').value = model;
    await h.submit('task-form'); await h.click('confirm-run');
    const preparing = h.submit('task-form'); await tickOld();
    assert.equal(h.elements.get('result-title').textContent, 'Checking your review.');
    release(two); await preparing; await tickOld();
    assert.equal(h.elements.get('result-title').textContent, 'One final check.'); assert.equal(h.elements.get('approval-actions').hidden, false);
    await h.click('confirm-run'); await tickOld();
    const facts = h.elements.get('record-facts').children.flatMap(row => row.children.map(node => node.textContent)).join(' ');
    assert.match(facts, /second-run/); assert.doesNotMatch(facts, /first-run/);
    assert.equal(h.calls.filter(item => item.path.endsWith('/walletRun')).length, 2);
    await h.submit('task-form'); await tickOld();
    assert.equal(h.elements.get('result-title').textContent, 'Review needs attention.');
    assert.match(h.elements.get('run-explanation').textContent, /miner endpoint is unreachable/);
  } finally { h?.app.dispose(); globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
});
