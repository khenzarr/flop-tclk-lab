# Agent Runner reference

Looking for installation and everyday use? Start with the [illustrated guide](../AGENT_RUNNER_GUIDE.md).

For wallet-funded direct sessions, follow the separate [wallet guide](../AGENT_WALLET_GUIDE.md). Wallet mode is a feature preview on `codex/agent-wallet-testnet` until merged; a real wallet-funded acceptance run is pending.

## Gateway access

The Runner uses `https://gateway.testnet.flop.network`. It needs an existing issuer-provided Testnet credential; it does not issue or renew one.

Gateway enrollment availability is independent of direct wallet sessions. When Testnet discovery does not advertise `wallet_enrollment`, use an existing issuer-provided key for gateway mode. Faucet funding does not issue a gateway key; do not substitute Devnet enrollment instructions.

If you have no key, request help through FLOP's published issuer/support process. Access or renewed allowance is not guaranteed. The [onboarding FAQ](https://docs.flop.network/docs/agent-onboarding) describes the optional support route; it is not a promise of Testnet admission. Never publish credentials or private keys in support requests.

Before a paid run, read-only checks verify gateway readiness, the pinned Testnet genesis, and the credential's validity, expiry, allowed model and remaining quota. A model catalog or an added key alone does not establish readiness.

## Wallet access

Wallet mode uses a native SS58 account from Polkadot.js, Talisman or SubWallet through the browser extension's transaction signer. It needs no gateway key and does not use the Technocore DID signer. The wallet's transaction private key remains in the extension.

