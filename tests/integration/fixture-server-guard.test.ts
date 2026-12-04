import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { localFixtures } from "../../scripts/local-fixtures.mjs";
import { stop } from "./process.ts";

if (process.platform === "win32") {
  throw new Error("The local integration harness supports macOS and Linux process groups.");
}

const repoRoot = resolve(import.meta.dirname, "../..");
const selfPath = fileURLToPath(import.meta.url);
const env = {
  ...process.env,
  ASTRO_TELEMETRY_DISABLED: "1",
  CI: "true",
  WRANGLER_SEND_METRICS: "false",
  BROWSER: "none",
};

interface ManagedBuildOptions {
  command: string;
  args: string[];
  cwd: string;
  label: string;
  timeoutMs: number;
  waitTimeoutMs?: number;
  childEnv?: NodeJS.ProcessEnv;
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function hasLiveGroupMembers(pid: number): boolean {
  // Container PID 1 (Linux) or pre-reap parents (macOS) can leave terminated
  // descendants as zombies (`Z`). Zombies cannot access fixture state.
  const members = spawnSync("ps", ["-eo", "pgid=,stat="], { encoding: "utf8" });
  if (members.error) throw members.error;
  assert.equal(members.status, 0, members.stderr);
  return members.stdout.split(/\r?\n/).some((line) => {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    return match !== null && Number(match[1]) === pid && !match[2].startsWith("Z");
  });
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return hasLiveGroupMembers(pid);
  } catch (error) {
    if (isErrnoWithCode(error, "ESRCH")) {
      return false;
    }
    // Darwin returns EPERM when signaling a group whose only members are zombies.
    if (isErrnoWithCode(error, "EPERM") && !hasLiveGroupMembers(pid)) {
      return false;
    }
    throw error;
  }
}

/*
 * macOS and Linux process-group limits for this harness:
 * - POSIX negative-PID signaling (`process.kill(-pid, ...)`) requires `detached: true`
 *   so the child leads its own process group (`pgid === child.pid`).
 * - Any descendant that calls `setsid()` or `setpgid()` (including `detached: true`
 *   grandchildren) moves to a new process group and escapes `-child.pid` cleanup.
 * - `ps -eo pgid=,stat=` works on macOS BSD `ps` and Linux `procps-ng`, but minimal
 *   BusyBox containers may reject those format flags.
 * - Linux containers without an init reaper can retain exited descendants as `Z`
 *   (zombie) entries, keeping `kill(-pid, 0)` returning 0; macOS Darwin returns
 *   `EPERM` when signaling a zombie-only group before `waitpid` reaps it. Checking
 *   `ps` and treating `Z`-only groups as exited handles both platforms.
 * - OS PID/PGID reuse after exit is bounded by calling `waitForProcessGroupExit`
 *   immediately after `stop`.
 * - `registerSignalCleanup` forwards `SIGTERM` to `-child.pid` without exiting the
 *   harness directly so `finally` blocks finish waiting on and escalating cleanup.
 */
function registerSignalCleanup(child: ChildProcess): () => void {
  const killGroup = () => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      if (!isErrnoWithCode(error, "ESRCH")) {
        throw error;
      }
    }
  };

  process.on("SIGINT", killGroup);
  process.on("SIGTERM", killGroup);
  return () => {
    process.off("SIGINT", killGroup);
    process.off("SIGTERM", killGroup);
  };
}

async function waitForProcessGroupExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const escalateAt = Date.now() + Math.floor(timeoutMs / 2);
  let sentKill = false;

  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) {
      return;
    }

    if (!sentKill && Date.now() >= escalateAt) {
      sentKill = true;
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if (isErrnoWithCode(error, "ESRCH")) {
          return;
        }
        if (isErrnoWithCode(error, "EPERM") && !hasLiveGroupMembers(pid)) {
          return;
        }
        throw error;
      }
    }

    await delay(100);
  }

  throw new Error(`Process group -${pid} did not exit within ${timeoutMs}ms`);
}

