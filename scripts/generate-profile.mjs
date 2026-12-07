#!/usr/bin/env node
/**
 * Generates the four Activity cards that back the profile README:
 *   profile/stats.svg
 *   profile/top-langs.svg
 *   profile/streak.svg
 *   profile/activity.svg
 *
 * The cards are rendered locally so the README never depends on a paused
 * third-party stats deployment.
 */
import { mkdirSync, writeFileSync } from "node:fs";

const LOGIN = process.env.GITHUB_LOGIN ?? "koyelkar24";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const OUT_DIR = process.env.PROFILE_OUT_DIR ?? "profile";
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const C = {
  bg: "#0d1117",
  border: "#2dd4bf",
  text: "#e6edf3",
  muted: "#94a3b8",
  cyan: "#2dd4bf",
  blue: "#38bdf8",
  purple: "#a855f7",
  dark: "#1f2937",
};

const headers = {
  "user-agent": "profile-card-renderer",
  accept: "application/vnd.github+json",
};
if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;

const esc = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const fmt = (value) => Number(value ?? 0).toLocaleString("en-US");
const monthDay = (iso) => {
  if (!iso) return "";
  const [, month, day] = iso.split("-").map(Number);
  return `${MONTHS[month - 1]} ${day}`;
};
const range = (start, end) => `${monthDay(start)} – ${monthDay(end)}`;

async function api(path) {
  const res = await fetch(`https://api.github.com${path}`, { headers });
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return res.json();
}

async function fetchUser() {
  return api(`/users/${LOGIN}`);
}

async function fetchRepos() {
  const repos = [];
  for (let page = 1; page <= 3; page += 1) {
    const batch = await api(`/users/${LOGIN}/repos?per_page=100&page=${page}&type=owner`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos;
}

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
    const match = tip[3].replace(/<[^>]+>/g, "").match(/^(\d+) contribution/);
    counts.set(`${tip[1]}-${tip[2]}`, match ? Number(match[1]) : 0);
  }

  const days = [
    ...html.matchAll(/data-date="(\d{4}-\d{2}-\d{2})"\s+id="contribution-day-component-(\d+)-(\d+)"/g),
  ]
    .map((match) => ({ date: match[1], count: counts.get(`${match[2]}-${match[3]}`) ?? 0 }))
    .sort((a, b) => a.date.localeCompare(b.date));

  if (days.length < 300) throw new Error(`unexpected contribution calendar (${days.length} days)`);
  return days;
}

async function fetchContributionCounts() {
  const fallback = { commits: 404, prs: 2, issues: 0, contributedTo: 5 };
  const from = new Date(Date.now() - 365 * DAY_MS).toISOString();

  if (TOKEN) {
    const query = `
      query($login: String!, $from: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from) {
            totalCommitContributions
            totalPullRequestContributions
            totalIssueContributions
          }
          repositoriesContributedTo(
            first: 1
            includeUserRepositories: true
            contributionTypes: [COMMIT, ISSUE, PULL_REQUEST]
          ) {
            totalCount
          }
        }
      }
    `;
    try {
      const res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ query, variables: { login: LOGIN, from } }),
      });
      const json = await res.json();
      const user = json?.data?.user;
      if (user?.contributionsCollection) {
        return {
          commits: user.contributionsCollection.totalCommitContributions,
          prs: user.contributionsCollection.totalPullRequestContributions,
          issues: user.contributionsCollection.totalIssueContributions,
          contributedTo: user.repositoriesContributedTo?.totalCount ?? fallback.contributedTo,
        };
      }
      if (json?.errors) console.warn("graphql:", JSON.stringify(json.errors));
    } catch (error) {
      console.warn("graphql:", String(error));
    }
  }

  const search = async (kind, query) => {
    try {
      const res = await fetch(
        `https://api.github.com/search/${kind}?q=${encodeURIComponent(query)}&per_page=1`,
        { headers },
      );
      if (!res.ok) return null;
      const json = await res.json();
      return json.total_count ?? null;
    } catch {
      return null;
    }
  };

  const since = from.slice(0, 10);
  const commits = await search("commits", `author:${LOGIN} author-date:>=${since}`);
  const prs = await search("issues", `author:${LOGIN} type:pr created:>=${since}`);
  const issues = await search("issues", `author:${LOGIN} type:issue created:>=${since}`);
  return {
    commits: commits ?? fallback.commits,
    prs: prs ?? fallback.prs,
    issues: issues ?? fallback.issues,
    contributedTo: fallback.contributedTo,
  };
}

