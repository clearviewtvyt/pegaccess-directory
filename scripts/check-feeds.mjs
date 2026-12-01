#!/usr/bin/env node
/**
 * check-feeds.mjs — daily feed health check for every town in ./stations.json (runs in the pegaccess-directory job).
 *
 * Checks each live channel (must answer with an HLS playlist) and each town's on-demand feed (must answer and contain
 * videos). Writes a table to the job summary and exits 1 if anything is broken, so GitHub emails the repo owner.
 *
 * Run: node check-feeds.mjs [--dir=.]
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const DIR = path.resolve((argv.find(a => a.startsWith('--dir=')) || '--dir=.').slice(6));

async function get(url, headers = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'PEGAccess feed check', ...headers }, signal: AbortSignal.timeout(45000) });
      return { status: res.status, text: await res.text() };
    } catch (e) {
      if (attempt === 2) return { status: 0, text: '', error: e.cause?.code || e.message };
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

// how many videos a feed answer holds, per provider format (null = can't tell)
export function countVideos(type, text) {
  if (/^(youtube|vimeo|viebit)$/.test(type) && !/^\s*\{/.test(text)) return (text.match(/<entry>|<item>/g) || []).length;
  try {
    const d = JSON.parse(text);
    if (Array.isArray(d)) return d.length;
    if (Array.isArray(d.shows)) return Array.isArray(d.vods) ? d.vods.length : 0;   // Cablecast needs include=vod
    if (Array.isArray(d.value)) return d.value.length;
    if (Array.isArray(d.result)) return d.result.length;   // Viebit's /vb/public/vod listing
    return null;
  } catch { return null; }
}

export async function checkStation(st) {
  const rows = [];
  for (const ch of st.liveChannels || []) {
    const r = await get(ch.hlsURL, ch.requestHeaders || {});
    rows.push({ what: `Live: ${ch.name}`, ok: r.status === 200 && r.text.includes('#EXTM3U'), detail: r.error || (r.status === 200 && !r.text.includes('#EXTM3U') ? 'not an HLS playlist' : `HTTP ${r.status}`) });
  }
  const vp = st.vodProvider || {};
  if (vp.type && !/^(none|sampleDemo)$/.test(vp.type)) {
    if (!vp.recentFeedURL) rows.push({ what: `On demand (${vp.type})`, ok: false, detail: vp.type === 'telvue' ? 'no list yet: run "Get all videos…" in Studio' : 'no feed address' });
    else {
      const r = await get(vp.recentFeedURL, vp.requestHeaders || {});
      const n = r.status === 200 ? countVideos(vp.type, r.text) : null;
      rows.push({ what: `On demand (${vp.type})`, ok: r.status === 200 && n !== 0, detail: r.error || (r.status !== 200 ? `HTTP ${r.status}` : n === null ? 'answers' : `${n} videos`) });
    }
    if (vp.archiveFeedURL) {
      const r = await get(vp.archiveFeedURL);
      let n = null; try { n = JSON.parse(r.text).length; } catch { /* not JSON */ }
      rows.push({ what: 'Full archive', ok: r.status === 200 && n > 0, detail: r.error || (r.status !== 200 ? `HTTP ${r.status}` : `${n ?? 'unreadable'} videos`) });
    }
  }
  return rows;
}

const runAsScript = (() => { try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname); } catch { return false; } })();
if (runAsScript) {
  const directory = JSON.parse(fs.readFileSync(path.join(DIR, 'stations.json'), 'utf8'));
  const lines = ['## Feed health', '', '| Town | Feed | Result |', '|---|---|---|'];
  let broken = 0;
  for (const st of directory.stations || []) {
    for (const r of await checkStation(st)) {
      if (!r.ok) broken++;
      lines.push(`| ${st.municipality || st.id} | ${r.what} | ${r.ok ? '✅' : '❌'} ${r.detail} |`);
      console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${st.id} ${r.what}: ${r.detail}`);
    }
  }
  lines.push('', broken ? `**${broken} broken feed${broken === 1 ? '' : 's'}.**` : 'All feeds answered.');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  process.exit(broken ? 1 : 0);
}
