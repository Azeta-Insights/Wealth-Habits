import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createApiApp,
  splitStatementTextIntoChunks,
  type StatementGeminiClient
} from '../server/apiApp';
import { createFirebaseTokenVerifier } from '../server/firebaseTokenVerifier';
import {
  extractStructuredPdfPageText,
  hasUsableStatementText,
  parseStatementWithAiOcr
} from '../src/utils/aiStatementParser';
import {
  evaluateDuplicateCandidates,
  parseStatementTimestamp
} from '../src/utils/duplicateDetection';
import type { StatementParseResult, TransactionEntity } from '../src/types';

// Generate ephemeral local test RSA keypair (NOT real Firebase Auth credentials)
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_KEY_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const TEST_PROJECT_ID = 'wealthhabitsapp';
const TEST_KID = 'opay-test-kid-1';
const ALLOWED_ORIGIN = 'https://wealthhabits.test';

function signLocalTestJwt(sub = 'uid_opay_tester'): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID })).toString(
    'base64url'
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
      aud: TEST_PROJECT_ID,
      sub,
      user_id: sub,
      auth_time: nowSec - 60,
      iat: nowSec - 10,
      exp: nowSec + 3600,
      firebase: { sign_in_provider: 'google.com' }
    })
  ).toString('base64url');
  const sig = crypto
    .createSign('RSA-SHA256')
    .update(`${header}.${payload}`)
    .sign(privateKey)
    .toString('base64url');
  return `${header}.${payload}.${sig}`;
}

/**
 * Build a genuine multi-page synthetic PDF-1.4 document with fictional text lines on each page.
 */
function buildMultiPageSyntheticPdf(pages: string[][]): Uint8Array {
  const escapePdfText = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  // Object layout:
  // 1 = Catalog, 2 = Pages, 3 = Helvetica Font
  // For each page i: pageObj = 4 + i*2, contentObj = 5 + i*2
  const pageIds = pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  const objects: string[] = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    `2 0 obj << /Type /Pages /Kids [${pageIds}] /Count ${pages.length} >> endobj\n`,
    '3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ];

  pages.forEach((lines, idx) => {
    const pageObjId = 4 + idx * 2;
    const contentObjId = 5 + idx * 2;
    const commands = ['BT', '/F1 8 Tf', '24 760 Td'];
    lines.forEach((line, lineIdx) => {
      if (lineIdx > 0) commands.push('0 -14 Td');
      commands.push(`(${escapePdfText(line)}) Tj`);
    });
    commands.push('ET');
    const stream = commands.join('\n');

    objects.push(
      `${pageObjId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 1200 792] /Contents ${contentObjId} 0 R /Resources << /Font << /F1 3 0 R >> >> >> endobj\n`
    );
    objects.push(
      `${contentObjId} 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj\n`
    );
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, 'utf8'));
}

function buildSyntheticOpayMultiPageFixture(realRowCount = 90): {
  pages: string[][];
  fullText: string;
} {
  const header = [
    'OPay Digital Services Limited - Account Statement',
    'Account Name: Fictional Tester  Wallet Account: 8099887766',
    'Statement Period: 01 Apr 2026 - 30 Apr 2026',
    'Opening Balance: NGN 150,000.00  Closing Balance: NGN 92,450.00',
    'Trans. Time | Value Date | Description | Debit/Credit(NGN) | Balance After(NGN) | Channel | Transaction Reference'
  ];

  const templates = [
    { desc: 'Shoprite Supermarket Groceries', isCredit: false },
    { desc: 'Bolt Ride Trip Victoria Island', isCredit: false },
    { desc: 'MTN Airtime Recharge', isCredit: false },
    { desc: 'EKEDC Electricity Token Payment', isCredit: false },
    { desc: 'Transfer from Fictional Employer Salary', isCredit: true },
    { desc: 'OWealth Interest Payout', isCredit: true }
  ];

  const allRows: string[] = [];
  for (let i = 1; i <= realRowCount; i++) {
    const day = String(((i - 1) % 28) + 1).padStart(2, '0');
    const hr = String(8 + (i % 12)).padStart(2, '0');
    const min = String((i * 7) % 60).padStart(2, '0');
    const tpl = templates[(i - 1) % templates.length];
    const amt = (1200 + i * 175).toFixed(2);
    const ref = `202604${day}${String(i).padStart(10, '0')}`;
    const sess = `1000042604${day}${String(i).padStart(14, '0')}`;

    // Add realistic OPay internal funding mirror rows for debits
    if (!tpl.isCredit) {
      allRows.push(
        `2026 Apr ${day} ${hr}:${min}:09 | ${day} Apr 2026 | OWealth Withdrawal(Transaction Payment) | +${amt} | 110,000.00 | E-Channel | ${ref}M`
      );
    } else if (i % 6 === 0) {
      allRows.push(
        `2026 Apr ${day} ${hr}:${min}:15 | ${day} Apr 2026 | Auto-save to OWealth Balance | -${amt} | 100,000.00 | E-Channel | ${ref}S`
      );
    }

    allRows.push(
      `2026 Apr ${day} ${hr}:${min}:10 | ${day} Apr 2026 | ${tpl.desc} #${i} Session ID: ${sess} | ${tpl.isCredit ? '+' : '-'}${amt} | 98,500.00 | Mobile | ${ref}`
    );
  }

  const rowsPerPage = 32;
  const pages: string[][] = [];
  for (let start = 0; start < allRows.length; start += rowsPerPage) {
    const slice = allRows.slice(start, start + rowsPerPage);
    pages.push(start === 0 ? [...header, ...slice] : [header[4], ...slice]);
  }

  const fullText = pages.map((p, i) => `\n--- Page ${i + 1} ---\n${p.join('\n')}`).join('\n');
  return { pages, fullText };
}

