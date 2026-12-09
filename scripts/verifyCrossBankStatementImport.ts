import assert from 'node:assert/strict';
import http from 'node:http';
import { buildTestXlsxFile } from './xlsxTestHelper';
import { createApiApp, StatementGeminiClient } from '../server/apiApp';
import { FirebaseTokenVerifier, VerifiedFirebaseUser } from '../server/firebaseTokenVerifier';
import { parseStatementCsv } from '../src/utils/statementParser';
import { parseStatementExcel } from '../src/utils/excelStatementParser';
import { parseStatementWithAiOcr } from '../src/utils/aiStatementParser';
import {
  identifyStatementProvider,
  isStatementImportError,
  parseMonetaryAmount
} from '../src/utils/statementNormalization';
import {
  evaluateDuplicateCandidates,
  filterOutConfirmedDuplicates,
  getCalendarDayKey
} from '../src/utils/duplicateDetection';
import { TransactionEntity } from '../src/types';

function createMockTokenVerifier(): FirebaseTokenVerifier {
  const nowSec = Math.floor(Date.now() / 1000);
  const user: VerifiedFirebaseUser = {
    uid: 'cross-bank-test-uid',
    isAnonymous: false,
    signInProvider: 'google.com',
    authTime: nowSec - 60,
    issuedAt: nowSec - 60,
    expiresAt: nowSec + 3600
  };
  return {
    projectId: 'wealthhabitsapp',
    verifyIdToken: async (token: string) => {
      if (token === 'valid-cross-bank-token') {
        return { valid: true, user };
      }
      return { valid: false, status: 401, code: 'invalid_signature' };
    }
  };
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildMultiPageSyntheticPdf(pages: string[][]): Uint8Array {
  const objects: string[] = [];
  const pageCount = pages.length;
  const fontObjId = 3 + pageCount * 2;

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>\nendobj`);

  for (let p = 0; p < pageCount; p++) {
    const pageObjId = 3 + p * 2;
    const contentObjId = 4 + p * 2;
    const lines = pages[p];
    const commands: string[] = ['BT', '/F1 10 Tf'];
    let y = 780;
    for (const line of lines) {
      commands.push(`1 0 0 1 36 ${y} Tm (${escapePdfText(line)}) Tj`);
      y -= 13;
    }
    commands.push('ET');
    const stream = commands.join('\n');
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj`
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj`
    );
  }

  objects.push(
    `${fontObjId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj`
  );

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj + '\n';
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, 'utf8'));
}

function buildXlsxFile(
  fileName: string,
  sheets: Array<{ name: string; rows: Array<Array<unknown>>; dateCols?: number[] }>
): File {
  return buildTestXlsxFile(fileName, sheets);
}

async function withTestServer(
  geminiClient: StatementGeminiClient,
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = createApiApp({
    tokenVerifier: createMockTokenVerifier(),
    getGeminiKeys: () => ['synthetic-test-key'],
    geminiClient,
    logWarn: () => {}
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeLocalFetch(baseUrl: string): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const rewritten = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
    return fetch(rewritten, init);
  };
}

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error('       ', err instanceof Error ? err.message : err);
  }
}

async function main() {
  console.log('Running Cross-Bank Statement Import Compatibility Verification Suite...\n');

  // 1. Same bank (GTBank) across PDF, CSV, and XLSX producing consistent normalized output & cross-format dedup
  await test('1. Same bank (GTBank) across PDF, CSV, and XLSX produces consistent output & deduplication', async () => {
    const csvContent = [
      'Guaranty Trust Bank Plc - Account Statement',
      'Account Number: 0123456789, Currency: NGN',
      'Opening Balance: 150,000.00, Closing Balance: 295,500.00',
      'Trans Date,Value Date,Reference,Narration,Debit,Credit,Balance',
      '01/04/2026,01/04/2026,,Opening Balance,,,150,000.00',
      '15/04/2026,15/04/2026,GTB260415001,POS CHICKEN REPUBLIC LEKKI,"4,500.00",,"145,500.00"',
      '16/04/2026,16/04/2026,GTB260416002,NIP CR SALARY APRIL ACME LTD,,"150,000.00","295,500.00"',
      '30/04/2026,30/04/2026,,Closing Balance,,,"295,500.00"'
    ].join('\n');

    const csvResult = parseStatementCsv(csvContent, 'gtbank_april_2026.csv');

    const xlsxFile = buildXlsxFile('gtbank_april_2026.xlsx', [
      {
        name: 'Statement',
        dateCols: [0, 1],
        rows: [
          ['Guaranty Trust Bank Plc - Account Statement'],
          ['Account Number: 0123456789', 'Currency: NGN'],
          ['Trans Date', 'Value Date', 'Reference', 'Narration', 'Debit', 'Credit', 'Balance'],
          [new Date(2026, 3, 1), new Date(2026, 3, 1), '', 'Opening Balance', '', '', 150000],
          [new Date(2026, 3, 15), new Date(2026, 3, 15), 'GTB260415001', 'POS CHICKEN REPUBLIC LEKKI', 4500, '', 145500],
          [new Date(2026, 3, 16), new Date(2026, 3, 16), 'GTB260416002', 'NIP CR SALARY APRIL ACME LTD', '', 150000, 295500],
          [new Date(2026, 3, 30), new Date(2026, 3, 30), '', 'Closing Balance', '', '', 295500]
        ]
      }
    ]);
    const xlsxResult = await parseStatementExcel(xlsxFile);

    const pdfBytes = buildMultiPageSyntheticPdf([
      [
        'Guaranty Trust Bank Plc - Account Statement',
        'Account Number: 0123456789 Currency: NGN',
        'Opening Balance: 150,000.00 Closing Balance: 295,500.00',
        'Trans Date | Value Date | Reference | Narration | Debit | Credit | Balance',
        '15/04/2026 | 15/04/2026 | GTB260415001 | POS CHICKEN REPUBLIC LEKKI | 4,500.00 | -- | 145,500.00',
        '16/04/2026 | 16/04/2026 | GTB260416002 | NIP CR SALARY APRIL ACME LTD | -- | 150,000.00 | 295,500.00'
      ]
    ]);
    const pdfFile = new File([pdfBytes], 'gtbank_april_2026.pdf', { type: 'application/pdf' });

    const mockGemini: StatementGeminiClient = {
      generateStatementJson: async () => ({
        text: JSON.stringify({
          bankName: 'GTBank',
          currency: 'NGN',
          accountIdentifier: '0123456789',
          openingBalance: 150000,
          closingBalance: 295500,
          transactions: [
            { date: '2026-04-01', narration: 'Opening Balance', amount: 150000, type: 'CREDIT' },
            {
              date: '2026-04-15',
              narration: 'POS CHICKEN REPUBLIC LEKKI',
              amount: 4500,
              type: 'DEBIT',
              transactionRef: 'GTB260415001'
            },
            {
              date: '2026-04-16',
              narration: 'NIP CR SALARY APRIL ACME LTD',
              amount: 150000,
              type: 'CREDIT',
              transactionRef: 'GTB260416002'
            },
            { date: '2026-04-30', narration: 'Closing Balance', amount: 295500, type: 'CREDIT' }
          ]
        })
      })
    };

    await withTestServer(mockGemini, async (baseUrl) => {
      const pdfResult = await parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
        getIdToken: async () => 'valid-cross-bank-token',
        fetchImpl: makeLocalFetch(baseUrl)
      });

      for (const [label, res] of [
        ['CSV', csvResult],
        ['XLSX', xlsxResult],
        ['PDF', pdfResult]
      ] as const) {
        assert.equal(res.bankName, 'GTBank', `${label} bankName`);
        assert.equal(res.currency, 'NGN', `${label} currency`);
        assert.equal(res.openingBalance, 150000, `${label} openingBalance`);
        assert.equal(res.closingBalance, 295500, `${label} closingBalance`);
        assert.equal(res.transactions.length, 2, `${label} tx count (excluding opening/closing balance)`);
        assert.equal(res.totalDebits, 4500, `${label} totalDebits`);
        assert.equal(res.totalCredits, 150000, `${label} totalCredits`);
        assert.equal(res.transactions[0].amount, 4500, `${label} row0 amount`);
        assert.equal(res.transactions[0].type, 'DEBIT', `${label} row0 type`);
        assert.equal(res.transactions[0].category, 'FOOD', `${label} row0 category`);
        assert.equal(res.transactions[0].narration, 'POS CHICKEN REPUBLIC LEKKI', `${label} row0 original narration`);
        assert.equal(getCalendarDayKey(res.transactions[0].timestamp), '2026-04-15', `${label} row0 calendar date`);
        assert.equal(res.transactions[1].type, 'CREDIT', `${label} row1 type`);
        assert.equal(getCalendarDayKey(res.transactions[1].timestamp), '2026-04-16', `${label} row1 calendar date`);
        assert.equal(res.transactions[0].accountIdentifier, '6789', `${label} masked account suffix`);
      }

      // Cross-format duplicate detection: saving CSV then importing XLSX or PDF skips all as confirmed duplicates
      const savedLedger: TransactionEntity[] = csvResult.transactions.map((t, idx) => ({
        ...t,
        id: idx + 1
      }));
      const xlsxDedup = filterOutConfirmedDuplicates(xlsxResult.transactions, savedLedger);
      const pdfDedup = filterOutConfirmedDuplicates(pdfResult.transactions, savedLedger);
      assert.equal(xlsxDedup.accepted.length, 0);
      assert.equal(xlsxDedup.skippedConfirmedCount, 2);
      assert.equal(pdfDedup.accepted.length, 0);
      assert.equal(pdfDedup.skippedConfirmedCount, 2);
    });
  });

  // 2. UBA (single Amount + Dr/Cr column, DD-MMM-YYYY, B/F & C/F balances)
  await test('2. UBA CSV with Dr/Cr type column, DD-MMM-YYYY dates, and B/F & C/F balances', () => {
    const csv = [
      'UNITED BANK FOR AFRICA PLC',
      'Account No: 2045123456',
      'Date,Particulars,Ref No,Amount,Dr/Cr,Running Balance',
      '01-Apr-2026,Balance B/F,,0.00,,"85,000.00"',
      '03-Apr-2026,BOLT RIDE VICTORIA ISLAND,UBA99001122,"3,200.00",DR,"81,800.00"',
      '05-Apr-2026,INWARD NIP CLIENT INVOICE,UBA99001123,"75,000.00",CR,"156,800.00"',
      '30-Apr-2026,Balance C/F,,0.00,,"156,800.00"'
    ].join('\n');

    const res = parseStatementCsv(csv, 'uba_statement.csv');
    assert.equal(res.bankName, 'UBA');
    assert.equal(res.openingBalance, 85000);
    assert.equal(res.closingBalance, 156800);
    assert.equal(res.transactions.length, 2);
    assert.equal(res.transactions[0].type, 'DEBIT');
    assert.equal(res.transactions[0].amount, 3200);
    assert.equal(res.transactions[0].category, 'TRANSPORT');
    assert.equal(getCalendarDayKey(res.transactions[0].timestamp), '2026-04-03');
    assert.equal(res.transactions[1].type, 'CREDIT');
    assert.equal(res.transactions[1].amount, 75000);
    assert.equal(res.transactions[1].transactionRef, 'UBA99001123');
  });

  // 3. Access Bank (repeated page headers, Money Out / Money In, wrapped continuation narration)
  await test('3. Access Bank CSV with Money Out/In, repeated headers, and wrapped narration rows', () => {
    const csv = [
      'Access Bank Plc Statement of Account',
      'Transaction Date,Value Date,Transaction Details,Money Out,Money In,Balance',
      '10/04/2026,10/04/2026,"EKEDC PREPAID METER TOKEN","18,500.00",--,"210,000.00"',
      ',,"METER 45012345678 REF ACC88221144",,,',
      'Transaction Date,Value Date,Transaction Details,Money Out,Money In,Balance',
      '12/04/2026,12/04/2026,"TRANSFER FROM CHIDI OKAFOR",--,"40,000.00","250,000.00"',
      'Total Debits,,,"18,500.00","40,000.00",'
    ].join('\n');

    const res = parseStatementCsv(csv, 'access_statement.csv');
    assert.equal(res.bankName, 'Access Bank');
    assert.equal(res.transactions.length, 2);
    assert.equal(res.transactions[0].amount, 18500);
    assert.equal(res.transactions[0].type, 'DEBIT');
    assert.equal(res.transactions[0].category, 'POWER_FUEL');
    assert.ok(res.transactions[0].narration.includes('METER 45012345678'));
    assert.equal(res.transactions[0].transactionRef, 'ACC88221144');
    assert.equal(res.transactions[1].amount, 40000);
    assert.equal(res.transactions[1].type, 'CREDIT');
  });

  // 4. Zenith Bank (apostrophes in merchant names, quoted commas, multi-sheet Excel)
  await test('4. Zenith Bank CSV apostrophe preservation & multi-sheet Excel scanning', async () => {
    const csv = [
      'Zenith Bank Plc',
      'Date,Description,Withdrawal,Deposit,Balance',
      '18/04/2026,"O\'Neal Pharmacy, Ikeja","6,750.00",,"92,250.00"',
      '19/04/2026,"Mama\'s Kitchen Amala Spot","2,800.00",,"89,450.00"'
    ].join('\n');

    const csvRes = parseStatementCsv(csv, 'zenith_export.csv');
    assert.equal(csvRes.bankName, 'Zenith Bank');
    assert.equal(csvRes.transactions.length, 2);
    assert.equal(csvRes.transactions[0].narration, "O'Neal Pharmacy, Ikeja");
    assert.equal(csvRes.transactions[0].category, 'HEALTH_CARE');
    assert.equal(csvRes.transactions[1].narration, "Mama's Kitchen Amala Spot");
    assert.equal(csvRes.transactions[1].category, 'FOOD');

    // Multi-sheet Excel: Cover sheet has no transactions; Statement sheet has transactions
    const xlsxFile = buildXlsxFile('zenith_multi_sheet.xlsx', [
      {
        name: 'Cover',
        rows: [['Zenith Bank Plc'], ['Customer Summary'], ['Generated 2026-04-30']]
      },
      {
        name: 'Account History',
        dateCols: [0],
        rows: [
          ['Zenith Bank Plc - Account History'],
          ['Date', 'Description', 'Withdrawal', 'Deposit', 'Balance'],
          [new Date(2026, 3, 18), "O'Neal Pharmacy, Ikeja", 6750, '', 92250],
          [new Date(2026, 3, 19), "Mama's Kitchen Amala Spot", 2800, '', 89450]
        ]
      }
    ]);
    const xlsxRes = await parseStatementExcel(xlsxFile);
    assert.equal(xlsxRes.bankName, 'Zenith Bank');
    assert.equal(xlsxRes.transactions.length, 2);
    assert.equal(xlsxRes.transactions[0].amount, 6750);
    assert.equal(xlsxRes.transactions[1].amount, 2800);
  });

  // 5. Kuda signed single-Amount Excel (negative debits, positive credits — fixes Math.abs bug!)
  await test('5. Kuda Excel with signed single Amount column (-4500.50 debit / +120000 credit)', async () => {
    const xlsxFile = buildXlsxFile('kuda_statement.xlsx', [
      {
        name: 'Transactions',
        dateCols: [0],
        rows: [
          ['Kuda Microfinance Bank Statement'],
          ['Date', 'Description', 'Amount', 'Balance'],
          [new Date(2026, 3, 11), 'MTN DATA BUNDLE 10GB', -4500.5, 45499.5],
          [new Date(2026, 3, 12), 'TRANSFER FROM FREELANCE CLIENT', 120000, 165499.5],
          [new Date(2026, 3, 13), 'NETFLIX SUBSCRIPTION', -7000, 158499.5]
        ]
      }
    ]);

    const res = await parseStatementExcel(xlsxFile);
    assert.equal(res.bankName, 'Kuda');
    assert.equal(res.transactions.length, 3);
    assert.equal(res.transactions[0].type, 'DEBIT');
    assert.equal(res.transactions[0].amount, 4500.5);
    assert.equal(res.transactions[0].category, 'DATA_AIRTIME');
    assert.equal(res.transactions[1].type, 'CREDIT');
    assert.equal(res.transactions[1].amount, 120000);
    assert.equal(res.transactions[2].type, 'DEBIT');
    assert.equal(res.transactions[2].amount, 7000);
    assert.equal(res.transactions[2].category, 'LIFESTYLE');
  });

  // 6. OPay CSV with Debit/Credit(₦) signed column + OWealth mirror filtering + OWealth Interest preserved
  await test('6. OPay CSV excludes OWealth mirrors while preserving OWealth Interest and real debits', () => {
    const csv = [
      'OPay Digital Services Limited - Transaction History',
      'Trans. Time,Value Date,Description,Debit/Credit(₦),Balance After(₦),Channel,Transaction Reference',
      '2026 Apr 15 09:10:00,15 Apr 2026,OWealth Withdrawal(Transaction Payment),+2500.00,102500.00,OWealth,OPAYMIRROR01',
      '2026 Apr 15 09:10:01,15 Apr 2026,CHOWDECK FOOD DELIVERY,-2500.00,100000.00,Transfer,OPAYREAL001',
      '2026 Apr 15 09:15:00,15 Apr 2026,Auto-save to OWealth Balance,-1000.00,99000.00,OWealth,OPAYMIRROR02',
      '2026 Apr 16 00:05:00,16 Apr 2026,OWealth Interest Earned,+185.50,99185.50,OWealth,OPAYINT001'
    ].join('\n');

    const res = parseStatementCsv(csv, 'opay_april.csv');
    assert.equal(res.bankName, 'OPay');
    assert.equal(res.transactions.length, 2);
    assert.equal(res.transactions[0].narration, 'CHOWDECK FOOD DELIVERY');
    assert.equal(res.transactions[0].type, 'DEBIT');
    assert.equal(res.transactions[0].amount, 2500);
    assert.equal(res.transactions[1].narration, 'OWealth Interest Earned');
    assert.equal(res.transactions[1].type, 'CREDIT');
    assert.equal(res.transactions[1].amount, 185.5);
  });

  // 7. All 14+ Nigerian banks & fintechs provider recognition + boundary safety (no false matches)
  await test('7. Provider recognition covers all 14+ Nigerian banks/fintechs & international banks safely', () => {
    const cases: Array<[string, string, string]> = [
      ['gtb.csv', 'Guaranty Trust Bank Statement', 'GTBank'],
      ['uba.csv', 'United Bank for Africa Plc', 'UBA'],
      ['access.csv', 'Access Bank Plc Statement', 'Access Bank'],
      ['zenith.csv', 'Zenith Bank Plc', 'Zenith Bank'],
      ['fbn.csv', 'First Bank of Nigeria Limited', 'First Bank'],
      ['fidelity.csv', 'Fidelity Bank Plc', 'Fidelity Bank'],
      ['fcmb.csv', 'First City Monument Bank (FCMB)', 'FCMB'],
      ['stanbic.csv', 'Stanbic IBTC Bank Plc', 'Stanbic IBTC'],
      ['sterling.csv', 'Sterling Bank Plc', 'Sterling Bank'],
      ['wema.csv', 'ALAT by Wema Bank', 'Wema Bank'],
      ['moniepoint.csv', 'Moniepoint Microfinance Bank', 'Moniepoint'],
      ['kuda.csv', 'Kuda Bank Statement', 'Kuda'],
      ['opay.csv', 'OPay Digital Services', 'OPay'],
      ['palmpay.csv', 'PalmPay Limited Statement', 'PalmPay'],
      ['pocket.csv', 'Pocket by PiggyVest Statement', 'Pocket by PiggyVest'],
      ['wise.csv', 'Wise Payments USD Statement', 'Wise'],
      ['revolut.csv', 'Revolut Bank Statement', 'Revolut'],
      ['monzo.csv', 'Monzo Bank Statement', 'Monzo'],
      ['barclays.csv', 'Barclays Bank UK Statement', 'Barclays'],
      ['chase.csv', 'JPMorgan Chase Checking Statement', 'Chase'],
      // Word-boundary negative test: "subaccount" must NOT match UBA; "otherwise" must NOT match Wise
      ['generic.csv', 'Subaccount summary otherwise unbranded ledger', 'Bank Statement']
    ];
    for (const [fileName, header, expected] of cases) {
      assert.equal(
        identifyStatementProvider(fileName, header),
        expected,
        `Expected ${expected} for header "${header}"`
      );
    }
  });

  // 8. International formats: US MM/DD/YYYY + USD, European semicolon + decimal comma + parentheses EUR, UK GBP
  await test('8. International formats: US MM/DD/YYYY USD, European semicolon/comma EUR, UK Paid Out/In GBP', () => {
    // US Wise USD with MM/DD/YYYY
    const usCsv = [
      'Wise Payments Account Statement',
      'Currency: USD',
      'Date,Description,Amount,Running Balance',
      '04/15/2026,UBER TRIP SAN FRANCISCO,-$24.50,$1200.00',
      '04/28/2026,STRIPE PAYOUT DEPOSIT,+$850.00,$2050.00'
    ].join('\n');
    const usRes = parseStatementCsv(usCsv, 'wise_usd.csv');
    assert.equal(usRes.bankName, 'Wise');
    assert.equal(usRes.currency, 'USD');
    assert.equal(usRes.transactions.length, 2);
    assert.equal(getCalendarDayKey(usRes.transactions[0].timestamp), '2026-04-15');
    assert.equal(getCalendarDayKey(usRes.transactions[1].timestamp), '2026-04-28');
    assert.equal(usRes.transactions[0].type, 'DEBIT');
    assert.equal(usRes.transactions[0].amount, 24.5);
    assert.equal(usRes.transactions[1].type, 'CREDIT');
    assert.equal(usRes.transactions[1].amount, 850);
    assert.ok(usRes.reviewWarnings?.some((w) => w.includes('USD')));

    // European semicolon CSV with 1.250,50 and accounting parentheses (45,80)
    const euCsv = [
      'N26 Bank Statement;Currency: EUR;;',
      'Date;Description;Amount;Balance',
      '14.04.2026;SUPERMARKET BERLIN;(45,80);2.454,20',
      '20.04.2026;CLIENT CONSULTING TRANSFER;+1.250,50;3.704,70'
    ].join('\n');
    const euRes = parseStatementCsv(euCsv, 'n26_eur.csv');
    assert.equal(euRes.bankName, 'N26');
    assert.equal(euRes.currency, 'EUR');
    assert.equal(euRes.transactions.length, 2);
    assert.equal(euRes.transactions[0].type, 'DEBIT');
    assert.equal(euRes.transactions[0].amount, 45.8);
    assert.equal(euRes.transactions[1].type, 'CREDIT');
    assert.equal(euRes.transactions[1].amount, 1250.5);

    // UK Barclays GBP with Paid Out / Paid In
    const ukCsv = [
      'Barclays Bank UK',
      'Date,Memo,Paid Out,Paid In,Balance',
      '18/04/2026,PRET A MANGER LONDON,£8.95,,£1420.05',
      '19/04/2026,HMRC REFUND,,£120.00,£1540.05'
    ].join('\n');
    const ukRes = parseStatementCsv(ukCsv, 'barclays_gbp.csv');
    assert.equal(ukRes.bankName, 'Barclays');
    assert.equal(ukRes.currency, 'GBP');
    assert.equal(ukRes.transactions.length, 2);
    assert.equal(ukRes.transactions[0].type, 'DEBIT');
    assert.equal(ukRes.transactions[0].amount, 8.95);
    assert.equal(ukRes.transactions[1].type, 'CREDIT');
    assert.equal(ukRes.transactions[1].amount, 120);
  });

  // 9. Running balance is NEVER imported as a transaction amount when Debit/Credit are empty or placeholders
  await test('9. Running balance is never mistaken for transaction amount on empty/placeholder rows', () => {
    const csv = [
      'First Bank of Nigeria Statement',
      'Date,Narration,Debit,Credit,Balance',
      '10/04/2026,SMS ALERT FEE,50.00,--,"500,000.00"',
      '11/04/2026,INFORMATIONAL NOTICE ROW,--,--,"500,000.00"',
      '12/04/2026,SHOPRITE GROCERIES,"12,400.00",-,"487,600.00"'
    ].join('\n');
    const res = parseStatementCsv(csv, 'firstbank.csv');
    assert.equal(res.bankName, 'First Bank');
    assert.equal(res.transactions.length, 2);
    assert.equal(res.transactions[0].amount, 50);
    assert.equal(res.transactions[1].amount, 12400);
    assert.ok(!res.transactions.some((t) => t.amount === 500000 || t.amount === 487600));
  });

  // 10. Ambiguous / missing dates, corrupt rows, and generic narrations are flagged instead of silently broken
  await test('10. Missing dates, corrupt amounts, and ambiguous direction rows are flagged for review', () => {
    const csv = [
      'Fidelity Bank Statement',
      'Date,Description,Amount',
      '14/04/2026,SHOPRITE LEKKI,9500.00',
      ',SPAR VICTORIA ISLAND,6200.00',
      '16/04/2026,CORRUPT ROW AMOUNT,NOT_A_NUMBER',
      '17/04/2026,Payment,4000.00'
    ].join('\n');

    const res = parseStatementCsv(csv, 'fidelity_messy.csv');
    assert.equal(res.bankName, 'Fidelity Bank');
    assert.equal(res.transactions.length, 3);
    assert.equal(res.skippedRowCount, 1);
    assert.ok(res.flaggedRows?.[1]?.some((f) => f.toLowerCase().includes('date')));
    assert.ok(res.flaggedRows?.[2]?.some((f) => f.toLowerCase().includes('direction')));
    assert.ok(res.flaggedRows?.[2]?.some((f) => f.toLowerCase().includes('generic')));
    assert.ok((res.reviewWarnings?.length ?? 0) >= 2);
  });

  // 11. Multi-page PDF (60 rows across 3 pages) chunked via /api/parse-statement with cross-chunk dedup
  await test('11. Multi-page high-volume PDF (3 pages, 60 rows) processes across chunks without loss or duplication', async () => {
    const pages: string[][] = [];
    for (let p = 0; p < 3; p++) {
      const pageLines = [
        'Stanbic IBTC Bank Plc - Account Statement',
        'Account Number: 0011223344 Currency: NGN',
        'Trans Date | Narration | Debit | Credit | Balance'
      ];
      for (let i = 0; i < 20; i++) {
        const idx = p * 20 + i + 1;
        const day = String(((idx - 1) % 28) + 1).padStart(2, '0');
        pageLines.push(
          `${day}/04/2026 | POS SHOPRITE ORDER #${idx} REF STB2604${String(idx).padStart(4, '0')} | ${(1000 + idx * 10).toFixed(2)} | -- | 250,000.00`
        );
      }
      pages.push(pageLines);
    }

    const pdfBytes = buildMultiPageSyntheticPdf(pages);
    const pdfFile = new File([pdfBytes], 'stanbic_3pages.pdf', { type: 'application/pdf' });

    let chunkCalls = 0;
    const mockGemini: StatementGeminiClient = {
      generateStatementJson: async ({ contents }) => {
        chunkCalls++;
        const text = String((contents[0] as { text?: string })?.text || '');
        const matches = [...text.matchAll(/(\d{2})\/04\/2026 \| (POS SHOPRITE ORDER #(\d+) REF (STB2604\d{4})) \| ([\d.]+)/g)];
        return {
          text: JSON.stringify({
            bankName: 'Stanbic IBTC',
            currency: 'NGN',
            accountIdentifier: '0011223344',
            transactions: matches.map((m) => ({
              date: `2026-04-${m[1]}`,
              narration: m[2],
              amount: Number(m[5]),
              type: 'DEBIT',
              transactionRef: m[4]
            }))
          })
        };
      }
    };

    await withTestServer(mockGemini, async (baseUrl) => {
      const res = await parseStatementWithAiOcr(pdfFile, undefined, undefined, null, {
        getIdToken: async () => 'valid-cross-bank-token',
        fetchImpl: makeLocalFetch(baseUrl)
      });
      assert.ok(chunkCalls >= 1);
      assert.equal(res.bankName, 'Stanbic IBTC');
      assert.equal(res.transactions.length, 60);
      assert.equal(res.transactions[0].category, 'FOOD');
      assert.equal(res.transactions[59].transactionRef, 'STB26040060');
    });
  });

  // 12. Scanned/image-based PDF fallback triggers binary OCR mode and surfaces accurate OCR stage on failure
  await test('12. Scanned PDF falls back to binary OCR mode and reports accurate stage on failure/success', async () => {
    const scannedPdfBytes = buildMultiPageSyntheticPdf([['Scanned Copy']]);
    const scannedFile = new File([scannedPdfBytes], 'moniepoint_scanned.pdf', { type: 'application/pdf' });

    let sawInlineData = false;
    const okGemini: StatementGeminiClient = {
      generateStatementJson: async ({ contents }) => {
        sawInlineData = contents.some((part) => 'inlineData' in part);
        return {
          text: JSON.stringify({
            bankName: 'Moniepoint',
            currency: 'NGN',
            transactions: [
              { date: '2026-04-20', narration: 'POS FUEL STATION NNPC', amount: 15000, type: 'DEBIT' }
            ]
          })
        };
      }
    };

    await withTestServer(okGemini, async (baseUrl) => {
      const res = await parseStatementWithAiOcr(scannedFile, undefined, undefined, null, {
        getIdToken: async () => 'valid-cross-bank-token',
        fetchImpl: makeLocalFetch(baseUrl)
      });
      assert.equal(sawInlineData, true, 'Expected scanned PDF to fall back to binary inlineData OCR');
      assert.equal(res.bankName, 'Moniepoint');
      assert.equal(res.transactions.length, 1);
      assert.equal(res.transactions[0].category, 'POWER_FUEL');
    });

    // When binary OCR fails with 503 transient overload, error stage is 'ocr' and retryable === true
    const failingGemini: StatementGeminiClient = {
      generateStatementJson: async () => {
        const err = new Error('503 UNAVAILABLE');
        (err as { status?: number }).status = 503;
        throw err;
      }
    };
    await withTestServer(failingGemini, async (baseUrl) => {
      let caught: unknown = null;
      try {
        await parseStatementWithAiOcr(scannedFile, undefined, undefined, null, {
          getIdToken: async () => 'valid-cross-bank-token',
          fetchImpl: makeLocalFetch(baseUrl)
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(isStatementImportError(caught), 'Expected StatementImportError');
      assert.equal(caught.stage, 'ocr');
      assert.equal(caught.retryable, true);
    });
  });

  // 13. Corrupted / empty / mismatched files throw stage-specific file_validation errors (never service outage)
  await test('13. Corrupted, empty, and mismatched files throw file_validation errors (not generic outages)', async () => {
    // Empty CSV
    assert.throws(
      () => parseStatementCsv('   \n  ', 'empty.csv'),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'empty_csv'
    );

    // PDF bytes renamed as .csv
    assert.throws(
      () => parseStatementCsv('%PDF-1.4\n1 0 obj\n', 'renamed.csv'),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'binary_in_csv'
    );

    // Empty Excel
    const emptyXlsx = new File([], 'empty.xlsx');
    await assert.rejects(
      () => parseStatementExcel(emptyXlsx),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'empty_excel'
    );

    // PDF bytes renamed as .xlsx
    const pdfAsXlsx = new File([Buffer.from('%PDF-1.4 fake pdf')], 'renamed.xlsx');
    await assert.rejects(
      () => parseStatementExcel(pdfAsXlsx),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'pdf_in_excel'
    );

    // Empty PDF
    const emptyPdf = new File([], 'empty.pdf', { type: 'application/pdf' });
    await assert.rejects(
      () => parseStatementWithAiOcr(emptyPdf),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'empty_file'
    );
  });

  // 14. Categorization consistency across banks (no bank-specific category bias) + monetary edge cases
  await test('14. Categorization is bank-agnostic and monetary parser handles edge formats accurately', () => {
    const banks = [
      ['GTBank', 'gtb.csv'],
      ['OPay', 'opay.csv'],
      ['Kuda', 'kuda.csv'],
      ['Wise', 'wise.csv']
    ] as const;

    const categories = banks.map(([bank, file]) => {
      const csv = `${bank} Statement\nDate,Narration,Debit,Credit\n15/04/2026,POS CHICKEN REPUBLIC LEKKI,4500.00,\n`;
      return parseStatementCsv(csv, file).transactions[0].category;
    });
    assert.deepEqual(categories, ['FOOD', 'FOOD', 'FOOD', 'FOOD']);

    // Monetary parser unit verification
    assert.deepEqual(parseMonetaryAmount('(4,500.00)'), {
      value: 4500,
      sign: -1,
      explicitType: 'DEBIT',
      currency: null
    });
    assert.deepEqual(parseMonetaryAmount('1.250,50 EUR'), {
      value: 1250.5,
      sign: 1,
      explicitType: null,
      currency: 'EUR'
    });
    assert.deepEqual(parseMonetaryAmount('50,000.00 CR'), {
      value: 50000,
      sign: 1,
      explicitType: 'CREDIT',
      currency: null
    });
    assert.equal(parseMonetaryAmount('--'), null);
    assert.equal(parseMonetaryAmount('15/04/2026'), null);
    assert.equal(parseMonetaryAmount('0123456789'), null); // 10-digit account number rejected as amount
  });

  // 15. Sequential review order & duplicate retry safety across multiple bank files
  await test('15. Multi-bank batch preserves sequential review order and prevents duplicate saves on retry', () => {
    const stmt1 = parseStatementCsv(
      'Sterling Bank Statement\nDate,Narration,Debit,Credit,Reference\n15/04/2026,UBER RIDE LEKKI,3500.00,,STL100001\n',
      'sterling.csv'
    );
    const stmt2 = parseStatementCsv(
      'PalmPay Statement\nDate,Narration,Debit,Credit,Reference\n16/04/2026,MTN AIRTIME VTU,2000.00,,PLM200001\n',
      'palmpay.csv'
    );
    const reviewQueue = [stmt1, stmt2];
    assert.deepEqual(
      reviewQueue.map((r) => r.bankName),
      ['Sterling Bank', 'PalmPay']
    );

    const ledger: TransactionEntity[] = [];
    for (const item of reviewQueue) {
      const { accepted } = filterOutConfirmedDuplicates(item.transactions, ledger);
      accepted.forEach((t) => ledger.push({ ...t, id: ledger.length + 1 }));
    }
    assert.equal(ledger.length, 2);

    // Retrying the same two statements produces 0 new rows and marks both as confirmed duplicates
    for (const item of reviewQueue) {
      const assessments = evaluateDuplicateCandidates(item.transactions, ledger);
      assert.equal(assessments[0].confidence, 'confirmed');
    }
  });

  console.log(`\nCross-Bank Statement Compatibility Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
