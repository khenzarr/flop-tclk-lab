import { FlopClient } from '@flop-labs/client';

export const TESTNET_GATEWAY = 'https://gateway.testnet.flop.network';
export const TESTNET_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class AgentGateway {
  constructor({ fetcher = globalThis.fetch } = {}) {
    this.fetcher = async (input, options = {}) => {
      const url = new URL(input);
      if (url.origin !== TESTNET_GATEWAY || url.username || url.password) throw new Error('GATEWAY_ORIGIN_REFUSED');
      const response = await fetcher(url.href, { ...options, redirect: 'error', credentials: 'omit' });
      if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) { await response.body?.cancel(); throw new Error('GATEWAY_RESPONSE_TOO_LARGE'); }
      const reader = response.body?.getReader(); const chunks = []; let size = 0;
      if (reader) try {
        while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length;
          if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error('GATEWAY_RESPONSE_TOO_LARGE'); } chunks.push(part.value); }
      } finally { reader.releaseLock(); }
      return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
    };
  }
  client(apiKey) { return new FlopClient({ baseURL: `${TESTNET_GATEWAY}/v1`, ...(apiKey ? { apiKey } : {}), fetch: this.fetcher }); }
  async status() {
    try {
      const response = await this.fetcher(`${TESTNET_GATEWAY}/health`, { method: 'GET', signal: AbortSignal.timeout(10000) });
      const health = await response.json(); const network = health.network;
      const identityMatches = network?.network === 'testnet' && network.expected_genesis_hash === TESTNET_GENESIS && network.observed_genesis_hash === TESTNET_GENESIS;
      if (!identityMatches) return { ready: false, reason: 'NETWORK_IDENTITY_UNVERIFIED', models: [] };
      if (!response.ok || health.status !== 'ok' || health.connected !== true || health.syncing === true
        || ['backing_service', 'catalog', 'settlement', 'storage'].some(name => health.dependencies?.[name]?.ok !== true)) {
        return { ready: false, reason: 'GATEWAY_UNAVAILABLE', models: [] };
      }
      const list = await this.client().listModels({ availability: 'ready', limit: 100, signal: AbortSignal.timeout(10000) });
      const models = list.data.filter(model => model.architecture?.output_modalities?.includes('text') !== false)
        .map(model => ({ id: model.id, name: model.name ?? model.id }));
      return { ready: models.length > 0, reason: models.length ? 'READY' : 'NO_READY_MODELS', models };
    } catch { return { ready: false, reason: 'GATEWAY_UNAVAILABLE', models: [] }; }
  }
  async complete(apiKey, run, signal) {
    return this.client(apiKey).createChatCompletion(run.body, {
      idempotencyKey: run.requestId, correlationId: run.id, signal,
    });
  }
  async validateAccess(apiKey, run) {
    let response;
    try { response = await this.fetcher(`${TESTNET_GATEWAY}/v1/keys/me`, { method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10000) }); }
    catch { throw new Error('ACCESS_UNAVAILABLE'); }
    if (response.status === 401 || response.status === 403) throw new Error('ACCESS_KEY_REFUSED');
    if (!response.ok) throw new Error('ACCESS_UNAVAILABLE');
    let value; try { value = await response.json(); } catch { throw new Error('ACCESS_UNAVAILABLE'); }
    if (!['owner', 'ephemeral'].includes(value.credential) || typeof value.remaining_quota !== 'number'
      || !Number.isFinite(value.remaining_quota) || value.remaining_quota < 0) throw new Error('ACCESS_UNAVAILABLE');
    if (value.expires_at !== null && (!Number.isSafeInteger(value.expires_at) || value.expires_at <= Date.now())) throw new Error('ACCESS_EXPIRED');
    if (value.remaining_quota < run.body.max_cost_flop) throw new Error('ACCESS_QUOTA_LOW');
    if (value.uses_remaining !== undefined && (!Number.isSafeInteger(value.uses_remaining) || value.uses_remaining < 1)) throw new Error('ACCESS_KEY_REFUSED');
    if (value.credential === 'ephemeral' && (!Array.isArray(value.scope?.models) || !value.scope.models.some(identity =>
      identity.requested_slug === run.model && ['registry_model', 'registry_version', 'model_hash', 'precision', 'decode_policy', 'backend_name']
        .every(field => typeof identity[field] === 'string' && identity[field].length > 0)))) throw new Error('ACCESS_SCOPE_REFUSED');
  }
  async receipt(apiKey, run) {
    const value = await this.client(apiKey).getCredentialReceipt(run.requestId, { signal: AbortSignal.timeout(10000) });
    if (value.request_id !== run.requestId || value.correlation_id !== run.id || value.model !== run.model) throw new Error('RECEIPT_BINDING_MISMATCH');
    return value;
  }
}
