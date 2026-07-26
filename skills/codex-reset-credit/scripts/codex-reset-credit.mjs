#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const RPC_TIMEOUT_MS = 15_000;
const DEFAULT_LEAD_SECONDS = 60;
const APP_DIR_NAME = "codex-reset-credit";
const LABEL_PREFIX = "dev.codex-reset-credit";

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const [command = "help", ...tokens] = argv;
  const options = {};

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith("--")) {
      fail(`Unexpected argument: ${token}`);
    }

    const key = token.slice(2);
    const next = tokens[index + 1];
    if (!next || next.startsWith("--")) {
      options[key] = true;
    } else {
      options[key] = next;
      index += 1;
    }
  }

  return { command, options };
}

function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    fail(`${name} must be a positive integer.`);
  }
  return parsed;
}

function localTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
}

export function localTimestamp(unixSeconds) {
  if (unixSeconds === null || unixSeconds === undefined) {
    return null;
  }

  const date = new Date(unixSeconds * 1000);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offsetHours = String(Math.floor(absoluteOffset / 60)).padStart(2, "0");
  const offsetRemainder = String(absoluteOffset % 60).padStart(2, "0");
  const pad = (value) => String(value).padStart(2, "0");

  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
    `${sign}${offsetHours}:${offsetRemainder}`,
  ].join("");
}

function creditSortValue(credit) {
  return credit.expiresAt ?? Number.MAX_SAFE_INTEGER;
}

export function selectAvailableCredit(summary, expiresAt) {
  if (!summary || !Array.isArray(summary.credits)) {
    fail(
      "The backend did not return reset-credit details. Refusing to select a credit.",
    );
  }

  const available = summary.credits
    .filter((credit) => credit.status === "available")
    .sort((left, right) => creditSortValue(left) - creditSortValue(right));

  if (expiresAt !== undefined && expiresAt !== null) {
    const exact = available.find((credit) => credit.expiresAt === expiresAt);
    if (!exact) {
      fail(`No available reset credit expires at Unix timestamp ${expiresAt}.`);
    }
    return exact;
  }

  if (available.length === 0) {
    fail("No available reset credits were returned.");
  }

  return available[0];
}

export function computeLaunchdTime(expiresAt, leadSeconds = DEFAULT_LEAD_SECONDS) {
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    fail("expiresAt must be a positive Unix timestamp.");
  }
  if (!Number.isSafeInteger(leadSeconds) || leadSeconds < 30 || leadSeconds > 900) {
    fail("leadSeconds must be an integer between 30 and 900.");
  }

  const intended = expiresAt - leadSeconds;
  const scheduledAt = Math.floor(intended / 60) * 60;
  if (scheduledAt >= expiresAt) {
    fail("The computed schedule is not before expiration.");
  }
  return scheduledAt;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function xmlString(value) {
  return `<string>${xmlEscape(value)}</string>`;
}

export function buildLaunchdPlist({
  label,
  nodeBin,
  helperPath,
  codexBin,
  expiresAt,
  idempotencyKey,
  scheduledAt,
  stdoutPath,
  stderrPath,
  homeDir,
}) {
  const schedule = new Date(scheduledAt * 1000);
  const programArguments = [
    nodeBin,
    helperPath,
    "redeem",
    "--expires-at",
    String(expiresAt),
    "--idempotency-key",
    idempotencyKey,
    "--confirm-redeem",
    "--json",
  ];
  const pathValue = [
    path.dirname(codexBin),
    path.dirname(nodeBin),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${xmlString(label)}
  <key>ProgramArguments</key>
  <array>
    ${programArguments.map(xmlString).join("\n    ")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CODEX_BIN</key>
    ${xmlString(codexBin)}
    <key>PATH</key>
    ${xmlString(pathValue)}
  </dict>
  <key>WorkingDirectory</key>
  ${xmlString(homeDir)}
  <key>StartCalendarInterval</key>
  <dict>
    <key>Year</key><integer>${schedule.getFullYear()}</integer>
    <key>Month</key><integer>${schedule.getMonth() + 1}</integer>
    <key>Day</key><integer>${schedule.getDate()}</integer>
    <key>Hour</key><integer>${schedule.getHours()}</integer>
    <key>Minute</key><integer>${schedule.getMinutes()}</integer>
  </dict>
  <key>RunAtLoad</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  ${xmlString(stdoutPath)}
  <key>StandardErrorPath</key>
  ${xmlString(stderrPath)}
</dict>
</plist>
`;
}

class AppServerClient {
  constructor(codexBin) {
    this.codexBin = codexBin;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
  }

  async start() {
    this.process = spawn(this.codexBin, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-8_000);
    });
    this.process.on("error", (error) => {
      this.rejectAll(error);
    });
    this.process.on("exit", (code, signal) => {
      if (this.pending.size > 0) {
        this.rejectAll(
          new Error(
            `codex app-server exited before responding (code=${code}, signal=${signal}). ${this.stderr}`.trim(),
          ),
        );
      }
    });

    this.lines = readline.createInterface({ input: this.process.stdout });
    this.lines.on("line", (line) => this.handleLine(line));

    await this.request("initialize", {
      clientInfo: {
        name: "codex_reset_credit_skill",
        title: "Codex Reset Credit Skill",
        version: "1.0.0",
      },
      capabilities: { experimentalApi: true },
    });
    this.notify("initialized", {});
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (message.id === undefined || message.id === null) {
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }

    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.error) {
      const detail = message.error.message || JSON.stringify(message.error);
      pending.reject(new Error(`Codex app-server error: ${detail}`));
    } else {
      pending.resolve(message.result);
    }
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method, params) {
    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timed out waiting for ${method}. Ensure Codex CLI 0.145.0 or newer is installed and authenticated.`,
          ),
        );
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timeout });
      this.process.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    });
  }

  notify(method, params) {
    this.process.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  async close() {
    this.lines?.close();
    if (this.process && this.process.exitCode === null) {
      this.process.kill("SIGTERM");
    }
  }
}

