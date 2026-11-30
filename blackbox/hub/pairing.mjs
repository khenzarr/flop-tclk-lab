import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export const CONNECTOR_HOST = '127.0.0.1';
export const CONNECTOR_PORT = 8787;
export const PAIRING_TTL_MS = 8 * 60 * 60 * 1000;

export async function createPairing({ root = resolve('blackbox/state/deal-hub'), now = () => Date.now(), random = randomBytes, port = CONNECTOR_PORT } = {}) {
  const createdAtMs = now(); const id = random(8).toString('hex'); const token = random(32).toString('base64url');
  const record = { schema: 'tclk-blackbox/connector-pairing/v1', connectorUrl: `http://${CONNECTOR_HOST}:${port}`,
    sessionId: id, token, createdAt: new Date(createdAtMs).toISOString(), expiresAt: new Date(createdAtMs + PAIRING_TTL_MS).toISOString() };
  await mkdir(resolve(root, 'pairing'), { recursive: true, mode: 0o700 });
  const path = resolve(root, 'pairing', `blackbox-pairing-${id}.json`);
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return Object.freeze({ record, path });
}

export function tokenEqual(left, right) {
  const a = Buffer.from(left ?? '', 'utf8'); const b = Buffer.from(right ?? '', 'utf8');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
