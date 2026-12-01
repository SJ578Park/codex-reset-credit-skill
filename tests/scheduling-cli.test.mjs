import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { scheduleLabel } from "../skills/codex-reset-credit/scripts/schedulers.mjs";

const helper = fileURLToPath(new URL(
  "../skills/codex-reset-credit/scripts/codex-reset-credit.mjs", import.meta.url,
));
const mock = fileURLToPath(new URL("./fixtures/mock-scheduling.cjs", import.meta.url));

async function fixture(t, { platform = "linux", backend = "systemd" } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-scheduling-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const label = scheduleLabel(expiresAt);
  const dir = path.join(root, "codex-reset-credit", label);
  const record = path.join(dir, "schedule.json");
  const bin = path.join(root, "예제 %TEMP% bin");
  const codexBin = path.join(bin, platform === "win32" ? "codex.exe" : "codex");
  await mkdir(bin);
  await writeFile(codexBin, "");
  await writeFile(path.join(bin, "at"), "", { mode: 0o700 });
  const inherited = { ...process.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(inherited)) {
      if (key.toLowerCase() === "path") delete inherited[key];
    }
  }
  const env = {
    ...inherited,
    PATH: bin,
    CODEX_BIN: codexBin,
    CODEX_HOME: path.join(root, "codex-home"),
    XDG_STATE_HOME: root,
    XDG_CONFIG_HOME: root,
    LOCALAPPDATA: root,
    FIXTURE_DIR: root,
    FIXTURE_EXPIRY: String(expiresAt),
    FIXTURE_RECORD: record,
    FIXTURE_CODEX: codexBin,
    FIXTURE_PLATFORM: platform,
    FIXTURE_BACKEND: backend,
  };
  const run = (args, overrides = {}) => spawnSync(process.execPath, ["--require", mock, helper, ...args], {
    env: { ...env, ...overrides },
    encoding: "utf8",
    timeout: 10_000,
  });
  const suffix = platform === "win32" ? "windows" : "linux";
  const schedule = (args = [], overrides) => run([
    "schedule-" + suffix, "--expires-at", String(expiresAt), "--confirm-schedule", ...args,
  ], overrides);
  const cancel = (expiry = expiresAt) => run([
    "cancel-" + suffix, "--expires-at", String(expiry), "--confirm-cancel", "--json",
  ]);
  const readJob = async () => JSON.parse(await readFile(record, "utf8"));
  return { root, bin, env, expiresAt, label, dir, record, run, schedule, cancel, readJob };
}

function output(result) {
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout;
}

test("native CLI requires both confirmations before accessing a credit or scheduler", async (t) => {
  for (const platform of ["linux", "win32"]) {
    const { run, dir, expiresAt } = await fixture(t, { platform });
    const suffix = platform === "win32" ? "windows" : "linux";
    for (const action of ["schedule", "cancel"]) {
      const result = run([action + "-" + suffix, "--expires-at", String(expiresAt)], { CODEX_BIN: "invalid" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp("without --confirm-" + action));
      assert.equal(existsSync(dir), false);
    }
  }
});

test("systemd scheduling locks state, deduplicates, and cancels the exact expiry", async (t) => {
  const { expiresAt, label, dir, schedule, cancel, readJob } = await fixture(t);
  await mkdir(dir + ".lock", { recursive: true });
  assert.match(schedule().stderr, /Another operation is managing this credit schedule/);
  assert.match(cancel().stderr, /Another operation is managing this credit schedule/);
  await rm(dir + ".lock", { recursive: true });

  const installed = JSON.parse(output(schedule(["--json"])));
  assert.equal(installed.outcome, "scheduled");
  assert.equal(installed.scheduler, "systemd");
  assert.equal(installed.jobName, label + ".timer");
  const job = await readJob();
  assert.equal(existsSync(job.configPath), true);
  assert.equal(existsSync(job.configPath + ".pending"), false);
  assert.doesNotMatch(JSON.stringify(job), /private-(credit|account|token)/);
  assert.equal(JSON.parse(output(schedule(["--json"]))).outcome, "alreadyScheduled");
  assert.equal((await readJob()).idempotencyKey, job.idempotencyKey);

  assert.equal(JSON.parse(output(cancel(expiresAt + 1))).outcome, "notFound");
  assert.equal(existsSync(job.configPath), true);
  assert.equal(JSON.parse(output(cancel())).outcome, "cancelled");
  assert.equal(existsSync(dir), false);
  for (const extension of ["timer", "service"]) {
    assert.equal(existsSync(path.join(job.unitDir, label + "." + extension)), false);
  }
});

test("a failed systemd install with failed cleanup can be retried without --replace", async (t) => {
  const { schedule, readJob } = await fixture(t);
  const failScheduler = { FIXTURE_SCHEDULER_FAILURE: "1" };
  const failed = schedule(["--json"], failScheduler);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not enable the systemd user timer/);
  const failedJob = await readJob();
  assert.equal(existsSync(failedJob.configPath), false);

  const stillFailing = schedule(["--json"], failScheduler);
  assert.equal(stillFailing.status, 1);
  assert.match(stillFailing.stderr, /Could not disable the systemd user timer/);
  const retried = JSON.parse(output(schedule(["--json"])));
  assert.equal(retried.outcome, "scheduled");
  const job = await readJob();
  assert.notEqual(job.configPath, failedJob.configPath);
  assert.equal(existsSync(job.configPath), true);
});

