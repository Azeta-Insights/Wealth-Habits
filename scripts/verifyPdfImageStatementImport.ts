import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApiApp, GEMINI_STATEMENT_MODELS, StatementGeminiClient } from '../server/apiApp';
import { createFirebaseTokenVerifier } from '../server/firebaseTokenVerifier';
import { parseStatementWithAiOcr } from '../src/utils/aiStatementParser';
import { parseStatementCsv } from '../src/utils/statementParser';
import type { StatementParseResult } from '../src/types';

const TEST_PROJECT_ID = 'wealthhabitsapp';
const TEST_KID = 'test-pdf-import-kid';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_KEY_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function b64u(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function makeTestIdToken(overrides: Record<string, unknown> = {}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID }));
  const payload = b64u(
    JSON.stringify({
      iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
      aud: TEST_PROJECT_ID,
      sub: 'uid_synthetic_tester_1',
      auth_time: nowSec - 60,
      iat: nowSec - 30,
      exp: nowSec + 3600,
      firebase: { sign_in_provider: 'google.com' },
      ...overrides
    })
  );
  const sig = crypto.createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey);
  return `${header}.${payload}.${b64u(sig)}`;
}

/**
 * Build a minimal standards-compliant synthetic PDF containing strictly fictional banking text.
 */
function buildSyntheticPdfBytes(
  fictionalText: string,
  options: { withBom?: boolean; extraPaddingBytes?: number } = {}
): Uint8Array {
  const escaped = fictionalText.replace(/([()\\])/g, '\\$1');
  const stream = `BT /F1 12 Tf 50 750 Td (${escaped}) Tj ET\n`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'ascii')} >> stream\n${stream}endstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  const parts: Buffer[] = [];
  if (options.withBom) {
    parts.push(Buffer.from([0xef, 0xbb, 0xbf]));
  }
  parts.push(Buffer.from(pdf, 'ascii'));
  if (options.extraPaddingBytes && options.extraPaddingBytes > 0) {
    parts.push(Buffer.alloc(options.extraPaddingBytes, 0x20));
  }
  return new Uint8Array(Buffer.concat(parts));
}

function buildSyntheticPngBytes(): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e
  ]);
}

function createServerFetchAdapter(baseUrl: string): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
    return fetch(url, init);
  }) as typeof fetch;
}

