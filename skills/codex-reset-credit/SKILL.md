---
name: codex-reset-credit
description: Inspect ChatGPT-backed Codex usage-limit reset credits, report their exact expiration times, redeem a chosen credit, and schedule safe one-shot redemption shortly before expiry on macOS, Windows, and Linux. Use when a user asks about Codex reset credits, 초기화권, exact expiry times, remaining Codex usage, automatic reset redemption, or canceling a scheduled redemption.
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
  Node.js run. Support automatic scheduling on macOS, Windows, and Linux.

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
- Explain that a sleeping, powered-off, or offline computer can miss the deadline.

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

## Schedule Automatic Redemption

Schedule before expiration, never at or after the boundary. Use a 60-second lead
by default. Subtract the lead from the exact Unix expiry, then round down to
the start of that minute. Show this execution time in the user's local time
zone before asking for confirmation.

Use `schedule-macos`, `schedule-windows`, or `schedule-linux` for the current
platform. For example, on macOS:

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
3. installs a dated user job (launchd, Task Scheduler, or a systemd user
   timer with `at` as the fallback);
4. uses a stable idempotency key;
5. redeems only that credit;
6. writes local stdout and stderr logs.

After scheduling, report the planned execution time, job name or plist path,
and log paths. The Windows account must be signed in. On Linux the chosen
scheduler must be running at the scheduled time.
Do not claim the future redemption succeeded until the log or a fresh inspection
confirms it.

Use `--replace` only after the user explicitly asks to replace an existing job.

## Cancel a Schedule

Ask for explicit confirmation to cancel the job matching the exact credit
expiration. Use `cancel-macos`, `cancel-windows`, or `cancel-linux` for the
current platform. For example, on macOS:

```bash
node <skill-dir>/scripts/codex-reset-credit.mjs cancel-macos \
  --expires-at <unix-seconds> \
  --confirm-cancel \
  --json
```

Report whether the matching job was removed or no job was found.
Cancellation does not redeem the credit.

## Guardrails

- Never call `account/rateLimitResetCredit/consume` without explicit user
  confirmation.
- Never redeem a different credit when the selected one is missing or expired.
- Never print authentication tokens, Codex account IDs, or opaque credit IDs.
- Prefer at least 60 seconds of lead time.
- If the installed Codex protocol lacks the required methods, stop and recommend
  updating Codex instead of guessing an endpoint.
- If scheduling is unsupported on the current OS, provide inspection results and
  explain which scheduler or platform is required.
