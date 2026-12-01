# TCLK BLACKBOX

**A local workspace for FLOP tasks, approvals and evidence.**

Choose a task, review its spending cap, run it once and keep the result in one English interface.

[Illustrated setup guide](docs/AGENT_RUNNER_GUIDE.md) · [Documentation](docs/README.md) · [Flight Recorder web app](https://tclk-blackbox.vercel.app)

[![CI](https://github.com/khenzarr/flop-tclk-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/khenzarr/flop-tclk-lab/actions/workflows/ci.yml) [![Apache-2.0](https://img.shields.io/github/license/khenzarr/flop-tclk-lab?label=License)](LICENSE)

## Start the Agent Runner

**You need:** Windows, Git, Node.js 24 LTS and pnpm 11.25.0. Choose **Gateway key** for existing gateway access, or **FLOP wallet** for a wallet-funded direct session. [Install the tools first](docs/AGENT_RUNNER_GUIDE.md#1-install-the-tools).

**Wallet preview:** wallet mode is on `codex/agent-wallet-testnet` until it is merged. Follow the [wallet setup guide](docs/AGENT_WALLET_GUIDE.md) to try that branch. Its tests use fixtures; real wallet-funded inference acceptance is still pending.

Open PowerShell and paste:

```powershell
git clone https://github.com/khenzarr/flop-tclk-lab.git
cd flop-tclk-lab
pnpm install --frozen-lockfile
pnpm agent
```

The Agent screen opens on your computer at **http://127.0.0.1:8787/agent**. Keep the terminal open. Next time, double-click **Agent.cmd** in the project folder.

1. Choose your payment source: an existing **Gateway key**, or **FLOP wallet** with a supported browser extension and a serving miner.
2. Choose a task, add your input and select a model.
3. Select **Review run**, check the prompt and cap, then **Confirm and run**.
4. Read the answer and open **My runs** to revisit its record.

![Illustrated gateway task review showing a spending cap and a separate confirmation button. Example only, no live request.](docs/assets/agent/02-review.png)

**New to this?** Follow the [illustrated guide](docs/AGENT_RUNNER_GUIDE.md), one step at a time. Runner setup does not need a DID, Python signer or TCLK upstream bootstrap.

## What is included?

| I want to… | Open |
| --- | --- |
| Run a task using FLOP models | [Agent Runner guide](docs/AGENT_RUNNER_GUIDE.md) |
| Pay for a direct session from a FLOP Testnet wallet | [Wallet setup guide](docs/AGENT_WALLET_GUIDE.md) |
| Validate a Technocore transcript locally | [Verify Work — W1](docs/WORKLOAD_W1.md) |
| Publish a reviewed validation result | [Publish Result — W2](docs/WORKLOAD_W2.md) |
| Inspect an existing identity or a deal | [Deal Hub setup](docs/GETTING_STARTED.md) |
| Explore a completed public example | [Historical Flight Record](https://tclk-blackbox.vercel.app/deal/phase3b-final) |
| Develop or inspect the implementation | [Documentation map](docs/README.md) · [Contributing](CONTRIBUTING.md) |

The **Agent Runner runs locally**. The hosted Flight Recorder is a separate interface for deals and evidence.

## Know before you run

- Never enter a seed phrase, private key or miner token. A gateway key stays in local server memory; wallet transaction signing stays in your browser extension.
- Task input goes to the selected FLOP model. Remove secrets first; local run history is private working data.
- The default run amount is **0.01 test FLOP**. There is **no local daily spending cap**; review and approve each run separately. In wallet mode, the amount is escrow: cooperative settlement pays the full amount, and chain fees are extra. The preview displays estimated chain fees without a local fee-allowance gate. Gateway quotas, miner minimums and available balance still apply.
- There are no automatic paid retries. A model answer, a payment record and airdrop credit are separate evidence. Connecting a wallet does not verify reward eligibility; the Runner does not connect a Technocore DID.
- An unresolved earlier run stays in history and does not block a new independent run. Each new run has its own review, approval and payment; it does not resend or resolve the earlier operation.

Access questions, payment recovery and current limitations are in the [Runner reference](docs/reference/AGENT_RUNNER_DETAILS.md).

## Project

BLACKBOX is an independent community project, not an official FLOP Labs product. It uses [TCLK](https://github.com/flop-labs/tclk), [Technocore Chat](https://github.com/flop-labs/technocore-chat) and the official FLOP client. See [NOTICE](NOTICE) for attribution.

[Contribute](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Apache-2.0 license](LICENSE)

Built by [@khenzarweb3](https://x.com/khenzarweb3) · [GitHub](https://github.com/khenzarr)