async function runManagedBuild({
  command,
  args,
  cwd,
  label,
  timeoutMs,
  waitTimeoutMs = 5_000,
  childEnv = env,
}: ManagedBuildOptions): Promise<void> {
  const build = spawn(command, args, {
    cwd,
    detached: true,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const unregisterSignals = registerSignalCleanup(build);
  let buildOutput = "";
  for (const stream of [build.stdout, build.stderr]) {
    stream?.on("data", (chunk) => {
      buildOutput = (buildOutput + String(chunk)).slice(-20_000);
    });
  }

  let buildFailed = false;
  let cleanupFailure: Error | undefined;
  try {
    const code = await new Promise<number | null>((done, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`${label} timed out after ${timeoutMs}ms:\n${buildOutput}`));
      }, timeoutMs);
      build.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      build.once("exit", (exitCode) => {
        clearTimeout(timeout);
        done(exitCode);
      });
    });
    assert.equal(code, 0, `${label} failed:\n${buildOutput}`);
  } catch (error) {
    buildFailed = true;
    throw error;
  } finally {
    unregisterSignals();
    let stopError: unknown;
    try {
      await stop(build);
    } catch (error) {
      stopError = error;
    }
    let waitError: unknown;
    if (build.pid !== undefined) {
      try {
        await waitForProcessGroupExit(build.pid, waitTimeoutMs);
      } catch (error) {
        waitError = error;
      }
    }
    const cleanupError = stopError ?? waitError;
    if (cleanupError !== undefined && !buildFailed) {
      cleanupFailure = new Error(
        `${label} cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n${buildOutput}`,
      );
    }
  }
  if (cleanupFailure) {
    throw cleanupFailure;
  }
}

async function ensureDistBuild(): Promise<void> {
  if (existsSync(resolve(repoRoot, "dist", "index.html"))) return;
  await runManagedBuild({
    command: "pnpm",
    args: ["build"],
    cwd: repoRoot,
    label: "pnpm build",
    timeoutMs: 90_000,
  });
}

