import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApiApp, StatementGeminiClient } from '../server/apiApp';
import {
  createFirebaseTokenVerifier,
  resolveServerFirebaseProjectId
} from '../server/firebaseTokenVerifier';

const TEST_PROJECT_ID = 'wealthhabitsapp';
const TEST_KID = 'test-key-rs256-1';
const ALLOWED_ORIGIN = 'https://wealthhabitsapp.web.app';
const EVIL_ORIGIN = 'https://evil-attacker.example';

const { privateKey: rsaPrivateKey, publicKey: rsaPublicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048
});
const { privateKey: wrongRsaPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048
});

const PUBLIC_KEY_PEM = rsaPublicKey.export({ type: 'spki', format: 'pem' }).toString();

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signTestFirebaseJwt(
  payloadOverrides: Record<string, unknown> = {},
  options: {
    headerOverrides?: Record<string, unknown>;
    signingKey?: crypto.KeyObject;
    nowSec?: number;
  } = {}
): string {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: TEST_KID,
    ...(options.headerOverrides ?? {})
  };
  const payload = {
    iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    aud: TEST_PROJECT_ID,
    auth_time: nowSec - 60,
    user_id: 'uid_standard_user_001',
    sub: 'uid_standard_user_001',
    iat: nowSec - 30,
    exp: nowSec + 3600,
    email: 'ada@wealthhabits.app',
    email_verified: true,
    firebase: {
      sign_in_provider: 'google.com'
    },
    ...payloadOverrides
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput, 'ascii');
  signer.end();
  const sig = signer.sign(options.signingKey ?? rsaPrivateKey);

  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function makeValidPdfBase64(extraBytes = 64): string {
  const header = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'ascii');
  const padding = Buffer.alloc(extraBytes, 0x20);
  return Buffer.concat([header, padding]).toString('base64');
}

function makeValidPngBase64(): string {
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e
  ]);
  return pngHeader.toString('base64');
}

function makeValidJpegBase64(): string {
  const jpg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
    Buffer.alloc(40, 0x11)
  ]);
  return jpg.toString('base64');
}

function makeValidWebpBase64(): string {
  const webp = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.alloc(32, 0x22)
  ]);
  return webp.toString('base64');
}

const VALID_EXTRACTED_TEXT =
  'GTBank Account Statement for 0123456789\n2026-01-12 POS PURCHASE SHOPRITE LEKKI 14500.00 DEBIT\n2026-01-13 SALARY CREDIT ACME LTD 350000.00 CREDIT';

interface TestServerHarness {
  baseUrl: string;
  close: () => Promise<void>;
  getGeminiCallCount: () => number;
  resetGeminiCallCount: () => void;
  setGeminiBehavior: (
    fn: StatementGeminiClient['generateStatementJson']
  ) => void;
  logs: string[];
}

