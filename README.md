<a name="korean"></a>

# Codex 초기화권 스킬

**언어:** 한국어 · [English](#english)

ChatGPT 계정으로 사용하는 Codex의 **사용량 초기화권(reset credit)**을
안전하게 조회하고 관리하는 Codex 스킬입니다.

- 보유한 초기화권과 정확한 만료 시각을 확인합니다.
- 현재 Codex 사용량과 자연 초기화 시각을 확인합니다.
- 사용자가 명시적으로 선택한 초기화권만 사용합니다.
- macOS, Windows, Linux에서 만료 직전 한 번만 자동으로 사용하도록 예약합니다.
- 예약된 자동 사용을 취소할 수 있습니다.

이 스킬은 로컬 `codex app-server`와만 통신합니다. Codex 인증 토큰을 읽거나
외부 서버로 전송하지 않으며, 일반 출력과 예약 정보에 초기화권의 불투명한
내부 ID를 노출하지 않습니다.

> [!WARNING]
> 초기화권 사용은 되돌릴 수 없습니다. 즉시 사용과 자동 사용 예약은 반드시
> 사용자의 명시적 확인을 받은 뒤에만 실행됩니다. 자동 사용 시점에 컴퓨터가
> 깨어 있고, 인터넷에 연결되어 있으며, Codex에 로그인된 상태여야 합니다.

## 핵심 동작

| 기능 | macOS | Windows | Linux |
| --- | --- | --- | --- |
| 초기화권 및 정확한 만료 시각 조회 | 지원 | 지원 | 지원 |
| 선택한 초기화권 즉시 사용 | 지원 | 지원 | 지원 |
| 만료 전 자동 사용 예약 | 지원 (`launchd`) | 지원 (작업 스케줄러) | 지원 (systemd 사용자 타이머 또는 `at`) |
| 자동 사용 예약 취소 | 지원 | 지원 | 지원 |

## 만료 시각은 어떻게 확인하나요?

날짜가 표시된 화면을 스크래핑하지 않습니다. Codex CLI가 제공하는 로컬
app-server에 연결해 다음 순서로 확인합니다.

1. `codex app-server --stdio`를 시작합니다.
2. `experimentalApi: true`로 로컬 세션을 초기화합니다.
3. `account/rateLimits/read` RPC를 호출합니다.
4. 응답의 `rateLimitResetCredits.credits[]`에서 `grantedAt`, `expiresAt`,
   `status`를 읽습니다.
5. 초 단위 Unix timestamp인 `expiresAt`을 사용자의 로컬 시간대로
   변환합니다.

예를 들어 다음 값은:

```json
{
  "grantedAt": 1782516441,
  "expiresAt": 1785108441,
  "status": "available"
}
```

한국 표준시에서 다음 시각을 뜻합니다.

```text
2026-07-27 08:27:21 KST
```

따라서 UI가 `7월 27일` 또는 `08:27`까지만 보여주더라도 스킬은 초 단위
만료 시각을 확인할 수 있습니다.

## 같은 만료일이라도 사용자마다 시간이 다른가요?

네, 다를 수 있습니다. 초기화권은 날짜만 저장하는 것이 아니라 각 권마다
초 단위 `grantedAt`과 `expiresAt`을 따로 가집니다.

개발 과정에서 확인한 초기화권들은 모두 다음 관계를 보였습니다.

```text
expiresAt = grantedAt + 30일
```

따라서 같은 날짜에 만료되더라도 발급 시각이 다르면 실제 만료 시각도 다를
수 있습니다.

```text
사용자 A: 2026-07-27 08:27:21
사용자 B: 2026-07-27 15:42:03
```

다만 “항상 발급 후 30일”은 실제 데이터에서 관찰한 현재 동작입니다.
OpenAI가 공개적으로 보장한 영구 정책은 아니며 변경될 수 있습니다.

## 자동 사용은 만료 몇 분 전에 실행되나요?

기본값은 **60초 전**입니다. 모든 플랫폼에서 계산된 실행 시각을 해당 분의
`00초`로 내림 처리합니다.

예시:

```text
초기화권 만료: 08:27:21
60초 전 목표:  08:26:21
예약 시각:     08:26:00
실제 여유시간: 81초 (1분 21초)
```

기본 설정에서는 만료 시각의 초 값에 따라 실제로 약 **60~119초 전**에
실행됩니다. `--lead-seconds`로 30~900초 사이에서 조정할 수 있지만, 안전을
위해 최소 60초를 권장합니다.

예약 시점이 이미 지났거나 10초 이내로 너무 가까우면 스킬은 자동 예약을
거부합니다.

## 대상 초기화권이 이미 만료됐다면 어떻게 되나요?

다른 초기화권을 잘못 사용하는 대신 안전하게 실패합니다.

1. 예약할 때 대상 초기화권의 정확한 `expiresAt`을 고정합니다.
2. 실행 직전에 초기화권 목록을 다시 조회합니다.
3. `status === "available"`이면서 `expiresAt`이 정확히 일치하는 권만
   선택합니다.
4. 대상이 사라졌거나 만료됐다면 즉시 중단합니다.
5. 다음 초기화권으로 자동 대체하거나 재시도하지 않습니다.
6. 최종 사용 요청은 선택된 권의 내부 `creditId`만 지정합니다.
7. 예약 작업은 고정된 idempotency key를 사용해 중복 사용을 방지합니다.

컴퓨터가 꺼져 있거나 오프라인 상태이면 실행 시점을 놓칠 수 있습니다.
작업이 늦게 실행되어 대상 초기화권이 이미 만료되면 다음과 같이 처리됩니다.

```text
대상 초기화권 사용 실패
→ 다음 초기화권은 보존
→ 자동 재시도 없음
→ 로컬 오류 로그 기록
```

즉, 자동 사용의 성공 가능성보다 **엉뚱한 초기화권을 사용하지 않는 것**을
우선합니다.

## 요구사항

- Codex CLI 0.145.0 이상
- ChatGPT 계정으로 로그인된 Codex
- Node.js 18 이상

API key만 사용하는 Codex 세션에는 초기화권이 없거나 조회되지 않을 수
있습니다. 초기화권 관련 app-server 메서드는 현재 실험적 인터페이스이므로
향후 Codex CLI 버전에서 변경될 수 있습니다.

## 설치

Codex에 다음과 같이 요청합니다.

```text
Install the skill from
https://github.com/SJ578Park/codex-reset-credit-skill/tree/main/skills/codex-reset-credit
```

또는 `skills/codex-reset-credit` 폴더를 사용자의 Codex skills 디렉터리에
복사합니다.

## 사용 예시

정확한 만료 시각 조회:

```text
$codex-reset-credit를 사용해서 내 초기화권의 정확한 만료 시각을 확인해줘.
```

자동 사용 예약:

```text
$codex-reset-credit를 사용해서 가장 먼저 만료되는 초기화권을 만료 60초 전에
자동 사용하도록 예약해줘. 설치 전 정확한 계획을 보여주고 확인을 받아줘.
```

예약 취소:

```text
$codex-reset-credit를 사용해서 2026-07-27 08:27:21 KST 만료 초기화권의
자동 사용 예약을 취소해줘.
```

스킬은 항상 먼저 조회하며, 초기화권을 사용하거나 자동 사용을 예약하기
전에 사용자에게 명시적으로 확인합니다.

### Windows에서 예약과 취소

`schedule-windows`와 `cancel-windows`를 사용합니다. 작업 스케줄러는 현재
Windows 사용자 계정으로 작업을 등록하며 관리자 권한이 필요하지 않습니다.
예약 시각에 해당 계정으로 로그인되어 있어야 합니다. 실행 창을 숨기려면 Windows
Script Host가 활성화되어 있어야 합니다.

### Linux에서 예약과 취소

`schedule-linux`와 `cancel-linux`를 사용합니다. 스킬은 systemd 사용자
타이머를 우선 사용합니다. 사용자 systemd 서비스에 연결할 수 없으면 `at`을
사용하며, 이 경우 `atd`가 실행 중이고 사용자에게 `at` 사용 권한이 있어야
합니다. systemd를 사용하는 경우 예약 시각에 사용자 서비스가 실행 중이어야
합니다.

두 플랫폼 모두 예약 또는 취소할 초기화권의 정확한 `--expires-at` 값과
해당 확인 옵션(`--confirm-schedule` 또는 `--confirm-cancel`)이 필요합니다.

## 안전 설계 요약

- 정확한 `expiresAt`으로 대상 초기화권 고정
- 다른 초기화권으로 자동 대체 금지
- 만료 또는 누락 시 안전하게 실패
- idempotency key로 중복 실행 방지
- 만료 경계 이전에 여유시간을 두고 실행
- 일반 출력, 로그, 예약 정보에서 인증 토큰, Codex 계정 ID, 내부 초기화권 ID 제외
- 만료 시각별 정확한 예약 취소 지원

## 개발 및 검증

```bash
npm test
python3 /path/to/skill-creator/scripts/quick_validate.py \
  skills/codex-reset-credit
```

이 프로젝트는 비공식 프로젝트이며 OpenAI의 공식 지원 또는 보증을 받지
않습니다.

---

<a name="english"></a>

# English

**Language:** [한국어](#korean) · English

This Codex skill safely inspects and manages **usage-limit reset credits** for
Codex sessions authenticated with a ChatGPT account.

- Inspect available reset credits and their exact expiration timestamps.
- Inspect current Codex usage and its natural reset time.
- Redeem only the reset credit explicitly selected by the user.
- Schedule one-shot redemption shortly before expiry on macOS, Windows, and Linux.
- Cancel a scheduled automatic redemption.

The skill communicates only with the local `codex app-server`. It does not read
or transmit Codex authentication tokens, and it omits opaque reset-credit IDs
from normal output and scheduling metadata.

> [!WARNING]
> Redeeming a reset credit is irreversible. Immediate redemption and automatic
> scheduling require explicit user confirmation. The computer must be awake
> and online, and Codex must be signed in when a scheduled redemption runs.

## Capabilities

| Capability | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Inspect credits and exact expiration times | Supported | Supported | Supported |
| Redeem one selected credit immediately | Supported | Supported | Supported |
| Schedule redemption before expiry | Supported (`launchd`) | Supported (Task Scheduler) | Supported (systemd user timer or `at`) |
| Cancel scheduled redemption | Supported | Supported | Supported |

## How is the exact expiration time discovered?

The skill does not scrape the displayed date. It connects to the local Codex
app-server:

1. Start `codex app-server --stdio`.
2. Initialize the local session with `experimentalApi: true`.
3. Call the `account/rateLimits/read` RPC method.
4. Read `grantedAt`, `expiresAt`, and `status` from
   `rateLimitResetCredits.credits[]`.
5. Convert the second-precision Unix `expiresAt` value to the user's local time
   zone.

For example:

```json
{
  "grantedAt": 1782516441,
  "expiresAt": 1785108441,
  "status": "available"
}
```

converts to:

```text
2026-07-27 08:27:21 KST
```

This preserves second-level precision even when the UI displays only a date or
an hour and minute.

## Can users with the same expiration date have different expiration times?

Yes. Each reset credit contains its own second-precision `grantedAt` and
`expiresAt` values rather than a date-only field.

Credits observed during development followed:

```text
expiresAt = grantedAt + 30 days
```

Two users can therefore have credits that expire on the same calendar date but
at different times:

```text
User A: 2026-07-27 08:27:21
User B: 2026-07-27 15:42:03
```

The 30-day relationship is an observed implementation detail, not a permanent
public guarantee from OpenAI, and may change.

## How long before expiry does automatic redemption run?

The default lead time is **60 seconds**. On all supported platforms, the skill
subtracts the lead time from the exact expiry and rounds down to the start of
the minute.

Example:

```text
Credit expiry:    08:27:21
60-second target: 08:26:21
Scheduled time:   08:26:00
Actual margin:    81 seconds
```

With the default setting, the job runs approximately **60–119 seconds before
expiry**, depending on the seconds component of the expiration timestamp.
`--lead-seconds` accepts values from 30 to 900 seconds; at least 60 seconds is
recommended.

The skill refuses to install a schedule if the safe execution time has passed
or is within 10 seconds.

## What happens if the selected credit has already expired?

The operation fails safely instead of redeeming a different credit.

1. Lock the schedule to the selected credit's exact `expiresAt`.
2. Re-read all credits immediately before redemption.
3. Select only a credit whose status is `available` and whose `expiresAt`
   matches exactly.
4. Stop if the target is missing or expired.
5. Never fall through to another credit and never retry automatically.
6. Send the final consume request only with the selected credit's internal
   `creditId`.
7. Use a stable idempotency key to prevent duplicate scheduled redemption.

If the computer is powered off or offline, the job can miss its execution
window. A job that runs after the selected credit expires fails safely.

```text
Selected credit redemption fails
→ Later credits remain untouched
→ No automatic retry
→ A local error is logged
```

The design prioritizes avoiding an unintended redemption over maximizing the
chance of redemption.

## Requirements

- Codex CLI 0.145.0 or newer
- Codex authenticated with a ChatGPT account
- Node.js 18 or newer

API-key-only sessions may not have reset credits. The reset-credit app-server
methods are currently experimental and may change in future Codex CLI releases.

## Install

Ask Codex:

```text
Install the skill from
https://github.com/SJ578Park/codex-reset-credit-skill/tree/main/skills/codex-reset-credit
```

Or copy `skills/codex-reset-credit` into your Codex skills directory.

## Usage examples

Inspect exact expiration times:

```text
Use $codex-reset-credit to show the exact expiration times of my reset credits.
```

Schedule automatic redemption:

```text
Use $codex-reset-credit to schedule the earliest credit 60 seconds before it
expires. Show me the exact plan and ask before installing it.
```

Cancel a schedule:

```text
Use $codex-reset-credit to cancel the scheduled redemption for the credit
expiring at 2026-07-27 08:27:21 KST.
```

The skill always inspects first and requires explicit confirmation before
redeeming a credit or installing a schedule.

### Scheduling and cancelling on Windows

Use `schedule-windows` and `cancel-windows`. Task Scheduler registers a task
under the current Windows account without administrator privileges. That
account must be signed in when the job runs. Windows Script Host must be
enabled for the hidden-window launcher.

### Scheduling and cancelling on Linux

Use `schedule-linux` and `cancel-linux`. The skill prefers a systemd user
timer. If the systemd user manager is unavailable, it uses `at`, which
requires a running `atd` and permission to submit jobs. With systemd, the user
manager must be running at the scheduled time.

On both platforms, scheduling and cancellation require the exact
`--expires-at` value and their respective `--confirm-schedule` or
`--confirm-cancel` flags.

## Safety summary

- Lock the target to its exact `expiresAt`.
- Never fall through to another reset credit.
- Fail safely if the target is missing or expired.
- Prevent duplicate execution with an idempotency key.
- Execute with a safety margin before the expiration boundary.
- Omit authentication tokens, Codex account IDs, and opaque credit IDs from
  normal output, local logs, and scheduling metadata.
- Support exact cancellation by expiration timestamp.

## Development and validation

```bash
npm test
python3 /path/to/skill-creator/scripts/quick_validate.py \
  skills/codex-reset-credit
```

This is an unofficial project and is not affiliated with or endorsed by OpenAI.

[한국어 설명으로 돌아가기](#korean)
