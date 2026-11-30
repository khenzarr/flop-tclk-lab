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
  mutatePending, mutateProgress, signResult, signWait, progressError, terminal = false, normalizedAddress, connectError } = {}) {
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
    if (action === 'walletConnect') {
      if (connectError) throw connectError;
      return { connected: true, account: { address: normalizedAddress ?? body.address, source: body.source, freeRaw: '2000000000000000000' } };
    }
    if (action === 'walletPrepare') return record;
    if (action === 'walletRun') { record = { ...record, status: terminal ? 'COMPLETE' : 'WALLET_SIGNING' }; return record; }
    if (action === 'walletProgress') {
      if (progressError) throw new Error('private fixture secret');
      pending = pendingFor(record); mutatePending?.(pending);
      const value = { ...record, pendingSignature: pending }; mutateProgress?.(value); return value;
    }
    if (action === 'walletSign') return { accepted: true };
    if (action === 'walletCancel') return { ...record, status: 'CANCELED' };
    if (action === 'stop') return { ...record, status: 'UNKNOWN', output: 'Verified fixture reply retained.', receiptStatus: 'verified' };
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

test('late or replaced wallet registries are discovered without changing a provider during explicit connection', async () => {
  let registry; let release; let originalEnables = 0; let replacementEnables = 0;
  let originalReads = 0; let replacementReads = 0;
  const calls = [];
  const originalProvider = { enable: async function () {
    assert.equal(this, originalProvider); originalEnables++;
    return new Promise(resolve => { release = () => resolve({ accounts: { get: async () => {
      originalReads++; return [{ address }];
    } }, signer: { signPayload: async () => assert.fail('Discovery never signs') } }); });
  } };
  const replacementProvider = { enable: async () => {
    replacementEnables++;
    return { accounts: { get: async () => { replacementReads++; return [{ address: otherAddress }]; } },
      signer: { signPayload: async () => assert.fail('Discovery never signs') } };
  } };
  const controller = createWalletController({ injectedWeb3: () => registry,
    request: async (action, body) => {
      calls.push({ action, body }); assert.equal(action, 'walletConnect');
      return { connected: true, account: { address: body.address, source: body.source } };
    }, setTimer: () => assert.fail('Discovery never starts polling') });
  try {
    assert.deepEqual(controller.view().providers, []);
    await assert.rejects(controller.connect('talisman'), { code: 'WALLET_EXTENSION_REQUIRED' });
    assert.equal(calls.length, 0);
    registry = { talisman: originalProvider };
    assert.deepEqual(controller.view().providers, [{ id: 'talisman', name: 'talisman' }]);
    assert.equal(originalEnables, 0); assert.equal(calls.length, 0);
    const connecting = controller.connect('talisman');
    registry = { talisman: replacementProvider }; release(); await connecting;
    assert.equal(originalEnables, 1); assert.equal(originalReads, 1);
    assert.equal(replacementEnables, 0); assert.equal(replacementReads, 0);
    assert.equal(controller.view().address, address); assert.equal(calls.length, 1);
    await controller.connect('talisman');
    assert.equal(replacementEnables, 1); assert.equal(replacementReads, 1);
    assert.equal(controller.view().address, otherAddress); assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.action === 'walletConnect'));
  } finally { release?.(); controller.dispose(); }
});

test('Talisman site permission failures stay explicit after enable resolves and do not expose the rejected URL', async () => {
  for (const [message, code] of [
    ['Site http://127.0.0.1:8787/private-fixture has not been authorised for Talisman yet', 'WALLET_SITE_NOT_AUTHORIZED'],
    ['No Talisman wallet accounts are authorised to connect to http://127.0.0.1:8787/private-fixture', 'WALLET_ACCOUNTS_NOT_SHARED'],
  ]) {
    const errors = []; let requests = 0;
    const controller = createWalletController({ injectedWeb3: { talisman: { enable: async () => ({
      accounts: { get: async () => { throw new Error(message); } },
      signer: { signPayload: () => assert.fail('Site authorization never signs') },
    }) } }, request: () => { requests++; assert.fail('No shared account was available'); }, onError: error => errors.push(error) });
    try {
      await assert.rejects(controller.connect('talisman'), { code });
      assert.equal(requests, 0); assert.equal(controller.view().connected, false);
      assert.equal(errors.at(-1).code, code);
      assert.doesNotMatch(errors.at(-1).message, /private-fixture|http:/);
    } finally { controller.dispose(); }
  }
});

