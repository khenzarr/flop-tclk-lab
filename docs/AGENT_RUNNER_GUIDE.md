# BLACKBOX Agent Runner: step-by-step guide

Status: feature preview on [`codex/agent-runner`](https://github.com/khenzarr/flop-tclk-lab/tree/codex/agent-runner), separate from the released BLACKBOX on `main`. Access and reward information was checked on **30 November 2026** and can change.

## Before you begin

You need Windows, Git, Node.js 22 or later, pnpm 11.25.0, and an **existing valid FLOP Testnet gateway API key**. A dedicated chain wallet or a Technocore DID alone does not provide that key. The Runner does not require the old TCLK upstream bootstrap, a Python signer, a second web server, or your private key.

This version is a local interface for gateway inference. It does **not** connect your DID or wallet, claim faucet funds, sign chain transactions, establish your account's reward credit, or claim an airdrop. An API receipt is gateway-reported evidence, not independent chain verification.

## 1. Get supported Testnet access

1. Check [FLOP's official links](https://flop.finance/official/) and confirm you are using Testnet. Its inference gateway is `https://gateway.testnet.flop.network`.
2. Read the public gateway [discovery response](https://gateway.testnet.flop.network/v1). If it does not advertise `wallet_enrollment`, do not guess an enrollment URL or use the Devnet enrollment path.
3. Use an existing Testnet key issued through FLOP's supported access process. If you have none, this preview cannot complete onboarding: ask the official gateway issuer through the project's published access-support process. An access request does not guarantee a key. Do not send seeds, private keys or bearer credentials in support requests.
4. Prefer an already issued key limited to your intended model and spend. This Runner does not mint or renew credentials.

As of the date above, public Testnet discovery did not advertise wallet enrollment. [CLI 0.10.4 release notes](https://github.com/flop-labs/network/releases/tag/cli%2Fv0.10.4) explicitly distinguish existing Testnet keys from faucet funding. The [agent integration guide](https://docs.flop.network/docs/agent-integration) explains the difference between wallet funds and gateway allowance; its Devnet examples are not Testnet enrollment instructions.

## 2. Open the Runner

For a new checkout, select the Runner feature branch explicitly:

```powershell
git clone --branch codex/agent-runner --single-branch https://github.com/khenzarr/flop-tclk-lab.git
cd flop-tclk-lab
pnpm install --frozen-lockfile
pnpm agent
```

If you already have this checkout, keep your existing work safe and select `codex/agent-runner` before installing dependencies and starting the Runner. A clone of `main` does not contain this feature preview. Do not paste pairing files, job history or credentials into GitHub issues.

On Windows you can instead double-click `Agent.cmd`. It installs locked dependencies if missing and opens `http://127.0.0.1:8787/agent`. Keep its console open. The local launcher authorizes this page automatically. Only if that handoff fails, select the connection file shown by the launcher. That file is local connector authorization, not a DID, wallet or gateway key.

The interface follows your system's **Reduce motion** preference. Decorative orbit and pointer effects do not represent network activity. Task review and confirmation remain separate actions, and all controls work with a keyboard.

## 3. Add the gateway key

1. In **Connect FLOP access**, enter your Testnet gateway API key and choose **Connect**.
2. The field clears immediately. The key remains in the local server's memory until that process stops. It is not saved in browser storage or job files. You must re-enter it after a restart.
3. **Key added** is not a claim that the key is valid. Before a paid request, the Runner checks credential validity, expiry, scope and quota using a read-only gateway request.

Never enter a seed phrase, DID private key, wallet keystore password or miner token in this field. The gateway key is sent only from the local server to the fixed official Testnet gateway. It is not sent to the hosted BLACKBOX site.

## 4. Review and run one useful task

1. Choose **Custom task**, **Release summary** or **Explain logs**.
2. Enter the task input. Remove secrets first; the selected FLOP model receives this content. Built-in instructions request an English answer.
3. Select an available model. If the gateway is unavailable or its Testnet identity cannot be verified, execution remains blocked.
4. Review the per-run **Spending limit**. The default is 0.01 FLOP. It is a maximum, not a price or reward estimate. The local daily maximum is 1 test FLOP and resets at 00:00 UTC.
5. Choose **Review run**. Inspect the exact prompt, model and maximum cost.
6. Choose **Confirm and run** once. Editing a reviewed task invalidates its approval.

Each attempted job consumes its full approved maximum from the local daily allowance, even if a later gateway receipt says its reservation was released. The gateway also receives the per-request spending cap. Double-clicking does not submit a second paid request. There are no automatic paid retries or background inference loops.

## 5. Read the result and payment state

- **Output received:** a structurally checked model answer was retained. This does not prove payment settlement.
- **Gateway reported settled:** the gateway's receipt reports settlement. The Runner has not independently verified chain finality, your wallet as payer, or reward attribution.
- **Outcome unknown:** work may already have happened. New spending is blocked; use **Check status** for the original request. Do not create a replacement job to bypass it.
- **Payment reported, output unavailable:** the gateway reports a terminal payment state, but the answer was not recovered. The Runner does not resend the job to obtain it.
- **Stop waiting:** aborts local waiting. It does not undo accepted work or guarantee a refund.

Open **Run record** for request, receipt and channel details. Task input, output and history are local files under ignored `blackbox/state/deal-hub/agent/`; they are not public-safe exports. Do not commit or share them without review. To reconcile after restart, use the original gateway key; a different key is not treated as the same authority.

## 6. Understand DID, wallet and rewards

| Item | Purpose | Connected by this Runner? |
| --- | --- | --- |
| Technocore `did:key` | Public identity for signed room messages | No |
| FLOP chain account / SS58 address | Holds chain funds and authorizes payments | No |
| Gateway API key | Authorizes inference within issuer-defined scope and quota | Yes |
| Gateway receipt | Reports usage and settlement for that credential | Yes, reported only |
| Official allocation / reward record | Establishes eligible participation under official rules | No |

A DID is not a wallet balance or payout instruction. An SS58 address represents a chain account; an Ethereum `0x` address should not be assumed to be a FLOP account. This Runner never derives a chain wallet from your DID or migrates its key. A public DID/address label without the necessary ownership proof and recognized protocol binding would not establish reward attribution.

The existing Technocore signer authorizes `room|nonce|text`. It must not silently become a chain-transaction signer. A future wallet-funded mode needs an explicit account choice, local wallet authorization, independent miner selection, exact spending approval, finalized payment verification, and the official participant/beneficiary attribution rule. That work is separate from the current gateway preview.

According to the [official Testnet rules](https://flop.finance/testnet/), eligible agent demand is compute purchased in settled sessions during the scored phase. Common-control wallets do not create extra participant scores; spending routed to your own miner is excluded as independent demand. Faucet grants and token holdings alone earn no allocation.

The [official status page](https://flop.finance/official/) still described the opening as unscored on the date above, with no backfill before the future announced activation block. This interface does not monitor activation automatically.

The [draft airdrop terms](https://flop.finance/airdrop/) describe an allocation list published before genesis, balances placed in participants' accounts at genesis, and locked agent allocations that release 1 FLOP for every 3 locked FLOP spent on qualifying inference. These are draft future terms, not a currently available claim button. This Runner cannot promise an allocation, nominate a payout wallet, or execute a mainnet claim.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| Local connection required | Reopen `Agent.cmd`; use the connection-file fallback only if automatic handoff fails. |
| Port 8787 is in use | Use the existing BLACKBOX instance or close the one you intentionally started. Do not start multiple runners. |
| Gateway unavailable | Wait and refresh. A model list alone does not prove inference or settlement readiness. |
| Access refused / expired | Request support through FLOP's published access-support process; renewal or restored access is not guaranteed. Faucet funds do not renew gateway access. |
| Payment pending or unknown | Open the existing run and choose **Check status**. No new paid request is sent. |
| Daily limit reached | Review existing records; the local day resets at 00:00 UTC. Do not alter job files to bypass the limit. |

## Release and communication scope

Before a public launch post, publish the reviewed code and guide, complete browser acceptance, and qualify a real session with supported access. Describe this preview as a **local gateway task runner with bounded spending and receipt tracking**. Do not describe it as a wallet-connected or reward-ready agent until those capabilities are implemented and verified.
