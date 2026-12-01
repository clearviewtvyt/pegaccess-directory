#!/usr/bin/env node
/**
 * find-streams.mjs — find a station's live .m3u8 streams the way you did by hand:
 * open its web page in a real browser, press play, watch the network traffic, then test every .m3u8 it finds.
 *
 * Setup (once):   mkdir stream-finder && cd stream-finder && npm init -y && npm i playwright-core
 *                 (uses your installed Google Chrome; no big browser download)
 * Run:            node find-streams.mjs https://www.yourconcordtv.org/
 *                 node find-streams.mjs https://u.peg.tv/s/2lk51l https://www.example.org/live --out=found.json
 *
 * Options:  --wait=12             seconds to let the player run before giving up (default 12)
 *           --out=streams.json    where to write the results (default streams.json)
 *           --site                start from the home page: also follow its live / on-demand links and platform pages,
 *                                 and report the on-demand source and calendar feeds
 *           --archive             the URL is a youtube.com/channel/UC… page: write every video on it (Generic JSON)
 *                                 to --out (default archive.json), for the app's full archive
 *           --headed              show the browser window so you can watch (or click play yourself)
 *           --debug               also list every host the page talked to (useful when nothing is found)
 *           --i-have-permission   load pages even if the site's robots.txt asks automated tools not to
 *
 * It loads each page once, like a visitor would. By default it respects robots.txt; only override that for
 * stations whose owners have said it's fine.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';

import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
function loadChromium() {
  for (const name of ['playwright-core', 'playwright']) { try { return require(name).chromium; } catch { /* try next */ } }
  return null;
}

