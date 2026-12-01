# Pay for a task with a FLOP Testnet wallet

**Connect → Choose a miner → Review → Approve in your wallet → Keep the record.**

This is the wallet feature preview on `codex/agent-wallet-testnet`. One real manual wallet-funded inference and exact finalized cooperative settlement were verified on Testnet on 2026-12-01. Automated tests also use isolated fixtures. Reward attribution remains unverified. The illustrated [gateway guide](AGENT_RUNNER_GUIDE.md) remains a separate payment path.

## Before you start

You need:

- The [Runner's Windows tools](AGENT_RUNNER_GUIDE.md#1-install-the-tools): Git, Node.js 24 and pnpm 11.25.0.
- **Polkadot.js, Talisman or SubWallet**, installed in the browser that opens the Runner, with a dedicated native FLOP Testnet / SS58 account. An EVM address alone is not supported.
- Enough **test FLOP** for the session escrow, chain fees and the account's minimum reserve. Funding a wallet is separate from connecting it; BLACKBOX does not claim faucet funds for you.
- An independent serving miner's **SS58 account**, **public HTTPS session endpoint** and **exact verified model name or hash**. Obtain these from the miner operator. The miner must serve that model and have active calibration. BLACKBOX does not discover endpoints automatically or make an unavailable miner ready.

No gateway API key, Technocore DID, Python signer or upstream TCLK bootstrap is needed. Never paste a seed phrase, private key or miner token into BLACKBOX.

## 1. Open the wallet preview

For a new checkout:

```powershell
git clone --branch codex/agent-wallet-testnet https://github.com/khenzarr/flop-tclk-lab.git
cd flop-tclk-lab
pnpm install --frozen-lockfile
pnpm agent
```

Already have the project? With your existing work saved, fetch and switch to `codex/agent-wallet-testnet`, install its locked dependencies, then run `pnpm agent`. Do not discard local changes to switch branches.

Open **http://127.0.0.1:8787/agent** in the browser with your wallet extension. Keep the terminal open. A browser preview without extensions can use gateway mode, but cannot show your wallet accounts.

## 2. Connect your Testnet account

1. Select **FLOP wallet** under **Payment source**.
2. Choose your extension, then select **Connect wallet**.
3. Allow the extension to share the intended account with the local app.
4. Select that account under **Choose account**.

**You should see:** the public account, reported spendable balance and a finalized Testnet block. Connecting is read-only: it does not sign a transaction, reserve chain funds or prove reward eligibility. Your transaction key stays in the extension.

## 3. Choose the work and miner

1. Under **Choose a serving miner**, enter the operator's **Miner SS58 account** and **Miner session endpoint**. Use the public HTTPS root address, without `/session/open`, a query or a fragment. Local/private endpoints are refused.
2. Choose **Custom task**, **Release summary** or **Explain logs**, then add public input.
3. Enter the exact **Verified model name or hash** supplied by the operator.
4. Open **Spending limit** and choose the escrow amount. Set a separate **Chain fee allowance**.

**Understand the amount:** cooperative settlement distributes the **full escrow** across the miner payment, protocol burn, validator fees and audit earmarks shown by finalized events. It is not a metered maximum with unused capacity automatically refunded. Chain fees are additional. The fee allowance is checked against estimates before signing and again before submission; it is **not an on-chain maximum fee guarantee**.

The miner's force-open minimum can exceed the default amount. BLACKBOX will refuse an insufficient escrow; it will not raise your amount automatically. There is **no local daily spending cap**. Every session still needs your chosen escrow, fee allowance, explicit approval and wallet signature. The miner's minimum and your available balance still apply.

## 4. Review before signing

Select **Review run**. BLACKBOX reads the network, account, calibrated capacity and model data, checks that the endpoint supplies a session authentication challenge, and prepares the exact session. It does not sign or send an inference request.

A reachable endpoint, active calibration and a successful preview do **not** mean the miner has accepted a session or can complete paid inference. This preview uses **force-open**: after your approved opening transaction, the miner must acknowledge the channel before the Runner requests inference. Available capacity can change between review and acknowledgement. A fresh miner-signed offer supplies additional admission evidence in the [official offer flow](https://docs.flop.network/docs/send-to-specific-miner); this preview does not switch to that payment path automatically. Neither an offer nor a preview proves completed paid work.

Check the right-hand panel:

- Your account, serving miner, endpoint and model.
- **Escrow (full payment)**, minimum escrow, estimated chain fee and fee allowance.
- Channel, model hash, lifetime and approval expiry.
- **Exact content to send**, with no secrets in it.

If anything is wrong, choose **Edit task** or **Cancel unsigned wallet preview**. An unsigned preview may also expire. After restarting the Runner, cancel the old unsigned preview and explicitly prepare a new one; it cannot resume automatically.

## 5. Approve one session

Select **Confirm and run** only when the preview is correct. The wallet asks you to approve one FLOP Testnet channel-opening transaction for that exact session. Review the transaction in the extension before accepting it.

After approval, the Runner can submit that transaction once, wait for the miner's channel acknowledgement, request one verified turn from the chosen miner and attempt cooperative settlement. A channel in **PendingAck** has not been accepted by the miner; a channel in **Open** has been acknowledged, but this alone proves neither inference nor payment. The Runner will not automatically start another session or request another chain signature. Refusing the wallet prompt does not trigger a replacement request.

The miner may briefly read a chain node that is behind the opening transaction. Only its exact HTTP 400 `channel not found on-chain` refusal allows the same opening notification to be sent again, with fresh authentication, for up to 60 seconds. Each attempt is recorded. This does not repeat the wallet transaction or inference; any other refusal or uncertain response stops the attempt.

**This step spends test funds.** It is deliberately separate from connecting and reviewing.

## 6. Read the result and payment record

Read **Model response**, then open **Run record** or **My runs**.

Once the model response is verified, it is saved before payment acknowledgement. If later acknowledgement or settlement fails, the answer remains visible as **Response saved · payment unknown**. This does not establish settlement; **Check status** can subsequently match the exact finalized payment without repeating the task.

| Status | Meaning / next action |
| --- | --- |
| **Complete** | The result and the exact cooperative settlement were matched in finalized Testnet history. Reward credit is still unverified. |
| **Payment finalized · output unavailable** | Payment was matched in finalized history, but the answer was not recovered. The task is not run again. |
| **Outcome unknown** | Open the existing record and select **Check status**. The original operation cannot be resubmitted. You can separately review and approve a new independent session with its own payment. |
| **Refund finalized** | An exact refund event was found in finalized history. Chain fees may still have been spent. The Runner did not initiate a refund automatically. |
| **Stop waiting** | Explicitly aborts local wallet waiting and pending requests. Submitted work remains unresolved until checked; it does not close escrow or send a refund. |
| Disconnect | Stops the browser's account connection and polling; it does not undo submitted work, close escrow or guarantee a refund. |

**Check status is read-only.** This preview has no automatic timeout, refund or force-settlement transaction. If the cooperative flow cannot finish, recovery may require a separately reviewed official tool and an explicit human action. A new independent run does not resolve, refund or rewrite the uncertain operation; both records remain in history. The read-only history scan is bounded; an old session may remain unresolved here even if later recovery happened elsewhere.

For an unresolved wallet record, **Check status** can show the observed channel state and its exact finalized block. **PendingAck** means the miner had not acknowledged at that block; **Open** means it had acknowledged. **Closed** or a missing channel alone does not establish a refund or settlement. Payment remains **Outcome unknown** until an exact terminal event is matched. These observations preserve the original record and do not block a new independent run.

## If you get stuck

| Problem | Next step |
| --- | --- |
| No supported extension detected | Open the local address in the browser where the extension is installed, then reload. |
| Wallet extension authorization did not complete | Open the wallet from the same browser's toolbar, unlock it and check account access for `127.0.0.1`, then reconnect. If no permission window appears, check the extension itself; this message does not establish why authorization failed. |
| Talisman has not authorized the local site | Choose **Connect wallet** and approve the account-sharing request in Talisman's popup. A site that has never been authorized may be absent from **Connected Sites**; that list cannot create the initial permission. If no authorization window appears in the embedded browser, continue in the browser where your wallet's approval popup works. This does not require importing a DID or changing the account. |
| Wallet account list could not be read | The extension responded, but account enumeration failed. This does not prove site authorization succeeded. Check native SS58 account access for the exact local site `127.0.0.1:8787` in the extension, then reconnect. |
| Local Agent could not finish reading the shared account | Account enumeration succeeded. Check the launcher/local connection and retry the account read; a wallet reinstall is not implied. |
| No account appears | Share a native SS58 Testnet account with the app in the extension. An EVM-only account is insufficient. |
| Miner unavailable or not ready | Confirm its public root endpoint, model and active calibration with the operator. No escrow is opened during this check. |
| Miner connection is slow | Miner HTTP requests have no local time limit, including preflight, information, turn and close. A transient connection failure may reconnect the unfunded GET once; slow requests are not cut off by a timer. Invalid challenges, refused DNS and redirects are not retried. |
| Miner acknowledgement deadline elapsed | The miner did not accept the force-open before its deadline, so no inference request was sent. Open the original record and use **Check status**; the Runner does not send an automatic refund. |
| Escrow below minimum | Review the displayed minimum and choose an amount explicitly within your budget. |
| Balance or fee allowance insufficient | Check test funds, reserve and fee estimate. BLACKBOX will not top up or increase the amount for you. |
| Testnet runtime unsupported | Wait for a reviewed SDK update. Do not bypass the runtime or genesis guard. |
| Finalized head stale or unverifiable | Check the Testnet RPC and local clock. Approval is refused while a safe transaction lifetime cannot be established; do not bypass the check. |
| Account changed after review | Cancel the unsigned preview and prepare again for the intended account. |
| Pending payment after a restart | Keep the existing record and use **Check status**. A new independent session has its own approval and payment; it does not resend or settle the old one. |

## What this does and does not prove

Wallet mode uses the official [FLOP SDK 0.14.0](https://github.com/flop-labs/network/releases/tag/sdk%2Fv0.14.0), pinned in the lockfile, against `wss://testnet.flop.network/`. It checks the expected Testnet genesis and the SDK's supported runtime versions. Runtime `1014042` passed the read-only compatibility check during this implementation; that is not proof of a completed paid run.

A wallet transaction establishes payment authority for that session. It does not link a Technocore DID, enroll you in a rewards program or guarantee an airdrop. Spend directed to a miner under your control is not independent demand. Check the current [official Testnet rules](https://flop.finance/testnet/) before interpreting activity as eligible participation.

Prompts, answers and recovery material are private local working data under ignored `blackbox/state/deal-hub/agent/`. Recovery material includes an ephemeral session key used for receipts, separate from the wallet transaction key. **Do not publish raw state files, pairing files or run folders.**

[Runner setup](AGENT_RUNNER_GUIDE.md) · [Limits and recovery reference](reference/AGENT_RUNNER_DETAILS.md) · [README](../README.md)
