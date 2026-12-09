/**
 * Hardened Spreadsheet (.xlsx) Parser & Security Controls Verification Suite.
 *
 * Verifies:
 *  1. Multi-sheet workbooks & sheet-priority ordering (statement/transaction > account/history/ledger > other)
 *  2. Positive and negative signed numeric amounts
 *  3. Excel date serial interpretation (1900 and 1904 date systems) + inlineStr support
 *  4. Currency detection from Excel number formats (NGN/₦, GBP/£, EUR/€, USD/$)
 *  5. Empty and corrupt workbooks
 *  6. Invalid file signatures (random bytes, plain text, PDF renamed .xlsx)
 *  7. Oversized files (> 10 MB) rejected BEFORE full file buffer allocation
 *  8. Excessive worksheet dimensions (declared <dimension> bounds AND undeclared row/col overflow)
 *  9. ZIP-bomb / archive entry limit / path traversal rejection
 * 10. Legacy binary .xls rejection (both .xls extension and OLE2 magic bytes renamed .xlsx/.csv)
 * 11. Prototype pollution resilience (crafted XML attributes __proto__, constructor, prototype)
 * 12. CSV binary_in_csv compatibility with .xlsx renamed .csv
 *
 * Run with: npx tsx scripts/verifyHardenedExcelImport.ts
 */

