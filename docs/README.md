# Documentation

## Start here

**[Install and use the Agent Runner](AGENT_RUNNER_GUIDE.md)** — the illustrated, step-by-step guide for a first run.

**[Use a FLOP Testnet wallet](AGENT_WALLET_GUIDE.md)** — connect a browser wallet, choose a serving miner and review a direct paid session. Wallet mode is a feature-branch preview until merged; live wallet-funded acceptance is pending.

Need more detail? Read [Agent Runner access, limits and recovery](reference/AGENT_RUNNER_DETAILS.md). You do not need to read the technical folders below to install the Runner.

## Other workflows

These are separate from the Runner setup:

| I want to… | Read |
| --- | --- |
| Set up the Deal Hub and local connector | [Deal Hub setup](GETTING_STARTED.md) |
| Validate a supplied Technocore transcript | [Verify Work — W1](WORKLOAD_W1.md) |
| Publish an existing validation result with explicit approval | [Result publication — W2](WORKLOAD_W2.md) |
| Understand local identity discovery and custody | [Identity Hub](IDENTITY_HUB.md) |
| Operate a local deal self-test | [Deal Hub reference](DEAL_HUB_V1.md) |

## Development and trust

| Topic | References |
| --- | --- |
| Contributing and release checks | [Contributing](../CONTRIBUTING.md) · [Release checklist](GITHUB_RELEASE_CHECKLIST.md) |
| Architecture and evidence | [Architecture](BLACKBOX_ARCHITECTURE.md) · [Evidence model](BLACKBOX_EVIDENCE.md) |
| Security | [Report a vulnerability](../SECURITY.md) · [Security boundaries](SECURITY_BOUNDARIES.md) · [Threat model](BLACKBOX_THREAT_MODEL.md) |
| Upstream compatibility | [Compatibility](BLACKBOX_UPSTREAM_COMPATIBILITY.md) · [Signer adapter](CANONICAL_SIGNER_ADAPTER.md) · [Detached bridge](DETACHED_SIGNER_BRIDGE.md) |
| Nonce and validation contracts | [Nonce semantics](NONCE_SEMANTICS.md) · [Technocore room nonces](TECHNOCORE_SIGNED_ROOM_NONCE_SEMANTICS.md) · [W1 contract addendum](WORKLOAD_W1_CONTRACT_ADDENDUM.md) |

### Repository map

| Folder | What belongs here |
| --- | --- |
| `web/` | Browser screens, styles and UI tests |
| `blackbox/` | Local Runner, connector, workloads and regression tests |
| `docs/` | Setup guides, technical references and historical research |
| `evidence/` | Reviewed evidence and public-safe historical artifacts |
| `lab/` | Upstream compatibility and protocol investigation tools |
| `schemas/` | Data contracts and schemas |
| `scripts/` | Setup, bootstrap and maintenance helpers |

`Agent.cmd` starts the Runner on Windows. Generated output and machine-local data are ignored by Git; they are not documentation or material to share.

<details>
<summary>Historical research and execution records</summary>

These documents preserve earlier design decisions and execution evidence. They are **not first-time setup instructions**. Their paths remain stable so existing references keep working.

### Baseline and research

- [TCLK baseline](TCLK_BASELINE.md), [product thesis](BLACKBOX_PRODUCT_THESIS.md), [contribution candidates](CONTRIBUTION_CANDIDATES.md)
- [Replay determinism](REPLAY_DETERMINISM.md), [cross-pin replay matrix](CROSS_PIN_REPLAY_MATRIX.md), [upstream drift](UPSTREAM_DRIFT_PHASE3A.md)
- [Chaos mode](BLACKBOX_CHAOS_MODE.md), [Testnet evidence strategy](TESTNET_EVIDENCE_STRATEGY.md)

### Custody and signer research

- [Signature airlock](SIGNATURE_AIRLOCK.md), [airlock TOCTOU model](AIRLOCK_TOCTOU_MODEL.md), [MCP custody model](MCP_CUSTODY_MODEL.md)
- [Signer interface audit](CANONICAL_SIGNER_INTERFACE_AUDIT.md), [local signer adapter design](LOCAL_SIGNER_ADAPTER_DESIGN.md), [real signer gate model](REAL_SIGNER_GATE_MODEL.md)
- [Detached signing boundary](DETACHED_SIGNING_BOUNDARY.md), [signing and transport separation](SIGNING_TRANSPORT_SEPARATION.md)
- [Real custody entrypoint](REAL_CUSTODY_ENTRYPOINT.md), [entrypoint review](REAL_CUSTODY_ENTRYPOINT_REVIEW.md)

### Phase 3A

- [Evidence chain](PHASE3_EVIDENCE_CHAIN.md), [fixture migration](PHASE3A1_FIXTURE_MIGRATION.md), [candidate drift](PHASE3A2_CANDIDATE_DRIFT.md)
- [Signer side-effect audit](PHASE3A4_SIGNER_SIDE_EFFECT_AUDIT.md), [signing binding](PHASE3A4_SIGNING_BINDING.md)
- [Real detached signature](PHASE3A4R_REAL_DETACHED_SIGNATURE.md), [human execution](PHASE3A4R4_HUMAN_EXECUTION.md)
- [Signer surface](PHASE3A5_SIGNER_SURFACE.md), [custody entrypoint](PHASE3A8_REAL_CUSTODY_ENTRYPOINT.md), [durable one-shot budget](PHASE3A104_DURABLE_ONE_SHOT_BUDGET.md)

### Phase 3B and rehearsals

- [One-deal plan](PHASE3B_ONE_DEAL_PLAN.md), [adapter readiness](PHASE3B_ADAPTER_READINESS.md), [counterparty identity](PHASE3B_COUNTERPARTY_IDENTITY.md)
- [Exact manifest](PHASE3B_EXACT_MANIFEST.md), [failure matrix](PHASE3B_FAILURE_MATRIX.md), [public footprint](PHASE3B_PUBLIC_FOOTPRINT.md)
- [First-write preview](PHASE3B_WRITE1_EXECUTION_PREVIEW.md), [pin/build blocker](PHASE3B1_PIN_BUILD_BLOCKER.md), [human enrollment](PHASE3BC1B_HUMAN_ENROLLMENT.md)
- [S2 execution](PHASE3B_S2_EXECUTION.md), [final execution](PHASE3B_FINAL_EXECUTION.md)
- [Live rehearsal runbook](LIVE_REHEARSAL_RUNBOOK.md), [PaperRail rehearsal](PAPER_RAIL_REHEARSAL.md)

</details>