const M3U8_URL = /\.m3u8(\?|#|$)/i;
// matches plain URLs and JSON-escaped ones (http:\/\/host\/path.m3u8?a=1&b=2) written out in page source
const M3U8_IN_TEXT = /https?:(?:\\?\/){2}(?:[^\s"'<>\\]|\\\/|\\u0026)+?\.m3u8(?:[^\s"'<>\\]|\\\/|\\u0026)*/gi;
const unescapeUrl = u => u.replace(/\\\//g, '/').replace(/\\u0026/gi, '&');
const PLATFORM_HINT = /(telvue\.com|cablecast|castus\.tv|cloudfront\.net\/(?:vod_clients|outputs)|vimeo\.com|youtube\.com|youtu\.be|viebit\.com|civicclerk\.com|townhallstreams\.com|boxcast\.com|swagit\.com|granicus\.com|peg\.tv)/i;

// ---------- robots.txt (basic: the "*" group, longest matching rule wins) ----------
async function robotsAllows(pageUrl) {
  try {
    const u = new URL(pageUrl);
    const res = await fetch(`${u.origin}/robots.txt`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return true;
    const dis = [], allow = [];
    let star = false, prevUA = false;
    for (const raw of (await res.text()).split(/\r?\n/)) {
      const line = raw.split('#')[0].trim();
      if (!line || !line.includes(':')) continue;
      const i = line.indexOf(':');
      const key = line.slice(0, i).trim().toLowerCase(), val = line.slice(i + 1).trim();
      if (key === 'user-agent') { star = prevUA ? (star || val === '*') : val === '*'; prevUA = true; continue; }
      prevUA = false;
      if (!star || !val) continue;
      if (key === 'disallow') dis.push(val); else if (key === 'allow') allow.push(val);
    }
    const path = u.pathname + u.search;
    const longest = list => list.reduce((n, p) => {
      const rule = p.replace(/\$$/, '').split('*')[0];
      return path.startsWith(rule) ? Math.max(n, rule.length) : n;
    }, -1);
    return longest(dis) < 0 || longest(allow) >= longest(dis);
  } catch { return true; }
}

// ---------- playlist testing ----------
function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map(l => l.trim());
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = Number((lines[i].match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
    const res = (lines[i].match(/RESOLUTION=(\d+x\d+)/) || [])[1] || '';
    const uri = lines.slice(i + 1).find(l => l && !l.startsWith('#'));
    if (uri) { try { variants.push({ url: new URL(uri, baseUrl).href, bandwidth: bw, resolution: res }); } catch { /* skip */ } }
  }
  return {
    kind: variants.length ? 'master' : text.includes('#EXT-X-TARGETDURATION') ? 'media' : 'unknown',
    variants,
    hasEndList: text.includes('#EXT-X-ENDLIST')
  };
}

async function get(url, headers) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    return { status: r.status, text: await r.text() };
  } catch (e) { return { status: 0, text: '', error: e.message }; }
}

async function probe(url, pageUrl) {
  const origin = new URL(pageUrl).origin;
  const hdrs = { Referer: pageUrl, Origin: origin };
  const plain = await get(url, {});
  const valid = r => r.text.includes('#EXTM3U');
  const got = valid(plain) ? plain : await get(url, hdrs);
  if (!valid(got)) return { url, ok: false, status: got.status || plain.status, note: got.error || `HTTP ${got.status || plain.status}, not a playlist` };
  const needsHeaders = !valid(plain);
  const info = parsePlaylist(got.text, url);
  let live = info.kind === 'media' ? !info.hasEndList : null;
  if (info.kind === 'master' && info.variants[0]) {
    const v = await get(info.variants[0].url, needsHeaders ? hdrs : {});
    live = valid(v) ? !v.text.includes('#EXT-X-ENDLIST') : null;
  }
  return { url, ok: true, kind: info.kind, live, needsHeaders, variants: info.variants };
}

// ---------- page discovery ----------
const PLAY_SELECTORS = ['.vjs-big-play-button', '.jw-icon-playback', '.plyr__control--overlaid', '.ytp-large-play-button',
  'button[aria-label*="play" i]', '[class*="play-button" i]', 'button.play', 'video'];

const CASTUS_API = /execute-api\.[a-z0-9-]+\.amazonaws\.com\/[a-zA-Z0-9]+\/home/i;
const YT_ID_IN_TEXT = /(?:"channelId"|"externalId"|"browseId")\s*:\s*"(UC[a-zA-Z0-9_-]{22})"|youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{22})/;
const CAL_LINK = /(\.ics(\?|#|$)|^webcal:|civicclerk\.com)/i;

async function newContext(browser, options = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  // tests only: send requests for real platform hosts (youtube.com, castus.tv…) to local mock servers
  const map = options._testRouteMap;
  if (map) await ctx.route('**/*', async route => {
    const u = new URL(route.request().url());
    const base = map[u.host];
    if (!base) return route.continue();
    try { return route.fulfill({ response: await route.fetch({ url: base + u.pathname + u.search }) }); } catch { return route.abort(); }
  });
  return ctx;
}

async function discover(browser, pageUrl, WAIT_MS, headed = false, options = {}) {
  const ctx = await newContext(browser, options);
  const page = await ctx.newPage();
  const found = new Map();      // url -> how we saw it
  const hosts = new Set();
  const castusApis = new Set();
  const add = (u, via) => { try { const h = new URL(u).href; if (!found.has(h)) found.set(h, via); } catch { /* ignore */ } };

  // listen on the whole browser context so streams in tabs/popups the user opens (headed mode) count too
  ctx.on('request', r => {
    try { hosts.add(new URL(r.url()).host); } catch { /* ignore */ }
    if (M3U8_URL.test(r.url())) add(r.url(), 'network');
    if (CASTUS_API.test(r.url())) castusApis.add(r.url());
  });
  ctx.on('response', r => { if (/mpegurl/i.test(r.headers()['content-type'] || '')) add(r.url(), 'network'); });

  let title = '';
  try {
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    title = await page.title().catch(() => '');

    // press play everywhere (including embedded players), then give the player time to request its playlist
    const deadline = Date.now() + WAIT_MS;
    let extra = 0;
    const autoClickUntil = headed ? Date.now() + 5000 : Infinity;   // headed: a person is clicking, so stop after a first try
    while (Date.now() < deadline) {
      for (const f of (Date.now() < autoClickUntil ? page.frames() : [])) {
        for (const sel of PLAY_SELECTORS) {
          try { const el = f.locator(sel).first(); if (await el.count()) await el.click({ timeout: 1200, force: true }); } catch { /* not clickable */ }
        }
        try { await f.evaluate(() => document.querySelectorAll('video').forEach(v => { v.muted = true; v.play && v.play().catch(() => {}); })); } catch { /* cross-origin or gone */ }
      }
      await page.waitForTimeout(1500);
      if (found.size && ++extra >= 2) break;     // found something: let it settle briefly, then stop
    }

    // also look inside the page source / frames for addresses written out in scripts
    const hints = new Set(), calendars = new Set();
    let youtubeId = '';
    for (const f of page.frames()) {
      let html = '';
      try { html = await f.content(); } catch { continue; }
      for (const m of html.matchAll(M3U8_IN_TEXT)) add(unescapeUrl(m[0]), 'page source');
      if (!youtubeId && /youtube\.com/i.test(f.url())) { const m = html.match(YT_ID_IN_TEXT); if (m) youtubeId = m[1] || m[2]; }
      for (const m of html.matchAll(/href=["']([^"']+)["']/gi)) {
        try { const abs = new URL(m[1].replace(/&amp;/g, '&'), f.url() || pageUrl).href; if (CAL_LINK.test(abs)) calendars.add(abs.replace(/^webcal:/i, 'https:')); } catch { /* ignore */ }
      }
      // an embedded Google Calendar has a public iCal feed per calendar
      for (const m of html.matchAll(/(?:src|href)=["']([^"']*calendar\.google\.com\/calendar\/(?:u\/\d+\/)?embed[^"']*)["']/gi)) {
        for (const ics of googleCalendarICS(m[1].replace(/&amp;/g, '&'))) calendars.add(ics);
      }
      if (/calendar\.google\.com\/calendar\/(?:u\/\d+\/)?embed/i.test(f.url())) for (const ics of googleCalendarICS(f.url())) calendars.add(ics);
      for (const m of html.matchAll(/(?:src|href|data-src)=["']([^"']+)["']/gi)) {
        try { const abs = new URL(m[1].replace(/&amp;/g, '&'), f.url() || pageUrl).href; if (PLATFORM_HINT.test(abs) && !M3U8_URL.test(abs)) hints.add(abs); } catch { /* ignore */ }
      }
      if (f.url() && PLATFORM_HINT.test(f.url())) hints.add(f.url());
    }
    // links on the page with their text, so a site scan can pick "Watch Live", "On Demand"…
    const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].slice(0, 400)
      .map(a => ({ href: a.href, text: (a.innerText || a.title || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80) })))
      .catch(() => []);
    return { title, found: [...found].map(([url, via]) => ({ url, via })), hints: [...hints].slice(0, 25), hosts: [...hosts], loaded: true,
      links, calendars: [...calendars], castusApis: [...castusApis], youtubeId, finalUrl: page.url() };
  } catch (e) {
    return { title, found: [...found].map(([url, via]) => ({ url, via })), hints: [], hosts: [...hosts], loaded: false, error: e.message,
      links: [], calendars: [], castusApis: [...castusApis], youtubeId: '', finalUrl: pageUrl };
  } finally {
    await ctx.close();
  }
}

// ---------- whole-site scan ----------
// From just the home page: follow the site's most likely "live" / "on demand" links and the embedded platform
// players, then work out the live channels, the on-demand source (with IDs Studio can't guess) and calendar feeds.
const MAX_SITE_PAGES = 5;        // pages on the station's own site, besides the home page
const MAX_DEEP_PAGES = 4;       // live pages linked from those pages (one level deeper)
const MAX_PLATFORM_PAGES = 5;    // TelVue / Castus / Cablecast / YouTube… pages opened to read IDs or streams
const SKIP_FILE = /(\.(pdf|jpe?g|png|gif|svg|webp|ico|css|js|json|webmanifest|txt|xml|woff2?|docx?|xlsx?|pptx?|zip|mp3|mp4|ics)(\?|#|$))|\/static-assets\//i;
const LINK_WORDS = [
  [/\b(watch|live|stream(ing)?|channels?|tune in|now playing)\b/i, 6],
  [/\b(on[ -]?demand|vod|videos?|archive|replay|meetings?|recorded|programs?|shows?|content)\b/i, 4],
  [/\b(peg|public access|ch(annel)? ?\d+|(gov|edu|government|educational|community) ?tv)\b/i, 2],
  [/\b(schedule|calendar|guide)\b/i, 1]
];

const siteKey = h => h.replace(/^www\./i, '').toLowerCase();
const sameSite = (a, b) => { const x = siteKey(a), y = siteKey(b); return x === y || x.endsWith('.' + y) || y.endsWith('.' + x); };

function scoreLink(l) {
  const hay = `${l.text} ${decodeURIComponent(new URL(l.href).pathname).replace(/[-_/]+/g, ' ')}`;
  return LINK_WORDS.reduce((n, [re, w]) => n + (re.test(hay) ? w : 0), 0);
}

// a platform link worth opening: a channel/archive page, not a single video or a logo image
function platformPage(u) {
  let x; try { x = new URL(u); } catch { return null; }
  const h = x.hostname.toLowerCase(), p = x.pathname;
  if (SKIP_FILE.test(p)) return null;   // icons, manifests, scripts… never a video source (seen: cloud.castus.tv/vod/logo192.png)
  if (/(^|\.)youtube\.com$/.test(h) && /^\/(channel\/UC|user\/|c\/|@)/i.test(p)) return { provider: 'youtube', url: `https://www.youtube.com${p.split('/').slice(0, 3).join('/')}` };
  if (h === 'cloud.castus.tv' && /^\/vod\/[a-z0-9_-]+(\/|$)/i.test(p)) return { provider: 'castus', url: `https://cloud.castus.tv${p.split('/').slice(0, 3).join('/')}` };
  if (SKIP_FILE.test(p)) return null;
  if (/telvue\.com$/.test(h)) return { provider: 'telvue', url: x.href };
  if (/cablecast/i.test(h + p) && !SKIP_FILE.test(p)) return { provider: 'cablecast', url: x.href };
  if (/(^|\.)vimeo\.com$/.test(h) && h !== 'player.vimeo.com' && /^\/(?!\d+($|\/)|video\/)[a-z0-9_-]+/i.test(p)) return { provider: 'vimeo', url: `https://vimeo.com/${p.split('/')[1]}` };
  if (/viebit\.com$/.test(h)) return { provider: 'viebit', url: x.origin + '/' };
  if (/civicclerk\.com$/.test(h)) return { provider: 'civicClerk', url: x.href };
  if (/townhallstreams\.com$/.test(h) && /\/towns\//i.test(p)) return { provider: 'townHallStreams', url: x.href };
  if (/(boxcast|swagit|granicus)\.com$/.test(h)) return { provider: 'webArchive', url: x.href };
  return null;
}

// best first: dedicated PEG platforms carry meeting titles/dates; YouTube is the fallback
const VOD_RANK = ['castus', 'cablecast', 'telvue', 'civicClerk', 'townHallStreams', 'viebit', 'vimeo', 'youtube', 'webArchive'];
const VOD_LABEL = { castus: 'Castus', cablecast: 'Cablecast', telvue: 'TelVue', civicClerk: 'CivicClerk', townHallStreams: 'TownHallStreams', viebit: 'Viebit', vimeo: 'Vimeo', youtube: 'YouTube', webArchive: 'Video archive (web link only)' };

async function scanSite(browser, homeUrl, options, log, WAIT_MS) {
  const shortWait = Math.min(WAIT_MS, 8000);
  const pages = [];
  const visited = new Set();
  const visit = async (u, quiet = true, wait = shortWait) => {
    const key = u.split('#')[0];
    if (visited.has(key)) return null;
    visited.add(key);
    const r = await processPage(browser, u, options, log, wait, quiet);
    pages.push(r);
    return r;
  };

  log(`Scanning ${homeUrl} and the pages it links to (live, on demand, meetings)…`);
  const home = await visit(homeUrl, true, WAIT_MS);
  if (home.skipped) return { source: homeUrl, site: true, skipped: home.skipped, pages: [home], channels: [], vod: [], calendars: [], platformHints: [] };
  const base = new URL(home.finalUrl || homeUrl).hostname;
  // the address itself may be a platform page (a Castus archive, a TelVue player…): that is a source in its own right,
  // and its links are the platform's own pages (Account, Sign in), not the station's, so don't follow them
  const startsOnPlatform = Boolean(platformPage(homeUrl) || platformPage(home.finalUrl || ''));

  // 1. the station's own pages most likely to hold the player or the archive
  const seen = new Set();
  const sitePages = (startsOnPlatform ? [] : home.links || [])
    .filter(l => { try { const u = new URL(l.href); return /^https?:$/.test(u.protocol) && sameSite(u.hostname, base) && !SKIP_FILE.test(u.pathname); } catch { return false; } })
    .map(l => ({ ...l, href: l.href.split('#')[0], score: scoreLink(l) }))
    .filter(l => l.score > 0 && !visited.has(l.href) && !seen.has(l.href) && seen.add(l.href))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SITE_PAGES);
  if (sitePages.length) log(`\nFollowing: ${sitePages.map(l => `"${l.text || new URL(l.href).pathname}"`).join(', ')}`);
  for (const l of sitePages) await visit(l.href);

  // 1b. one level deeper, only for clearly-live pages (e.g. Channels -> "Government Live", "Education Live")
  const deeper = [], seen2 = new Set();
  for (const p of pages.slice(1)) for (const l of p.links || []) {
    let u; try { u = new URL(l.href); } catch { continue; }
    const href = l.href.split('#')[0], key = href.replace(/^http:/, 'https:').replace(/\/$/, '');
    if (!/^https?:$/.test(u.protocol) || !sameSite(u.hostname, base) || SKIP_FILE.test(u.pathname) || seen2.has(key)) continue;
    if ([...visited].some(v => v.replace(/^http:/, 'https:').replace(/\/$/, '') === key)) continue;
    seen2.add(key);
    if (LINK_WORDS[0][0].test(`${l.text} ${decodeURIComponent(u.pathname).replace(/[-_/]+/g, ' ')}`)) deeper.push({ ...l, href });
  }
  if (deeper.length) log(`\nAlso checking live pages: ${deeper.slice(0, MAX_DEEP_PAGES).map(l => `"${l.text || new URL(l.href).pathname}"`).join(', ')}`);
  for (const l of deeper.slice(0, MAX_DEEP_PAGES)) await visit(l.href);

  // 2. platform pages linked or embedded anywhere so far (players may hold the live stream; channel pages hold IDs)
  const platform = new Map();
  const notePlatform = list => { for (const h of list || []) { const pp = platformPage(h); if (pp && !platform.has(pp.url)) platform.set(pp.url, pp); } };
  notePlatform([homeUrl, home.finalUrl]);
  for (const p of pages) { notePlatform(p.platformHints); notePlatform((p.links || []).map(l => l.href)); }
  const perProvider = {};
  const toOpen = [...platform.values()].filter(pp => pp.provider !== 'webArchive')
    .sort((a, b) => VOD_RANK.indexOf(a.provider) - VOD_RANK.indexOf(b.provider))
    .filter(pp => (perProvider[pp.provider] = (perProvider[pp.provider] || 0) + 1) <= 2)   // variety: e.g. TelVue AND YouTube
    .slice(0, MAX_PLATFORM_PAGES);
  for (const pp of toOpen) { pp.result = await visit(pp.url); if (pp.result) notePlatform(pp.result.platformHints); }

  // 3. live channels from every page, de-duplicated
  const channels = [], have = new Set();
  for (const p of pages) for (const c of p.channels || []) if (!have.has(c.hlsURL)) { have.add(c.hlsURL); channels.push({ ...c, id: `ch-${channels.length + 1}` }); }

  // 4. on-demand source: what Studio's Auto-Fill box needs, in order
  const vod = [];
  const castusApi = pages.flatMap(p => p.castusApis || [])[0];
  for (const pp of [...platform.values()].sort((a, b) => VOD_RANK.indexOf(a.provider) - VOD_RANK.indexOf(b.provider))) {
    if (vod.some(v => v.provider === pp.provider)) continue;
    if (pp.provider === 'youtube') {
      const id = pp.url.match(/channel\/(UC[a-zA-Z0-9_-]{22})/)?.[1] || pp.result?.youtubeId;
      if (!id) { log(`  (couldn't read the YouTube channel ID from ${pp.url})`); continue; }
      vod.push({ provider: 'youtube', label: `YouTube channel ${id}`, inputs: [`https://www.youtube.com/channel/${id}`], source: pp.url });
    } else if (pp.provider === 'castus') {
      const slug = pp.url.split('/').pop().toLowerCase();
      vod.push({ provider: 'castus', label: `Castus (${slug})${castusApi ? '' : ', feed ID not found'}`, inputs: castusApi ? [pp.url, castusApi] : [pp.url], source: pp.url });
    } else {
      vod.push({ provider: pp.provider, label: `${VOD_LABEL[pp.provider]} (${new URL(pp.url).hostname})`, inputs: [pp.url], source: pp.url });
    }
  }
  // a Castus live stream also names the Castus account, even if no archive link was found
  const castusLive = channels.map(c => c.hlsURL.match(/vod_clients\/([a-zA-Z0-9_-]+)\/live/i)?.[1]).find(Boolean);
  if (castusLive && !vod.some(v => v.provider === 'castus')) {
    vod.unshift({ provider: 'castus', label: `Castus (${castusLive.toLowerCase()})`, inputs: [`https://cloud.castus.tv/vod/${castusLive.toLowerCase()}`, ...(castusApi ? [castusApi] : [])] });
  }
  vod.sort((a, b) => VOD_RANK.indexOf(a.provider) - VOD_RANK.indexOf(b.provider));

  // 5. calendars: iCal links and Google Calendars on the pages, then CivicPlus sites' meeting categories
  const calendars = [], calSeen = new Set();
  for (const p of pages) for (const u of p.calendars || []) {
    if (calSeen.has(u)) continue; calSeen.add(u);
    calendars.push(/civicclerk\.com/i.test(u) ? { type: 'civicClerk', url: u } : { type: 'ical', url: u, ...(/calendar\.google\.com/i.test(u) ? { label: 'Calendar' } : {}) });
  }
  const civicPlusOrigins = new Set();
  for (const p of [home, ...pages]) for (const l of p.links || []) {
    try { const u = new URL(l.href); if (sameSite(u.hostname, base) && /^\/(calendar|agendacenter|icalendar)(\.aspx)?$/i.test(u.pathname)) civicPlusOrigins.add(u.origin); } catch { /* ignore */ }
  }
  for (const origin of [...civicPlusOrigins].slice(0, 2)) {
    for (const c of await civicPlusCalendars(origin).catch(() => [])) if (!calSeen.has(c.url)) { calSeen.add(c.url); calendars.push(c); }
  }

  log(`\n--- Summary for ${new URL(homeUrl).hostname}`);
  log(`  Pages checked: ${pages.length}`);
  log(`  Live channels: ${channels.length ? channels.map(c => c.hlsURL).join('\n                 ') : 'none found'}`);
  log(`  On demand:     ${vod.length ? vod.map(v => v.label).join(', ') : 'none found'}`);
  log(`  Calendars:     ${calendars.length ? calendars.map(c => c.url).join(', ') : 'none found'}`);
  if (!channels.length) log('  No live stream found. If the site has one, tick "Show the browser window" and press play yourself, on its live page.');

  return {
    source: homeUrl, site: true, title: home.title, channels, vod, calendars,
    platformHints: [...new Set(pages.flatMap(p => p.platformHints || []))],
    pages: pages.map(p => ({ source: p.source, title: p.title, skipped: p.skipped, channels: (p.channels || []).length }))
  };
}

// ---------- full on-demand archive ----------
// YouTube's public feed lists only a channel's 15 newest videos. This opens the channel's Videos and Live tabs,
// scrolls to the end, and returns every video in the app's Generic JSON format (newest first).
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// a date written in the title ("Planning Board 11/12/2024", "November 12, 2024", "2024-11-12"), else null
export function dateFromTitle(title) {
  const t = String(title || '');
  const iso = (y, m, d) => {
    y = Number(y); m = Number(m); d = Number(d);
    if (y < 100) y += 2000;
    if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d, 12));
    return dt.getUTCDate() === d ? dt.toISOString().replace('.000', '') : null;
  };
  let m = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (m) return iso(m[1], m[2], m[3]);
  m = t.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{2}|\d{4})\b/);
  if (m) return iso(m[3], m[1], m[2]);
  m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i);
  if (m) return iso(m[3], MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, m[2]);
  return null;
}

