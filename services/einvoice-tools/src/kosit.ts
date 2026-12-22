/**
 * Supervisor for the KoSIT validator daemon (one JVM, ~0.5 GiB RSS while it runs).
 *
 * Lazy mode (default, `KOSIT_LAZY` unset/true): the daemon starts on the first XML validation; requests that arrive
 * while it boots share the one startup. After `idleStopMs` without validations it is stopped again (0 = never).
 * Eager mode (`KOSIT_LAZY=false`): started with the container, kept running, restarted with backoff if it dies.
 * In both modes a crashed daemon no longer takes the container down: the next validation (or, eager, the backoff
 * timer) starts a fresh one.
 */
import type { ChildProcess } from "node:child_process";
import type { KositClient } from "./tools.ts";

/** `idle`: not running (never started, stopped after idling, or crashed). */
export type KositState = "idle" | "starting" | "up" | "stopping";

export interface SupervisorOptions {
  /** Spawns the daemon process. */
  spawn: () => ChildProcess;
  /** `true` once the daemon answers its health endpoint. */
  probe: () => Promise<boolean>;
  lazy: boolean;
  /** Stop the daemon after this many ms without validation traffic; 0 = never. */
  idleStopMs: number;
  /** Give up (and kill the JVM) if the daemon is not healthy this long after spawning. */
  startTimeoutMs: number;
  probeIntervalMs?: number;
  /** Grace period between SIGTERM and SIGKILL when stopping. */
  killTimeoutMs?: number;
  /** Eager mode: first restart delay after a crash (doubles up to 30 s). */
  restartDelayMs?: number;
  log?: (entry: Record<string, unknown>) => void;
}

export interface KositSupervisor {
  readonly lazy: boolean;
  readonly idleStopMs: number;
  state(): KositState;
  /** Daemon starts so far (including restarts). */
  starts(): number;
  /** Runs `fn` with the daemon up: starts it if needed and keeps it from idling out while `fn` runs. */
  use<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Starts the daemon in the background; failures are logged (eager mode: retried with backoff). */
  warm(): void;
  /** Stops the daemon for good (container shutdown). */
  close(): Promise<void>;
}

interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export function kositSupervisor(opts: SupervisorOptions): KositSupervisor {
  const log = opts.log ?? (() => {});
  const probeEvery = opts.probeIntervalMs ?? 250;
  const killAfter = opts.killTimeoutMs ?? 10_000;
  const firstRestartDelay = opts.restartDelayMs ?? 1_000;

  let state: KositState = "idle";
  let child: ChildProcess | null = null;
  /** Resolves when the current (or last) daemon process has exited. */
  let exited: Promise<void> = Promise.resolve();
  let starting: Promise<void> | null = null;
  let starts = 0;
  let active = 0;
  let closed = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let restartTimer: NodeJS.Timeout | null = null;
  let restartDelay = firstRestartDelay;

  function clearIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function armIdle() {
    clearIdle();
    if (closed || opts.idleStopMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (active === 0 && state === "up") void stopDaemon("idle");
    }, opts.idleStopMs);
    idleTimer.unref();
  }

  function scheduleRestart() {
    if (closed || opts.lazy || restartTimer) return;
    const delay = restartDelay;
    restartDelay = Math.min(restartDelay * 2, 30_000);
    log({ level: "info", msg: "KoSIT daemon restart scheduled", inMs: delay });
    restartTimer = setTimeout(() => {
      restartTimer = null;
      warm();
    }, delay);
    restartTimer.unref();
  }

  /** Spawns a daemon and resolves once it is healthy. Callers hold `starting`. */
  async function launch(): Promise<void> {
    starts++;
    const began = Date.now();
    state = "starting";
    let dead = false;
    const gone: { info: ExitInfo | null } = { info: null };
    let markExited!: () => void;
    exited = new Promise<void>((r) => {
      markExited = r;
    });
    let proc: ChildProcess;
    try {
      proc = opts.spawn();
    } catch (e) {
      state = "idle";
      markExited();
      throw e;
    }
    child = proc;

    const onGone = (info: ExitInfo) => {
      if (dead) return;
      dead = true;
      gone.info = info;
      if (child === proc) {
        child = null;
        const was = state;
        state = "idle";
        if (was === "up" && !closed) {
          // Crash / OOM kill while serving: the next validation (eager: the restart timer) starts a new daemon.
          log({ level: "error", msg: "KoSIT daemon exited unexpectedly", code: info.code, signal: info.signal });
          scheduleRestart();
        }
      }
      markExited();
    };
    proc.once("exit", (code, signal) => onGone({ code, signal }));
    proc.once("error", (e) => onGone({ code: null, signal: null, error: e.message }));

    log({ level: "info", msg: "KoSIT daemon starting", pid: proc.pid, start: starts });
    const deadline = began + opts.startTimeoutMs;
    for (;;) {
      if (dead || closed) {
        const info = gone.info;
        throw new Error(
          closed
            ? "einvoice-tools is shutting down"
            : `KoSIT daemon exited during startup (${info?.error ?? `code ${info?.code}, signal ${info?.signal}`})`,
        );
      }
      if (await opts.probe().catch(() => false)) {
        if (dead) continue;
        state = "up";
        restartDelay = firstRestartDelay;
        log({ level: "info", msg: "KoSIT daemon up", pid: proc.pid, startupMs: Date.now() - began });
        return;
      }
      if (Date.now() >= deadline) {
        state = "stopping";
        proc.kill("SIGKILL");
        await exited;
        throw new Error(`KoSIT daemon not healthy within ${opts.startTimeoutMs} ms`);
      }
      await sleep(probeEvery);
    }
  }

  async function ensureUp(): Promise<void> {
    for (;;) {
      if (closed) throw new Error("einvoice-tools is shutting down");
      if (state === "up") return;
      if (starting) return starting;
      if (state === "stopping") {
        await exited;
        continue;
      }
      starting = launch().finally(() => {
        starting = null;
      });
      return starting;
    }
  }

  async function stopDaemon(reason: string): Promise<void> {
    const proc = child;
    if (!proc) return;
    state = "stopping";
    log({ level: "info", msg: "KoSIT daemon stopping", reason, pid: proc.pid });
    proc.kill("SIGTERM");
    const force = setTimeout(() => proc.kill("SIGKILL"), killAfter);
    force.unref();
    await exited;
    clearTimeout(force);
    log({ level: "info", msg: "KoSIT daemon stopped", reason });
  }

  function warm() {
    ensureUp().then(
      () => {
        if (active === 0) armIdle();
      },
      (e: unknown) => {
        if (closed) return;
        log({ level: "error", msg: "KoSIT daemon failed to start", error: (e as Error).message });
        scheduleRestart();
      },
    );
  }

  return {
    lazy: opts.lazy,
    idleStopMs: opts.idleStopMs,
    state: () => state,
    starts: () => starts,
    warm,
    async use(fn, signal) {
      active++;
      clearIdle();
      try {
        for (let attempt = 0; ; attempt++) {
          await abortable(ensureUp(), signal);
          const generation = starts;
          try {
            return await fn();
          } catch (e) {
            if (attempt > 0 || signal?.aborted) throw e;
            // The daemon may have died under this request (the socket error can arrive before the exit event):
            // give the exit a moment to register, then restart once and retry.
            await Promise.race([exited, sleep(500)]);
            if (state === "up" && starts === generation) throw e;
            log({ level: "info", msg: "KoSIT daemon gone during a validation, retrying once" });
          }
        }
      } finally {
        active--;
        if (active === 0 && state === "up") armIdle();
      }
    },
    async close() {
      closed = true;
      clearIdle();
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = null;
      await stopDaemon("shutdown");
    },
  };
}

/** KoSIT client whose validations go through the supervisor; `health()` never starts the daemon. */
export function supervisedKositClient(client: KositClient, supervisor: KositSupervisor): KositClient {
  return {
    validate: (xml, signal) => supervisor.use(() => client.validate(xml, signal), signal),
    health: () => client.health(),
    supervisor,
  };
}
