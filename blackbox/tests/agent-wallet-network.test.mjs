import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createMinerFetch, normalizeMinerEndpoint } from '../agent/wallet-network.mjs';

const ENDPOINT = 'https://miner.example';
const PUBLIC = { address: '8.8.8.8', family: 4 };
const { MAX_MINER_RESPONSE_BYTES } = await import(new URL('./compute-channel/transport-http.js', import.meta.resolve('@flop-labs/sdk')));

function harness({ answers = [PUBLIC], status = 200, headers = {}, chunks = ['{"fixture":true}'], stalled = false } = {}) {
  const calls = []; let resolutions = 0;
  const resolver = async (_host, options) => { resolutions += 1; assert.equal(options.all, true); return answers; };
  const requester = (options, callback) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = body => {
      calls.push({ options, body });
      if (stalled) return;
      queueMicrotask(() => {
        const response = Readable.from(chunks.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        response.statusCode = status; response.headers = headers; callback(response);
      });
    };
    return req;
  };
  return { calls, resolver, requester, resolutions: () => resolutions };
}

test('miner endpoint accepts only a root HTTPS origin and rejects special-use IP literals', () => {
  assert.equal(normalizeMinerEndpoint('https://MINER.example:443/'), ENDPOINT);
  assert.equal(normalizeMinerEndpoint('https://8.8.8.8:8443'), 'https://8.8.8.8:8443');
  assert.equal(normalizeMinerEndpoint('https://[2606:4700:4700::1111]'), 'https://[2606:4700:4700::1111]');
  for (const value of ['http://miner.example', 'https://user:pass@miner.example', `${ENDPOINT}/session`, `${ENDPOINT}?`, `${ENDPOINT}#x`,
    'https://miner.example\\private', ' https://miner.example', 'https://localhost/', 'https://0x7f000001',
    ...['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.0.1', '192.0.0.9',
      '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255'].map(ip => `https://${ip}`),
    ...['::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fe80::1', 'fc00::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:7f00:1::', '3fff::1'].map(ip => `https://[${ip}]`)]) {
    assert.throws(() => normalizeMinerEndpoint(value), /MINER_ENDPOINT_REFUSED/, value);
  }
});

test('every DNS answer must be public, including IPv4 mapped IPv6 and mixed answers', async () => {
  for (const answers of [[], [{ address: '127.0.0.1', family: 4 }], [PUBLIC, { address: '10.0.0.1', family: 4 }],
    [{ address: '::ffff:169.254.169.254', family: 6 }], [{ address: '8.8.8.8', family: 6 }], [{ address: 'not an address', family: 4 }]]) {
    const h = harness({ answers }); const fetcher = createMinerFetch(ENDPOINT, h);
    await assert.rejects(() => fetcher(`${ENDPOINT}/session/info`), /MINER_DNS_REFUSED/);
    assert.equal(h.calls.length, 0);
  }
});

test('validated DNS is pinned to the request socket while TLS retains the hostname', async () => {
  const h = harness(); const fetcher = createMinerFetch(ENDPOINT, h);
  const response = await fetcher(`${ENDPOINT}/session/info`);
  assert.deepEqual(await response.json(), { fixture: true });
  assert.equal(h.resolutions(), 1); assert.equal(h.calls.length, 1);
  const { options } = h.calls[0];
  assert.equal(options.hostname, 'miner.example'); assert.equal(options.servername, 'miner.example');
  assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent, false);
  assert.equal(options.headers['accept-encoding'], 'identity');
  options.lookup('miner.example', {}, (error, address, family) => { assert.equal(error, null); assert.equal(address, PUBLIC.address); assert.equal(family, 4); });
  options.lookup('miner.example', { all: true }, (error, answers) => { assert.equal(error, null); assert.deepEqual(answers, [PUBLIC]); });
  assert.equal(h.resolutions(), 1);
});

test('miner fetch is read-only by default and rejects arbitrary origin/path/method/header expansion', async () => {
  const h = harness(); const fetcher = createMinerFetch(ENDPOINT, h);
  for (const [url, options] of [
    ['https://attacker.example/session/info', {}], [`${ENDPOINT}/session/info?x=1`, {}], [`${ENDPOINT}/session/info#x`, {}],
    [`${ENDPOINT}/session/unknown`, {}], [`${ENDPOINT}/session/open`, { method: 'POST', body: '{}' }],
    [`${ENDPOINT}/session/info`, { method: 'PUT' }], [`${ENDPOINT}/session/info`, { headers: { Host: 'localhost' } }],
    [`${ENDPOINT}/session/info`, { headers: { Cookie: 'fixture' } }], [`${ENDPOINT}/session/info`, { redirect: 'follow' }],
    [`${ENDPOINT}/session/info`, { credentials: 'include' }], [`${ENDPOINT}/session/info`, { body: '{}' }],
  ]) await assert.rejects(() => fetcher(url, options), /MINER_REQUEST_REFUSED/);
  assert.equal(h.calls.length, 0); assert.equal(h.resolutions(), 0);
});

