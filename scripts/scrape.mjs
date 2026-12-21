#!/usr/bin/env node
// Read public job ads for Hong Kong from LinkedIn (agent-reach), cpjobs.com
// (plain requests) and Jobsdb (headless browser), then keep the ads that are
// (1) in Hong Kong and (2) in scope (AI, data, software). Ads of any age are
// kept; the page has a time filter. Each site is capped at MAX_PER_SITE ads.
// One snapshot per day.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const RAW_QUERIES = path.join(DATA, "raw", "queries");
const SNAPSHOTS = path.join(DATA, "snapshots");
const AGENT_REACH = process.env.AGENT_REACH_BIN || "agent-reach";
const PATH_WITH_LOCAL = `${process.env.HOME}/.local/bin:${process.env.PATH}`;
const LIMIT = 50;
const MAX_PER_SITE = 200; // ads kept per job site in one snapshot
const JOBSDB_PAGES = 3; // result pages read per Jobsdb keyword
const CPJOBS_PAGES = 15; // result pages read on cpjobs (15 cards each)
const QUERY_GAP_MS = 10_000;
const STOP_CODES = new Set(["RATE_LIMITED", "PLATFORM_BLOCKED", "NEED_LOGIN", "BUSY", "TIMEOUT", "UPSTREAM_BROKEN"]);