function buildSyntheticPocketFixture(): { pages: string[][]; fullText: string } {
  const page1 = [
    'Pocket by PiggyVest Account Statement',
    'Account Number: 0000554433  Period: 01 Apr 2026 - 30 Apr 2026',
    'Opening Balance: 40,000.00  Closing Balance: 58,500.00',
    'Date | Description | Debit | Credit | Balance',
    '02 Apr 2026 | Transfer from Demo Payroll | -- | 35,000.00 | 75,000.00',
    '05 Apr 2026 | Uber Ride Lekki | 6,500.00 | -- | 68,500.00',
    '10 Apr 2026 | Chicken Republic Lunch | 10,000.00 | -- | 58,500.00'
  ];
  return {
    pages: [page1],
    fullText: `\n--- Page 1 ---\n${page1.join('\n')}`
  };
}

/**
 * Deterministic mock Gemini client that parses our synthetic OPay & Pocket text chunks
 * into the exact JSON schema that live Gemini returns.
 */
function createDeterministicStatementMock(): {
  client: StatementGeminiClient;
  getCallCount: () => number;
  resetCallCount: () => void;
  getSeenChunkPayloads: () => string[];
} {
  let calls = 0;
  const seenPayloads: string[] = [];

  const client: StatementGeminiClient = {
    generateStatementJson: async ({ contents }) => {
      calls++;
      const textPart = contents.find((c) => typeof c.text === 'string')?.text as string | undefined;
      const hasBinary = contents.some((c) => Boolean(c.inlineData));

      if (hasBinary) {
        seenPayloads.push('[BINARY_PDF]');
        return {
          finishReason: 'STOP',
          text: JSON.stringify({
            bankName: 'OPay',
            accountIdentifier: '7766',
            openingBalance: 150000,
            closingBalance: 92450,
            transactions: [
              {
                date: '2026-04-01T09:10:10',
                narration: 'Shoprite Supermarket Groceries',
                amount: 4500,
                type: 'DEBIT',
                bankName: 'OPay',
                transactionRef: '202604010000000001'
              }
            ]
          })
        };
      }

      const raw = textPart || '';
      seenPayloads.push(raw);

      const isOpay = raw.includes('OPay Digital Services');
      const isPocket = raw.includes('Pocket by PiggyVest');
      const bankName = isOpay ? 'OPay' : isPocket ? 'Pocket by PiggyVest' : 'Bank Statement';
      const accountIdentifier = isOpay ? '7766' : isPocket ? '4433' : undefined;
      const openingBalance = isOpay ? 150000 : isPocket ? 40000 : undefined;
      const closingBalance = isOpay ? 92450 : isPocket ? 58500 : undefined;

      const transactions: Array<Record<string, unknown>> = [];
      for (const line of raw.split('\n')) {
        if (!line.includes('|')) continue;
        const parts = line.split('|').map((p) => p.trim());
        if (isOpay && parts.length >= 7 && parts[0].startsWith('2026 ')) {
          const signedAmt = parts[3];
          const isCredit = signedAmt.startsWith('+');
          const amt = Number.parseFloat(signedAmt.replace(/[^0-9.]/g, ''));
          const sessMatch = /Session ID:\s*(\d{20,35})/.exec(parts[2]);
          transactions.push({
            date: parts[0], // Intentionally keep OPay "2026 Apr DD HH:MM:SS" format to test client timestamp normalization!
            narration: parts[2],
            amount: amt,
            type: isCredit ? 'CREDIT' : 'DEBIT',
            bankName: 'OPay',
            transactionRef: parts[6],
            ...(sessMatch ? { sessionId: sessMatch[1] } : {})
          });
        } else if (isPocket && parts.length >= 5 && /\d{2}\s+Apr\s+2026/.test(parts[0])) {
          const debit = Number.parseFloat(parts[2].replace(/[^0-9.]/g, ''));
          const credit = Number.parseFloat(parts[3].replace(/[^0-9.]/g, ''));
          const isCredit = Number.isFinite(credit) && credit > 0;
          transactions.push({
            date: parts[0],
            narration: parts[1],
            amount: isCredit ? credit : debit,
            type: isCredit ? 'CREDIT' : 'DEBIT',
            bankName: 'Pocket by PiggyVest'
          });
        }
      }

      // Also inject one OPay mirror row in the mock JSON response to verify server+client defense-in-depth filtering
      if (isOpay && transactions.length > 0) {
        transactions.push({
          date: '2026 Apr 01 09:07:09',
          narration: 'OWealth Withdrawal(Transaction Payment)',
          amount: 1375,
          type: 'CREDIT',
          bankName: 'OPay'
        });
      }

      return {
        finishReason: 'STOP',
        text: JSON.stringify({
          bankName,
          accountIdentifier,
          openingBalance,
          closingBalance,
          transactions
        })
      };
    }
  };

  return {
    client,
    getCallCount: () => calls,
    resetCallCount: () => {
      calls = 0;
      seenPayloads.length = 0;
    },
    getSeenChunkPayloads: () => seenPayloads
  };
}

