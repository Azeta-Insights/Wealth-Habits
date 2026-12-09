import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApiApp, type StatementGeminiClient } from '../server/apiApp';
import { createFirebaseTokenVerifier } from '../server/firebaseTokenVerifier';
import {
  CLIENT_MAX_EXTRACTED_TEXT_CHARS,
  parseStatementWithAiOcr
} from '../src/utils/aiStatementParser';
import { evaluateDuplicateCandidates } from '../src/utils/duplicateDetection';
import { parseStatementPdf } from '../src/utils/pdfStatementParser';
import { isStatementImportError } from '../src/utils/statementNormalization';
import {
  buildStructuredPdfDocumentFromText,
  compactStatementExtractedText,
  tryParseStructuredPdfStatement
} from '../src/utils/structuredPdfStatementParser';
import type { TransactionEntity } from '../src/types';

// Ephemeral RSA keypair strictly for local test JWT verification (NOT real credentials)
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_KEY_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const TEST_PROJECT_ID = 'wealthhabitsapp';
const TEST_KID = 'structured-pdf-test-kid';
const ALLOWED_ORIGIN = 'https://wealthhabits.test';

function signLocalTestJwt(sub = 'uid_structured_tester'): string {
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

function escapePdfText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

interface PdfPositionedText {
  x: number;
  y: number;
  text: string;
}

/**
 * Build a genuine multi-page PDF-1.4 document supporting both single-line text rows
 * and exact X/Y positioned multi-column table cells (matching real bank PDF layout).
 */
function buildSyntheticPdf(pages: Array<string[] | PdfPositionedText[]>): Uint8Array {
  const pageIds = pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  const objects: string[] = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    `2 0 obj << /Type /Pages /Kids [${pageIds}] /Count ${pages.length} >> endobj\n`,
    '3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ];

  pages.forEach((items, idx) => {
    const pageObjId = 4 + idx * 2;
    const contentObjId = 5 + idx * 2;
    const commands: string[] = [];

    if (items.length > 0 && typeof items[0] === 'string') {
      commands.push('BT', '/F1 8 Tf', '24 760 Td');
      (items as string[]).forEach((line, lineIdx) => {
        if (lineIdx > 0) commands.push('0 -13 Td');
        commands.push(`(${escapePdfText(line)}) Tj`);
      });
      commands.push('ET');
    } else {
      for (const cell of items as PdfPositionedText[]) {
        commands.push(
          `BT /F1 8 Tf 1 0 0 1 ${cell.x} ${cell.y} Tm (${escapePdfText(cell.text)}) Tj ET`
        );
      }
    }

    const stream = commands.join('\n');
    objects.push(
      `${pageObjId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 1100 820] /Contents ${contentObjId} 0 R /Resources << /Font << /F1 3 0 R >> >> >> endobj\n`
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

function buildRealisticOpayMultiPagePdf(realRowCount: number): {
  pdfBytes: Uint8Array;
  expectedInterestCount: number;
  expectedOpening: number;
  expectedClosing: number;
} {
  const expectedOpening = 245320.75;
  let runningBalance = expectedOpening;
  let expectedInterestCount = 0;

  const pageHeader = [
    'OPay Digital Services Limited - Account Statement',
    'Account Name: FICTIONAL CUSTOMER',
    'Wallet Account: 7099112233',
    'Period: 2026-09-18 - 2026-10-18',
    'Currency: NGN',
    'Opening Balance',
    'NGN 245,320.75'
  ];
  const tableHeader =
    'Trans. Time Value Date Description Debit/Credit(NGN) Balance After(NGN) Channel Transaction Reference';
  const footerLine =
    'OPay Digital Services Limited is licensed by the Central Bank of Nigeria and insured by NDIC.';

  const templates = [
    { desc: 'Transfer to Shoprite Supermarket Victoria Island', isCredit: false, kobo: 0.75 },
    { desc: 'Bolt Ride Trip Lekki Phase 1', isCredit: false, kobo: 0.5 },
    { desc: 'MTN Airtime VTU Topup', isCredit: false, kobo: 0.0 },
    { desc: 'EKEDC Prepaid Electricity Token', isCredit: false, kobo: 0.25 },
    { desc: 'Transfer from Demo Payroll Services', isCredit: true, kobo: 0.4 },
    { desc: 'OWealth Interest Payout Daily Yield', isCredit: true, kobo: 0.35 }
  ];

  const rowBlocks: string[][] = [];
  for (let i = 1; i <= realRowCount; i++) {
    const day = String(((i - 1) % 28) + 1).padStart(2, '0');
    const hr = String(8 + (i % 12)).padStart(2, '0');
    const min = String((i * 11) % 60).padStart(2, '0');
    const tpl = templates[(i - 1) % templates.length];
    const amtNum = Number((1000 + i * 137 + tpl.kobo).toFixed(2));
    const amtFormatted = amtNum.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
    const ref = `202610${day}${String(i).padStart(10, '0')}`;
    const sess = `1000042610${day}${String(i).padStart(14, '0')}`;

    if (tpl.desc.includes('OWealth Interest')) {
      expectedInterestCount++;
    }

    // Add realistic OWealth internal mirror rows before debits and on select credits
    if (!tpl.isCredit) {
      const mirrorBal = runningBalance.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
      rowBlocks.push([
        `2026 Oct ${day} ${hr}:${min}:09 ${day} Oct 2026 OWealth Withdrawal(Transaction Payment) +${amtFormatted} ${mirrorBal} E-Channel ${ref}M`
      ]);
    } else if (i % 5 === 0) {
      const mirrorBal = runningBalance.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
      rowBlocks.push([
        `2026 Oct ${day} ${hr}:${min}:15 ${day} Oct 2026 Auto-save to OWealth Balance -${amtFormatted} ${mirrorBal} E-Channel ${ref}S`
      ]);
    }

    runningBalance = Number(
      (tpl.isCredit ? runningBalance + amtNum : Math.max(100, runningBalance - amtNum)).toFixed(2)
    );
    const balFormatted = runningBalance.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });

    // Include wrapped multi-line timestamps and wrapped narrations on every 4th row
    if (i % 4 === 0) {
      rowBlocks.push([
        `2026 Oct ${day} ${day} Oct 2026 ${tpl.desc} #${i} ${tpl.isCredit ? '+' : '-'}${amtFormatted} ${balFormatted} Mobile ${ref}`,
        `${hr}:${min}:10 Branch Lagos Session ID: ${sess}`
      ]);
    } else {
      rowBlocks.push([
        `2026 Oct ${day} ${hr}:${min}:10 ${day} Oct 2026 ${tpl.desc} #${i} Session ID: ${sess} ${tpl.isCredit ? '+' : '-'}${amtFormatted} ${balFormatted} Mobile ${ref}`
      ]);
    }
  }

  const expectedClosing = runningBalance;
  const closingFormatted = expectedClosing.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  // Pack rows onto multi-page PDF with repeated table headers and footers
  const pages: string[][] = [];
  let currentLines: string[] = [
    ...pageHeader,
    'Closing Balance',
    `NGN ${closingFormatted}`,
    tableHeader
  ];

  for (const block of rowBlocks) {
    if (currentLines.length + block.length + 2 > 50) {
      currentLines.push(`Page ${pages.length + 1}`, footerLine);
      pages.push(currentLines);
      currentLines = [tableHeader];
    }
    currentLines.push(...block);
  }
  currentLines.push(`Page ${pages.length + 1}`, footerLine);
  pages.push(currentLines);

  return {
    pdfBytes: buildSyntheticPdf(pages),
    expectedInterestCount,
    expectedOpening,
    expectedClosing
  };
}

function buildPositionedTwoColumnBlankCellOpayPdf(): Uint8Array {
  // Real PDF coordinate layout: separate Debit and Credit columns where empty cells are completely BLANK (no "--")
  const page1: PdfPositionedText[] = [
    { x: 30, y: 780, text: 'OPay Digital Services Limited - Wallet Statement' },
    { x: 30, y: 762, text: 'Account Number: 7041515847' },
    { x: 30, y: 744, text: 'Opening Balance: NGN 100,000.00  Closing Balance: NGN 137,874.25' },
    // Column headers at distinct X coordinates
    { x: 30, y: 716, text: 'Trans. Time' },
    { x: 135, y: 716, text: 'Value Date' },
    { x: 210, y: 716, text: 'Description' },
    { x: 430, y: 716, text: 'Debit(NGN)' },
    { x: 520, y: 716, text: 'Credit(NGN)' },
    { x: 615, y: 716, text: 'Balance After(NGN)' },
    { x: 730, y: 716, text: 'Channel' },
    { x: 800, y: 716, text: 'Transaction Reference' },

    // Row 1: OWealth mirror (should be excluded!)
    { x: 30, y: 690, text: '2026 Oct 10 09:00:01' },
    { x: 135, y: 690, text: '10 Oct 2026' },
    { x: 210, y: 690, text: 'OWealth Withdrawal(Transaction Payment)' },
    { x: 520, y: 690, text: '12,450.50' },
    { x: 615, y: 690, text: '100,000.00' },
    { x: 730, y: 690, text: 'E-Channel' },
    { x: 800, y: 690, text: '2610100001M' },

    // Row 2: Debit (blank Credit cell!) + wrapped description
    { x: 30, y: 664, text: '2026 Oct 10 09:00:02' },
    { x: 135, y: 664, text: '10 Oct 2026' },
    { x: 210, y: 664, text: 'POS Purchase Chicken Republic' },
    { x: 430, y: 664, text: '12,450.50' },
    { x: 615, y: 664, text: '87,549.50' },
    { x: 730, y: 664, text: 'POS' },
    { x: 800, y: 664, text: '261010000001' },
    { x: 210, y: 650, text: 'Lekki Admiralty Way Terminal 44' },

    // Row 3: Credit (blank Debit cell!)
    { x: 30, y: 624, text: '2026 Oct 12 14:15:30' },
    { x: 135, y: 624, text: '12 Oct 2026' },
    { x: 210, y: 624, text: 'Transfer from Acme Payroll Monthly' },
    { x: 520, y: 624, text: '50,000.00' },
    { x: 615, y: 624, text: '137,549.50' },
    { x: 730, y: 624, text: 'Mobile' },
    { x: 800, y: 624, text: '261012000002' },

    // Row 4: OWealth Interest (Credit, blank Debit cell — MUST BE KEPT!)
    { x: 30, y: 598, text: '2026 Oct 13 00:05:00' },
    { x: 135, y: 598, text: '13 Oct 2026' },
    { x: 210, y: 598, text: 'OWealth Interest' },
    { x: 520, y: 598, text: '324.75' },
    { x: 615, y: 598, text: '137,874.25' },
    { x: 730, y: 598, text: 'System' },
    { x: 800, y: 598, text: '261013000003' }
  ];

  return buildSyntheticPdf([page1]);
}

function buildSyntheticGtbankMultiPagePdf(): Uint8Array {
  const page1 = [
    'Guaranty Trust Bank (GTBank) - Account Statement',
    'Account Name: FICTIONAL USER  Account Number: 0123456789',
    'Currency: NGN  Period: 01 Oct 2026 - 18 Oct 2026',
    'Opening Balance: 500,000.00  Closing Balance: 662,349.50',
    'Trans Date | Value Date | Reference | Narration | Debit | Credit | Balance',
    '01/10/2026 | 01/10/2026 | GTB2026100101 | Opening Balance Brought Forward | -- | -- | 500,000.00',
    '02/10/2026 | 02/10/2026 | GTB2026100201 | NIP Transfer from Fictional Employer Salary | -- | 200,000.00 | 700,000.00',
    '05/10/2026 | 05/10/2026 | GTB2026100501 | POS Purchase SPAR Supermarket Ikoyi',
    'Lagos Card 5399****1234',
    '| 25,650.50 | -- | 674,349.50',
    'Page 1 of 2'
  ];
  const page2 = [
    'Trans Date | Value Date | Reference | Narration | Debit | Credit | Balance',
    '08/10/2026 | 08/10/2026 | GTB2026100801 | Uber Trip Victoria Island | 12,000.00 | -- | 662,349.50',
    '18/10/2026 | 18/10/2026 | GTB2026101899 | Closing Balance Carried Forward | -- | -- | 662,349.50',
    'Page 2 of 2'
  ];

  // Put SPAR row cleanly on one pipe row + wrapped narration continuation line (as pdfjs extracts)
  page1[7] = '05/10/2026 | 05/10/2026 | GTB2026100501 | POS Purchase SPAR Supermarket Ikoyi | 25,650.50 | -- | 674,349.50';
  page1[8] = 'Lagos Terminal 8821';
  page1.splice(9, 1);

  return buildSyntheticPdf([page1, page2]);
}

function buildSyntheticPocketPdf(): Uint8Array {
  const page1 = [
    'Pocket by PiggyVest Account Statement',
    'Account Number: 0000554433  Period: 01 Apr 2026 - 30 Apr 2026',
    'Opening Balance: 40,000.00  Closing Balance: 58,500.00',
    'Date | Description | Debit | Credit | Balance',
    '02 Apr 2026 | Transfer from Demo Payroll | -- | 35,000.00 | 75,000.00',
    '05 Apr 2026 | Uber Ride Lekki | 6,500.00 | -- | 68,500.00',
    '10 Apr 2026 | Chicken Republic Lunch | 10,000.00 | -- | 58,500.00'
  ];
  return buildSyntheticPdf([page1]);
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
    getGeminiKeys: () => ['secret-gemini-key-must-never-leak'],
    geminiClient: mockClient,
    allowedOrigins: [ALLOWED_ORIGIN],
    env: { NODE_ENV: 'production' },
    rateLimits: { windowMs: 60_000, ipMax: 100, userMax: 50, anonMax: 20, maxConcurrentPerUser: 4 },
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

/**
 * Simulate the preview reverse proxy behavior from /etc/nginx/nginx.conf:
 * `proxy_intercept_errors on; error_page 502 503 504 = /warmup.html;`
 */
function makeSimulatedNginxProxyFetch(baseUrl: string): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
    const upstreamRes = await fetch(url, {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string>),
        origin: ALLOWED_ORIGIN
      }
    });

    if (upstreamRes.status === 502 || upstreamRes.status === 503 || upstreamRes.status === 504) {
      return new Response('<!doctype html><html><body>Starting preview server...</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    return upstreamRes;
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
    '1. Multi-page synthetic OPay PDF (120 rows + wrapped narrations + OWealth mirrors + OWealth Interest + kobo) parses 100% locally with 0 Gemini calls and exact dedup',
    async () => {
      let fetchCalled = 0;
      const fixture = buildRealisticOpayMultiPagePdf(120);
      const opayFile = new File(
        [fixture.pdfBytes],
        'FICTIONAL CUSTOMER_7099112233_20261018221322.pdf',
        { type: 'application/pdf' }
      );

      const parsed = await parseStatementPdf(opayFile, undefined, undefined, 'Fictional Customer', {
        getIdToken: async () => {
          throw new Error('Auth token should NOT be needed when local structured extraction succeeds');
        },
        fetchImpl: async () => {
          fetchCalled++;
          throw new Error('Gemini network call should NOT occur for high-confidence structured OPay PDF');
        }
      });

      assert.equal(fetchCalled, 0, 'Expected ZERO Gemini/network calls');
      assert.equal(parsed.extractionMethod, 'local_structured_pdf');
      assert.equal(parsed.bankName, 'OPay');
      assert.equal(parsed.currency, 'NGN');
      assert.equal(parsed.openingBalance, fixture.expectedOpening);
      assert.equal(parsed.closingBalance, fixture.expectedClosing);
      assert.equal(parsed.transactions.length, 120, 'All 120 real OPay rows must be extracted with 0 omissions');

      // Zero OWealth internal mirror rows leaked
      assert.equal(
        parsed.transactions.some((t) =>
          /owealth withdrawal|auto-save to owealth|owealth deposit/i.test(t.narration)
        ),
        false
      );

      // All legitimate OWealth Interest rows preserved as CREDIT with exact kobo precision
      const interestRows = parsed.transactions.filter((t) =>
        t.narration.includes('OWealth Interest Payout')
      );
      assert.equal(interestRows.length, fixture.expectedInterestCount);
      assert.ok(interestRows.every((t) => t.type === 'CREDIT'));
      assert.ok(interestRows.every((t) => Math.round((t.amount % 1) * 100) === 35));

      // Verify wrapped multi-line narration + wrapped timestamp merged properly (row #4)
      const row4 = parsed.transactions.find((t) => t.narration.includes('#4 '));
      assert.ok(row4, 'Row #4 must exist');
      assert.ok(row4.narration.includes('Branch Lagos'), 'Wrapped narration line must be preserved');
      assert.ok(row4.sessionId && row4.sessionId.startsWith('1000042610'));
      assert.ok(row4.transactionRef && row4.transactionRef.startsWith('202610'));
      assert.equal(row4.accountIdentifier, '2233');
      const d4 = new Date(row4.timestamp);
      assert.equal(d4.getSeconds(), 10, 'Wrapped HH:MM:SS time must be merged into timestamp');

      // Verify kobo precision on debits and credits
      const row1 = parsed.transactions.find((t) => t.narration.includes('#1 '));
      assert.ok(row1);
      assert.equal(row1.type, 'DEBIT');
      assert.equal(row1.amount, 1137.75);
      assert.equal(row1.category, 'FOOD');

      const row5 = parsed.transactions.find((t) => t.narration.includes('#5 '));
      assert.ok(row5);
      assert.equal(row5.type, 'CREDIT');
      assert.equal(row5.amount, 1685.4);

      // Re-import duplicate detection: 0 duplicates initially, 120/120 confirmed on re-import
      const firstPass = evaluateDuplicateCandidates(parsed.transactions, []);
      assert.ok(firstPass.every((a) => a.confidence === 'none'));

      const savedLedger: TransactionEntity[] = parsed.transactions.map((t, idx) => ({
        ...t,
        id: 8000 + idx
      }));
      const secondPass = evaluateDuplicateCandidates(parsed.transactions, savedLedger);
      assert.ok(secondPass.every((a) => a.confidence === 'confirmed'));
    }
  );

  await runCase(
    '2. Large >100 KB multi-page OPay PDF (220 transactions) completes 100% locally with zero silent truncation',
    async () => {
      const fixture = buildRealisticOpayMultiPagePdf(220);
      const largeOpayFile = new File([fixture.pdfBytes], 'OPay_220_Rows_Large.pdf', {
        type: 'application/pdf'
      });

      const parsed = await parseStatementPdf(largeOpayFile, undefined, undefined, null, {
        fetchImpl: async () => {
          throw new Error('Large structured OPay PDF should not invoke Gemini');
        }
      });

      assert.equal(parsed.extractionMethod, 'local_structured_pdf');
      assert.equal(parsed.transactions.length, 220, 'All 220 transactions must be preserved without 95 KB truncation');
      assert.equal(parsed.openingBalance, fixture.expectedOpening);
      assert.equal(parsed.closingBalance, fixture.expectedClosing);
    }
  );

  await runCase(
    '3. Coordinate-positioned two-column OPay PDF with blank empty Debit/Credit cells resolves exact directions, kobo, wrapped narrations, and excludes mirrors',
    async () => {
      const pdfBytes = buildPositionedTwoColumnBlankCellOpayPdf();
      const file = new File([pdfBytes], 'FICTIONAL_7041515847_20261018221322.pdf', {
        type: 'application/pdf'
      });

      const parsed = await parseStatementPdf(file, undefined, undefined, null, {
        fetchImpl: async () => {
          throw new Error('Should parse locally via column coordinates');
        }
      });

      assert.equal(parsed.extractionMethod, 'local_structured_pdf');
      assert.equal(parsed.bankName, 'OPay');
      assert.equal(parsed.openingBalance, 100000);
      assert.equal(parsed.closingBalance, 137874.25);
      assert.equal(parsed.transactions.length, 3);

      const posRow = parsed.transactions[0];
      assert.equal(posRow.type, 'DEBIT');
      assert.equal(posRow.amount, 12450.5);
      assert.ok(posRow.narration.includes('Chicken Republic'));
      assert.ok(posRow.narration.includes('Lekki Admiralty Way Terminal 44'));
      assert.equal(posRow.transactionRef, '261010000001');
      assert.equal(posRow.accountIdentifier, '5847');

      const payrollRow = parsed.transactions[1];
      assert.equal(payrollRow.type, 'CREDIT');
      assert.equal(payrollRow.amount, 50000);

      const interestRow = parsed.transactions[2];
      assert.equal(interestRow.type, 'CREDIT');
      assert.equal(interestRow.amount, 324.75);
      assert.ok(interestRow.narration.includes('OWealth Interest'));
    }
  );

  await runCase(
    '4. Other structured bank format (GTBank multi-page PDF) and Pocket PDF both parse accurately without regression',
    async () => {
      const gtbFile = new File([buildSyntheticGtbankMultiPagePdf()], 'gtbank-oct-2026.pdf', {
        type: 'application/pdf'
      });
      const gtbParsed = await parseStatementPdf(gtbFile, undefined, undefined, null, {
        fetchImpl: async () => {
          throw new Error('GTBank structured PDF should parse locally');
        }
      });

      assert.equal(gtbParsed.extractionMethod, 'local_structured_pdf');
      assert.equal(gtbParsed.bankName, 'GTBank');
      assert.equal(gtbParsed.openingBalance, 500000);
      assert.equal(gtbParsed.closingBalance, 662349.5);
      assert.equal(gtbParsed.transactions.length, 3);
      assert.equal(gtbParsed.transactions[0].type, 'CREDIT');
      assert.equal(gtbParsed.transactions[0].amount, 200000);
      assert.equal(gtbParsed.transactions[1].type, 'DEBIT');
      assert.equal(gtbParsed.transactions[1].amount, 25650.5);
      assert.ok(gtbParsed.transactions[1].narration.includes('SPAR Supermarket'));
      assert.ok(gtbParsed.transactions[1].narration.includes('Lagos Terminal 8821'));
      assert.equal(gtbParsed.transactions[2].type, 'DEBIT');
      assert.equal(gtbParsed.transactions[2].amount, 12000);

      const pocketFile = new File([buildSyntheticPocketPdf()], 'pocket-apr-2026.pdf', {
        type: 'application/pdf'
      });
      const pocketParsed = await parseStatementPdf(pocketFile, undefined, undefined, null, {
        fetchImpl: async () => {
          throw new Error('Pocket structured PDF should parse locally');
        }
      });

      assert.equal(pocketParsed.extractionMethod, 'local_structured_pdf');
      assert.equal(pocketParsed.bankName, 'Pocket by PiggyVest');
      assert.equal(pocketParsed.openingBalance, 40000);
      assert.equal(pocketParsed.closingBalance, 58500);
      assert.equal(pocketParsed.transactions.length, 3);
      assert.equal(pocketParsed.totalCredits, 35000);
      assert.equal(pocketParsed.totalDebits, 16500);
    }
  );

  await runCase(
    '5. Confidence gate fails closed on ambiguous/incomplete PDFs and falls back cleanly to Gemini without silent partial results',
    async () => {
      // 5A: Corrupted row inside an otherwise structured OPay table -> confidence gate MUST reject
      const partialDoc = buildStructuredPdfDocumentFromText(
        [
          'OPay Digital Services Limited - Account Statement',
          'Opening Balance: NGN 50,000.00',
          'Trans. Time | Value Date | Description | Debit/Credit(NGN) | Balance After(NGN) | Channel | Transaction Reference',
          '2026 Oct 01 09:00:00 | 01 Oct 2026 | Shoprite Groceries | -4,500.00 | 45,500.00 | Mobile | 202610010001',
          '2026 Oct 02 10:15:00 | 02 Oct 2026 | Corrupted Unparseable Row With Missing Amount | ??? | ??? | Mobile | 202610020002'
        ].join('\n')
      );
      const gateOutcome = tryParseStructuredPdfStatement(partialDoc, 'opay-partial.pdf');
      assert.equal(gateOutcome.accepted, false, 'Confidence gate MUST reject when any row fails parsing');
      assert.ok(gateOutcome.reason.startsWith('unparsed_rows_detected'));

      // 5B: End-to-end fallback to Gemini when structure is free-form / ambiguous
      let geminiCalls = 0;
      const srv = await startHarness({
        generateStatementJson: async () => {
          geminiCalls++;
          return {
            finishReason: 'STOP',
            text: JSON.stringify({
              bankName: 'Wema Bank',
              currency: 'NGN',
              transactions: [
                {
                  date: '2026-10-03',
                  narration: 'ALAT Transfer to Coffee Shop',
                  amount: 3500,
                  type: 'DEBIT'
                }
              ]
            })
          };
        }
      });

      try {
        const unstructuredPdf = buildSyntheticPdf([
          [
            'Wema Bank ALAT Activity Summary October 2026',
            'On Oct 3 2026 you spent NGN 3,500.00 at Coffee Shop Lagos via mobile transfer.'
          ]
        ]);
        const file = new File([unstructuredPdf], 'alat-summary.pdf', { type: 'application/pdf' });
        const result = await parseStatementPdf(file, undefined, undefined, null, {
          getIdToken: async () => signLocalTestJwt('uid_fallback_test'),
          fetchImpl: makeSimulatedNginxProxyFetch(srv.baseUrl)
        });

        assert.equal(geminiCalls, 1, 'Expected automatic Gemini fallback for unstructured PDF');
        assert.equal(result.extractionMethod, 'ai_text');
        assert.equal(result.bankName, 'Wema Bank');
        assert.equal(result.transactions.length, 1);
        assert.equal(result.transactions[0].amount, 3500);
      } finally {
        await srv.close();
      }
    }
  );

  await runCase(
    '6. Pre-pruning compacts OWealth mirrors & repeated boilerplate before the 95 KB cap, and refuses silent truncation when still oversized',
    async () => {
      // 6A: Mirror + boilerplate heavy text shrinks below 95 KB after compaction
      const repeatedFooter =
        'OPay Digital Services Limited is licensed by the Central Bank of Nigeria and insured by NDIC. Please review carefully.';
      const mirrorLines = Array.from(
        { length: 700 },
        (_, i) =>
          `2026 Oct 01 09:00:${String(i % 60).padStart(2, '0')} | 01 Oct 2026 | OWealth Withdrawal(Transaction Payment) | +2,500.00 | 80,000.00 | E-Channel | MIRROR${i}`
      );
      const realLines = [
        'OPay Digital Services Limited - Account Statement',
        '2026 Oct 01 09:00:10 | 01 Oct 2026 | Shoprite Groceries | -2,500.00 | 77,500.00 | Mobile | REAL0001'
      ];
      const rawHeavy = [
        ...realLines,
        ...mirrorLines,
        ...Array.from({ length: 200 }, () => repeatedFooter)
      ].join('\n');
      assert.ok(rawHeavy.length > CLIENT_MAX_EXTRACTED_TEXT_CHARS);

      const { compactedText, removedLines } = compactStatementExtractedText(rawHeavy);
      assert.ok(compactedText.length < CLIENT_MAX_EXTRACTED_TEXT_CHARS);
      assert.ok(removedLines >= 890);
      assert.ok(compactedText.includes('Shoprite Groceries'));
      assert.equal(compactedText.includes('OWealth Withdrawal(Transaction Payment)'), false);

      // 6B: Truly oversized unstructured text (>95 KB even after compaction) throws explicit error instead of silent truncation
      const hugeUniqueText = Array.from(
        { length: 1_500 },
        (_, i) =>
          `2026-10-${String((i % 28) + 1).padStart(2, '0')} Unique Unstructured Narrative Entry #${i} Paid NGN ${(100 + i).toFixed(2)} DEBIT Ref UNIQ${String(i).padStart(8, '0')}`
      ).join('\n');
      assert.ok(hugeUniqueText.length > CLIENT_MAX_EXTRACTED_TEXT_CHARS);

      const dummyPdf = new File([buildSyntheticPdf([['Header']])], 'huge-unstructured.pdf', {
        type: 'application/pdf'
      });
      await assert.rejects(
        () =>
          parseStatementWithAiOcr(dummyPdf, undefined, undefined, null, {
            getIdToken: async () => signLocalTestJwt('uid_truncation_guard'),
            extractPdfText: async () => hugeUniqueText,
            fetchImpl: async () => {
              throw new Error('Should NOT call server with silently truncated text');
            }
          }),
        (err: unknown) => {
          assert.ok(isStatementImportError(err));
          assert.equal(err.stage, 'extraction');
          assert.equal(err.code, 'statement_text_too_large');
          assert.equal(err.status, 413);
          assert.match(err.message, /without risking missing transactions|dropping trailing transactions/i);
          return true;
        }
      );
    }
  );

  await runCase(
    '7. Proxy-safe structured error envelope survives simulated Nginx 502/503/504 interception, attaches correlation IDs, preserves direct HTTP codes, and logs zero PII',
    async () => {
      let modeToFail: 'timeout' | 'transient' | 'invalid_json' = 'timeout';
      const srv = await startHarness({
        generateStatementJson: async () => {
          if (modeToFail === 'timeout') {
            const err = new Error('504 DEADLINE_EXCEEDED upstream stall') as Error & { status?: number };
            err.status = 504;
            throw err;
          }
          if (modeToFail === 'transient') {
            const err = new Error('503 UNAVAILABLE model overloaded') as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          return { finishReason: 'MAX_TOKENS', text: '{"bankName":"OPay","transactions":[' };
        }
      });

      try {
        const sensitiveText =
          'Private Statement Account 7041515847 Holder SecretPersonXYZ 2026-10-10 Transfer to ConfidentialVendor888 -4500.00 Balance 91234.56';
        const pdfFile = new File([buildSyntheticPdf([['Dummy']])], 'private_7041515847.pdf', {
          type: 'application/pdf'
        });
        const token = signLocalTestJwt('uid_proxy_error_test');
        const proxyFetch = makeSimulatedNginxProxyFetch(srv.baseUrl);

        // 7A: Timeout survives simulated Nginx proxy with exact 504 timeout error + correlation ID (NOT warmup.html 503!)
        modeToFail = 'timeout';
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
              getIdToken: async () => token,
              extractPdfText: async () => sensitiveText,
              fetchImpl: proxyFetch
            }),
          (err: unknown) => {
            assert.ok(isStatementImportError(err));
            assert.equal(err.status, 504);
            assert.equal(err.stage, 'ai_parsing');
            assert.equal(err.errorCategory, 'timeout');
            assert.ok(err.requestId && err.requestId.startsWith('stmt_'));
            assert.match(err.message, /timed out/i);
            assert.ok(err.message.includes(err.requestId!));
            return true;
          }
        );

        // 7B: Transient 503 overload survives simulated Nginx proxy with exact overload message + correlation ID
        modeToFail = 'transient';
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
              getIdToken: async () => token,
              extractPdfText: async () => sensitiveText,
              fetchImpl: proxyFetch
            }),
          (err: unknown) => {
            assert.ok(isStatementImportError(err));
            assert.equal(err.status, 503);
            assert.equal(err.errorCategory, 'transient');
            assert.ok(err.requestId && err.requestId.startsWith('stmt_'));
            assert.match(err.message, /overloaded/i);
            return true;
          }
        );

        // 7C: Invalid JSON survives simulated Nginx proxy with exact 502 unreadable message + correlation ID
        modeToFail = 'invalid_json';
        await assert.rejects(
          () =>
            parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
              getIdToken: async () => token,
              extractPdfText: async () => sensitiveText,
              fetchImpl: proxyFetch
            }),
          (err: unknown) => {
            assert.ok(isStatementImportError(err));
            assert.equal(err.status, 502);
            assert.equal(err.errorCategory, 'invalid_json');
            assert.ok(err.requestId && err.requestId.startsWith('stmt_'));
            assert.match(err.message, /unreadable response/i);
            return true;
          }
        );

        // 7D: Direct API caller WITHOUT X-Statement-Structured-Errors still gets standard HTTP 504 + X-Request-Id header
        modeToFail = 'timeout';
        const directRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: ALLOWED_ORIGIN,
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ extractedText: sensitiveText, fileName: 'direct.pdf', pageCount: 3 })
        });
        assert.equal(directRes.status, 504);
        const reqIdHeader = directRes.headers.get('x-request-id');
        assert.ok(reqIdHeader && reqIdHeader.startsWith('stmt_'));

        // 7E: Invalid metadata rejected with HTTP 400 (input validation intact)
        const badMetaRes = await fetch(`${srv.baseUrl}/api/parse-statement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: ALLOWED_ORIGIN,
            Authorization: `Bearer ${token}`,
            'X-Statement-Structured-Errors': '1'
          },
          body: JSON.stringify({ extractedText: sensitiveText, pageCount: -5 })
        });
        assert.equal(badMetaRes.status, 400);

        // 7F: Privacy-safe server logs contain operational fields ONLY (ZERO PII, account numbers, tokens, or API keys)
        const allLogs = srv.logs.join('\n');
        assert.ok(allLogs.includes('requestId=stmt_'));
        assert.ok(allLogs.includes('statement_parse_failed'));
        assert.equal(allLogs.includes('7041515847'), false);
        assert.equal(allLogs.includes('SecretPersonXYZ'), false);
        assert.equal(allLogs.includes('ConfidentialVendor888'), false);
        assert.equal(allLogs.includes('91234.56'), false);
        assert.equal(allLogs.includes('secret-gemini-key-must-never-leak'), false);
        assert.equal(allLogs.includes(token), false);
      } finally {
        await srv.close();
      }
    }
  );

  await runCase(
    '8. A4 portrait OPay PDF with 2-line wrapped table headers, side-by-side summary balance cards, and cross-page wrapped rows parses 100% locally',
    async () => {
      const a4Page1: PdfPositionedText[] = [
        { x: 30, y: 785, text: 'OPay Digital Services Limited' },
        { x: 30, y: 768, text: 'Account Statement' },
        // Side-by-side summary balance card (labels on y=742, values directly below on y=728)
        { x: 30, y: 742, text: 'Opening Balance' },
        { x: 180, y: 742, text: 'Closing Balance' },
        { x: 330, y: 742, text: 'Total Credit' },
        { x: 30, y: 728, text: 'NGN 82,400.50' },
        { x: 180, y: 728, text: 'NGN 79,575.25' },
        { x: 330, y: 728, text: 'NGN 1,200.00' },
        // 2-line wrapped column header (typical A4 portrait OPay PDF)
        { x: 30, y: 696, text: 'Trans.' },
        { x: 110, y: 696, text: 'Value' },
        { x: 185, y: 696, text: 'Description' },
        { x: 365, y: 696, text: 'Debit/Credit' },
        { x: 450, y: 696, text: 'Balance' },
        { x: 525, y: 696, text: 'Channel' },
        { x: 590, y: 696, text: 'Transaction' },
        { x: 30, y: 684, text: 'Time' },
        { x: 110, y: 684, text: 'Date' },
        { x: 365, y: 684, text: '(NGN)' },
        { x: 450, y: 684, text: 'After(NGN)' },
        { x: 590, y: 684, text: 'Reference' },
        // Row 1: Debit with wrapped timestamp + wrapped description
        { x: 30, y: 656, text: '2026 Oct 17' },
        { x: 110, y: 656, text: '17 Oct 2026' },
        { x: 185, y: 656, text: 'Transfer to Market Fresh' },
        { x: 365, y: 656, text: 'NGN -4,025.25' },
        { x: 450, y: 656, text: '78,375.25' },
        { x: 525, y: 656, text: 'Mobile' },
        { x: 590, y: 656, text: '261017990011' },
        { x: 30, y: 644, text: '16:45:12' },
        { x: 185, y: 644, text: 'Groceries Victoria Island' },
        { x: 30, y: 40, text: 'Page 1 of 2' }
      ];

      const a4Page2: PdfPositionedText[] = [
        // Repeated 2-line header on page 2
        { x: 30, y: 760, text: 'Trans.' },
        { x: 110, y: 760, text: 'Value' },
        { x: 185, y: 760, text: 'Description' },
        { x: 365, y: 760, text: 'Debit/Credit' },
        { x: 450, y: 760, text: 'Balance' },
        { x: 525, y: 760, text: 'Channel' },
        { x: 590, y: 760, text: 'Transaction' },
        { x: 30, y: 748, text: 'Time' },
        { x: 110, y: 748, text: 'Date' },
        { x: 365, y: 748, text: '(NGN)' },
        { x: 450, y: 748, text: 'After(NGN)' },
        { x: 590, y: 748, text: 'Reference' },
        // OWealth mirror on page 2 (must be excluded)
        { x: 30, y: 720, text: '2026 Oct 18 08:00:00' },
        { x: 110, y: 720, text: '18 Oct 2026' },
        { x: 185, y: 720, text: 'Auto-save to OWealth Balance' },
        { x: 365, y: 720, text: '-1,200.00' },
        { x: 450, y: 720, text: '78,375.25' },
        { x: 525, y: 720, text: 'E-Channel' },
        { x: 590, y: 720, text: '261018990022S' },
        // Legitimate OWealth Interest credit on page 2 (must be preserved!)
        { x: 30, y: 694, text: '2026 Oct 18 08:00:05' },
        { x: 110, y: 694, text: '18 Oct 2026' },
        { x: 185, y: 694, text: 'OWealth Interest' },
        { x: 365, y: 694, text: '+1,200.00' },
        { x: 450, y: 694, text: '79,575.25' },
        { x: 525, y: 694, text: 'System' },
        { x: 590, y: 694, text: '261018990023' },
        { x: 30, y: 40, text: 'Page 2 of 2' }
      ];

      const pdfBytes = buildSyntheticPdf([a4Page1, a4Page2]);
      const file = new File([pdfBytes], 'SAMPLE USER_7041515847_20261018221322.pdf', {
        type: 'application/pdf'
      });

      const parsed = await parseStatementPdf(file, undefined, undefined, null, {
        fetchImpl: async () => {
          throw new Error('A4 portrait OPay PDF should complete locally');
        }
      });

      assert.equal(parsed.extractionMethod, 'local_structured_pdf');
      assert.equal(parsed.bankName, 'OPay');
      assert.equal(parsed.openingBalance, 82400.5);
      assert.equal(parsed.closingBalance, 79575.25);
      assert.equal(parsed.transactions.length, 2);
      assert.equal(parsed.transactions[0].type, 'DEBIT');
      assert.equal(parsed.transactions[0].amount, 4025.25);
      assert.ok(parsed.transactions[0].narration.includes('Market Fresh'));
      assert.ok(parsed.transactions[0].narration.includes('Groceries Victoria Island'));
      assert.equal(parsed.transactions[0].accountIdentifier, '5847');
      assert.equal(parsed.transactions[1].type, 'CREDIT');
      assert.equal(parsed.transactions[1].amount, 1200);
      assert.ok(parsed.transactions[1].narration.includes('OWealth Interest'));
    }
  );

  await runCase(
    '9. Multi-section OPay PDF (Wallet + OWealth tables with identical-sign "Transaction" mirrors & Wallet 0.00 / OWealth balances) excludes mirrors, keeps OWealth Interest, and preserves accurate totals & balances',
    async () => {
      // Page 1: Wallet Account section with split-span summary cards reporting ₦0.00 (OWealth Auto-Save)
      const walletPage: PdfPositionedText[] = [
        { x: 30, y: 785, text: 'OPay Digital Services Limited' },
        { x: 30, y: 768, text: 'Wallet Account Statement' },
        // Split-span side-by-side summary cards ("Opening" + "Balance", "Closing" + "Balance")
        { x: 30, y: 742, text: 'Opening' },
        { x: 68, y: 742, text: 'Balance' },
        { x: 190, y: 742, text: 'Closing' },
        { x: 226, y: 742, text: 'Balance' },
        { x: 30, y: 726, text: 'NGN 0.00' },
        { x: 190, y: 726, text: 'NGN 0.00' },
        // Section 1 Table Header
        { x: 30, y: 696, text: 'Trans. Time' },
        { x: 135, y: 696, text: 'Value Date' },
        { x: 210, y: 696, text: 'Description' },
        { x: 430, y: 696, text: 'Debit/Credit(NGN)' },
        { x: 545, y: 696, text: 'Balance After(NGN)' },
        { x: 660, y: 696, text: 'Channel' },
        { x: 740, y: 696, text: 'Transaction Reference' },
        // Wallet rows (5 real transactions + 1 Wallet-side OWealth mirror)
        { x: 30, y: 668, text: '2026 Sep 18 10:15:00' },
        { x: 135, y: 668, text: '18 Sep 2026' },
        { x: 210, y: 668, text: 'OWealth Withdrawal(Transaction Payment)' },
        { x: 430, y: 668, text: '+1,200.00' },
        { x: 545, y: 668, text: '1,200.00' },
        { x: 660, y: 668, text: 'E-Channel' },
        { x: 740, y: 668, text: '260918000001M' },

        { x: 30, y: 644, text: '2026 Sep 18 10:15:01' },
        { x: 135, y: 644, text: '18 Sep 2026' },
        { x: 210, y: 644, text: 'Transfer to SAMPLE RECIPIENT' },
        { x: 430, y: 644, text: '-1,200.00' },
        { x: 545, y: 644, text: '0.00' },
        { x: 660, y: 644, text: 'Mobile' },
        { x: 740, y: 644, text: '260918000001' },

        { x: 30, y: 620, text: '2026 Sep 23 11:02:00' },
        { x: 135, y: 620, text: '23 Sep 2026' },
        { x: 210, y: 620, text: 'Airtime' },
        { x: 430, y: 620, text: '-500.00' },
        { x: 545, y: 620, text: '0.00' },
        { x: 660, y: 620, text: 'Mobile' },
        { x: 740, y: 620, text: '260923000002' },

        { x: 30, y: 596, text: '2026 Sep 25 14:20:00' },
        { x: 135, y: 596, text: '25 Sep 2026' },
        { x: 210, y: 596, text: 'Pocket transfer' },
        { x: 430, y: 596, text: '+9,999.00' },
        { x: 545, y: 596, text: '9,999.00' },
        { x: 660, y: 596, text: 'Mobile' },
        { x: 740, y: 596, text: '260925000003' },

        { x: 30, y: 572, text: '2026 Sep 28 18:45:00' },
        { x: 135, y: 572, text: '28 Sep 2026' },
        { x: 210, y: 572, text: 'Chowdeck' },
        { x: 430, y: 572, text: '-7,240.00' },
        { x: 545, y: 572, text: '0.00' },
        { x: 660, y: 572, text: 'Mobile' },
        { x: 740, y: 572, text: '260928000004' },

        { x: 30, y: 548, text: '2026 Sep 30 16:10:00' },
        { x: 135, y: 548, text: '30 Sep 2026' },
        { x: 210, y: 548, text: 'Bokku Mart' },
        { x: 430, y: 548, text: '-40,660.00' },
        { x: 545, y: 548, text: '0.00' },
        { x: 660, y: 548, text: 'POS' },
        { x: 740, y: 548, text: '260930000005' },
        { x: 30, y: 40, text: 'Page 1 of 2' }
      ];

      // Page 2: Secondary OWealth Account section with real non-zero balances, identical-sign "Transaction" mirror rows, and 1 genuine OWealth Interest credit
      const owealthPage: PdfPositionedText[] = [
        { x: 30, y: 785, text: 'OWealth Account Statement' },
        { x: 30, y: 760, text: 'Opening Balance' },
        { x: 190, y: 760, text: 'Closing Balance' },
        { x: 30, y: 744, text: 'NGN 150,000.00' },
        { x: 190, y: 744, text: 'NGN 110,811.50' },
        // Shifted column geometry for OWealth table (no Value Date column!)
        { x: 30, y: 714, text: 'Trans. Time' },
        { x: 160, y: 714, text: 'Description' },
        { x: 360, y: 714, text: 'Debit/Credit(NGN)' },
        { x: 490, y: 714, text: 'Balance After(NGN)' },
        { x: 620, y: 714, text: 'Transaction Reference' },

        // Identical-sign OWealth mirror rows for all 5 Wallet transactions
        { x: 30, y: 686, text: '2026 Sep 18 10:15:00' },
        { x: 160, y: 686, text: 'Transaction' },
        { x: 360, y: 686, text: '-1,200.00' },
        { x: 490, y: 686, text: '148,800.00' },
        { x: 620, y: 686, text: 'OW2609180001' },

        { x: 30, y: 662, text: '2026 Sep 23 11:02:00' },
        { x: 160, y: 662, text: 'Transaction' },
        { x: 360, y: 662, text: '-500.00' },
        { x: 490, y: 662, text: '148,300.00' },
        { x: 620, y: 662, text: 'OW2609230002' },

        { x: 30, y: 638, text: '2026 Sep 25 14:20:01' },
        { x: 160, y: 638, text: 'Transaction' },
        { x: 360, y: 638, text: '+9,999.00' },
        { x: 490, y: 638, text: '158,299.00' },
        { x: 620, y: 638, text: 'OW2609250003' },

        { x: 30, y: 614, text: '2026 Sep 28 18:45:00' },
        { x: 160, y: 614, text: 'Transaction' },
        { x: 360, y: 614, text: '-7,240.00' },
        { x: 490, y: 614, text: '151,059.00' },
        { x: 620, y: 614, text: 'OW2609280004' },

        { x: 30, y: 590, text: '2026 Sep 30 16:10:00' },
        { x: 160, y: 590, text: 'Transaction' },
        { x: 360, y: 590, text: '-40,660.00' },
        { x: 490, y: 590, text: '110,399.00' },
        { x: 620, y: 590, text: 'OW2609300005' },

        // Genuine OWealth Interest credit (ONLY appears in OWealth section — MUST be kept!)
        { x: 30, y: 566, text: '2026 Sep 30 23:55:00' },
        { x: 160, y: 566, text: 'OWealth Interest' },
        { x: 360, y: 566, text: '+412.50' },
        { x: 490, y: 566, text: '110,811.50' },
        { x: 620, y: 566, text: 'OW2609300006' },
        { x: 30, y: 40, text: 'Page 2 of 2' }
      ];

      const pdfBytes = buildSyntheticPdf([walletPage, owealthPage]);
      const file = new File([pdfBytes], 'SAMPLE USER_7041515847_20261018180614.pdf', {
        type: 'application/pdf'
      });

      const parsed = await parseStatementPdf(file, undefined, undefined, null, {
        fetchImpl: async () => {
          throw new Error('Multi-section OPay PDF must complete locally without Gemini');
        }
      });

      assert.equal(parsed.extractionMethod, 'local_structured_pdf');
      assert.equal(parsed.bankName, 'OPay');
      // Balances must reflect explicit OWealth summary balances instead of Wallet 0 / 0
      assert.equal(parsed.openingBalance, 150000);
      assert.equal(parsed.closingBalance, 110811.5);
      // Exactly 5 Wallet transactions + 1 OWealth Interest (ZERO generic "Transaction" mirrors!)
      assert.equal(parsed.transactions.length, 6);
      assert.equal(
        parsed.transactions.some((t) => t.narration.trim().toLowerCase() === 'transaction'),
        false,
        'No generic OWealth "Transaction" mirror rows should survive'
      );
      assert.equal(
        parsed.transactions.filter((t) => t.narration.toLowerCase().includes('owealth interest')).length,
        1,
        'Legitimate OWealth Interest credit must be preserved'
      );
      // Totals must NOT be double-counted!
      assert.equal(parsed.totalDebits, 49600);
      assert.equal(parsed.totalCredits, 10411.5);
    }
  );

  await runCase(
    '10. Unlabeled OPay secondary mirror table (no "OWealth" heading text) + date line beneath summary card still prunes mirrors 1-to-1 and never captures a date as balance',
    () => {
      const text = [
        '--- Page 1 ---',
        'OPay Digital Services Limited - Account Statement',
        'Account Number: 7041515847',
        'Opening Balance',
        '01 Sep 2026',
        'Opening Balance: NGN 55,000.00   Closing Balance: NGN 47,260.00',
        'Trans. Time | Description | Debit/Credit(NGN) | Balance After(NGN) | Reference',
        '2026 Sep 18 10:15:00 | Transfer to SAMPLE RECIPIENT | -1,200.00 | 53,800.00 | REF001',
        '2026 Sep 23 11:02:00 | Airtime | -500.00 | 53,300.00 | REF002',
        '2026 Sep 28 18:45:00 | Chowdeck | -7,240.00 | 46,060.00 | REF003',
        '2026 Sep 30 09:00:00 | Transfer from Demo Client | +1,200.00 | 47,260.00 | REF004',
        '--- Page 2 ---',
        'Account Summary',
        'Trans. Time | Description | Debit/Credit(NGN) | Balance After(NGN) | Reference',
        '2026 Sep 18 10:15:00 | Transaction | -1,200.00 | 53,800.00 | OW001',
        '2026 Sep 23 11:02:00 | Transaction | -500.00 | 53,300.00 | OW002',
        '2026 Sep 28 18:45:00 | Transaction | -7,240.00 | 46,060.00 | OW003',
        '2026 Sep 30 09:00:00 | Transaction | +1,200.00 | 47,260.00 | OW004'
      ].join('\n');

      const doc = buildStructuredPdfDocumentFromText(text);
      const outcome = tryParseStructuredPdfStatement(doc, 'OPay_7041515847_20261018.pdf');
      assert.equal(outcome.accepted, true);
      if (outcome.accepted) {
        assert.equal(outcome.result.openingBalance, 55000);
        assert.equal(outcome.result.closingBalance, 47260);
        assert.equal(outcome.result.transactions.length, 4);
        assert.equal(outcome.result.totalDebits, 8940);
        assert.equal(outcome.result.totalCredits, 1200);
        assert.equal(
          outcome.result.transactions.some((t) => t.narration.toLowerCase() === 'transaction'),
          false
        );
      }
    }
  );

  await runCase(
    '11. Confidence gate fails closed when unmirrored literal "Transaction" rows dominate or a non-OPay PDF contains an unclassified secondary table',
    () => {
      const corruptedGenericText = [
        'OPay Digital Services Limited - Account Statement',
        'Trans. Time | Description | Debit/Credit(NGN) | Balance After(NGN)',
        '2026 Sep 18 10:15:00 | Transaction | -1,200.00 | 98,800.00',
        '2026 Sep 19 11:00:00 | Transaction | -2,500.00 | 96,300.00',
        '2026 Sep 20 12:30:00 | Transaction | -3,400.00 | 92,900.00',
        '2026 Sep 21 15:00:00 | Transaction | -4,100.00 | 88,800.00'
      ].join('\n');

      const corruptedOutcome = tryParseStructuredPdfStatement(
        buildStructuredPdfDocumentFromText(corruptedGenericText),
        'OPay_corrupted.pdf'
      );
      assert.equal(corruptedOutcome.accepted, false);
      if (!corruptedOutcome.accepted) {
        assert.ok(corruptedOutcome.reason.includes('excessive_literal_transaction_rows'));
      }

      const unknownMultiTableText = [
        'Guaranty Trust Bank (GTBank) - Account Statement',
        'Trans Date | Narration | Debit | Credit | Balance',
        '01/10/2026 | POS Purchase Shoprite | 15,000.00 | -- | 85,000.00',
        'Account Summary',
        'Date | Description | Amount | Balance',
        '02/10/2026 | Unknown Secondary Table Item | -5,000.00 | 80,000.00'
      ].join('\n');

      const multiTableOutcome = tryParseStructuredPdfStatement(
        buildStructuredPdfDocumentFromText(unknownMultiTableText),
        'GTBank_multi.pdf'
      );
      assert.equal(multiTableOutcome.accepted, false);
      if (!multiTableOutcome.accepted) {
        assert.ok(multiTableOutcome.reason.includes('unclassified_secondary_section_detected'));
      }
    }
  );

  console.log(`\nPASS: All ${passed} / ${passed} structured PDF & error-visibility tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
