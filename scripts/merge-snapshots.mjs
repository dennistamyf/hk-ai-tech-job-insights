#!/usr/bin/env node
// Keep every ad that any saved daily snapshot has seen, not only the ads of the
// latest run. The running job appends: each day's snapshot holds today's ads
// plus the ads from earlier days that are not in it yet, newest first, with at
// most MAX_PER_SITE ads per job site. The build then reads this one file.

import { readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOTS = path.join(ROOT, "data", "snapshots");
const MAX_PER_SITE = 200;

const dayNumber = (iso) => Math.floor(new Date(`${iso}T00:00:00Z`).getTime() / 86_400_000);
const siteOf = (j) => j.source || "LinkedIn";
const newestFirst = (a, b) =>
  dayNumber(b.postedDate) - dayNumber(a.postedDate) || String(a.title).localeCompare(String(b.title));

const files = (await readdir(SNAPSHOTS)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
if (!files.length) {
  console.error("No snapshots in data/snapshots.");
  process.exit(1);
}

const today = files[files.length - 1];
const snapshots = [];
for (const f of files) snapshots.push({ file: f, data: JSON.parse(await readFile(path.join(SNAPSHOTS, f), "utf8")) });

const current = snapshots[snapshots.length - 1].data;
const date = current.date;

// One record per site and ad ID. Keep the record with the most text, and use
// the posting date of the record, so the age stays correct on later days.
const seen = new Map();
for (const { data } of snapshots) {
  for (const j of data.jobs || []) {
    if (!j || !j.id || !j.postedDate) continue;
    if (dayNumber(j.postedDate) > dayNumber(date)) continue; // a future date is wrong
    const key = `${siteOf(j)}:${j.id}`;
    const old = seen.get(key);
    if (!old || String(j.snippet || "").length > String(old.snippet || "").length) seen.set(key, j);
  }
}

// Newest ads first, at most MAX_PER_SITE from each site.
const perSite = new Map();
const jobs = [];
for (const j of [...seen.values()].sort(newestFirst)) {
  const site = siteOf(j);
  const n = perSite.get(site) || 0;
  if (n >= MAX_PER_SITE) continue;
  perSite.set(site, n + 1);
  jobs.push({ ...j, source: site });
}

const counts = {};
for (const j of jobs) counts[siteOf(j)] = (counts[siteOf(j)] || 0) + 1;

const before = (current.jobs || []).length;
current.jobs = jobs;
current.counts = counts;
await writeFile(path.join(SNAPSHOTS, today), JSON.stringify(current, null, 1));

console.log(
  `Merged ${snapshots.length} snapshot(s): today ${before} ads -> ${jobs.length} ads (${JSON.stringify(counts)}, cap ${MAX_PER_SITE} per site).`
);
