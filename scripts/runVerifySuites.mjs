/**
 * Sequential runner for all offline TypeScript verification suites under scripts/.
 *
 * Failure policy: continue-on-failure — every offline suite runs so the complete
 * pass/fail breakdown is reported, and the process exits with code 1 if any suite fails.
 *
 * Excludes helper files (e.g., xlsxTestHelper.ts), Firestore Emulator rules tests
 * (run via `npm run test:rules`), and production-build smoke tests
 * (run via `npm run test:production-smoke`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// Suites that require a separate lifecycle (e.g., built dist/ artifacts) are excluded here
const EXCLUDED_VERIFY_SCRIPTS = new Set(['verifyProductionBundleIsolation.ts']);

function resolveLocalTsxBin() {
  const binName = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
  const localBin = path.join(rootDir, 'node_modules', '.bin', binName);
  if (!fs.existsSync(localBin)) {
    throw new Error(
      `Local tsx binary not found at ${localBin}. Run "npm ci" before executing verification suites.`
    );
  }
  return localBin;
}

function extractSummaryLine(output) {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\b(pass|passed|summary|results|failed)\b/i.test(lines[i])) {
      return lines[i];
    }
  }
  return lines[lines.length - 1] || '';
}

function main() {
  const tsxBin = resolveLocalTsxBin();
  const scriptsDir = path.join(rootDir, 'scripts');

  const suites = fs
    .readdirSync(scriptsDir)
    .filter(
      (file) =>
        file.startsWith('verify') &&
        file.endsWith('.ts') &&
        !EXCLUDED_VERIFY_SCRIPTS.has(file)
    )
    .sort();

  if (suites.length === 0) {
    console.error('No offline verification suites found under scripts/verify*.ts.');
    process.exit(1);
  }

  console.log(`Running ${suites.length} offline verification suites sequentially (continue-on-failure)...\n`);

  const results = [];
  const totalStart = Date.now();

  for (const suite of suites) {
    const suitePath = path.join('scripts', suite);
    const startMs = Date.now();
    const res = spawnSync(tsxBin, [suitePath], {
      cwd: rootDir,
      encoding: 'utf8',
      env: process.env
    });
    const elapsedMs = Date.now() - startMs;
    const combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const ok = res.status === 0 && !res.error;
    const summaryLine = extractSummaryLine((res.stdout || '').trim() || combinedOutput);

    results.push({ suite, ok, elapsedMs, status: res.status, summaryLine, combinedOutput, error: res.error });

    if (ok) {
      console.log(`  PASS  ${suitePath} (${elapsedMs}ms) — ${summaryLine}`);
    } else {
      console.error(`  FAIL  ${suitePath} (${elapsedMs}ms, exit=${res.status ?? 'err'})`);
      if (res.error) {
        console.error(`        Spawn error: ${res.error.message}`);
      }
      if (combinedOutput) {
        const indented = combinedOutput
          .split(/\r?\n/)
          .map((line) => `        ${line}`)
          .join('\n');
        console.error(indented);
      }
    }
  }

  const passedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - passedCount;
  const totalSec = ((Date.now() - totalStart) / 1000).toFixed(2);

  console.log(
    `\nVerification Suite Summary: ${passedCount} passed, ${failedCount} failed (total ${results.length} suites in ${totalSec}s).`
  );

  if (failedCount > 0) {
    console.error('Failed suites:');
    for (const r of results.filter((item) => !item.ok)) {
      console.error(`  - scripts/${r.suite}`);
    }
    process.exit(1);
  }
}

main();
