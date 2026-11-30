import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWalletController, WALLET_TESTNET_GENESIS } from '../agent-wallet.js';

const address = '5'.repeat(48); const otherAddress = '6'.repeat(48); const signature = `0x${'ab'.repeat(65)}`;
const original = () => ({ id: 'agent-wallet-fixture', status: 'PREPARED', approvalHash: 'a'.repeat(64),
  walletPlan: { agentAddress: address, callHex: '0x01020304' } });
const pendingFor = run => ({ id: run.id, requestId: 'signature-fixture-1', approvalHash: run.approvalHash,
  payload: { address, genesisHash: WALLET_TESTNET_GENESIS, method: run.walletPlan.callHex, nonce: '0x01',
    blockHash: `0x${'b'.repeat(64)}`, blockNumber: '0x01', era: '0x4500', signedExtensions: [], specVersion: '0x0f7928',
    transactionVersion: '0x01', version: 4, tip: '0x00' } });

async function harness({ rows = [{ address, name: 'Test account', seed: 'must never be returned' }], sources = ['polkadot-js'],
  mutatePending, mutateProgress, signResult, signWait, progressError, terminal = false, normalizedAddress } = {}) {
  const calls = []; const events = []; const errors = []; const signatures = []; const frames = new Map(); let next = 0; let accountRows = rows;
  let record = original(); let pending;
  const injectedWeb3 = Object.fromEntries(sources.map(source => [source, { enable: async name => {
    assert.equal(name, 'TCLK BLACKBOX — FLOP Testnet');
    return { accounts: { get: async () => accountRows }, signer: { signPayload: async payload => {
      signatures.push(payload); if (signWait) return signWait(payload); return signResult ?? { id: 1, signature };
    }, signRaw: () => { throw new Error('signRaw must never be used'); } } };
  } }]));
  const request = async (action, body) => {
    calls.push({ action, body: structuredClone(body) });
    if (action === 'walletConnect') return { connected: true, account: { address: normalizedAddress ?? body.address, source: body.source, freeRaw: '2000000000000000000' } };
    if (action === 'walletPrepare') return record;
    if (action === 'walletRun') { record = { ...record, status: terminal ? 'COMPLETE' : 'WALLET_SIGNING' }; return record; }
    if (action === 'walletProgress') {
      if (progressError) throw new Error('private fixture secret');
      pending = pendingFor(record); mutatePending?.(pending);
      const value = { ...record, pendingSignature: pending }; mutateProgress?.(value); return value;
    }
    if (action === 'walletSign') return { accepted: true };
    if (action === 'walletCancel') return { ...record, status: 'CANCELED' };
    if (action === 'walletReconcile') return { ...record, status: 'UNKNOWN' };
    if (action === 'walletDisconnect') return { connected: false };
    throw new Error('unexpected fixture request');
  };
  const controller = createWalletController({ injectedWeb3, request, onChange: event => events.push(event), onError: error => errors.push(error),
    setTimer: (fn, delay) => { assert.equal(delay, 1000); frames.set(++next, fn); return next; }, clearTimer: id => frames.delete(id) });
  const tick = async () => { const [id, fn] = [...frames][0] ?? []; assert.ok(fn, 'a poll is scheduled'); frames.delete(id); await fn(); };
  return { controller, calls, events, errors, signatures, frames, tick, record: () => record,
    changeAccounts: value => { accountRows = value; }, pending: () => pending };
}

test('wallet connect reads only public accounts and never starts a run or signature', async () => {
  const h = await harness();
  assert.deepEqual(h.controller.view().providers, [{ id: 'polkadot-js', name: 'polkadot-js' }]);
  await h.controller.connect('polkadot-js');
  assert.equal(h.controller.view().address, address); assert.equal(h.signatures.length, 0); assert.equal(h.frames.size, 0);
  assert.deepEqual(h.calls.map(item => item.action), ['walletConnect']);
  assert.doesNotMatch(JSON.stringify(h.controller.view()), /seed|must never/);
  h.controller.dispose();
});

test('multiple wallet providers or accounts require explicit selection and wrong networks are excluded', async () => {
  const h = await harness({ sources: ['polkadot-js', 'talisman'], rows: [{ address }, { address: otherAddress },
    { address: '7'.repeat(48), genesisHash: '0xwrong' }, { address: '0xnot-ss58' }] });
  await assert.rejects(() => h.controller.connect(), { code: 'WALLET_PROVIDER_REQUIRED' });
  await h.controller.connect('talisman');
  assert.equal(h.controller.view().address, null); assert.equal(h.controller.view().accounts.length, 2); assert.equal(h.calls.length, 0);
  await assert.rejects(() => h.controller.select('8'.repeat(48)), { code: 'WALLET_ACCOUNT_REQUIRED' });
  await h.controller.select(otherAddress); assert.equal(h.controller.view().address, otherAddress);
  h.controller.dispose();
});