const LANGUAGE_COLORS = {
  Python: "#38bdf8",
  JavaScript: "#facc15",
  TypeScript: "#3b82f6",
  HTML: "#f97316",
  CSS: "#a855f7",
  Dockerfile: "#60a5fa",
  Shell: "#22c55e",
  Java: "#f97316",
  C: "#94a3b8",
  "C++": "#f472b6",
};

async function fetchLanguages(repos) {
  const totals = new Map();
  const source = repos.filter((repo) => !repo.fork);
  for (const repo of source.length ? source : repos) {
    try {
      const languages = await api(`/repos/${LOGIN}/${repo.name}/languages`);
      for (const [name, bytes] of Object.entries(languages)) {
        totals.set(name, (totals.get(name) ?? 0) + bytes);
      }
    } catch {
      if (repo.language) totals.set(repo.language, (totals.get(repo.language) ?? 0) + 1);
    }
  }
  const total = [...totals.values()].reduce((sum, value) => sum + value, 0) || 1;
  const languages = [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, bytes]) => ({ name, pct: (bytes / total) * 100 }));
  return languages.length ? languages : [{ name: "Python", pct: 100 }];
}

function computeStreak(days) {
  let run = 0;
  let start = "";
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
      start = "";
    }
  }

  let index = days.length - 1;
  if (days[index]?.count === 0) index -= 1;
  let current = 0;
  let currentStart = days[index]?.date ?? "";
  while (index >= 0 && days[index].count > 0) {
    current += 1;
    currentStart = days[index].date;
    index -= 1;
  }
  const currentEnd = [...days].reverse().find((day) => day.count > 0)?.date ?? currentStart;
  return { longest, longestStart, longestEnd, current, currentStart, currentEnd };
}

const levelFor = (count) => {
  if (count <= 0) return 0;
  if (count <= 2) return 1;
  if (count <= 5) return 2;
  if (count <= 9) return 3;
  return 4;
};

const HEATMAP_COLORS = ["#161b22", "#0b2a4a", "#0c4a6e", "#0e7490", "#22d3ee"];
const GITHUB_PATH =
  "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";

const card = (width, height) =>
  `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${C.bg}" stroke="${C.border}" stroke-opacity="0.55"/>`;

const user = await fetchUser();
const repos = await fetchRepos();
const contributions = await fetchContributionCalendar();
const counts = await fetchContributionCounts();
const languages = await fetchLanguages(repos);
const stars = repos.reduce((sum, repo) => sum + (repo.stargazers_count ?? 0), 0);
const totalContributions = contributions.reduce((sum, day) => sum + day.count, 0);
const streak = computeStreak(contributions);
const displayName = "Koyel Kar";

/* ------------------------------------------------------------------ */
/* Stats card                                                         */
/* ------------------------------------------------------------------ */
const statRows = [
  {
    label: "Total Stars Earned:",
    value: stars,
    icon: `<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>`,
  },
  {
    label: "Total Commits (last year):",
    value: counts.commits,
    icon: `<circle cx="12" cy="12" r="4"/><path d="M2 12h6M16 12h6"/>`,
  },
  {
    label: "Total PRs:",
    value: counts.prs,
    icon: `<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 9v12M18 15V9a3 3 0 0 0-3-3H9"/>`,
  },
  {
    label: "Total Issues:",
    value: counts.issues,
    icon: `<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>`,
  },
  {
    label: "Contributed to (last year):",
    value: counts.contributedTo,
    icon: `<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>`,
  },
];

const statRowsSvg = statRows
  .map((row, index) => {
    const y = 64 + index * 25;
    return `
      <g transform="translate(24, ${y - 16}) scale(0.85)" fill="none" stroke="${C.blue}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${row.icon}</g>
      <text x="52" y="${y}" font-size="13.5" fill="${C.text}">${esc(row.label)}</text>
      <text x="330" y="${y}" font-size="13.5" font-weight="700" fill="${C.text}" text-anchor="end">${esc(fmt(row.value))}</text>`;
  })
  .join("");

const statsSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="195" viewBox="0 0 480 195" role="img" aria-label="${esc(displayName)}'s GitHub stats">
  <defs>
    <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${C.cyan}"/>
      <stop offset="1" stop-color="${C.purple}"/>
    </linearGradient>
  </defs>
  ${card(480, 195)}
  <text x="24" y="32" font-size="18" font-weight="700" fill="${C.cyan}">${esc(displayName)}'s GitHub Stats</text>
  <line x1="24" y1="44" x2="456" y2="44" stroke="${C.dark}"/>
  ${statRowsSvg}
  <circle cx="408" cy="108" r="62" fill="none" stroke="url(#ringGrad)" stroke-width="3"/>
  <circle cx="408" cy="108" r="54" fill="${C.bg}" stroke="${C.dark}"/>
  <g transform="translate(387, 87) scale(1.75)">
    <path d="${GITHUB_PATH}" fill="${C.text}"/>
  </g>
</svg>`;

/* ------------------------------------------------------------------ */
/* Most used languages card                                           */
/* ------------------------------------------------------------------ */
const palette = [C.blue, C.purple, "#facc15", "#f97316", "#22c55e", "#60a5fa"];
const languageColor = (language, index) => LANGUAGE_COLORS[language] ?? palette[index % palette.length];
const barStops =
  languages.length > 1
    ? languages
        .map(
          (language, index) =>
            `<stop offset="${(index / (languages.length - 1)) * 100}%" stop-color="${languageColor(language.name, index)}"/>`,
        )
        .join("")
    : `<stop offset="0%" stop-color="${languageColor(languages[0].name, 0)}"/><stop offset="100%" stop-color="${languageColor(languages[0].name, 0)}"/>`;

const languageRow = (language, index, x, y, valueX) => `
  <circle cx="${x + 4}" cy="${y - 4}" r="4" fill="${languageColor(language.name, index)}"/>
  <text x="${x + 16}" y="${y}" font-size="13" fill="${C.text}">${esc(language.name)}</text>
  <text x="${valueX}" y="${y}" font-size="12" fill="${C.muted}" text-anchor="end">${language.pct.toFixed(2)}%</text>`;

const leftLanguages = languages.slice(0, 3);
const rightLanguages = languages.slice(3, 6);
const leftLanguageRows = leftLanguages
  .map((language, index) => languageRow(language, index, 24, 90 + index * 28, 220))
  .join("");
const rightLanguageRows = rightLanguages
  .map((language, index) => languageRow(language, index + 3, 248, 90 + index * 28, 456))
  .join("");

const topLanguagesSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="195" viewBox="0 0 480 195" role="img" aria-label="Most used languages">
  <defs>
    <linearGradient id="langBar" x1="0" y1="0" x2="1" y2="0">${barStops}</linearGradient>
  </defs>
  ${card(480, 195)}
  <text x="24" y="32" font-size="18" font-weight="700" fill="${C.cyan}">Most Used Languages</text>
  <line x1="24" y1="44" x2="456" y2="44" stroke="${C.dark}"/>
  <rect x="24" y="54" width="432" height="8" rx="4" fill="url(#langBar)"/>
  ${leftLanguageRows}
  ${rightLanguageRows}
  <text x="24" y="176" font-size="10.5" fill="#64748b">Share of bytes across public repositories</text>
</svg>`;

