// Static asset worker for Freebuff Sites, plus live page data from GitHub.
// The asset host serves public/index.html for "/" by itself, so the request is
// passed through unchanged. Do not rewrite "/" to "/index.html": the asset host
// answers that with a redirect back to "/".
//
// /data/insights.json is read from the public GitHub repository so that the
// daily GitHub Actions job can update the page without a new deploy. If GitHub
// cannot be reached, the last copy in public/data/insights.json is served.

const GITHUB_OWNER = "dennistamyf"; // the GitHub username that owns the repository
const GITHUB_REPO = "hk-ai-tech-job-insights";
const GITHUB_BRANCH = "main";
const GITHUB_DATA_URL = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/public/data/insights.json`;

async function fromGitHub() {
  if (!GITHUB_OWNER || GITHUB_OWNER === "OWNER") return null;
  try {
    const res = await fetch(GITHUB_DATA_URL, {
      headers: { "user-agent": "hk-ai-tech-job-insights-site" },
    });
    if (!res.ok) return null;
    const body = await res.text();
    JSON.parse(body); // do not serve a broken file
    return body;
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/data/insights.json" && (request.method === "GET" || request.method === "HEAD")) {
      const body = await fromGitHub();
      if (body !== null) {
        return new Response(request.method === "HEAD" ? null : body, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=300",
          },
        });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
