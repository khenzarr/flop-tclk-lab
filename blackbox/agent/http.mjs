import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createPairing, CONNECTOR_HOST, CONNECTOR_PORT, tokenEqual } from '../hub/pairing.mjs';
import { AgentService } from './service.mjs';
import { WALLET_SAFE_CODES } from './wallet-service.mjs';

const assets = new Map([
  ['/agent', [new URL('../../web/agent.html', import.meta.url), 'text/html; charset=utf-8']],
  ['/agent-guide', [new URL('../../web/agent-guide.html', import.meta.url), 'text/html; charset=utf-8']],
  ['/agent-guide.md', [new URL('../../docs/AGENT_RUNNER_GUIDE.md', import.meta.url), 'text/plain; charset=utf-8']],
  ['/agent-wallet-guide.md', [new URL('../../docs/AGENT_WALLET_GUIDE.md', import.meta.url), 'text/plain; charset=utf-8']],
  ['/agent-assets/agent-app.js', [new URL('../../web/agent-app.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/agent-assets/agent-wallet.js', [new URL('../../web/agent-wallet.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/agent-assets/agent.css', [new URL('../../web/agent.css', import.meta.url), 'text/css; charset=utf-8']],
  ['/agent-assets/styles.css', [new URL('../../web/styles.css', import.meta.url), 'text/css; charset=utf-8']],
]);
const safeErrors = new Set(['ACCESS_KEY_REQUIRED', 'ACCESS_KEY_INVALID', 'TASK_INVALID', 'BUDGET_INVALID', 'TASK_ID_CONFLICT',
  'CHECK_PENDING_PAYMENT', 'RUN_ALREADY_ATTEMPTED', 'ORIGINAL_ACCESS_REQUIRED', 'PREVIEW_CHANGED', 'MODEL_UNAVAILABLE',
  'DAILY_BUDGET_REACHED', 'RECEIPT_BINDING_MISMATCH', 'RECEIPT_BUDGET_MISMATCH', 'RUN_NOT_FOUND', 'RUN_IN_PROGRESS',
  'GATEWAY_UNAVAILABLE', 'NETWORK_IDENTITY_UNVERIFIED', 'NO_READY_MODELS', 'LOCAL_STATE_BUSY', 'HISTORY_LIMIT_REACHED',
  'ACCESS_KEY_REFUSED', 'ACCESS_EXPIRED', 'ACCESS_SCOPE_REFUSED', 'ACCESS_QUOTA_LOW', 'ACCESS_UNAVAILABLE',
  'WALLET_ROUTE_REQUIRED', 'WALLET_NOT_CONNECTED', 'WALLET_BUSY', 'WALLET_APPROVAL_CHANGED', 'WALLET_APPROVAL_EXPIRED',
  'WALLET_PREVIEW_EXPIRED', 'WALLET_REQUEST_INVALID', 'WALLET_SIGNATURE_REFUSED', 'WALLET_SIGNATURE_INVALID',
  'WALLET_NETWORK_REFUSED', 'WALLET_RUNTIME_UNSUPPORTED', 'WALLET_BALANCE_LOW', 'WALLET_FEE_TOO_HIGH',
  'WALLET_MINER_NOT_READY', 'WALLET_MODEL_UNAVAILABLE', 'MINER_ENDPOINT_REFUSED', 'MINER_ADDRESS_REFUSED',
  'WALLET_SIGNING_EXPIRED', 'WALLET_RECOVERY_REQUIRED', 'WALLET_NETWORK_UNAVAILABLE', 'WALLET_PREPARATION_REFUSED', ...WALLET_SAFE_CODES]);
const actions = new Set(['status', 'configure', 'prepare', 'run', 'stop', 'reconcile',
  'walletConnect', 'walletDisconnect', 'walletPrepare', 'walletRun', 'walletProgress', 'walletSign', 'walletCancel', 'walletReconcile']);

function json(response, status, value) {
  const body = JSON.stringify(value); response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); response.end(body);
}

export function agentHandler({ agent, pairing, now = () => Date.now() }) {
  const rates = new Map();
  return async (request, response) => {
    try {
      const local = `${CONNECTOR_HOST}:${request.socket.localPort}`; const origin = `http://${local}`;
      if (request.headers.host !== local) return json(response, 403, { error: 'HOST_REFUSED' });
      const url = new URL(request.url, origin);
      if (request.method === 'GET' && assets.has(url.pathname)) {
        const [path, type] = assets.get(url.pathname); const body = await readFile(path);
        response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
        return response.end(body);
      }
      if (request.headers.origin !== origin) return json(response, 403, { error: 'LOCAL_AGENT_ORIGIN_REQUIRED' });
      const authorization = request.headers.authorization ?? '';
      if (now() >= Date.parse(pairing.record.expiresAt) || !authorization.startsWith('Bearer ')
        || !tokenEqual(authorization.slice(7), pairing.record.token)) return json(response, 401, { error: 'PAIRING_REQUIRED' });
      const minute = Math.floor(now() / 60000); const count = (rates.get(minute) ?? 0) + 1; rates.clear(); rates.set(minute, count);
      if (count > 120) return json(response, 429, { code: 'RATE_LIMITED' });
      const action = url.pathname.slice('/agent/api/'.length);
      if (!url.pathname.startsWith('/agent/api/') || !actions.has(action)) return json(response, 404, { code: 'ROUTE_NOT_ALLOWED' });
      if (request.method !== 'POST') return json(response, 405, { code: 'METHOD_NOT_ALLOWED' });
      const chunks = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > 32768) throw new Error('TASK_INVALID'); chunks.push(chunk); }
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new Error('TASK_INVALID'); }
      return json(response, 200, await agent[action](body));
    } catch (error) {
      const wallet = /^\/agent\/api\/wallet[A-Z]/.test(request.url ?? '');
      return json(response, 409, { category: wallet ? 'WALLET_ERROR' : 'AGENT_ERROR',
        code: safeErrors.has(error.message) ? error.message : wallet ? 'WALLET_REQUEST_REFUSED' : 'RUNNER_REFUSED',
        ...(wallet && error.message === 'WALLET_ESCROW_TOO_LOW' && typeof error.minimumEscrowRaw === 'string'
          && /^[1-9][0-9]{0,39}$/.test(error.minimumEscrowRaw) ? { minimumEscrowRaw: error.minimumEscrowRaw } : {}) });
    }
  };
}

// Standalone startup reuses connector pairing without loading legacy TCLK or custody modules.
export async function createAgentConnector({ root, port = CONNECTOR_PORT, now, agentService } = {}) {
  const pairing = await createPairing({ root, port, ...(now ? { now } : {}) });
  const agent = agentService ?? new AgentService({ root: root ?? 'blackbox/state/deal-hub', ...(now ? { now } : {}) });
  const handler = agentHandler({ agent, pairing, ...(now ? { now } : {}) });
  return { pairing, createServer: () => createServer(handler) };
}