test("replacement disarms the previous job before disabling its timer", async (t) => {
  const { schedule, readJob } = await fixture(t);
  output(schedule(["--json"]));
  const old = await readJob();
  assert.equal(JSON.parse(output(schedule(["--replace", "--json"]))).outcome, "scheduled");
  const replacement = await readJob();
  assert.notEqual(replacement.idempotencyKey, old.idempotencyKey);
  assert.equal(existsSync(old.configPath), false);
  assert.equal(existsSync(replacement.configPath), true);
});

test("cancellation also removes a job installed with the previous systemd command format", async (t) => {
  const { label, schedule, cancel, readJob } = await fixture(t);
  output(schedule(["--json"]));
  const job = await readJob();
  const servicePath = path.join(job.unitDir, label + ".service");
  const service = await readFile(servicePath, "utf8");
  await writeFile(servicePath, service.replace("ExecStart=", "ExecStart=:").replaceAll("$$", () => "$"));
  assert.equal(JSON.parse(output(cancel())).outcome, "cancelled");
  assert.equal(existsSync(servicePath), false);
});

test("human-readable native scheduling output includes the job name", async (t) => {
  const { label, schedule } = await fixture(t);
  assert.ok(output(schedule()).includes("Job: " + label + ".timer"));
});

test("at fallback runs the exact credit once with a PATH for npm shims", async (t) => {
  const { root, expiresAt, schedule, cancel, readJob, run } = await fixture(t, { backend: "at" });
  const installed = JSON.parse(output(schedule(["--json"])));
  assert.equal(installed.scheduler, "at");
  const job = await readJob();
  const queued = await readFile(path.join(root, "at-job"), "utf8");
  assert.ok(queued.startsWith("# " + job.name + "\n"));
  assert.doesNotMatch(queued, /private-(credit|account|token)/);

  const scheduledArgs = ["run-scheduled", "--job-file", job.configPath];
  const scheduledEnv = {
    PATH: path.join(root, "scheduler-path"),
    CODEX_BIN: "",
    CODEX_HOME: "",
    FIXTURE_SCHEDULED_RUN: "1",
  };
  output(run(scheduledArgs, scheduledEnv));
  output(run(scheduledArgs, scheduledEnv));
  assert.equal(existsSync(job.configPath + ".attempted"), true);
  const consumed = (await readFile(path.join(root, "consumed"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(consumed, [{ creditId: "private-credit", idempotencyKey: job.idempotencyKey }]);
  const stdout = await readFile(job.stdoutPath, "utf8");
  assert.equal(JSON.parse(stdout).selectedExpiresAtUnix, expiresAt);
  assert.doesNotMatch(stdout + await readFile(job.stderrPath, "utf8"), /private-(credit|account|token)/);

  assert.equal(JSON.parse(output(cancel())).outcome, "cancelled");
  output(run(scheduledArgs, scheduledEnv));
  assert.equal(existsSync(path.join(root, "at-job")), false);
});

test("Windows resolves native and npm Codex installs and registers an exact task", async (t) => {
  const { root, bin, env, run, schedule, cancel, readJob } = await fixture(t, { platform: "win32" });
  const inspect = (codexBin) => output(run(["inspect", "--json"], { CODEX_BIN: "", FIXTURE_CODEX: codexBin }));
  inspect(env.CODEX_BIN);
  await rm(env.CODEX_BIN);
  await writeFile(path.join(bin, "codex.cmd"), "");
  const target = { x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" }[process.arch];
  if (target) {
    for (const [packageName, subdir] of [["codex", "codex"], ["codex-win32-" + process.arch, "bin"]]) {
      const packageDir = path.join(bin, "node_modules", "@openai", packageName);
      const vendorDir = path.join(packageDir, "vendor", target, subdir);
      await mkdir(vendorDir, { recursive: true });
      await writeFile(path.join(packageDir, "package.json"), "{}");
      const binary = path.join(vendorDir, "codex.exe");
      await writeFile(binary, "");
      inspect(binary);
      await rm(packageDir, { recursive: true });
    }
  }
  assert.match(run(["inspect"], { CODEX_BIN: path.join(bin, "codex.cmd") }).stderr, /must point to codex.exe/);

  await writeFile(env.CODEX_BIN, "");
  const systemRoot = path.join(root, "windows");
  await mkdir(path.join(systemRoot, "System32"), { recursive: true });
  await writeFile(path.join(systemRoot, "System32", "wscript.exe"), "");
  const installed = JSON.parse(output(schedule(["--json"], { SystemRoot: systemRoot })));
  const job = await readJob();
  assert.equal(installed.scheduler, "taskScheduler");
  assert.equal(installed.jobName, job.name);
  const launcher = await readFile(path.join(job.dir, "launch.js"), "utf16le");
  assert.ok(launcher.startsWith("\uFEFF"));
  assert.ok(launcher.includes("%CODEX_RESET_CREDIT_COMMAND%"));
  assert.equal(JSON.parse(output(cancel())).outcome, "cancelled");
});