// "3 years ago" / "Streamed 2 weeks ago" -> rough age in days (only used to order the list, never shown)
function ageDays(text) {
  const m = String(text || '').match(/(\d+)\s*(second|minute|hour|day|week|month|year)/i);
  if (!m) return null;
  const per = { second: 1 / 86400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30.4, year: 365.25 };
  return Number(m[1]) * per[m[2].toLowerCase()];
}

async function scrollTab(ctx, url, log, maxItems) {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // EU consent screen: accept only what's needed to see the public list
    await page.locator('button:has-text("Reject all")').first().click({ timeout: 2500 }).catch(() => {});
    await page.waitForSelector('a[href*="watch?v="]', { timeout: 15000 }).catch(() => {});
    // count distinct videos by their watch links (works with old and new YouTube card layouts)
    const count = () => page.evaluate(() => new Set([...document.querySelectorAll('a[href*="watch?v="]')].map(a => (a.href.match(/[?&]v=([\w-]{11})/) || [])[1]).filter(Boolean)).size);
    let last = -1, still = 0;
    for (let i = 0; i < 600 && still < 4; i++) {
      const n = await count();
      if (n >= maxItems) break;
      if (n === last) still++; else { still = 0; if (i % 5 === 0) log(`  ${n} videos so far…`); }
      last = n;
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(1200);
    }
    return await page.evaluate(() => {
      const CARD = 'ytd-rich-item-renderer, yt-lockup-view-model, ytd-grid-video-renderer, ytd-video-renderer';
      const rows = new Map();
      for (const a of document.querySelectorAll('a[href*="watch?v="]')) {
        const id = (a.href.match(/[?&]v=([\w-]{11})/) || [])[1];
        if (!id) continue;
        const card = a.closest(CARD);
        // the title: a title attribute, or a link's own text that isn't a duration like "1:02:33"
        const text = (a.getAttribute('title') || a.textContent || '').replace(/\s+/g, ' ').trim();
        const isTitle = text && !/^(\d+:)?\d+:\d\d$/.test(text) && !/^(now playing|live|upcoming)$/i.test(text);
        const row = rows.get(id) || { href: a.href, title: '', meta: [] };
        if (isTitle && text.length > row.title.length) row.title = text;
        if (card && !row.meta.length) {
          row.meta = [...card.querySelectorAll('span, div')].map(x => x.childElementCount ? '' : x.textContent.trim()).filter(t => /\bago\b/i.test(t));
          if (!row.meta.length && a.getAttribute('aria-label')) row.meta = [a.getAttribute('aria-label')];
        }
        rows.set(id, row);
      }
      return [...rows.values()];
    });
  } finally {
    await page.close();
  }
}

