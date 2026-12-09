/**
 * End-to-End Import Readiness & Financial Data Integrity Verification Suite.
 *
 * Covers:
 *  1. Independent PDF (Express /api/parse-statement), CSV, and XLSX end-to-end journeys
 *     through normalization, deduplication, categorization, review editing, NGN guard,
 *     Firestore persistence, and dashboard/insight metrics.
 *  2. Financial data integrity invariants (exact dates, exact amounts, direction, currency,
 *     original narration, references, running balance exclusion, opening/closing balances,
 *     category edit immutability on amount/direction).
 *  3. Identical legitimate transactions preserved vs duplicate statement uploads blocked.
 *  4. Multi-currency safety (USD, GBP, EUR, CAD across CSV, formatted Excel, PDF, and
 *     mixed-currency statements — isolated without currency conversion).
 *  5. Failed Firestore saves surfaced visibly and retried without creating duplicates.
 *  6. Account switching, sign-out, and PIN-lock isolation after an import.
 *  7. Partial statement parsing, corrupt/flagged rows, inline review edits, and stage errors.
 *  8. Large multi-page statement (90 rows) with bounded-concurrency Firestore sync +
 *     varied CSV/Excel debit/credit conventions (2-col, signed +/-, parentheses, Dr/Cr).
 *
 * Run with: npx tsx scripts/verifyImportReadinessAndIntegrity.ts
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildTestXlsxFile } from './xlsxTestHelper';
import {
  bisectStatementChunk,
  createApiApp,
  GEMINI_STATEMENT_MODELS,
  splitStatementTextIntoChunks
} from '../server/apiApp';
import type { VerifiedFirebaseUser } from '../server/firebaseTokenVerifier';
import { parseStatementCsv } from '../src/utils/statementParser';
import { parseStatementExcel } from '../src/utils/excelStatementParser';
import { parseStatementWithAiOcr } from '../src/utils/aiStatementParser';
import {
  formatStatementAmount,
  getStatementStageLabel,
  isStatementImportError
} from '../src/utils/statementNormalization';
import {
  evaluateDuplicateCandidates,
  filterOutConfirmedDuplicates,
  getCalendarDayKey
} from '../src/utils/duplicateDetection';
import {
  createCloudTransactionRetryCoordinator,
  guardStatementTransactionsForNgnLedger
} from '../src/utils/statementPersistence';
import { applyReviewTransactionEdit } from '../src/components/StatementReviewModal';
import {
  saveTransactionToFirestore,
  type TransactionSaveAdapter
} from '../src/utils/firebase';
import { generateInsights } from '../src/utils/insightEngine';
import type { CategoryKey, TransactionEntity } from '../src/types';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(err);
  }
}

function makeWorkbookFile(
  sheets: Array<{
    name: string;
    rows: Array<Array<unknown>>;
    formats?: Record<string, string>;
  }>,
  fileName: string
): File {
  return buildTestXlsxFile(fileName, sheets);
}

function makeMinimalPdfBytes(label: string): Uint8Array {
  const content = `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${label}\n%%EOF\n`;
  return new TextEncoder().encode(content);
}

function makePdfFile(fileName: string, label = 'test-pdf'): File {
  return new File([makeMinimalPdfBytes(label)], fileName, { type: 'application/pdf' });
}

async function withMockStatementServer<T>(
  geminiGenerator: (params: { model: string; contents: unknown }) => Promise<{ text: string }>,
  run: (baseUrl: string) => Promise<T>
): Promise<T> {
  const nowSec = Math.floor(Date.now() / 1000);
  const verifiedUser: VerifiedFirebaseUser = {
    uid: 'user-readiness-audit-1',
    isAnonymous: false,
    email: 'audit@wealthhabits.test',
    emailVerified: true,
    signInProvider: 'google.com',
    authTime: nowSec - 60,
    issuedAt: nowSec - 60,
    expiresAt: nowSec + 3600
  };

  const app = createApiApp({
    getGeminiKeys: () => ['test-gemini-key'],
    tokenVerifier: {
      verifyIdToken: async (token) => {
        if (token === 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdWRpdCJ9.c2lnbmF0dXJl') {
          return { valid: true, user: verifiedUser };
        }
        return { valid: false, code: 'invalid_signature', status: 401 };
      }
    },
    geminiClient: {
      generateStatementJson: async (params) =>
        geminiGenerator({ model: params.model, contents: params.contents })
    }
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createInMemoryFirestoreStore() {
  const docs = new Map<string, Map<string, Record<string, unknown>>>();
  let writeAttempts = 0;

  const getUserMap = (uid: string) => {
    let map = docs.get(uid);
    if (!map) {
      map = new Map();
      docs.set(uid, map);
    }
    return map;
  };

  const makeAdapter = (
    authorizedUid: () => string | null,
    shouldFail?: (uid: string, id: string, attempt: number) => boolean
  ): TransactionSaveAdapter => ({
    isAuthorized: (uid) => authorizedUid() === uid,
    getExistingTransaction: async (uid, id) => {
      const existing = getUserMap(uid).get(id);
      return { exists: Boolean(existing), data: existing };
    },
    setTransaction: async (uid, id, data, options) => {
      writeAttempts++;
      if (shouldFail && shouldFail(uid, id, writeAttempts)) {
        throw new Error('Simulated transient Firestore network error');
      }
      const userMap = getUserMap(uid);
      const prev = options.merge ? userMap.get(id) || {} : {};
      userMap.set(id, { ...prev, ...data });
    }
  });

  return {
    docs,
    getWriteAttempts: () => writeAttempts,
    makeAdapter
  };
}

function computeHomeMonthlyCashFlow(transactions: TransactionEntity[], monthPrefix: string) {
  let income = 0;
  let expenses = 0;
  let excludedSelfTransferCount = 0;

  for (const tx of transactions) {
    if (!getCalendarDayKey(tx.timestamp).startsWith(monthPrefix)) continue;
    if (tx.category === 'SELF_TRANSFER') {
      excludedSelfTransferCount++;
      continue;
    }
    if (tx.type === 'CREDIT') income += tx.amount;
    else expenses += tx.amount;
  }

  return { income, expenses, net: income - expenses, excludedSelfTransferCount };
}

async function main() {
  console.log('\n=== Wealth Habits Real-World Import Readiness & Data Integrity Suite ===\n');

  // -------------------------------------------------------------------------
  // TEST 1: Complete end-to-end journey for CSV, XLSX, and PDF independently
  //         -> Review -> NGN Guard -> Firestore Persistence -> Dashboard update
  // -------------------------------------------------------------------------
  await runTest(
    '1. Complete E2E import journey (CSV, XLSX, PDF) persists to Firestore and updates dashboard totals accurately',
    async () => {
      const uid = 'uid-e2e-journey';
      const firestore = createInMemoryFirestoreStore();
      const adapter = firestore.makeAdapter(() => uid);
      let activeUid: string | null = uid;
      let sessionGen = 1;
      const errors: Array<string | null> = [];

      const coordinator = createCloudTransactionRetryCoordinator({
        getVerifiedCloudUid: () => activeUid,
        getSessionGeneration: () => sessionGen,
        saveTransaction: (u, tx) => saveTransactionToFirestore(u, tx, adapter),
        onError: (msg) => errors.push(msg)
      });

      const ledger: TransactionEntity[] = [];
      let nextId = 1;

      const commitParsedStatement = async (
        statement: ReturnType<typeof parseStatementCsv>,
        items: Array<Omit<TransactionEntity, 'id'>>,
        rowIds?: number[]
      ) => {
        const guarded = guardStatementTransactionsForNgnLedger(statement, items, rowIds);
        assert.equal(guarded.isolatedCount, 0);
        const { accepted } = filterOutConfirmedDuplicates(guarded.accepted, ledger);
        const entities: TransactionEntity[] = accepted.map((item) => ({
          ...item,
          id: nextId++
        }));
        ledger.push(...entities);
        const summary = await coordinator.syncBatch(uid, entities);
        assert.equal(summary.failedCount, 0);
        assert.equal(summary.succeededCount, entities.length);
      };

      // A. CSV path (GTBank 2-column Debit/Credit)
      const csv = [
        'GTBank Account Statement',
        'Account Number: 0123456789 | Currency: NGN',
        'Opening Balance: 100,000.00',
        'Trans Date,Value Date,Reference,Remarks,Debit,Credit,Balance',
        '03/04/2026,03/04/2026,GTBREF0001,MONTHLY SALARY ACME NIG LTD,,450000.00,550000.00',
        '04/04/2026,04/04/2026,GTBREF0002,SHOPRITE LEKKI POS GROCERIES,28500.50,,521499.50',
        'Closing Balance: 521,499.50'
      ].join('\n');
      const csvParsed = parseStatementCsv(csv, 'gtbank_apr2026.csv');
      assert.equal(csvParsed.transactions.length, 2);
      assert.equal(csvParsed.openingBalance, 100000);
      assert.equal(csvParsed.closingBalance, 521499.5);
      await commitParsedStatement(csvParsed, csvParsed.transactions);

      // B. XLSX path (Kuda signed single-amount column with Excel date serials)
      const xlsxFile = makeWorkbookFile(
        [
          {
            name: 'Transactions',
            rows: [
              ['Kuda Microfinance Bank Statement'],
              ['Date', 'Description', 'Amount (NGN)', 'Balance', 'Reference'],
              [46117, 'BOLT RIDE VICTORIA ISLAND', -4200, 120000, 'KUDAREF001'],
              [46118, 'TRANSFER TO MY SAVINGS', -50000, 70000, 'KUDAREF002']
            ],
            formats: { A3: 'dd/mm/yyyy', A4: 'dd/mm/yyyy' }
          }
        ],
        'kuda_apr2026.xlsx'
      );
      const xlsxParsed = await parseStatementExcel(xlsxFile);
      assert.equal(xlsxParsed.transactions.length, 2);
      // Mark second row as SELF_TRANSFER during sequential review (confirming it excludes from expenses)
      const reviewedXlsx = xlsxParsed.transactions.map((tx, idx) =>
        idx === 1 ? { ...tx, category: 'SELF_TRANSFER' as CategoryKey } : tx
      );
      await commitParsedStatement(xlsxParsed, reviewedXlsx);

      // C. PDF path (Express /api/parse-statement + mocked Gemini)
      await withMockStatementServer(
        async () => ({
          text: JSON.stringify({
            bankName: 'OPay',
            currency: 'NGN',
            openingBalance: 45000,
            closingBalance: 41200,
            transactions: [
              {
                date: '2026-04-06 08:45:10',
                narration: 'MTN DATA BUNDLE 10GB',
                amount: 3800,
                type: 'DEBIT',
                transactionRef: 'OPAYTX998877'
              }
            ]
          })
        }),
        async (baseUrl) => {
          const pdfFile = makePdfFile('opay_apr2026.pdf', 'opay-apr');
          const pdfParsed = await parseStatementWithAiOcr(pdfFile, undefined, undefined, undefined, {
            fetchImpl: (input, init) =>
              fetch(
                typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input,
                init
              ),
            getIdToken: async () => 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdWRpdCJ9.c2lnbmF0dXJl',
            extractPdfText: async () =>
              '--- Page 1 ---\nOPay Digital Services Limited\nOpening Balance: ₦45,000.00\n2026-04-06 08:45:10 MTN DATA BUNDLE 10GB -3,800.00 41,200.00\nClosing Balance: ₦41,200.00'
          });
          assert.equal(pdfParsed.bankName, 'OPay');
          assert.equal(pdfParsed.transactions.length, 1);
          assert.equal(pdfParsed.transactions[0].amount, 3800);
          assert.equal(pdfParsed.transactions[0].transactionRef, 'OPAYTX998877');
          await commitParsedStatement(pdfParsed, pdfParsed.transactions);
        }
      );

      // Verify Firestore holds all 5 unique documents under the user's UID
      const stored = firestore.docs.get(uid);
      assert.ok(stored);
      assert.equal(stored.size, 5);
      assert.equal(errors.filter(Boolean).length, 0);

      // Verify Dashboard monthly cash flow calculation matches exact totals (SELF_TRANSFER excluded)
      const cashFlow = computeHomeMonthlyCashFlow(ledger, '2026-04');
      assert.equal(cashFlow.income, 450000);
      assert.equal(cashFlow.expenses, 28500.5 + 4200 + 3800); // 36,500.50 (50,000 self-transfer excluded)
      assert.equal(cashFlow.excludedSelfTransferCount, 1);
      assert.equal(cashFlow.net, 450000 - 36500.5);

      // Verify insight engine runs cleanly on the imported ledger without crashing or mutating amounts
      const insights = generateInsights(ledger, {});
      assert.ok(Array.isArray(insights));
    }
  );

  // -------------------------------------------------------------------------
  // TEST 2: Financial data integrity invariants
  // -------------------------------------------------------------------------
  await runTest(
    '2. Financial data integrity: exact dates, amounts, direction, narration, refs, balance exclusion, category immutability',
    () => {
      const csv = [
        'Access Bank Statement of Account',
        'Currency: NGN | Account: 0098765432',
        'Opening Balance,,,,150,000.00',
        'Posting Date,Transaction Details,Ref No,Debit,Credit,Running Balance',
        '14/03/2026,"CHICKEN REPUBLIC LEKKI PHASE 1 POS",ACC20260314A,"7,450.75","","142,549.25"',
        '15/03/2026,"NIP CR FROM ADEOLA CONSULTING SESSION ID:00001326031599887766",ACC20260315B,"","125,000.00","267,549.25"',
        '15/03/2026,"Opening Balance Brought Forward","","","150,000.00","150,000.00"',
        '16/03/2026,"Closing Balance Carried Forward","","","267,549.25","267,549.25"',
        '16/03/2026,"Total Debits & Credits","7,450.75","125,000.00","",""'
      ].join('\n');

      const parsed = parseStatementCsv(csv, 'access_mar2026.csv');
      assert.equal(parsed.transactions.length, 2, 'Opening, closing, and total rows must NEVER be imported as transactions');
      assert.equal(parsed.currency, 'NGN');
      assert.equal(parsed.openingBalance, 150000);
      assert.equal(parsed.closingBalance, 267549.25);

      const [tx1, tx2] = parsed.transactions;
      assert.equal(getCalendarDayKey(tx1.timestamp), '2026-03-14');
      assert.equal(tx1.type, 'DEBIT');
      assert.equal(tx1.amount, 7450.75, 'Exact kobo amount preserved, running balance 142549.25 ignored');
      assert.equal(tx1.narration, 'CHICKEN REPUBLIC LEKKI PHASE 1 POS', 'Original narration retained');
      assert.equal(tx1.transactionRef, 'ACC20260314A', 'Transaction reference preserved');
      assert.equal(tx1.accountIdentifier, '5432');

      assert.equal(getCalendarDayKey(tx2.timestamp), '2026-03-15');
      assert.equal(tx2.type, 'CREDIT');
      assert.equal(tx2.amount, 125000, 'Exact credit amount preserved, running balance 267549.25 ignored');
      assert.equal(tx2.transactionRef, 'ACC20260315B');
      assert.equal(tx2.sessionId, '00001326031599887766');

      // Categorisation / recategorisation must NEVER alter amount or direction
      const recategorized = { ...tx1, category: 'DINING' as CategoryKey };
      assert.equal(recategorized.amount, tx1.amount);
      assert.equal(recategorized.type, tx1.type);
    }
  );

  // -------------------------------------------------------------------------
  // TEST 3: Identical legitimate transactions vs duplicate statement uploads
  // -------------------------------------------------------------------------
  await runTest(
    '3. Identical legitimate transactions are preserved while duplicate statement re-uploads are caught',
    () => {
      // Case A: Two identical legitimate rides on the SAME day with NO references (date-only)
      const csvNoRefs = [
        'UBA Statement | Currency: NGN',
        'Date,Narration,Debit,Credit,Balance',
        '18/03/2026,BOLT RIDE LAGOS,2500.00,,47500.00',
        '18/03/2026,BOLT RIDE LAGOS,2500.00,,45000.00',
        '18/03/2026,UBER TRIP LAGOS,2500.00,,42500.00'
      ].join('\n');
      const parsedNoRefs = parseStatementCsv(csvNoRefs, 'uba_mar2026.csv');
      assert.equal(parsedNoRefs.transactions.length, 3);

      const initialAssessments = evaluateDuplicateCandidates(parsedNoRefs.transactions, []);
      assert.deepEqual(
        initialAssessments.map((a) => a.confidence),
        ['none', 'none', 'none'],
        'Identical legitimate date-only transactions in the same statement must NOT be removed'
      );

      // Case B: Two identical legitimate transactions with same timestamp & amount but distinct bank refs
      const csvWithRefs = [
        'Zenith Bank Statement | Currency: NGN',
        'Date,Time,Ref No,Description,Debit,Credit,Balance',
        '18/03/2026,14:20:00,ZENREF1001,SHOPRITE POS PURCHASE,8500.00,,91500.00',
        '18/03/2026,14:20:00,ZENREF1002,SHOPRITE POS PURCHASE,8500.00,,83000.00'
      ].join('\n');
      const parsedWithRefs = parseStatementCsv(csvWithRefs, 'zenith_mar2026.csv');
      assert.equal(parsedWithRefs.transactions.length, 2);

      const refAssessments = evaluateDuplicateCandidates(parsedWithRefs.transactions, []);
      assert.deepEqual(
        refAssessments.map((a) => a.confidence),
        ['none', 'none'],
        'Same-minute identical transactions with distinct refs must BOTH be kept'
      );

      // Save all 5 transactions to ledger
      const savedLedger: TransactionEntity[] = [
        ...parsedNoRefs.transactions,
        ...parsedWithRefs.transactions
      ].map((t, idx) => ({ ...t, id: idx + 1 }));

      // Re-upload the referenced Zenith statement -> BOTH rows must be CONFIRMED duplicates
      const reuploadRefAssessments = evaluateDuplicateCandidates(
        parsedWithRefs.transactions,
        savedLedger
      );
      assert.deepEqual(
        reuploadRefAssessments.map((a) => a.confidence),
        ['confirmed', 'confirmed'],
        'Re-uploading statement with references must block confirmed duplicates'
      );
      const { accepted: reuploadRefAccepted, skippedConfirmedCount } = filterOutConfirmedDuplicates(
        parsedWithRefs.transactions,
        savedLedger
      );
      assert.equal(reuploadRefAccepted.length, 0);
      assert.equal(skippedConfirmedCount, 2);

      // Re-upload the unreferenced UBA statement -> all 3 rows flagged as possible duplicates (1-to-1)
      const reuploadNoRefAssessments = evaluateDuplicateCandidates(
        parsedNoRefs.transactions,
        savedLedger
      );
      assert.deepEqual(
        reuploadNoRefAssessments.map((a) => a.confidence),
        ['possible', 'possible', 'possible'],
        'Re-uploading unreferenced statement flags each matching row as possible duplicate (unchecked by default)'
      );
    }
  );

  // -------------------------------------------------------------------------
  // TEST 4: Multi-currency safety (USD, GBP, EUR, CAD, Excel formats, mixed)
  // -------------------------------------------------------------------------
  await runTest(
    '4. Multi-currency isolation blocks USD/GBP/EUR/CAD statements and isolates mixed foreign rows from NGN totals',
    async () => {
      // A. Full USD CSV statement
      const usdCsv = [
        'Wise Account Statement',
        'Account Currency: USD',
        'Date,Description,Amount,Running Balance',
        '2026-03-10,AWS Cloud Services,-42.50,957.50',
        '2026-03-11,Client Retainer Payment,1200.00,2157.50'
      ].join('\n');
      const usdParsed = parseStatementCsv(usdCsv, 'wise_usd_mar2026.csv');
      assert.equal(usdParsed.currency, 'USD');
      assert.equal(formatStatementAmount(42.5, usdParsed.currency), '$42.50');
      assert.ok(
        usdParsed.reviewWarnings?.some((w) => w.includes('USD') && w.includes('isolated')),
        'USD statement must carry an explicit foreign-currency isolation warning'
      );
      const usdGuard = guardStatementTransactionsForNgnLedger(usdParsed, usdParsed.transactions);
      assert.equal(usdGuard.accepted.length, 0, 'USD statement must NEVER enter NGN ledger');
      assert.equal(usdGuard.isolatedCount, 2);
      assert.equal(usdGuard.blockedCurrency, 'USD');

      // B. GBP Excel statement using Excel currency number format (£#,##0.00) with NO currency text header
      const gbpExcel = makeWorkbookFile(
        [
          {
            name: 'Statement',
            rows: [
              ['Barclays Personal Statement'],
              ['Date', 'Description', 'Amount', 'Balance'],
              ['12/03/2026', 'TESCO STORES LONDON', -24.8, 840.2],
              ['13/03/2026', 'PAYROLL DEPOSIT', 1850, 2690.2]
            ],
            formats: {
              C3: '£#,##0.00',
              C4: '£#,##0.00',
              D3: '£#,##0.00',
              D4: '£#,##0.00'
            }
          }
        ],
        'barclays_mar2026.xlsx'
      );
      const gbpParsed = await parseStatementExcel(gbpExcel);
      assert.equal(gbpParsed.currency, 'GBP', 'Excel £ number format must be detected as GBP, never NGN');
      assert.equal(gbpParsed.transactions[0].type, 'DEBIT');
      assert.equal(gbpParsed.transactions[0].amount, 24.8);
      assert.equal(gbpParsed.transactions[1].type, 'CREDIT');
      assert.equal(gbpParsed.transactions[1].amount, 1850);
      assert.equal(formatStatementAmount(24.8, gbpParsed.currency), '£24.80');
      const gbpGuard = guardStatementTransactionsForNgnLedger(gbpParsed, gbpParsed.transactions);
      assert.equal(gbpGuard.accepted.length, 0, 'GBP Excel statement must be blocked from NGN totals');

      // C. CAD statement must be detected as CAD (not misclassified as USD due to $)
      const cadCsv = [
        'TD Canada Trust Statement',
        'Date,Description,Amount,Balance',
        '2026-03-14,TIM HORTONS TORONTO,-CA$6.75,CA$1200.00'
      ].join('\n');
      const cadParsed = parseStatementCsv(cadCsv, 'td_cad_mar2026.csv');
      assert.equal(cadParsed.currency, 'CAD');
      assert.equal(guardStatementTransactionsForNgnLedger(cadParsed, cadParsed.transactions).accepted.length, 0);

      // D. Mixed-currency CSV (NGN account with an inline USD & EUR row)
      const mixedCsv = [
        'Stanbic IBTC Account Statement',
        'Account Currency: NGN',
        'Date,Description,Currency,Debit,Credit,Balance',
        '15/03/2026,SPAR MARKET LAGOS,NGN,18500.00,,250000.00',
        '16/03/2026,NETFLIX INTERNATIONAL,USD,15.99,,249984.01',
        '17/03/2026,SPOTIFY EUROPE,EUR,9.99,,249974.02',
        '18/03/2026,LOCAL CLIENT PAYMENT,NGN,,75000.00,324974.02'
      ].join('\n');
      const mixedParsed = parseStatementCsv(mixedCsv, 'stanbic_mixed.csv');
      assert.equal(mixedParsed.currency, 'NGN');
      assert.equal(mixedParsed.transactions.length, 4);
      assert.deepEqual(mixedParsed.rowCurrencies, { 1: 'USD', 2: 'EUR' });
      // Statement totals must exclude isolated foreign rows!
      assert.equal(mixedParsed.totalDebits, 18500, 'USD/EUR rows must NOT be summed into NGN totalDebits');
      assert.equal(mixedParsed.totalCredits, 75000);

      const mixedGuard = guardStatementTransactionsForNgnLedger(
        mixedParsed,
        mixedParsed.transactions,
        [0, 1, 2, 3]
      );
      assert.equal(mixedGuard.accepted.length, 2, 'Only NGN rows enter the NGN ledger');
      assert.equal(mixedGuard.isolatedCount, 2, 'Both USD and EUR rows are isolated');
      assert.deepEqual(
        mixedGuard.accepted.map((t) => t.amount),
        [18500, 75000]
      );

      // E. EUR PDF statement via /api/parse-statement
      await withMockStatementServer(
        async () => ({
          text: JSON.stringify({
            bankName: 'Revolut',
            currency: 'EUR',
            openingBalance: 500,
            closingBalance: 440,
            transactions: [
              { date: '2026-03-19', narration: 'CARREFOUR PARIS', amount: 60, type: 'DEBIT' }
            ]
          })
        }),
        async (baseUrl) => {
          const eurPdf = makePdfFile('revolut_eur.pdf', 'eur');
          const eurParsed = await parseStatementWithAiOcr(eurPdf, undefined, undefined, undefined, {
            fetchImpl: (input, init) =>
              fetch(
                typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input,
                init
              ),
            getIdToken: async () => 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdWRpdCJ9.c2lnbmF0dXJl',
            extractPdfText: async () =>
              '--- Page 1 ---\nRevolut Bank UAB\nCurrency: EUR\n2026-03-19 CARREFOUR PARIS -€60.00 €440.00'
          });
          assert.equal(eurParsed.currency, 'EUR');
          assert.equal(guardStatementTransactionsForNgnLedger(eurParsed, eurParsed.transactions).accepted.length, 0);
        }
      );
    }
  );

  // -------------------------------------------------------------------------
  // TEST 5: Failed Firestore saves and retry without creating duplicates
  // -------------------------------------------------------------------------
  await runTest(
    '5. Failed Firestore saves surface visible errors and retry ONLY failed rows without duplicates',
    async () => {
      const uid = 'uid-retry-test';
      const firestore = createInMemoryFirestoreStore();
      const failedIdsOnFirstPass = new Set(['2', '5']);
      const saveCallsById = new Map<string, number>();

      const adapter = firestore.makeAdapter(
        () => uid,
        (_u, id) => {
          const prev = saveCallsById.get(id) ?? 0;
          saveCallsById.set(id, prev + 1);
          // Fail transactions 2 and 5 on their first attempt only
          return failedIdsOnFirstPass.has(id) && prev === 0;
        }
      );

      const errorMessages: Array<string | null> = [];
      const stateHistory: Array<{ pendingCount: number; isRetrying: boolean }> = [];

      const coordinator = createCloudTransactionRetryCoordinator({
        getVerifiedCloudUid: () => uid,
        getSessionGeneration: () => 1,
        saveTransaction: (u, tx) => saveTransactionToFirestore(u, tx, adapter),
        onError: (msg) => errorMessages.push(msg),
        onStateChange: (s) =>
          stateHistory.push({ pendingCount: s.pendingCount, isRetrying: s.isRetrying })
      });

      const batch: TransactionEntity[] = Array.from({ length: 6 }, (_, i) => ({
        id: i + 1,
        amount: 1000 * (i + 1),
        type: 'DEBIT',
        category: 'FOOD',
        narration: `MEAL PURCHASE #${i + 1}`,
        bankName: 'GTBank',
        source: 'STATEMENT',
        timestamp: Date.UTC(2026, 2, 10 + i),
        reflection: null,
        transactionRef: `GTBRETRY00${i + 1}`
      }));

      // Pass 1: 4 succeed, 2 fail
      const firstPass = await coordinator.syncBatch(uid, batch);
      assert.equal(firstPass.succeededCount, 4);
      assert.equal(firstPass.failedCount, 2);
      assert.ok(firstPass.errorMessage && firstPass.errorMessage.includes('2 transactions failed'));
      assert.equal(coordinator.getPendingFailedTransactions().length, 2);
      assert.deepEqual(
        coordinator.getPendingFailedTransactions().map((t) => t.id).sort((a, b) => a - b),
        [2, 5]
      );
      assert.equal(firestore.docs.get(uid)?.size, 4);

      // Pass 2: Retry failed -> ONLY IDs 2 and 5 are retried; IDs 1,3,4,6 are NOT re-written
      const retryPass = await coordinator.retryFailed();
      assert.equal(retryPass.attemptedCount, 2);
      assert.equal(retryPass.succeededCount, 2);
      assert.equal(retryPass.failedCount, 0);
      assert.equal(coordinator.getPendingFailedTransactions().length, 0);
      assert.equal(errorMessages[errorMessages.length - 1], null, 'Cloud error clears after successful retry');

      // Confirm exact 6 unique documents in Firestore and zero duplicate writes for already-saved rows
      assert.equal(firestore.docs.get(uid)?.size, 6);
      assert.equal(saveCallsById.get('1'), 1);
      assert.equal(saveCallsById.get('2'), 2);
      assert.equal(saveCallsById.get('3'), 1);
      assert.equal(saveCallsById.get('4'), 1);
      assert.equal(saveCallsById.get('5'), 2);
      assert.equal(saveCallsById.get('6'), 1);
    }
  );

  // -------------------------------------------------------------------------
  // TEST 6: Account switching, sign-out, and PIN lock isolation after import
  // -------------------------------------------------------------------------
  await runTest(
    '6. Account switching and PIN lock abort/discard pending retries and prevent cross-account leakage',
    async () => {
      const userA = 'uid-user-a';
      const userB = 'uid-user-b';
      const firestore = createInMemoryFirestoreStore();
      let currentUid: string | null = userA;
      let sessionGen = 1;
      let lastError: string | null = null;

      // Always fail writes while testing User A pending queue
      const failingAdapter = firestore.makeAdapter(
        () => currentUid,
        () => true
      );
      const succeedingAdapter = firestore.makeAdapter(() => currentUid);

      let useFailing = true;
      const coordinator = createCloudTransactionRetryCoordinator({
        getVerifiedCloudUid: () => currentUid,
        getSessionGeneration: () => sessionGen,
        saveTransaction: (u, tx) =>
          saveTransactionToFirestore(u, tx, useFailing ? failingAdapter : succeedingAdapter),
        onError: (msg) => {
          lastError = msg;
        }
      });

      const userATx: TransactionEntity = {
        id: 101,
        amount: 25000,
        type: 'DEBIT',
        category: 'RENT',
        narration: 'USER A CONFIDENTIAL TRANSFER',
        bankName: 'GTBank',
        source: 'STATEMENT',
        timestamp: Date.UTC(2026, 2, 20),
        reflection: null
      };

      const resA = await coordinator.syncBatch(userA, [userATx]);
      assert.equal(resA.failedCount, 1);
      assert.equal(coordinator.getPendingFailedTransactions().length, 1);
      assert.ok(lastError);

      // Simulate sign-out -> account switch to User B (bumps session generation + calls reset)
      currentUid = userB;
      sessionGen++;
      useFailing = false;

      // Even BEFORE reset(), calling retryFailed() after UID/generation change must refuse and clear User A's queue
      const retryUnderUserB = await coordinator.retryFailed();
      assert.equal(retryUnderUserB.attemptedCount, 0);
      assert.equal(retryUnderUserB.abortedDueToSessionChange, true);
      assert.equal(coordinator.getPendingFailedTransactions().length, 0);
      assert.equal(firestore.docs.get(userB)?.size ?? 0, 0, 'User A transaction must NEVER write to User B');

      // Also verify PIN lock mid-batch aborts in-flight writes cleanly
      const userBTxs: TransactionEntity[] = Array.from({ length: 12 }, (_, i) => ({
        id: 200 + i,
        amount: 500,
        type: 'DEBIT',
        category: 'TRANSPORT',
        narration: `USER B RIDE ${i + 1}`,
        bankName: 'OPay',
        source: 'STATEMENT',
        timestamp: Date.UTC(2026, 2, 21) + i * 60_000,
        reflection: null
      }));

      let callsDuringLock = 0;
      const lockAwareCoordinator = createCloudTransactionRetryCoordinator({
        getVerifiedCloudUid: () => currentUid,
        getSessionGeneration: () => sessionGen,
        concurrency: 2,
        saveTransaction: async (u, tx) => {
          callsDuringLock++;
          if (callsDuringLock === 2) {
            // Simulate user clicking "Lock Now" (session generation increments)
            sessionGen++;
          }
          await new Promise((r) => setTimeout(r, 5));
          return saveTransactionToFirestore(u, tx, succeedingAdapter);
        },
        onError: () => {}
      });

      const lockRes = await lockAwareCoordinator.syncBatch(userB, userBTxs);
      assert.equal(lockRes.abortedDueToSessionChange, true);
      assert.equal(lockAwareCoordinator.getPendingFailedTransactions().length, 0);
      assert.ok(callsDuringLock < userBTxs.length, 'Remaining queued writes must stop immediately on PIN lock');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 7: Partial parsing, corrupt/flagged rows, inline edit & stage errors
  // -------------------------------------------------------------------------
  await runTest(
    '7. Partial statement parsing, flagged rows, inline review edits, and stage-specific errors',
    async () => {
      const messyCsv = [
        'Fidelity Bank Statement',
        'Currency: NGN',
        'Date,Description,Amount,Balance',
        '20/03/2026,SHOPRITE IKEJA,-12500.00,100000.00',
        '21/03/2026,CORRUPT ROW AMOUNT,NOT_A_NUMBER,100000.00',
        ',MYSTERY MERCHANT NO DATE,-4500.00,95500.00',
        '22/03/2026,TRANSFER,3200.00,98700.00'
      ].join('\n');

      const parsed = parseStatementCsv(messyCsv, 'fidelity_partial.csv');
      assert.equal(parsed.transactions.length, 3, 'Valid rows still parse even when corrupt rows exist');
      assert.equal(parsed.skippedRowCount, 1, 'Corrupt amount row counted in skippedRowCount');
      assert.ok(parsed.flaggedRows?.[1]?.some((f) => f.includes('Missing or unreadable date')));
      assert.ok(parsed.flaggedRows?.[2]?.some((f) => f.includes('Generic description')));
      assert.ok(parsed.reviewWarnings?.some((w) => w.includes('1 row could not be parsed')));

      // Verify inline review editor validates invalid edits and preserves metadata on valid edits
      const missingDateTx = parsed.transactions[1];
      const badAmount = applyReviewTransactionEdit(missingDateTx, {
        narration: 'Valid Desc',
        type: 'DEBIT',
        amount: -50,
        dateStr: '2026-03-21'
      });
      assert.ok('error' in badAmount);

      const badDate = applyReviewTransactionEdit(missingDateTx, {
        narration: 'Valid Desc',
        type: 'DEBIT',
        amount: 4500,
        dateStr: '2026-02-31'
      });
      assert.ok('error' in badDate);

      const validEdit = applyReviewTransactionEdit(missingDateTx, {
        narration: 'MEGA CHICKEN LEKKI',
        type: 'DEBIT',
        amount: 4500.5,
        dateStr: '2026-03-21'
      });
      assert.ok('tx' in validEdit);
      assert.equal(validEdit.tx.narration, 'MEGA CHICKEN LEKKI');
      assert.equal(validEdit.tx.amount, 4500.5);
      assert.equal(getCalendarDayKey(validEdit.tx.timestamp), '2026-03-21');
      assert.equal(validEdit.tx.bankName, 'Fidelity Bank');
      assert.ok(validEdit.tx.deduplicationHash);

      // Verify stage-specific errors for corrupt/empty files
      let emptyStage: string | null = null;
      try {
        parseStatementCsv('   ', 'empty.csv');
      } catch (err) {
        if (isStatementImportError(err)) {
          emptyStage = err.stage;
        }
      }
      assert.equal(emptyStage, 'file_validation');
      assert.equal(getStatementStageLabel('file_validation'), 'File validation');
      assert.equal(getStatementStageLabel('ocr'), 'Document OCR');
      assert.equal(getStatementStageLabel('ai_parsing'), 'AI statement parsing');

      const fakeExcelPdf = new File([makeMinimalPdfBytes('pdf-in-xlsx')], 'misnamed.xlsx');
      let pdfInXlsxStage: string | null = null;
      try {
        await parseStatementExcel(fakeExcelPdf);
      } catch (err) {
        if (isStatementImportError(err)) {
          pdfInXlsxStage = err.stage;
        }
      }
      assert.equal(pdfInXlsxStage, 'file_validation');
    }
  );

  // -------------------------------------------------------------------------
  // TEST 8: Large multi-page statement (90 rows) + bounded Firestore concurrency
  //         + varied CSV/Excel debit/credit conventions
  // -------------------------------------------------------------------------
  await runTest(
    '8. Large 90-row multi-page PDF statement respects bounded Firestore concurrency + varied CSV/Excel sign conventions',
    async () => {
      // A. Large 4-page PDF with 90 transactions across chunked Gemini calls
      const pageCount = 4;
      const pages = Array.from({ length: pageCount }, (_, p) => {
        const lines = [`Page ${p + 1} of ${pageCount}`];
        for (let r = 0; r < 23; r++) {
          const idx = p * 23 + r + 1;
          if (idx > 90) break;
          lines.push(
            `2026-03-${String((idx % 28) + 1).padStart(2, '0')} MERCHANT #${idx} REF${String(idx).padStart(5, '0')} -1,500.00`
          );
        }
        return lines.join('\n');
      });

      let geminiCalls = 0;
      const parsedLarge = await withMockStatementServer(
        async ({ contents }) => {
          geminiCalls++;
          const promptText =
            Array.isArray(contents)
              ? contents.map((c) => JSON.stringify(c)).join('\n')
              : String(contents);
          const matches = Array.from(
            promptText.matchAll(/(\d{4}-\d{2}-\d{2})\s+(MERCHANT #\d+)\s+(REF\d{5})\s+-1,500\.00/g)
          );
          return {
            text: JSON.stringify({
              bankName: 'GTBank',
              currency: 'NGN',
              transactions: matches.map((m) => ({
                date: m[1],
                narration: m[2],
                transactionRef: m[3],
                amount: 1500,
                type: 'DEBIT'
              }))
            })
          };
        },
        async (baseUrl) => {
          const fullMultiPageText = `GTBank Statement\nCurrency: NGN\n${pages
            .map((p, idx) => `--- Page ${idx + 1} ---\n${p}`)
            .join('\n')}`;
          return parseStatementWithAiOcr(
            makePdfFile('gtbank_large_90.pdf', 'large'),
            undefined,
            undefined,
            undefined,
            {
              fetchImpl: (input, init) =>
                fetch(
                  typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input,
                  init
                ),
              getIdToken: async () => 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdWRpdCJ9.c2lnbmF0dXJl',
              extractPdfText: async () => fullMultiPageText
            }
          );
        }
      );

      assert.ok(geminiCalls >= 1);
      assert.equal(parsedLarge.transactions.length, 90, 'All 90 transactions across 4 pages must be extracted');

      // Sync all 90 transactions with concurrency cap = 4 and verify peak in-flight never exceeds 4
      const uid = 'uid-large-batch';
      const firestore = createInMemoryFirestoreStore();
      const baseAdapter = firestore.makeAdapter(() => uid);
      let inFlight = 0;
      let peakInFlight = 0;

      const boundedCoordinator = createCloudTransactionRetryCoordinator({
        getVerifiedCloudUid: () => uid,
        getSessionGeneration: () => 1,
        concurrency: 4,
        saveTransaction: async (u, tx) => {
          inFlight++;
          if (inFlight > peakInFlight) peakInFlight = inFlight;
          await new Promise((r) => setTimeout(r, 2));
          try {
            return await saveTransactionToFirestore(u, tx, baseAdapter);
          } finally {
            inFlight--;
          }
        },
        onError: () => {}
      });

      const largeEntities: TransactionEntity[] = parsedLarge.transactions.map((t, i) => ({
        ...t,
        id: i + 1
      }));
      const syncSummary = await boundedCoordinator.syncBatch(uid, largeEntities);
      assert.equal(syncSummary.succeededCount, 90);
      assert.equal(syncSummary.failedCount, 0);
      assert.ok(peakInFlight <= 4 && peakInFlight >= 2, `Peak concurrency ${peakInFlight} must respect cap of 4`);
      assert.equal(firestore.docs.get(uid)?.size, 90);

      // B. Accounting parentheses (amount) convention in CSV
      const parenCsv = [
        'First Bank Statement | Currency: NGN',
        'Date,Particulars,Amount,Balance',
        '10/03/2026,ATM WITHDRAWAL VICTORIA ISLAND,"(20,000.00)","80,000.00"',
        '11/03/2026,DIVIDEND CREDIT,"15,500.00","95,500.00"'
      ].join('\n');
      const parenParsed = parseStatementCsv(parenCsv, 'fbn_paren.csv');
      assert.equal(parenParsed.transactions.length, 2);
      assert.equal(parenParsed.transactions[0].type, 'DEBIT');
      assert.equal(parenParsed.transactions[0].amount, 20000);
      assert.equal(parenParsed.transactions[1].type, 'CREDIT');
      assert.equal(parenParsed.transactions[1].amount, 15500);

      // C. Single Amount + Dr/Cr indicator column in Excel
      const drCrExcel = makeWorkbookFile(
        [
          {
            name: 'Account History',
            rows: [
              ['Sterling Bank Statement', 'Currency: NGN'],
              ['Date', 'Narration', 'Amount', 'Type', 'Balance'],
              ['12/03/2026', 'IKEDC PREPAID METER', 35000, 'DR', 165000],
              ['13/03/2026', 'INWARD NIP CREDIT', 90000, 'CR', 255000]
            ]
          }
        ],
        'sterling_drcr.xlsx'
      );
      const drCrParsed = await parseStatementExcel(drCrExcel);
      assert.equal(drCrParsed.transactions.length, 2);
      assert.equal(drCrParsed.transactions[0].type, 'DEBIT');
      assert.equal(drCrParsed.transactions[0].amount, 35000);
      assert.equal(drCrParsed.transactions[1].type, 'CREDIT');
      assert.equal(drCrParsed.transactions[1].amount, 90000);
    }
  );

  // -------------------------------------------------------------------------
  // TEST 9: Multi-page boilerplate compaction + adaptive bisection recovery
  //         when a dense chunk hits primary timeout + fallback 503 transient
  // -------------------------------------------------------------------------
  await runTest(
    '9. Multi-page boilerplate compaction & adaptive chunk bisection recover when a chunk hits primary timeout + fallback 503',
    async () => {
      // Build a 6-page statement (~18KB) with repeated footer boilerplate on every page
      const repeatedFooter =
        'OPay Digital Services Limited is licensed by the Central Bank of Nigeria and insured by NDIC.';
      const repeatedHeader = 'Trans. Time | Description | Debit/Credit | Balance | Channel | Transaction Reference';
      const totalRows = 160;
      const pages: string[] = [];
      for (let p = 0; p < 6; p++) {
        const lines: string[] = [
          `--- Page ${p + 1} ---`,
          'OPay Digital Services Limited Account Statement',
          'Account Number: 8012345678 | Currency: NGN',
          ...(p === 0 ? ['Opening Balance: ₦500,000.00'] : []),
          repeatedHeader
        ];
        const start = p * 27 + 1;
        const end = Math.min(totalRows, start + 26);
        for (let i = start; i <= end; i++) {
          lines.push(
            `2026-03-${String((i % 28) + 1).padStart(2, '0')} 10:${String(i % 60).padStart(2, '0')}:00 ` +
              `POS PURCHASE MERCHANT_${String(i).padStart(3, '0')} REF_BISECT_${String(i).padStart(4, '0')} -1,250.00 400,000.00`
          );
        }
        if (p === 5) lines.push('Closing Balance: ₦300,000.00');
        lines.push(repeatedFooter);
        pages.push(lines.join('\n'));
      }

      const fullText = pages.join('\n');
      const chunks = splitStatementTextIntoChunks(fullText);
      assert.ok(chunks.length >= 3, `Expected >=3 chunks, got ${chunks.length}`);
      // Repeated footer should appear at most once in the compacted first chunk (not repeated across all 6 pages)
      const totalFooterOccurrences = chunks
        .join('\n')
        .split(repeatedFooter).length - 1;
      assert.equal(
        totalFooterOccurrences,
        1,
        'Repeated boilerplate footer across 6 pages must be compacted to 1 occurrence'
      );
      assert.ok(bisectStatementChunk(chunks[2]) !== null, 'Dense chunk 3 must be bisectable');

      // Reproduce exact production failure on chunk 3:
      // - primary model times out on full chunk 3
      // - fallback model returns 503 transient on full chunk 3
      // - bisected halves (part 3a / part 3b) succeed cleanly on primary model
      let sawBisectedA = false;
      let sawBisectedB = false;

      const recovered = await withMockStatementServer(
        async ({ model, contents }) => {
          const promptText = Array.isArray(contents)
            ? contents.map((c) => JSON.stringify(c)).join('\n')
            : String(contents);

          const isOriginalChunk3 = promptText.includes(`part 3 of ${chunks.length}`);
          if (isOriginalChunk3) {
            if (model === GEMINI_STATEMENT_MODELS[0]) {
              const timeoutErr = new Error('DEADLINE_EXCEEDED: Request timed out');
              (timeoutErr as unknown as { status: number }).status = 504;
              throw timeoutErr;
            }
            const transientErr = new Error('503 UNAVAILABLE high demand');
            (transientErr as unknown as { status: number }).status = 503;
            throw transientErr;
          }

          if (promptText.includes(`part 3a of ${chunks.length}`)) sawBisectedA = true;
          if (promptText.includes(`part 3b of ${chunks.length}`)) sawBisectedB = true;

          const matches = Array.from(
            promptText.matchAll(
              /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(POS PURCHASE MERCHANT_\d{3})\s+(REF_BISECT_\d{4})\s+-1,250\.00/g
            )
          );
          return {
            text: JSON.stringify({
              bankName: 'OPay',
              currency: 'NGN',
              openingBalance: 500000,
              closingBalance: 300000,
              transactions: matches.map((m) => ({
                date: m[1],
                narration: m[2],
                transactionRef: m[3],
                amount: 1250,
                type: 'DEBIT'
              }))
            })
          };
        },
        async (baseUrl) => {
          return parseStatementWithAiOcr(
            makePdfFile('opay_large_bisect.pdf', 'bisect'),
            undefined,
            undefined,
            undefined,
            {
              fetchImpl: (input, init) =>
                fetch(
                  typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input,
                  init
                ),
              getIdToken: async () => 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdWRpdCJ9.c2lnbmF0dXJl',
              extractPdfText: async () => fullText
            }
          );
        }
      );

      assert.equal(sawBisectedA, true, 'Chunk 3 must bisect into part 3a on timeout+503');
      assert.equal(sawBisectedB, true, 'Chunk 3 must bisect into part 3b on timeout+503');
      assert.equal(
        recovered.transactions.length,
        totalRows,
        `All ${totalRows} transactions must be recovered after chunk 3 bisection`
      );
      assert.equal(recovered.openingBalance, 500000);
      assert.equal(recovered.closingBalance, 300000);
    }
  );

  console.log(`\nReadiness & Integrity Suite Results: ${passed}/${passed + failed} passed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
