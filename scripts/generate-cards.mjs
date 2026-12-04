#!/usr/bin/env node
/**
 * Renders the three README cards (stats, top languages, streak) from live
 * GitHub data into profile/*.svg.
 *
 * Why this exists: the hosted github-readme-stats endpoint is paused and kept
 * serving an old snapshot, and the CI action rendered 0 stars because the
 * workflow token cannot read repos outside its own installation. Everything
 * here is computed from public data, so the numbers match the profile page.
 *
 * Env: GITHUB_LOGIN (default koyelkar24), GITHUB_TOKEN (optional, avoids the
 * low unauthenticated rate limit inside Actions).
 */
import { mkdirSync, writeFileSync } from "node:fs";

const LOGIN = process.env.GITHUB_LOGIN ?? "koyelkar24";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const OUT_DIR = process.env.CARDS_OUT_DIR ?? "profile";

const COLORS = {
  bg: "#0d1117",
  border: "#0A84FF",
  accent: "#38BDF8",
  hot: "#0A84FF",
  label: "#60A5FA",
  muted: "#94a3b8",
  text: "#e2e8f0",
  track: "#1f2937",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LANG_COLORS = {
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  Python: "#3572A5",
  HTML: "#e34c26",
  CSS: "#663399",
  Dockerfile: "#384d54",
  Shell: "#89e051",
  Rust: "#dea584",
  C: "#555555",
  Java: "#b07219",
  "C++": "#f34b7d",
  Go: "#00ADD8",
  Ruby: "#701516",
  PHP: "#4F5D95",
  Vue: "#41b883",
  Svelte: "#ff3e00",
  SCSS: "#c6538c",
  Jupyter: "#DA5B0B",
  "Jupyter Notebook": "#DA5B0B",
  Makefile: "#427819",
  Docker: "#384d54",
  Batchfile: "#C1F12E",
  PowerShell: "#012456",
  TeX: "#3D6117",
  MDX: "#fcb32c",
};
const FALLBACK_LANG_COLORS = ["#00f5ff", "#ff007f", "#a855f7", "#e2e8f0", "#40c463", "#f0883e"];

const esc = (v) =>
  String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const dayLabel = (iso) => {
  const [, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}`;
};
const headers = { "user-agent": "profile-card-renderer", accept: "application/vnd.github+json" };
if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;

async function api(path, { search = false } = {}) {
  const res = await fetch(`https://api.github.com${path}`, { headers });
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${res.statusText}`);
  return res.json();
}

/* ---------------------------------- data --------------------------------- */

async function fetchContributionCalendar() {
  const res = await fetch(`https://github.com/users/${LOGIN}/contributions`, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; profile-card-renderer)" },
  });
  if (!res.ok) throw new Error(`contributions page -> ${res.status}`);
  const html = await res.text();

  const counts = new Map();
  for (const tip of html.matchAll(
    /<tool-tip[^>]*for="contribution-day-component-(\d+)-(\d+)"[^>]*>([\s\S]*?)<\/tool-tip>/g,
  )) {
    const n = tip[3].replace(/<[^>]+>/g, "").match(/^(\d+) contribution/);
    counts.set(`${tip[1]}-${tip[2]}`, n ? Number(n[1]) : 0);
  }
  const days = [
    ...html.matchAll(/data-date="(\d{4}-\d{2}-\d{2})"\s+id="contribution-day-component-(\d+)-(\d+)"/g),
  ]
    .map((c) => ({ date: c[1], count: counts.get(`${c[2]}-${c[3]}`) ?? 0 }))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (days.length < 300) throw new Error(`unexpected calendar (${days.length} days)`);
  return days;
}

