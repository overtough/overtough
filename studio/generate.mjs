#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const profile = JSON.parse(await readFile(join(here, 'profile.json'), 'utf8'));
const outDir = join(here, 'out');
const assetsDir = join(outDir, 'assets');

const fontFiles = {
  silkR: join(here, 'fonts/Silkscreen-Regular.sub.woff2'),
  silkB: join(here, 'fonts/Silkscreen-Bold.sub.woff2'),
  pixel: join(here, 'fonts/PixelifySans.sub.woff2'),
  inter: join(here, 'fonts/Inter.sub.woff2'),
  mono: join(here, 'fonts/JetBrainsMono.sub.woff2'),
};
const fonts = {};
for (const [key, file] of Object.entries(fontFiles)) {
  fonts[key] = (await readFile(file)).toString('base64');
}
const pythonSvg = await readFile(join(here, 'fonts/python-logo.svg'), 'utf8');
const pythonPath = /<path d="([^"]+)"/.exec(pythonSvg)?.[1] || '';

const esc = (value = '') =>
  String(value).replace(/[<>&'"]/g, (ch) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  }[ch]));

const fontCss = `
@font-face{font-family:'Silkscreen';font-style:normal;font-weight:400;src:url(data:font/woff2;base64,${fonts.silkR}) format('woff2');}
@font-face{font-family:'Silkscreen';font-style:normal;font-weight:700;src:url(data:font/woff2;base64,${fonts.silkB}) format('woff2');}
@font-face{font-family:'Pixelify Sans';font-style:normal;font-weight:100 900;src:url(data:font/woff2;base64,${fonts.pixel}) format('woff2');}
@font-face{font-family:'Inter';font-style:normal;font-weight:100 900;src:url(data:font/woff2;base64,${fonts.inter}) format('woff2');}
@font-face{font-family:'JetBrains Mono';font-style:normal;font-weight:100 900;src:url(data:font/woff2;base64,${fonts.mono}) format('woff2');}
`;

const fontDefs = `<defs><style>${fontCss}</style></defs>`;
const colors = {
  page: '#0c1013',
  card: '#151a22',
  cardBorder: '#222a34',
  title: '#eff4fb',
  green: '#4eb25c',
  muted: '#8b929a',
  label: '#929aa3',
  bio: '#d1d7de',
};

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

async function ghFetch(url, { graphql = false, body } = {}) {
  const headers = {
    'User-Agent': 'pixel-studio-readme',
    Accept: graphql ? 'application/json' : 'application/vnd.github+json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    headers,
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}: ${url}`);
  return res.json();
}

function dayDiff(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

function longestStreak(days) {
  let best = 0;
  let cur = 0;
  let prev = null;
  for (const day of days) {
    if (!day.count) {
      cur = 0;
      prev = null;
      continue;
    }
    if (prev && dayDiff(prev, day.date) === 1) cur += 1;
    else cur = 1;
    best = Math.max(best, cur);
    prev = day.date;
  }
  return best;
}

function currentStreak(days) {
  if (!days.length) return 0;
  const byDate = new Map(days.map((d) => [d.date, d.count]));
  const cursor = new Date(`${days[days.length - 1].date}T00:00:00Z`);
  let streak = 0;
  for (;;) {
    const key = cursor.toISOString().slice(0, 10);
    if ((byDate.get(key) || 0) <= 0) break;
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

function pluralDays(n) {
  return `${n} day${n === 1 ? '' : 's'}`;
}

async function fetchLive(base) {
  const p = structuredClone(base);
  if (!token) {
    console.warn('No GITHUB_TOKEN set — keeping static fallback profile data.');
    return p;
  }

  try {
    const user = await ghFetch(`https://api.github.com/users/${encodeURIComponent(p.username)}`);
    p.followers = user.followers ?? p.followers;

    const repos = await ghFetch(
      `https://api.github.com/users/${encodeURIComponent(p.username)}/repos?per_page=100&sort=pushed&direction=desc`,
    );
    const own = (Array.isArray(repos) ? repos : []).filter((r) => !r.fork);
    if (own.length) {
      p.repositories = own.length;
      p.stars = own.reduce((sum, r) => sum + (r.stargazers_count || 0), 0);
      p.stats.stars = p.stars;
    }

    // Live star counts for linked project repositories.
    for (const project of p.projects) {
      const match = /github\.com\/([^/]+)\/([^/#?]+)/.exec(project.url || '');
      if (!match) continue;
      const owner = match[1];
      const repo = match[2].replace(/\.git$/, '');
      if (owner === p.username && repo === p.username) continue;
      try {
        const repoInfo = await ghFetch(`https://api.github.com/repos/${owner}/${repo}`);
        if (typeof repoInfo.stargazers_count === 'number') project.stars = repoInfo.stargazers_count;
      } catch (err) {
        console.warn(`  project star fetch skipped for ${owner}/${repo}: ${err.message}`);
      }
    }

    // Live recent commits for the monitor.
    const recentRepos = [...own]
      .filter((r) => r.name !== p.username)
      .sort((a, b) => String(b.pushed_at).localeCompare(String(a.pushed_at)))
      .slice(0, 3);
    const commitLines = [];
    for (const repo of recentRepos) {
      if (commitLines.length >= 6) break;
      try {
        const commits = await ghFetch(
          `https://api.github.com/repos/${encodeURIComponent(p.username)}/${encodeURIComponent(repo.name)}/commits?author=${encodeURIComponent(p.username)}&per_page=2`,
        );
        for (const commit of Array.isArray(commits) ? commits : []) {
          const message = String(commit.commit?.message || '').split('\n')[0].trim();
          if (message) commitLines.push(`${repo.name}: ${message}`);
          if (commitLines.length >= 6) break;
        }
      } catch (err) {
        console.warn(`  commit fetch skipped for ${repo.name}: ${err.message}`);
      }
    }
    if (commitLines.length) {
      const lines = commitLines.slice(0, 6);
      while (lines.length < 6) lines.push(lines[lines.length - 1] || 'No commits yet');
      p.monitor = [lines[0], lines[1], lines[2], '$ git log --oneline', lines[3], lines[4], lines[5]];
    }

    // Live contribution calendar and totals.
    const query = `query($login: String!) {
      user(login: $login) {
        followers { totalCount }
        repositories(privacy: PUBLIC, ownerAffiliations: OWNER, isFork: false) { totalCount }
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks { contributionDays { date contributionCount } }
          }
          totalCommitContributions
          totalPullRequestContributions
        }
      }
    }`;
    const gql = await ghFetch('https://api.github.com/graphql', {
      graphql: true,
      body: { query, variables: { login: p.username } },
    });
    if (gql?.errors?.length) throw new Error(gql.errors.map((e) => e.message).join('; '));
    const u = gql?.data?.user;
    const collection = u?.contributionsCollection;
    const calendar = collection?.contributionCalendar;
    if (u && calendar) {
      p.followers = u.followers?.totalCount ?? p.followers;
      if (u.repositories?.totalCount) p.repositories = u.repositories.totalCount;
      p.stats.commits = collection.totalCommitContributions ?? p.stats.commits;
      p.stats.pullRequests = collection.totalPullRequestContributions ?? p.stats.pullRequests;

      const days = calendar.weeks
        .flatMap((w) => w.contributionDays)
        .map((d) => ({ date: d.date, count: d.contributionCount }))
        .sort((a, b) => a.date.localeCompare(b.date));
      if (days.length) {
        p.stats.bestStreak = longestStreak(days);
        p.activity.thisYear = calendar.totalContributions;
        p.activity.currentStreak = pluralDays(currentStreak(days));

        const last26Weeks = calendar.weeks.slice(-26);
        const grid = Array.from({ length: 7 }, () => Array(26).fill(0));
        last26Weeks.forEach((week, col) => {
          for (const day of week.contributionDays) {
            const row = new Date(`${day.date}T00:00:00Z`).getUTCDay();
            grid[row][col] = day.contributionCount;
          }
        });
        const flatMax = Math.max(1, ...grid.flat());
        const quartile = Math.max(1, Math.ceil(flatMax / 4));
        p.activity.heatmap = grid.map((row) =>
          row.map((count) => (count <= 0 ? 0 : Math.min(4, 1 + Math.floor((count - 1) / quartile)))).join(''),
        );

        const lastDate = days[days.length - 1].date;
        const start = new Date(`${lastDate}T00:00:00Z`);
        start.setUTCDate(start.getUTCDate() - 181);
        const startKey = start.toISOString().slice(0, 10);
        const last26Days = days.filter((d) => d.date >= startKey);
        p.activity.bestStreak = pluralDays(longestStreak(last26Days));
      }
    }
  } catch (err) {
    console.warn(`Live GitHub fetch failed, keeping fallback data: ${err.message}`);
  }
  return p;
}

function sectionSvg(width, height, inner, label = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}">\n${inner}\n</svg>`;
}

function wrapLines(text, maxChars = 35, maxLines = 3) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const word of words) {
    if (!cur) cur = word;
    else if (cur.length + 1 + word.length <= maxChars) cur += ` ${word}`;
    else {
      lines.push(cur);
      cur = word;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const head = lines.slice(0, maxLines - 1);
    const rest = lines.slice(maxLines - 1).join(' ');
    return [...head, `${rest.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`];
  }
  return lines;
}

function roomInner(p) {
  const defs = `<defs>
    <style>${fontCss}
      .terminal-feed { animation: terminalScroll 16s linear infinite; }
      @keyframes terminalScroll { from { transform: translateY(0px); } to { transform: translateY(-91px); } }
      @media (prefers-reduced-motion: reduce) { .terminal-feed { animation: none; } }
    </style>
    <clipPath id="roomClip"><rect x="34" y="24" width="702" height="360" rx="10"/></clipPath>
    <clipPath id="screenClip"><rect x="302" y="122" width="179" height="103"/></clipPath>
  </defs>`;

  let s = defs;
  s += `<g clip-path="url(#roomClip)">`;

  // Wall and floor
  s += `<rect x="34" y="24" width="702" height="360" fill="#1f2334"/>`;
  s += `<rect x="34" y="307" width="702" height="77" fill="#3b2c24"/>`;
  s += `<rect x="34" y="307" width="702" height="6" fill="#523b2c"/>`;
  s += `<rect x="34" y="313" width="702" height="2" fill="#3c2b20"/>`;
  s += `<rect x="34" y="329" width="702" height="5" fill="#31251b"/>`;
  s += `<rect x="34" y="348" width="702" height="6" fill="#35271e"/>`;
  s += `<rect x="34" y="368" width="702" height="4" fill="#35271e"/>`;

  // Window
  s += `<rect x="59" y="65" width="167" height="134" fill="#10151f"/>`;
  s += `<rect x="66" y="71" width="73" height="58" fill="#7cc4ff"/>`;
  s += `<rect x="146" y="71" width="74" height="58" fill="#7cc4ff"/>`;
  s += `<rect x="66" y="136" width="73" height="57" fill="#7cc4ff"/>`;
  s += `<rect x="146" y="136" width="74" height="57" fill="#7cc4ff"/>`;
  s += `<rect x="175" y="88" width="22" height="30" rx="4" fill="#f7d65c"/>`;
  s += `<rect x="171" y="94" width="30" height="18" rx="4" fill="#f7d65c"/>`;
  s += `<rect x="52" y="199" width="180" height="10" fill="#6b4b31"/>`;
  s += `<rect x="52" y="199" width="180" height="2" fill="#7a5838"/>`;

  // Name bar
  s += `<rect x="229" y="58" width="294" height="44" fill="#10161b"/>`;
  s += `<rect x="235" y="62" width="284" height="36" fill="#f4e9d4"/>`;
  s += `<text x="377" y="90" text-anchor="middle" font-family="Pixelify Sans" font-weight="700" font-size="40" fill="#171b26">${esc(p.displayName)}</text>`;

  // Clock
  s += `<circle cx="645.5" cy="77.5" r="23" fill="#13171c"/>`;
  s += `<circle cx="645.5" cy="77.5" r="19.5" fill="#f4e9d4"/>`;
  s += `<path d="M646 78 L638 66" stroke="#2a2620" stroke-width="3" stroke-linecap="round" fill="none"/>`;
  s += `<path d="M646 78 L657 70" stroke="#2a2620" stroke-width="3" stroke-linecap="round" fill="none"/>`;

  // Bookshelves
  s += `<rect x="576" y="167" width="141" height="9" fill="#694b33"/>`;
  s += `<rect x="576" y="167" width="141" height="3" fill="#7b5a3d"/>`;
  s += `<rect x="576" y="224" width="141" height="9" fill="#694b33"/>`;
  s += `<rect x="576" y="224" width="141" height="3" fill="#7b5a3d"/>`;

  // Books
  const book = (x, y, w, h, fill, dark) => {
    s += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`;
    s += `<rect x="${x}" y="${y + 5}" width="${w}" height="4" fill="${dark}"/>`;
    s += `<rect x="${x}" y="${y}" width="${w}" height="2" fill="#ffffff" opacity=".12"/>`;
  };
  book(578, 134, 23, 33, '#3273a6', '#245a85');
  book(603, 138, 19, 29, '#3d8f3a', '#2f6f2d');
  book(623, 134, 9, 33, '#ed5239', '#b83a28');
  book(635, 138, 8, 29, '#ed5239', '#b83a28');
  book(645, 132, 8, 35, '#6a369e', '#53307c');

  // Plant
  s += `<rect x="149" y="283" width="39" height="31" fill="#9a5b3a"/>`;
  s += `<rect x="145" y="277" width="47" height="7" fill="#a4623e"/>`;
  s += `<rect x="171" y="225" width="8" height="57" fill="#2da141"/>`;
  s += `<rect x="158" y="238" width="16" height="9" fill="#2da141"/>`;
  s += `<rect x="176" y="247" width="18" height="10" fill="#2da141"/>`;
  s += `<rect x="145" y="255" width="29" height="10" fill="#2da141"/>`;
  s += `<rect x="177" y="263" width="17" height="10" fill="#2da141"/>`;
  s += `<rect x="161" y="271" width="16" height="9" fill="#2da141"/>`;

  // Cat and Z
  s += `<g>
    <rect x="574" y="303" width="22" height="6" fill="#c3813a"/>
    <rect x="594" y="291" width="40" height="22" fill="#e7a55e"/>
    <rect x="604" y="300" width="22" height="6" fill="#c3813a"/>
    <rect x="630" y="282" width="21" height="23" fill="#e7a55e"/>
    <rect x="631" y="279" width="7" height="6" fill="#e7a55e"/>
    <rect x="643" y="279" width="7" height="6" fill="#e7a55e"/>
    <rect x="626" y="308" width="20" height="6" fill="#e7a55e"/>
    <rect x="636" y="291" width="10" height="4" fill="#c3813a"/>
  </g>`;
  s += `<text x="663" y="270" font-family="Pixelify Sans" font-weight="500" font-size="28" fill="#8b94a7">Z</text>`;

  // Lamp / lamp shadow
  s += `<polygon points="257,152 270,152 270,237 232,237" fill="#2a2d35"/>`;
  s += `<rect x="277" y="152" width="22" height="85" fill="#2b2e37"/>`;
  s += `<rect x="270" y="152" width="7" height="85" fill="#4a4d55"/>`;
  s += `<rect x="257" y="135" width="40" height="17" fill="#f1cc60"/>`;

  // Desk
  s += `<rect x="259" y="250" width="14" height="62" fill="#583926"/>`;
  s += `<rect x="511" y="250" width="16" height="63" fill="#4a3934"/>`;
  s += `<rect x="244" y="240" width="294" height="10" fill="#6b4a33"/>`;
  s += `<rect x="244" y="250" width="294" height="6" fill="#563a24"/>`;

  // Monitor body
  s += `<rect x="295" y="116" width="193" height="124" fill="#3b4151"/>`;
  s += `<rect x="295" y="116" width="193" height="6" fill="#3c414f"/>`;
  s += `<rect x="295" y="116" width="7" height="124" fill="#444b53"/>`;
  s += `<rect x="481" y="116" width="7" height="124" fill="#3b4151"/>`;
  s += `<rect x="380" y="227" width="44" height="4" fill="#616876"/>`;
  s += `<rect x="302" y="122" width="179" height="103" fill="#0c192d"/>`;

  // Monitor text — duplicated feed scrolls seamlessly
  const monitorLines = (offsetY) => p.monitor.slice(0, 7).map((line, i) => {
    const isCommand = line.startsWith('$');
    return `<text x="309" y="${138 + i * 13 + offsetY}" fill="${isCommand ? '#c9ced3' : '#8fd0a3'}">${esc(line)}</text>`;
  }).join('');
  s += `<g clip-path="url(#screenClip)" font-family="JetBrains Mono" font-size="8.5" font-weight="500">`;
  s += `<g class="terminal-feed">${monitorLines(0)}${monitorLines(91)}</g>`;
  s += `<rect x="475" y="168" width="3" height="16" fill="#54647a" opacity=".85"/>`;
  s += `</g>`;

  // Chair
  s += `<rect x="430" y="249" width="9" height="15" fill="#323741"/>`;
  s += `<rect x="385" y="264" width="57" height="8" fill="#323741"/>`;
  s += `<rect x="407" y="273" width="10" height="41" fill="#323741"/>`;
  s += `<rect x="398" y="311" width="28" height="4" fill="#323741"/>`;

  // Mug
  s += `<rect x="494" y="217" width="5" height="11" fill="none" stroke="#e9e6dd" stroke-width="3"/>`;
  s += `<rect x="474" y="211" width="20" height="26" fill="#e9e6dd"/>`;
  s += `<rect x="476" y="211" width="16" height="3" fill="#f4f2eb"/>`;

  s += `</g>`;
  return s;
}

function aboutInner(p) {
  let s = fontDefs;
  s += `<g transform="translate(-36,-474)">`;
  s += `<rect x="36" y="474" width="699" height="186" rx="12" fill="${colors.card}" stroke="${colors.cardBorder}" stroke-width="2"/>`;
  s += `<text x="64" y="518" font-family="Pixelify Sans" font-weight="700" font-size="18" fill="${colors.green}">&gt; ABOUT</text>`;
  s += `<text x="64" y="560" font-family="Inter" font-weight="700" font-size="30" fill="${colors.title}">${esc(p.displayName)}</text>`;
  s += `<text x="65" y="589" font-family="Inter" font-weight="400" font-size="14" fill="${colors.bio}">${esc(p.bio)}</text>`;
  s += `<text x="65" y="626" font-family="JetBrains Mono" font-weight="400" font-size="12" fill="#8b929a">${esc(`${p.followers} followers  ·  ${p.repositories} repositories  ·  ★ ${p.stars} stars`)}</text>`;

  // Pixel avatar frame
  s += `<rect x="610" y="521" width="101" height="101" fill="#eef3fb"/>`;
  s += `<rect x="613" y="524" width="95" height="95" fill="#151a21"/>`;
  s += `<rect x="617" y="528" width="87" height="87" fill="#f0f0f0"/>`;
  const avatar = p.avatar;
  for (let r = 0; r < avatar.length; r++) {
    for (let c = 0; c < avatar[r].length; c++) {
      if (avatar[r][c] === '#') {
        s += `<rect x="${620 + c * 5}" y="${530 + r * 5}" width="5" height="5" fill="#d9a879"/>`;
      }
    }
  }
  s += `</g>`;
  return s;
}

function hudInner(p) {
  let s = fontDefs;
  s += `<g transform="translate(-34,-674)">`;
  s += `<rect x="34" y="674" width="702" height="68" rx="10" fill="${colors.card}" stroke="${colors.cardBorder}" stroke-width="2"/>`;
  const stats = [
    [60, String(p.stats.commits), 'COMMITS'],
    [228, String(p.stats.pullRequests), 'PULL REQS'],
    [397, String(p.stats.stars), 'STARS'],
    [566, String(p.stats.bestStreak), 'BEST STREAK'],
  ];
  for (const [x, value, label] of stats) {
    s += `<text x="${x}" y="711" font-family="Pixelify Sans" font-weight="700" font-size="34" fill="#eff4fb">${esc(value)}</text>`;
    s += `<text x="${x}" y="730" font-family="Pixelify Sans" font-weight="500" font-size="18" fill="#929aa3">${esc(label)}</text>`;
  }
  s += `</g>`;
  return s;
}

function headerInner(title) {
  let s = fontDefs;
  s += `<g transform="translate(-34,-760)">`;
  s += `<text x="44" y="785" font-family="Pixelify Sans" font-weight="700" font-size="26" fill="${colors.green}">${esc(title)}</text>`;
  s += `<line x1="202" y1="780" x2="734" y2="780" stroke="#26323d" stroke-width="1.5" stroke-dasharray="3 4"/>`;
  s += `</g>`;
  return s;
}

function cardInner(p, project, x0, y0, index) {
  let s = fontDefs;
  s += `<defs><clipPath id="iconClip${index}"><rect x="${x0 + 11}" y="${y0 + 27}" width="80" height="80" rx="4"/></clipPath></defs>`;
  s += `<g transform="translate(-${x0},-${y0})">`;
  s += `<rect x="${x0 + 1}" y="${y0 + 1}" width="341" height="132" rx="11" fill="${colors.card}" stroke="#232b35" stroke-width="1.6"/>`;

  const palettes = [
    ['#19324a', '#3472a6'],
    ['#19324a', '#3472a8'],
    ['#6c6628', '#f3df5d'],
    ['#692311', '#e44a28'],
  ];
  const [bg, accent] = palettes[project.icon % palettes.length];
  const iconX = x0 + 11;
  const iconY = y0 + 27;
  s += `<g clip-path="url(#iconClip${index})">`;
  s += `<rect x="${iconX}" y="${iconY}" width="80" height="80" fill="${bg}"/>`;
  const pattern = p.icons[project.icon];
  for (let r = 0; r < 16; r++) {
    for (let c = 0; c < 16; c++) {
      if (pattern[r]?.[c] === '#') {
        s += `<rect x="${iconX + c * 5}" y="${iconY + r * 5}" width="5" height="5" fill="${accent}"/>`;
      }
    }
  }
  s += `</g>`;

  s += `<text x="${x0 + 106}" y="${y0 + 37}" font-family="Inter" font-weight="600" font-size="16" fill="#eff4fb">${esc(project.name)}</text>`;
  const lines = wrapLines(project.description, 35, 3);
  lines.forEach((line, i) => {
    s += `<text x="${x0 + 106}" y="${y0 + 57 + i * 15}" font-family="Inter" font-weight="400" font-size="12.5" fill="#8f969e">${esc(line)}</text>`;
  });

  // Star + count
  s += `<text x="${x0 + 106}" y="${y0 + 119}" font-family="Inter" font-weight="600" font-size="13" fill="#4eb05c">★ ${Number(project.stars || 0)}</text>`;

  // Language icon + label
  s += `<text x="${x0 + 330}" y="${y0 + 119}" text-anchor="end" font-family="Inter" font-weight="400" font-size="12.5" fill="#8f969e">${esc(project.language)}</text>`;
  s += `<g transform="translate(${x0 + 257},${y0 + 104}) scale(0.66)"><path d="${pythonPath}" fill="#3776AB"/></g>`;

  s += `</g>`;
  return s;
}

function logInner(p) {
  let s = fontDefs;
  s += `<g transform="translate(-34,-1109)">`;
  s += `<rect x="34" y="1109" width="702" height="212" rx="12" fill="${colors.card}" stroke="${colors.cardBorder}" stroke-width="2"/>`;
  s += `<text x="62" y="1152" font-family="Pixelify Sans" font-weight="700" font-size="20" fill="${colors.green}">&gt; ACTIVITY</text>`;

  const levelColors = ['#1a222b', '#0e4429', '#006d32', '#26a641', '#39d353'];
  const xs = Array.from({ length: 26 }, (_, c) => Math.round(64 + c * (318 / 25)));
  const ys = Array.from({ length: 7 }, (_, r) => 1177 + r * 13);
  for (let r = 0; r < 7; r++) {
    const row = p.activity.heatmap[r] || '';
    for (let c = 0; c < 26; c++) {
      const level = Math.min(4, Math.max(0, Number(row[c] || 0)));
      s += `<rect x="${xs[c]}" y="${ys[r]}" width="10" height="11" rx="1.5" fill="${levelColors[level]}"/>`;
    }
  }

  const blocks = [
    ['CURRENT STREAK', p.activity.currentStreak, 1182, 1206],
    ['BEST STREAK', p.activity.bestStreak, 1227, 1251],
    ['THIS YEAR', String(p.activity.thisYear), 1271, 1292],
  ];
  for (const [label, value, labelY, valueY] of blocks) {
    s += `<text x="449" y="${labelY}" font-family="JetBrains Mono" font-weight="400" font-size="11" letter-spacing="0.6" fill="#747b84">${esc(label)}</text>`;
    s += `<text x="449" y="${valueY}" font-family="Inter" font-weight="700" font-size="21" fill="#eff4fb">${esc(value)}</text>`;
  }
  s += `</g>`;
  return s;
}

function previewSvg(p) {
  const room = sectionSvg(702, 360, roomInner(p));
  const about = sectionSvg(699, 186, aboutInner(p));
  const hud = sectionSvg(702, 68, hudInner(p));
  const header = sectionSvg(702, 40, headerInner('> PROJECTS'));
  const cards = p.projects.map((project, i) => {
    const x0 = i % 2 === 0 ? 34 : 381;
    const y0 = i < 2 ? 809 : 951;
    return sectionSvg(343, 134, cardInner(p, project, x0, y0, i));
  });
  const log = sectionSvg(702, 212, logInner(p));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="764" height="1336" viewBox="0 0 764 1336">
<defs><style>${fontCss}</style></defs>
<rect width="764" height="1336" fill="${colors.page}"/>
<g transform="translate(34,24)">${room.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<text x="38" y="420" font-family="Inter" font-size="13.5" fill="#a6adb1">The monitor scrolls my latest commits; the shelf holds a book for each language I write.</text>
<text x="38" y="454" font-family="Inter" font-size="14.5" font-weight="500" fill="#58a6ff">GitHub</text>
<g transform="translate(36,474)">${about.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<g transform="translate(34,674)">${hud.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<g transform="translate(34,760)">${header.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<g transform="translate(34,809)">${cards[0].replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<g transform="translate(381,809)">${cards[1].replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<g transform="translate(34,951)">${cards[2].replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<g transform="translate(381,951)">${cards[3].replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
<g transform="translate(34,1109)">${log.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>
</svg>`;
}

function readmeMarkdown(p) {
  const cardBlocks = p.projects.map((project, i) => {
    const alt = `${project.name}: ${project.description}`;
    return `<a href="${project.url}"><picture><img src="./assets/pixel-card-${i}.svg" width="49%" alt="${esc(alt)}" /></picture></a>`;
  });
  return `<picture>
  <img src="./assets/pixel-room.svg" width="100%" alt="${esc(p.displayName)}'s pixel studio — animated room with recent commits and language bookshelf" />
</picture>

<sub>The monitor scrolls my latest commits; the shelf holds a book for each language I write.</sub>

<a href="https://github.com/${esc(p.username)}">GitHub</a>

<picture>
  <img src="./assets/studio-about.svg" width="100%" alt="About ${esc(p.displayName)}: ${esc(p.profileFact)}" />
</picture>

<picture>
  <img src="./assets/pixel-hud.svg" width="100%" alt="Commits, pull requests, stars and best streak" />
</picture>

<picture>
  <img src="./assets/pixel-header.svg" width="100%" alt="Projects" />
</picture>

${cardBlocks[0]} ${cardBlocks[1]}
${cardBlocks[2]} ${cardBlocks[3]}

<picture>
  <img src="./assets/studio-log.svg" width="100%" alt="The last 26 weeks of contributions, the streak and the year" />
</picture>

<sub>Pixel Studio · self-hosted replica of <a href="https://www.gitskins.com/readme-generator">GitSkins</a></sub>
`;
}

await mkdir(assetsDir, { recursive: true });
const live = await fetchLive(profile);
const writeSvg = async (name, width, height, inner, label) => {
  await writeFile(join(assetsDir, name), sectionSvg(width, height, inner, label), 'utf8');
};

await writeSvg('pixel-room.svg', 702, 360, roomInner(live), `${live.displayName}'s pixel room`);
await writeSvg('studio-about.svg', 699, 186, aboutInner(live), `About ${live.displayName}`);
await writeSvg('pixel-hud.svg', 702, 68, hudInner(live), 'Profile stats');
await writeSvg('pixel-header.svg', 702, 40, headerInner('> PROJECTS'), 'Projects');
for (let i = 0; i < live.projects.length; i++) {
  const project = live.projects[i];
  const x0 = i % 2 === 0 ? 34 : 381;
  const y0 = i < 2 ? 809 : 951;
  await writeSvg(`pixel-card-${i}.svg`, 343, 134, cardInner(live, project, x0, y0, i), `${project.name} project card`);
}
await writeSvg('studio-log.svg', 702, 212, logInner(live), 'Contribution activity');
await writeFile(join(outDir, 'preview.svg'), previewSvg(live), 'utf8');
await writeFile(join(outDir, 'README.md'), readmeMarkdown(live), 'utf8');

console.log(`Generated ${outDir}`);