function resolveCodexBin() {
  const configured = process.env.CODEX_BIN;
  if (configured) {
    if (!path.isAbsolute(configured) || !existsSync(configured)) {
      fail("CODEX_BIN must point to an existing absolute path.");
    }
    return configured;
  }

  const which = spawnSync("/usr/bin/which", ["codex"], {
    encoding: "utf8",
    env: process.env,
  });
  const resolved = which.stdout?.trim();
  if (which.status !== 0 || !resolved || !path.isAbsolute(resolved)) {
    fail("Could not find the Codex CLI. Install Codex or set CODEX_BIN.");
  }
  return resolved;
}

async function withAppServer(callback) {
  const client = new AppServerClient(resolveCodexBin());
  await client.start();
  try {
    return await callback(client);
  } finally {
    await client.close();
  }
}

async function readRateLimits() {
  return withAppServer((client) =>
    client.request("account/rateLimits/read", null),
  );
}

function publicCredit(credit, nowSeconds) {
  return {
    title: credit.title ?? "Reset credit",
    status: credit.status,
    resetType: credit.resetType,
    grantedAtUnix: credit.grantedAt,
    grantedAtLocal: localTimestamp(credit.grantedAt),
    expiresAtUnix: credit.expiresAt,
    expiresAtLocal: localTimestamp(credit.expiresAt),
    secondsUntilExpiry:
      credit.expiresAt === null ? null : credit.expiresAt - nowSeconds,
  };
}

export function buildInspectionReport(snapshot, nowSeconds = Math.floor(Date.now() / 1000)) {
  const summary = snapshot.rateLimitResetCredits;
  const credits = Array.isArray(summary?.credits)
    ? [...summary.credits]
        .sort((left, right) => creditSortValue(left) - creditSortValue(right))
        .map((credit) => publicCredit(credit, nowSeconds))
    : null;
  const primary = snapshot.rateLimits?.primary ?? null;

  return {
    inspectedAtUnix: nowSeconds,
    inspectedAtLocal: localTimestamp(nowSeconds),
    localTimeZone: localTimeZone(),
    availableCount: summary?.availableCount ?? 0,
    credits,
    rateLimit: primary
      ? {
          usedPercent: primary.usedPercent,
          remainingPercent: Math.max(0, 100 - primary.usedPercent),
          windowDurationMinutes: primary.windowDurationMins,
          resetsAtUnix: primary.resetsAt,
          resetsAtLocal: localTimestamp(primary.resetsAt),
        }
      : null,
  };
}

function printHumanInspection(report) {
  console.log(`Time zone: ${report.localTimeZone}`);
  console.log(`Available reset credits: ${report.availableCount}`);

  if (report.credits === null) {
    console.log("Credit details: unavailable");
  } else {
    report.credits.forEach((credit, index) => {
      console.log(
        `${index + 1}. ${credit.title} — expires ${credit.expiresAtLocal ?? "never"} (${credit.status})`,
      );
    });
  }

  if (report.rateLimit) {
    console.log(
      `Usage: ${report.rateLimit.usedPercent}% used, ${report.rateLimit.remainingPercent}% remaining`,
    );
    console.log(`Natural reset: ${report.rateLimit.resetsAtLocal ?? "unknown"}`);
  }
}