test('prepare is signature-free; explicit run signs the exact Testnet call once per request', async () => {
  const h = await harness(); await h.controller.connect('polkadot-js');
  const run = await h.controller.prepare({ requestId: 'fixture', task: 'custom', input: 'Fixture input' });
  assert.equal(h.signatures.length, 0); assert.equal(h.frames.size, 0);
  await h.controller.run(run); assert.equal(h.signatures.length, 0);
  await assert.rejects(() => h.controller.run(run), { code: 'RUN_ALREADY_ATTEMPTED' });
  await h.tick(); await h.tick();
  assert.equal(h.signatures.length, 1);
  assert.deepEqual(h.signatures[0], pendingFor(h.record()).payload);
  assert.deepEqual(h.calls.filter(item => item.action === 'walletSign'), [{ action: 'walletSign',
    body: { id: run.id, requestId: 'signature-fixture-1', signature } }]);
  assert.equal(h.calls.filter(item => item.action === 'walletRun').length, 1);
  assert.equal(h.controller.view().active.pendingSignature, undefined);
  h.controller.dispose();
});

test('every security-critical payload mismatch refuses extension signing and rejects the pending request', async t => {
  for (const [name, change] of [
    ['address', value => { value.payload.address = otherAddress; }],
    ['genesis', value => { value.payload.genesisHash = `0x${'0'.repeat(64)}`; }],
    ['call', value => { value.payload.method = '0x0102ffff'; }],
    ['approval hash', value => { value.approvalHash = 'b'.repeat(64); }],
    ['raw data', value => { value.payload.data = '0x0102'; }],
    ['signed transaction request', value => { value.payload.withSignedTransaction = true; }],
    ['hidden tip', value => { value.payload.tip = '0x01'; }],
    ['immortal transaction', value => { value.payload.era = '0x00'; }],
  ]) await t.test(name, async () => {
    const h = await harness({ mutatePending: change }); await h.controller.connect('polkadot-js'); await h.controller.run(original()); await h.tick();
    assert.equal(h.signatures.length, 0); assert.equal(h.frames.size, 0);
    assert.equal(h.calls.filter(item => item.action === 'walletSign')[0].body.rejected, true);
    assert.equal(h.errors.at(-1).code, 'WALLET_PAYLOAD_CHANGED'); h.controller.dispose();
  });
});

test('changed approved plan or repeated request payload never authorizes a new signature', async () => {
  let calls = 0;
  const h = await harness({ mutatePending: value => { if (++calls > 1) value.payload.nonce = '0x02'; } });
  await h.controller.connect('polkadot-js'); await h.controller.run(original()); await h.tick(); await h.tick();
  assert.equal(h.signatures.length, 1); assert.equal(h.errors.at(-1).code, 'WALLET_PAYLOAD_CHANGED');
  assert.equal(h.calls.filter(item => item.action === 'walletSign').at(-1).body.rejected, true); h.controller.dispose();
  const altered = await harness({ mutateProgress: value => { value.walletPlan = { ...value.walletPlan, callHex: '0x0102ffff' }; } });
  await altered.controller.connect('polkadot-js'); await altered.controller.run(original()); await altered.tick();
  assert.equal(altered.signatures.length, 0); assert.equal(altered.frames.size, 0); altered.controller.dispose();
});

test('account removal before approval refuses signing without allocating any replacement', async () => {
  const h = await harness(); await h.controller.connect('polkadot-js'); await h.controller.run(original());
  h.changeAccounts([]); await h.tick();
  assert.equal(h.signatures.length, 0); assert.equal(h.errors.at(-1).code, 'WALLET_ACCOUNT_CHANGED');
  assert.equal(h.calls.filter(item => item.action === 'walletSign').at(-1).body.rejected, true);
  assert.equal(h.calls.filter(item => item.action === 'walletRun').length, 1); h.controller.dispose();
});

test('a second signature request identity for the same run is refused rather than signed again', async () => {
  let requests = 0;
  const h = await harness({ mutatePending: value => { if (++requests > 1) value.requestId = 'signature-fixture-2'; } });
  await h.controller.connect('polkadot-js'); await h.controller.run(original()); await h.tick(); await h.tick();
  assert.equal(h.signatures.length, 1); assert.equal(h.errors.at(-1).code, 'WALLET_SECOND_SIGNATURE_REFUSED');
  assert.deepEqual(h.calls.filter(item => item.action === 'walletSign').at(-1).body,
    { id: original().id, requestId: 'signature-fixture-2', rejected: true });
  assert.equal(h.frames.size, 0); h.controller.dispose();
});