test('known account-read failures survive wallet connection without exposing private diagnostics', async () => {
  for (const code of ['WALLET_NETWORK_UNAVAILABLE', 'WALLET_READ_TIMEOUT', 'WALLET_RUNTIME_UNSUPPORTED', 'WALLET_BUSY',
    'PAIRING_EXPIRED', 'AGENT_SESSION_REQUIRED', 'AGENT_RESPONSE_INVALID', 'PRIVATE_UNKNOWN_CODE']) {
    const h = await harness({ connectError: Object.assign(new Error('PRIVATE_RPC_TOKEN /private/path'), { code }) });
    try {
      const expected = code === 'PRIVATE_UNKNOWN_CODE' ? 'WALLET_ACCOUNT_READ_UNAVAILABLE' : code;
      await assert.rejects(h.controller.connect('polkadot-js'), { code: expected });
      assert.equal(h.errors.at(-1).code, expected); assert.doesNotMatch(h.errors.at(-1).message, /PRIVATE_|private\/path/);
      assert.equal(h.controller.view().connected, false); assert.equal(h.controller.view().account, null);
      assert.equal(h.signatures.length, 0); assert.equal(h.frames.size, 0);
      assert.deepEqual(h.calls.map(item => item.action), ['walletConnect']);
    } finally { h.controller.dispose(); }
  }
});

test('wallet connection identifies the failed stage without leaking extension details or starting work', async () => {
  const sentinel = 'PRIVATE_EXTENSION_TOKEN /private/wallet/path';
  for (const [stage, expected] of [
    ['authorize', 'WALLET_AUTHORIZATION_UNAVAILABLE'],
    ['accounts', 'WALLET_ACCOUNTS_UNAVAILABLE'],
    ['malformed-accounts', 'WALLET_ACCOUNTS_UNAVAILABLE'],
    ['empty-accounts', 'WALLET_ACCOUNT_REQUIRED'],
    ['invalid-accounts', 'WALLET_ACCOUNT_REQUIRED'],
    ['account-read', 'WALLET_ACCOUNT_READ_UNAVAILABLE'],
  ]) {
    let repaired = false; let signatures = 0;
    const calls = []; const events = []; const errors = [];
    const controller = createWalletController({
      injectedWeb3: { talisman: { enable: async () => {
        if (!repaired && stage === 'authorize') throw new Error(sentinel);
        return { accounts: { get: async () => {
          if (!repaired && stage === 'accounts') throw new Error(sentinel);
          if (!repaired && stage === 'malformed-accounts') return { privateValue: sentinel };
          if (!repaired && stage === 'empty-accounts') return [];
          if (!repaired && stage === 'invalid-accounts') return [{ address: '0xnot-a-native-account', name: sentinel }];
          return [{ address, name: 'Public fixture account' }];
        } }, signer: { signPayload: async () => { signatures++; assert.fail('Connecting must never sign'); } } };
      } } },
      request: async (action, body) => {
        calls.push({ action, body }); assert.equal(action, 'walletConnect');
        if (!repaired && stage === 'account-read') throw new TypeError(sentinel);
        return { connected: true, account: { address: body.address, source: body.source } };
      },
      onChange: event => events.push(event), onError: error => errors.push(error),
      setTimer: () => assert.fail('Connecting must not schedule a run'),
    });
    try {
      await assert.rejects(controller.connect('talisman'), { code: expected });
      assert.equal(errors.at(-1).code, expected);
      assert.doesNotMatch(JSON.stringify({ errors: errors.map(error => ({ code: error.code, message: error.message })), events }), /PRIVATE_EXTENSION_TOKEN|private\/wallet\/path/);
      assert.equal(controller.view().connected, false); assert.equal(controller.view().account, null);
      assert.deepEqual(controller.view().accounts, []); assert.equal(controller.view().active, null);
      assert.equal(calls.length, stage === 'account-read' ? 1 : 0);
      assert.equal(signatures, 0);
      await assert.rejects(controller.prepare({}), { code: 'WALLET_ACCOUNT_REQUIRED' });
      await assert.rejects(controller.run(original()), { code: 'WALLET_ACCOUNT_REQUIRED' });
      assert.equal(calls.length, stage === 'account-read' ? 1 : 0);
      repaired = true;
      await controller.connect('talisman');
      assert.equal(controller.view().address, address);
      assert.equal(calls.length, stage === 'account-read' ? 2 : 1);
      assert.ok(calls.every(call => call.action === 'walletConnect'));
      assert.equal(signatures, 0);
    } finally { controller.dispose(); }
  }
});

