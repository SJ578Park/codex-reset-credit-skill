import assert from "node:assert/strict";
import test from "node:test";

import { computeScheduleTime } from "../skills/codex-reset-credit/scripts/codex-reset-credit.mjs";
import {
  buildAtSubmission,
  buildSystemdUnits,
  buildWindowsLauncher,
  buildWindowsTask,
  removeAtJob,
  scheduleLabel,
  systemdTimerArgs,
  windowsTaskCommand,
} from "../skills/codex-reset-credit/scripts/schedulers.mjs";

const expiresAt = 1_785_108_441;
const label = scheduleLabel(expiresAt);
const job = {
  label,
  name: `${label}.00000000-0000-4000-8000-000000000000`,
  expiresAt,
  scheduledAt: computeScheduleTime(expiresAt),
  homeDir: "/example",
  nodeBin: "/example/node",
  helperPath: "/example/a path's/helper.mjs",
  configPath: "/example/$HOME %u/job.json",
};

test("schedule time rounds down in UTC and validates lead time", () => {
  assert.equal(job.scheduledAt, Date.parse("2026-07-26T23:26:00Z") / 1000);
  assert.equal(expiresAt - job.scheduledAt, 81);
  assert.equal(computeScheduleTime(expiresAt, 120), job.scheduledAt - 60);
  assert.throws(() => computeScheduleTime(expiresAt, 29), /between 30 and 900/);
  assert.throws(() => computeScheduleTime(expiresAt, 901), /between 30 and 900/);
  assert.throws(() => computeScheduleTime(0), /positive Unix timestamp/);
});

test("Windows builds one dated, least-privilege task with a hidden launcher", () => {
  const windowsJob = {
    ...job,
    nodeBin: "C:\\Application Files\\node.exe",
    helperPath: "C:\\예제 & %TEMP%\\helper.mjs",
    configPath: "C:\\예제 & %TEMP%\\job.json",
  };
  const xml = buildWindowsTask(windowsJob, "wscript.exe", "C:\\Example & Co\\launch.js");
  assert.match(xml, /<StartBoundary>2026-07-26T23:26:00\+00:00<\/StartBoundary>/);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<StartWhenAvailable>false<\/StartWhenAvailable>/);
  assert.match(xml, /<Command>wscript\.exe<\/Command>/);
  assert.ok(xml.includes('C:\\Example &amp; Co\\launch.js'));
  assert.doesNotMatch(xml, /<Repetition>|<RestartOnFailure>|<UserId>/);

  const launcher = buildWindowsLauncher(windowsJob);
  assert.ok(launcher.includes(JSON.stringify(
    '"C:\\Application Files\\node.exe" "C:\\예제 & %TEMP%\\helper.mjs" "run-scheduled" "--job-file" "C:\\예제 & %TEMP%\\job.json"',
  )));
  assert.match(launcher, /shell\.Run\("%CODEX_RESET_CREDIT_COMMAND%", 0, true\)/);
});

test("Windows registers and removes the exact task name", () => {
  const decode = (args) => {
    assert.deepEqual(args.slice(0, -1), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    return Buffer.from(args.at(-1), "base64").toString("utf16le");
  };
  const install = decode(windowsTaskCommand(job, "install", "C:\\Example's\\task.xml"));
  const cancel = decode(windowsTaskCommand(job, "cancel"));
  assert.equal(label, "dev.codex-reset-credit.1785108441");
  for (const command of [install, cancel]) {
    assert.ok(command.includes(`$name = '${job.name}'`));
    assert.ok(command.includes("$service.GetFolder('\\')"));
  }
  assert.ok(install.includes("C:\\Example''s\\task.xml"));
  assert.match(install, /RegisterTask\(\$name, \$xml, 2, \$user, \$null, 3, \$null\)/);
  assert.match(cancel, /\$task\.Name -eq \$name/);
  assert.match(cancel, /DeleteTask\(\$name, 0\)/);
});

test("systemd builds a one-shot service and enables and disables the same user timer", () => {
  const { service, timer } = buildSystemdUnits({
    ...job,
    nodeBin: "/example/${NODE} %u/node",
    configPath: "/example/${HOME} %u/job.json",
  });
  assert.match(service, /Type=oneshot/);
  assert.ok(service.includes(
    'ExecStart="/example/${NODE} %%u/node" "/example/a path\'s/helper.mjs" "run-scheduled" "--job-file" "/example/$${HOME} %%u/job.json"',
  ));
  assert.match(timer, /OnCalendar=2026-07-26 23:26:00 UTC/);
  assert.match(timer, /Persistent=false/);
  assert.doesNotMatch(service, /Restart=/);
  assert.deepEqual(systemdTimerArgs(job, "enable"), ["enable", "--now", `${label}.timer`]);
  assert.deepEqual(systemdTimerArgs(job, "disable"), ["disable", "--now", `${label}.timer`]);
});

test("at uses a dated UTC submission with shell quoting and a minimal environment", () => {
  const atJob = { ...job, homeDir: "/예제's home", nodeBin: "/예제's nvm/%node" };
  const { args, options } = buildAtSubmission(atJob);
  assert.deepEqual(args, ["-M", "-t", "202607262326"]);
  assert.equal(options.cwd, atJob.homeDir);
  assert.deepEqual(options.env, { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" });
  assert.ok(options.input.startsWith(`# ${job.name}\n`));
  assert.ok(options.input.includes(
    "exec '/예제'\\''s nvm/%node' '/example/a path'\\''s/helper.mjs' 'run-scheduled' '--job-file' '/example/$HOME %u/job.json' >/dev/null 2>&1",
  ));
});

test("at cancellation reports a deletion error only if the job is still queued", () => {
  for (const stillQueued of [true, false]) {
    let queued = true;
    const run = (_command, args) => {
      switch (args[0]) {
        case "-l":
          return { status: 0, stdout: queued ? "34\tjob\n" : "" };
        case "-c":
          return { status: 0, stdout: `# ${job.name}\n` };
        case "-d":
          assert.equal(args[1], "34");
          queued = stillQueued;
          return { status: 1 };
        default:
          assert.fail(`Unexpected arguments: ${args}`);
      }
    };
    if (stillQueued) {
      assert.throws(() => removeAtJob(job, run), /Could not remove the at job/);
    } else {
      assert.equal(removeAtJob(job, run), false);
    }
  }
});

test("at cancellation removes only a queued job with the exact schedule marker", () => {
  const calls = [];
  const run = (command, args) => {
    assert.equal(command, "at");
    calls.push(args);
    const outputs = {
      "-l": "12\tjob\n34\tjob\n56\tjob\n",
      "-c 12": `# ${job.name}-different\n`,
      "-c 34": `# ${job.name}\n`,
    };
    return { status: 0, stdout: outputs[args.join(" ")] ?? "" };
  };

  assert.equal(removeAtJob(job, run), true);
  assert.deepEqual(calls, [["-l"], ["-c", "12"], ["-c", "34"], ["-d", "34"]]);
  calls.length = 0;
  assert.equal(removeAtJob({ ...job, name: `${label}.missing` }, run), false);
  assert.deepEqual(calls, [["-l"], ["-c", "12"], ["-c", "34"], ["-c", "56"]]);
});
