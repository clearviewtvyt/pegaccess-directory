#!/usr/bin/env node
/**
 * refresh-archives.mjs — the daily job in the pegaccess-directory repo (see directory-automation/README.md).
 *
 * For every town in ./stations.json whose full video archive lives in this repo (vods/<id>.json), collect the list
 * again and rewrite the file if it changed:
 *   - TelVue towns (the app reads the list directly: TelVue has no public feed, so this is how new meetings appear)
 *   - Castus, Cablecast and Viebit towns with an archiveFeedURL
 * YouTube archives need a browser and are left to Studio's "Get all videos…" (new YouTube uploads reach the app
 * through YouTube's own feed anyway).
 *
 * Safety: a refresh never shrinks a list by more than 20% (a site redesign that breaks scraping would otherwise wipe
 * a town's archive); such towns are reported and their file is left alone.
 *
 * Run: node refresh-archives.mjs [--dir=.] [--only=<station id>] [--dry-run]
 * Exit code 1 if any town failed or was held back.
 */
import fs from 'node:fs';
import path from 'node:path';
import { collectTelVueArchive, collectCastusArchive, collectCablecastArchive, collectViebitArchive } from './find-streams.mjs';

const argv = process.argv.slice(2);
const opt = (n, d) => { const a = argv.find(x => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const DIR = path.resolve(opt('dir', '.'));
const ONLY = opt('only', '');
const DRY = argv.includes('--dry-run');
const SHRINK_LIMIT = 0.8;

const telvueKey = vp => (vp?.archiveWebURL || '').match(/videoplayer\.telvue\.com\/player\/([A-Za-z0-9_-]{16,})/)?.[1]
  || (vp?.type === 'telvue' && /^[A-Za-z0-9_-]{16,}$/.test(vp.tenantSlug || '') ? vp.tenantSlug : '');
const cablecastOrigin = vp => {
  for (const u of [vp?.recentFeedURL, vp?.archiveWebURL]) {
    try { if (u && /cablecastapi|internetchannel|cablecastpublicsite/i.test(u)) return new URL(u).origin; } catch { /* next */ }
  }
  return '';
};
const viebitOrigin = vp => {
  for (const u of [vp?.recentFeedURL, vp?.archiveWebURL]) {
    try { const x = new URL(u); if (/^[a-z0-9-]+\.viebit\.com$/i.test(x.hostname)) return x.origin; } catch { /* next */ }
  }
  return '';
};
// "https://<owner>.github.io/<repo>/vods/<id>.json" -> "vods/<id>.json" (only files that live in this repo)
const localFile = url => (String(url || '').match(/\.github\.io\/[^/]+\/(vods\/[a-z0-9-]+\.json)$/i) || [])[1] || '';

export function planFor(station) {
  const vp = station.vodProvider || {};
  const archiveURL = vp.type === 'genericJSON' ? vp.recentFeedURL : vp.archiveFeedURL;
  const file = localFile(archiveURL);
  if (!file) return null;
  if (telvueKey(vp)) return { kind: 'telvue', file, collect: o => collectTelVueArchive(`https://videoplayer.telvue.com/player/${telvueKey(vp)}/home`, o) };
  if (vp.type === 'castus' && vp.tenantSlug) return { kind: 'castus', file, collect: o => collectCastusArchive(vp.tenantSlug.toLowerCase(), o) };
  if (vp.type === 'cablecast' && cablecastOrigin(vp)) return { kind: 'cablecast', file, collect: o => collectCablecastArchive(cablecastOrigin(vp), o) };
  const viebit = viebitOrigin(vp);
  if (vp.type === 'viebit' && viebit) return { kind: 'viebit', file, collect: o => collectViebitArchive(viebit, o) };
  return { kind: vp.type || 'unknown', file, skip: vp.type === 'youtube' ? 'YouTube: refresh with Studio\'s "Get all videos…"' : 'no collector for this source' };
}

export async function refresh({ dir = DIR, only = ONLY, dry = DRY, log = console.log, collectOptions = {} } = {}) {
  const directory = JSON.parse(fs.readFileSync(path.join(dir, 'stations.json'), 'utf8'));
  const report = [];
  for (const station of directory.stations || []) {
    if (only && station.id !== only) continue;
    const plan = planFor(station);
    if (!plan) continue;
    const row = { id: station.id, kind: plan.kind, file: plan.file };
    report.push(row);
    if (plan.skip) { row.status = 'skipped'; row.note = plan.skip; continue; }
    const target = path.join(dir, plan.file);
    let before = [];
    try { before = JSON.parse(fs.readFileSync(target, 'utf8')); } catch { /* new file */ }
    try {
      const { items } = await plan.collect({ log: () => {}, ...collectOptions });
      row.before = before.length; row.after = items.length;
      if (!items.length) { row.status = 'held'; row.note = 'collector found no videos; file left alone'; continue; }
      if (before.length && items.length < before.length * SHRINK_LIMIT) {
        row.status = 'held'; row.note = `would shrink ${before.length} -> ${items.length}; file left alone (check the site)`; continue;
      }
      const next = JSON.stringify(items, null, 1) + '\n';
      if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === next) { row.status = 'unchanged'; continue; }
      if (!dry) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, next); }
      row.status = 'updated';
    } catch (e) {
      row.status = 'failed'; row.note = e.message;
    }
  }
  for (const r of report) log(`${r.status.padEnd(9)} ${r.id} (${r.kind}) ${r.before ?? ''}${r.after != null ? ` -> ${r.after}` : ''} ${r.note || ''}`.trim());
  return report;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const report = await refresh();
  const summary = ['## Archive refresh', '', '| Town | Source | Videos | Result |', '|---|---|---|---|',
    ...report.map(r => `| ${r.id} | ${r.kind} | ${r.before ?? ''}${r.after != null ? ` → ${r.after}` : ''} | ${r.status}${r.note ? `: ${r.note}` : ''} |`)].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n\n');
  process.exit(report.some(r => r.status === 'failed' || r.status === 'held') ? 1 : 0);
}
