#!/usr/bin/env node
// Daily logging loop for this VM. Wakes at 08:00 Hong Kong time, runs the
// scrape, the build and the daily check, and writes one line per step to
// data/daily-log.txt. Flags: --now (run once at start, then keep scheduling),
// --once (run one daily job and exit), --at=HH:MM (Hong Kong time, default 08:00).
// Note: this process lives only while the VM runs, and it cannot publish the
// site. Publishing needs a deploy from the Freebuff chat.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const LOG = path.join(DATA, "daily-log.txt");
const argv = process.argv.slice(2);
const ONCE = argv.includes("--once");
const RUN_NOW = argv.includes("--now");
const AT = (argv.find((a) => a.startsWith("--at="))?.slice(5) || "08:00").match(/^(\d{1,2}):(\d{2})$/);
if (!AT) throw new Error("Use --at=HH:MM (Hong Kong time), for example --at=08:00");
const [AT_H, AT_M] = [Number(AT[1]), Number(AT[2])];
const TZ = "Asia/Hong_Kong";
const PATH_WITH_LOCAL = `${process.env.HOME}/.local/bin:${process.env.PATH}`;

const hkParts = (d) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(d).map((x) => [x.type, x.value])
  );
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
};
const hkToday = (d = new Date()) => {
  const p = hkParts(d);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
};
const hkNow = (d = new Date()) => {
  const p = hkParts(d);
  return `${hkToday(d)} ${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}:${String(p.s).padStart(2, "0")} HKT`;
};

// Next 08:00 Hong Kong time after `now`. Hong Kong has no daylight saving time,
// so UTC+8 is fixed.
function nextRun(now) {
  const p = hkParts(now);
  const nowMin = p.h * 60 + p.mi;
  const targetMin = AT_H * 60 + AT_M;
  let dayOffset = nowMin < targetMin ? 0 : 1;
  const hkMidnightTodayUtc = Date.UTC(p.y, p.mo - 1, p.d) - 8 * 3600_000;
  return new Date(hkMidnightTodayUtc + dayOffset * 86_400_000 + targetMin * 60_000);
}

const log = async (line) => {
  const text = `[${hkNow()}] ${line}`;
  console.log(text);
  await mkdir(DATA, { recursive: true });
  await appendFile(LOG, text + "\n");
};

async function step(name, file) {
  const started = Date.now();
  try {
    const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, "scripts", file)], {
      cwd: ROOT,
      env: { ...process.env, PATH: PATH_WITH_LOCAL },
      timeout: 30 * 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const summary = stdout.trim().split("\n").filter(Boolean).slice(-1)[0] || "ok";
    await log(`${name}: OK (${secs}s) - ${summary}`);
    return { ok: true, stdout };
  } catch (err) {
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    // Print the child output so the reason shows in the Actions log.
    const stdout = String(err.stdout || "").trim();
    const stderr = String(err.stderr || "").trim();
    if (stdout) console.log(stdout);
    if (stderr) console.error(stderr);
    // Keep the failing lines in the daily log.
    const fails = stdout.split("\n").filter((l) => l.includes("FAIL")).slice(-4).join(" | ");
    const tail = fails || stderr.split("\n").filter(Boolean).slice(-3).join(" | ") || err.message;
    await log(`${name}: FAILED (${secs}s) - ${tail}`);
    return { ok: false };
  }
}

async function runDaily() {
  await log(`Daily job start (snapshot day ${hkToday()}).`);
  const scrape = await step("scrape", "scrape.mjs");
  if (!scrape.ok) {
    await log("Daily job: scrape failed. Old snapshot kept.");
    return false;
  }
  const build = await step("build", "build.mjs");
  if (!build.ok) {
    await log("Daily job: build failed.");
    return false;
  }
  const check = await step("check", "check-daily.mjs");
  if (check.ok) await log("Daily job: PASSED. Data is built locally; publish needs a deploy in Freebuff.");
  else await log("Daily job: check FAILED. See lines above.");
  return check.ok;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 60_000)));
const waitUntil = async (target) => {
  while (Date.now() < target.getTime()) await sleep(target.getTime() - Date.now());
};

if (RUN_NOW || ONCE) {
  const ok = await runDaily();
  if (ONCE) process.exit(ok ? 0 : 1);
}

await log(`Scheduler started (pid ${process.pid}). Daily job at ${String(AT_H).padStart(2, "0")}:${String(AT_M).padStart(2, "0")} Hong Kong time.`);
for (;;) {
  const next = nextRun(new Date());
  await log(`Scheduler: sleeping until ${hkNow(next)}.`);
  await waitUntil(next);
  await runDaily();
}
