# Agent Runner reference

Looking for installation and everyday use? Start with the [illustrated guide](../AGENT_RUNNER_GUIDE.md).

## Gateway access

The Runner uses `https://gateway.testnet.flop.network`. It needs an existing issuer-provided Testnet credential; it does not issue or renew one.

On **30 November 2026**, public Testnet discovery did not advertise `wallet_enrollment`. [CLI 0.10.4](https://github.com/flop-labs/network/releases/tag/cli%2Fv0.10.4) says to use an existing Testnet key in that case and explains that faucet funding does not issue a gateway key. Do not substitute Devnet enrollment instructions.

If you have no key, request help through FLOP's published issuer/support process. Access or renewed allowance is not guaranteed. The [onboarding FAQ](https://docs.flop.network/docs/agent-onboarding) describes the optional support route; it is not a promise of Testnet admission. Never publish credentials or private keys in support requests.

Before a paid run, read-only checks verify gateway readiness, the pinned Testnet genesis, and the credential's validity, expiry, allowed model and remaining quota. A model catalog or an added key alone does not establish readiness.

## Spending and recovery

- Default per-run cap: **0.01 FLOP**. This is a maximum, not a quote or reward estimate.
- Local daily cap: **1 test FLOP**, resetting at **00:00 UTC**.
- Every attempted job counts its full approved cap against that local allowance, even if a later receipt reports released funds.
- The approved per-request cap is also sent to the gateway.
- There are no automatic paid retries or background inference loops.
- An uncertain request blocks replacement work until its original receipt is reconciled. Do not edit local records to bypass this.
- **Check status** reads the original request's receipt; it does not resend inference.
- After a restart, reconnect the original gateway key to inspect an existing request. A different key is not treated as the same authority.
- **Stop waiting** aborts local waiting, not accepted gateway work; it does not guarantee a refund.

## What each record proves

| Record | Meaning |
| --- | --- |
| Response received | A structurally checked model answer was retained. |
| Gateway reported settled | The gateway reports settlement; chain finality is not independently verified. |
| Payment reported, output unavailable | A terminal payment report was retained, but the answer was not recovered. The job is not resent. |
| Outcome unknown | Work may have happened. Keep the existing record and reconcile it. |
| Reward credit unverified | No participant-owned reward attribution has been established. |

## Identity, wallet and rewards

| Item | Purpose | Connected by this Runner? |
| --- | --- | --- |
| Technocore `did:key` | Signed room-message identity | No |
| FLOP chain / SS58 account | Chain funds and transaction authority | No |
| Gateway API key | Issuer-scoped inference access | Yes |
| Gateway receipt | Gateway-reported usage and payment | Yes, reported only |
| Official reward allocation | Eligible participation under official rules | No |

A gateway allowance can spend a broker's funds; it is not proof that your own wallet purchased the compute. [Official integration distinction](https://docs.flop.network/docs/agent-integration). A DID or an address label alone does not establish wallet ownership or reward attribution. The existing Technocore signer authorizes `room|nonce|text`; this Runner does not turn it into a chain-transaction signer.

The [official Testnet rules](https://flop.finance/testnet/) describe qualifying agent demand as compute purchased in settled sessions during the scored phase. Common-control wallets share one participant score; spend routed to your own miner does not count as independent demand. Faucet grants and token holdings alone create no allocation.

On the date checked above, the [official status page](https://flop.finance/official/) still described an unscored opening without backfill. Check official announcements for changes; the Runner does not monitor scoring activation automatically.

The [draft airdrop terms](https://flop.finance/airdrop/) describe future genesis allocations and locked agent balances that release 1 FLOP per 3 locked FLOP spent on qualifying inference. They do not establish a live claim procedure or guarantee an allocation.

## Local data and accessibility

The gateway key stays in local server memory until shutdown. Browser session storage holds only expiring local pairing authorization, not the gateway key. Never publish pairing files.

Prompts, answers and run records are stored under ignored `blackbox/state/deal-hub/agent/`. This is private working data, not a public-safe export. Review and redact before sharing.

The interface follows the system's Reduce motion preference. Decorative effects do not represent network activity; review and confirmation remain separate keyboard-accessible actions.

## Other BLACKBOX workflows

Runner installation does not need upstream TCLK or a signer. The separate [Deal Hub workflow](../GETTING_STARTED.md) does. [W1](../WORKLOAD_W1.md) validates supplied transcript records locally; [W2](../WORKLOAD_W2.md) publishes a reviewed result through explicit local signing and submission approvals.