/* ------------------------------------------------------------------ */
/* Streak card                                                        */
/* ------------------------------------------------------------------ */
const streakSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="250" viewBox="0 0 900 250" role="img" aria-label="Contribution streak">
  <defs>
    <linearGradient id="blueGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#4f8cff"/>
      <stop offset="1" stop-color="${C.purple}"/>
    </linearGradient>
    <linearGradient id="streakRing" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${C.cyan}"/>
      <stop offset="1" stop-color="${C.purple}"/>
    </linearGradient>
  </defs>
  <rect x="0.5" y="0.5" width="899" height="249" rx="14" fill="${C.bg}" stroke="${C.border}" stroke-opacity="0.55"/>
  <line x1="300" y1="30" x2="300" y2="220" stroke="${C.dark}"/>
  <line x1="600" y1="30" x2="600" y2="220" stroke="${C.dark}"/>

  <text x="150" y="140" text-anchor="middle" font-size="52" font-weight="700" fill="url(#blueGrad)">${esc(fmt(totalContributions))}</text>
  <text x="150" y="190" text-anchor="middle" font-size="18" fill="${C.cyan}">Total Contributions</text>
  <text x="150" y="218" text-anchor="middle" font-size="14" fill="#22d3ee">2024 – Present</text>

  <g transform="translate(436, 16) scale(1.2)">
    <path d="M12 2C9 7 5 9 5 14a7 7 0 0 0 14 0c0-3-1.5-5-3-7 0 2-1 3-2 4 0-4-1-7-2-9z" fill="#f97316"/>
    <path d="M12 11c-1.5 2-2.5 3-2.5 5a2.5 2.5 0 0 0 5 0c0-1.5-1-2.5-2.5-5z" fill="#facc15"/>
  </g>
  <circle cx="450" cy="110" r="54" fill="none" stroke="url(#streakRing)" stroke-width="4"/>
  <text x="450" y="122" text-anchor="middle" font-size="34" font-weight="700" fill="${C.purple}">${esc(streak.current)}</text>
  <text x="450" y="190" text-anchor="middle" font-size="18" fill="${C.cyan}">Current Streak</text>
  <text x="450" y="218" text-anchor="middle" font-size="14" fill="#22d3ee">${esc(range(streak.currentStart, streak.currentEnd))}</text>

  <text x="750" y="140" text-anchor="middle" font-size="52" font-weight="700" fill="url(#blueGrad)">${esc(streak.longest)}</text>
  <text x="750" y="190" text-anchor="middle" font-size="18" fill="${C.cyan}">Longest Streak</text>
  <text x="750" y="218" text-anchor="middle" font-size="14" fill="#22d3ee">${esc(range(streak.longestStart, streak.longestEnd))}</text>
</svg>`;

/* ------------------------------------------------------------------ */
/* Activity heatmap card                                              */
/* ------------------------------------------------------------------ */
const firstDate = new Date(`${contributions[0].date}T00:00:00Z`);
const firstSunday = new Date(firstDate);
firstSunday.setUTCDate(firstDate.getUTCDate() - firstDate.getUTCDay());

const heatCells = [];
const monthLabels = new Map();
for (const day of contributions) {
  const date = new Date(`${day.date}T00:00:00Z`);
  const week = Math.floor((date - firstSunday) / (7 * DAY_MS));
  if (week < 0 || week > 52) continue;
  const dow = date.getUTCDay();
  const x = 80 + week * 14;
  const y = 60 + dow * 14;
  heatCells.push(
    `<rect x="${x}" y="${y}" width="12" height="12" rx="3" fill="${HEATMAP_COLORS[levelFor(day.count)]}"/>`,
  );
  if (day.date.endsWith("-01") && !monthLabels.has(week)) {
    monthLabels.set(week, MONTHS[date.getUTCMonth()]);
  }
}
if (!monthLabels.has(0)) monthLabels.set(0, MONTHS[firstDate.getUTCMonth()]);
const monthLabelSvg = [...monthLabels.entries()]
  .map(([week, label]) => `<text x="${80 + week * 14}" y="52" font-size="10" fill="${C.muted}">${label}</text>`)
  .join("");
const legendSvg = HEATMAP_COLORS.map(
  (color, index) => `<rect x="${112 + index * 14}" y="186" width="10" height="10" rx="2" fill="${color}"/>`,
).join("");

const activitySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="220" viewBox="0 0 900 220" role="img" aria-label="GitHub activity">
  ${card(900, 220)}
  <text x="24" y="30" font-size="16" font-weight="700" fill="${C.text}" letter-spacing="1">GITHUB ACTIVITY</text>
  <text x="876" y="30" text-anchor="end" font-size="13" fill="${C.cyan}">${esc(fmt(totalContributions))} contributions</text>
  ${monthLabelSvg}
  ${heatCells.join("")}
  <text x="80" y="196" font-size="10" fill="${C.muted}">Less</text>
  ${legendSvg}
  <text x="198" y="196" font-size="10" fill="${C.muted}">More</text>
</svg>`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(`${OUT_DIR}/stats.svg`, statsSvg);
writeFileSync(`${OUT_DIR}/top-langs.svg`, topLanguagesSvg);
writeFileSync(`${OUT_DIR}/streak.svg`, streakSvg);
writeFileSync(`${OUT_DIR}/activity.svg`, activitySvg);

console.log(
  `profile cards -> ${OUT_DIR}: ${totalContributions} contributions, ${stars} stars, ${languages.length} languages, ${streak.current}/${streak.longest} streak`,
);
