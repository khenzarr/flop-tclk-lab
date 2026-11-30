import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONNECTOR_HOST, CONNECTOR_PORT } from '../hub/pairing.mjs';
import { createAgentConnector } from './http.mjs';

const exec = promisify(execFile);

export function agentLaunchUrl(record) {
  const base = new URL(record.connectorUrl);
  if (base.origin !== `http://${CONNECTOR_HOST}:${CONNECTOR_PORT}`) throw new Error('LOCAL_AGENT_ORIGIN_REQUIRED');
  const fragment = new URLSearchParams({ token: record.token, expiresAt: record.expiresAt });
  return `${base.origin}/agent#${fragment}`;
}

async function main() {
  const connector = await createAgentConnector(); const server = connector.createServer();
  await new Promise((ready, reject) => { server.once('error', reject); server.listen(CONNECTOR_PORT, CONNECTOR_HOST, ready); });
  const launchUrl = agentLaunchUrl(connector.pairing.record);
  // Only the loopback page receives the expiring connector capability. Never print it.
  if (process.platform === 'win32') {
    try { await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${launchUrl}' -WindowStyle Normal`], { windowsHide: true }); }
    catch { process.stdout.write(`Could not open your browser. Open the local Agent screen and select this connection file: ${connector.pairing.path}\n`); }
  } else process.stdout.write(`Open http://${CONNECTOR_HOST}:${CONNECTOR_PORT}/agent and choose the local pairing file: ${connector.pairing.path}\n`);
  process.stdout.write(`BLACKBOX Agent is ready: http://${CONNECTOR_HOST}:${CONNECTOR_PORT}/agent\nKeep this window open. Live tasks run only after your approval in the interface.\n`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => process.exit(0)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  process.stderr.write(error.code === 'EADDRINUSE' ? 'BLACKBOX is already running or port 8787 is in use. Use the existing instance.\n' : 'Could not start BLACKBOX. Check your local installation.\n');
  process.exitCode = 1;
});
