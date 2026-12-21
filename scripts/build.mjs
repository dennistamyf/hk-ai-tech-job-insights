#!/usr/bin/env node
// Aggregate daily snapshots into one file for the page: public/data/insights.json
// Also adds an industry (employer's business) and a work field (area of the job)
// to each ad, using the rules in scripts/sectors.json.

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOTS = path.join(ROOT, "data", "snapshots");
const OUT_DIR = path.join(ROOT, "public", "data");
const WINDOW_DAYS = 30;
const MAX_PER_SITE = 200; // ads kept per job site

const dayNumber = (iso) => Math.floor(new Date(`${iso}T00:00:00Z`).getTime() / 86_400_000);
const daysBetween = (a, b) => dayNumber(a) - dayNumber(b);

// ---------- Sector rules --------------------------------------------------
const sectorRules = JSON.parse(await readFile(path.join(ROOT, "scripts", "sectors.json"), "utf8"));
const skillCatalog = JSON.parse(await readFile(path.join(ROOT, "scripts", "skills.json"), "utf8"));

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (s) => new RegExp(`(?:^|[^a-z0-9])${escapeRe(s)}(?:$|[^a-z0-9])`, "i");

const companyKeys = Object.keys(sectorRules.companies)
  .map((key) => ({ key, re: wordRe(key), industry: sectorRules.companies[key] }))
  .sort((a, b) => b.key.length - a.key.length);

const keywordHit = (text, words) => Boolean(text) && words.some((w) => wordRe(w).test(text));

const industryNames = sectorRules.industries.map((i) => i.name);
const recruiterName = sectorRules.recruiter.name;
const fieldByRole = {};
for (const f of sectorRules.fields) for (const r of f.roles) fieldByRole[r] = f.name;

function industryOf(job) {
  const company = job.company || "";
  const hay = `${company}\n${job.title || ""}\n${job.snippet || ""}`;

  // 1. Company table (a known employer is trusted over keywords).
  for (const c of companyKeys) {
    if (c.re.test(company)) return c.industry;
  }
  // 2. Recruiter keywords in the company name.
  if (keywordHit(company, sectorRules.recruiter.keywords)) return recruiterName;
  // 3. Industry keywords: company name first, then the ad title and snippet.
  for (const text of [company, hay]) {
    for (const ind of sectorRules.industries) {
      if (keywordHit(text, ind.keywords)) return ind.name;
    }
  }
  return sectorRules.defaultIndustry;
}

