#!/usr/bin/env node
// Read public Jobsdb Hong Kong job ads. Jobsdb answers plain HTTP clients with
// a bot check, so the search pages are opened in a headless browser and the job
// cards are read from the page. Ads of any age are kept; the page has a time
// filter. This source is optional: when the site blocks the read, the caller
// keeps the LinkedIn data and records the error.

export const JOBSDB_KEYWORDS = [
  "data analyst",
  "data engineer",
  "data scientist",
  "machine learning engineer",
  "AI engineer",
  "business intelligence analyst",
  "software engineer",
  "backend developer",
];

const CARD = 'article[data-automation="normalJob"]';

// Runs inside the page: reads the job cards of one search result page.
const EXTRACT = () => {
  const text = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
  return [...document.querySelectorAll('article[data-automation="normalJob"]')].map((card) => {
    const link = card.querySelector('a[data-automation="jobTitle"], h3 a, a[href*="/job/"]');
    return {
      title: text(card.querySelector('[data-automation="jobTitle"]')) || text(link),
      company: text(card.querySelector('[data-automation="jobCompany"]')),
      location: text(card.querySelector('[data-automation="jobLocation"]')),
      dateText: text(card.querySelector('[data-automation="jobListingDate"]')),
      snippet: text(card.querySelector('[data-automation="jobShortDescription"]')),
      href: link?.getAttribute("href") || "",
    };
  });
};

const FOREIGN_RE =
  /(Singapore|Malaysia|Kuala Lumpur|Taiwan|Taipei|Japan|Tokyo|Shanghai|Beijing|Shenzhen|Guangzhou|Macau|Bangkok|Thailand|Vietnam|Philippines|Indonesia|India|Australia|Sydney|London|United Kingdom|United States|New York|Canada|Toronto|Remote)/i;
const HK_RE = /Hong Kong|Kowloon|New Territories|Sha Tin|Tsuen Wan|Kwun Tong|Wan Chai|Central|Tsim Sha Tsui|Tai Po|Yuen Long|Tuen Mun|Sai Kung|Tseung Kwan O|Kwai Chung|Chai Wan|Fo Tan|Hung Hom|Causeway Bay|Quarry Bay|Chek Lap Kok|Tung Chung|Cyberport|Science Park/i;

export function isHongKong(location) {
  if (!location) return false;
  if (HK_RE.test(location)) return true;
  return !FOREIGN_RE.test(location);
}

// "4h ago", "25m ago", "12d ago", "30d+ ago". Jobsdb shows only "30d+" for
// ads older than 30 days, so those count as 31 days old.
export function daysFromText(t) {
  const s = (t || "").toLowerCase();
  if (!s) return null;
  if (/30d\+/.test(s)) return 31;
  const m = s.match(/(\d+)\s*(m|min|minute|h|hr|hour|d|day|w|week|mo|month|y|year)s?\s*ago/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit.startsWith("m") && (unit === "m" || unit.startsWith("min"))) return 0;
  if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour")) return 0;
  if (unit === "d" || unit.startsWith("day")) return n;
  if (unit === "w" || unit.startsWith("week")) return n * 7;
  if (unit === "mo" || unit.startsWith("month")) return n * 30;
  if (unit === "y" || unit.startsWith("year")) return n * 365;
  return null;
}

const idFromHref = (href) => (href.match(/\/job\/(\d+)/) || [])[1] || "";

export async function collectJobsdb({ pages = 3, gapMs = 3000, log = console.log } = {}) {
  const result = { keywords: JOBSDB_KEYWORDS, items: [], perQuery: [], errors: [], drops: {} };
  const drop = (why) => {
    result.drops[why] = (result.drops[why] || 0) + 1;
  };

  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    result.errors.push({
      query: "*",
      code: "NO_BROWSER",
      message: "Playwright is not installed, so Jobsdb pages cannot be read.",
    });
    return result;
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    result.errors.push({ query: "*", code: "NO_BROWSER", message: String(err.message || err) });
    return result;
  }

  const context = await browser.newContext({
    locale: "en-US",
    viewport: { width: 1280, height: 900 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();

  try {
    for (const keyword of JOBSDB_KEYWORDS) {
      for (let n = 1; n <= pages; n++) {
        const url = `https://hk.jobsdb.com/jobs?keywords=${encodeURIComponent(keyword)}&page=${n}`;
        let cards = [];
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await page.waitForSelector(CARD, { timeout: 45_000 });
          cards = await page.evaluate(EXTRACT);
        } catch (err) {
          const message = String(err.message || err).replace(/\s+/g, " ").slice(0, 200);
          const blocked = /timeout|waiting for selector/i.test(message);
          result.errors.push({
            query: `${keyword} (page ${n})`,
            code: blocked ? "BLOCKED" : "READ_FAILED",
            message,
          });
          log(`jobsdb failed: ${keyword} page ${n} - ${message}`);
          break; // this keyword is blocked; go to the next one
        }

        let kept = 0;
        for (const c of cards) {
          if (!c.title || !c.href) {
            drop("fragment");
            continue;
          }
          const id = idFromHref(c.href);
          if (!id) {
            drop("fragment");
            continue;
          }
          const days = daysFromText(c.dateText);
          if (days === null) {
            drop("no date");
            continue;
          }
          if (!isHongKong(c.location)) {
            drop("not in Hong Kong");
            continue;
          }
          result.items.push({
            id,
            title: c.title,
            company: c.company || "Not stated",
            location: c.location,
            url: `https://hk.jobsdb.com/job/${id}`,
            postedDaysAgo: days,
            snippet: c.snippet.slice(0, 200),
            query: keyword,
          });
          kept++;
        }
        result.perQuery.push({ query: `${keyword} (page ${n})`, results: cards.length, kept });
        log(`jobsdb ok: ${cards.length} results, ${kept} cards kept | ${keyword} page ${n}`);
        if (cards.length < 20) break; // last page for this keyword
        await new Promise((r) => setTimeout(r, gapMs));
      }
    }
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  return result;
}
