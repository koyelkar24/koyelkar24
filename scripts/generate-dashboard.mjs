#!/usr/bin/env node
/**
 * Renders a single dark dashboard SVG for the profile README:
 * hero, stats row, contribution activity, featured projects, tech stack, quote.
 *
 * Data comes from the public GitHub API and the contribution calendar, so the
 * card tracks real activity instead of a third-party image cache.
 *
 * Env: GITHUB_LOGIN (default koyelkar24), GITHUB_TOKEN (optional), PROFILE_OUT_DIR.
 */
import { mkdirSync, writeFileSync } from "node:fs";

const LOGIN = process.env.GITHUB_LOGIN ?? "koyelkar24";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const OUT_DIR = process.env.PROFILE_OUT_DIR ?? "profile";

const COLORS = {
  page: "#010409",
  card: "#0d1117",
  border: "#21262d",
  borderSoft: "#30363d",
  text: "#e6edf3",
  muted: "#8b949e",
  green: "#4ade80",
  greenDim: "#22c55e",
  greenDeep: "#052e16",
  blue: "#38bdf8",
  track: "#161b22",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 24 * 60 * 60 * 1000;

const headers = { "user-agent": "profile-dashboard-renderer", accept: "application/vnd.github+json" };
if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;

const esc = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const fmt = (value) => Number(value).toLocaleString("en-US");
const dayLabel = (iso) => {
  if (!iso) return "";
  const [, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}`;
};

async function api(path, options = {}) {
  const res = await fetch(`https://api.github.com${path}`, { headers, ...options });
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${res.statusText}`);
  return res.json();
}

async function fetchContributionCalendar() {
  const res = await fetch(`https://github.com/users/${LOGIN}/contributions`, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; profile-dashboard-renderer)" },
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

async function fetchContributionCounts(since) {
  if (TOKEN) {
    const query = `query($login:String!,$from:DateTime!){user(login:$login){contributionsCollection(from:$from){totalCommitContributions totalPullRequestContributions totalIssueContributions}}}`;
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
      };
    }
    if (json?.errors) console.warn("graphql:", JSON.stringify(json.errors));
  }

  const sinceDay = since.slice(0, 10);
  const count = async (path) => {
    try {
      const result = await api(path);
      return result.total_count ?? 0;
    } catch (error) {
      console.warn(String(error));
      return 0;
    }
  };
  return {
    commits: await count(`/search/commits?q=author:${LOGIN}+author-date:>=${sinceDay}&per_page=1`),
    prs: await count(`/search/issues?q=author:${LOGIN}+type:pr+created:>=${sinceDay}&per_page=1`),
    issues: await count(`/search/issues?q=author:${LOGIN}+type:issue+created:>=${sinceDay}&per_page=1`),
  };
}

const expCdf = (x) => 1 - 2 ** -x;
const logNormalCdf = (x) => x / (1 + x);