test('canonical server address stays bound to the explicitly selected injected account', async () => {
  const h = await harness({ normalizedAddress: address, rows: [{ address: otherAddress }] });
  await h.controller.connect('polkadot-js');
  assert.equal(h.controller.view().address, address);
  assert.equal(h.controller.view().selectedAddress, otherAddress);
  assert.equal(h.calls[0].body.address, otherAddress);
  await h.controller.run(original()); await h.tick();
  assert.equal(h.signatures.length, 1); assert.equal(h.signatures[0].address, address);
  h.changeAccounts([{ address }]); await h.tick();
  assert.equal(h.signatures.length, 1); h.controller.dispose();
});

test('a typed ECDSA signature with its multisignature tag is forwarded without truncation', async () => {
  const typed = `0x02${'ab'.repeat(65)}`;
  const h = await harness({ signResult: { id: 1, signature: typed } });
  await h.controller.connect('polkadot-js'); await h.controller.run(original()); await h.tick();
  assert.equal(h.signatures.length, 1);
  assert.equal(h.calls.filter(item => item.action === 'walletSign').at(-1).body.signature, typed);
  assert.equal(h.errors.length, 0); h.controller.dispose();
});

test('wallet rejection and invalid or returned signed-transaction responses never submit a signature', async t => {
  for (const [name, options] of [
    ['user rejection', { signWait: () => { throw new Error('private fixture rejection'); } }],
    ['bad signature', { signResult: { signature: '0xdeadbeef' } }],
    ['signed transaction', { signResult: { signature, signedTransaction: '0x0102' } }],
  ]) await t.test(name, async () => {
    const h = await harness(options); await h.controller.connect('polkadot-js'); await h.controller.run(original()); await h.tick();
    assert.equal(h.signatures.length, 1); assert.equal(h.frames.size, 0);
    assert.equal(h.calls.filter(item => item.action === 'walletSign').at(-1).body.rejected, true);
    assert.doesNotMatch(h.errors.at(-1).message, /private/); h.controller.dispose();
  });
});

test('disconnect during wallet popup stops polling and discards the returning signature without cancel or retry', async () => {
  let resolve;
  const h = await harness({ signWait: () => new Promise(accept => { resolve = accept; }) });
  await h.controller.connect('polkadot-js'); await h.controller.run(original());
  const ticking = h.tick();
  while (!resolve) await Promise.resolve();
  await h.controller.disconnect(); resolve({ signature }); await ticking;
  assert.equal(h.frames.size, 0); assert.equal(h.controller.view().connected, false);
  assert.equal(h.calls.filter(item => item.action === 'walletSign').at(-1).body.rejected, true);
  assert.equal(h.calls.filter(item => item.action === 'walletCancel').length, 0);
  assert.equal(h.calls.filter(item => item.action === 'walletRun').length, 1); h.controller.dispose();
});

test('revoking the selected extension account during its popup discards the signature', async () => {
  let resolve;
  const h = await harness({ signWait: () => new Promise(accept => { resolve = accept; }) });
  await h.controller.connect('polkadot-js'); await h.controller.run(original());
  const ticking = h.tick();
  while (!resolve) await Promise.resolve();
  h.changeAccounts([{ address: otherAddress }]); resolve({ signature }); await ticking;
  assert.equal(h.frames.size, 0); assert.equal(h.signatures.length, 1);
  assert.equal(h.errors.at(-1).code, 'WALLET_ACCOUNT_CHANGED');
  assert.deepEqual(h.calls.filter(item => item.action === 'walletSign').at(-1).body,
    { id: original().id, requestId: 'signature-fixture-1', rejected: true });
  assert.equal(h.calls.filter(item => item.action === 'walletRun').length, 1); h.controller.dispose();
});

test('progress failures stop polling, terminal runs do not poll, and reconciliation never resumes signing', async () => {
  const h = await harness({ progressError: true }); await h.controller.connect('polkadot-js'); await h.controller.run(original()); await h.tick();
  assert.equal(h.frames.size, 0); assert.equal(h.errors.at(-1).code, 'WALLET_PROGRESS_UNAVAILABLE');
  await h.controller.reconcile(original()); assert.equal(h.signatures.length, 0); assert.equal(h.frames.size, 0); h.controller.dispose();
  const terminal = await harness({ terminal: true }); await terminal.controller.connect('polkadot-js'); await terminal.controller.run(original());
  assert.equal(terminal.frames.size, 0); terminal.controller.dispose();
});

test('the wait deadline stops all further progress reads and signatures after twenty-two minutes', async () => {
  const clock = Date.now; let tick = clock(); Date.now = () => tick;
  const h = await harness();
  try {
    await h.controller.connect('polkadot-js'); await h.controller.run(original()); tick += 22 * 60 * 1000;
    await h.tick();
    assert.equal(h.frames.size, 0); assert.equal(h.signatures.length, 0);
    assert.equal(h.calls.filter(item => item.action === 'walletProgress').length, 0);
    assert.equal(h.errors.at(-1).code, 'WALLET_WAIT_LIMIT');
  } finally { Date.now = clock; h.controller.dispose(); }
});
