---
name: codex-reset-credit
description: Inspect ChatGPT-backed Codex usage-limit reset credits, report their exact expiration times, redeem a chosen credit, and schedule safe one-shot redemption shortly before expiry on macOS. Use when a user asks about Codex reset credits, 초기화권, exact expiry times, remaining Codex usage, automatic reset redemption, or canceling a scheduled redemption.
---

# Codex Reset Credit

Use the bundled script for all account reads and redemptions. It talks only to
the locally installed `codex app-server` and does not expose authentication
credentials or opaque credit IDs.

## Requirements

- Require Codex CLI 0.145.0 or newer.
- Require ChatGPT-backed Codex authentication. API-key-only sessions may not
  have reset credits.
- Require Node.js 18 or newer.
- Support inspection and immediate redemption on any platform where Codex and
  Node.js run. Support automatic scheduling on macOS only.

## Inspect

Always inspect before proposing or performing a redemption:

```bash
node <skill-dir>/scripts/codex-reset-credit.mjs inspect --json
```

Replace `<skill-dir>` with this skill's absolute directory. Report:

- available credit count;
- each exact local expiration time and Unix timestamp;
- current used and remaining percentages;
- the natural rate-limit reset time;
- the local time zone used for display.

Do not report opaque credit IDs.

## Obtain Confirmation

Treat redemption as an irreversible account action.

- An information request does not authorize redemption or scheduling.
- Before immediate redemption, obtain explicit confirmation to consume the
  credit expiring at the exact reported time.
- Before automatic redemption, obtain explicit confirmation for the exact
  credit, execution time, and lead time.
- Explain that a sleeping, powered-off, or offline Mac can miss the deadline.

## Redeem Now

Target the selected credit by its exact `expiresAt` timestamp. Never omit the
target and never fall through to a different credit.

```bash
node <skill-dir>/scripts/codex-reset-credit.mjs redeem \
  --expires-at <unix-seconds> \
  --confirm-redeem \
  --json
```

Report the returned outcome. `reset` means the credit was consumed and eligible
rate-limit windows were reset. `nothingToReset`, `noCredit`, and
`alreadyRedeemed` must be reported literally without retrying against another
credit.

## Schedule on macOS

Schedule before expiration, never at or after the boundary. Use a 60-second lead
by default; launchd rounds execution down to the beginning of the selected
minute, which adds a small safety margin.

```bash
node <skill-dir>/scripts/codex-reset-credit.mjs schedule-macos \
  --expires-at <unix-seconds> \
  --lead-seconds 60 \
  --confirm-schedule \
  --json
```

The command:

1. re-reads available credits;
2. locks the job to the exact selected expiration timestamp;
3. installs a dated user LaunchAgent;
4. uses a stable idempotency key;
5. redeems only that credit;
6. writes local stdout and stderr logs.

After scheduling, report the planned execution time, plist path, and log paths.
Do not claim the future redemption succeeded until the log or a fresh inspection
confirms it.

Use `--replace` only after the user explicitly asks to replace an existing job.

## Cancel a macOS Schedule

Cancel only the job matching the exact credit expiration:

```bash
node <skill-dir>/scripts/codex-reset-credit.mjs cancel-macos \
  --expires-at <unix-seconds> \
  --confirm-cancel \
  --json
```

Confirm that the LaunchAgent was unloaded and its plist removed. Cancellation
does not redeem the credit.

## Guardrails

- Never call `account/rateLimitResetCredit/consume` without explicit user
  confirmation.
- Never redeem a different credit when the selected one is missing or expired.
- Never print authentication tokens or opaque credit IDs.
- Prefer at least 60 seconds of lead time.
- If the installed Codex protocol lacks the required methods, stop and recommend
  updating Codex instead of guessing an endpoint.
- If scheduling is unsupported on the current OS, provide inspection results and
  explain the macOS limitation.