function calculateRank({ commits, prs, issues, stars, followers }) {
  const weights = { commits: 2, prs: 3, issues: 1, stars: 4, followers: 1 };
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

function streakStats(days) {
  let run = 0;
  let start = null;
  let longest = 0;
  let longestStart = "";
  let longestEnd = "";
  for (const day of days) {
    if (day.count > 0) {
      if (run === 0) start = day.date;
      run += 1;
      if (run > longest) {
        longest = run;
        longestStart = start;
        longestEnd = day.date;
      }
    } else {
      run = 0;
      start = null;
    }
  }

  let i = days.length - 1;
  if (days[i]?.count === 0) i -= 1;
  let current = 0;
  let currentStart = days[i]?.date ?? "";
  while (i >= 0 && days[i].count > 0) {
    current += 1;
    currentStart = days[i].date;
    i -= 1;
  }
  const currentEnd = [...days].reverse().find((day) => day.count > 0)?.date ?? currentStart;
  return { longest, longestStart, longestEnd, current, currentStart, currentEnd };
}

function levelFor(count) {
  if (count <= 0) return 0;
  if (count <= 2) return 1;
  if (count <= 5) return 2;
  if (count <= 9) return 3;
  return 4;
}

const HEATMAP_COLORS = ["#161b22", "#0e4429", "#006d32", "#26a641", "#39d353"];

function card(x, y, width, height) {
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="14" fill="${COLORS.card}" stroke="${COLORS.border}"/>`;
}

function statCard({ x, icon, value, label, sub }) {
  return `<g>
    ${card(x, 316, 216, 92)}
    <circle cx="${x + 34}" cy="${316 + 38}" r="18" fill="${COLORS.green}" opacity="0.08"/>
    <g transform="translate(${x + 20}, ${316 + 24}) scale(1.15)" fill="none" stroke="${COLORS.green}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icon}</g>
    <text x="${x + 62}" y="${316 + 45}" font-size="26" font-weight="700" fill="${COLORS.text}">${esc(fmt(value))}</text>
    <text x="${x + 62}" y="${316 + 67}" font-size="11" fill="${COLORS.muted}">${esc(label)}</text>
    ${sub ? `<text x="${x + 62}" y="${316 + 81}" font-size="9.5" fill="${COLORS.muted}">${esc(sub)}</text>` : ""}
  </g>`;
}

function projectRow({ y, icon, name, description, stars, tech }) {
  const lines = description;
  return `<g>
    <g transform="translate(556, ${y + 4})">
      <rect width="32" height="32" rx="8" fill="${COLORS.track}" stroke="${COLORS.borderSoft}"/>
      ${icon}
    </g>
    <text x="600" y="${y + 18}" font-size="12.5" font-weight="600" fill="${COLORS.text}">${esc(name)}</text>
    <text x="600" y="${y + 35}" font-size="9.8" fill="${COLORS.muted}">${esc(lines[0])}</text>
    <text x="600" y="${y + 48}" font-size="9.8" fill="${COLORS.muted}">${esc(lines[1] ?? "")}</text>
    <path d="M5 0 L6.2 3.5 L10 3.8 L7.1 6.2 L8 10 L5 7.8 L2 10 L2.9 6.2 L0 3.8 L3.8 3.5 Z" transform="translate(600, ${y + 58})" fill="${COLORS.green}"/>
    <text x="614" y="${y + 68}" font-size="9.5" fill="${COLORS.muted}">${esc(fmt(stars))} · ${esc(tech)}</text>
    <line x1="556" y1="${y + 78}" x2="880" y2="${y + 78}" stroke="${COLORS.border}"/>
  </g>`;
}

async function fetchTechIcons() {
  const url =
    "https://go-skill-icons.vercel.app/api/icons?i=python,js,react,flask,fastapi,sqlite,docker,linux&theme=dark";
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`icons -> ${res.status}`);
    const raw = await res.text();
    const viewBox = raw.match(/viewBox="([^"]+)"/)?.[1] ?? "0 0 2356 256";
    const inner = raw.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
    return { viewBox, inner };
  } catch (error) {
    console.warn(String(error));
    return null;
  }
}

const user = await api(`/users/${LOGIN}`);
const repos = await fetchRepos();
const days = await fetchContributionCalendar();
const since = new Date(Date.now() - 365 * DAY_MS).toISOString();
const counts = await fetchContributionCounts(since);
const tech = await fetchTechIcons();

const stars = repos.reduce((sum, repo) => sum + (repo.stargazers_count ?? 0), 0);
const totalContributions = days.reduce((sum, day) => sum + day.count, 0);
const rank = calculateRank({
  commits: counts.commits,
  prs: counts.prs,
  issues: counts.issues,
  stars,
  followers: user.followers,
});
const streak = streakStats(days);
const activeDays = days.filter((day) => day.count > 0).length;
const mostActive = days.reduce((best, day) => (day.count > best.count ? day : best), days[0]);
const averagePerDay = (totalContributions / days.length).toFixed(1);
const repoByName = new Map(repos.map((repo) => [repo.name, repo]));
const project = (name, fallbackStars, fallbackTech) => {
  const repo = repoByName.get(name);
  return { stars: repo?.stargazers_count ?? fallbackStars, tech: fallbackTech };
};

const projectA = project("summarization_dashboard", 1, "Python · Streamlit");
const projectB = project("passwordAnalyser", 1, "Python · Flask");
const projectC = project("text_encryption", 1, "Python · Streamlit");

const displayName = "Koyel Kar";
const title = `${displayName}'s GitHub dashboard`;
const description = `GitHub dashboard for ${displayName}: ${fmt(stars)} stars, ${fmt(user.public_repos)} repositories, ${fmt(totalContributions)} contributions, ${fmt(user.followers)} followers, and a ${rank.level} profile rank.`;

const pills = [
  ["Python", "#3776AB"],
  ["Flask", "#e6edf3"],
  ["React", "#61DAFB"],
  ["SQLite", "#38bdf8"],
  ["Docker", "#2496ED"],
  ["Linux", "#FCC624"],
  [`${rank.level} Rank`, COLORS.green, true],
];
let pillX = 40;
const pillSvg = pills
  .map(([label, color, highlight]) => {
    const width = label.length * 6.8 + 30;
    const x = pillX;
    pillX += width + 8;
    return `<g transform="translate(${x}, 206)">
      <title>${esc(label)}</title>
      <rect width="${width}" height="28" rx="14" fill="${highlight ? COLORS.greenDeep : COLORS.track}" stroke="${highlight ? COLORS.green : COLORS.borderSoft}"/>
      <circle cx="14" cy="14" r="3" fill="${color}"/>
      <text x="24" y="18" font-size="11.5" fill="${highlight ? COLORS.green : "#c9d1d9"}">${esc(label)}</text>
    </g>`;
  })
  .join("");

// Heatmap geometry
const heatX = 24;
const heatY = 516;
const cell = 7;
const gap = 1.5;
const step = cell + gap;
const firstDate = new Date(`${days[0].date}T00:00:00Z`);
const firstSunday = new Date(firstDate);
firstSunday.setUTCDate(firstDate.getUTCDate() - firstDate.getUTCDay());

const heatCells = [];
const monthLabels = new Map();
for (const day of days) {
  const date = new Date(`${day.date}T00:00:00Z`);
  const week = Math.floor((date - firstSunday) / (7 * DAY_MS));
  if (week < 0 || week > 52) continue;
  const dow = date.getUTCDay();
  const x = heatX + week * step;
  const y = heatY + dow * step;
  const color = HEATMAP_COLORS[levelFor(day.count)];
  heatCells.push(`<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="1.5" fill="${color}"/>`);

  if (day.date.endsWith("-01")) {
    const label = MONTHS[date.getUTCMonth()];
    if (!monthLabels.has(week)) monthLabels.set(week, label);
  }
}
const monthLabelSvg = [...monthLabels.entries()]
  .map(
    ([week, label]) =>
      `<text x="${Math.min(heatX + week * step, 470)}" y="508" font-size="9.5" fill="${COLORS.muted}">${label}</text>`,
  )
  .join("");

const legend = [0, 1, 2, 3, 4]
  .map(
    (level, index) =>
      `<rect x="${52 + index * 11}" y="600" width="8" height="8" rx="2" fill="${HEATMAP_COLORS[level]}"/>`,
  )
  .join("");

const techViewBox = tech?.viewBox?.split(/\s+/).map(Number) ?? [0, 0, 2356, 256];
const techWidth = 708;
const techScale = techWidth / (techViewBox[2] || 2356);
const techLabels = ["Python", "JavaScript", "React", "Flask", "FastAPI", "SQLite", "Docker", "Linux"];
const techLabelSvg = techLabels
  .map((label, index) => {
    const x = 96 + (index * 300 + 128) * techScale;
    return `<text x="${x}" y="908" text-anchor="middle" font-size="9.5" fill="${COLORS.muted}">${esc(label)}</text>`;
  })
  .join("");

const techSvg = tech
  ? `<svg x="96" y="812" width="${techWidth}" height="77" viewBox="${tech.viewBox}" fill="none" xmlns="http://www.w3.org/2000/svg">${tech.inner}</svg>`
  : `<text x="450" y="858" text-anchor="middle" font-size="12" fill="${COLORS.muted}">Python · JavaScript · React · Flask · FastAPI · SQLite · Docker · Linux</text>`;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1022" viewBox="0 0 900 1022" role="img" aria-label="${esc(title)}">
  <title>${esc(title)}</title>
  <desc>${esc(description)}</desc>
  <defs>
    <linearGradient id="heroGlow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${COLORS.green}" stop-opacity="0.75"/>
      <stop offset="1" stop-color="${COLORS.blue}" stop-opacity="0.65"/>
    </linearGradient>
    <radialGradient id="orb" cx="50%" cy="50%" r="50%">
      <stop offset="0" stop-color="${COLORS.green}" stop-opacity="0.32"/>
      <stop offset="1" stop-color="${COLORS.green}" stop-opacity="0"/>
    </radialGradient>
    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="2.4" result="blur"/>
      <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <pattern id="grid" width="24" height="24" patternUnits="userSpaceOnUse">
      <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#1f2937" stroke-width="0.5"/>
    </pattern>
    <clipPath id="heroClip"><rect width="900" height="300" rx="14"/></clipPath>
    <style>
      text { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif; }
    </style>
  </defs>

  <rect width="900" height="1022" fill="${COLORS.page}"/>

  <!-- Hero -->
  ${card(0, 0, 900, 300)}
  <g clip-path="url(#heroClip)">
    <rect width="900" height="300" fill="url(#grid)" opacity="0.45"/>
    <circle cx="760" cy="150" r="170" fill="url(#heroGlow)" opacity="0.12"/>
  </g>
  <text x="40" y="76" font-size="34" font-weight="700" fill="${COLORS.text}">Hi, I'm Koyel <tspan fill="${COLORS.green}">👋</tspan></text>
  <text x="40" y="110" font-size="16" font-weight="600" fill="${COLORS.green}">Cybersecurity Student · Python Developer</text>
  <text x="40" y="148" font-size="13.5" fill="${COLORS.muted}">I build practical AI and security tools, and learn by taking</text>
  <text x="40" y="170" font-size="13.5" fill="${COLORS.muted}">systems apart, understanding them, and making them better.</text>
  ${pillSvg}

  <!-- Hero illustration -->
  <g transform="translate(650, 20)">
    <circle cx="115" cy="120" r="100" fill="url(#orb)"/>
    <circle cx="115" cy="120" r="96" fill="none" stroke="${COLORS.green}" stroke-width="1.2" stroke-dasharray="3 7" opacity="0.55" filter="url(#glow)"/>
    <circle cx="115" cy="120" r="78" fill="none" stroke="${COLORS.blue}" stroke-width="1" opacity="0.35"/>
    <circle cx="115" cy="62" r="16" fill="${COLORS.card}" stroke="${COLORS.blue}" stroke-width="2"/>
    <path d="M88 92 Q115 72 142 92 L150 132 L80 132 Z" fill="${COLORS.card}" stroke="${COLORS.green}" stroke-width="2"/>
    <path d="M108 92 L108 108 M122 92 L122 108" stroke="${COLORS.blue}" stroke-width="1.2" opacity="0.6"/>
    <rect x="66" y="104" width="98" height="58" rx="6" fill="#0b1220" stroke="${COLORS.green}" stroke-width="2"/>
    <rect x="76" y="114" width="28" height="3" rx="1.5" fill="${COLORS.green}"/>
    <rect x="76" y="122" width="44" height="3" rx="1.5" fill="${COLORS.blue}" opacity="0.7"/>
    <rect x="76" y="130" width="34" height="3" rx="1.5" fill="${COLORS.green}" opacity="0.5"/>
    <rect x="76" y="138" width="50" height="3" rx="1.5" fill="${COLORS.muted}" opacity="0.5"/>
    <path d="M136 132 l6 6 10 -12" fill="none" stroke="${COLORS.green}" stroke-width="1.6"/>
    <path d="M56 162 L174 162 L164 172 L66 172 Z" fill="${COLORS.track}" stroke="${COLORS.borderSoft}"/>
    <rect x="96" y="168" width="38" height="3" rx="1.5" fill="${COLORS.borderSoft}"/>
    <g transform="translate(174, 38)">
      <path d="M14 0 L28 6 V16 C28 24 22 30 14 34 C6 30 0 24 0 16 V6 Z" fill="${COLORS.greenDeep}" stroke="${COLORS.green}" stroke-width="1.8"/>
      <path d="M8 16 l4 4 8 -9" fill="none" stroke="${COLORS.green}" stroke-width="1.8"/>
    </g>
    <g transform="translate(10, 28)">
      <rect width="46" height="24" rx="8" fill="${COLORS.track}" stroke="${COLORS.borderSoft}"/>
      <text x="23" y="16" text-anchor="middle" font-size="10" fill="${COLORS.green}">&lt;/&gt;</text>
    </g>
    <path d="M0 -6 L1.4 -1.4 L6 0 L1.4 1.4 L0 6 L-1.4 1.4 L-6 0 L-1.4 -1.4 Z" fill="${COLORS.green}" transform="translate(38, 100) scale(0.8)"/>
    <path d="M0 -6 L1.4 -1.4 L6 0 L1.4 1.4 L0 6 L-1.4 1.4 L-6 0 L-1.4 -1.4 Z" fill="${COLORS.blue}" transform="translate(190, 110) scale(0.7)"/>
    <path d="M0 -6 L1.4 -1.4 L6 0 L1.4 1.4 L0 6 L-1.4 1.4 L-6 0 L-1.4 -1.4 Z" fill="${COLORS.green}" transform="translate(160, 20) scale(0.55)"/>
  </g>

  <!-- Stats row -->
  ${statCard({
    x: 0,
    icon: `<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>`,
    value: stars,
    label: "Total Stars",
  })}
  ${statCard({
    x: 228,
    icon: `<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>`,
    value: user.public_repos,
    label: "Repositories",
  })}
  ${statCard({
    x: 456,
    icon: `<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>`,
    value: totalContributions,
    label: "Contributions",
    sub: "last year",
  })}
  ${statCard({
    x: 684,
    icon: `<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>`,
    value: user.followers,
    label: "Followers",
  })}

  <!-- Contribution activity -->
  ${card(0, 424, 520, 320)}
  <text x="24" y="458" font-size="16" font-weight="600" fill="${COLORS.text}">Contribution Activity</text>
  <text x="24" y="480" font-size="11.5" fill="${COLORS.muted}">${esc(fmt(totalContributions))} contributions in the last year</text>
  ${monthLabelSvg}
  ${heatCells.join("")}
  <text x="24" y="608" font-size="9.5" fill="${COLORS.muted}">Less</text>
  ${legend}
  <text x="113" y="608" font-size="9.5" fill="${COLORS.muted}">More</text>
  <text x="24" y="650" font-size="11" fill="${COLORS.muted}">Current streak</text>
  <text x="112" y="650" font-size="11" font-weight="700" fill="${COLORS.green}">${esc(streak.current)} days</text>
  <text x="190" y="650" font-size="11" fill="${COLORS.muted}">Longest streak</text>
  <text x="282" y="650" font-size="11" font-weight="700" fill="${COLORS.green}">${esc(streak.longest)} days</text>
  <text x="24" y="690" font-size="11" fill="${COLORS.muted}">Most active day</text>
  <text x="130" y="690" font-size="11" font-weight="600" fill="${COLORS.text}">${esc(dayLabel(mostActive.date))} · ${esc(mostActive.count)} contributions</text>
  <text x="24" y="712" font-size="11" fill="${COLORS.muted}">Average per day</text>
  <text x="130" y="712" font-size="11" font-weight="700" fill="${COLORS.green}">${esc(averagePerDay)}</text>
  <text x="210" y="712" font-size="11" fill="${COLORS.muted}">Active days</text>
  <text x="290" y="712" font-size="11" font-weight="700" fill="${COLORS.green}">${esc(activeDays)}</text>

  <!-- Featured projects -->
  ${card(536, 424, 364, 320)}
  <text x="556" y="458" font-size="16" font-weight="600" fill="${COLORS.text}">Featured Projects</text>
  <text x="880" y="458" text-anchor="end" font-size="10.5" fill="${COLORS.green}">View all →</text>
  ${projectRow({
    y: 484,
    icon: `<path d="M13 10 L23 16 L13 22 Z" fill="${COLORS.green}"/>`,
    name: "AI Video Summarizer",
    description: ["Turns long videos into concise AI summaries", "with Whisper + Ollama."],
    stars: projectA.stars,
    tech: projectA.tech,
  })}
  ${projectRow({
    y: 568,
    icon: `<rect x="10" y="15" width="12" height="9" rx="2" fill="none" stroke="${COLORS.green}" stroke-width="1.8"/><path d="M12 15 V12 A4 4 0 0 1 20 12 V15" fill="none" stroke="${COLORS.green}" stroke-width="1.8"/>`,
    name: "Password Analyzer",
    description: ["Scores password strength with zxcvbn,", "entropy, and breach checks."],
    stars: projectB.stars,
    tech: projectB.tech,
  })}
  ${projectRow({
    y: 652,
    icon: `<circle cx="13" cy="13" r="4" fill="none" stroke="${COLORS.green}" stroke-width="1.8"/><path d="M16 16 L23 23 M20 20 L23 17" stroke="${COLORS.green}" stroke-width="1.8"/>`,
    name: "QuantumCrypt",
    description: ["Passphrase-based text encryption and", "Base64 playground."],
    stars: projectC.stars,
    tech: projectC.tech,
  })}

  <!-- Tech stack -->
  ${card(0, 760, 900, 160)}
  <text x="24" y="794" font-size="16" font-weight="600" fill="${COLORS.text}">Tech Stack</text>
  ${techSvg}
  ${tech ? techLabelSvg : ""}

  <!-- Quote -->
  ${card(0, 936, 900, 70)}
  <text x="450" y="978" text-anchor="middle" font-size="15" font-style="italic" fill="#c9d1d9"><tspan fill="${COLORS.green}">“</tspan>Code is my craft. Security is my contribution.<tspan fill="${COLORS.green}">”</tspan></text>
</svg>
`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(`${OUT_DIR}/dashboard.svg`, svg);

console.log(
  `dashboard -> ${OUT_DIR}/dashboard.svg: ${totalContributions} contributions, ${stars} stars, ${user.public_repos} repos, ${user.followers} followers, rank ${rank.level} (${rank.percentile.toFixed(1)}), streak ${streak.current}/${streak.longest}`,
);
