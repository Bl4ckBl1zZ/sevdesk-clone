/**
 * Container entrypoint: supervises the KoSIT validator daemon (localhost only) and serves the HTTP API.
 * Configuration comes from the environment; defaults match services/einvoice-tools/Dockerfile.
 *
 * KoSIT is started lazily on the first XML validation and stopped after KOSIT_IDLE_STOP_MS without validations
 * (src/kosit.ts). KOSIT_LAZY=false restores the eager behaviour (start with the container, never idle out).
 */
import { spawn } from "node:child_process";
import { kositSupervisor, supervisedKositClient } from "./kosit.ts";
import { createApp } from "./server.ts";
import { kositClient, processRunner } from "./tools.ts";

const env = process.env;
const num = (name: string, fallback: number) => {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
/** Like `num`, but 0 is a valid value (e.g. KOSIT_IDLE_STOP_MS=0 = never stop). */
const numOrZero = (name: string, fallback: number) => {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
const flag = (name: string, fallback: boolean) => {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return !["0", "false", "no", "off"].includes(raw);
};

const JAVA = env.JAVA_BIN ?? "java";
const KOSIT_PORT = num("KOSIT_PORT", 8081);
const KOSIT_URL = env.KOSIT_URL ?? `http://127.0.0.1:${KOSIT_PORT}`;
const KOSIT_LAZY = flag("KOSIT_LAZY", true);
// Eager mode keeps the old "always running" behaviour unless an idle stop is configured explicitly.
const KOSIT_IDLE_STOP_MS = numOrZero("KOSIT_IDLE_STOP_MS", KOSIT_LAZY ? 5 * 60_000 : 0);
const KOSIT_START_TIMEOUT_MS = num("KOSIT_START_TIMEOUT_MS", 90_000);
const PORT = num("PORT", 8080);
const HOST = env.HOST ?? "0.0.0.0";

function log(entry: Record<string, unknown>) {
  console.info(JSON.stringify({ time: new Date().toISOString(), service: "einvoice-tools", ...entry }));
}

const rawKosit = kositClient(KOSIT_URL);
// KOSIT_START=0: an external daemon at KOSIT_URL, not managed here.
const supervisor =
  env.KOSIT_START === "0"
    ? null
    : kositSupervisor({
        spawn: () => {
          const configDir = env.KOSIT_CONFIG_DIR ?? "/opt/kosit/config";
          return spawn(
            JAVA,
            [
              `-Xmx${env.KOSIT_XMX ?? "768m"}`,
              "-jar",
              env.KOSIT_JAR ?? "/opt/kosit/validator.jar",
              "-s",
              `${configDir}/scenarios.xml`,
              "-r",
              configDir,
              "-D",
              "-G",
              "-H",
              "127.0.0.1",
              "-P",
              String(KOSIT_PORT),
            ],
            { stdio: ["ignore", "inherit", "inherit"] },
          );
        },
        probe: async () => (await rawKosit.health()) !== null,
        lazy: KOSIT_LAZY,
        idleStopMs: KOSIT_IDLE_STOP_MS,
        startTimeoutMs: KOSIT_START_TIMEOUT_MS,
        log,
      });
if (supervisor && !KOSIT_LAZY) supervisor.warm();

const mustangCommand = env.MUSTANG_CMD
  ? (JSON.parse(env.MUSTANG_CMD) as string[])
  : [
      JAVA,
      `-Xmx${env.MUSTANG_XMX ?? "1g"}`,
      "-Dfile.encoding=UTF-8",
      "-jar",
      env.MUSTANG_JAR ?? "/opt/mustang/Mustang-CLI.jar",
    ];

const server = createApp({
  kosit: supervisor ? supervisedKositClient(rawKosit, supervisor) : rawKosit,
  mustang: processRunner(mustangCommand),
  versions: {
    tools: env.EINVOICE_TOOLS_VERSION ?? "dev",
    kosit: env.KOSIT_VERSION ?? "unknown",
    xrechnungConfig: env.XRECHNUNG_CONFIG_VERSION ?? "unknown",
    mustang: env.MUSTANG_VERSION ?? "unknown",
  },
  maxBodyBytes: num("MAX_BODY_BYTES", 25 * 1024 * 1024),
  timeoutMs: num("TIMEOUT_MS", 120_000),
  mustangConcurrency: num("MUSTANG_CONCURRENCY", 2),
  log,
});

server.listen(PORT, HOST, () =>
  log({
    level: "info",
    msg: `listening on ${HOST}:${PORT}`,
    kosit: KOSIT_URL,
    kositMode: supervisor ? (KOSIT_LAZY ? "lazy" : "eager") : "external",
    kositIdleStopMs: supervisor ? KOSIT_IDLE_STOP_MS : null,
  }),
);

function shutdown(signal: string) {
  log({ level: "info", msg: `received ${signal}, shutting down` });
  void supervisor?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
