/**
 * Dry-run: print every campaign data-fix count in one place.
 * Each child script lists only. Nothing is changed.
 *
 *   node scripts/listCampaignDataFixes.js
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const scripts = [
  'listMissingStripePayments.js',
  'listOutdatedSubscriptions.js',
  'listJoinedLeads.js',
  'listPastCampaignClickers.js',
  'listPastPaymentCredit.js',
];

function run(name) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(dir, name)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => {
      if (code) reject(new Error(err.trim() || `${name} failed`));
      else resolve({ name, result: JSON.parse(out.trim()) });
    });
  });
}

const results = {};
for (const name of scripts) {
  const row = await run(name);
  results[name.replace(/\.js$/, '')] = row.result;
}
console.log(JSON.stringify({ dry_run: true, changed: 0, results }, null, 2));
