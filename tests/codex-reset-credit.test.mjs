import assert from "node:assert/strict";
import test from "node:test";

import {
  buildInspectionReport,
  buildLaunchdPlist,
  computeLaunchdTime,
  selectAvailableCredit,
} from "../skills/codex-reset-credit/scripts/codex-reset-credit.mjs";

test("selectAvailableCredit chooses the earliest available credit", () => {
  const selected = selectAvailableCredit({
    availableCount: 2,
    credits: [
      { id: "later", expiresAt: 2_000, status: "available" },
      { id: "redeemed", expiresAt: 500, status: "redeemed" },
      { id: "earlier", expiresAt: 1_000, status: "available" },
    ],
  });

  assert.equal(selected.id, "earlier");
});

test("selectAvailableCredit refuses to fall through from an exact expiry", () => {
  assert.throws(
    () =>
      selectAvailableCredit(
        {
          availableCount: 1,
          credits: [{ id: "other", expiresAt: 2_000, status: "available" }],
        },
        1_000,
      ),
    /No available reset credit expires/,
  );
});

test("computeLaunchdTime schedules at least one minute before a boundary", () => {
  const expiry = 1_785_108_441;
  const scheduled = computeLaunchdTime(expiry, 60);

  assert.equal(scheduled % 60, 0);
  assert.ok(scheduled < expiry);
  assert.ok(expiry - scheduled >= 60);
});

test("inspection report excludes opaque credit IDs", () => {
  const report = buildInspectionReport(
    {
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          {
            id: "secret-opaque-id",
            title: "Full reset",
            status: "available",
            resetType: "codexRateLimits",
            grantedAt: 900,
            expiresAt: 2_000,
          },
        ],
      },
      rateLimits: {
        primary: {
          usedPercent: 16,
          windowDurationMins: 10_080,
          resetsAt: 3_000,
        },
      },
    },
    1_000,
  );

  assert.equal(report.rateLimit.remainingPercent, 84);
  assert.equal(report.credits[0].secondsUntilExpiry, 1_000);
  assert.doesNotMatch(JSON.stringify(report), /secret-opaque-id/);
});

test("launchd plist escapes paths and locks redemption to the expiry", () => {
  const plist = buildLaunchdPlist({
    label: "dev.example.reset",
    nodeBin: "/path/with &/node",
    helperPath: "/tmp/helper.mjs",
    codexBin: "/opt/homebrew/bin/codex",
    expiresAt: 2_000,
    idempotencyKey: "00000000-0000-4000-8000-000000000000",
    scheduledAt: 1_800,
    stdoutPath: "/tmp/out.log",
    stderrPath: "/tmp/err.log",
    homeDir: "/Users/example",
  });

  assert.match(plist, /\/path\/with &amp;\/node/);
  assert.match(plist, /--expires-at/);
  assert.match(plist, /<string>2000<\/string>/);
  assert.match(plist, /--confirm-redeem/);
  assert.doesNotMatch(plist, /<key>KeepAlive<\/key>/);
});