export async function collectYouTubeArchive(channelURL, options = {}) {
  const log = options.log || (line => console.log(line));
  const maxItems = Number(options.maxItems) || 5000;
  const id = String(channelURL).match(/channel\/(UC[a-zA-Z0-9_-]{22})/)?.[1];
  if (!id) throw new Error('Need a youtube.com/channel/UC… address (run Auto-Fill or Set up from website first).');
  const chromium = options.chromium || loadChromium();
  if (!chromium) throw new Error('Missing the browser driver. Run:  npm i playwright-core');
  const browser = await launch(chromium, options);
  const ctx = await newContext(browser, options);
  try {
    const byId = new Map();
    for (const tab of ['videos', 'streams']) {
      log(`Reading the channel's ${tab === 'videos' ? 'Videos' : 'Live'} tab…`);
      const rows = await scrollTab(ctx, `https://www.youtube.com/channel/${id}/${tab}`, log, maxItems);
      rows.forEach((r, i) => {
        const vid = r.href.match(/[?&]v=([a-zA-Z0-9_-]{11})/)?.[1];
        if (!vid || !r.title || byId.has(vid)) return;
        const age = r.meta.map(ageDays).find(a => a != null);
        byId.set(vid, { vid, title: r.title, age: age ?? null, tab, pos: i });
      });
      log(`  ${rows.length} on that tab.`);
    }
    // order newest first: by the title's date or the "x ago" age; keep each tab's own order where neither helps
    const items = [...byId.values()].map(v => {
      const published = dateFromTitle(v.title);
      const rank = published ? (Date.now() - Date.parse(published)) / 86400000 : v.age;
      return { ...v, published, rank };
    });
    items.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || (a.tab === b.tab ? a.pos - b.pos : 0));
    const archive = items.map(v => {
      const watch = `https://www.youtube.com/watch?v=${v.vid}`;
      return {
        id: `yt-${v.vid}`,           // same id the app's YouTube feed uses, so newest + archive don't show twice
        title: v.title,
        ...(v.published ? { publishedAt: v.published } : {}),
        streamURL: watch,
        watchURL: watch,
        thumbnailURL: `https://i.ytimg.com/vi/${v.vid}/hqdefault.jpg`
      };
    });
    log(`Found ${archive.length} videos (${archive.filter(a => a.publishedAt).length} with a date in the title).`);
    return { provider: 'youtube', channelID: id, generatedAt: new Date().toISOString(), items: archive };
  } finally {
    await ctx.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// ---------- TelVue full archive ----------
// TelVue has no public feed. Its player site lists every video, 25 at a time (?offset=), and each video's page
// holds its HLS address. Thumbnail names carry the time the video was added (framegrab-<unix time>.jpg).
const TELVUE = 'https://videoplayer.telvue.com';
const decodeEntities = t => String(t || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

export function telvuePlayerKey(u) {
  return String(u || '').match(/videoplayer\.telvue\.com\/player\/([A-Za-z0-9_-]{16,})/)?.[1] || null;
}

// "/dynamicthumb/<base64 json>?sha=…" -> unix time from ".../framegrab-1794333091.jpg"
export function telvueThumbTime(src) {
  const b64 = String(src || '').match(/dynamicthumb\/([A-Za-z0-9_-]+)/)?.[1];
  if (!b64) return null;
  try {
    const txt = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const t = Number(txt.match(/framegrab-(\d{9,11})\./)?.[1]);
    return t > 946684800 && t < 4102444800 ? t : null;   // 2000..2100
  } catch { return null; }
}

export function parseTelVueList(html) {
  const total = Number(html.match(/data-total-available-count="(\d+)"/)?.[1]) || null;
  const items = [];
  for (const block of html.split(/class="list-group-item video-item-container/).slice(1)) {
    const id = block.match(/\/media\/(\d+)/)?.[1];
    if (!id || items.some(x => x.id === id)) continue;
    const title = decodeEntities(block.match(/class="h4 title[^"]*">([^<]*)</)?.[1]);
    const thumb = decodeEntities(block.match(/<img[^>]*class="video-thumbnail"[^>]*src="([^"]+)"/)?.[1] || block.match(/src="(\/dynamicthumb\/[^"]+)"/)?.[1] || '');
    const dur = block.match(/class="duration">\s*(\d+):(\d\d):(\d\d)/);
    items.push({ id, title, thumb, durationSeconds: dur ? (+dur[1]) * 3600 + (+dur[2]) * 60 + (+dur[3]) : null });
  }
  return { total, items };
}

async function telvueGet(url, fetchImpl) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0 (PEGAccess Studio)' } });
  if (!res.ok) throw new Error(`TelVue ${new URL(url).pathname}: HTTP ${res.status}`);
  return res.text();
}

export async function collectTelVueArchive(playerURL, options = {}) {
  const log = options.log || (line => console.log(line));
  const fetchImpl = options.fetch || fetch;
  const base = options._testBase || TELVUE;
  const key = telvuePlayerKey(playerURL);
  if (!key) throw new Error('Need a videoplayer.telvue.com/player/… address.');
  const maxItems = Number(options.maxItems) || 3000;

  // 1. the whole list
  const list = [];
  let total = null;
  for (let offset = 0; offset < maxItems; offset += 25) {
    let html;
    try { html = await telvueGet(`${base}/player/${key}/videos?sort_by=created_at&order_by=desc&offset=${offset}`, fetchImpl); }
    catch (e) { if (offset === 0) throw e; break; }   // TelVue answers past the end of the list with an error
    const page = parseTelVueList(html);
    total = total ?? page.total;
    const fresh = page.items.filter(x => !list.some(y => y.id === x.id));
    list.push(...fresh);
    if (offset === 0) log(total ? `TelVue player ${key}: ${total} videos listed.` : `Reading TelVue player ${key}'s video list…`);
    if (!fresh.length || (total && list.length >= total)) break;
    if (offset % 100 === 75) log(`  ${list.length} listed so far…`);
  }

  // 2. each video's stream address (a few at a time)
  log(`Reading ${list.length} video pages for their stream addresses…`);
  const out = new Array(list.length);
  let next = 0, done = 0, missing = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++, v = list[i];
      try {
        const html = await telvueGet(`${base}/player/${key}/media/${v.id}`, fetchImpl);
        const stream = (html.match(/"file"\s*:\s*"(https:[^"]+?\.m3u8[^"]*)"/) || [])[1]?.replace(/\\\//g, '/');
        if (!stream) { missing++; continue; }
        const t = telvueThumbTime(v.thumb);
        const titleDate = dateFromTitle(v.title);
        out[i] = {
          id: `telvue-${v.id}`,
          title: v.title || 'Broadcast',
          ...(titleDate || t ? { publishedAt: titleDate || new Date(t * 1000).toISOString().replace('.000', '') } : {}),
          ...(v.durationSeconds ? { durationSeconds: v.durationSeconds } : {}),
          streamURL: stream,
          watchURL: `${TELVUE}/player/${key}/media/${v.id}`,
          thumbnailURL: v.thumb ? (v.thumb.startsWith('http') ? v.thumb : `https://connect.telvue.com${v.thumb}`) : `${TELVUE}/favicon.ico`
        };
      } catch { missing++; }
      if (++done % 50 === 0) log(`  ${done} of ${list.length}…`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, list.length || 1) }, worker));
  const items = out.filter(Boolean);
  log(`Found ${items.length} videos${missing ? ` (${missing} had no playable stream and were skipped)` : ''}.`);
  return { provider: 'telvue', playerKey: key, generatedAt: new Date().toISOString(), items };
}

// ---------- Castus and Cablecast full archives (Node versions of Studio's, for the daily refresh job) ----------
// Keep in step with collectCastusArchive / collectCablecastArchive in Studio/studio/04-autofill-castus.js and 06-archives.js.
async function getJSON(url, fetchImpl, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(90000), headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}${new URL(url).pathname}`);
      return await res.json();
    } catch (e) {
      if (attempt >= tries) throw e;
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
}

export async function collectCastusArchive(slug, options = {}) {
  const log = options.log || (line => console.log(line));
  const fetchImpl = options.fetch || fetch;
  const lookup = options._testLookup || 'https://837sc3bew0.execute-api.us-west-2.amazonaws.com/';
  const api = options._testApi || 'https://2kbyogxrg4.execute-api.us-west-2.amazonaws.com/';
  const id = (await getJSON(lookup + encodeURIComponent(slug), fetchImpl))?.user;
  if (!/^[a-f0-9]{24}$/i.test(id || '')) throw new Error(`Castus didn't recognise "${slug}".`);
  const byId = new Map();
  const take = (list, category) => (Array.isArray(list) ? list : []).forEach(v => {
    if (!v || !/^[a-f0-9]{24}$/i.test(v._id || '') || v.transcoded === false || (v.access && v.access !== 'open')) return;
    const prev = byId.get(v._id);
    if (prev) { if (!prev.category && category) prev.category = category; return; }
    const name = String(v.metadata?.filename || '').trim().replace(/\.(mp4|mov|m4v|mxf|ts|mpg|mpeg|avi|mkv)$/i, '');
    const secs = Number(v.metadata?.duration);
    const out = `https://dlttx48mxf9m3.cloudfront.net/outputs/${v._id}/Default`;
    byId.set(v._id, {
      id: v._id, title: name || 'Broadcast', ...(category ? { category } : {}),
      ...((v.original_date || v.date) ? { publishedAt: v.original_date || v.date } : {}),
      ...(secs > 0 ? { durationSeconds: secs } : {}),
      streamURL: `${out}/HLS/out.m3u8`, watchURL: `https://cloud.castus.tv/vod/${slug}/video/${v._id}?page=HOME`, thumbnailURL: `${out}/Thumbnails/out_003.png`
    });
  });
  take(await getJSON(`${api}${id}/home/recent`, fetchImpl));
  const playlists = await getJSON(`${api}${id}/home/playlists`, fetchImpl).catch(() => []);
  for (const pl of Array.isArray(playlists) ? playlists : []) {
    if (!pl?.name) continue;
    const d = await getJSON(`${api}${id}/playlist/${encodeURIComponent(pl.name)}`, fetchImpl).catch(() => null);
    take(Array.isArray(d) ? d : d?.videos, pl.name);
  }
  const items = [...byId.values()].sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
  log(`Castus ${slug}: ${items.length} videos.`);
  return { provider: 'castus', items };
}

