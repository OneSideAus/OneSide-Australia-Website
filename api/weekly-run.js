// api/weekly-run.js
// OneSide Australia — Weekly updates run
//
// Started by Vercel cron every Monday at 8am Melbourne time (vercel.json:
// Sunday 21:00 UTC, which is 8am AEDT, 7am AEST). Runs every region agent in
// parallel (api/scan.js), then the digest (api/digest.js), which saves state,
// records the run in _run-history.json and sends the weekly email.
//
//   Weekly:    mode "changes": a region only searches if a watched page
//              changed or a news headline appeared that no earlier run has seen.
//   Quarterly: mode "full" on the first Monday of January, April, July and
//              October (Melbourne date): every region searches regardless.
//
// Manual use (needs the scan secret in the x-scan-secret header):
//   /api/weekly-run?mode=full     run now with every region searching
//   /api/weekly-run?mode=changes  run now as a normal weekly run
//   /api/weekly-run?mode=check    only report which watched pages load: no
//                                 Claude, no email, nothing saved
//   /api/weekly-run?backup=1      the Monday afternoon safety net
//                                 (.github/workflows/weekly-run-backup.yml):
//                                 runs only if no run is in _run-history.json
//                                 from the last 48 hours, i.e. if the Vercel
//                                 cron run didn't happen or didn't finish.

import { REGION_KEYS } from './_lib/regions.js';
import { runRegionScan } from './scan.js';
import { runDigest, RUN_HISTORY_FILE } from './digest.js';
import { readRepoFile } from './_lib/github.js';

// Region scans have a 280s budget each and run in parallel; the digest needs up to a minute more.
export const config = { maxDuration: 800 };

const QUARTER_MONTHS = [1, 4, 7, 10];
// 48 hours, not 20: GitHub can start the Monday backup many hours late (on
// 15 Dec 2026 it started 15 hours late, 20.4 hours after the Vercel run, and
// sent a second digest). A run in the last two days means this week is done.
const BACKUP_WINDOW_HOURS = 48;

// The most recent recorded run, if it started within the backup window.
async function recentRun() {
  const file = await readRepoFile(RUN_HISTORY_FILE);
  if (!file) return null;
  let runs = [];
  try { runs = JSON.parse(file.text); } catch { return null; }
  const latest = Array.isArray(runs) ? runs[0] : null;
  if (!latest?.startedAt) return null;
  const ageHours = (Date.now() - new Date(latest.startedAt).getTime()) / 3600000;
  return ageHours < BACKUP_WINDOW_HOURS ? latest : null;
}

function melbourneDate(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Melbourne', year: 'numeric', month: 'numeric', day: 'numeric'
  }).formatToParts(date).map(p => [p.type, p.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

// First Monday of a quarter month. The run happens on Mondays, so day 1-7 is the first Monday.
export function isQuarterlyFullRun(date = new Date()) {
  const { month, day } = melbourneDate(date);
  return QUARTER_MONTHS.includes(month) && day <= 7;
}

function authorised(req) {
  // Vercel cron sends "Authorization: Bearer <CRON_SECRET>" when CRON_SECRET is set on the project.
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization === `Bearer ${cronSecret}`) return 'vercel-cron';
  const scanSecret = req.headers['x-scan-secret'];
  if (process.env.SCAN_SECRET && scanSecret === process.env.SCAN_SECRET) return 'manual';
  return null;
}

export default async function handler(req, res) {
  // On preview deployments (never production), check mode is open: it only reads public pages.
  const previewCheck = process.env.VERCEL_ENV === 'preview' && req.query.mode === 'check';
  let trigger = authorised(req) || (previewCheck ? 'preview-check' : null);
  if (!trigger) return res.status(401).json({ error: 'Unauthorized' });

  // Safety net: only run if this week's run hasn't already happened.
  if (req.query.backup === '1') {
    const done = await recentRun();
    if (done) {
      console.log(`Backup check: run of ${done.startedAt} (${done.trigger}) already recorded, nothing to do`);
      return res.status(200).json({ backup: 'not needed', lastRun: { startedAt: done.startedAt, trigger: done.trigger, emailSent: done.emailSent } });
    }
    console.warn('Backup check: no run recorded in the last 48 hours, running now');
    trigger = 'github-backup';
  }

  const startedAt = new Date().toISOString();
  const requested = String(req.query.mode || '');
  const mode = ['changes', 'full', 'check'].includes(requested)
    ? requested
    : (isQuarterlyFullRun() ? 'full' : 'changes');
  const since = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.since || '')) ? req.query.since : undefined;
  console.log(`Weekly run starting: ${mode} mode, triggered by ${trigger}`);

  // One failing region must never stop the others or the email.
  const results = await Promise.all(REGION_KEYS.map(async (key) => {
    try {
      return await runRegionScan(key, { since, mode });
    } catch (e) {
      console.error(`[${key}] Scan crashed:`, e.message);
      return { region: key, error: `The scan crashed: ${e.message}`, updates: [], dropped: [] };
    }
  }));

  if (mode === 'check') {
    const pages = results.flatMap(r => (r.pages || []).map(p => ({ region: r.region, ...p })));
    return res.status(200).json({
      mode,
      loaded: pages.filter(p => p.loaded).length,
      failed: pages.filter(p => !p.loaded).length,
      pages
    });
  }

  const summary = await runDigest(results, { mode, trigger, startedAt });
  console.log(`Weekly run finished: email ${summary.emailSent ? 'sent' : 'FAILED'}, ${summary.newUpdates} new update(s)`);
  return res.status(summary.emailSent ? 200 : 500).json({ mode, trigger, ...summary });
}
