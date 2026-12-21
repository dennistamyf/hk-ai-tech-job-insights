#!/usr/bin/env node
// Add every cpjobs Information Technology ad that the LinkedIn scope rules left
// out, with an IT role group, so the whole IT section is in the day's snapshot.
// Runs after the scrape, before the merge. Prints the role counts.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALL = path.join(ROOT, "data", "cpjobs-all.json");
const SNAPSHOTS = path.join(ROOT, "data", "snapshots");

export const IT_ROLE_RULES = [
  [/data\s*scien|data scientist/i, "Data Science"],
  [/\bml\b|machine learning|mlops|\bai\b|ai engineer|ai developer|ai scientist|ai specialist|ai agent|artificial intelligence|\bllm|genai|generative|computer vision|\bnlp\b|deep learning|prompt/i, "AI & Machine Learning"],
  [/analytics engineer/i, "Analytics Engineering"],
  [/data architect|architect[^,]*data/i, "Data Architecture"],
  [/data engineer|big data|data platform|\betl\b/i, "Data Engineering"],
  [/business intelligence|\bbi\b|power bi|tableau|data analyst|analytics|data analytics|reporting analyst|insight analyst|bi developer|bi analyst|data visuali/i, "Data Analyst & BI"],
  [/mlops|devops|\bsre\b|site reliability|cloud engineer|platform engineer/i, "Cloud & Platform"],
  [/software engineer|software developer|developer|programmer|full.?stack|back.?end|front.?end|application engineer|engineer[^,]*software|mobile engineer|android|\bios\b|web engineer/i, "Software Engineering"],
  [/security|cyber ?security|infosec|penetration test|soc analyst/i, "Security & Risk"],
  [/quality assurance|\bqa\b|tester|test analyst|test engineer|sdet|automation test/i, "QA & Testing"],
  [/\bdba\b|database administrator|database specialist|database engineer|database analyst/i, "Database"],
  [/network|infrastructure|system administrator|sysadmin|server|data cent(er|re)|telecom|field service|system(s)? engineer|backup/i, "Network & Infrastructure"],
  [/it support|help ?desk|technical support|desktop support|support engineer|service desk|operations analyst|it operations/i, "IT Support & Operations"],
  [/business analyst|system analyst|systems analyst|analyst programmer|solution analyst|business systems|functional consultant/i, "Business & Systems Analysis"],
  [/it manager|project manager|programme manager|program manager|delivery manager|scrum master|product owner|it director|head of (it|technology)|\bcto\b|chief technology|information technology|digital transformation|smart campus/i, "IT Management"],
  [/programmer|developer|engineer|analyst|technician|consultant|specialist|administrator|architect|computer|software|application|system|\bit\b/i, "General IT"],
];

const classify = (title) => {
  for (const [re, name] of IT_ROLE_RULES) if (re.test(title)) return name;
  return null;
};

const skills = JSON.parse(await readFile(path.join(ROOT, "scripts", "skills.json"), "utf8"));
const skillRx = skills.map((s) => ({ name: s.name, rx: new RegExp(s.re, s.flags ?? "i") }));

const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

let all;
try {
  all = JSON.parse(await readFile(ALL, "utf8"));
} catch {
  console.log("No data/cpjobs-all.json. Nothing to add.");
  process.exit(0);
}
if (!all.length) {
  console.log("No cpjobs ads in data/cpjobs-all.json.");
  process.exit(0);
}

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(new Date());
const file = path.join(SNAPSHOTS, `${today}.json`);
let snap;
try {
  snap = JSON.parse(await readFile(file, "utf8"));
} catch {
  console.error(`No snapshot for ${today}. Run the scrape first.`);
  process.exit(1);
}

const have = new Set(snap.jobs.map((j) => `${j.source || "LinkedIn"}:${j.id}`));
const roleCount = {};
const skipped = [];
const added = [];

for (const ad of all) {
  if (have.has(`cpjobs:${ad.id}`)) continue;
  const role = classify(ad.title);
  if (!role) {
    skipped.push(ad.title);
    continue;
  }
  const hay = `${ad.title}\n${ad.text || ""}`;
  const found = skillRx.filter((s) => s.rx.test(hay)).map((s) => s.name);
  roleCount[role] = (roleCount[role] || 0) + 1;
  added.push({
    id: ad.id,
    source: "cpjobs",
    title: ad.title,
    company: ad.company || "Not stated",
    location: ad.location || "Hong Kong",
    url: ad.url,
    postedDaysAgo: ad.postedDaysAgo,
    postedDate: addDays(today, -ad.postedDaysAgo),
    role,
    skills: found,
    snippet: ad.snippet || "",
    query: "cpjobs",
  });
}

snap.jobs = [...snap.jobs, ...added];

const counts = {};
for (const j of snap.jobs) counts[j.source || "LinkedIn"] = (counts[j.source || "LinkedIn"] || 0) + 1;
snap.counts = counts;
if (snap.cpjobs) snap.cpjobs.roles = { ...(snap.cpjobs.roles || {}), ...roleCount };
await writeFile(file, JSON.stringify(snap, null, 1));

console.log(`cpjobs IT ads added: ${added.length} (snapshot now ${snap.jobs.length} ads).`);
console.log("cpjobs roles:", JSON.stringify(roleCount));
if (skipped.length) {
  console.log(`cpjobs titles with no IT role (${skipped.length}):`, skipped.slice(0, 40).join(" | "));
}