async function waitForServerReady(
  server: ChildProcess,
  getOutput: () => string,
  getSpawnError: () => Error | undefined,
): Promise<string> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const spawnError = getSpawnError();
    if (spawnError) throw spawnError;
    assert.equal(server.exitCode, null, getOutput());
    assert.equal(
      server.signalCode,
      null,
      `Wrangler Pages dev terminated with signal ${server.signalCode}:\n${getOutput()}`,
    );

    const match = /Ready on (http:\/\/(?:127\.0\.0\.1|localhost):\d+)/.exec(getOutput());
    if (match) {
      try {
        const response = await fetch(match[1], { signal: AbortSignal.timeout(5_000) });
        if (response.status === 200) return match[1];
      } catch {
        // The local listener may not be accepting connections yet.
      }
    }
    await delay(200);
  }
  throw new Error(`Wrangler Pages dev did not become ready:\n${getOutput()}`);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required synthetic worker env var: ${name}`);
  }
  return value;
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error(message);
}

async function assertStateStopped(stateFile: string): Promise<void> {
  const before = await readFile(stateFile, "utf8");
  assert.ok(before.length > 0, "expected synthetic child to write temporary state before cleanup");
  await delay(250);
  const after = await readFile(stateFile, "utf8");
  assert.equal(after, before, "child continued writing temporary state after cleanup");
}

async function startUnrelatedGroup(
  tempDir: string,
): Promise<{ child: ChildProcess; stateFile: string }> {
  const stateFile = join(tempDir, "unrelated-state.log");
  const child = spawn(process.execPath, [selfPath], {
    cwd: tempDir,
    detached: true,
    env: {
      ...env,
      SNAPTALLY_CLEANUP_ROLE: "tick-writer",
      SNAPTALLY_STATE_FILE: stateFile,
    },
    stdio: "ignore",
  });
  await once(child, "spawn");
  await waitForCondition(
    () => existsSync(stateFile),
    5_000,
    "Unrelated process group did not start writing state",
  );
  return { child, stateFile };
}

async function assertUnrelatedGroupStillRunning(
  child: ChildProcess,
  stateFile: string,
): Promise<void> {
  assert.equal(child.exitCode, null, "unrelated process group exited unexpectedly");
  assert.equal(child.signalCode, null, "unrelated process group received an unexpected signal");
  assert.ok(child.pid !== undefined, "unrelated process missing PID");
  assert.equal(
    isProcessGroupAlive(child.pid),
    true,
    `unrelated process group -${child.pid} is no longer alive`,
  );
  const before = await readFile(stateFile, "utf8");
  await delay(120);
  const after = await readFile(stateFile, "utf8");
  assert.ok(after.length > before.length, "unrelated process group stopped progressing");
}

async function stopDetachedChild(child: ChildProcess | undefined): Promise<void> {
  if (!child) return;
  await stop(child);
  if (child.pid !== undefined) {
    await waitForProcessGroupExit(child.pid);
  }
}

async function runSyntheticRole(role: string): Promise<void> {
  if (role === "tick-writer") {
    const stateFile = requiredEnv("SNAPTALLY_STATE_FILE");
    const pidFile = process.env.SNAPTALLY_PID_FILE;
    const sentinel = process.env.SNAPTALLY_SENTINEL;
    if (process.env.SNAPTALLY_IGNORE_SIGTERM === "1") {
      process.on("SIGTERM", () => {});
    }
    if (pidFile) {
      writeFileSync(pidFile, String(process.pid));
    }
    if (sentinel) {
      process.stdout.write(`${sentinel}\n`);
    }
    appendFileSync(stateFile, "tick\n");
    setInterval(() => {
      appendFileSync(stateFile, "tick\n");
    }, 20);
    return;
  }

  if (role === "group-writer") {
    const stateFile = requiredEnv("SNAPTALLY_STATE_FILE");
    const pidFile = requiredEnv("SNAPTALLY_PID_FILE");
    writeFileSync(pidFile, String(process.pid));
    // The descendant stays in this process group. It must not inherit the leader PID file.
    const descendantEnv: NodeJS.ProcessEnv = {
      ...env,
      SNAPTALLY_CLEANUP_ROLE: "tick-writer",
      SNAPTALLY_STATE_FILE: stateFile,
    };
    delete descendantEnv.SNAPTALLY_PID_FILE;
    const descendant = spawn(process.execPath, [selfPath], {
      cwd: dirname(stateFile),
      env: descendantEnv,
      stdio: "ignore",
    });
    await once(descendant, "exit");
    return;
  }

  if (role === "signal-harness") {
    const stateFile = requiredEnv("SNAPTALLY_STATE_FILE");
    const pidFile = requiredEnv("SNAPTALLY_PID_FILE");
    try {
      await runManagedBuild({
        command: process.execPath,
        args: [selfPath],
        cwd: dirname(stateFile),
        label: "synthetic signal child",
        timeoutMs: 30_000,
        childEnv: {
          ...env,
          SNAPTALLY_CLEANUP_ROLE: "group-writer",
          SNAPTALLY_STATE_FILE: stateFile,
          SNAPTALLY_PID_FILE: pidFile,
        },
      });
    } catch {
      process.exitCode = 1;
    }
    return;
  }

  if (role === "normal-exit") {
    const stateFile = process.env.SNAPTALLY_STATE_FILE;
    if (stateFile) {
      writeFileSync(stateFile, "done\n");
    }
    return;
  }

  if (role === "short-descendant") {
    const stateFile = requiredEnv("SNAPTALLY_STATE_FILE");
    writeFileSync(`${stateFile}.ready`, "ready\n");
    await delay(300);
    writeFileSync(stateFile, "completed\n");
    return;
  }

  if (role === "spawn-short-descendant") {
    const stateFile = requiredEnv("SNAPTALLY_STATE_FILE");
    const descendant = spawn(process.execPath, [selfPath], {
      cwd: dirname(stateFile),
      env: {
        ...env,
        SNAPTALLY_CLEANUP_ROLE: "short-descendant",
        SNAPTALLY_STATE_FILE: stateFile,
      },
      stdio: "ignore",
    });
    descendant.unref();
    await waitForCondition(
      () => existsSync(`${stateFile}.ready`),
      5_000,
      "Short-lived descendant did not signal readiness",
    );
    process.exit(0);
  }

  if (role === "spawn-lingering-descendant") {
    const stateFile = requiredEnv("SNAPTALLY_STATE_FILE");
    const descendant = spawn(process.execPath, [selfPath], {
      cwd: dirname(stateFile),
      env: {
        ...env,
        SNAPTALLY_CLEANUP_ROLE: "tick-writer",
        SNAPTALLY_STATE_FILE: stateFile,
        SNAPTALLY_IGNORE_SIGTERM: "1",
      },
      stdio: "ignore",
    });
    descendant.unref();
    await waitForCondition(
      () => existsSync(stateFile),
      5_000,
      "Lingering descendant did not start writing state",
    );
    process.exit(0);
  }

  throw new Error(`Unknown synthetic cleanup role: ${role}`);
}

function registerTests(): void {
  test("seeded Pages serves merchants and guards fixtures from reset while running", {
    timeout: 150_000,
  }, async () => {
    await ensureDistBuild();

    const tempRoot = await mkdtemp(join(tmpdir(), "snaptally-fixture-guard-"));
    const token = randomUUID();
    let server: ChildProcess | undefined;
    try {
      for (const entry of [
        "node_modules",
        "migrations",
        "queries",
        "seeds",
        "src",
        "wrangler.jsonc",
        "dist",
      ]) {
        await symlink(resolve(repoRoot, entry), resolve(tempRoot, entry));
      }
      // Wrangler's Pages route discovery requires a real functions directory.
      await cp(resolve(repoRoot, "functions"), resolve(tempRoot, "functions"), { recursive: true });

      localFixtures(["seed"], tempRoot);

      const stateDir = resolve(tempRoot, ".wrangler/dev-fixtures");
      const sentinelPath = resolve(stateDir, ".stale-before-reset");
      await writeFile(sentinelPath, "stale\n");
      let output = "";
      let spawnError: Error | undefined;

      let unregisterServerSignals: (() => void) | undefined;
      try {
        server = spawn(
          resolve(tempRoot, "node_modules/.bin/wrangler"),
          [
            "pages",
            "dev",
            "./dist",
            "--ip",
            "127.0.0.1",
            "--port",
            "0",
            "--persist-to",
            stateDir,
            "--binding",
            `API_BEARER_TOKEN=${token}`,
          ],
          {
            cwd: tempRoot,
            detached: true,
            env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        unregisterServerSignals = registerSignalCleanup(server);
        server.once("error", (error) => {
          spawnError = error;
        });
        for (const stream of [server.stdout, server.stderr]) {
          stream?.on("data", (chunk) => {
            output = (output + String(chunk)).replaceAll(token, "[test token]").slice(-20_000);
          });
        }

        const baseURL = await waitForServerReady(
          server,
          () => output,
          () => spawnError,
        );

        const merchants = await fetch(new URL("/api/merchants?limit=3", baseURL), {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5_000),
        });
        assert.equal(merchants.status, 200);
        assert.match(merchants.headers.get("content-type") ?? "", /application\/json/);
        assert.deepEqual(await merchants.json(), {
          merchants: ["Trader Joe's", "George Howell", "Whole Foods"],
        });

        assert.throws(
          () => localFixtures(["reset"], tempRoot),
          /active fixture-backed local Pages server detected/,
        );
        assert.equal(existsSync(sentinelPath), true, "blocked reset must preserve fixture state");
      } finally {
        unregisterServerSignals?.();
        await stopDetachedChild(server);
      }

      assert.equal(existsSync(sentinelPath), true);

      localFixtures(["reset"], tempRoot);
      assert.equal(existsSync(sentinelPath), false);
      assert.equal(existsSync(resolve(stateDir, ".snaptally-fixtures")), true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("harness stops child temporary state writes on SIGINT and SIGTERM without affecting unrelated groups", {
    timeout: 30_000,
  }, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "snaptally-cleanup-signals-"));
    let unrelated: ChildProcess | undefined;
    try {
      const unrelatedRun = await startUnrelatedGroup(tempDir);
      unrelated = unrelatedRun.child;

      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        const stateFile = join(tempDir, `${signal.toLowerCase()}-state.log`);
        const pidFile = join(tempDir, `${signal.toLowerCase()}-group.pid`);
        const harness = spawn(process.execPath, [selfPath], {
          cwd: tempDir,
          env: {
            ...env,
            SNAPTALLY_CLEANUP_ROLE: "signal-harness",
            SNAPTALLY_STATE_FILE: stateFile,
            SNAPTALLY_PID_FILE: pidFile,
          },
          stdio: "ignore",
        });

        try {
          await once(harness, "spawn");
          await waitForCondition(
            async () => {
              if (!existsSync(pidFile) || !existsSync(stateFile)) return false;
              const content = await readFile(stateFile, "utf8");
              return content.split("\n").filter(Boolean).length >= 2;
            },
            10_000,
            `Synthetic writer for ${signal} did not start writing state`,
          );

          assert.ok(harness.pid !== undefined, "harness missing PID");
          process.kill(harness.pid, signal);
          await once(harness, "exit");
          assert.notEqual(harness.exitCode, 0, `signal harness should fail after ${signal}`);

          const writerPid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
          assert.ok(Number.isInteger(writerPid) && writerPid > 0, "invalid writer PID");
          assert.equal(
            isProcessGroupAlive(writerPid),
            false,
            `child process group -${writerPid} remained alive after ${signal}`,
          );
          await assertStateStopped(stateFile);
        } finally {
          if (
            harness.pid !== undefined &&
            harness.exitCode === null &&
            harness.signalCode === null
          ) {
            harness.kill("SIGKILL");
            await once(harness, "exit");
          }
        }
      }

      await assertUnrelatedGroupStillRunning(unrelated, unrelatedRun.stateFile);
    } finally {
      await stopDetachedChild(unrelated);
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("stalled child stops at deadline while preserving original error and unrelated groups", {
    timeout: 30_000,
  }, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "snaptally-cleanup-deadline-"));
    let unrelated: ChildProcess | undefined;
    try {
      const unrelatedRun = await startUnrelatedGroup(tempDir);
      unrelated = unrelatedRun.child;

      const sigtermStateFile = join(tempDir, "stalled-sigterm.log");
      const sigtermPidFile = join(tempDir, "stalled-sigterm.pid");
      await assert.rejects(
        () =>
          runManagedBuild({
            command: process.execPath,
            args: [selfPath],
            cwd: tempDir,
            label: "synthetic stalled child",
            timeoutMs: 600,
            waitTimeoutMs: 1_000,
            childEnv: {
              ...env,
              SNAPTALLY_CLEANUP_ROLE: "tick-writer",
              SNAPTALLY_STATE_FILE: sigtermStateFile,
              SNAPTALLY_PID_FILE: sigtermPidFile,
              SNAPTALLY_SENTINEL: "SYNTHETIC_STALL_SENTINEL",
            },
          }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /synthetic stalled child timed out after 600ms/);
          assert.match(error.message, /SYNTHETIC_STALL_SENTINEL/);
          return true;
        },
      );
      const sigtermPid = Number.parseInt((await readFile(sigtermPidFile, "utf8")).trim(), 10);
      assert.equal(isProcessGroupAlive(sigtermPid), false);
      await assertStateStopped(sigtermStateFile);

      const sigkillStateFile = join(tempDir, "stalled-sigkill.log");
      const sigkillPidFile = join(tempDir, "stalled-sigkill.pid");
      await assert.rejects(
        () =>
          runManagedBuild({
            command: process.execPath,
            args: [selfPath],
            cwd: tempDir,
            label: "synthetic sigterm-ignoring child",
            timeoutMs: 600,
            waitTimeoutMs: 1_000,
            childEnv: {
              ...env,
              SNAPTALLY_CLEANUP_ROLE: "tick-writer",
              SNAPTALLY_STATE_FILE: sigkillStateFile,
              SNAPTALLY_PID_FILE: sigkillPidFile,
              SNAPTALLY_SENTINEL: "SYNTHETIC_IGNORED_SIGTERM",
              SNAPTALLY_IGNORE_SIGTERM: "1",
            },
          }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /synthetic sigterm-ignoring child timed out after 600ms/);
          assert.match(error.message, /SYNTHETIC_IGNORED_SIGTERM/);
          return true;
        },
      );
      const sigkillPid = Number.parseInt((await readFile(sigkillPidFile, "utf8")).trim(), 10);
      assert.equal(isProcessGroupAlive(sigkillPid), false);
      await assertStateStopped(sigkillStateFile);

      await assertUnrelatedGroupStillRunning(unrelated, unrelatedRun.stateFile);
    } finally {
      await stopDetachedChild(unrelated);
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("descendant cleanup waits on finishing descendants, kills lingering ones, ignores exited groups, and passes normal exit control", {
    timeout: 30_000,
  }, async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "snaptally-cleanup-descendants-"));
    let unrelated: ChildProcess | undefined;
    try {
      const unrelatedRun = await startUnrelatedGroup(tempDir);
      unrelated = unrelatedRun.child;

      // Control: normal exit succeeds cleanly and writes its output.
      const controlFile = join(tempDir, "control.txt");
      await runManagedBuild({
        command: process.execPath,
        args: [selfPath],
        cwd: tempDir,
        label: "synthetic normal control",
        timeoutMs: 5_000,
        childEnv: {
          ...env,
          SNAPTALLY_CLEANUP_ROLE: "normal-exit",
          SNAPTALLY_STATE_FILE: controlFile,
        },
      });
      assert.equal(await readFile(controlFile, "utf8"), "done\n");

      // Already-exited process group is not treated as live.
      const exitedChild = spawn(process.execPath, [selfPath], {
        cwd: tempDir,
        detached: true,
        env: {
          ...env,
          SNAPTALLY_CLEANUP_ROLE: "normal-exit",
        },
        stdio: "ignore",
      });
      await once(exitedChild, "exit");
      assert.ok(exitedChild.pid !== undefined, "exited child missing PID");
      assert.equal(isProcessGroupAlive(exitedChild.pid), false);
      await waitForProcessGroupExit(exitedChild.pid, 500);

      // Live short-lived descendant is waited on rather than killed before completion.
      const shortStateFile = join(tempDir, "short-descendant.txt");
      const shortParent = spawn(process.execPath, [selfPath], {
        cwd: tempDir,
        detached: true,
        env: {
          ...env,
          SNAPTALLY_CLEANUP_ROLE: "spawn-short-descendant",
          SNAPTALLY_STATE_FILE: shortStateFile,
        },
        stdio: "ignore",
      });
      try {
        await once(shortParent, "exit");
        assert.equal(shortParent.exitCode, 0);
        assert.ok(shortParent.pid !== undefined, "short-descendant parent missing PID");
        await waitForProcessGroupExit(shortParent.pid, 3_000);
        assert.equal(await readFile(shortStateFile, "utf8"), "completed\n");
        assert.equal(isProcessGroupAlive(shortParent.pid), false);
      } finally {
        await stopDetachedChild(shortParent);
      }

      // Live lingering descendant is stopped by SIGKILL escalation and stops writing.
      const lingerStateFile = join(tempDir, "linger-descendant.log");
      const lingerParent = spawn(process.execPath, [selfPath], {
        cwd: tempDir,
        detached: true,
        env: {
          ...env,
          SNAPTALLY_CLEANUP_ROLE: "spawn-lingering-descendant",
          SNAPTALLY_STATE_FILE: lingerStateFile,
        },
        stdio: "ignore",
      });
      try {
        await once(lingerParent, "exit");
        assert.equal(lingerParent.exitCode, 0);
        assert.ok(lingerParent.pid !== undefined, "linger-descendant parent missing PID");
        await waitForProcessGroupExit(lingerParent.pid, 1_000);
        assert.equal(isProcessGroupAlive(lingerParent.pid), false);
        await assertStateStopped(lingerStateFile);
      } finally {
        await stopDetachedChild(lingerParent);
      }

      await assertUnrelatedGroupStillRunning(unrelated, unrelatedRun.stateFile);
    } finally {
      await stopDetachedChild(unrelated);
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}

const syntheticRole = process.env.SNAPTALLY_CLEANUP_ROLE;
if (syntheticRole !== undefined) {
  await runSyntheticRole(syntheticRole);
} else {
  registerTests();
}