async function startTestServer(config: {
  allowAnonymous?: boolean;
  rateLimits?: {
    windowMs?: number;
    ipMax?: number;
    userMax?: number;
    anonMax?: number;
    maxConcurrentPerUser?: number;
  };
  apiKeys?: string[];
  nowMs?: () => number;
} = {}): Promise<TestServerHarness> {
  let geminiCallCount = 0;
  const logs: string[] = [];

  let geminiHandler: StatementGeminiClient['generateStatementJson'] = async () => ({
    text: JSON.stringify({
      bankName: 'GTBank',
      accountIdentifier: '6789',
      transactions: [
        {
          date: '2026-01-12',
          narration: 'POS PURCHASE SHOPRITE LEKKI',
          amount: 14500,
          type: 'DEBIT',
          bankName: 'GTBank',
          transactionRef: 'REF123456'
        },
        {
          date: '2026-01-12',
          narration: 'OWealth Withdrawal (Transaction Payment)',
          amount: 14500,
          type: 'CREDIT',
          bankName: 'OPay'
        }
      ]
    })
  });

  const verifier = createFirebaseTokenVerifier({
    projectId: TEST_PROJECT_ID,
    allowAnonymous: config.allowAnonymous ?? true,
    fetchPublicCerts: async () => ({
      certs: { [TEST_KID]: PUBLIC_KEY_PEM },
      maxAgeSec: 3600
    }),
    nowMs: config.nowMs
  });

  const app = createApiApp({
    tokenVerifier: verifier,
    getGeminiKeys: () => config.apiKeys ?? ['test-server-only-gemini-key'],
    geminiClient: {
      generateStatementJson: async (params) => {
        geminiCallCount++;
        return geminiHandler(params);
      }
    },
    allowedOrigins: [ALLOWED_ORIGIN],
    env: { NODE_ENV: 'production' },
    nowMs: config.nowMs,
    rateLimits: config.rateLimits ?? {
      windowMs: 60_000,
      ipMax: 100,
      userMax: 50,
      anonMax: 50,
      maxConcurrentPerUser: 2
    },
    logWarn: (msg) => logs.push(msg)
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    getGeminiCallCount: () => geminiCallCount,
    resetGeminiCallCount: () => {
      geminiCallCount = 0;
    },
    setGeminiBehavior: (fn) => {
      geminiHandler = fn;
    },
    logs
  };
}

async function runTests() {
  let passed = 0;
  const runCase = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  };

  // =========================================================================
  // Test 1: Missing auth token (including spoofed body UID) cannot invoke Gemini
  // =========================================================================
  await runCase(
    '1. Missing Authorization token is rejected (401) even with spoofed body UID, and Gemini is never invoked',
    async () => {
      const srv = await startTestServer();
      try {
        const res = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uid: 'victim_uid_123',
            userId: 'victim_uid_123',
            extractedText: VALID_EXTRACTED_TEXT,
            fileName: 'statement.pdf'
          })
        });
        assert.equal(res.status, 401);
        assert.ok(res.headers.get('www-authenticate')?.includes('Bearer'));
        assert.equal(res.headers.get('cache-control')?.includes('no-store'), true);
        const body = (await res.json()) as { success: boolean; error: string };
        assert.equal(body.success, false);
        assert.ok(body.error.toLowerCase().includes('sign in'));
        assert.equal(srv.getGeminiCallCount(), 0);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // Test 2: Invalid, malformed, wrong-alg, wrong-sig, wrong-aud/iss, and expired tokens
  // =========================================================================
  await runCase(
    '2. Invalid, malformed, tampered, alg:none, wrong-key, wrong-audience, and expired tokens are rejected (401) without invoking Gemini',
    async () => {
      const srv = await startTestServer();
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        const validToken = signTestFirebaseJwt({}, { nowSec });
        const [hdr, pay, sig] = validToken.split('.');

        const badTokens: Array<{ label: string; headerValue: string }> = [
          { label: 'non-Bearer scheme', headerValue: `Basic ${validToken}` },
          { label: 'garbage string', headerValue: 'Bearer not-a-jwt' },
          { label: 'alg:none attack', headerValue: `Bearer ${base64UrlEncode(JSON.stringify({ alg: 'none', kid: TEST_KID }))}.${pay}.` },
          { label: 'HS256 algorithm confusion', headerValue: `Bearer ${base64UrlEncode(JSON.stringify({ alg: 'HS256', kid: TEST_KID }))}.${pay}.${sig}` },
          { label: 'unknown kid', headerValue: `Bearer ${signTestFirebaseJwt({}, { headerOverrides: { kid: 'unknown-kid' }, nowSec })}` },
          { label: 'wrong signing key', headerValue: `Bearer ${signTestFirebaseJwt({}, { signingKey: wrongRsaPrivateKey, nowSec })}` },
          { label: 'tampered payload', headerValue: `Bearer ${hdr}.${base64UrlEncode(JSON.stringify({ sub: 'hijacked_uid', aud: TEST_PROJECT_ID, iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`, iat: nowSec - 10, auth_time: nowSec - 10, exp: nowSec + 3600 }))}.${sig}` },
          { label: 'expired token', headerValue: `Bearer ${signTestFirebaseJwt({ exp: nowSec - 5, iat: nowSec - 3600, auth_time: nowSec - 3600 }, { nowSec })}` },
          { label: 'wrong audience', headerValue: `Bearer ${signTestFirebaseJwt({ aud: 'other-firebase-project' }, { nowSec })}` },
          { label: 'wrong issuer', headerValue: `Bearer ${signTestFirebaseJwt({ iss: 'https://securetoken.google.com/other-project' }, { nowSec })}` },
          { label: 'empty sub', headerValue: `Bearer ${signTestFirebaseJwt({ sub: '' }, { nowSec })}` }
        ];

        for (const item of badTokens) {
          const res = await fetch(`${srv.baseUrl}/api/parse-statement`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: item.headerValue
            },
            body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT })
          });
          assert.equal(res.status, 401, `Expected 401 for ${item.label}`);
          const json = (await res.json()) as { success: boolean; error: string };
          assert.equal(json.success, false);
          // Never leak raw token or internal kid/crypto error details
          assert.equal(json.error.includes(TEST_KID), false);
          assert.equal(json.error.includes('RS256'), false);
        }

        assert.equal(srv.getGeminiCallCount(), 0);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // Test 3: Valid authenticated user succeeds (text, PDF, PNG, JPEG, WebP)
  // =========================================================================
  await runCase(
    '3. Valid authenticated user succeeds for extractedText and valid PDF/PNG/JPEG/WebP payloads with preserved response contract',
    async () => {
      const srv = await startTestServer();
      try {
        const token = signTestFirebaseJwt({ sub: 'uid_legit_user_42' });

        // Text mode (with spoofed uid in body ignored safely)
        const textRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            uid: 'ignored_body_uid',
            extractedText: VALID_EXTRACTED_TEXT,
            fileName: 'gtbank_jan_2026.pdf'
          })
        });
        assert.equal(textRes.status, 200);
        assert.equal(textRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(textRes.headers.get('referrer-policy'), 'no-referrer');
        const textJson = (await textRes.json()) as {
          success: boolean;
          result: { bankName: string; accountIdentifier?: string; fileName: string; transactions: Array<Record<string, unknown>> };
        };
        assert.equal(textJson.success, true);
        assert.equal(textJson.result.bankName, 'GTBank');
        assert.equal(textJson.result.accountIdentifier, '6789');
        assert.equal(textJson.result.fileName, 'gtbank_jan_2026.pdf');
        // OPay mirror row filtered out cleanly
        assert.equal(textJson.result.transactions.length, 1);
        assert.equal(textJson.result.transactions[0].amount, 14500);

        // Binary PDF, PNG, JPEG, WebP payloads
        const binaryCases = [
          { base64: makeValidPdfBase64(), mimeType: 'application/pdf', fileName: 'scan.pdf' },
          { base64: makeValidPngBase64(), mimeType: 'image/png', fileName: 'receipt.png' },
          { base64: makeValidJpegBase64(), mimeType: 'image/jpeg', fileName: 'receipt.jpg' },
          { base64: makeValidWebpBase64(), mimeType: 'image/webp', fileName: 'receipt.webp' }
        ];

        for (const bc of binaryCases) {
          const res = await fetch(`${srv.baseUrl}/api/parse-statement`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`
            },
            body: JSON.stringify({
              fileBase64: bc.base64,
              mimeType: bc.mimeType,
              fileName: bc.fileName
            })
          });
          assert.equal(res.status, 200, `Expected 200 for ${bc.mimeType}`);
          const data = (await res.json()) as { success: boolean };
          assert.equal(data.success, true);
        }

        assert.equal(srv.getGeminiCallCount(), 5);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // Test 4: Anonymous Firebase user allowed by default, blocked when disabled
  // =========================================================================
  await runCase(
    '4. Anonymous Firebase authenticated user succeeds under default policy and is rejected (403) when disabled',
    async () => {
      const anonToken = signTestFirebaseJwt({
        sub: 'uid_anon_guest_77',
        email: undefined,
        firebase: { sign_in_provider: 'anonymous' }
      });

      const srvAllowed = await startTestServer({ allowAnonymous: true });
      try {
        const res = await fetch(`${srvAllowed.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${anonToken}`
          },
          body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT, fileName: 'guest.pdf' })
        });
        assert.equal(res.status, 200);
        assert.equal(srvAllowed.getGeminiCallCount(), 1);
      } finally {
        await srvAllowed.close();
      }

      const srvBlocked = await startTestServer({ allowAnonymous: false });
      try {
        const res = await fetch(`${srvBlocked.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${anonToken}`
          },
          body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT, fileName: 'guest.pdf' })
        });
        assert.equal(res.status, 403);
        assert.equal(srvBlocked.getGeminiCallCount(), 0);
      } finally {
        await srvBlocked.close();
      }
    }
  );

  // =========================================================================
  // Test 5: Rate-limit enforcement (per-UID standard, per-UID anon, & pre-auth IP)
  // =========================================================================
  await runCase(
    '5. Rate limits enforce per-UID (standard & anonymous) and pre-auth IP quotas with 429 + Retry-After',
    async () => {
      const srv = await startTestServer({
        rateLimits: {
          windowMs: 60_000,
          ipMax: 20,
          userMax: 2,
          anonMax: 1,
          maxConcurrentPerUser: 2
        }
      });
      try {
        const userToken = signTestFirebaseJwt({ sub: 'uid_ratelimit_user' });
        const anonToken = signTestFirebaseJwt({
          sub: 'uid_ratelimit_anon',
          firebase: { sign_in_provider: 'anonymous' }
        });

        // Standard user allowed 2 requests, 3rd rejected even with different body uid
        for (let i = 0; i < 2; i++) {
          const r = await fetch(`${srv.baseUrl}/api/parse-statement`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${userToken}`
            },
            body: JSON.stringify({ uid: `spoof_${i}`, extractedText: VALID_EXTRACTED_TEXT })
          });
          assert.equal(r.status, 200);
        }
        const r3 = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${userToken}`
          },
          body: JSON.stringify({ uid: 'spoof_new_uid', extractedText: VALID_EXTRACTED_TEXT })
        });
        assert.equal(r3.status, 429);
        assert.ok(Number(r3.headers.get('retry-after')) >= 1);

        // Anonymous user allowed 1 request, 2nd rejected
        const a1 = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${anonToken}`
          },
          body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT })
        });
        assert.equal(a1.status, 200);
        const a2 = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${anonToken}`
          },
          body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT })
        });
        assert.equal(a2.status, 429);
        assert.equal(srv.getGeminiCallCount(), 3);
      } finally {
        await srv.close();
      }

      // Pre-auth IP limiter
      const ipSrv = await startTestServer({
        rateLimits: { windowMs: 60_000, ipMax: 2, userMax: 10, anonMax: 10 }
      });
      try {
        for (let i = 0; i < 2; i++) {
          const r = await fetch(`${ipSrv.baseUrl}/api/parse-statement`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT })
          });
          assert.equal(r.status, 401);
        }
        const blocked = await fetch(`${ipSrv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT })
        });
        assert.equal(blocked.status, 429);
        assert.equal(ipSrv.getGeminiCallCount(), 0);
      } finally {
        await ipSrv.close();
      }
    }
  );

  // =========================================================================
  // Test 6: Oversized payloads rejected (413) before Gemini
  // =========================================================================
  await runCase(
    '6. Oversized extractedText (>100KB), decoded binary (>10MB), and JSON body (>16MB) return 413 without invoking Gemini',
    async () => {
      const srv = await startTestServer();
      try {
        const token = signTestFirebaseJwt({ sub: 'uid_oversize_tester' });

        // > 100 KB extractedText
        const hugeTextRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ extractedText: 'A'.repeat(100_005) })
        });
        assert.equal(hugeTextRes.status, 413);

        // > 10 MB decoded PDF binary (inside 16 MB JSON envelope)
        const hugePdfBase64 = makeValidPdfBase64(10 * 1024 * 1024 + 512);
        const hugePdfRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            fileBase64: hugePdfBase64,
            mimeType: 'application/pdf',
            fileName: 'giant.pdf'
          })
        });
        assert.equal(hugePdfRes.status, 413);

        // > 16 MB JSON envelope rejected by Content-Length pre-check
        const giantPayload = JSON.stringify({ extractedText: 'B'.repeat(17 * 1024 * 1024) });
        const giantRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: giantPayload
        });
        assert.equal(giantRes.status, 413);

        assert.equal(srv.getGeminiCallCount(), 0);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // Test 7: Unsupported file types, MIME spoofing, and wrong Content-Type
  // =========================================================================
  await runCase(
    '7. Unsupported binary formats, MIME spoofing, and non-JSON Content-Type are rejected (415) without invoking Gemini',
    async () => {
      const srv = await startTestServer();
      try {
        const token = signTestFirebaseJwt({ sub: 'uid_filetype_tester' });

        // Non-JSON Content-Type
        const nonJsonRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/plain',
            Authorization: `Bearer ${token}`
          },
          body: 'hello'
        });
        assert.equal(nonJsonRes.status, 415);

        // HTML disguised as PDF (magic bytes don't match PDF/PNG/JPEG/WebP)
        const fakePdfBase64 = Buffer.from(
          '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'
        ).toString('base64');
        const htmlAsPdfRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            fileBase64: fakePdfBase64,
            mimeType: 'application/pdf',
            fileName: 'statement.pdf'
          })
        });
        assert.equal(htmlAsPdfRes.status, 415);

        // SVG file rejected
        const svgBase64 = Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
        ).toString('base64');
        const svgRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            fileBase64: svgBase64,
            mimeType: 'image/svg+xml',
            fileName: 'receipt.svg'
          })
        });
        assert.equal(svgRes.status, 415);

        // Valid PNG bytes with mismatched declared MIME type (application/pdf)
        const mismatchRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            fileBase64: makeValidPngBase64(),
            mimeType: 'application/pdf',
            fileName: 'mismatched.pdf'
          })
        });
        assert.equal(mismatchRes.status, 415);

        assert.equal(srv.getGeminiCallCount(), 0);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // Test 8: Malformed requests, HTTP method restrictions, and CORS/Origin checks
  // =========================================================================
  await runCase(
    '8. Malformed JSON/fields (400), disallowed HTTP methods (405), and disallowed browser origins (403) are rejected cleanly',
    async () => {
      const srv = await startTestServer();
      try {
        const token = signTestFirebaseJwt({ sub: 'uid_malformed_tester' });

        // Disallowed HTTP method
        const getRes = await fetch(`${srv.baseUrl}/api/parse-statement`, { method: 'GET' });
        assert.equal(getRes.status, 405);
        assert.equal(getRes.headers.get('allow'), 'POST, OPTIONS');

        // Disallowed browser Origin
        const badOriginRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: EVIL_ORIGIN,
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ extractedText: VALID_EXTRACTED_TEXT })
        });
        assert.equal(badOriginRes.status, 403);
        assert.equal(badOriginRes.headers.get('access-control-allow-origin'), null);

        // Allowed browser Origin preflight (never wildcard *)
        const preflightRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'OPTIONS',
          headers: { Origin: ALLOWED_ORIGIN }
        });
        assert.equal(preflightRes.status, 204);
        assert.equal(preflightRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);

        // Invalid JSON syntax
        const badJsonRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: '{"extractedText": '
        });
        assert.equal(badJsonRes.status, 400);

        // Array JSON body
        const arrayRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: '["not-an-object"]'
        });
        assert.equal(arrayRes.status, 400);

        // Wrong field types & malformed base64 & empty body
        const malformedPayloads = [
          {},
          { extractedText: 'too short' },
          { extractedText: 12345 },
          { fileBase64: '!!!not-valid-base64!!!', mimeType: 'application/pdf' },
          { fileBase64: { nested: true } },
          { extractedText: VALID_EXTRACTED_TEXT, fileName: ['bad'] }
        ];
        for (const payload of malformedPayloads) {
          const r = await fetch(`${srv.baseUrl}/api/parse-statement`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`
            },
            body: JSON.stringify(payload)
          });
          assert.equal(r.status, 400);
        }

        assert.equal(srv.getGeminiCallCount(), 0);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // Test 9: Safe error responses & zero sensitive data in logs
  // =========================================================================
  await runCase(
    '9. Upstream errors return safe messages without leaking API keys, stack traces, tokens, or financial data in responses or logs',
    async () => {
      const srv = await startTestServer();
      try {
        const fakeSecret = 'AIzaSyFakeSecretDoNotLeak999';
        const sensitiveNarration = 'PRIVATE SALARY FROM SECRET CORP ACCT 9988776655';
        const sensitiveFileName = 'Adaeze_Okafor_Secret_Statement_2026.pdf';
        const token = signTestFirebaseJwt({ sub: 'uid_privacy_tester' });

        srv.setGeminiBehavior(async () => {
          const err = new Error(
            `GoogleGenAI 401 API_KEY_INVALID for key=${fakeSecret} while reading "${sensitiveNarration}"\n    at internalStack (/app/secret/file.ts:99:12)`
          );
          (err as unknown as { status: number }).status = 401;
          throw err;
        });

        const res = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            extractedText: `${VALID_EXTRACTED_TEXT}\n${sensitiveNarration}`,
            fileName: sensitiveFileName
          })
        });

        assert.equal(res.status, 503);
        const rawBody = await res.text();
        assert.equal(rawBody.includes(fakeSecret), false);
        assert.equal(rawBody.includes(sensitiveNarration), false);
        assert.equal(rawBody.includes(sensitiveFileName), false);
        assert.equal(rawBody.includes('internalStack'), false);
        assert.equal(rawBody.includes(token), false);

        const joinedLogs = srv.logs.join('\n');
        assert.equal(joinedLogs.includes(fakeSecret), false);
        assert.equal(joinedLogs.includes(sensitiveNarration), false);
        assert.equal(joinedLogs.includes(sensitiveFileName), false);
        assert.equal(joinedLogs.includes(token), false);
        assert.ok(joinedLogs.includes('statement_parse_failed category=auth_config'));
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // Test 10: Project ID conflict fails closed
  // =========================================================================
  await runCase(
    '10. Conflicting FIREBASE_PROJECT_ID env override fails closed instead of trusting a different Firebase project',
    async () => {
      const ok = resolveServerFirebaseProjectId({ FIREBASE_PROJECT_ID: TEST_PROJECT_ID });
      assert.equal(ok.projectId, TEST_PROJECT_ID);

      const mismatch = resolveServerFirebaseProjectId({ FIREBASE_PROJECT_ID: 'wrong-project-id' });
      assert.equal(mismatch.projectId, null);
      assert.ok(mismatch.error?.includes('does not match'));
    }
  );

  console.log(`\nPASS: All ${passed} / ${passed} mocked-keypair Express /api/parse-statement security tests passed.`);
}

runTests().catch((err) => {
  console.error('Statement security test suite failed:', err);
  process.exit(1);
});