async function fetchRepos() {
  const repos = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await api(`/users/${LOGIN}/repos?per_page=100&page=${page}&type=owner`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos;
}

async function fetchLanguages(repos) {
  const bytes = new Map();
  for (const repo of repos) {
    const langs = await api(`/repos/${repo.full_name}/languages`);
    for (const [name, size] of Object.entries(langs)) {
      bytes.set(name, (bytes.get(name) ?? 0) + size);
    }
  }
  return [...bytes.entries()].sort((a, b) => b[1] - a[1]);
}

async function fetchContributionCounts(since) {
  if (TOKEN) {
    const query = `query($login:String!,$from:DateTime!){user(login:$login){contributionsCollection(from:$from){totalCommitContributions totalPullRequestContributions totalIssueContributions} repositoriesContributedTo(first:1,includeUserRepositories:true){totalCount}}}`;
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { login: LOGIN, from: since } }),
    });
    const json = await res.json();
    const user = json?.data?.user;
    if (user?.contributionsCollection) {
      return {
        commits: user.contributionsCollection.totalCommitContributions,
        prs: user.contributionsCollection.totalPullRequestContributions,
        issues: user.contributionsCollection.totalIssueContributions,
        contributed: user.repositoriesContributedTo?.totalCount ?? 0,
      };
    }
    if (json?.errors) console.warn("graphql:", JSON.stringify(json.errors));
  }
  // Unauthenticated fallback: public default-branch commits / issues / PRs.
  const sinceDay = since.slice(0, 10);
  const count = async (path) => (await api(path)).total_count;
  return {
    commits: await count(`/search/commits?q=author:${LOGIN}+author-date:>=${sinceDay}&per_page=1`),
    prs: await count(`/search/issues?q=author:${LOGIN}+type:pr+created:>=${sinceDay}&per_page=1`),
    issues: await count(`/search/issues?q=author:${LOGIN}+type:issue+created:>=${sinceDay}&per_page=1`),
    contributed: null,
  };
}

/* ------------------------------ rank formula ------------------------------ */

const expCdf = (x) => 1 - 2 ** -x;
const logNormalCdf = (x) => x / (1 + x);

function calculateRank({ commits, prs, issues, stars, followers }) {
  const weights = { commits: 2, prs: 3, issues: 1, reviews: 1, stars: 4, followers: 1 };
  const totalWeight = 12;
  const score =
    weights.commits * expCdf(commits / 250) +
    weights.prs * expCdf(prs / 50) +
    weights.issues * expCdf(issues / 25) +
    weights.stars * logNormalCdf(stars / 50) +
    weights.followers * logNormalCdf(followers / 10);
  const percentile = (1 - score / totalWeight) * 100;
  const thresholds = [1, 12.5, 25, 37.5, 50, 62.5, 75, 87.5, 100];
  const levels = ["S", "A+", "A", "A-", "B+", "B", "B-", "C+", "C"];
  const index = thresholds.findIndex((t) => percentile <= t);
  return { level: levels[index === -1 ? levels.length - 1 : index], percentile };
}

/* ---------------------------------- cards --------------------------------- */

const ICONS = {
  star: `<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>`,
  commits: `<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>`,
  prs: `<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" y1="9" x2="6" y2="21"/>`,
  issues: `<circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="13"/><line x1="12" y1="16.5" x2="12" y2="16.6"/>`,
  repos: `<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>`,
};

