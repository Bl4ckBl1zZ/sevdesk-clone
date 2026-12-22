import { type ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";
import { type KositSupervisor, kositSupervisor, type SupervisorOptions } from "../src/kosit.ts";

/**
 * The supervisor drives real child processes (a sleeping `node`, standing in for the KoSIT JVM) so exit/kill
 * semantics are the real ones; the health probe is faked: the "daemon" is healthy after `bootProbes` probes.
 */
const children: ChildProcess[] = [];
const supervisors: KositSupervisor[] = [];
afterEach(async () => {
  await Promise.all(supervisors.splice(0).map((s) => s.close()));
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(10);
  }
}

function harness(overrides: Partial<SupervisorOptions> & { script?: string; bootProbes?: number } = {}) {
  const { script = "setInterval(() => {}, 1 << 30)", bootProbes = 2, ...rest } = overrides;
  const spawned: ChildProcess[] = [];
  let probes = 0;
  const logs: Record<string, unknown>[] = [];
  const sup = kositSupervisor({
    spawn: () => {
      probes = 0;
      const c = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
      spawned.push(c);
      children.push(c);
      return c;
    },
    probe: async () => {
      const c = spawned.at(-1);
      if (!c || c.exitCode !== null || c.signalCode !== null) return false;
      return ++probes >= bootProbes;
    },
    lazy: true,
    idleStopMs: 0,
    startTimeoutMs: 5_000,
    probeIntervalMs: 10,
    killTimeoutMs: 1_000,
    restartDelayMs: 20,
    log: (e) => logs.push(e),
    ...rest,
  });
  supervisors.push(sup);
  return { sup, spawned, logs };
}

const alive = (c: ChildProcess | undefined) => !!c && c.exitCode === null && c.signalCode === null;

describe("KoSIT supervisor (lazy start, idle stop, crash restart)", () => {
  test("does not start the daemon before the first validation", async () => {
    const { sup, spawned } = harness();
    await sleep(50);
    expect(sup.state()).toBe("idle");
    expect(spawned).toHaveLength(0);
  });

  test("starts on first use; concurrent requests during startup share one start", async () => {
    const { sup, spawned } = harness({ bootProbes: 5 });
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => sup.use(async () => (sup.state() === "up" ? i : -1))),
    );
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(spawned).toHaveLength(1);
    expect(sup.starts()).toBe(1);
    expect(sup.state()).toBe("up");
  });

  test("stops after the idle timeout and starts again on the next request", async () => {
    const { sup, spawned } = harness({ idleStopMs: 80 });
    await sup.use(async () => {});
    expect(sup.state()).toBe("up");
    await until(() => sup.state() === "idle");
    await until(() => !alive(spawned[0]));
    expect(spawned[0]?.signalCode).toBe("SIGTERM");

    await sup.use(async () => {});
    expect(spawned).toHaveLength(2);
    expect(sup.state()).toBe("up");
  });

  test("activity resets the idle timer; a long request is never cut off", async () => {
    const { sup, spawned } = harness({ idleStopMs: 60 });
    await sup.use(async () => sleep(150)); // longer than the idle timeout: the timer only runs while nothing is active
    expect(sup.state()).toBe("up");
    await sleep(30);
    await sup.use(async () => {});
    await sleep(30);
    expect(alive(spawned[0])).toBe(true);
    await until(() => sup.state() === "idle");
  });

  test("idleStopMs 0 never stops the daemon", async () => {
    const { sup, spawned } = harness({ idleStopMs: 0 });
    await sup.use(async () => {});
    await sleep(150);
    expect(sup.state()).toBe("up");
    expect(alive(spawned[0])).toBe(true);
  });

  test("a crashed daemon is restarted by the next request instead of exiting the process", async () => {
    const { sup, spawned, logs } = harness();
    await sup.use(async () => {});
    spawned[0]?.kill("SIGKILL");
    await until(() => sup.state() === "idle");
    expect(logs.some((l) => l.msg === "KoSIT daemon exited unexpectedly")).toBe(true);

    await sup.use(async () => {});
    expect(spawned).toHaveLength(2);
    expect(sup.state()).toBe("up");
  });

  test("a request whose daemon dies mid-flight is retried once on a fresh daemon", async () => {
    const { sup, spawned } = harness();
    let calls = 0;
    const result = await sup.use(async () => {
      calls++;
      if (calls === 1) {
        spawned[0]?.kill("SIGKILL");
        throw new TypeError("fetch failed");
      }
      return "ok";
    });
    expect(result).toBe("ok");
    expect(calls).toBe(2);
    expect(spawned).toHaveLength(2);
  });

  test("errors while the daemon stays healthy are not retried", async () => {
    const { sup, spawned } = harness();
    let calls = 0;
    await expect(
      sup.use(async () => {
        calls++;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls).toBe(1);
    expect(spawned).toHaveLength(1);
  });

  test("a daemon that exits during startup fails the request; the next request tries again", async () => {
    const { sup, spawned } = harness({ script: "process.exit(3)", bootProbes: 1_000 });
    await expect(sup.use(async () => {})).rejects.toThrow(/exited during startup \(code 3/);
    expect(sup.state()).toBe("idle");
    await expect(sup.use(async () => {})).rejects.toThrow(/exited during startup/);
    expect(spawned).toHaveLength(2);
  });

  test("a daemon that never becomes healthy is killed after the start timeout", async () => {
    const { sup, spawned } = harness({ bootProbes: Number.POSITIVE_INFINITY, startTimeoutMs: 100 });
    await expect(sup.use(async () => {})).rejects.toThrow(/not healthy within 100 ms/);
    expect(sup.state()).toBe("idle");
    await until(() => !alive(spawned[0]));
  });

  test("an aborted request stops waiting, the startup continues for the next one", async () => {
    const { sup, spawned } = harness({ bootProbes: 20 });
    await expect(sup.use(async () => {}, AbortSignal.timeout(30))).rejects.toThrow();
    expect(sup.state()).toBe("starting");
    await until(() => sup.state() === "up");
    await sup.use(async () => {});
    expect(spawned).toHaveLength(1);
  });

  test("a request during an idle stop waits for the old daemon to exit, then starts a new one", async () => {
    // The fake daemon takes 100 ms to exit on SIGTERM, so the "stopping" phase is observable.
    const script =
      "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 100)); setInterval(() => {}, 1 << 30)";
    const { sup, spawned } = harness({ script, idleStopMs: 30 });
    await sup.use(async () => {});
    await until(() => sup.state() === "stopping");
    await sup.use(async () => {});
    expect(alive(spawned[0])).toBe(false);
    expect(spawned).toHaveLength(2);
    expect(sup.state()).toBe("up");
  });

  test("eager mode: warm() starts at once and a crash is restarted without a request", async () => {
    const { sup, spawned } = harness({ lazy: false });
    sup.warm();
    await until(() => sup.state() === "up");
    spawned[0]?.kill("SIGKILL");
    await until(() => spawned.length === 2 && sup.state() === "up");
    expect(sup.starts()).toBe(2);
  });

  test("close() stops the daemon and refuses new work", async () => {
    const { sup, spawned } = harness();
    await sup.use(async () => {});
    await sup.close();
    expect(alive(spawned[0])).toBe(false);
    await expect(sup.use(async () => {})).rejects.toThrow(/shutting down/);
  });
});