test('independent wallet runs keep separate watches and serialize only their extension popups', async () => {
  const calls = []; const errors = []; const signatures = []; const frames = new Map(); let timerId = 0;
  const first = { ...original(), id: 'agent-independent-first', approvalHash: 'c'.repeat(64),
    walletPlan: { agentAddress: address, callHex: '0x01020305' } };
  const second = { ...original(), id: 'agent-independent-second', approvalHash: 'd'.repeat(64),
    walletPlan: { agentAddress: address, callHex: '0x01020306' } };
  const records = new Map([first, second].map(run => [run.id, structuredClone(run)]));
  const deferred = () => { let resolve; const promise = new Promise(accept => { resolve = accept; }); return { promise, resolve }; };
  const firstEntered = deferred(); const secondEntered = deferred(); const releaseFirst = deferred(); const releaseSecond = deferred();
  let openPopups = 0; let maxPopups = 0;
  const injectedWeb3 = { talisman: { enable: async () => ({ accounts: { get: async () => [{ address }] },
    signer: { signPayload: async payload => {
      signatures.push(structuredClone(payload)); openPopups++; maxPopups = Math.max(maxPopups, openPopups);
      try {
        if (payload.method === first.walletPlan.callHex) { firstEntered.resolve(); await releaseFirst.promise; }
        else { assert.equal(payload.method, second.walletPlan.callHex); secondEntered.resolve(); await releaseSecond.promise; }
        return { signature };
      } finally { openPopups--; }
    } } }) } };
  const controller = createWalletController({ injectedWeb3, onError: error => errors.push(error),
    setTimer: (fn, delay) => { assert.equal(delay, 1000); frames.set(++timerId, fn); return timerId; }, clearTimer: id => frames.delete(id),
    request: async (action, body) => {
      calls.push({ action, body: structuredClone(body) });
      if (action === 'walletConnect') return { connected: true, account: { address: body.address, source: body.source } };
      const record = records.get(body.id); assert.ok(record, 'each request belongs to an existing independent run');
      if (action === 'walletRun') { record.status = 'WALLET_SIGNING'; return structuredClone(record); }
      if (action === 'walletProgress') {
        if (record.status !== 'WALLET_SIGNING') return structuredClone(record);
        const pending = { ...pendingFor(record), requestId: `signature-${record.id}` };
        pending.payload.nonce = record.id === first.id ? '0x01' : '0x02';
        return { ...structuredClone(record), pendingSignature: pending };
      }
      if (action === 'walletSign') {
        assert.equal(body.rejected, undefined); assert.equal(body.signature, signature);
        assert.equal(body.requestId, `signature-${record.id}`); record.status = 'WALLET_RUNNING'; return { accepted: true };
      }
      assert.fail(`Unexpected action ${action}`);
    } });
  const pump = () => Promise.all([...frames].map(([id, fn]) => { frames.delete(id); return fn(); }));
  try {
    await controller.connect('talisman'); await controller.run(first); await controller.run(second);
    assert.equal(frames.size, 2); assert.equal(signatures.length, 0);
    const polling = pump(); await firstEntered.promise; await new Promise(resolve => setImmediate(resolve));
    assert.equal(signatures.length, 1); assert.equal(openPopups, 1); assert.equal(errors.length, 0);
    assert.equal(calls.filter(item => item.action === 'walletProgress').length, 2);
    releaseFirst.resolve(); await secondEntered.promise;
    assert.equal(signatures.length, 2); assert.equal(openPopups, 1); assert.equal(maxPopups, 1);
    assert.deepEqual(calls.filter(item => item.action === 'walletSign').map(item => item.body.id), [first.id]);
    releaseSecond.resolve(); await polling;
    assert.deepEqual(signatures.map(payload => payload.method), [first.walletPlan.callHex, second.walletPlan.callHex]);
    assert.deepEqual(calls.filter(item => item.action === 'walletSign').map(item => item.body.id), [first.id, second.id]);
    assert.equal(frames.size, 2);
    records.get(first.id).status = 'COMPLETE'; await pump(); assert.equal(frames.size, 1);
    const firstReads = calls.filter(item => item.action === 'walletProgress' && item.body.id === first.id).length;
    const secondReads = calls.filter(item => item.action === 'walletProgress' && item.body.id === second.id).length;
    await pump();
    assert.equal(calls.filter(item => item.action === 'walletProgress' && item.body.id === first.id).length, firstReads);
    assert.equal(calls.filter(item => item.action === 'walletProgress' && item.body.id === second.id).length, secondReads + 1);
    records.get(second.id).status = 'COMPLETE'; await pump(); assert.equal(frames.size, 0);
    assert.equal(signatures.length, 2); assert.equal(errors.length, 0);
    for (const run of [first, second]) {
      await assert.rejects(controller.run(run), { code: 'RUN_ALREADY_ATTEMPTED' });
      assert.equal(calls.filter(item => item.action === 'walletRun' && item.body.id === run.id).length, 1);
    }
  } finally { releaseFirst.resolve(); releaseSecond.resolve(); controller.dispose(); }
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

test('explicit wallet stop clears its watch and retains the original unknown record without replaying work', async () => {
  const h = await harness();
  try {
    await h.controller.connect('polkadot-js'); const running = await h.controller.run(original());
    assert.equal(h.frames.size, 1);
    const queued = [...h.frames.values()][0];
    const stopped = await h.controller.stop(running);
    assert.equal(stopped.id, running.id); assert.equal(stopped.approvalHash, running.approvalHash);
    assert.deepEqual(stopped.walletPlan, running.walletPlan); assert.equal(stopped.status, 'UNKNOWN');
    assert.equal(stopped.output, 'Verified fixture reply retained.'); assert.equal(stopped.receiptStatus, 'verified');
    assert.deepEqual(h.controller.view().active, stopped); assert.equal(h.frames.size, 0);
    assert.deepEqual(h.calls.filter(call => call.action === 'stop'), [{ action: 'stop', body: { id: running.id } }]);
    await queued();
    assert.equal(h.calls.filter(call => call.action === 'walletProgress').length, 0);
    assert.equal(h.calls.filter(call => call.action === 'walletRun').length, 1);
    assert.equal(h.calls.filter(call => ['walletSign', 'walletCancel', 'walletReconcile'].includes(call.action)).length, 0);
    assert.equal(h.signatures.length, 0); assert.equal(h.errors.length, 0);
    await assert.rejects(h.controller.run(original()), { code: 'RUN_ALREADY_ATTEMPTED' });
    assert.equal(h.calls.filter(call => call.action === 'walletRun').length, 1);
    assert.equal(h.frames.size, 0);
  } finally { h.controller.dispose(); }
});

test('stopping while a wallet popup is open discards its late signature without restarting polling or work', async () => {
  let release;
  const h = await harness({ signWait: () => new Promise(resolve => { release = resolve; }) });
  try {
    await h.controller.connect('polkadot-js'); const running = await h.controller.run(original());
    const polling = h.tick();
    while (!release) await Promise.resolve();
    const stopped = await h.controller.stop(running);
    assert.equal(stopped.status, 'UNKNOWN'); assert.equal(h.frames.size, 0);
    release({ signature }); await polling;
    const forwarded = h.calls.filter(call => call.action === 'walletSign');
    assert.ok(forwarded.length <= 1);
    assert.ok(forwarded.every(call => call.body.rejected === true && !Object.hasOwn(call.body, 'signature')));
    assert.equal(h.signatures.length, 1); assert.equal(h.frames.size, 0);
    assert.deepEqual(h.controller.view().active, stopped);
    assert.equal(h.calls.filter(call => call.action === 'stop').length, 1);
    assert.equal(h.calls.filter(call => call.action === 'walletRun').length, 1);
    assert.equal(h.calls.filter(call => ['walletCancel', 'walletReconcile'].includes(call.action)).length, 0);
    assert.equal(h.errors.length, 0, 'the stopped popup must not replace the stop result with an account-change error');
  } finally { release?.({ signature }); h.controller.dispose(); }
});

test('wallet progress continues beyond twenty-two minutes until explicit disconnect without repeating signatures or work', async () => {
  const clock = Date.now; let tick = clock(); Date.now = () => tick;
  const h = await harness();
  try {
    await h.controller.connect('polkadot-js'); await h.controller.run(original()); tick += 23 * 60 * 1000;
    await h.tick();
    assert.equal(h.frames.size, 1); assert.equal(h.signatures.length, 1);
    assert.equal(h.calls.filter(item => item.action === 'walletProgress').length, 1);
    assert.equal(h.calls.filter(item => item.action === 'walletSign').length, 1);
    tick += 24 * 60 * 60 * 1000; await h.tick();
    assert.equal(h.frames.size, 1); assert.equal(h.signatures.length, 1);
    assert.equal(h.calls.filter(item => item.action === 'walletProgress').length, 2);
    assert.equal(h.calls.filter(item => item.action === 'walletSign').length, 1);
    const queued = [...h.frames.values()][0];
    await h.controller.disconnect(); await queued();
    assert.equal(h.frames.size, 0); assert.equal(h.controller.view().connected, false);
    assert.equal(h.calls.filter(item => item.action === 'walletProgress').length, 2);
    assert.equal(h.calls.filter(item => item.action === 'walletRun').length, 1);
    assert.equal(h.calls.filter(item => item.action === 'walletSign').length, 1);
    assert.equal(h.calls.filter(item => item.action === 'walletCancel').length, 0);
    assert.equal(h.errors.length, 0);
  } finally { Date.now = clock; h.controller.dispose(); }
});
