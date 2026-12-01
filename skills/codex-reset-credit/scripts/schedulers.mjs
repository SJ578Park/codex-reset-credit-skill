import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function scheduleLabel(expiresAt) {
  return `dev.codex-reset-credit.${expiresAt}`;
}

function schedulerCommand(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    ...options,
  });
}

function requireSuccess(result, message) {
  if (result.status !== 0) throw new Error(message);
  return result.stdout.trim();
}

function findAtBinary() {
  // Resolve the executable before replacing PATH for the at submission.
  for (const directory of (process.env.PATH ?? "/usr/bin:/bin").split(path.delimiter)) {
    const candidate = path.resolve(directory, "at");
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch (error) {
      if (!["ENOENT", "EACCES", "ENOTDIR"].includes(error.code)) throw error;
    }
  }
  throw new Error("Could not find at. A systemd user manager or at with a running atd is required.");
}

function xmlEscape(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function redemptionArgs(job) {
  return [job.helperPath, "run-scheduled", "--job-file", job.configPath];
}

export function buildWindowsTask(job, wscript, launcherPath) {
  return `<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><TimeTrigger>
    <StartBoundary>${utcTime(job.scheduledAt)}+00:00</StartBoundary>
  </TimeTrigger></Triggers>
  <Principals><Principal id="CurrentUser">
    <LogonType>InteractiveToken</LogonType>
    <RunLevel>LeastPrivilege</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>false</StartWhenAvailable>
    <WakeToRun>false</WakeToRun>
  </Settings>
  <Actions Context="CurrentUser"><Exec>
    <Command>${xmlEscape(wscript)}</Command>
    <Arguments>${xmlEscape(`//B //E:JScript "${launcherPath}"`)}</Arguments>
  </Exec></Actions>
</Task>
`;
}

export function buildWindowsLauncher(job) {
  // WScript expands environment references in Run. Expand a single variable
  // containing the full command so percent signs in paths stay literal.
  const command = [job.nodeBin, ...redemptionArgs(job)].map((arg) => `"${arg}"`).join(" ");
  return `var shell = new ActiveXObject("WScript.Shell");
shell.Environment("Process").Item("CODEX_RESET_CREDIT_COMMAND") = ${JSON.stringify(command)};
WScript.Quit(shell.Run("%CODEX_RESET_CREDIT_COMMAND%", 0, true));
`;
}

export function windowsTaskCommand(job, action, xmlPath) {
  const literal = (value) => `'${value.replaceAll("'", "''")}'`;
  const operation = action === "install"
    ? `$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$xml = [IO.File]::ReadAllText(${literal(xmlPath)})
$null = $root.RegisterTask($name, $xml, 2, $user, $null, 3, $null)`
    : `foreach ($task in $root.GetTasks(1)) {
  if ($task.Name -eq $name) {
    $root.DeleteTask($name, 0)
    'cancelled'
    exit
  }
}
'notFound'`;
  const script = `$ErrorActionPreference = 'Stop'
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$root = $service.GetFolder('\\')
$name = ${literal(job.name)}
${operation}`;
  return [
    "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

function utcTime(unixSeconds) {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 19);
}

export function buildSystemdUnits(job, { legacy = false } = {}) {
  const escapeArg = (value) => JSON.stringify(value).replaceAll("%", "%%");
  // The executable path is resolved separately from argv expansion.
  const args = redemptionArgs(job).map((arg) => escapeArg(legacy ? arg : arg.replaceAll("$", () => "$$")));
  const command = [escapeArg(job.nodeBin), ...args].join(" ");
  return {
    service: `[Service]
Type=oneshot
ExecStart=${legacy ? ":" : ""}${command}
`,
    timer: `[Timer]
OnCalendar=${utcTime(job.scheduledAt).replace("T", " ")} UTC
AccuracySec=1s
Persistent=false

[Install]
WantedBy=timers.target
`,
  };
}

export function buildAtSubmission(job) {
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = [job.nodeBin, ...redemptionArgs(job)].map(quote).join(" ");
  return {
    args: ["-M", "-t", utcTime(job.scheduledAt).slice(0, 16).replace(/[-T:]/g, "")],
    options: {
      // at saves the submission environment into the job. Never pass ours through.
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
      cwd: job.homeDir,
      input: `${atMarker(job)}\nunset TZ\nexec ${command} >/dev/null 2>&1\n`,
    },
  };
}

function atMarker(job) {
  return `# ${job.name}`;
}

function findAtJob(job, run) {
  const list = requireSuccess(run(job.atBin || "at", ["-l"]), "Could not list at jobs.");
  for (const line of list.split("\n")) {
    const id = line.match(/^(\d+)\s/)?.[1];
    if (!id) continue;
    const result = run(job.atBin || "at", ["-c", id]);
    if (result.status === 0 && result.stdout.split("\n").includes(atMarker(job))) {
      return id;
    }
  }
  return null;
}

export function removeAtJob(job, run = schedulerCommand) {
  const id = findAtJob(job, run);
  if (!id) return false;
  const result = run(job.atBin || "at", ["-d", id]);
  if (result.status !== 0 && findAtJob(job, run) === id) {
    throw new Error("Could not remove the at job.");
  }
  return result.status === 0;
}

export function systemdTimerArgs(job, action) {
  return [action, "--now", `${job.label}.timer`];
}

function systemctl(args) {
  return schedulerCommand("systemctl", ["--user", ...args]);
}

function powershell(job, action, xmlPath) {
  return requireSuccess(
    schedulerCommand("powershell.exe", windowsTaskCommand(job, action, xmlPath)),
    "Could not manage the per-user task in Windows Task Scheduler.",
  );
}

function systemdUnitPath(job, extension) {
  return path.join(job.unitDir, `${job.label}.${extension}`);
}

async function install(job) {
  switch (job.backend) {
    case "taskScheduler": {
      const launcherPath = path.join(job.dir, "launch.js");
      const xmlPath = path.join(job.dir, "task.xml");
      const wscript = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
      if (!existsSync(wscript)) throw new Error("Windows Script Host is unavailable.");
      // JScript read by Windows Script Host needs an encoding marker for Unicode paths.
      await writeFile(launcherPath, `\uFEFF${buildWindowsLauncher(job)}`, "utf16le");
      await writeFile(xmlPath, buildWindowsTask(job, wscript, launcherPath));
      powershell(job, "install", xmlPath);
      return;
    }
    case "systemd": {
      const units = buildSystemdUnits(job);
      await mkdir(job.unitDir, { recursive: true });
      await writeFile(systemdUnitPath(job, "service"), units.service, { flag: "wx" });
      try {
        await writeFile(systemdUnitPath(job, "timer"), units.timer, { flag: "wx" });
      } catch (error) {
        await unlink(systemdUnitPath(job, "service"));
        throw error;
      }
      requireSuccess(systemctl(systemdTimerArgs(job, "enable")), "Could not enable the systemd user timer.");
      return;
    }
    case "at": {
      const { args, options } = buildAtSubmission(job);
      requireSuccess(schedulerCommand(job.atBin, args, options), "Could not submit the at job. Check that at and atd are available and allowed for your user.");
    }
  }
}

async function uninstall(job) {
  switch (job.backend) {
    case "taskScheduler":
      return powershell(job, "cancel") === "cancelled";
    case "systemd": {
      const timer = systemdUnitPath(job, "timer");
      const service = systemdUnitPath(job, "service");
      // Only remove unit files belonging to this generation.
      const ownsUnit = async (filename, content) =>
        (await readFile(filename, "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error;
        })) === content;
      const units = buildSystemdUnits(job);
      const hasService = await ownsUnit(service, units.service)
        || await ownsUnit(service, buildSystemdUnits(job, { legacy: true }).service);
      // Matching the service ties the timer to the unique config path.
      if (!hasService) return false;
      if (await ownsUnit(timer, units.timer)) {
        requireSuccess(systemctl(systemdTimerArgs(job, "disable")), "Could not disable the systemd user timer.");
        await unlink(timer);
      }
      await unlink(service);
      requireSuccess(systemctl(["daemon-reload"]), "Could not reload systemd user units.");
      return true;
    }
    case "at":
      return removeAtJob(job);
  }
}

async function disarm(job) {
  await unlink(job.configPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function withSchedule(expiresAt, callback) {
  const homeDir = os.homedir();
  const stateRoot = process.platform === "win32"
    ? process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local")
    : process.env.XDG_STATE_HOME || path.join(homeDir, ".local", "state");
  const base = path.resolve(stateRoot, "codex-reset-credit");
  const label = scheduleLabel(expiresAt);
  const dir = path.join(base, label);
  const lock = `${dir}.lock`;
  await mkdir(base, { recursive: true, mode: 0o700 });
  await mkdir(lock, { mode: 0o700 }).catch((error) => {
    if (error.code === "EEXIST") throw new Error("Another operation is managing this credit schedule.");
    throw error;
  });
  try {
    const recordPath = path.join(dir, "schedule.json");
    const record = await readFile(recordPath, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    return await callback({ dir, homeDir, label, recordPath }, record && JSON.parse(record));
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export async function installSchedule(settings) {
  return withSchedule(settings.expiresAt, async (paths, existing) => {
    if (existing && !settings.replace && existsSync(existing.configPath)) {
      return { outcome: "alreadyScheduled", job: existing };
    }
    if (settings.scheduledAt <= Math.floor(Date.now() / 1000) + 10) {
      throw new Error("The safe scheduled time has already passed or is too close.");
    }

    const { dir, homeDir, label, recordPath } = paths;
    const backend = process.platform === "win32"
      ? "taskScheduler"
      : systemctl(["list-timers", "--no-pager"]).status === 0 ? "systemd" : "at";
    const idempotencyKey = randomUUID();
    const job = {
      dir, homeDir, label, backend, idempotencyKey,
      name: `${label}.${idempotencyKey}`,
      expiresAt: settings.expiresAt,
      scheduledAt: settings.scheduledAt,
      leadSeconds: settings.leadSeconds,
      nodeBin: process.execPath,
      codexBin: settings.codexBin,
      codexHome: path.resolve(process.env.CODEX_HOME || path.join(homeDir, ".codex")),
      helperPath: path.join(dir, "codex-reset-credit.mjs"),
      configPath: path.join(dir, `${idempotencyKey}.json`),
      stdoutPath: path.join(path.dirname(dir), `${label}.out.log`),
      stderrPath: path.join(path.dirname(dir), `${label}.err.log`),
    };
    if (backend === "systemd") {
      job.unitDir = path.resolve(process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "systemd", "user");
    } else if (backend === "at") {
      job.atBin = findAtBinary();
    }

    if (existing) {
      await disarm(existing);
      await uninstall(existing);
    }
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { mode: 0o700 });
    const pendingConfig = `${job.configPath}.pending`;
    const record = JSON.stringify(job);
    try {
      await copyFile(settings.helperPath, job.helperPath);
      await writeFile(pendingConfig, record, { mode: 0o600 });
      await copyFile(pendingConfig, `${recordPath}.pending`);
      await rename(`${recordPath}.pending`, recordPath);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    try {
      if (job.scheduledAt <= Math.floor(Date.now() / 1000) + 10) {
        throw new Error("The safe scheduled time has already passed or is too close.");
      }
      await install(job);
      // Only arm the redeemer after the native scheduler accepts the job.
      await rename(pendingConfig, job.configPath);
    } catch (error) {
      // Keep the unarmed record for the next schedule or cancel if cleanup fails.
      await uninstall(job).then(() => rm(dir, { recursive: true, force: true })).catch(() => {});
      throw error;
    }
    return { outcome: "scheduled", job };
  });
}

export async function cancelSchedule(expiresAt) {
  return withSchedule(expiresAt, async ({ dir }, job) => {
    if (!job) return "notFound";
    await disarm(job);
    const removed = await uninstall(job);
    await rm(dir, { recursive: true, force: true });
    return removed ? "cancelled" : "notFound";
  });
}
