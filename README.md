# Codex Reset Credit Skill

A Codex skill that safely:

- inspects ChatGPT-backed Codex usage-limit reset credits;
- reports exact expiration timestamps in the user's local time zone;
- redeems one explicitly selected credit;
- schedules one-shot redemption shortly before expiry on macOS.

The skill uses the local `codex app-server`. It does not read or transmit Codex
authentication tokens, and its reports omit opaque reset-credit IDs.

> [!WARNING]
> Redeeming a reset credit is irreversible. Automatic redemption requires
> explicit confirmation and the Mac must be awake, online, and signed in to
> Codex at the scheduled time.

## Requirements

- Codex CLI 0.145.0 or newer
- ChatGPT-backed Codex authentication
- Node.js 18 or newer
- macOS for automatic scheduling

Inspection and immediate redemption also work on other platforms supported by
Node.js and Codex. The account reset-credit methods are currently an
experimental Codex app-server surface and may change in future CLI releases.

## Install

Ask Codex:

```text
Install the skill from
https://github.com/SJ578Park/codex-reset-credit-skill/tree/main/skills/codex-reset-credit
```

Or copy `skills/codex-reset-credit` into your Codex skills directory.

## Use

Example prompts:

```text
Use $codex-reset-credit to show the exact expiration times of my reset credits.
```

```text
Use $codex-reset-credit to schedule the earliest credit 60 seconds before it
expires. Show me the exact plan and ask before installing it.
```

```text
Use $codex-reset-credit to cancel the scheduled redemption for the credit
expiring at 2026-07-27 08:27:21 KST.
```

The skill always inspects first and requires explicit confirmation before it
redeems a credit or installs a LaunchAgent.

## Safety design

- Targets a credit by its exact expiration timestamp.
- Refuses to fall through to a different credit.
- Uses an idempotency key for scheduled redemption.
- Schedules before the expiration boundary, never at or after it.
- Omits opaque credit IDs and authentication tokens from normal output and the
  scheduled LaunchAgent.
- Provides an exact cancellation command for each macOS schedule.

## Development

```bash
npm test
python3 /path/to/skill-creator/scripts/quick_validate.py \
  skills/codex-reset-credit
```

This project is unofficial and is not affiliated with or endorsed by OpenAI.
