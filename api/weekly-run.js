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

import { REGION_KEYS } from './_lib/regions.js';
import { runRegionScan } from './scan.js';
import { runDigest } from './digest.js';

// Region scans have a 280s budget each and run in parallel; the digest needs up to a minute more.
export const config = { maxDuration: 800 };

const QUARTER_MONTHS = [1, 4, 7, 10];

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
  const trigger = authorised(req) || (previewCheck ? 'preview-check' : null);
  if (!trigger) return res.status(401).json({ error: 'Unauthorized' });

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
