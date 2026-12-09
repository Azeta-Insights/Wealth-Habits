import { StatementParseResult } from '../types';
import {
  extractTransactionsFromStatementTable,
  StatementImportError
} from './statementNormalization';
import {
  extractWorkbookSheetsFromXlsxBuffer,
  MAX_EXCEL_FILE_BYTES,
  ParsedWorkbookSheet,
  validateXlsxHeaderBytes
} from './xlsxOoxmlReader';
import type { ExcelWorkerRequest, ExcelWorkerResponse } from './excelParserWorker';

export {
  MAX_EXCEL_FILE_BYTES,
  MAX_WORKSHEET_ROWS,
  MAX_WORKSHEET_COLS,
  MAX_WORKSHEET_CELLS
} from './xlsxOoxmlReader';

const WORKER_PARSE_TIMEOUT_MS = 25_000;
let nextWorkerRequestId = 1;

/**
 * Offloads .xlsx ZIP decompression and XML parsing to a Web Worker in browsers
 * while falling back seamlessly to direct execution in Node.js or restricted environments.
 */
async function extractWorkbookSheets(
  buffer: ArrayBuffer,
  fileName: string
): Promise<ParsedWorkbookSheet[]> {
  if (typeof Worker === 'undefined') {
    return extractWorkbookSheetsFromXlsxBuffer(new Uint8Array(buffer), fileName);
  }

  return new Promise<ParsedWorkbookSheet[]>((resolve, reject) => {
    let worker: Worker | null = null;
    try {
      worker = new Worker(new URL('./excelParserWorker.ts', import.meta.url), {
        type: 'module'
      });
    } catch {
      // Worker construction unavailable (e.g., strict CSP or test environment): run directly
      try {
        resolve(extractWorkbookSheetsFromXlsxBuffer(new Uint8Array(buffer), fileName));
      } catch (err) {
        reject(err);
      }
      return;
    }

    let settled = false;
    const requestId = nextWorkerRequestId++;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
        worker = null;
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new StatementImportError(
          'This Excel file took too long to process. Please export a smaller date range or upload a CSV statement.',
          { stage: 'extraction', code: 'excel_parse_timeout' }
        )
      );
    }, WORKER_PARSE_TIMEOUT_MS);

    worker.onmessage = (event: MessageEvent<ExcelWorkerResponse>) => {
      const response = event.data;
      if (!response || response.id !== requestId || settled) return;
      settled = true;
      cleanup();

      if (response.ok) {
        resolve(response.sheets);
        return;
      }

      reject(
        new StatementImportError(response.error.message, {
          stage: response.error.stage ?? 'file_validation',
          code: response.error.code ?? 'corrupt_excel'
        })
      );
    };

    worker.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      // Fall back to main-thread execution if worker script fails to boot in preview/iframe environments
      try {
        resolve(extractWorkbookSheetsFromXlsxBuffer(new Uint8Array(buffer), fileName));
      } catch (err) {
        reject(err);
      }
    };

    const payload: ExcelWorkerRequest = { id: requestId, buffer, fileName };
    worker.postMessage(payload);
  });
}

/**
 * Bank-agnostic Excel (.xlsx) statement parser supporting Nigerian and international bank exports.
 * Enforces pre-read size limits (10 MB), ZIP signature checks, legacy .xls rejection,
 * ZIP-bomb & worksheet dimension bounds, preserves numeric signs, parses Excel date serials
 * without timezone drift, detects currency number formats, and scans multiple sheets.
 */
export async function parseStatementExcel(
  file: File,
  userName?: string | null
): Promise<StatementParseResult> {
  // 1. Enforce empty & maximum file size checks BEFORE reading the complete file into memory
  if (typeof file.size === 'number') {
    if (file.size === 0) {
      throw new StatementImportError(
        'This Excel file is empty. Please upload a valid bank statement spreadsheet.',
        { stage: 'file_validation', code: 'empty_excel' }
      );
    }

    if (file.size > MAX_EXCEL_FILE_BYTES) {
      throw new StatementImportError(
        'This Excel file exceeds the 10 MB upload limit. Please export a shorter date range or upload a CSV statement.',
        { stage: 'file_validation', code: 'excel_too_large' }
      );
    }
  }

  // 2. Inspect leading header bytes first (avoids allocating full buffer for invalid/legacy files)
  if (typeof file.slice === 'function') {
    let headerBuffer: ArrayBuffer;
    try {
      headerBuffer = await file.slice(0, 32).arrayBuffer();
    } catch {
      throw new StatementImportError(
        'Could not read the selected Excel file. Please try uploading it again.',
        { stage: 'file_validation', code: 'excel_read_failed' }
      );
    }
    validateXlsxHeaderBytes(new Uint8Array(headerBuffer), file.name);
  }

  // 3. Read full validated file buffer
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new StatementImportError(
      'Could not read the selected Excel file. Please try uploading it again.',
      { stage: 'file_validation', code: 'excel_read_failed' }
    );
  }

  if (!buffer || buffer.byteLength === 0) {
    throw new StatementImportError(
      'This Excel file is empty. Please upload a valid bank statement spreadsheet.',
      { stage: 'file_validation', code: 'empty_excel' }
    );
  }

  if (buffer.byteLength > MAX_EXCEL_FILE_BYTES) {
    throw new StatementImportError(
      'This Excel file exceeds the 10 MB upload limit. Please export a shorter date range or upload a CSV statement.',
      { stage: 'file_validation', code: 'excel_too_large' }
    );
  }

  // 4. Decompress & parse OOXML sheets (offloaded to Web Worker in browsers)
  const sheets = await extractWorkbookSheets(buffer, file.name);

  if (sheets.length === 0) {
    throw new StatementImportError(
      'No worksheets were found in this Excel file.',
      { stage: 'extraction', code: 'no_sheets' }
    );
  }

  // 5. Prioritize sheets whose names indicate statement/transaction tables, then scan remaining sheets
  const prioritizedSheets = [...sheets].sort((a, b) => {
    const score = (name: string) => {
      const lower = name.toLowerCase();
      if (lower.includes('statement') || lower.includes('transaction')) return 2;
      if (lower.includes('account') || lower.includes('history') || lower.includes('ledger')) return 1;
      return 0;
    };
    return score(b.name) - score(a.name);
  });

  let fallbackResult: StatementParseResult | null = null;
  let lastError: StatementImportError | null = null;

  for (const sheet of prioritizedSheets) {
    if (sheet.rows.length === 0) continue;

    try {
      const parsed = extractTransactionsFromStatementTable({
        rows: sheet.rows,
        fileName: file.name,
        userName
      });
      if (parsed.transactions.length > 0) {
        return parsed;
      }
      if (!fallbackResult) {
        fallbackResult = parsed;
      }
    } catch (err) {
      if (err instanceof StatementImportError) {
        lastError = err;
      }
    }
  }

  if (fallbackResult) {
    return fallbackResult;
  }

  if (lastError) {
    throw lastError;
  }

  throw new StatementImportError(
    'This spreadsheet appears to be empty or has no readable transaction table.',
    { stage: 'extraction', code: 'empty_spreadsheet' }
  );
}
