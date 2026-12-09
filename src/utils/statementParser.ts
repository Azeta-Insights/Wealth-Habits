import { StatementParseResult } from '../types';
import {
  extractTransactionsFromStatementTable,
  StatementImportError
} from './statementNormalization';

const SUPPORTED_DELIMITERS = [',', ';', '\t'] as const;
type CsvDelimiter = (typeof SUPPORTED_DELIMITERS)[number];

/**
 * Auto-detect the most consistent field delimiter (comma, semicolon, or tab)
 * outside double-quoted strings across the top non-empty lines of a CSV/TSV file.
 */
function detectCsvDelimiter(content: string): CsvDelimiter {
  const sampleLines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 30);

  if (sampleLines.length === 0) return ',';

  let bestDelimiter: CsvDelimiter = ',';
  let bestScore = -1;

  for (const delim of SUPPORTED_DELIMITERS) {
    const counts: number[] = [];
    for (const line of sampleLines) {
      let inQuotes = false;
      let count = 0;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === delim && !inQuotes) {
          count++;
        }
      }
      if (count > 0) counts.push(count);
    }

    if (counts.length === 0) continue;

    // Score favors delimiters that appear consistently with >= 2 separators across multiple rows
    const freq = new Map<number, number>();
    for (const c of counts) {
      freq.set(c, (freq.get(c) || 0) + 1);
    }
    let modeCount = 0;
    let modeCols = 0;
    for (const [cols, hits] of freq.entries()) {
      if (hits > modeCount || (hits === modeCount && cols > modeCols)) {
        modeCount = hits;
        modeCols = cols;
      }
    }

    const consistencyScore = modeCount * (modeCols >= 2 ? 3 : 1) + counts.length;
    if (consistencyScore > bestScore) {
      bestScore = consistencyScore;
      bestDelimiter = delim;
    }
  }

  return bestDelimiter;
}

/**
 * RFC-4180 compliant CSV/TSV/semicolon parser:
 * - Only double-quotes (") quote fields; apostrophes (') inside merchant names (e.g. "O'Neal Pharmacy")
 *   are preserved literally and never break column boundaries.
 * - Supports escaped double-quotes ("") and embedded newlines inside quoted descriptions.
 */
export function parseDelimitedRows(content: string, delimiter?: CsvDelimiter): string[][] {
  const cleaned = content.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return [];

  const activeDelimiter = delimiter ?? detectCsvDelimiter(cleaned);
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"' && currentField.trim().length === 0) {
      inQuotes = true;
      currentField = '';
      continue;
    }

    if (ch === activeDelimiter) {
      currentRow.push(currentField.trim());
      currentField = '';
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && next === '\n') {
        i++;
      }
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
      continue;
    }

    currentField += ch;
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      rows.push(currentRow);
    }
  }

  return rows;
}

function looksLikeBinaryPayload(content: string): boolean {
  const head = content.slice(0, 256);
  if (/^%PDF-\d\.\d/.test(head) || head.startsWith('PK\x03\x04') || head.startsWith('\x89PNG')) {
    return true;
  }
  let nulCount = 0;
  const sampleLen = Math.min(content.length, 2048);
  for (let i = 0; i < sampleLen; i++) {
    if (content.charCodeAt(i) === 0) nulCount++;
  }
  return sampleLen > 0 && nulCount / sampleLen > 0.05;
}

/**
 * Bank-agnostic CSV / TSV / semicolon statement parser supporting Nigerian and international exports.
 */
export function parseStatementCsv(
  content: string,
  fileName: string,
  userName?: string | null
): StatementParseResult {
  if (typeof content !== 'string' || !content.replace(/^\uFEFF/, '').trim()) {
    throw new StatementImportError(
      'This CSV file is empty. Please upload a bank statement containing transaction rows.',
      { stage: 'file_validation', code: 'empty_csv' }
    );
  }

  if (looksLikeBinaryPayload(content)) {
    throw new StatementImportError(
      'This file appears to be a binary document (such as a PDF or Excel workbook) rather than plain CSV text. Please upload it with its original file extension.',
      { stage: 'file_validation', code: 'binary_in_csv' }
    );
  }

  const rows = parseDelimitedRows(content);
  if (rows.length === 0) {
    throw new StatementImportError(
      'No readable table rows were found in this CSV statement.',
      { stage: 'extraction', code: 'no_csv_rows' }
    );
  }

  return extractTransactionsFromStatementTable({
    rows,
    fileName,
    userName
  });
}