// ---------- Snapshots ------------------------------------------------------
const files = (await readdir(SNAPSHOTS)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
if (!files.length) {
  console.error("No snapshots in data/snapshots. Run: node scripts/scrape.mjs");
  process.exit(1);
}

const snapshots = [];
for (const f of files) snapshots.push(JSON.parse(await readFile(path.join(SNAPSHOTS, f), "utf8")));

const latest = snapshots[snapshots.length - 1];
const date = latest.date;

// All in-scope ads as of the snapshot date, of any age. The page has a time filter.
const siteOf = (j) => j.source || "LinkedIn";
const withAge = latest.jobs
  .map((j) => ({
    ...j,
    source: siteOf(j),
    daysAgo: daysBetween(date, j.postedDate),
    industry: industryOf(j),
    field: fieldByRole[j.role] || "Other",
  }))
  .filter((j) => j.daysAgo >= 0)
  .sort((a, b) => a.daysAgo - b.daysAgo || a.title.localeCompare(b.title));

// Keep at most MAX_PER_SITE ads from each site, newest first.
const perSite = new Map();
const jobs = [];
for (const j of withAge) {
  const n = perSite.get(j.source) || 0;
  if (n >= MAX_PER_SITE) continue;
  perSite.set(j.source, n + 1);
  jobs.push(j);
}

const N = jobs.length;

// ---------- Skills (global lists; the page also recomputes them when a filter is on) ----
const skillThisWeek = new Map();
const skillPrevWeek = new Map();
for (const j of jobs) {
  for (const s of j.skills || []) {
    if (j.daysAgo <= 6) skillThisWeek.set(s, (skillThisWeek.get(s) || 0) + 1);
    else if (j.daysAgo <= 13) skillPrevWeek.set(s, (skillPrevWeek.get(s) || 0) + 1);
  }
}
const skillCat = {};
for (const s of skillCatalog) skillCat[s.name] = s.category;

const skillCount = new Map();
for (const j of jobs) for (const s of j.skills || []) skillCount.set(s, (skillCount.get(s) || 0) + 1);
const skills = [...skillCount.entries()]
  .map(([name, count]) => ({
    name,
    category: skillCat[name] || "Other",
    count,
    share: N ? Math.round((count / N) * 1000) / 10 : 0,
    thisWeek: skillThisWeek.get(name) || 0,
    prevWeek: skillPrevWeek.get(name) || 0,
    weekChange: (skillThisWeek.get(name) || 0) - (skillPrevWeek.get(name) || 0),
  }))
  .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

// Categories for every matched skill, so the page can regroup skills under a filter.
const skillCategories = {};
for (const s of skills) skillCategories[s.name] = s.category;

// ---------- Industry (employer's business) --------------------------------
const recruiterCount = jobs.filter((j) => j.industry === recruiterName).length;
const namedCount = N - recruiterCount;
const industryRows = industryNames.map((name) => {
  const count = jobs.filter((j) => j.industry === name).length;
  return {
    name,
    count,
    share: namedCount ? Math.round((count / namedCount) * 1000) / 10 : 0,
    recruiter: false,
    inShares: true,
  };
});
industryRows.push({
  name: recruiterName,
  count: recruiterCount,
  share: null,
  recruiter: true,
  inShares: false,
});
const industries = industryRows.sort((a, b) => b.count - a.count || 0);

// ---------- Work field (area of the job) -----------------------------------
const fields = sectorRules.fields
  .map((f) => {
    const count = jobs.filter((j) => j.field === f.name).length;
    return { name: f.name, count, share: N ? Math.round((count / N) * 1000) / 10 : 0 };
  })
  .sort((a, b) => b.count - a.count || 0);

// ---------- Roles ----------------------------------------------------------
const roleCount = new Map();
for (const j of jobs) roleCount.set(j.role, (roleCount.get(j.role) || 0) + 1);
const roles = [...roleCount.entries()]
  .map(([name, count]) => ({ name, count, share: N ? Math.round((count / N) * 1000) / 10 : 0 }))
  .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

// ---------- Companies ------------------------------------------------------
const companyCount = new Map();
for (const j of jobs) companyCount.set(j.company, (companyCount.get(j.company) || 0) + 1);
const companies = [...companyCount.entries()]
  .map(([name, count]) => ({ name, count }))
  .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

// ---------- Posting activity by week bucket --------------------------------
const buckets = [
  { key: "0-6", label: "Last 7 days", from: 0, to: 6 },
  { key: "7-13", label: "7–13 days ago", from: 7, to: 13 },
  { key: "14-29", label: "14–29 days ago", from: 14, to: 29 },
  { key: "30-89", label: "30–89 days ago", from: 30, to: 89 },
  { key: "90+", label: "90 days ago or more", from: 90, to: null },
];
const activity = buckets.map((b) => ({
  label: b.label,
  from: b.from,
  to: b.to,
  count: jobs.filter((j) => j.daysAgo >= b.from && (b.to === null || j.daysAgo <= b.to)).length,
}));

// ---------- Snapshot history (one line per scraped day) --------------------
// Counts per time window, so the page can show the history for the chosen window.
const history = snapshots.map((s) => {
  const ages = s.jobs.map((j) => daysBetween(s.date, j.postedDate)).filter((d) => d >= 0);
  return {
    date: s.date,
    // A window of N days holds the ads with an age of 0 to N-1 days.
    counts: {
      d7: ages.filter((d) => d < 7).length,
      d30: ages.filter((d) => d < 30).length,
      d90: ages.filter((d) => d < 90).length,
      all: ages.length,
    },
    companies: new Set(s.jobs.map((j) => j.company)).size,
  };
});

// ---------- Day-over-day change (only when an older snapshot exists) -------
let sincePrevious = null;
if (snapshots.length >= 2) {
  const prev = snapshots[snapshots.length - 2];
  const prevJobs = new Set(prev.jobs.map((j) => j.id));
  const nowJobs = new Set(jobs.map((j) => j.id));
  sincePrevious = {
    date: prev.date,
    days: daysBetween(date, prev.date),
    newJobs: [...nowJobs].filter((id) => !prevJobs.has(id)).length,
  };
}

const out = {
  generatedAt: new Date().toISOString(),
  snapshotDate: date,
  windowDays: WINDOW_DAYS,
  totals: {
    jobs: N,
    jobsLast7: jobs.filter((j) => j.daysAgo < 7).length,
    jobsLast30: jobs.filter((j) => j.daysAgo < 30).length,
    jobsAnyAge: N,
    bySource: Object.fromEntries(
      [...new Set(jobs.map((j) => j.source))].map((s) => [s, jobs.filter((j) => j.source === s).length])
    ),
    companies: companies.length,
    skillsTracked: skills.length,
    skillListSize: skillCatalog.length,
    roles: roles.length,
    namedEmployerAds: namedCount,
    recruiterAds: recruiterCount,
  },
  skills: skills.slice(0, 25),
  skillCategories,
  industries,
  fields,
  roles,
  companies: companies.slice(0, 12),
  activity,
  history,
  sincePrevious,
  jobs: jobs.map((j) => ({
    id: j.id,
    source: j.source,
    title: j.title,
    company: j.company,
    location: j.location,
    url: j.url,
    postedDate: j.postedDate,
    daysAgo: j.daysAgo,
    role: j.role,
    industry: j.industry,
    field: j.field,
    skills: j.skills || [],
    snippet: j.snippet || "",
  })),
  method: {
    source: latest.source || "Public LinkedIn job listings found with agent-reach (public-web search) and public job board ads.",
    queries: latest.queries?.length || 0,
    cpjobsPages: latest.cpjobs?.perQuery?.length || 0,
    jobsdbQueries: latest.jobsdb?.perQuery?.length || 0,
    note: "Counts cover ads that were visible on the snapshot date, of any age. The time buttons on the page set how old an ad can be. Skills are matched from the ad title and the public text of the ad (for cpjobs and Jobsdb, the text the board shows). Ads that do not show a posting date, or that show a different location, are left out. Jobsdb shows only '30d+' for ads older than 30 days; these count as 31 days old.",
    weekChangeNote: "Week change compares ads posted in the last 7 days with ads posted 7–13 days ago. It moves with a small number of ads.",
    industryNote:
      "Industry is the employer's business, set by a rule file: a company table first, then keywords in the company name and ad text. Ads from recruitment agencies have their own group because the real employer is hidden. They are not part of the industry shares. Every sector is shown, even when it has 0 ads.",
    fieldNote:
      "Work field is the area of the job, grouped from the role groups: AI & Machine Learning; Data & Analytics (data science, data analysis and BI, data engineering, analytics engineering, data architecture); Software Engineering; Cloud & Platform.",
  },
};

await mkdir(OUT_DIR, { recursive: true });
await writeFile(path.join(OUT_DIR, "insights.json"), JSON.stringify(out, null, 1));
console.log(
  `Built public/data/insights.json | ${date} | jobs ${N} | last 7 days ${out.totals.jobsLast7} | skills ${skills.length} | companies ${companies.length} | snapshots ${snapshots.length}`
);
console.log("Per site:", JSON.stringify(out.totals.bySource), `(cap ${MAX_PER_SITE} per site)`);
console.log("Industries:", industries.map((i) => `${i.name} ${i.count}`).join(" | "));
console.log("Fields:", fields.map((f) => `${f.name} ${f.count}`).join(" | "));
