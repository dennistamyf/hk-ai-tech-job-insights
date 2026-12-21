const $ = (sel) => document.querySelector(sel);

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function fmtDate(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function postedLabel(days) {
  if (days <= 0) return "Today";
  if (days === 1) return "1 day ago";
  if (days < 7) return `${days} days ago`;
  const w = Math.round(days / 7);
  return w === 1 ? "1 week ago" : `${w} weeks ago`;
}

function changeBadge(c) {
  if (c === 0) return `<span class="change" title="Same count as the week before">no change</span>`;
  const cls = c > 0 ? "up" : "down";
  const txt = c > 0 ? `+${c} vs prior week` : `${c} vs prior week`;
  return `<span class="change ${cls}" title="Ads in the last 7 days compared with ads posted 8–14 days ago">${txt}</span>`;
}

function barList(el, rows, opts = {}) {
  if (!rows.length) {
    el.innerHTML = `<p class="empty">No data yet.</p>`;
    return;
  }
  const max = Math.max(...rows.map((r) => r.count), 1);
  el.innerHTML = rows
    .map(
      (r) => `
      <div class="bar-row">
        <span class="name" title="${esc(r.name)}">${esc(r.name)}</span>
        <div class="track"><div class="fill ${opts.teal ? "teal" : ""}" style="width:${r.count ? Math.max((r.count / max) * 100, 3) : 0}%"></div></div>
        <span class="num">${esc(r.num ?? r.count)}</span>
      </div>`
    )
    .join("");
}

async function main() {
  let data;
  try {
    const res = await fetch("./data/insights.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    $("#stamp").textContent = "The data file could not be loaded. Try again later.";
    console.error(err);
    return;
  }

  const t = data.totals;
  const allJobs = data.jobs || [];
  const skillCategories = data.skillCategories || {};

  $("#stamp").textContent = `Data snapshot: ${fmtDate(data.snapshotDate)} · ads posted in the last ${data.windowDays} days`;
  document.title = `Hong Kong AI & Tech Job Insights · ${fmtDate(data.snapshotDate)}`;

  // ---------- Filter state and derived data --------------------------------
  const filter = { industry: null, field: null };
  let activeCat = "All";

  const jobsInView = () =>
    allJobs.filter(
      (j) => (!filter.industry || j.industry === filter.industry) && (!filter.field || j.field === filter.field)
    );

  function skillsInView(jobs) {
    const map = new Map();
    for (const j of jobs) {
      for (const s of j.skills || []) {
        const row = map.get(s) || { name: s, count: 0, thisWeek: 0, prevWeek: 0 };
        row.count += 1;
        if (j.daysAgo <= 6) row.thisWeek += 1;
        else if (j.daysAgo <= 13) row.prevWeek += 1;
        map.set(s, row);
      }
    }
    return [...map.values()]
      .map((r) => ({
        ...r,
        category: skillCategories[r.name] || "Other",
        share: jobs.length ? Math.round((r.count / jobs.length) * 1000) / 10 : 0,
        weekChange: r.thisWeek - r.prevWeek,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  // ---------- Summary cards -------------------------------------------------
  function renderCards(jobs) {
    const skillsFound = new Set();
    for (const j of jobs) for (const s of j.skills || []) skillsFound.add(s);
    const filtered = Boolean(filter.industry || filter.field);
    const cards = [
      {
        label: "Job ads in view",
        value: jobs.length,
        hint: filtered ? `of ${t.jobs} in the last ${data.windowDays} days` : `posted in the last ${data.windowDays} days`,
      },
      { label: "Posted in last 7 days", value: jobs.filter((j) => j.daysAgo <= 6).length, hint: "0–6 days before the snapshot" },
      { label: "Companies hiring", value: new Set(jobs.map((j) => j.company)).size, hint: "with at least one ad in view" },
      {
        label: "Skills with a match",
        value: skillsFound.size,
        hint: `from a fixed list of ${t.skillListSize || "tracked"} skills`,
      },
    ];
    $("#cards").innerHTML = cards
      .map(
        (c) => `
      <div class="card">
        <p class="label">${esc(c.label)}</p>
        <p class="value">${esc(c.value)}</p>
        <p class="hint">${esc(c.hint)}</p>
      </div>`
      )
      .join("");
  }

  // ---------- Industry and work field rows (click to filter) ----------------
  function clickableRows(rows, kind) {
    const max = Math.max(...rows.map((r) => r.count), 1);
    return rows
      .map((r) => {
        const pressed = filter[kind] === r.name;
        const disabled = r.count === 0 && !pressed;
        const num = r.share === null ? `${r.count} ad${r.count === 1 ? "" : "s"}` : `${r.count} · ${r.share}%`;
        return `
      <button type="button" class="bar-row bar-btn" data-kind="${kind}" data-name="${esc(r.name)}" aria-pressed="${pressed}" ${disabled ? "disabled" : ""} title="Select to filter by ${esc(r.name)}">
        <span class="name">${esc(r.name)}${r.recruiter ? ` <em>(employer hidden, not in shares)</em>` : ""}</span>
        <div class="track" aria-hidden="true"><div class="fill ${kind === "field" ? "teal" : "amber"}" style="width:${r.count ? Math.max((r.count / max) * 100, 3) : 0}%"></div></div>
        <span class="num">${esc(num)}</span>
      </button>`;
      })
      .join("");
  }

  function renderSectorRows() {
    $("#industries").innerHTML = clickableRows(data.industries || [], "industry");
    $("#fields").innerHTML = clickableRows(data.fields || [], "field");
  }

  function onSectorClick(e) {
    const btn = e.target.closest("button[data-kind]");
    if (!btn || btn.disabled) return;
    const kind = btn.dataset.kind;
    const name = btn.dataset.name;
    filter[kind] = filter[kind] === name ? null : name;
    renderAll();
  }
  $("#industries").addEventListener("click", onSectorClick);
  $("#fields").addEventListener("click", onSectorClick);

  $("#clear-filter").addEventListener("click", () => {
    filter.industry = null;
    filter.field = null;
    renderAll();
  });

  // ---------- Skills --------------------------------------------------------
  function renderSkills(jobs) {
    const skills = skillsInView(jobs);
    const maxCount = Math.max(...skills.map((s) => s.count), 1);
    const categories = ["All", ...new Set(skills.map((s) => s.category))];
    if (!categories.includes(activeCat)) activeCat = "All";

    const filterBox = $("#skill-filters");
    filterBox.innerHTML = categories
      .map(
        (c) =>
          `<button type="button" class="chip" data-cat="${esc(c)}" aria-pressed="${c === activeCat}">${esc(c)}</button>`
      )
      .join("");

    const list = skills.filter((s) => activeCat === "All" || s.category === activeCat);
    $("#skills").innerHTML = list.length
      ? list
          .slice(0, 25)
          .map((s) => {
            const rank = skills.indexOf(s) + 1;
            return `
        <div class="skill">
          <span class="rank">${rank}</span>
          <span class="skill-name">${esc(s.name)}<small>${esc(s.category)}</small></span>
          <div class="track" aria-hidden="true"><div class="fill" style="width:${Math.max((s.count / maxCount) * 100, 3)}%"></div></div>
          <span class="skill-val"><strong>${s.count}</strong><span class="share">${s.share}% of ads</span>${changeBadge(s.weekChange)}</span>
        </div>`;
          })
          .join("")
      : `<p class="empty">No skills matched in this view.</p>`;

    const filtered = Boolean(filter.industry || filter.field);
    $("#skills-sub").textContent = filtered
      ? `Showing ${jobs.length} ad${jobs.length === 1 ? "" : "s"} in the selected sector or field. The number shows ads in view that mention the skill. The change compares ads in view posted in the last 7 days with ads posted 8–14 days ago. Small counts move a lot.`
      : `The number shows how many ads in the window mention the skill. The change compares ads posted in the last 7 days with ads posted 8–14 days ago.`;
  }
  $("#skill-filters").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-cat]");
    if (!btn) return;
    activeCat = btn.dataset.cat;
    renderSkills(jobsInView());
  });

  // ---------- Jobs -----------------------------------------------------------
  function renderJobs(jobs) {
    $("#jobs-count").textContent = `${jobs.length} ad${jobs.length === 1 ? "" : "s"}${filter.industry || filter.field ? " in view" : ""}`;
    $("#jobs").innerHTML = jobs.length
      ? jobs
          .map((j) => {
            const tags = (j.skills || []).slice(0, 10).map((s) => `<span class="tag">${esc(s)}</span>`).join("");
            return `
      <article class="job">
        <div>
          <a class="title" href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">${esc(j.title)}</a>
          <div class="meta">${esc(j.company)}<span class="sep">·</span>${esc(j.location)}</div>
        </div>
        <div class="when">${esc(postedLabel(j.daysAgo))}</div>
        ${j.snippet ? `<p class="snippet">${esc(j.snippet)}</p>` : ""}
        <div class="tags">
          <span class="tag industry" title="Industry: the employer's business">${esc(j.industry)}</span>
          <span class="tag field" title="Work field: the area of the job">${esc(j.field)}</span>
          ${j.role !== j.field ? `<span class="tag role" title="Role group">${esc(j.role)}</span>` : ""}
          ${tags}
        </div>
      </article>`;
          })
          .join("")
      : `<p class="empty">No ads in the current filter on this snapshot date. Press Clear filter to see all ads.</p>`;
  }

  // ---------- Full render ----------------------------------------------------
  function renderAll() {
    const jobs = jobsInView();
    renderSectorRows();
    const filtered = Boolean(filter.industry || filter.field);
    const parts = [filter.industry, filter.field].filter(Boolean);
    $("#filter-summary").hidden = !filtered;
    $("#clear-filter").hidden = !filtered;
    if (filtered) $("#filter-summary").textContent = `${parts.join(" · ")} — ${jobs.length} of ${t.jobs} ads`;
    renderCards(jobs);
    renderSkills(jobs);
    renderJobs(jobs);
  }

  // ---------- Static panels (not changed by the sector filters) --------------
  barList(
    $("#roles"),
    (data.roles || []).map((r) => ({ name: r.name, count: r.count, num: `${r.count} · ${r.share}%` }))
  );
  barList(
    $("#activity"),
    (data.activity || []).map((a) => ({ name: a.label, count: a.count, num: `${a.count} ads` })),
    { teal: true }
  );
  barList(
    $("#companies"),
    (data.companies || []).map((c) => ({ name: c.name, count: c.count, num: `${c.count} ad${c.count > 1 ? "s" : ""}` }))
  );
  const hist = data.history || [];
  barList(
    $("#history"),
    hist.map((h) => ({ name: fmtDate(h.date), count: h.jobs, num: `${h.jobs} ads` }))
  );
  $("#history").insertAdjacentHTML(
    "beforeend",
    `<p class="sub" style="margin:10px 0 0">${
      data.sincePrevious
        ? `${data.sincePrevious.newJobs} new ad${data.sincePrevious.newJobs === 1 ? "" : "s"} since the snapshot on ${fmtDate(data.sincePrevious.date)}.`
        : "This is the first snapshot. The daily change appears from the next snapshot."
    }</p>`
  );

  // ---------- Method ---------------------------------------------------------
  const m = data.method || {};
  $("#method").innerHTML = [
    `Source: ${esc(m.source)} The script ran ${esc(m.queries)} search queries for Hong Kong.`,
    esc(m.note),
    `Skills: ${esc(m.weekChangeNote)} Skill counts are text matches. A skill appears when its name or a common short form is in the ad title or in the public text of the ad.`,
    `Industry: ${esc(m.industryNote)}`,
    `Work field: ${esc(m.fieldNote)}`,
    "The sample is small. A filtered view can rest on a few ads, and the page shows the number of ads in view. This page is not a full count of the Hong Kong job market. Always read the full ad on LinkedIn before you apply.",
  ]
    .map((x) => `<li>${x}</li>`)
    .join("");

  renderAll();
}

main();
