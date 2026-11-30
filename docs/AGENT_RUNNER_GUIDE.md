# Your first BLACKBOX Agent run

**Install → Open → Connect → Review → Read the result.**

This step-by-step guide is for the local Agent Runner on **Windows**. The gateway walkthrough uses the normal `main` branch. For the wallet feature preview, follow [the wallet guide](AGENT_WALLET_GUIDE.md), including its branch-selection step.

The visuals below are **annotated illustrations of gateway mode**, not screenshots or proof of a live run. They contain example data only.

## 1. Install the tools

Already have Git, Node.js 24 and pnpm 11.25.0? Skip to step 2.

1. Install [Git for Windows](https://git-scm.com/install/windows) with the default options.
2. Install **Node.js 24 LTS** using the Windows installer from [nodejs.org](https://nodejs.org/en/download). npm comes with it.
3. Close and reopen PowerShell, then run:

   ```powershell
   git --version
   node --version
   npm install --global pnpm@11.25.0
   pnpm --version
   ```

**You should see:** a Git version, a Node version beginning with `v24`, and pnpm `11.25.0`. If installation reports a permissions or existing-file error, use the [official pnpm installation help](https://pnpm.io/installation); do not overwrite an existing tool with `--force`.

## 2. Download BLACKBOX

In PowerShell, go to the folder where you keep projects and run:

```powershell
git clone https://github.com/khenzarr/flop-tclk-lab.git
cd flop-tclk-lab
pnpm install --frozen-lockfile
```

**You should see:** dependency installation finish without an error. You do not need the old upstream bootstrap or a signer for the Runner.

## 3. Open the Agent

```powershell
pnpm agent
```

The browser opens **http://127.0.0.1:8787/agent**. Leave PowerShell open while using the Agent. Next time, double-click **Agent.cmd** in the project folder instead.

**You should see:** the BLACKBOX Agent screen with **Connect FLOP access** and **What shall we work on?** If the browser does not open, visit the address above and use the local pairing-file fallback shown by the launcher.

## 4. Connect FLOP access

Choose **Gateway key** for the walkthrough below. Prefer to pay from your own Testnet account? Choose **FLOP wallet** and follow [these wallet steps](AGENT_WALLET_GUIDE.md). Wallet mode does not need a gateway API key, but it does need a compatible extension and a serving miner's public session details.

1. Under **Connect FLOP access**, enter your **existing FLOP Testnet gateway API key**.
2. Select **Connect**. The field clears; you will need to enter the key again after restarting the Runner.

![Illustrated access setup: enter an existing gateway API key, then select Connect. Never enter wallet or DID secrets.](assets/agent/01-connect.png)

**You should see:** the key is added for this launch. The Runner checks validity, expiry, model scope and quota before sending a paid request. Adding a key alone does not verify it.

**No gateway key?** The Runner does not issue keys, and faucet funding does not provide one. You can still draft a task, or use the separate wallet path when its requirements are met. See [how gateway access works](reference/AGENT_RUNNER_DETAILS.md#gateway-access).

## 5. Review and run one task

1. Choose **Custom task**, **Release summary** or **Explain logs**.
2. Add your input. For a first task, try: “Summarize these public release notes in three bullets.” Paste public notes below it.
3. Choose an available **Model**. Open **Spending limit** to inspect the cap; the default is **0.01 test FLOP**.
4. Select **Review run**. Check the exact content, model and maximum cost in the right-hand panel.
5. If everything is correct, select **Confirm and run** once.

![Illustrated task review: inspect the exact prompt, model and cap before selecting Confirm and run.](assets/agent/02-review.png)

**You should see:** the run moves from review to waiting for a response. Reviewing alone sends no inference request. Remove secrets before running: your input goes to the selected FLOP model.

## 6. Read the result

Read **Model response**, then open **Run record** for the request and payment information. **My runs** keeps previous records on this computer.

![Illustrated result record separating example model output from unverified gateway payment and reward credit.](assets/agent/03-result.png)

| What you see | What it means / what to do |
| --- | --- |
| **Response received** | The model answer was saved. Payment status is separate. |
| **Outcome unknown** | Open the existing record and select **Check status**. The original run is not resent. You can review and approve a new independent run with its own payment. |
| Gateway reports settled | This is the gateway's report, not independent chain or reward verification. |
| **Stop waiting** | Stops local waiting; it does not undo accepted work or guarantee a refund. |

## If you get stuck

| Problem | Next step |
| --- | --- |
| Git, Node or pnpm is not recognized | Close and reopen PowerShell after installation. |
| Local connection required | Reopen **Agent.cmd**; use the new pairing file only if automatic connection fails. |
| Port 8787 is in use | Use the instance you already opened, or close its terminal before restarting. |
| FLOP connection unavailable | Wait and select **Refresh**. A valid key cannot make an unavailable gateway ready. |
| Key expired or refused | Request help from the gateway issuer. New access is not guaranteed. |
| Previous payment pending | Open that record in **My runs** and select **Check status**. It remains in history without blocking a new independent run. |

There is **no local daily spending cap**. You still choose and approve the amount for every run; gateway quotas, miner minimum escrow and available balance still apply. The Runner does not connect a Technocore DID or claim an airdrop. [Limits and recovery details](reference/AGENT_RUNNER_DETAILS.md).

[Back to the README](../README.md) · [All documentation](README.md)
