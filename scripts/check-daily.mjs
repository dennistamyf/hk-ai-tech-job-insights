#!/usr/bin/env node
// Check that the daily log exists for today (Hong Kong date) and that the
// page data was built from it. Exit code 1 when a check fails.

import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOTS = path.join(ROOT, "data", "snapshots");
const RAW = path.join(ROOT, "data", "raw", "queries");
const INSIGHTS = path.join(ROOT, "public", "data", "insights.json");

const hkDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(d);
const TODAY = hkDate(new Date());
const problems = [];
const ok = [];
const warns = [];
const MAX_PER_SITE = 200;

const files = existsSync(SNAPSHOTS)
  ? (await readdir(SNAPSHOTS)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
  : [];
const days = files.map((f) => f.slice(0, 10));

if (!files.length) {
  problems.push("No snapshot files in data/snapshots.");
} else {
  const latest = days[days.length - 1];
  if (latest === TODAY) ok.push(`Snapshot for today exists: data/snapshots/${TODAY}.json`);
  else problems.push(`Latest snapshot is ${latest}; today (Hong Kong) is ${TODAY}. Run: npm run daily`);

  // Every snapshot: valid JSON, date matches file name, jobs list present.
  for (const day of days) {
    try {
      const s = JSON.parse(await readFile(path.join(SNAPSHOTS, `${day}.json`), "utf8"));
      if (s.date !== day) problems.push(`Snapshot ${day}: date field is ${s.date}.`);
      if (!Array.isArray(s.jobs) || !s.jobs.length) problems.push(`Snapshot ${day}: no jobs.`);
    } catch (e) {
      problems.push(`Snapshot ${day}: cannot read JSON (${e.message}).`);
    }
  }

  // Today's run: all queries answered, no query errors.
  const todayFile = path.join(SNAPSHOTS, `${TODAY}.json`);
  if (existsSync(todayFile)) {
    const s = JSON.parse(await readFile(todayFile, "utf8"));
    const all = [...new Set(s.queries || [])];
    const seen = new Set((s.perQuery || []).map((p) => p.query));
    const missing = all.filter((q) => !seen.has(q));

    // LinkedIn is one source. A partly failed read is a warning, so a day with
    // usable ads from any site is still saved. No ads at all is a failure.
    const failed = s.errors || [];
    if (!s.jobs.length) problems.push("Today's snapshot: no ads at all.");
    if (!missing.length && !failed.length) {
      ok.push(`All ${all.length} LinkedIn searches have a result in today's snapshot, no errors.`);
    } else {
      const codes = [...new Set(failed.map((e) => e.code || "error"))].join(", ");
      warns.push(
        `LinkedIn: ${failed.length} of ${all.length} searches failed${codes ? ` [${codes}]` : ""}, ${missing.length} have no result. Ads from those searches are missing; the other sites are used.`
      );
      if (failed.length) {
        const msgs = [...new Set(failed.map((e) => String(e.message || "").replace(/\s+/g, " ").slice(0, 300)))].slice(0, 2);
        const names = failed.slice(0, 3).map((e) => e.query);
        warns.push(`Error details: ${msgs.join(" | ")}`);
        warns.push(`Failing searches: ${names.join(" | ")}`);
      }
    }
    ok.push(`Today's snapshot has ${s.jobs.length} unique ads in scope.`);

    // One cap per job site: no site may add more than MAX_PER_SITE ads.
    const bySite = {};
    for (const j of s.jobs) bySite[j.source || "LinkedIn"] = (bySite[j.source || "LinkedIn"] || 0) + 1;
    for (const [site, n] of Object.entries(bySite)) {
      if (n > MAX_PER_SITE) problems.push(`Today's snapshot: ${n} ads from ${site}; the cap is ${MAX_PER_SITE} per site.`);
      else ok.push(`${site}: ${n} ads (cap ${MAX_PER_SITE}).`);
    }

    // cpjobs is an extra source. A failed read is a warning, not a failure.
    const cp = s.cpjobs || null;
    if (!cp) warns.push("cpjobs: no record in today's snapshot (run the scrape again).");
    else if ((cp.errors || []).length) {
      const codes = [...new Set(cp.errors.map((e) => e.code))].join(", ");
      warns.push(`cpjobs: ${cp.errors.length} read error(s) [${codes}]. Other data is kept.`);
    } else if (!(cp.perQuery || []).length) {
      warns.push("cpjobs: no result pages read in today's snapshot.");
    } else ok.push(`cpjobs: ${bySite.cpjobs || 0} ads from ${cp.perQuery.length} result pages, no errors.`);

    // Jobsdb is an extra source. A blocked read is a warning, not a failure.
    const jd = s.jobsdb || null;
    if (!jd) warns.push("Jobsdb: no record in today's snapshot (run the scrape again).");
    else if ((jd.errors || []).length) {
      const codes = [...new Set(jd.errors.map((e) => e.code))].join(", ");
      warns.push(`Jobsdb: ${jd.errors.length} read error(s) [${codes}]. LinkedIn data is kept.`);
    } else if (!(jd.perQuery || []).length) {
      warns.push("Jobsdb: no result pages read in today's snapshot.");
    } else ok.push(`Jobsdb: ${bySite.Jobsdb || 0} ads from ${jd.perQuery.length} result pages, no errors.`);

    const rawToday = existsSync(RAW) ? (await readdir(RAW)).filter((f) => f.startsWith(TODAY)).length : 0;
    if (rawToday) ok.push(`Raw LinkedIn query results saved for today: ${rawToday} files.`);
    else warns.push("No raw LinkedIn query results saved for today.");
  }
}

// Page data must come from today's snapshot.
if (!existsSync(INSIGHTS)) {
  problems.push("public/data/insights.json is missing. Run: npm run build");
} else {
  const d = JSON.parse(await readFile(INSIGHTS, "utf8"));
  if (d.snapshotDate === TODAY) ok.push(`insights.json is built from ${TODAY} (history days: ${d.history?.length || 0}).`);
  else problems.push(`insights.json is built from ${d.snapshotDate}; today is ${TODAY}. Run: npm run build`);
  const lastHist = d.history?.[d.history.length - 1];
  if (lastHist && lastHist.date !== d.snapshotDate) problems.push(`History ends at ${lastHist.date}, but snapshot date is ${d.snapshotDate}.`);
}

console.log(`Daily log check for ${TODAY} (Hong Kong)`);
console.log(`Snapshots on file: ${days.length} day(s)${days.length ? ` (${days.join(", ")})` : ""}`);
for (const line of ok) console.log(`  OK   ${line}`);
for (const line of warns) console.log(`  WARN ${line}`);
for (const line of problems) console.log(`  FAIL ${line}`);
console.log(problems.length ? `\nResult: FAILED (${problems.length} problem(s)).` : "\nResult: PASSED.");
process.exit(problems.length ? 1 : 0);