export async function collectCablecastArchive(origin, options = {}) {
  const log = options.log || (line => console.log(line));
  const fetchImpl = options.fetch || fetch;
  const api = `${origin}/cablecastapi/v1/`;
  const cats = await getJSON(api + 'categories', fetchImpl).catch(() => ({ categories: [] }));
  const catName = new Map((cats.categories || []).map(c => [c.id, c.name]));
  // offset paging is broken past page 1 on real Cablecast servers: all videos in one request, then shows by id
  const vd = await getJSON(api + 'vods?page_size=10000&offset=0', fetchImpl);
  const vodByShow = new Map();
  for (const v of vd.vods || []) if (v && v.url && v.show && v.isWatchable !== false && !v.disabled && !vodByShow.has(v.show)) vodByShow.set(v.show, v);
  const ids = [...vodByShow.keys()], items = [];
  for (let k = 0; k < ids.length; k += 80) {
    const d = await getJSON(`${api}shows?${ids.slice(k, k + 80).map(id => `ids=${id}`).join('&')}&include=thumbnail&page_size=100`, fetchImpl);
    for (const sh of d.shows || []) {
      const v = vodByShow.get(sh.id);
      if (!v) continue;
      items.push({
        id: `cablecast-${sh.id}`, title: String(sh.cgTitle || sh.title || 'Broadcast').trim(),
        ...(catName.get(sh.category) ? { category: catName.get(sh.category) } : {}),
        ...(sh.eventDate ? { publishedAt: sh.eventDate } : {}),
        ...(v.length > 0 ? { durationSeconds: v.length } : {}),
        streamURL: v.url, watchURL: `${origin}/internetchannel/show/${sh.id}`, thumbnailURL: sh.thumbnailImage?.url || `${origin}/favicon.ico`
      });
    }
  }
  items.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  log(`Cablecast ${origin}: ${items.length} videos.`);
  return { provider: 'cablecast', items };
}

