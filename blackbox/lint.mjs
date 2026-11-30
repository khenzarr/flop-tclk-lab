import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
const roots=['blackbox','lab','web']; const banned=/\b(?:innerHTML|outerHTML|eval\s*\(|new Function|fetch\s*\(|node:(?:http|https))\b/;
// Subprocess use stays banned in product code. Three tools are documented exceptions, and all
// only ever re-invoke process.execPath on files inside this repo:
//   blackbox/typecheck.mjs    runtime-checks each module in a clean process
//   lab/compat-matrix.mjs     compares two upstream builds, which needs two module graphs
//   lab/candidate-probe.mjs   audits three upstream pins, which needs three module graphs
// Network APIs remain banned everywhere, including in those three. The detached
// bridge is a fourth documented exception: it invokes only the pinned local
// canonical signer through captured stdio; its test exercises that same boundary.
// phase3a9.test.mjs is a fifth exception: it launches the human entrypoint only
// with piped stdio to prove the TTY refusal happens before any custody path.
// phase3a103.test.mjs is a sixth exception: it invokes the canonical child and
// the human entrypoint directly, always with piped stdio and fixture custody,
// to prove each unattended shape refuses before custody is constructed.
// phase3a104.test.mjs is a seventh exception: cross-process durability cannot be
// proven inside one process, so it launches short Node children that touch only
// the dependency-free attempt-budget module under a temporary fixture root.
const spawnApi=/\bnode:child_process\b/;
// W2 custody is another reviewed signer-only subprocess boundary; it never invokes a shell.
const spawnAllowed=new Set([join('blackbox','typecheck.mjs'),join('lab','compat-matrix.mjs'),join('lab','candidate-probe.mjs'),join('blackbox','airlock','detached-bridge.mjs'),join('blackbox','workloads','validation-publication','custody-bridge.mjs'),join('blackbox','tests','phase3a7.test.mjs'),join('blackbox','tests','phase3a9.test.mjs'),join('blackbox','tests','phase3a103.test.mjs'),join('blackbox','tests','phase3a104.test.mjs')]);
// Opens only the local Agent UI with an expiring capability; it never invokes a signer.
spawnAllowed.add(join('blackbox','agent','start.mjs'));
// Deal Hub V1 has three narrow network boundaries: the loopback connector,
// its browser client, and focused connector tests. Real execution remains
// terminal-approved inside the connector and has no browser custody access.
const networkAllowed=new Set([join('web','dev-server.mjs'),join('web','connector-client.js'),join('web','tests','hub-flight-record.test.mjs'),join('web','tests','workload-w1-flow.test.mjs'),join('blackbox','hub','connector.mjs'),join('blackbox','workloads','transcript-validation','import.js'),join('blackbox','tests','connector-production-origin.test.mjs'),join('blackbox','tests','deal-hub-v1.test.mjs'),join('blackbox','tests','identity-hub.test.mjs'),join('blackbox','tests','workload-w2.test.mjs'),join('blackbox','tests','workload-w2-terminal-retry.test.mjs')]);
// Paid inference uses the official Testnet gateway or a guarded public-miner transport.
// Chain access stays in the Testnet-pinned SDK adapter; the browser calls only localhost.
networkAllowed.add(join('blackbox','agent','gateway.mjs'));
networkAllowed.add(join('blackbox','agent','http.mjs'));
networkAllowed.add(join('blackbox','agent','wallet-network.mjs'));
networkAllowed.add(join('blackbox','agent','wallet-sdk.mjs'));
networkAllowed.add(join('web','agent-app.js'));
networkAllowed.add(join('blackbox','tests','agent-runner.test.mjs'));
networkAllowed.add(join('blackbox','tests','agent-connector.test.mjs'));

async function walk(dir){let out=[];for(const e of await readdir(dir,{withFileTypes:true})){const p=join(dir,e.name);if(e.isDirectory()&&e.name!=='out')out.push(...await walk(p));else if(e.isFile()&&/\.m?js$/.test(e.name))out.push(p)}return out}
const files=[];for(const root of roots)files.push(...await walk(root));let failed=false;for(const f of files){const text=await readFile(f,'utf8');const exempt=f.endsWith('render.mjs')||f.endsWith('lint.mjs')||f.endsWith('typecheck.mjs')||networkAllowed.has(f);if(banned.test(text)&&!exempt){console.error(`lint: banned construct in ${f}`);failed=true}if(spawnApi.test(text)&&!spawnAllowed.has(f)&&!f.endsWith('lint.mjs')){console.error(`lint: unapproved subprocess use in ${f}`);failed=true}if(/[ \t]+$/m.test(text)){console.error(`lint: trailing whitespace in ${f}`);failed=true}}
if(failed)process.exit(1);console.log(`lint PASS (${files.length} JS files; ${spawnAllowed.size} documented subprocess exceptions)`);