test('explicit write transport permits only the SDK session paths and a bounded inert body', async () => {
  const h = harness(); const fetcher = createMinerFetch(ENDPOINT, { ...h, allowPost: true });
  for (const path of ['open', 'turn', 'ack', 'checkpoint', 'close']) {
    await fetcher(`${ENDPOINT}/session/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  }
  assert.equal(h.calls.length, 5); assert.equal(h.calls[0].body.toString(), '{}');
  assert.equal(h.calls[0].options.headers['content-length'], '2');
  await assert.rejects(() => fetcher(`${ENDPOINT}/session/prepare-retirement`, { method: 'POST', body: '{}' }), /MINER_REQUEST_REFUSED/);
  await assert.rejects(() => fetcher(`${ENDPOINT}/session/turn`, { method: 'POST', body: 'x'.repeat(256 * 1024 + 1) }), /MINER_REQUEST_TOO_LARGE/);
  assert.equal(h.calls.length, 5);
});

test('redirects, oversized or encoded responses never reach an SDK caller', async () => {
  for (const fixture of [{ status: 302, headers: { location: 'https://127.0.0.1/private' }, error: 'MINER_REDIRECT_REFUSED' },
    { headers: { 'content-length': String(MAX_MINER_RESPONSE_BYTES + 1) }, error: 'MINER_RESPONSE_TOO_LARGE' },
    { chunks: [Buffer.alloc(MAX_MINER_RESPONSE_BYTES), Buffer.alloc(1)], error: 'MINER_RESPONSE_TOO_LARGE' },
    { headers: { 'content-encoding': 'gzip' }, error: 'MINER_RESPONSE_TOO_LARGE' }]) {
    const h = harness(fixture); const fetcher = createMinerFetch(ENDPOINT, h);
    await assert.rejects(() => fetcher(`${ENDPOINT}/session/info`), new RegExp(fixture.error));
    assert.equal(h.calls.length, 1);
  }
});

test('SDK-sized receipt responses above the old local cap remain readable through the exact SDK boundary', async () => {
  for (const size of [2 * 1024 * 1024 + 1, MAX_MINER_RESPONSE_BYTES]) {
    const payload = Buffer.alloc(size, 65);
    const h = harness({ headers: { 'content-length': String(size) }, chunks: [payload] });
    const response = await createMinerFetch(ENDPOINT, h)(`${ENDPOINT}/session/info`);
    const received = new Uint8Array(await response.arrayBuffer());
    assert.equal(received.byteLength, size); assert.equal(received[0], 65); assert.equal(received.at(-1), 65);
    assert.equal(h.calls.length, 1); assert.equal(h.resolutions(), 1);
  }
});

test('abort and timeout stop waiting without retry or alternate DNS resolution', async () => {
  const h = harness({ stalled: true }); const controller = new AbortController();
  const fetcher = createMinerFetch(ENDPOINT, { ...h, timeoutMs: 100 });
  const pending = fetcher(`${ENDPOINT}/session/info`, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  await assert.rejects(() => pending, /MINER_REQUEST_ABORTED/);
  assert.equal(h.calls.length, 1); assert.equal(h.resolutions(), 1);
  const timeout = harness({ stalled: true });
  await assert.rejects(() => createMinerFetch(ENDPOINT, { ...timeout, timeoutMs: 100 })(`${ENDPOINT}/session/info`), /MINER_REQUEST_TIMEOUT/);
  assert.equal(timeout.calls.length, 1);
  const dns = harness();
  await assert.rejects(() => createMinerFetch(ENDPOINT, { ...dns, resolver: () => new Promise(() => {}), timeoutMs: 100 })(`${ENDPOINT}/session/info`), /MINER_REQUEST_TIMEOUT/);
  assert.equal(dns.calls.length, 0);
});

test('SDK deadline aborts stay distinguishable from explicit cancellation even during DNS', async () => {
  for (const duringDns of [false, true]) {
    const h = harness({ stalled: true });
    const fetcher = createMinerFetch(ENDPOINT, { ...h, timeoutMs: 1000,
      ...(duringDns ? { resolver: () => new Promise(() => {}) } : {}) });
    await assert.rejects(fetcher(`${ENDPOINT}/session/info`, { signal: AbortSignal.timeout(100) }), /MINER_REQUEST_TIMEOUT/);
    assert.equal(h.calls.length, duringDns ? 0 : 1);
  }
  const h = harness(); const controller = new AbortController();
  const pending = createMinerFetch(ENDPOINT, { ...h, resolver: () => new Promise(() => {}), timeoutMs: 1000 })(`${ENDPOINT}/session/info`, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /MINER_REQUEST_ABORTED/);
  assert.equal(h.calls.length, 0);
});

test('default miner HTTP and DNS waits have no local timer and stop only on explicit cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const duringDns of [false, true]) {
    const h = harness({ stalled: true }); const controller = new AbortController();
    const fetcher = createMinerFetch(ENDPOINT, { ...h, ...(duringDns ? { resolver: () => new Promise(() => {}) } : {}) });
    let settled = false;
    const pending = fetcher(`${ENDPOINT}/session/info`, { signal: controller.signal }).then(
      value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'the removed local timeout must not reject a waiting request');
    controller.abort();
    assert.match((await pending).error.message, /MINER_REQUEST_ABORTED/);
    assert.equal(h.calls.length, duringDns ? 0 : 1);
  }
});