const argv = process.argv.slice(2);
const args = new Set(argv);
const FRESH = args.has("--fresh");
const TRAINING = args.has("--dry"); // parse saved raw results only, do not call LinkedIn
const ONLY_QUERY = argv.find((a) => a.startsWith("--only="))?.slice(7);
const MAX_NEW = Number(argv.find((a) => a.startsWith("--max-new="))?.slice(10) || 99);
// Which sites to read. Default: all. Example: --sources=cpjobs
const SOURCES = new Set(
  (argv.find((a) => a.startsWith("--sources="))?.slice(10) || "linkedin,jobsdb,cpjobs")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const skills = JSON.parse(await readFile(path.join(ROOT, "scripts", "skills.json"), "utf8"));
for (const s of skills) s.rx = new RegExp(s.re, s.flags ?? "i");

const hkToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(new Date());
const TODAY = hkToday();

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const DISTRICT =
  "(?:Kowloon Bay|Kowloon Tong|Kowloon City|Kowloon|Tsim Sha Tsui|Mong Kok|Yau Ma Tei|Jordan|Wan Chai|Wan Chai District|Central|Sheung Wan|Admiralty|Happy Valley|Causeway Bay|North Point|Quarry Bay|Tai Koo|Taikoo|Sha Tin|Sha Tin District|Shatin|Tai Wai|Tsuen Wan|Kwun Tong|Kwun Tong District|Tseung Kwan O|Sai Kung|Tai Po|Yuen Long|Tuen Mun|Hung Hom|Chai Wan|Kwai Chung|Aberdeen|Tai Kok Tsui|Cyberport|Science Park|Chek Lap Kok|Airport|Island East|Islands District|Lantau|New Territories|Hong Kong Island|San Po Kong|Diamond Hill|Olympic|Ho Man Tin|To Kwa Wan|Fortress Hill|Tin Hau|Sai Ying Pun|Kennedy Town|Ap Lei Chau|Repulse Bay|Discovery Bay|Tung Chung|Ma On Shan|Fanling|Sheung Shui|Lai Chi Kok|Sham Shui Po|Prince Edward|Pok Fu Lam|Mid-Levels)";
const LOC_END_RE = new RegExp(`(?:(${DISTRICT})(?:,\\s*|\\s+))?(?:Hong Kong(?:\\s*SAR)?|New Territories|Kowloon)\\s*$`, "i");
const FOREIGN_RE =
  /(United States|Australia|New South Wales|Sydney|Melbourne|Brisbane|Canberra|New York|California|San Francisco|Seattle|Austin|London|United Kingdom|Manchester|Singapore|Bangkok|Thailand|India|Malaysia|Kuala Lumpur|Taiwan|Taipei|Japan|Tokyo|Shanghai|Beijing|Shenzhen|Guangzhou|Macau|Vietnam|Philippines|Indonesia|Jakarta|Canada|Toronto|Vancouver|Germany|France|Europe|LATAM|Latin America|Remote)/i;

const DATE_RE = /\b(Just now|(?:Reposted\s+)?(\d+|an?|one)\s*(minute|hour|day|week|month|year)s?\s+ago)/i;

const ROLE_RULES = [
  [/data\s*scien|data scientist/i, "Data Science"],
  [/\bml\b|machine learning|mlops|\bai\b|ai engineer|ai developer|ai scientist|ai specialist|ai agent|artificial intelligence|\bllm|genai|generative|computer vision|\bnlp\b|deep learning|prompt/i, "AI & Machine Learning"],
  [/analytics engineer/i, "Analytics Engineering"],
  [/data architect|architect[^,]*data/i, "Data Architecture"],
  [/data engineer|big data|data platform|\betl\b/i, "Data Engineering"],
  [/business intelligence|\bbi\b|power bi|tableau|data analyst|analytics|data analytics|reporting analyst|insight analyst|bi developer|bi analyst|data visuali/i, "Data Analyst & BI"],
  [/mlops|devops|\bsre\b|site reliability|cloud engineer|platform engineer/i, "Cloud & Platform"],
  [/software engineer|software developer|developer|programmer|full.?stack|back.?end|front.?end|application engineer|engineer[^,]*software|mobile engineer|android|\bios\b|web engineer/i, "Software Engineering"],
];

const SKIP_SNIPPET =
  /^(Be among|Be an early|No longer accepting|See who|Direct message|Show more|Show less|Get notified|Set alert|About the job|Apply|Save|Report this job|\.\.\.|#{1,4}\s*(Seniority|Employment|Job function|Industries))|AI-powered advice|how you fit|applicants?$|See how you compare|Easy Apply|Am I a good fit|Tailor my resume/i;

// True when the text after the date line jumps straight to another heading,
// which means the page is a "similar jobs" list, not a job ad.
function looksLikeFragment(tail) {
  const first = tail
    .split("\n")
    .map(clean)
    .find((l) => l && !SKIP_SNIPPET.test(l));
  return !first || first.startsWith("#");
}

function clean(s) {
  return (s || "").replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trim();
}

function classifyRole(title) {
  for (const [re, name] of ROLE_RULES) if (re.test(title)) return name;
  return null;
}

function companyFromSearchTitle(t) {
  const s = clean((t || "").split(/\s+[|—\-]\s+LinkedIn/)[0]);
  let m = s.match(/^(.+?)\s+hiring\s+.+?\s+in\s+.+$/i);
  if (m) return clean(m[1]);
  m = s.match(/^.+?\s+at\s+(.+?)\s+(?:—|–|-)\s+/);
  if (m) return clean(m[1]);
  return "";
}

function parseItem(item) {
  const text = (item.text || "").replace(/\u00a0/g, " ").replace(/\r/g, "");
  if (text.trim().length < 200) return { drop: "fragment" };

  // The job heading must be near the top of the page. A page that starts with
  // a long "similar jobs" list is not a job page.
  const hM = text.match(/^(#{1,4})\s*(.+?)\s*$/m);
  if (!hM || hM.index > 200) return { drop: "fragment" };
  const title = clean(hM[2]);
  if (!title) return { drop: "fragment" };

  // Job ID: trailing number of the LinkedIn job URL.
  const idMatch = item.url.match(/jobs\/view\/(?:.*-)?(\d{6,})/) || item.url.match(/[?&](?:currentJobId|jobId)=(\d+)/);
  const id = idMatch ? idMatch[1] : crypto.createHash("sha1").update(item.url).digest("hex").slice(0, 12);

  // Meta block (company + location) and posting age come right after the heading.
  const after = text.slice(hM.index + hM[0].length);
  const dm = after.slice(0, 420).match(DATE_RE);
  if (!dm) return { drop: "no date near heading" };
  const pre = after.slice(0, dm.index);
  if (/\n\s*\.\.\.\s*\n/.test(pre)) return { drop: "fragment" };

  // Short pages that jump straight to another heading are "similar jobs" lists.
  if (text.trim().length < 700 && looksLikeFragment(after.slice(dm.index + dm[0].length))) return { drop: "fragment" };

  const phrase = dm[1].toLowerCase();
  let days;
  if (/just now/.test(phrase)) days = 0;
  else {
    const n = /^\d+$/.test(dm[2]) ? Number(dm[2]) : 1;
    const unit = dm[3].toLowerCase();
    if (unit === "minute" || unit === "hour") days = 0;
    else if (unit === "day") days = n;
    else if (unit === "week") days = n * 7;
    else if (unit === "month") days = n * 30;
    else if (unit === "year") days = n * 365;
    else return { drop: "no date" };
  }

  const lines = pre
    .split("\n")
    .map((l) => clean(l.replace(/^#{1,4}\s*/, "")))
    .filter((l) => l && !/^(Apply|Save|LinkedIn|Jobs|\.\.\.)$/i.test(l));
  if (!lines.length) return { drop: "no location" };
  const meta = lines[lines.length - 1];
  const locMatch = meta.match(LOC_END_RE);
  if (!locMatch) return { drop: FOREIGN_RE.test(meta) ? "not in Hong Kong" : "no location" };

  const location = clean(locMatch[0]).replace(/\s+/g, " ");
  let company = clean(meta.slice(0, locMatch.index)).replace(/[\s,–—\-]+$/, "");
  if (/^(Hong Kong|Kowloon|New Territories)$/i.test(company)) company = "";
  if (!company || /^at\b/i.test(company) || company.length > 80) company = companyFromSearchTitle(item.title);
  company = clean(company.replace(/\s*\|.*$/, "")) || "Not stated";

  // Description: drop the "Similar jobs" block at the page end.
  let desc = text.split(/\n#{1,4}\s*Similar jobs\b/i)[0];
  desc = desc.replace(/\n-{3,}\s*$/g, "").trim();

  // Snippet: first useful line after the application boilerplate.
  let snippet = "";
  const tail = desc.slice(Math.min(desc.length, hM.index + hM[0].length + dm.index + dm[0].length));
  const cand = tail
    .split("\n")
    .map(clean)
    .filter((l) => l.length >= 45 && !SKIP_SNIPPET.test(l) && !/^[-*•\d]/.test(l) && !/^#/.test(l));
  snippet = clean(cand.slice(0, 2).join(" ")).slice(0, 200);

  const haystack = `${title}\n${desc}`;
  const found = [];
  for (const s of skills) if (s.rx.test(haystack)) found.push(s.name);

  const role = classifyRole(title);
  if (!role) return { drop: "role out of scope" };

  return {
    id,
    source: "LinkedIn",
    title,
    company,
    location,
    url: item.url,
    postedDaysAgo: days,
    postedDate: addDays(TODAY, -days),
    role,
    skills: found,
    snippet,
  };
}

const queryHash = (q) => crypto.createHash("sha1").update(q).digest("hex").slice(0, 10);
const rawFile = (q, day = TODAY) => path.join(RAW_QUERIES, `${day}-${queryHash(q)}.json`);

async function loadRaw(q) {
  for (const day of [TODAY, null]) {
    if (day) {
      if (existsSync(rawFile(q, day))) return JSON.parse(await readFile(rawFile(q, day), "utf8"));
    } else {
      const files = (await readdir(RAW_QUERIES)).filter((f) => f.endsWith(".json"));
      for (const f of files) {
        const j = JSON.parse(await readFile(path.join(RAW_QUERIES, f), "utf8"));
        if (j.query === q) return j;
      }
    }
  }
  return null;
}

async function runQuery(q) {
  const saved = await loadRaw(q);
  if (saved && saved.date === TODAY && !FRESH) return { ...saved, cached: true };
  try {
    const { stdout } = await execFileAsync(AGENT_REACH, ["linkedin", "jobs", q, "--limit", String(LIMIT)], {
      env: { ...process.env, PATH: PATH_WITH_LOCAL },
      timeout: 90_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const out = JSON.parse(stdout);
    const rec = { date: TODAY, query: q, fetchedAt: new Date().toISOString(), ...out };
    await writeFile(rawFile(q), JSON.stringify(rec, null, 1));
    return rec;
  } catch (err) {
    return { query: q, ok: false, error: { code: "EXEC_FAILED", message: String(err.message || err) } };
  }
}

await mkdir(RAW_QUERIES, { recursive: true });
await mkdir(SNAPSHOTS, { recursive: true });

const allQueries = JSON.parse(await readFile(path.join(ROOT, "scripts", "queries.json"), "utf8"));
const queries = SOURCES.has("linkedin") ? allQueries.filter((q) => !ONLY_QUERY || q.includes(ONLY_QUERY)) : [];

const all = [];
const drops = {};
const errors = [];
const perQuery = [];
let calls = 0;

for (const q of queries) {
  if (TRAINING) {
    const j = await loadRaw(q);
    if (!j || !j.ok) continue;
    var res = { ...j, cached: true };
  } else {
    if (calls && !FRESH && (await loadRaw(q))?.date !== TODAY) await new Promise((r) => setTimeout(r, QUERY_GAP_MS));
    const cachedToday = (await loadRaw(q))?.date === TODAY && !FRESH;
    if (!cachedToday && calls >= MAX_NEW) {
      console.log(`skipping (max new queries this run): ${q}`);
      continue;
    }
    if (!cachedToday) calls++;
    res = await runQuery(q);
  }
  if (!res.ok) {
    const code = res.error?.code || "UNKNOWN";
    errors.push({ query: q, code, message: res.error?.message });
    console.log(`query failed [${code}]: ${q}`);
    if (STOP_CODES.has(code)) {
      console.log(`stopping: ${code}. The last good data is kept.`);
      break;
    }
    continue;
  }
  const items = res.items || [];
  const before = all.length;
  for (const it of items) {
    if (!it || !it.url) continue;
    const parsed = parseItem(it);
    if (!parsed) continue;
    if (parsed.drop) {
      drops[parsed.drop] = (drops[parsed.drop] || 0) + 1;
      continue;
    }
    parsed.query = q;
    all.push(parsed);
  }
  perQuery.push({ query: q, results: items.length, kept: all.length - before });
  console.log(`query ok: ${items.length} results, ${all.length - before} in scope | ${q}`);
}

// ---------- cpjobs ---------------------------------------------------------
// cpjobs answers plain HTTP requests, so no browser is needed. A failed read
// never stops the other sites.
let cpjobs = { category: "information-technology", perQuery: [], items: [], errors: [], drops: {} };
if (!TRAINING && SOURCES.has("cpjobs")) {
  const { collectCpjobs } = await import("./cpjobs.mjs");
  cpjobs = await collectCpjobs({
    pages: CPJOBS_PAGES,
    limit: MAX_PER_SITE,
    accept: (job) => Boolean(classifyRole(job.title)),
  });
  for (const [why, n] of Object.entries(cpjobs.drops || {})) drops[why] = (drops[why] || 0) + n;
  for (const it of cpjobs.items) {
    const role = classifyRole(it.title);
    if (!role) continue; // already counted as out of scope by the reader
    const hay = `${it.title}\n${it.text || ""}`;
    const found = [];
    for (const s of skills) if (s.rx.test(hay)) found.push(s.name);
    all.push({
      id: it.id,
      source: "cpjobs",
      title: it.title,
      company: it.company,
      location: it.location,
      url: it.url,
      postedDaysAgo: it.postedDaysAgo,
      postedDate: addDays(TODAY, -it.postedDaysAgo),
      role,
      skills: found,
      snippet: it.snippet || "",
      query: "cpjobs",
    });
  }
}

// ---------- Jobsdb ---------------------------------------------------------
// Jobsdb blocks plain HTTP clients, so its pages are read in a headless
// browser. A Jobsdb failure never stops the LinkedIn data.
let jobsdb = { keywords: [], items: [], perQuery: [], errors: [], drops: {} };
if (!TRAINING && !ONLY_QUERY && SOURCES.has("jobsdb")) {
  const { collectJobsdb } = await import("./jobsdb.mjs");
  jobsdb = await collectJobsdb({ pages: JOBSDB_PAGES });
  for (const [why, n] of Object.entries(jobsdb.drops || {})) drops[why] = (drops[why] || 0) + n;
  for (const it of jobsdb.items) {
    const role = classifyRole(it.title);
    if (!role) {
      drops["role out of scope"] = (drops["role out of scope"] || 0) + 1;
      continue;
    }
    const hay = `${it.title}\n${it.snippet || ""}`;
    const found = [];
    for (const s of skills) if (s.rx.test(hay)) found.push(s.name);
    all.push({
      id: it.id,
      source: "Jobsdb",
      title: it.title,
      company: it.company,
      location: it.location,
      url: it.url,
      postedDaysAgo: it.postedDaysAgo,
      postedDate: addDays(TODAY, -it.postedDaysAgo),
      role,
      skills: found,
      snippet: it.snippet,
      query: it.query,
    });
  }
}

// Dedupe by site and job ID. Keep the record with the most text.
const siteOf = (j) => j.source || "LinkedIn";
const byId = new Map();
for (const j of all) {
  const key = `${siteOf(j)}:${j.id}`;
  const old = byId.get(key);
  if (!old || (j.snippet || "").length > (old.snippet || "").length) byId.set(key, j);
}
const newestFirst = (a, b) => a.postedDaysAgo - b.postedDaysAgo || a.title.localeCompare(b.title);

// Keep at most MAX_PER_SITE ads from each site, newest first.
function capPerSite(list) {
  const seen = new Map();
  const out = [];
  for (const j of list) {
    const site = siteOf(j);
    const n = seen.get(site) || 0;
    if (n >= MAX_PER_SITE) continue;
    seen.set(site, n + 1);
    out.push(j);
  }
  return out;
}

const jobs = capPerSite([...byId.values()].sort(newestFirst));

const snapshotFile = path.join(SNAPSHOTS, `${TODAY}.json`);
let previous = null;
if (existsSync(snapshotFile)) previous = JSON.parse(await readFile(snapshotFile, "utf8")).jobs || [];
// A run that failed or skipped queries keeps the larger of old and new sets for the same day.
const finalJobs = capPerSite((previous && previous.length > jobs.length ? previous : jobs).slice().sort(newestFirst));
const mergedPerQuery = perQuery.length ? perQuery : existsSync(snapshotFile) ? JSON.parse(await readFile(snapshotFile, "utf8")).perQuery || [] : [];
const countBySite = (list) => {
  const out = {};
  for (const j of list) out[siteOf(j)] = (out[siteOf(j)] || 0) + 1;
  return out;
};

await writeFile(
  snapshotFile,
  JSON.stringify(
    {
      date: TODAY,
      windowDays: null,
      source:
        "Public LinkedIn job listings found with agent-reach (public-web search), public cpjobs.com Hong Kong job ads, and public Jobsdb Hong Kong job ads read in a headless browser.",
      queries: allQueries,
      perQuery: mergedPerQuery,
      errors,
      cpjobs: {
        category: cpjobs.category || "information-technology",
        perQuery: cpjobs.perQuery || [],
        errors: cpjobs.errors || [],
        drops: cpjobs.drops || {},
      },
      jobsdb: {
        keywords: jobsdb.keywords || [],
        perQuery: jobsdb.perQuery || [],
        errors: jobsdb.errors || [],
        drops: jobsdb.drops || {},
      },
      counts: countBySite(finalJobs),
      jobs: finalJobs,
    },
    null,
    1
  )
);

console.log(`\nToday ${TODAY}: ${finalJobs.length} unique jobs in scope (any age).`);
console.log("Per site:", JSON.stringify(countBySite(finalJobs)), `(cap ${MAX_PER_SITE} per site)`);
console.log("Dropped:", drops);
if (errors.length) console.log("LinkedIn errors:", errors.map((e) => `${e.code} (${e.query})`).join("; "));
if (cpjobs.errors.length) console.log("cpjobs errors:", cpjobs.errors.map((e) => `${e.code} (${e.query})`).join("; "));
if (jobsdb.errors.length) console.log("Jobsdb errors:", jobsdb.errors.map((e) => `${e.code} (${e.query})`).join("; "));
console.log(`Posted in last 7 days (0-6 days ago): ${finalJobs.filter((j) => j.postedDaysAgo <= 6).length}; companies: ${new Set(finalJobs.map((j) => j.company)).size}`);
console.log("Snapshot:", path.relative(ROOT, snapshotFile));
