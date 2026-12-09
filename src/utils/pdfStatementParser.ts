import { StatementParseResult } from '../types';
import {
  extractPdfDocumentLocally,
  hasUsableStatementText,
  isOpayInternalMirrorRow,
  parseStatementWithAiOcr,
  StatementAiParserDeps
} from './aiStatementParser';
import { StatementImportError } from './statementNormalization';
import { tryParseStructuredPdfStatement } from './structuredPdfStatementParser';

export { isOpayInternalMirrorRow };

/**
 * Primary PDF bank statement import pipeline:
 * 1. Extract structured positioned text locally once using pdfjs-dist.
 * 2. Attempt high-confidence deterministic local extraction (OPay & structured tabular bank PDFs)
 *    across the full statement without any 95 KB truncation or Gemini network calls.
 * 3. Automatically fall back to the authenticated Gemini text/OCR endpoint whenever the PDF
 *    is scanned, unstructured, or fails any structural confidence/integrity check.
 */
export async function parseStatementPdf(
  file: File,
  password?: string,
  onProgress?: (currentPage: number, totalPages: number, status: string) => void,
  userName?: string | null,
  deps?: StatementAiParserDeps
): Promise<StatementParseResult> {
  if (!file || file.size === 0) {
    throw new StatementImportError(
      'This statement file is empty. Please upload a valid PDF statement.',
      { stage: 'file_validation', code: 'empty_file' }
    );
  }

  onProgress?.(1, 1, 'Reading PDF statement locally...');
  const extracted = await extractPdfDocumentLocally(file, password, onProgress, deps);

  if (hasUsableStatementText(extracted.sanitizedFullText)) {
    onProgress?.(
      extracted.pageCount,
      extracted.pageCount,
      'Analyzing structured statement rows locally...'
    );
    const localAttempt = tryParseStructuredPdfStatement(extracted.doc, file.name, userName);
    if (localAttempt.accepted) {
      onProgress?.(
        extracted.pageCount,
        extracted.pageCount,
        `Extracted ${localAttempt.result.transactions.length} transactions locally.`
      );
      return localAttempt.result;
    }
  }

  // Uncertain structure or scanned PDF -> fall back cleanly to authenticated Gemini extraction
  return parseStatementWithAiOcr(
    file,
    (status) => {
      onProgress?.(extracted.pageCount || 1, extracted.pageCount || 1, status);
    },
    password,
    userName,
    {
      ...deps,
      preExtractedDocument: extracted.doc
    }
  );
}