// Viebit (<town>.viebit.com): the public listing /vb/public/vod pages 50 at a time (no CORS: desktop app and daily
// job only). Streams play from vbfast-vod.viebit.com/otfp/<tenant>/<id>/<file>,master.m3u8; the player swaps /otfp/
// for /otfpvv/<token>/<random>/ with a short-lived token from /vb/public/vod/vod-check-in, which the app fetches at
// play time, so the stable /otfp/ address is what the list stores. Folders become categories.
export function viebitStreamURL(tenant, v) {
  const file = String(v.filename || '').replace(/\.[a-z0-9]+$/i, '');
  if (!tenant || !v.id || !file) return '';
  return `https://vbfast-vod.viebit.com/otfp/${tenant}/${v.id}/${encodeURIComponent(file)},master.m3u8?fmp4=1`;
}

export async function collectViebitArchive(siteURL, options = {}) {
  const log = options.log || (line => console.log(line));
  const fetchImpl = options.fetch || fetch;
  const origin = new URL(siteURL).origin;
  const tenant = new URL(siteURL).hostname.split('.')[0].toLowerCase();
  const list = async (folder = '') => {
    const out = [];
    for (let p = 1; p <= 400; p++) {
      const d = await getJSON(`${origin}/vb/public/vod?${folder ? `folder=${encodeURIComponent(folder)}&` : ""}s=created_date&d=desc&p=${p}&l=50`, fetchImpl);
      const rows = Array.isArray(d.result) ? d.result : [];
      out.push(...rows);
      if (rows.length < 50 || out.length >= (d.filtered || 0)) break;
    }
    return out;
  };
  const all = await list();
  log(`Viebit ${tenant}: ${all.length} videos; reading folders for categories…`);
  const category = new Map();
  const folders = (await getJSON(`${origin}/vb/public/folders`, fetchImpl).catch(() => ({}))).folders || [];
  for (const f of folders) {
    if (!f?.id || !f.name) continue;
    for (const v of await list(f.id).catch(() => [])) if (!category.has(v.id)) category.set(v.id, String(f.name).trim());
  }
  const items = [];
  const seen = new Set();
  for (const v of all) {
    const streamURL = viebitStreamURL(tenant, v);
    if (!streamURL || seen.has(v.id)) continue;
    seen.add(v.id);
    const [h, m, sec] = String(v.length || '').split(':').map(Number);
    const dur = [h, m, sec].every(Number.isFinite) ? h * 3600 + m * 60 + sec : 0;
    items.push({
      id: `viebit-${v.id}`, title: String(v.title || 'Meeting').trim(),
      ...(category.get(v.id) ? { category: category.get(v.id) } : {}),
      ...(v.created_date ? { publishedAt: new Date(v.created_date * 1000).toISOString() } : {}),
      ...(dur > 0 ? { durationSeconds: dur } : {}),
      streamURL, watchURL: `${origin}/watch?hash=${encodeURIComponent(v.id)}`,
      thumbnailURL: /^https:/.test(v.poster || '') ? v.poster : `${origin}/favicon.ico`
    });
  }
  log(`Viebit ${tenant}: ${items.length} videos (${category.size} filed under ${folders.length} folders).`);
  return { provider: 'viebit', items };
}

