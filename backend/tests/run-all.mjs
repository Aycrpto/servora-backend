// Runs the suites one after another (they share ports) and summarises.
//   npm test            every suite
//   npm run test:ui     only the suites that need no database
// Database suites exit with code 2 when there is no Neon test branch
// configured; that is reported as SKIPPED, never as passed.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = ['ui-dropdowns.test.mjs', 'pwa.test.mjs'];
const DB = ['sweep.test.mjs', 'signup-gate.test.mjs', 'area.test.mjs', 'kyc-storage.test.mjs', 'retention.test.mjs', 'password-reset.test.mjs'];
const suites = process.argv.includes('--ui') ? UI : [...UI, ...DB];

const results = [];
for (const s of suites) {
  console.log(`\n████ ${s}`);
  const t0 = Date.now();
  const code = await new Promise((r) => spawn(process.execPath, [path.join(HERE, s)], { stdio: 'inherit' }).on('exit', r));
  results.push({ s, code, secs: Math.round((Date.now() - t0) / 1000) });
}
console.log('\n──────── summary');
for (const { s, code, secs } of results) console.log(`${code === 0 ? 'PASS   ' : code === 2 ? 'SKIPPED' : 'FAIL   '} ${s} (${secs}s)${code === 2 ? '  (no test database, or port busy)' : ''}`);
process.exit(results.some((r) => r.code === 1 || r.code > 2) ? 1 : results.some((r) => r.code === 2) ? 2 : 0);
