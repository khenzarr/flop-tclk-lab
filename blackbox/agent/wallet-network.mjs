import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

const MAX_REQUEST_BYTES = 256 * 1024;
// Match the pinned FLOP SDK's receipt/proof response budget. Large verified
// turns must reach the SDK parser instead of failing at a smaller local cap.
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const POST_PATHS = new Set(['/session/open', '/session/turn', '/session/ack', '/session/checkpoint', '/session/close']);
const FORBIDDEN_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'expect', 'te', 'trailer',
  'proxy-authorization', 'proxy-connection', 'cookie', 'origin', 'referer', 'accept-encoding']);
const fail = code => new Error(code);

function publicV4(address) {
  const parts = address.split('.').map(Number);
  const [a, b, c] = parts;
  return !(a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113));
}

function publicV6(address) {
  // Only native global unicast is accepted. This excludes mapped/translated IPv4,
  // link-local, unique-local, multicast, unspecified and other special-purpose space.
  const words = address.toLowerCase().split(':');
  const first = parseInt(words[0], 16); const second = parseInt(words[1] || '0', 16);
  if (!Number.isInteger(first) || first < 0x2000 || first > 0x3fff) return false;
  if ((first === 0x2001 && (second < 0x0200 || second === 0x0db8))
    || first === 0x2002 || first >= 0x3ff0) return false;
  return true;
}

function isPublicAddress(address) {
  const family = isIP(address);
  return family === 4 ? publicV4(address) : family === 6 ? publicV6(address) : false;
}

function parseEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[^/?#\\\s]+\/?$/i.test(value)) throw fail('MINER_ENDPOINT_REFUSED');
  let url; try { url = new URL(value); } catch { throw fail('MINER_ENDPOINT_REFUSED'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw fail('MINER_ENDPOINT_REFUSED');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host.includes('%') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || (isIP(host) && !isPublicAddress(host))) throw fail('MINER_ENDPOINT_REFUSED');
  return { origin: url.origin, host, port: url.port || '443' };
}

export function normalizeMinerEndpoint(value) { return parseEndpoint(value).origin; }

async function resolvePublic(host, resolver, signal) {
  if (isIP(host)) return { address: host, family: isIP(host) };
  let onAbort;
  try {
    const abort = new Promise((_resolve, reject) => {
      onAbort = () => reject(fail('MINER_REQUEST_ABORTED'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const answers = await Promise.race([resolver(host, { all: true, verbatim: true }), abort]);
    if (!Array.isArray(answers) || !answers.length || answers.length > 64
      || answers.some(item => !item || item.family !== isIP(item.address) || !isPublicAddress(item.address))) throw fail('MINER_DNS_REFUSED');
    return answers[0];
  } catch (error) {
    if (['MINER_DNS_REFUSED', 'MINER_REQUEST_ABORTED'].includes(error.message)) throw error;
    throw fail('MINER_DNS_REFUSED');
  } finally { signal.removeEventListener('abort', onAbort); }
}

// A per-endpoint SDK fetch adapter. It never changes global fetch, follows redirects,
// uses proxies, or lets DNS choose a different address after validation.
export function createMinerFetch(endpoint, { resolver = lookup, requester = httpsRequest, allowPost = false, timeoutMs = 0 } = {}) {
  const target = parseEndpoint(endpoint);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2147483647) throw fail('MINER_TIMEOUT_INVALID');
  return async (input, options = {}) => {
    let url; try { url = new URL(input); } catch { throw fail('MINER_REQUEST_REFUSED'); }
    const method = options.method ?? 'GET';
    if (url.origin !== target.origin || url.username || url.password || url.search || url.hash
      || !((method === 'GET' && url.pathname === '/session/info') || (allowPost === true && method === 'POST' && POST_PATHS.has(url.pathname)))
      || (options.redirect !== undefined && options.redirect !== 'error') || (options.credentials !== undefined && options.credentials !== 'omit')) throw fail('MINER_REQUEST_REFUSED');
    let body;
    if (options.body !== undefined && options.body !== null) {
      if (method !== 'POST' || !(typeof options.body === 'string' || options.body instanceof Uint8Array)) throw fail('MINER_REQUEST_REFUSED');
      body = Buffer.from(options.body);
      if (body.byteLength > MAX_REQUEST_BYTES) throw fail('MINER_REQUEST_TOO_LARGE');
    }
    let headers; try { headers = new Headers(options.headers); } catch { throw fail('MINER_REQUEST_REFUSED'); }
    let headerBytes = 0;
    for (const [name, value] of headers) {
      if (FORBIDDEN_HEADERS.has(name)) throw fail('MINER_REQUEST_REFUSED');
      headerBytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    }
    if (headerBytes > 16384) throw fail('MINER_REQUEST_REFUSED');
    headers.set('accept-encoding', 'identity');
    if (body) headers.set('content-length', String(body.byteLength));
    const controller = new AbortController(); let abortCode;
    const abortRequest = code => {
      if (controller.signal.aborted) return;
      abortCode = code; controller.abort();
    };
    // Zero disables the local clock; external cancellation still interrupts DNS
    // and the socket. Explicit callers may opt into a deadline of their own.
    const timer = timeoutMs > 0 ? setTimeout(() => abortRequest('MINER_REQUEST_TIMEOUT'), timeoutMs) : undefined;
    let externalAbort;
    try {
      if (options.signal) {
        if (typeof options.signal.addEventListener !== 'function') throw fail('MINER_REQUEST_REFUSED');
        externalAbort = () => abortRequest(options.signal.reason?.name === 'TimeoutError' ? 'MINER_REQUEST_TIMEOUT' : 'MINER_REQUEST_ABORTED');
        options.signal.addEventListener('abort', externalAbort, { once: true });
        if (options.signal.aborted) externalAbort();
      }
      const signal = controller.signal;
      const pinned = await resolvePublic(target.host, resolver, signal);
      if (signal.aborted) throw fail(abortCode ?? 'MINER_REQUEST_ABORTED');
      return await new Promise((resolve, reject) => {
        let req; let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true; signal.removeEventListener('abort', aborted);
          if (error) reject(error); else resolve(value);
        };
        const refused = code => { finish(fail(code)); req?.destroy?.(); };
        const aborted = () => refused(abortCode ?? 'MINER_REQUEST_ABORTED');
        signal.addEventListener('abort', aborted, { once: true });
        try {
          req = requester({ protocol: 'https:', hostname: target.host, port: target.port, path: url.pathname, method,
            headers: Object.fromEntries(headers), agent: false, rejectUnauthorized: true, maxHeaderSize: 16384,
            ...(isIP(target.host) ? {} : { servername: target.host }),
            lookup: (_hostname, lookupOptions, callback) => {
              if (typeof lookupOptions === 'function') callback = lookupOptions;
              if (lookupOptions?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
              else callback(null, pinned.address, pinned.family);
            } }, response => {
            if (settled) { response.destroy(); return; }
            const status = response.statusCode;
            if (!Number.isInteger(status) || status < 200 || status > 599) { response.destroy(); return refused('MINER_RESPONSE_REFUSED'); }
            if (status >= 300 && status < 400) { response.destroy(); return refused('MINER_REDIRECT_REFUSED'); }
            if ((response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')
              || Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) { response.destroy(); return refused('MINER_RESPONSE_TOO_LARGE'); }
            const chunks = []; let bytes = 0;
            response.on('data', chunk => {
              if (settled) return;
              bytes += chunk.length;
              if (bytes > MAX_RESPONSE_BYTES) { response.destroy(); refused('MINER_RESPONSE_TOO_LARGE'); return; }
              chunks.push(Buffer.from(chunk));
            });
            response.on('error', () => refused('MINER_NETWORK_UNAVAILABLE'));
            response.on('aborted', () => refused('MINER_NETWORK_UNAVAILABLE'));
            response.on('end', () => {
              if (settled) return;
              try {
                const responseHeaders = new Headers();
                for (const [name, value] of Object.entries(response.headers)) {
                  if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
                }
                finish(null, new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: responseHeaders }));
              } catch { refused('MINER_RESPONSE_REFUSED'); }
            });
          });
          if (!req || typeof req.on !== 'function' || typeof req.end !== 'function' || typeof req.destroy !== 'function') throw fail('MINER_NETWORK_UNAVAILABLE');
          req.on('error', () => refused(signal.aborted ? abortCode ?? 'MINER_REQUEST_ABORTED' : 'MINER_NETWORK_UNAVAILABLE'));
          if (signal.aborted) return aborted();
          req.end(body);
        } catch { refused('MINER_NETWORK_UNAVAILABLE'); }
      });
    } catch (error) {
      // DNS cancellation uses its own signal race, before a request exists.
      if (controller.signal.aborted && error?.message === 'MINER_REQUEST_ABORTED') throw fail(abortCode ?? 'MINER_REQUEST_ABORTED');
      throw error;
    } finally {
      clearTimeout(timer);
      if (externalAbort) options.signal.removeEventListener('abort', externalAbort);
    }
  };
}