async function inspectCommand(options) {
  const snapshot = await readRateLimits();
  const report = buildInspectionReport(snapshot);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanInspection(report);
  }
}

async function redeemCommand(options) {
  if (!options["confirm-redeem"]) {
    fail(
      "Refusing to redeem without --confirm-redeem. Obtain explicit user confirmation first.",
    );
  }

  const expiresAt = positiveInteger(options["expires-at"], "--expires-at");
  const idempotencyKey =
    options["idempotency-key"] === undefined
      ? randomUUID()
      : String(options["idempotency-key"]);
  const nowSeconds = Math.floor(Date.now() / 1000);

  const result = await withAppServer(async (client) => {
    const before = await client.request("account/rateLimits/read", null);
    const credit = selectAvailableCredit(before.rateLimitResetCredits, expiresAt);
    if (credit.expiresAt !== null && credit.expiresAt <= nowSeconds) {
      fail("The selected reset credit has already expired.");
    }

    const response = await client.request(
      "account/rateLimitResetCredit/consume",
      {
        creditId: credit.id,
        idempotencyKey,
      },
    );
    const after = await client.request("account/rateLimits/read", null);

    return {
      outcome: response.outcome,
      selectedExpiresAtUnix: expiresAt,
      selectedExpiresAtLocal: localTimestamp(expiresAt),
      availableBefore: before.rateLimitResetCredits?.availableCount ?? null,
      availableAfter: after.rateLimitResetCredits?.availableCount ?? null,
      rateLimitAfter: buildInspectionReport(after).rateLimit,
    };
  });

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Outcome: ${result.outcome}`);
    console.log(`Selected credit expiry: ${result.selectedExpiresAtLocal}`);
    console.log(
      `Available credits: ${result.availableBefore} -> ${result.availableAfter}`,
    );
  }
}

function launchdPaths(expiresAt) {
  const homeDir = os.homedir();
  const appDir = path.join(homeDir, "Library", "Application Support", APP_DIR_NAME);
  const label = `${LABEL_PREFIX}.${expiresAt}`;
  return {
    homeDir,
    appDir,
    label,
    helperPath: path.join(appDir, "codex-reset-credit.mjs"),
    plistPath: path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`),
    stdoutPath: path.join(appDir, `${label}.out.log`),
    stderrPath: path.join(appDir, `${label}.err.log`),
  };
}

function runLaunchctl(args, { allowFailure = false } = {}) {
  const result = spawnSync("/bin/launchctl", args, {
    encoding: "utf8",
    env: process.env,
  });
  if (result.status !== 0 && !allowFailure) {
    fail(
      `launchctl ${args[0]} failed: ${(result.stderr || result.stdout || "unknown error").trim()}`,
    );
  }
  return result;
}