async function startMockedGeminiServer(
  handler?: StatementGeminiClient['generateStatementJson']
) {
  let geminiCalls = 0;
  const modelsCalled: string[] = [];

  const defaultHandler: StatementGeminiClient['generateStatementJson'] = async () => ({
    text: JSON.stringify({
      bankName: 'GTBank',
      accountIdentifier: '4321',
      transactions: [
        {
          date: '2026-02-01',
          narration: 'POS PURCHASE SAMPLE GROCERY LAGOS',
          amount: 7500,
          type: 'DEBIT',
          bankName: 'GTBank',
          transactionRef: 'FICT001'
        },
        {
          date: '2026-02-02',
          narration: 'SALARY CREDIT FICTIONAL STUDIO LTD',
          amount: 185000,
          type: 'CREDIT',
          bankName: 'GTBank',
          sessionId: '0000142602029999'
        },
        {
          date: '2026-02-02',
          narration: 'OWealth Withdrawal (Transaction Payment)',
          amount: 7500,
          type: 'CREDIT',
          bankName: 'OPay'
        }
      ]
    })
  });

  const activeHandler = handler ?? defaultHandler;
  const verifier = createFirebaseTokenVerifier({
    projectId: TEST_PROJECT_ID,
    allowAnonymous: true,
    fetchPublicCerts: async () => ({ certs: { [TEST_KID]: PUBLIC_KEY_PEM }, maxAgeSec: 3600 })
  });

  const app = createApiApp({
    tokenVerifier: verifier,
    getGeminiKeys: () => ['test-mock-key'],
    geminiClient: {
      generateStatementJson: async (params) => {
        geminiCalls++;
        modelsCalled.push(params.model);
        return activeHandler(params);
      }
    },
    rateLimits: { windowMs: 60_000, ipMax: 100, userMax: 100, anonMax: 100 },
    logWarn: () => {}
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getGeminiCalls: () => geminiCalls,
    getModelsCalled: () => [...modelsCalled],
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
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
  // 1. Valid authenticated PDF upload (scanned binary with BOM + text-extracted with NUL byte)
  // =========================================================================
  await runCase(
    '1. Valid authenticated PDF upload succeeds end-to-end for both binary PDF (with UTF-8 BOM) and extracted-text PDF (with NUL glyphs)',
    async () => {
      const srv = await startMockedGeminiServer();
      try {
        const token = makeTestIdToken();
        const fetchImpl = createServerFetchAdapter(srv.baseUrl);

        // 1A: Scanned binary PDF path (extractPdfText returns empty string, forcing base64 binary upload)
        const bomPdfFile = new File(
          [buildSyntheticPdfBytes('FICTIONAL BANK 2026-02-01 POS 7500 DEBIT', { withBom: true })],
          'fictional_scanned_statement.pdf',
          { type: 'application/pdf' }
        );
        const binaryResult = await parseStatementWithAiOcr(bomPdfFile, undefined, undefined, null, {
          getIdToken: async () => token,
          fetchImpl,
          extractPdfText: async () => ''
        });
        assert.equal(binaryResult.bankName, 'GTBank');
        assert.equal(binaryResult.fileName, 'fictional_scanned_statement.pdf');
        assert.equal(binaryResult.transactions.length, 2); // OPay mirror row filtered out
        assert.equal(binaryResult.totalDebits, 7500);
        assert.equal(binaryResult.totalCredits, 185000);
        assert.equal(binaryResult.transactions[0].accountIdentifier, '4321');
        assert.ok(binaryResult.transactions[0].deduplicationHash);

        // 1B: Text-extracted PDF path with embedded NUL byte from PDF font stream
        const textPdfFile = new File(
          [buildSyntheticPdfBytes('FICTIONAL BANK TEXT')],
          'fictional_text_statement.pdf',
          { type: 'application/pdf' }
        );
        const textResult = await parseStatementWithAiOcr(textPdfFile, undefined, undefined, null, {
          getIdToken: async () => token,
          fetchImpl,
          extractPdfText: async () =>
            'FICTIONAL\u0000 BANK STATEMENT\nAccount ****4321\n2026-02-01 POS PURCHASE SAMPLE GROCERY 7500.00 DEBIT'
        });
        assert.equal(textResult.bankName, 'GTBank');
        assert.equal(textResult.transactions.length, 2);
        assert.equal(srv.getGeminiCalls(), 2);
        assert.equal(srv.getModelsCalled()[0], GEMINI_STATEMENT_MODELS[0]);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // 2. Valid authenticated image upload (including PNG with empty file.type)
  // =========================================================================
  await runCase(
    '2. Valid authenticated PNG image upload succeeds even when browser supplies empty file.type',
    async () => {
      const srv = await startMockedGeminiServer();
      try {
        const token = makeTestIdToken();
        const pngWithEmptyType = new File([buildSyntheticPngBytes()], 'fictional_receipt.png', {
          type: ''
        });

        const result = await parseStatementWithAiOcr(pngWithEmptyType, undefined, undefined, null, {
          getIdToken: async () => token,
          fetchImpl: createServerFetchAdapter(srv.baseUrl)
        });
        assert.equal(result.bankName, 'GTBank');
        assert.equal(result.fileName, 'fictional_receipt.png');
        assert.equal(result.transactions.length, 2);
        assert.equal(srv.getGeminiCalls(), 1);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // 3. Missing token & expired token (with single 401 refresh retry)
  // =========================================================================
  await runCase(
    '3. Missing token blocks before calling server; expired token triggers one forced refresh retry and succeeds',
    async () => {
      const srv = await startMockedGeminiServer();
      try {
        const fetchImpl = createServerFetchAdapter(srv.baseUrl);
        const pdfFile = new File([buildSyntheticPdfBytes('FICTIONAL')], 'fictional.pdf', {
          type: 'application/pdf'
        });

        // Missing token
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
              getIdToken: async () => null,
              fetchImpl,
              extractPdfText: async () => ''
            }),
          /sign in/i
        );
        assert.equal(srv.getGeminiCalls(), 0);

        // Expired token refreshed on 401
        const nowSec = Math.floor(Date.now() / 1000);
        const expiredToken = makeTestIdToken({ exp: nowSec - 10, iat: nowSec - 3600, auth_time: nowSec - 3600 });
        const freshToken = makeTestIdToken();
        const refreshCalls: boolean[] = [];

        const result = await parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
          getIdToken: async (forceRefresh = false) => {
            refreshCalls.push(forceRefresh);
            return forceRefresh ? freshToken : expiredToken;
          },
          fetchImpl,
          extractPdfText: async () => ''
        });
        assert.deepEqual(refreshCalls, [false, true]);
        assert.equal(result.transactions.length, 2);
        assert.equal(srv.getGeminiCalls(), 1);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // 4. Malformed server response & HTML proxy warmup page handling
  // =========================================================================
  await runCase(
    '4. Frontend handles malformed JSON, missing result contract fields, and HTML proxy warmup pages explicitly',
    async () => {
      const pdfFile = new File([buildSyntheticPdfBytes('FICTIONAL')], 'fictional.pdf', {
        type: 'application/pdf'
      });
      const token = makeTestIdToken();

      // 4A: 200 OK with HTML proxy warmup page (simulating nginx error_page 502 503 504 = /warmup.html)
      await assert.rejects(
        () =>
          parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
            getIdToken: async () => token,
            extractPdfText: async () => '',
            fetchImpl: async () =>
              new Response('<!doctype html><html><body>Starting server...</body></html>', {
                status: 200,
                headers: { 'Content-Type': 'text/html' }
              })
          }),
        /temporarily unavailable/i
      );

      // 4B: 200 OK with malformed JSON
      await assert.rejects(
        () =>
          parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
            getIdToken: async () => token,
            extractPdfText: async () => '',
            fetchImpl: async () =>
              new Response('{"success": true, "result": {', {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
              })
          }),
        /unexpected response/i
      );

      // 4C: 200 OK missing transactions array in response contract
      await assert.rejects(
        () =>
          parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
            getIdToken: async () => token,
            extractPdfText: async () => '',
            fetchImpl: async () =>
              new Response(JSON.stringify({ success: true, result: { bankName: 'GTBank' } }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
              })
          }),
        /unexpected response/i
      );
    }
  );

  // =========================================================================
  // 5. Gemini extraction failure & automatic model fallback
  // =========================================================================
  await runCase(
    '5. Primary Gemini 503 overload automatically falls back to secondary active model; total failure returns safe error',
    async () => {
      // 5A: Fallback succeeds
      const fallbackSrv = await startMockedGeminiServer(async ({ model }) => {
        if (model === GEMINI_STATEMENT_MODELS[0]) {
          const err = new Error('503 UNAVAILABLE high demand');
          (err as unknown as { status: number }).status = 503;
          throw err;
        }
        return {
          text: JSON.stringify({
            bankName: 'Access Bank',
            accountIdentifier: '9012',
            transactions: [
              { date: '2026-02-03', narration: 'FICTIONAL TRANSFER', amount: 4200, type: 'DEBIT' }
            ]
          })
        };
      });

      try {
        const pdfFile = new File([buildSyntheticPdfBytes('FICTIONAL')], 'fallback.pdf', {
          type: 'application/pdf'
        });
        const res = await parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
          getIdToken: async () => makeTestIdToken(),
          fetchImpl: createServerFetchAdapter(fallbackSrv.baseUrl),
          extractPdfText: async () => ''
        });
        assert.equal(res.bankName, 'Access Bank');
        assert.equal(res.transactions.length, 1);
        assert.deepEqual(fallbackSrv.getModelsCalled(), [
          GEMINI_STATEMENT_MODELS[0],
          GEMINI_STATEMENT_MODELS[1]
        ]);
      } finally {
        await fallbackSrv.close();
      }

      // 5B: All models fail -> safe error message with no provider stack trace
      const failSrv = await startMockedGeminiServer(async () => {
        const err = new Error('INTERNAL_PROVIDER_SECRET_DETAIL');
        (err as unknown as { status: number }).status = 503;
        throw err;
      });
      try {
        const pdfFile = new File([buildSyntheticPdfBytes('FICTIONAL')], 'fail.pdf', {
          type: 'application/pdf'
        });
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
              getIdToken: async () => makeTestIdToken(),
              fetchImpl: createServerFetchAdapter(failSrv.baseUrl),
              extractPdfText: async () => ''
            }),
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.equal(msg.includes('INTERNAL_PROVIDER_SECRET_DETAIL'), false);
            assert.match(msg, /overloaded|unavailable/i);
            return true;
          }
        );
      } finally {
        await failSrv.close();
      }
    }
  );

  // =========================================================================
  // 6. Unsupported file, MIME mismatch, and oversized file
  // =========================================================================
  await runCase(
    '6. Unsupported binary file, MIME mismatch, and oversized PDF (>10MB) are rejected cleanly without calling Gemini',
    async () => {
      const srv = await startMockedGeminiServer();
      try {
        const fetchImpl = createServerFetchAdapter(srv.baseUrl);
        const token = makeTestIdToken();

        // HTML disguised as PDF
        const fakePdf = new File(
          ['<!doctype html><html><body>fake</body></html>'],
          'fake_statement.pdf',
          { type: 'application/pdf' }
        );
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(fakePdf, undefined, undefined, null, {
              getIdToken: async () => token,
              fetchImpl,
              extractPdfText: async () => ''
            }),
          /unsupported document format/i
        );

        // PNG bytes declared as application/pdf
        const mismatched = new File([buildSyntheticPngBytes()], 'spoofed.pdf', {
          type: 'application/pdf'
        });
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(mismatched, undefined, undefined, null, {
              getIdToken: async () => token,
              fetchImpl,
              extractPdfText: async () => ''
            }),
          /does not match|unsupported/i
        );

        // Oversized PDF (>10 MB)
        const hugePdf = new File(
          [buildSyntheticPdfBytes('FICTIONAL', { extraPaddingBytes: 10 * 1024 * 1024 + 1024 })],
          'oversized.pdf',
          { type: 'application/pdf' }
        );
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(hugePdf, undefined, undefined, null, {
              getIdToken: async () => token,
              fetchImpl,
              extractPdfText: async () => ''
            }),
          /too large/i
        );

        assert.equal(srv.getGeminiCalls(), 0);
      } finally {
        await srv.close();
      }
    }
  );

  // =========================================================================
  // 7. Sequential statement review queue receiving CSV + authenticated PDF results
  // =========================================================================
  await runCase(
    '7. Sequential review queue receives both local CSV and authenticated PDF results in order with deduplication metadata',
    async () => {
      const srv = await startMockedGeminiServer();
      try {
        const reviewQueue: StatementParseResult[] = [];

        // Statement 1: Local CSV (unchanged local parsing)
        const csvContent =
          'Date,Description,Debit,Credit,Reference\n2026-02-01,FICTIONAL ELECTRICITY BILL,12000,,CSVREF1';
        const csvResult = parseStatementCsv(csvContent, 'fictional_local.csv');
        reviewQueue.push(csvResult);

        // Statement 2: Authenticated PDF via server endpoint
        const pdfFile = new File(
          [buildSyntheticPdfBytes('FICTIONAL BANK 2026-02-01 POS 7500 DEBIT')],
          'fictional_cloud.pdf',
          { type: 'application/pdf' }
        );
        const pdfResult = await parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
          getIdToken: async () => makeTestIdToken(),
          fetchImpl: createServerFetchAdapter(srv.baseUrl),
          extractPdfText: async () => ''
        });
        reviewQueue.push(pdfResult);

        assert.equal(reviewQueue.length, 2);
        assert.equal(reviewQueue[0].fileName, 'fictional_local.csv');
        assert.equal(reviewQueue[0].transactions.length, 1);
        assert.equal(reviewQueue[1].fileName, 'fictional_cloud.pdf');
        assert.equal(reviewQueue[1].bankName, 'GTBank');
        assert.equal(reviewQueue[1].transactions.length, 2);
        assert.ok(reviewQueue[0].transactions[0].deduplicationHash);
        assert.ok(reviewQueue[1].transactions[0].deduplicationHash);
      } finally {
        await srv.close();
      }
    }
  );

  console.log(`\nPASS: All ${passed} / ${passed} mocked-auth/mocked-Gemini PDF & image statement import regression tests passed.`);
}

runTests().catch((err) => {
  console.error('Statement import regression test suite failed:', err);
  process.exit(1);
});
