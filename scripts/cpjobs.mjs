#!/usr/bin/env node
// Read public cpjobs.com job ads. cpjobs answers plain HTTP requests, so no
// browser is needed: the search listing carries the job cards inside the page,
// and each job page carries the full ad text as schema.org data.
// Every ad of the listed section is saved to data/cpjobs-all.json, and the ads
// the caller accepts (the narrow AI, data and software scope) are returned.

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALL_FILE = path.join(ROOT, "data", "cpjobs-all.json");
const BASE = "https://www.cpjobs.com";
const CATEGORY = "information-technology";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function get(url, tries = 2) {
  let lastError;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastError;
}

// The page payload holds job cards as JSON inside quoted scripts. Join the
// chunks, then read each {"job":{...}} object with a brace matcher.
function flightText(html) {
  let text = "";
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  for (const m of html.matchAll(re)) {
    try {
      text += JSON.parse(m[1]);
    } catch {
      // a broken chunk is skipped; the rest still parse
    }
  }
  return text;
}

function endOfObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (!depth) return i;
    }
  }
  return -1;
}

export function jobCards(html) {
  const text = flightText(html);
  const cards = [];
  const marker = '"job":{';
  let at = 0;
  while ((at = text.indexOf(marker, at)) !== -1) {
    const start = at + marker.length - 1;
    const end = endOfObject(text, start);
    if (end < 0) break;
    try {
      cards.push(JSON.parse(text.slice(start, end + 1)));
    } catch {
      // skip a card that does not parse
    }
    at = end;
  }
  return cards;
}

export function daysFromLabel(label) {
  const s = String(label || "").toLowerCase().trim();
  if (!s) return null;
  if (s === "today" || s === "just posted") return 0;
  if (s === "yesterday") return 1;
  const m = s.match(/(\d+)\s*(minute|hour|day|week|month)/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === "minute" || unit === "hour") return 0;
  if (unit === "day") return n;
  if (unit === "week") return n * 7;
  if (unit === "month") return n * 30;
  return null;
}

const FOREIGN_RE =
  /(Singapore|Malaysia|Kuala Lumpur|Taiwan|Taipei|Japan|Tokyo|Shanghai|Beijing|Shenzhen|Guangzhou|Macau|Bangkok|Thailand|Vietnam|Philippines|Indonesia|India|Australia|Sydney|London|United Kingdom|United States|New York|Canada|Toronto|Remote)/i;

export function isHongKong(location) {
  const s = String(location || "").trim();
  if (!s || /^(location|not specified)$/i.test(s)) return true; // a Hong Kong board ad
  if (/Hong Kong|Kowloon|New Territories/i.test(s)) return true;
  return !FOREIGN_RE.test(s);
}

const decode = (html) =>
  String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();

export function jobPosting(html) {
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const data = JSON.parse(m[1].trim());
      const list = Array.isArray(data) ? data : [data];
      for (const d of list) if (d && d["@type"] === "JobPosting") return d;
    } catch {
      // not the block we want
    }
  }
  return null;
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function collectCpjobs({ pages = 15, limit = 200, accept = () => true, log = console.log, concurrency = 4 } = {}) {
  const result = { category: CATEGORY, perQuery: [], items: [], errors: [], drops: {} };
  const drop = (why) => {
    result.drops[why] = (result.drops[why] || 0) + 1;
  };

  const byId = new Map();
  for (let page = 1; page <= pages; page++) {
    const url = `${BASE}/hk/en/jobs/${CATEGORY}?page=${page}`;
    let cards = [];
    try {
      cards = jobCards(await get(url));
    } catch (err) {
      result.errors.push({ query: `page ${page}`, code: "READ_FAILED", message: String(err.message || err).slice(0, 200) });
      log(`cpjobs failed: page ${page} - ${String(err.message || err).slice(0, 120)}`);
      break;
    }
    if (!cards.length) break; // past the last page

    let kept = 0;
    for (const c of cards) {
      if (!c || !c.id || !c.title) {
        drop("fragment");
        continue;
      }
      if (byId.has(String(c.id))) continue;
      const days = daysFromLabel(c.postedLabel);
      if (days === null) {
        drop("no date");
        continue;
      }
      if (!isHongKong(c.location)) {
        drop("not in Hong Kong");
        continue;
      }
      byId.set(String(c.id), {
        id: String(c.id),
        title: String(c.title).trim(),
        company: String(c.companyName || "").trim() || "Not stated",
        location: String(c.location || "").trim() || "Hong Kong",
        url: `${BASE}/hk/en/job/${c.slug || "job"}-${c.id}`,
        postedDaysAgo: days,
      });
      kept++;
    }
    result.perQuery.push({ query: `${CATEGORY} page ${page}`, results: cards.length, kept });
    log(`cpjobs ok: ${cards.length} cards, ${kept} kept | page ${page}`);
    if (byId.size >= limit) break;
  }

  // Newest first, then read the full ad text for the ads that are kept.
  const chosen = [...byId.values()].sort((a, b) => a.postedDaysAgo - b.postedDaysAgo).slice(0, limit);
  result.items = await mapLimit(chosen, concurrency, async (job) => {
    try {
      const html = await get(job.url, 1);
      const posting = jobPosting(html);
      const text = posting ? decode(posting.description) : "";
      return { ...job, snippet: text.replace(/\s+/g, " ").slice(0, 200), text: text.slice(0, 20_000) };
    } catch (err) {
      result.errors.push({ query: job.url, code: "READ_FAILED", message: String(err.message || err).slice(0, 120) });
      return { ...job, snippet: "", text: "" };
    }
  });

  // Keep every IT ad for the IT role step, then return only the ads the caller
  // accepts (the narrow AI, data and software scope).
  await writeFile(
    ALL_FILE,
    JSON.stringify(
      result.items.map((j) => ({
        id: j.id,
        title: j.title,
        company: j.company,
        location: j.location,
        url: j.url,
        postedDaysAgo: j.postedDaysAgo,
        snippet: j.snippet,
        text: String(j.text || "").slice(0, 4000),
      })),
      null,
      1
    )
  ).catch(() => {});
  result.items = result.items.filter((j) => accept(j));

  return result;
}