const svgHead = (w, h, label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">
  <title>${esc(label)}</title>
  <style>
    text { font-family: 'Segoe UI', Ubuntu, 'Helvetica Neue', Arial, sans-serif; }
    .title { font-size: 18px; font-weight: 600; fill: ${COLORS.accent}; }
    .label { font-size: 14px; font-weight: 600; fill: ${COLORS.text}; }
    .value { font-size: 14px; font-weight: 700; fill: ${COLORS.text}; }
    .grade { font-size: 22px; font-weight: 700; fill: ${COLORS.hot}; }
  </style>
  <rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="4.5" fill="${COLORS.bg}" stroke="${COLORS.border}"/>`;

function statsCard({ name, stars, commits, prs, issues, contributed, grade, percentile }) {
  const rows = [
    ["star", "Total Stars Earned:", stars],
    ["commits", "Total Commits (last year):", commits],
    ["prs", "Total PRs:", prs],
    ["issues", "Total Issues:", issues],
    ["repos", "Repos contributed to:", contributed],
  ];
  const rowStart = 70;
  const rowGap = 25;
  const body = rows
    .map(([icon, label, value], i) => {
      const y = rowStart + i * rowGap;
      return `  <g transform="translate(25 ${y - 11}) scale(0.66)" fill="none" stroke="${COLORS.hot}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</g>
  <text class="label" x="50" y="${y}">${esc(label)}</text>
  <text class="value" x="300" y="${y}">${esc(value)}</text>`;
    })
    .join("\n");

  const cx = 400;
  const cy = 98;
  const r = 39;
  const arc = Math.min(98, Math.max(6, 100 - percentile));
  return `${svgHead(495, 195, `${name}'s GitHub Stats`)}
  <text class="title" x="25" y="35">${esc(name)}'s GitHub Stats</text>
${body}
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${COLORS.track}" stroke-width="5"/>
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${COLORS.accent}" stroke-width="5"
          stroke-linecap="round" pathLength="100" stroke-dasharray="${arc.toFixed(1)} 100"
          transform="rotate(-90 ${cx} ${cy})"/>
  <text class="grade" x="${cx}" y="${cy + 8}" text-anchor="middle">${esc(grade)}</text>
</svg>
`;
}

function languagesCard(languages) {
  const total = languages.reduce((sum, [, size]) => sum + size, 0) || 1;
  const top = languages.slice(0, 6).map(([name, size], i) => ({
    name,
    percent: (size / total) * 100,
    color: LANG_COLORS[name] ?? FALLBACK_LANG_COLORS[i % FALLBACK_LANG_COLORS.length],
  }));

  const barX = 25;
  const barY = 60;
  const barW = 445;
  let offset = 0;
  const segments = top
    .map((lang) => {
      const w = Math.max(2, (lang.percent / 100) * barW);
      const seg = `<rect x="${(barX + offset).toFixed(2)}" y="${barY}" width="${w.toFixed(2)}" height="8" fill="${lang.color}"/>`;
      offset += w;
      return seg;
    })
    .join("\n  ");

  const legend = top
    .map((lang, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = barX + col * 225;
      const y = 100 + row * 24;
      return `  <circle cx="${x + 5}" cy="${y - 4}" r="5" fill="${lang.color}"/>
  <text class="label" x="${x + 18}" y="${y}" style="font-size:12.5px">${esc(lang.name)} ${lang.percent.toFixed(2)}%</text>`;
    })
    .join("\n");

  return `${svgHead(495, 195, "Most Used Languages")}
  <text class="title" x="25" y="35">Most Used Languages</text>
  <g clip-path="url(#barClip)">
  ${segments}
  </g>
  <defs><clipPath id="barClip"><rect x="${barX}" y="${barY}" width="${barW}" height="8" rx="4"/></clipPath></defs>
${legend}
</svg>
`;
}

function streakCard({ total, current, currentStart, currentEnd, longest, longestStart, longestEnd, first }) {
  const width = 720;
  const height = 195;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Streak stats for ${esc(LOGIN)}">
  <title>${esc(LOGIN)} streak stats</title>
  <style>
    text { font-family: 'Segoe UI', Ubuntu, 'Helvetica Neue', Arial, sans-serif; }
    .value { font-weight: 700; fill: ${COLORS.accent}; }
    .label { font-size: 15px; fill: ${COLORS.label}; }
    .range { font-size: 12px; fill: ${COLORS.muted}; }
    .streak { font-size: 15px; font-weight: 700; fill: ${COLORS.accent}; }
    .streak-range { font-size: 11.5px; fill: ${COLORS.muted}; }
    .hot { font-weight: 700; fill: ${COLORS.hot}; }
  </style>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="4.5" fill="${COLORS.bg}" stroke="${COLORS.border}"/>
  <line x1="240" y1="22" x2="240" y2="${height - 22}" stroke="${COLORS.track}"/>
  <line x1="480" y1="22" x2="480" y2="${height - 22}" stroke="${COLORS.track}"/>

  <text class="value" x="120" y="92" font-size="44" text-anchor="middle">${total}</text>
  <text class="label" x="120" y="120" text-anchor="middle">Total Contributions</text>
  <text class="range" x="120" y="143" text-anchor="middle">${esc(dayLabel(first))} - Present</text>

  <text x="360" y="38" font-size="19" text-anchor="middle">🔥</text>
  <circle cx="360" cy="90" r="42" fill="none" stroke="${COLORS.accent}" stroke-width="5"
          pathLength="100" stroke-dasharray="90 10" stroke-linecap="round" transform="rotate(-72 360 90)"/>
  <text class="hot" x="360" y="99" font-size="26" text-anchor="middle">${current}</text>
  <text class="streak" x="360" y="153" text-anchor="middle">Current Streak</text>
  <text class="streak-range" x="360" y="173" text-anchor="middle">${esc(dayLabel(currentStart))} - ${esc(dayLabel(currentEnd))}</text>

  <text class="value" x="600" y="92" font-size="44" text-anchor="middle">${longest}</text>
  <text class="label" x="600" y="120" text-anchor="middle">Longest Streak</text>
  <text class="range" x="600" y="143" text-anchor="middle">${esc(dayLabel(longestStart))} - ${esc(dayLabel(longestEnd))}</text>
</svg>
`;
}