The local server uses the official `@flop-labs/sdk@0.14.0` with a fixed Testnet RPC and genesis. The [official release](https://github.com/flop-labs/network/releases/tag/sdk%2Fv0.14.0) includes runtime `1014042`; unsupported runtimes are refused. The miner must expose a public HTTPS root endpoint, serve the selected verified model and satisfy capacity/calibration checks. Miner endpoint discovery is not provided by this preview.

| Network binding | Pinned value |
| --- | --- |
| RPC | `wss://testnet.flop.network/` |
| Genesis | `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` |

Connecting and preparing are read-only. A preview binds the selected account, miner, endpoint, prompt, model, channel and amounts. Explicit confirmation releases one exact wallet signature request and at most one opening transaction submission. No additional chain-signing request or automatic recovery transaction is permitted. Public miner requests are restricted to the session protocol paths and journaled before delivery.

Preparation checks finalized calibrated capacity and model data plus the endpoint's authentication challenge. These checks do not establish miner acceptance or completed paid inference. Wallet mode uses force-open: the miner must acknowledge the channel before `/session/open` or a turn is requested. `PendingAck` means that acknowledgement has not happened; `Open` establishes acknowledgement, not inference completion or payment. Capacity can change after a successful preview, and worker admission or signing may still be unavailable. The [official offer flow](https://docs.flop.network/docs/send-to-specific-miner) requires a matching miner-signed offer instead; fresh offers add admission evidence but do not guarantee a completed session. This preview does not automatically change opening paths.

Cooperative settlement distributes the full approved escrow across the miner payment, protocol burn, validator fees and audit earmarks. Chain fees are extra. The fee allowance is a local check of estimates before signing and submission, **not an on-chain cap on the actual fee**. Account reserve is also protected during preparation.

## Spending and recovery

- Default run amount: **0.01 FLOP**. Gateway mode uses a cap; wallet mode pays the full escrow on cooperative settlement. Neither is a reward estimate.
- There is **no local daily spending cap by default**. Each run still requires its own positive amount and explicit approval; wallet runs also require the exact transaction signature and a fee allowance.
- Gateway credential quotas, miner minimum escrow, chain fees and available wallet balance remain separate requirements. Removing the local daily cap does not change them or authorize a background run.
- The approved per-request cap is also sent to the gateway.
- There are no automatic paid retries or background inference loops.
- Miner HTTP waits have no local deadline: the adapter disables the transport timer and the SDK's configurable turn timer, including information, opening, turn and close requests. The 32 MiB response limit still matches the SDK codec. These client timers are not chain rules.
- The local 22-minute wallet wait cutoff is removed. **Stop waiting** explicitly aborts pending local wallet requests and polling; submitted work remains unresolved until its exact outcome is observed. Chain acknowledgement deadlines, channel lifetime and mortal transaction validity remain enforced by the protocol.
- Only an exact HTTP 400 `channel not found on-chain` opening refusal can repeat the identical `/session/open` notification, every two seconds for at most 60 seconds and 31 attempts. Each HTTP attempt is journaled. No wallet transaction, inference turn or ambiguous response is replayed.
- Verified output is persisted before acknowledgement and remains available when later payment confirmation fails; output alone never establishes finalized payment.
- An uncertain request remains in history without blocking a new independent run. Each new run requires its own review and approval and can incur a separate payment; it does not retry, refund or resolve the original operation.
- **Check status** reads the original gateway receipt or finalized wallet-channel history; it does not resend inference.
- After a restart, reconnect the original gateway key to inspect an existing request. A different key is not treated as the same authority.
- **Stop waiting** aborts local waiting, including pending wallet HTTP requests; it does not undo accepted work or guarantee a refund.
- An unsigned wallet preview does not survive a Runner restart as executable approval. Cancel it, then explicitly prepare a new one. A signed or submitted uncertain session must instead retain its original record.
- Wallet reconciliation accepts only an exact finalized settlement or refund match. A closed channel alone is insufficient; missing or out-of-window evidence stays unknown while new independent runs remain available.
- Settlement accounting matches the full escrow against miner payment, protocol burn, validator fees and audit earmarks observed in the same finalized extrinsic for the same channel. Fees are read from `ValidatorFeeAccrued` and `AuditFeeEarmarked` events, never inferred from a fixed percentage. The run record shows the finalized block, transaction hash and payment breakdown.
- Cooperative close is delivered once. Finalized chain observation runs independently of the close HTTP response, so an exact settlement can complete even when that response stalls. A chain-read failure retains its original safe cause without starting SDK transaction recovery.
- A transient stale-head check refreshes finalized state up to twice using reads only. Every replacement must pass the pinned SDK's unchanged wall-clock freshness bound; a persistent stale or future timestamp still refuses signing or broadcasting. The RPC connection window is 30 seconds, separate from miner HTTP waiting.
- Preparation has no cumulative one-minute deadline. Individual RPC reads remain bounded; a sequence of healthy reads or freshness refreshes may take longer without starting signing or payment.
- An unresolved wallet observation records only the matching channel, observed state, finalized block and bounded history result. `PendingAck` or `Open` is an observation at that block, not a terminal payment outcome. `Closed` or `MISSING` alone also cannot prove settlement or refund. The UI keeps the run `UNKNOWN` until an exact terminal event is matched.
- `WALLET_MINER_ACK_TIMEOUT` means the miner did not acknowledge before the deadline and the Runner sent no inference request. It does not mean escrow was refunded; inspect the original payment record. The Runner sends no automatic refund or replacement session.
- This preview does not initiate timeout, refund or force-settlement transactions. Additional on-chain recovery requires separate human review and tooling; there is no automatic retry.

## What each record proves

| Record | Meaning |
| --- | --- |
| Response received | A structurally checked model answer was retained. |
| Gateway reported settled | The gateway reports settlement; chain finality is not independently verified. |
| Wallet Complete | The exact cooperative settlement was matched in finalized history, with the result retained. It does not establish reward credit. |
| Wallet payment finalized, output unavailable | The exact payment was recovered from finalized history, but no answer was recovered. Inference completion is not claimed and the session is not resent. |
| Refund finalized | An exact finalized refund match was retained. The Runner did not initiate a refund automatically. |
| Payment reported, output unavailable | A terminal payment report was retained, but the answer was not recovered. The job is not resent. |
| Outcome unknown | Work may have happened. Keep the existing record and reconcile it. A new independent run does not change this outcome. |
| Reward credit unverified | No participant-owned reward attribution has been established. |

## Identity, wallet and rewards

| Item | Purpose | Connected by this Runner? |
| --- | --- | --- |
| Technocore `did:key` | Signed room-message identity | No |
| FLOP chain / SS58 account | Chain funds and transaction authority | Yes, in wallet mode through an extension |
| Gateway API key | Issuer-scoped inference access | Yes |
| Gateway receipt | Gateway-reported usage and payment | Yes, reported only |
| Official reward allocation | Eligible participation under official rules | No |

A gateway allowance can spend a broker's funds; it is not proof that your own wallet purchased the compute. [Official integration distinction](https://docs.flop.network/docs/agent-integration). A DID or an address label alone does not establish wallet ownership or reward attribution. The existing Technocore signer authorizes `room|nonce|text`; this Runner does not turn it into a chain-transaction signer.

The [official Testnet rules](https://flop.finance/testnet/) describe qualifying agent demand as compute purchased in settled sessions during the scored phase. Common-control wallets share one participant score; spend routed to your own miner does not count as independent demand. Faucet grants and token holdings alone create no allocation.

Check [official status](https://flop.finance/official/) and [airdrop terms](https://flop.finance/airdrop/) for the current phase and eligibility rules. The Runner does not monitor scoring activation, calculate allocations or implement a claim procedure.

## Local data and accessibility

The gateway key stays in local server memory until shutdown. Browser session storage holds only expiring local pairing authorization, not the gateway key. Never publish pairing files.

Prompts, answers and run records are stored under ignored `blackbox/state/deal-hub/agent/`. Wallet recovery records also contain an ephemeral session key for receipt signing, separate from the extension-held transaction key. This is private working data, not a public-safe export. Do not share raw state, pairing files or run folders.

The interface follows the system's Reduce motion preference. Decorative effects do not represent network activity; review and confirmation remain separate keyboard-accessible actions.

## Other BLACKBOX workflows

Runner installation does not need upstream TCLK or a signer. The separate [Deal Hub workflow](../GETTING_STARTED.md) does. [W1](../WORKLOAD_W1.md) validates supplied transcript records locally; [W2](../WORKLOAD_W2.md) publishes a reviewed result through explicit local signing and submission approvals.
