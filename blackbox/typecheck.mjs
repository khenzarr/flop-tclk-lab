import { execFileSync } from 'node:child_process';
const files=['blackbox/core/replay.mjs','blackbox/core/model.mjs','blackbox/ui/render.mjs','blackbox/demo.mjs','blackbox/hub/session.mjs','blackbox/hub/identity.mjs','blackbox/hub/engine.mjs','blackbox/hub/real-executor.mjs','blackbox/hub/connector.mjs','blackbox/workloads/transcript-validation/json.mjs','blackbox/workloads/transcript-validation/pin.mjs','blackbox/workloads/transcript-validation/verifier.mjs','blackbox/workloads/transcript-validation/import.js','web/public-capsule-adapter.js','web/app.js','web/workload-record.js','web/connector-client.js','web/hub-app.js','web/build.mjs','web/dev-server.mjs'];
files.push('blackbox/hub/pairing.mjs','blackbox/agent/gateway.mjs','blackbox/agent/store.mjs','blackbox/agent/service.mjs','blackbox/agent/http.mjs','blackbox/agent/start.mjs','web/agent-app.js');
files.push('blackbox/agent/tasks.mjs','blackbox/agent/wallet-network.mjs','blackbox/agent/wallet-sdk.mjs','blackbox/agent/wallet-service.mjs','web/agent-wallet.js');
try {
  for(const file of files) execFileSync('node',['--check',file],{stdio:'inherit'});
  const model=await import('./core/model.mjs');
  for(const name of ['frameEvents','reconstruct','flightPath','boundary','laneTracks','invariantState','chaosResult','capsuleView']) if(typeof model[name] !== 'function') throw new TypeError(`${name} is not a function`);
  console.log(`typecheck PASS (${files.length} runtime-checked modules; forensic model exports verified)`);
} catch(error) { console.error(error.message); process.exit(1); }