async function scheduleMacosCommand(options) {
  if (process.platform !== "darwin") {
    fail("Automatic scheduling is currently supported only on macOS.");
  }
  if (!options["confirm-schedule"]) {
    fail(
      "Refusing to install a LaunchAgent without --confirm-schedule. Obtain explicit user confirmation first.",
    );
  }

  const expiresAt = positiveInteger(options["expires-at"], "--expires-at");
  const leadSeconds =
    options["lead-seconds"] === undefined
      ? DEFAULT_LEAD_SECONDS
      : positiveInteger(options["lead-seconds"], "--lead-seconds");
  const scheduledAt = computeLaunchdTime(expiresAt, leadSeconds);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (scheduledAt <= nowSeconds + 10) {
    fail(
      "The safe scheduled time has already passed or is too close. Inspect again and redeem manually if appropriate.",
    );
  }

  const snapshot = await readRateLimits();
  selectAvailableCredit(snapshot.rateLimitResetCredits, expiresAt);

  const codexBin = resolveCodexBin();
  const nodeBin = process.execPath;
  const paths = launchdPaths(expiresAt);
  const domain = `gui/${process.getuid()}`;
  const idempotencyKey = randomUUID();

  if (existsSync(paths.plistPath) && !options.replace) {
    const existing = await readFile(paths.plistPath, "utf8");
    return printScheduleResult(
      {
        outcome: "alreadyScheduled",
        expiresAtUnix: expiresAt,
        expiresAtLocal: localTimestamp(expiresAt),
        scheduledAtUnix: scheduledAt,
        scheduledAtLocal: localTimestamp(scheduledAt),
        plistPath: paths.plistPath,
        stdoutPath: paths.stdoutPath,
        stderrPath: paths.stderrPath,
        existingPlistBytes: Buffer.byteLength(existing),
      },
      options,
    );
  }

  await mkdir(paths.appDir, { recursive: true });
  await mkdir(path.dirname(paths.plistPath), { recursive: true });
  await copyFile(fileURLToPath(import.meta.url), paths.helperPath);
  await chmod(paths.helperPath, 0o755);

  if (existsSync(paths.plistPath) && options.replace) {
    runLaunchctl(["bootout", domain, paths.plistPath], { allowFailure: true });
  }

  const plist = buildLaunchdPlist({
    label: paths.label,
    nodeBin,
    helperPath: paths.helperPath,
    codexBin,
    expiresAt,
    idempotencyKey,
    scheduledAt,
    stdoutPath: paths.stdoutPath,
    stderrPath: paths.stderrPath,
    homeDir: paths.homeDir,
  });
  const temporaryPath = `${paths.plistPath}.tmp-${process.pid}`;
  await writeFile(temporaryPath, plist, { mode: 0o600 });
  await rename(temporaryPath, paths.plistPath);

  try {
    runLaunchctl(["bootstrap", domain, paths.plistPath]);
  } catch (error) {
    await unlink(paths.plistPath).catch(() => {});
    throw error;
  }

  return printScheduleResult(
    {
      outcome: "scheduled",
      expiresAtUnix: expiresAt,
      expiresAtLocal: localTimestamp(expiresAt),
      scheduledAtUnix: scheduledAt,
      scheduledAtLocal: localTimestamp(scheduledAt),
      leadSeconds,
      plistPath: paths.plistPath,
      stdoutPath: paths.stdoutPath,
      stderrPath: paths.stderrPath,
      requirement: "The Mac must be awake and online at the scheduled time.",
    },
    options,
  );
}

function printScheduleResult(result, options) {
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Outcome: ${result.outcome}`);
    console.log(`Scheduled: ${result.scheduledAtLocal}`);
    console.log(`Credit expires: ${result.expiresAtLocal}`);
    console.log(`LaunchAgent: ${result.plistPath}`);
    console.log(`Logs: ${result.stdoutPath}, ${result.stderrPath}`);
  }
  return result;
}

async function cancelMacosCommand(options) {
  if (process.platform !== "darwin") {
    fail("Automatic scheduling is currently supported only on macOS.");
  }
  if (!options["confirm-cancel"]) {
    fail("Refusing to cancel without --confirm-cancel.");
  }

  const expiresAt = positiveInteger(options["expires-at"], "--expires-at");
  const paths = launchdPaths(expiresAt);
  const domain = `gui/${process.getuid()}`;
  const existed = existsSync(paths.plistPath);

  if (existed) {
    runLaunchctl(["bootout", domain, paths.plistPath], { allowFailure: true });
    await unlink(paths.plistPath);
  }

  const result = {
    outcome: existed ? "cancelled" : "notFound",
    expiresAtUnix: expiresAt,
    expiresAtLocal: localTimestamp(expiresAt),
    plistPath: paths.plistPath,
  };
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Outcome: ${result.outcome}`);
    console.log(`LaunchAgent: ${result.plistPath}`);
  }
}

function printHelp() {
  console.log(`Codex reset-credit inspector and scheduler

Usage:
  codex-reset-credit.mjs inspect [--json]
  codex-reset-credit.mjs redeem --expires-at UNIX --confirm-redeem [--idempotency-key UUID] [--json]
  codex-reset-credit.mjs schedule-macos --expires-at UNIX [--lead-seconds 60] --confirm-schedule [--replace] [--json]
  codex-reset-credit.mjs cancel-macos --expires-at UNIX --confirm-cancel [--json]

Safety:
  Redemption and scheduling require explicit confirmation flags.
  Automatic scheduling is supported only on macOS.
`);
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));

  switch (command) {
    case "inspect":
      await inspectCommand(options);
      break;
    case "redeem":
      await redeemCommand(options);
      break;
    case "schedule-macos":
      await scheduleMacosCommand(options);
      break;
    case "cancel-macos":
      await cancelMacosCommand(options);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      fail(`Unknown command: ${command}`);
  }
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