// ---------- calendars ----------
// calendar.google.com/calendar/embed?src=<id>[&src=<id>…] -> each calendar's public iCal address
export function googleCalendarICS(embedURL) {
  try {
    return new URL(embedURL).searchParams.getAll('src').filter(id => /^[\w.%+-]+@[\w.-]+$|^[\w.%+-]+$/.test(id))
      .map(id => `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics`);
  } catch { return []; }
}

// CivicPlus sites (Calendar.aspx, AgendaCenter) list one iCal feed per calendar category at /iCalendar.aspx. Meetings
// are what the app's calendar is for, so meeting categories come first; at most 3.
export function pickCivicPlusCategories(html) {
  const cats = [];
  for (const m of String(html).matchAll(/catID=(\d+)&(?:amp;)?feed=calendar["'][^>]*>([^<]{1,80})</gi)) {
    const name = m[2].replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (name && !cats.some(c => c.id === m[1])) cats.push({ id: m[1], name });
  }
  const score = n => /fire|library|police|parks|recreation|public works|holiday|canasta|club|kitchen|\b20\d\d\b/i.test(n) ? 0
    : /^(town|city)\b.*meeting|^main calendar$|^(public )?meetings?$/i.test(n) ? 4
    : /select|council|planning|zoning|\bzba\b|school board/i.test(n) ? 3
    : /meeting|board|committee|commission/i.test(n) ? 2 : /^(town|city|main)\b/i.test(n) ? 1 : 0;
  return cats.filter(c => score(c.name) > 0).sort((a, b) => score(b.name) - score(a.name)).slice(0, 3);
}

export async function civicPlusCalendars(origin, fetchImpl = fetch) {
  const res = await fetchImpl(`${origin}/iCalendar.aspx`, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0 PEGAccess Studio' } });
  if (!res.ok) return [];
  return pickCivicPlusCategories(await res.text())
    .map(c => ({ type: 'ical', url: `${origin}/common/modules/iCalendar/iCalendar.aspx?catID=${c.id}&feed=calendar`, label: c.name }));
}

// ---------- main ----------
async function launch(chromium, { headed = false, executablePath } = {}) {
  const headless = !headed;
  if (executablePath) return chromium.launch({ executablePath, headless });
  const errors = [];
  // installed Chrome, then Edge (always present on Windows), then a Playwright-installed Chromium
  for (const opts of [{ channel: 'chrome' }, { channel: 'msedge' }, {}]) {
    try { return await chromium.launch({ ...opts, headless }); } catch (e) { errors.push(e.message.split('\n')[0]); }
  }
  throw new Error(errors.join(' / '));
}

// ---------- one page ----------
async function processPage(browser, pageUrl, options, log, WAIT_MS, quiet = false) {
  log(`\n=== ${pageUrl}`);
  if (!options.ignoreRobots && !(await robotsAllows(pageUrl))) {
    log('  Skipped: this site\'s robots.txt asks automated tools not to load this page.');
    log('  If the station owner has said it is fine, re-run with --i-have-permission.');
    log('  Otherwise open the page yourself, press play, and copy the .m3u8 from the browser\'s Network tab.');
    return { source: pageUrl, skipped: 'robots.txt' };
  }

  const d = await discover(browser, pageUrl, WAIT_MS, Boolean(options.headed), options);
  if (!d.loaded) log(`  Page did not load cleanly: ${d.error}`);
  const probed = [];
  for (const f of d.found) probed.push({ ...(await probe(f.url, pageUrl)), via: f.via });

  // a variant of a master we also found is the same stream, not a second one
  const renditionOf = new Map();
  for (const p of probed) if (p.ok && p.kind === 'master') for (const v of p.variants) renditionOf.set(v.url, p.url);
  for (const p of probed) p.rendition = renditionOf.get(p.url) || null;

  const usable = probed.filter(p => p.ok && !p.rendition && p.live !== false);
  usable.sort((a, b) => (b.kind === 'master') - (a.kind === 'master'));
  const host = new URL(pageUrl).hostname.replace(/^www\./, '');
  const channels = usable.map((p, i) => ({
    id: `ch-${i + 1}`,
    name: (d.title || host).replace(/\s+/g, ' ').trim().slice(0, 40) || 'Live',
    shortLabel: 'LIVE',
    subtitle: `${host} live`,
    hlsURL: p.url,
    ...(p.needsHeaders ? { requestHeaders: { Referer: pageUrl, Origin: new URL(pageUrl).origin } } : {})
  }));

  if (!probed.length && !quiet) {
    log('  No .m3u8 found. The player may need a click I couldn\'t guess, or the stream may be protected.');
    if (options.appHints) {
      log('  Try: tick "Show the browser window", run again, and press play yourself in the window that opens.');
      log('  If the home page has no player, use the station\'s "Watch Live" (or channel) page address instead.');
    } else log(`  Try:  node find-streams.mjs ${pageUrl} --headed --wait=30   (watch the window; press play yourself)`);
  }
  probed.forEach((p, i) => {
    if (!p.ok) return log(`  ✕ ${p.url}\n      not usable: ${p.note}`);
    const tag = p.rendition ? `one quality level of the playlist above (skip)` : label(p);
    const liveTxt = p.live === true ? 'live' : p.live === false ? 'NOT live (recorded)' : 'live status unknown';
    log(`  ${usable[0] === p ? '★' : '•'} ${p.url}\n      ${tag}; ${liveTxt}; request headers needed: ${p.needsHeaders ? 'YES (added to the output)' : 'no'}; found via ${p.via}`);
  });
  if (d.hints.length && !quiet) {
    log('  Other platform links on the page (paste into the Studio\'s Auto-Fill box for on-demand video/calendar):');
    d.hints.forEach(h => log(`    - ${h}`));
  }
  if (options.debug) log(`  Hosts contacted: ${d.hosts.join(', ')}`);
  return { source: pageUrl, title: d.title, channels, candidates: probed, platformHints: d.hints,
    links: d.links, calendars: d.calendars, castusApis: d.castusApis, youtubeId: d.youtubeId, finalUrl: d.finalUrl };
}

const label = r => r.kind === 'master'
  ? `MASTER playlist, ${r.variants.length} quality level${r.variants.length === 1 ? '' : 's'}${r.variants.some(v => v.resolution) ? ` (${r.variants.map(v => v.resolution.split('x')[1] + 'p').filter(Boolean).join(', ')})` : ''}`
  : r.kind === 'media' ? 'single-quality (media) playlist' : 'playlist';

/**
 * Find live streams on each page. Returns { generatedAt, results } (the same shape the CLI writes to --out).
 * options: wait (seconds), site (scan the whole site from the home page), headed, debug, ignoreRobots, executablePath, log (line printer, default console.log),
 *          chromium (a Playwright chromium object, for callers whose node_modules this file can't see)
 */
export async function findStreams(targets, options = {}) {
  const log = options.log || (line => console.log(line));
  const WAIT_MS = Math.max(3, Number(options.wait ?? 12)) * 1000;
  const chromium = options.chromium || loadChromium();
  if (!chromium) throw new Error('Missing the browser driver. Run:  npm i playwright-core');
  let browser;
  try { browser = await launch(chromium, options); }
  catch (e) { throw new Error(`Could not start a browser: ${e.message}\nInstall Google Chrome, or run:  npx playwright-core install chromium`); }

  const results = [];
  try {
    for (const target of targets) {
      const pageUrl = /^https?:\/\//i.test(target) ? target : `https://${target}`;
      if (options.site && !options.headed) results.push(await scanSite(browser, pageUrl, options, log, WAIT_MS));
      else results.push(await processPage(browser, pageUrl, options, log, WAIT_MS));
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return { generatedAt: new Date().toISOString(), results };
}

// ---------- command line ----------
async function cli() {
  const argv = process.argv.slice(2);
  const flag = n => argv.includes(`--${n}`);
  const opt = (n, d) => { const a = argv.find(x => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
  const targets = argv.filter(a => !a.startsWith('--'));
  const OUT = opt('out', 'streams.json');
  if (!targets.length || flag('help')) {
    console.log('Usage: node find-streams.mjs <page-url> [more urls] [--wait=12] [--out=streams.json] [--site] [--archive] [--headed] [--debug] [--i-have-permission]');
    process.exit(targets.length ? 0 : 1);
  }
  if (flag('archive')) {
    const file = opt('out', 'archive.json');
    try {
      const a = await collectYouTubeArchive(targets[0], { headed: flag('headed') });
      fs.writeFileSync(file, JSON.stringify(a.items, null, 1));
      console.log(`Wrote ${file}: ${a.items.length} videos.`);
    } catch (e) { console.error(e.message); process.exit(1); }
    return;
  }
  let out;
  try {
    out = await findStreams(targets, { wait: opt('wait', 12), headed: flag('headed'), debug: flag('debug'), ignoreRobots: flag('i-have-permission'), site: flag('site') });
  } catch (e) { console.error(e.message); process.exit(1); }
  const { results } = out;
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  const total = results.reduce((n, r) => n + (r.channels?.length || 0), 0);
  console.log(`\nWrote ${OUT} — ${total} channel${total === 1 ? '' : 's'} ready to add to the Studio (the first ★ one per page is the best pick).`);
}

// run the command line only when this file is the script node was started with (not when imported)
const isMain = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) await cli();