/* -------------------------------- assemble -------------------------------- */

const days = await fetchContributionCalendar();
const repos = await fetchRepos();
const languages = await fetchLanguages(repos.filter((repo) => !repo.fork));
const since = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
const counts = await fetchContributionCounts(since);
const stars = repos.reduce((sum, repo) => sum + repo.stargazers_count, 0);
const followers = (await api(`/users/${LOGIN}`)).followers;
const contributed = counts.contributed ?? repos.length;

const total = days.reduce((sum, day) => sum + day.count, 0);

// streaks
let run = 0;
let start = null;
let longest = 0;
let longestRange = ["", ""];
for (const day of days) {
  if (day.count > 0) {
    if (run === 0) start = day.date;
    run += 1;
    if (run > longest) {
      longest = run;
      longestRange = [start, day.date];
    }
  } else {
    run = 0;
    start = null;
  }
}
let i = days.length - 1;
if (days[i].count === 0) i -= 1;
let current = 0;
let currentStart = days[i]?.date ?? "";
while (i >= 0 && days[i].count > 0) {
  current += 1;
  currentStart = days[i].date;
  i -= 1;
}
const currentEnd = [...days].reverse().find((day) => day.count > 0)?.date ?? currentStart;
const first = days.find((day) => day.count > 0)?.date ?? days[0].date;

const rank = calculateRank({ commits: counts.commits, prs: counts.prs, issues: counts.issues, stars, followers });

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(
  `${OUT_DIR}/stats.svg`,
  statsCard({
    name: LOGIN === "koyelkar24" ? "Koyel Kar" : LOGIN,
    stars,
    commits: counts.commits,
    prs: counts.prs,
    issues: counts.issues,
    contributed,
    grade: rank.level,
    percentile: rank.percentile,
  }),
);
writeFileSync(`${OUT_DIR}/top-langs.svg`, languagesCard(languages));
writeFileSync(
  `${OUT_DIR}/streak.svg`,
  streakCard({
    total,
    current,
    currentStart,
    currentEnd,
    longest,
    longestStart: longestRange[0],
    longestEnd: longestRange[1],
    first,
  }),
);

console.log(
  `cards -> ${OUT_DIR}: ${total} contributions, ${counts.commits} commits, ${counts.prs} PRs, ${counts.issues} issues, ${stars} stars, ${followers} followers, rank ${rank.level} (${rank.percentile.toFixed(1)})`,
);