async function startHarness(mockClient: StatementGeminiClient) {
  const logs: string[] = [];
  const app = createApiApp({
    tokenVerifier: createFirebaseTokenVerifier({
      projectId: TEST_PROJECT_ID,
      fetchPublicCerts: async () => ({
        certs: { [TEST_KID]: PUBLIC_KEY_PEM },
        maxAgeSec: 3600
      })
    }),
    getGeminiKeys: () => ['test-opay-key-never-logged'],
    geminiClient: mockClient,
    allowedOrigins: [ALLOWED_ORIGIN],
    env: { NODE_ENV: 'production' },
    rateLimits: { windowMs: 60_000, ipMax: 50, userMax: 3, anonMax: 3, maxConcurrentPerUser: 2 },
    logWarn: (msg) => logs.push(msg)
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    logs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeLocalFetch(baseUrl: string): typeof fetch {
  return (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
    return fetch(url, {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string>),
        origin: ALLOWED_ORIGIN
      }
    });
  };
}

async function runTests() {
  let passed = 0;
  const runCase = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  };

  await runCase(
    '1. OPay date formats (YYYY MMM DD HH:MM:SS, DD MMM YYYY, MMM DD YYYY) normalize accurately without UTC drift',
    () => {
      const ts1 = parseStatementTimestamp('2026 Apr 15 14:32:10');
      assert.ok(ts1 !== null);
      const d1 = new Date(ts1);
      assert.equal(d1.getFullYear(), 2026);
      assert.equal(d1.getMonth(), 3);
      assert.equal(d1.getDate(), 15);
      assert.equal(d1.getHours(), 14);
      assert.equal(d1.getMinutes(), 32);
      assert.equal(d1.getSeconds(), 10);

      const ts2 = parseStatementTimestamp('Apr 15, 2026 02:32 PM');
      assert.ok(ts2 !== null);
      const d2 = new Date(ts2);
      assert.equal(d2.getFullYear(), 2026);
      assert.equal(d2.getMonth(), 3);
      assert.equal(d2.getDate(), 15);
      assert.equal(d2.getHours(), 14);
      assert.equal(d2.getMinutes(), 32);

      const ts3 = parseStatementTimestamp('02 Apr 2026');
      assert.ok(ts3 !== null);
      const d3 = new Date(ts3);
      assert.equal(d3.getFullYear(), 2026);
      assert.equal(d3.getMonth(), 3);
      assert.equal(d3.getDate(), 2);
    }
  );

  await runCase(
    '2. Structured PDF line reconstruction preserves table rows and unusable/scanned PDF text falls back to binary PDF',
    () => {
      const pageText = extractStructuredPdfPageText([
        { str: '2026 Apr 01 09:00:00', transform: [1, 0, 0, 1, 40, 700] },
        { str: 'Shoprite Groceries', transform: [1, 0, 0, 1, 180, 700] },
        { str: '-4,500.00', transform: [1, 0, 0, 1, 360, 700] },
        { str: '2026 Apr 02 11:30:00', transform: [1, 0, 0, 1, 40, 680] },
        { str: 'Bolt Ride', transform: [1, 0, 0, 1, 180, 680] },
        { str: '-3,200.00', transform: [1, 0, 0, 1, 360, 680] }
      ]);
      const lines = pageText.split('\n');
      assert.equal(lines.length, 2);
      assert.ok(lines[0].includes('Shoprite Groceries'));
      assert.ok(lines[1].includes('Bolt Ride'));

      assert.equal(hasUsableStatementText(pageText), true);
      // Footer-only watermark text (>50 chars but no amounts/dates/statement rows) -> must fall back to binary PDF
      assert.equal(
        hasUsableStatementText(
          'OPay Digital Services Limited is licensed by the Central Bank of Nigeria and insured by NDIC.'
        ),
        false
      );
      // Broken custom-font ToUnicode glyphs -> must fall back to binary PDF
      assert.equal(
        hasUsableStatementText('\uFFFD'.repeat(40) + ' 2026-04-01 4,500.00 Debit Transfer'),
        false
      );
    }
  );

  await runCase(
    '3. Server-side multi-page chunker prunes standalone OWealth mirrors, preserves header context, and keeps Pocket single-chunk',
    () => {
      const pocket = buildSyntheticPocketFixture();
      const pocketChunks = splitStatementTextIntoChunks(pocket.fullText);
      assert.equal(pocketChunks.length, 1);

      const opay = buildSyntheticOpayMultiPageFixture(90);
      const opayChunks = splitStatementTextIntoChunks(opay.fullText);
      assert.ok(opayChunks.length >= 2, `Expected multi-page OPay to split into >=2 chunks, got ${opayChunks.length}`);
      for (let i = 0; i < opayChunks.length; i++) {
        assert.ok(opayChunks[i].includes('OPay Digital Services'), `Chunk ${i + 1} missing header context`);
        assert.ok(
          !opayChunks[i].includes('OWealth Withdrawal(Transaction Payment)'),
          `Chunk ${i + 1} should have pruned standalone OWealth mirror rows`
        );
        assert.ok(
          !opayChunks[i].includes('Auto-save to OWealth Balance'),
          `Chunk ${i + 1} should have pruned standalone Auto-save mirror rows`
        );
      }
    }
  );

  await runCase(
    '4. End-to-end synthetic multi-page OPay PDF extracts all 90 real rows via chunking in 1 request, preserves balances, excludes mirrors, and categorizes accurately',
    async () => {
      const mock = createDeterministicStatementMock();
      const srv = await startHarness(mock.client);
      try {
        const fixture = buildSyntheticOpayMultiPageFixture(90);
        const pdfBytes = buildMultiPageSyntheticPdf(fixture.pages);
        const opayFile = new File([pdfBytes], 'opay-apr-2026-statement.pdf', {
          type: 'application/pdf'
        });

        const parsed = await parseStatementWithAiOcr(opayFile, undefined, undefined, 'Fictional Tester', {
          getIdToken: async () => signLocalTestJwt('uid_opay_multipage'),
          fetchImpl: makeLocalFetch(srv.baseUrl)
        });

        assert.equal(parsed.bankName, 'OPay');
        assert.equal(parsed.openingBalance, 150000);
        assert.equal(parsed.closingBalance, 92450);
        assert.equal(parsed.transactions.length, 90);
        assert.ok(mock.getCallCount() >= 2, 'Expected multi-chunk Gemini execution inside single HTTP request');

        // Confirm zero OWealth mirror rows leaked through
        assert.equal(
          parsed.transactions.some((t) => t.narration.toLowerCase().includes('owealth withdrawal')),
          false
        );
        // Confirm real OWealth Interest WAS preserved as CREDIT
        const interestRows = parsed.transactions.filter((t) =>
          t.narration.includes('OWealth Interest Payout')
        );
        assert.equal(interestRows.length, 15);
        assert.ok(interestRows.every((t) => t.type === 'CREDIT'));

        // Confirm accurate debit/credit directions & categorization engine integration
        const grocery = parsed.transactions.find((t) => t.narration.includes('Shoprite'));
        assert.ok(grocery);
        assert.equal(grocery.type, 'DEBIT');
        assert.equal(grocery.category, 'FOOD');

        const bolt = parsed.transactions.find((t) => t.narration.includes('Bolt Ride'));
        assert.ok(bolt);
        assert.equal(bolt.type, 'DEBIT');
        assert.equal(bolt.category, 'TRANSPORT');

        const mtn = parsed.transactions.find((t) => t.narration.includes('MTN Airtime'));
        assert.ok(mtn);
        assert.equal(mtn.type, 'DEBIT');
        assert.equal(mtn.category, 'DATA_AIRTIME');

        const ekedc = parsed.transactions.find((t) => t.narration.includes('EKEDC Electricity'));
        assert.ok(ekedc);
        assert.equal(ekedc.type, 'DEBIT');
        assert.equal(ekedc.category, 'POWER_FUEL');

        const salary = parsed.transactions.find((t) => t.narration.includes('Salary'));
        assert.ok(salary);
        assert.equal(salary.type, 'CREDIT');
        assert.ok(salary.amount > 0);

        // Confirm issuer account identifier and references preserved
        assert.equal(grocery.accountIdentifier, '7766');
        assert.ok(grocery.transactionRef && grocery.transactionRef.startsWith('202604'));
        assert.ok(grocery.sessionId && grocery.sessionId.length >= 20);
      } finally {
        await srv.close();
      }
    }
  );

  await runCase(
    '5. OPay duplicate detection flags re-imported rows as confirmed duplicates while keeping distinct same-day transactions separate',
    async () => {
      const mock = createDeterministicStatementMock();
      const srv = await startHarness(mock.client);
      try {
        const fixture = buildSyntheticOpayMultiPageFixture(12);
        const opayFile = new File(
          [buildMultiPageSyntheticPdf(fixture.pages)],
          'opay-dedup-test.pdf',
          { type: 'application/pdf' }
        );
        const parsed = await parseStatementWithAiOcr(opayFile, undefined, undefined, null, {
          getIdToken: async () => signLocalTestJwt('uid_opay_dedup'),
          fetchImpl: makeLocalFetch(srv.baseUrl)
        });

        // First import against empty ledger: zero duplicates
        const firstAssessments = evaluateDuplicateCandidates(parsed.transactions, []);
        assert.ok(firstAssessments.every((a) => a.confidence === 'none'));

        // Simulate saved ledger from first import
        const savedLedger: TransactionEntity[] = parsed.transactions.map((t, idx) => ({
          ...t,
          id: 5000 + idx
        }));

        // Second import of same OPay PDF: every row is a confirmed duplicate via sessionId/transactionRef
        const secondAssessments = evaluateDuplicateCandidates(parsed.transactions, savedLedger);
        assert.ok(secondAssessments.every((a) => a.confidence === 'confirmed'));
      } finally {
        await srv.close();
      }
    }
  );

  await runCase(
    '6. Scanned/footer-only OPay PDF automatically falls back to binary PDF upload and succeeds',
    async () => {
      const mock = createDeterministicStatementMock();
      const srv = await startHarness(mock.client);
      try {
        const pdfBytes = buildMultiPageSyntheticPdf([
          ['OPay Digital Services Limited is licensed by the Central Bank of Nigeria and insured by NDIC.']
        ]);
        const scannedOpayFile = new File([pdfBytes], 'opay-scanned.pdf', {
          type: 'application/pdf'
        });

        const parsed = await parseStatementWithAiOcr(scannedOpayFile, undefined, undefined, null, {
          getIdToken: async () => signLocalTestJwt('uid_opay_scanned'),
          fetchImpl: makeLocalFetch(srv.baseUrl)
        });

        assert.equal(parsed.bankName, 'OPay');
        assert.equal(parsed.transactions.length, 1);
        assert.deepEqual(mock.getSeenChunkPayloads(), ['[BINARY_PDF]']);
      } finally {
        await srv.close();
      }
    }
  );

  await runCase(
    '7. Pocket statement regression & sequential review queue with OPay + Pocket preserves both imports in order',
    async () => {
      const mock = createDeterministicStatementMock();
      const srv = await startHarness(mock.client);
      try {
        const pocketFixture = buildSyntheticPocketFixture();
        const opayFixture = buildSyntheticOpayMultiPageFixture(6);

        const pocketFile = new File(
          [buildMultiPageSyntheticPdf(pocketFixture.pages)],
          'pocket-apr-2026.pdf',
          { type: 'application/pdf' }
        );
        const opayFile = new File(
          [buildMultiPageSyntheticPdf(opayFixture.pages)],
          'opay-apr-2026.pdf',
          { type: 'application/pdf' }
        );

        const reviewQueue: StatementParseResult[] = [];
        const pocketResult = await parseStatementWithAiOcr(pocketFile, undefined, undefined, null, {
          getIdToken: async () => signLocalTestJwt('uid_queue_test'),
          fetchImpl: makeLocalFetch(srv.baseUrl)
        });
        assert.equal(mock.getCallCount(), 1, 'Pocket single-page statement should invoke Gemini exactly once');
        reviewQueue.push(pocketResult);

        const opayResult = await parseStatementWithAiOcr(opayFile, undefined, undefined, null, {
          getIdToken: async () => signLocalTestJwt('uid_queue_test'),
          fetchImpl: makeLocalFetch(srv.baseUrl)
        });
        reviewQueue.push(opayResult);

        assert.equal(reviewQueue.length, 2);
        assert.equal(reviewQueue[0].bankName, 'Pocket by PiggyVest');
        assert.equal(reviewQueue[0].transactions.length, 3);
        assert.equal(reviewQueue[0].openingBalance, 40000);
        assert.equal(reviewQueue[0].closingBalance, 58500);
        assert.equal(reviewQueue[1].bankName, 'OPay');
        assert.equal(reviewQueue[1].transactions.length, 6);
      } finally {
        await srv.close();
      }
    }
  );

  await runCase(
    '8. Security protections & privacy-safe diagnostics remain intact (auth, 100KB cap, no PII/key leakage in logs)',
    async () => {
      const failingClient: StatementGeminiClient = {
        generateStatementJson: async () => {
          const err = new Error('503 UNAVAILABLE high demand') as Error & { status?: number };
          err.status = 503;
          throw err;
        }
      };
      const srv = await startHarness(failingClient);
      try {
        // Unauthenticated request rejected before Gemini
        const unauthRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', origin: ALLOWED_ORIGIN },
          body: JSON.stringify({ extractedText: 'OPay statement '.repeat(10), fileName: 'opay.pdf' })
        });
        assert.equal(unauthRes.status, 401);

        // Oversized >100KB text rejected with 413
        const oversizedRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: ALLOWED_ORIGIN,
            Authorization: `Bearer ${signLocalTestJwt('uid_sec_check')}`
          },
          body: JSON.stringify({ extractedText: 'X'.repeat(100_050), fileName: 'huge-opay.pdf' })
        });
        assert.equal(oversizedRes.status, 413);

        // Trigger Gemini failure with synthetic narration & account — confirm logs expose stage metadata ONLY (zero PII)
        const failRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: ALLOWED_ORIGIN,
            Authorization: `Bearer ${signLocalTestJwt('uid_sec_check')}`
          },
          body: JSON.stringify({
            extractedText:
              'OPay Account 8099887766 SecretNameXYZ 2026 Apr 01 Transfer to PrivateMerchant999 -4500.00',
            fileName: 'opay.pdf'
          })
        });
        assert.equal(failRes.status, 503);
        const joinedLogs = srv.logs.join('\n');
        assert.ok(joinedLogs.includes('statement_parse_attempt_failed'));
        assert.ok(joinedLogs.includes('statement_parse_failed'));
        assert.equal(joinedLogs.includes('8099887766'), false);
        assert.equal(joinedLogs.includes('SecretNameXYZ'), false);
        assert.equal(joinedLogs.includes('PrivateMerchant999'), false);
        assert.equal(joinedLogs.includes('test-opay-key-never-logged'), false);
      } finally {
        await srv.close();
      }
    }
  );

  console.log(`\nPASS: All ${passed} / ${passed} synthetic OPay & Pocket statement tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
