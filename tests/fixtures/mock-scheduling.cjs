const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");
const readline = require("node:readline");

const env = process.env;
const expiresAt = Number(env.FIXTURE_EXPIRY);
const queue = path.join(env.FIXTURE_DIR, "at-job");

if (require.main === module) {
  process.stderr.write("private-token private-account\n");
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    let result = {};
    if (method === "account/rateLimits/read") {
      result = {
        rateLimitResetCredits: {
          availableCount: 2,
          credits: [
            { id: "other-credit", status: "available", expiresAt: expiresAt - 120 },
            { id: "private-credit", status: "available", expiresAt },
          ],
        },
      };
    } else if (method === "account/rateLimitResetCredit/consume") {
      fs.appendFileSync(path.join(env.FIXTURE_DIR, "consumed"), JSON.stringify(params) + "\n");
      result = { outcome: "redeemed" };
    }
    console.log(JSON.stringify({ id, result }));
  });
} else {
  // Use host filesystem semantics even when testing another platform's CLI route.
  Object.defineProperty(process, "platform", { value: env.FIXTURE_PLATFORM });

  const { spawn, spawnSync } = childProcess;
  childProcess.spawn = (command, args, options) => {
    assert.equal(command, env.FIXTURE_CODEX);
    assert.deepEqual(args, ["app-server", "--stdio"]);
    if (env.FIXTURE_SCHEDULED_RUN === "1") {
      assert.equal(env.CODEX_HOME, path.join(env.FIXTURE_DIR, "codex-home"));
      assert.deepEqual(env.PATH.split(path.delimiter).slice(0, 2), [
        path.dirname(process.execPath), path.dirname(command),
      ]);
    }
    return spawn(process.execPath, [__filename], options);
  };

  const result = (status = 0, stdout = "") => ({ status, stdout });
  childProcess.spawnSync = (command, args, options) => {
    if (command === process.execPath) {
      return spawnSync(command, ["--require", __filename, ...args], options);
    }
    const job = () => JSON.parse(fs.readFileSync(env.FIXTURE_RECORD, "utf8"));
    switch (path.basename(command)) {
      case "systemctl":
        assert.equal(args[0], "--user");
        switch (args[1]) {
          case "list-timers":
            return result(env.FIXTURE_BACKEND === "at" ? 1 : 0);
          case "enable":
          case "disable": {
            const { configPath, label } = job();
            assert.deepEqual(args.slice(2), ["--now", label + ".timer"]);
            // Any active config during scheduler removal would allow the old job to run.
            assert.equal(fs.existsSync(configPath), false, "job must be disarmed");
            if (args[1] === "enable") assert.ok(fs.existsSync(configPath + ".pending"));
            return result(env.FIXTURE_SCHEDULER_FAILURE === "1" ? 1 : 0);
          }
          case "daemon-reload":
            return result();
        }
        break;
      case "at":
        switch (args[0]) {
          case "-M":
            assert.deepEqual(options.env, { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" });
            fs.writeFileSync(queue, options.input, { flag: "wx" });
            return result();
          case "-l":
            return result(0, fs.existsSync(queue) ? "34\tjob\n" : "");
          case "-c":
            assert.equal(args[1], "34");
            return result(0, fs.readFileSync(queue, "utf8"));
          case "-d":
            assert.equal(args[1], "34");
            fs.unlinkSync(queue);
            return result();
        }
        break;
      case "powershell.exe": {
        const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
        const { configPath, name } = job();
        assert.ok(script.includes("$name = '" + name + "'"));
        assert.equal(fs.existsSync(configPath), false);
        return result(0, script.includes("DeleteTask") ? "cancelled" : "");
      }
    }
    assert.fail("Unexpected command: " + command);
  };

  syncBuiltinESMExports();
}