import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import {
  MAX_EXCEL_FILE_BYTES,
  MAX_WORKSHEET_COLS,
  MAX_WORKSHEET_ROWS,
  parseStatementExcel
} from '../src/utils/excelStatementParser';
import { parseStatementCsv } from '../src/utils/statementParser';
import { isStatementImportError } from '../src/utils/statementNormalization';
import { buildLegacyOle2XlsFile, buildTestXlsxBytes, buildTestXlsxFile } from './xlsxTestHelper';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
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
  console.log('Running Hardened Spreadsheet (.xlsx) Parser & Security Controls Verification Suite...\n');

  // 1. Multi-sheet workbook & sheet priority ordering
  await test('1. Multi-sheet workbook prioritizes Statement/Transactions sheet over Summary/Notes sheets', async () => {
    const file = buildTestXlsxFile('multi_sheet_priority.xlsx', [
      {
        name: 'Summary',
        rows: [
          ['Account Overview'],
          ['Account Holder', 'Adaeze Nwosu'],
          ['Opening Balance', 120000],
          ['Closing Balance', 245000]
        ]
      },
      {
        name: 'Ledger',
        rows: [
          ['Date', 'Narration', 'Amount'],
          ['01/04/2026', 'STALE LEDGER ENTRY', -100]
        ]
      },
      {
        name: 'Transactions',
        rows: [
          ['OPay Statement of Account'],
          ['Date', 'Description', 'Amount', 'Balance'],
          ['10/04/2026', 'POS SHOPRITE IKEJA', -15400.5, 104599.5],
          ['11/04/2026', 'SALARY CREDIT APRIL', 250000, 354599.5],
          ['12/04/2026', 'UBER TRIP LAGOS', -4200, 350399.5]
        ]
      }
    ]);

    const result = await parseStatementExcel(file);
    assert.equal(result.transactions.length, 3, 'Should prioritize Transactions sheet (score 2) over Ledger (score 1) and Summary (score 0)');
    assert.equal(result.transactions[0].type, 'DEBIT');
    assert.equal(result.transactions[0].amount, 15400.5);
    assert.equal(result.transactions[1].type, 'CREDIT');
    assert.equal(result.transactions[1].amount, 250000);
    assert.equal(result.transactions[2].type, 'DEBIT');
    assert.equal(result.transactions[2].amount, 4200);
  });

  // 2. Signed positive/negative amounts & inline strings
  await test('2. Preserves signed positive/negative amounts and parses inlineStr cells + XML entities', async () => {
    const file = buildTestXlsxFile(
      'kuda_signed_inline.xlsx',
      [
        {
          name: 'Account Statement',
          rows: [
            ['Kuda Bank Statement'],
            ['Date', 'Description', 'Amount', 'Balance'],
            ['14/04/2026', 'CHICKEN & CHIPS <LEKKI> "POS"', -6750.25, 93249.75],
            ['15/04/2026', "CLIENT REFUND — O'NEIL & CO", 12500.75, 105750.5]
          ]
        }
      ],
      { useInlineStrings: true }
    );

    const result = await parseStatementExcel(file);
    assert.equal(result.transactions.length, 2);
    assert.equal(result.transactions[0].type, 'DEBIT');
    assert.equal(result.transactions[0].amount, 6750.25);
    assert.ok(result.transactions[0].narration.includes('CHICKEN & CHIPS <LEKKI>'));
    assert.equal(result.transactions[1].type, 'CREDIT');
    assert.equal(result.transactions[1].amount, 12500.75);
    assert.ok(result.transactions[1].narration.includes("O'NEIL & CO"));
  });

  // 3. Excel date serials (1900 and 1904 systems)
  await test('3. Accurately interprets Excel date serials under both 1900 and 1904 date systems', async () => {
    const d1 = new Date(2026, 3, 18); // 2026-04-18
    const d2 = new Date(2026, 3, 19); // 2026-04-19

    const file1900 = buildTestXlsxFile(
      'gtbank_1900_dates.xlsx',
      [
        {
          name: 'Statement',
          rows: [
            ['Date', 'Narration', 'Debit', 'Credit'],
            [d1, 'EKO ELECTRICITY PREPAID', 18000, ''],
            [d2, 'FREELANCE INVOICE', '', 95000]
          ],
          dateCols: [0]
        }
      ],
      { date1904: false }
    );

    const res1900 = await parseStatementExcel(file1900);
    assert.equal(res1900.transactions.length, 2);
    const dt1900 = new Date(res1900.transactions[0].timestamp);
    assert.equal(dt1900.getUTCFullYear(), 2026);
    assert.equal(dt1900.getUTCMonth(), 3);
    assert.equal(dt1900.getUTCDate(), 18);

    const file1904 = buildTestXlsxFile(
      'mac_excel_1904_dates.xlsx',
      [
        {
          name: 'Statement',
          rows: [
            ['Date', 'Narration', 'Debit', 'Credit'],
            [d1, 'MAC EXPORT PURCHASE', 9500, ''],
            [d2, 'MAC EXPORT REFUND', '', 15000]
          ],
          dateCols: [0]
        }
      ],
      { date1904: true }
    );

    const res1904 = await parseStatementExcel(file1904);
    assert.equal(res1904.transactions.length, 2);
    const dt1904 = new Date(res1904.transactions[0].timestamp);
    assert.equal(dt1904.getUTCFullYear(), 2026);
    assert.equal(dt1904.getUTCMonth(), 3);
    assert.equal(dt1904.getUTCDate(), 18);
  });

  // 4. Currency detection from Excel number formats (NGN, GBP, EUR, USD)
  await test('4. Detects NGN (₦), GBP (£), EUR (€), and USD ($) directly from Excel cell number formats', async () => {
    const cases = [
      { currency: 'NGN', fmt: '₦#,##0.00', file: 'ngn_fmt.xlsx' },
      { currency: 'GBP', fmt: '£#,##0.00', file: 'gbp_fmt.xlsx' },
      { currency: 'EUR', fmt: '€#,##0.00', file: 'eur_fmt.xlsx' },
      { currency: 'USD', fmt: '$#,##0.00', file: 'usd_fmt.xlsx' }
    ] as const;

    for (const tc of cases) {
      const file = buildTestXlsxFile(tc.file, [
        {
          name: 'Statement',
          rows: [
            ['Date', 'Description', 'Amount', 'Balance'],
            ['15/04/2026', 'MERCHANT PURCHASE', -42.5, 957.5],
            ['16/04/2026', 'CLIENT DEPOSIT', 500, 1457.5]
          ],
          formats: {
            C2: tc.fmt,
            C3: tc.fmt,
            D2: tc.fmt,
            D3: tc.fmt
          }
        }
      ]);

      const parsed = await parseStatementExcel(file);
      assert.equal(parsed.currency, tc.currency, `Expected ${tc.currency} from format ${tc.fmt}`);
      assert.equal(parsed.transactions.length, 2);
      assert.equal(parsed.transactions[0].type, 'DEBIT');
      assert.equal(parsed.transactions[0].amount, 42.5);
      assert.equal(parsed.transactions[1].type, 'CREDIT');
      assert.equal(parsed.transactions[1].amount, 500);
    }
  });

  // 5. Empty and corrupt workbooks
  await test('5. Rejects empty files, empty workbooks, and corrupt ZIP archives with clear errors', async () => {
    // 0-byte file
    const zeroFile = new File([], 'empty.xlsx');
    await assert.rejects(
      () => parseStatementExcel(zeroFile),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'empty_excel'
    );

    // Valid ZIP header but truncated/corrupt archive
    const corruptZip = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x12, 0x34])], 'corrupt.xlsx');
    await assert.rejects(
      () => parseStatementExcel(corruptZip),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'corrupt_excel'
    );

    // Valid ZIP missing xl/workbook.xml
    const noWorkbookZip = zipSync({ 'readme.txt': strToU8('not a workbook') });
    const noWorkbookFile = new File([noWorkbookZip.slice().buffer], 'missing_wb.xlsx');
    await assert.rejects(
      () => parseStatementExcel(noWorkbookFile),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'corrupt_excel'
    );

    // Valid workbook with blank sheet
    const blankSheetFile = buildTestXlsxFile('blank_sheet.xlsx', [{ name: 'Sheet1', rows: [] }]);
    await assert.rejects(
      () => parseStatementExcel(blankSheetFile),
      (err: unknown) => isStatementImportError(err) && err.stage === 'extraction' && err.code === 'empty_spreadsheet'
    );
  });

  // 6. Invalid file signatures (random bytes, plain text, PDF renamed .xlsx)
  await test('6. Rejects invalid file signatures (non-ZIP bytes, plain text, PDF renamed .xlsx)', async () => {
    const pdfRenamed = new File([new TextEncoder().encode('%PDF-1.7\n1 0 obj')], 'fake_statement.xlsx');
    await assert.rejects(
      () => parseStatementExcel(pdfRenamed),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'pdf_in_excel'
    );

    const textRenamed = new File([new TextEncoder().encode('Date,Description,Amount\n2026-04-01,Test,100')], 'csv_as_xlsx.xlsx');
    await assert.rejects(
      () => parseStatementExcel(textRenamed),
      (err: unknown) =>
        isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'invalid_xlsx_signature'
    );

    const randomBytes = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'png_as_xlsx.xlsx');
    await assert.rejects(
      () => parseStatementExcel(randomBytes),
      (err: unknown) =>
        isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'invalid_xlsx_signature'
    );
  });

  // 7. Oversized files (> 10 MB) rejected BEFORE full read into memory
  await test('7. Rejects files exceeding 10 MB before reading the complete file into memory', async () => {
    let arrayBufferCalled = false;
    let sliceCalled = false;
    const fakeOversizedFile = {
      name: 'huge_statement.xlsx',
      size: MAX_EXCEL_FILE_BYTES + 1,
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      slice: () => {
        sliceCalled = true;
        throw new Error('slice() must not be called for files exceeding 10 MB');
      },
      arrayBuffer: async () => {
        arrayBufferCalled = true;
        throw new Error('arrayBuffer() must not be called for files exceeding 10 MB');
      }
    } as unknown as File;

    await assert.rejects(
      () => parseStatementExcel(fakeOversizedFile),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'excel_too_large'
    );
    assert.equal(sliceCalled, false, 'Must reject > 10 MB file before calling file.slice()');
    assert.equal(arrayBufferCalled, false, 'Must reject > 10 MB file before calling file.arrayBuffer()');
  });

  // 8. Excessive worksheet dimensions (declared <dimension> AND actual cell overflow)
  await test('8. Rejects worksheets with excessive declared or actual row/column dimensions', async () => {
    // 8a. Spoofed huge <dimension ref="A1:XFD1048576"/>
    const hugeDimFile = buildTestXlsxFile('huge_dimension.xlsx', [
      {
        name: 'Statement',
        rows: [
          ['Date', 'Description', 'Amount'],
          ['15/04/2026', 'POS ITEM', -500]
        ],
        dimensionRefOverride: 'A1:XFD1048576'
      }
    ]);
    await assert.rejects(
      () => parseStatementExcel(hugeDimFile),
      (err: unknown) =>
        isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'excessive_worksheet_dimensions'
    );

    // 8b. Declared small <dimension ref="A1:C2"/>, but actual row index exceeds MAX_WORKSHEET_ROWS
    const spoofedRowSheetXml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<dimension ref="A1:C2"/>` +
      `<sheetData><row r="${MAX_WORKSHEET_ROWS + 5}"><c r="A${MAX_WORKSHEET_ROWS + 5}" t="inlineStr"><is><t>Overflow</t></is></c></row></sheetData>` +
      `</worksheet>`;
    const baseOverflowBytes = buildTestXlsxBytes([{ name: 'Statement', rows: [['Date']] }]);
    // Build fresh zip replacing sheet1.xml with spoofed overflow sheet
    const overflowRowZip = zipSync({
      'xl/workbook.xml': strToU8(
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Statement" sheetId="1" r:id="rId1"/></sheets></workbook>`
      ),
      'xl/_rels/workbook.xml.rels': strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
      ),
      'xl/worksheets/sheet1.xml': strToU8(spoofedRowSheetXml)
    });
    assert.ok(baseOverflowBytes.byteLength > 0);
    await assert.rejects(
      () => parseStatementExcel(new File([overflowRowZip.slice().buffer], 'overflow_rows.xlsx')),
      (err: unknown) =>
        isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'excessive_worksheet_dimensions'
    );

    // 8c. Actual column count exceeds MAX_WORKSHEET_COLS (e.g., col 70 = BS)
    const wideRow = Array.from({ length: MAX_WORKSHEET_COLS + 5 }, (_, i) => `Col${i}`);
    const wideFile = buildTestXlsxFile('too_many_cols.xlsx', [
      { name: 'Statement', rows: [wideRow], dimensionRefOverride: 'A1:C1' }
    ]);
    await assert.rejects(
      () => parseStatementExcel(wideFile),
      (err: unknown) =>
        isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'excessive_worksheet_dimensions'
    );
  });

  // 9. ZIP archive entry count & path traversal limits
  await test('9. Rejects ZIP path traversal and excessive ZIP entry counts', async () => {
    const traversalFile = buildTestXlsxFile(
      'zip_slip.xlsx',
      [{ name: 'Statement', rows: [['Date', 'Amount'], ['15/04/2026', -500]] }],
      { extraEntries: { '../../evil.txt': strToU8('malicious') } }
    );
    await assert.rejects(
      () => parseStatementExcel(traversalFile),
      (err: unknown) => isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'corrupt_excel'
    );

    const manyEntries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 260; i++) {
      manyEntries[`xl/dummy/entry_${i}.txt`] = strToU8('x');
    }
    const bombEntriesFile = buildTestXlsxFile(
      'too_many_entries.xlsx',
      [{ name: 'Statement', rows: [['Date', 'Amount'], ['15/04/2026', -500]] }],
      { extraEntries: manyEntries }
    );
    await assert.rejects(
      () => parseStatementExcel(bombEntriesFile),
      (err: unknown) =>
        isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'excel_archive_limit'
    );
  });

  // 10. Legacy .xls rejection (both extension & OLE2 magic bytes)
  await test('10. Rejects legacy binary .xls files (both .xls extension and OLE2 bytes renamed .xlsx) with re-save guidance', async () => {
    const legacyXls = buildLegacyOle2XlsFile('gtbank_old.xls');
    await assert.rejects(
      () => parseStatementExcel(legacyXls),
      (err: unknown) =>
        isStatementImportError(err) &&
        err.stage === 'file_validation' &&
        err.code === 'legacy_xls_unsupported' &&
        err.message.includes('.xlsx') &&
        err.message.includes('.csv')
    );

    // Legacy OLE2 file renamed with .xlsx extension
    const ole2RenamedXlsx = buildLegacyOle2XlsFile('renamed_legacy.xlsx');
    await assert.rejects(
      () => parseStatementExcel(ole2RenamedXlsx),
      (err: unknown) =>
        isStatementImportError(err) &&
        err.stage === 'file_validation' &&
        err.code === 'legacy_xls_unsupported' &&
        err.message.includes('.xlsx') &&
        err.message.includes('.csv')
    );

    // Valid ZIP renamed .xls still rejected consistently with legacy guidance
    const zipRenamedXls = buildTestXlsxFile('renamed_to_old.xls', [
      {
        name: 'Statement',
        rows: [
          ['Date', 'Description', 'Amount'],
          ['15/04/2026', 'POS', -1000]
        ]
      }
    ]);
    await assert.rejects(
      () => parseStatementExcel(zipRenamedXls),
      (err: unknown) =>
        isStatementImportError(err) && err.stage === 'file_validation' && err.code === 'legacy_xls_unsupported'
    );
  });

  // 11. Prototype pollution immunity
  await test('11. Immune to prototype pollution via crafted XML sheet names and attributes', async () => {
    const craftedZip = zipSync({
      'xl/workbook.xml': strToU8(
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
          `<sheets><sheet name="__proto__" sheetId="1" r:id="rId1" constructor="polluted" __proto__="polluted"/></sheets></workbook>`
      ),
      'xl/_rels/workbook.xml.rels': strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
      ),
      'xl/worksheets/sheet1.xml': strToU8(
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
          `<row r="1"><c r="A1" t="inlineStr" __proto__="bad"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Description</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c></row>` +
          `<row r="2"><c r="A2" t="inlineStr"><is><t>15/04/2026</t></is></c><c r="B2" t="inlineStr"><is><t>SAFE MERCHANT</t></is></c><c r="C2"><v>-2500</v></c></row>` +
          `</sheetData></worksheet>`
      )
    });

    const parsed = await parseStatementExcel(new File([craftedZip.slice().buffer], 'proto_test.xlsx'));
    assert.equal(parsed.transactions.length, 1);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
  });

  // 12. CSV binary_in_csv compatibility with .xlsx saved as .csv
  await test('12. Preserves CSV binary_in_csv detection and allows Excel fallback for .xlsx saved with .csv extension', async () => {
    const xlsxBytes = buildTestXlsxBytes([
      {
        name: 'Statement',
        rows: [
          ['Date', 'Description', 'Amount'],
          ['15/04/2026', 'GTBANK POS TEST', -3400]
        ]
      }
    ]);
    const xlsxAsCsvFile = new File([xlsxBytes.slice().buffer], 'bank_export.csv', { type: 'text/csv' });
    const rawText = await xlsxAsCsvFile.text();
    assert.throws(
      () => parseStatementCsv(rawText, xlsxAsCsvFile.name),
      (err: unknown) => isStatementImportError(err) && err.code === 'binary_in_csv'
    );

    const fallbackParsed = await parseStatementExcel(xlsxAsCsvFile);
    assert.equal(fallbackParsed.transactions.length, 1);
    assert.equal(fallbackParsed.transactions[0].amount, 3400);
    assert.equal(fallbackParsed.transactions[0].type, 'DEBIT');
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
