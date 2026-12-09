/**
 * Production Bundle Isolation & Runtime Smoke Test.
 *
 * Prerequisites: `npm run build` must have emitted `dist/client/` and `dist/server/server.cjs`.
 *
 * Verifies against the compiled Express production server (`NODE_ENV=production`):
 *  1. Build outputs are isolated (no `.map` files published under `dist/`).
 *  2. Homepage (`GET /`), built JS/CSS assets, PWA manifest, and service worker return 200.
 *  3. Client-side SPA fallback routes return 200 with `index.html`.
 *  4. `/api/health` returns 200 JSON, unauthenticated `/api/parse-statement` returns 401,
 *     and unknown `/api/*` routes return 404 JSON.
 *  5. Backend server bundles (`/server.cjs`, `/server/server.cjs`, `/dist/server/server.cjs`),
 *     source maps (`*.map`), and path-traversal probes all return 404 (never server code or SPA HTML).
 *
 * Run with: npm run test:production-smoke
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ChildProcess, spawn } from 'node:child_process';

const ROOT_DIR = process.cwd();
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const CLIENT_DIST_DIR = path.join(DIST_DIR, 'client');
const SERVER_BUNDLE_PATH = path.join(DIST_DIR, 'server', 'server.cjs');

function findMapFiles(dir: string): string[] {
  const found: string[] = [];
  if (!fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findMapFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.map')) {
      found.push(path.relative(ROOT_DIR, full));
    }
  }
  return found;
}

function getEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close(() => reject(new Error('Could not determine ephemeral test port')));
        return;
      }
      const { port } = address;
      probe.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) {
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(killTimer);
        resolve();
      }
    };

    child.once('exit', finish);
    child.once('close', finish);

    const killTimer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited
        }
      }
      finish();
    }, 3_000);

    try {
      child.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

async function waitForServerHealth(baseUrl: string, child: ChildProcess, getStderr: () => string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(
        `Production server exited early with code ${child.exitCode}. stderr:\n${getStderr()}`
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for production server at ${baseUrl}. stderr:\n${getStderr()}`);
}

async function main(): Promise<void> {
  console.log('Running Production Bundle Isolation & Runtime Smoke Test...\n');

  assert.ok(
    fs.existsSync(SERVER_BUNDLE_PATH),
    `Missing ${SERVER_BUNDLE_PATH}. Run "npm run build" before running the production smoke test.`
  );
  assert.ok(
    fs.existsSync(path.join(CLIENT_DIST_DIR, 'index.html')),
    `Missing ${path.join(CLIENT_DIST_DIR, 'index.html')}. Run "npm run build" first.`
  );

  // 1. Confirm zero source maps exist under dist/
  const mapFiles = findMapFiles(DIST_DIR);
  assert.deepEqual(
    mapFiles,
    [],
    `Production dist/ must not contain published source maps, found: ${mapFiles.join(', ')}`
  );
  console.log('  PASS  1. Build output isolation verified (dist/client + dist/server/server.cjs, 0 .map files)');

  // Identify built main JS and CSS bundles
  const assetsDir = path.join(CLIENT_DIST_DIR, 'assets');
  const assetFiles = fs.readdirSync(assetsDir);
  const mainJs = assetFiles.find((f) => /^index-.*\.js$/.test(f));
  const mainCss = assetFiles.find((f) => /^index-.*\.css$/.test(f));
  assert.ok(mainJs && mainCss, 'Expected built index-*.js and index-*.css assets in dist/client/assets');

  const port = await getEphemeralPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderrOutput = '';

  const child = spawn(process.execPath, [SERVER_BUNDLE_PATH], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrOutput += chunk.toString('utf8');
  });

  const handleTerminationSignal = () => {
    void stopChildProcess(child).finally(() => process.exit(1));
  };
  process.once('SIGINT', handleTerminationSignal);
  process.once('SIGTERM', handleTerminationSignal);

  try {
    await waitForServerHealth(baseUrl, child, () => stderrOutput);
    console.log(`  PASS  2. Production server booted cleanly on 127.0.0.1:${port} (NODE_ENV=production)`);

    // 3. Homepage
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200, `Expected 200 on GET /, got ${homeRes.status}`);
    const homeHtml = await homeRes.text();
    assert.ok(homeHtml.includes('<div id="root"></div>'), 'Homepage must serve SPA HTML');
    console.log('  PASS  3. Homepage (GET /) returns 200 HTML');

    // 4. Frontend static assets
    for (const assetPath of [
      `/assets/${mainJs}`,
      `/assets/${mainCss}`,
      '/manifest.webmanifest',
      '/sw.js'
    ]) {
      const assetRes = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(assetRes.status, 200, `Expected 200 for ${assetPath}, got ${assetRes.status}`);
    }
    console.log(`  PASS  4. Built frontend static assets return 200 (/assets/${mainJs}, /assets/${mainCss}, manifest, sw.js)`);

    // 5. SPA fallback route
    const spaRes = await fetch(`${baseUrl}/transactions/review`);
    assert.equal(spaRes.status, 200, `Expected 200 on SPA fallback route, got ${spaRes.status}`);
    const spaHtml = await spaRes.text();
    assert.ok(spaHtml.includes('<div id="root"></div>'), 'SPA fallback must return index.html');
    console.log('  PASS  5. SPA fallback route (GET /transactions/review) returns 200 index.html');

    // 6. API routes (/api/health, unauthenticated /api/parse-statement, unknown /api/*)
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { status?: string };
    assert.equal(healthJson.status, 'ok');

    const unauthParseRes = await fetch(`${baseUrl}/api/parse-statement`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extractedText: 'smoke test' })
    });
    assert.equal(unauthParseRes.status, 401, 'Unauthenticated /api/parse-statement must return 401');

    const unknownApiRes = await fetch(`${baseUrl}/api/nonexistent-endpoint`);
    assert.equal(unknownApiRes.status, 404, 'Unknown /api/* route must return 404');
    const unknownApiJson = (await unknownApiRes.json()) as { success?: boolean };
    assert.equal(unknownApiJson.success, false);
    console.log('  PASS  6. API endpoints verified (/api/health -> 200, unauth /api/parse-statement -> 401, unknown /api/* -> 404 JSON)');

    // 7. Backend bundles, source maps, and traversal paths must return 404
    const forbiddenPaths = [
      '/server.cjs',
      '/server.cjs.map',
      '/server/server.cjs',
      '/server/server.cjs.map',
      '/dist/server/server.cjs',
      '/dist/server/server.cjs.map',
      '/server',
      '/server/apiApp.ts',
      `/assets/${mainJs}.map`,
      `/assets/${mainCss}.map`,
      '/index.js.map',
      '/../server/server.cjs',
      '/%2e%2e/server/server.cjs'
    ];

    for (const forbidden of forbiddenPaths) {
      const res = await fetch(`${baseUrl}${forbidden}`);
      const body = await res.text();
      assert.equal(res.status, 404, `Expected 404 for ${forbidden}, got ${res.status}`);
      assert.ok(!body.includes('createApiApp'), `Response for ${forbidden} must never leak backend code`);
      assert.ok(!body.includes('<div id="root">'), `Response for ${forbidden} must return 404, not SPA index.html`);
    }
    console.log(`  PASS  7. All ${forbiddenPaths.length} backend bundle, source-map, and traversal probes returned 404`);

    console.log('\nPASS: Production Bundle Isolation & Runtime Smoke Test passed (7/7 checks).');
  } finally {
    process.off('SIGINT', handleTerminationSignal);
    process.off('SIGTERM', handleTerminationSignal);
    await stopChildProcess(child);
  }
}

main().catch((err) => {
  console.error('FAIL: Production Bundle Isolation & Runtime Smoke Test failed:', err);
  process.exit(1);
});
