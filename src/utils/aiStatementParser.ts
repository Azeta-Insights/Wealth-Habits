import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { StatementImportStage, StatementParseResult } from '../types';
import {
  extractIdentifiersFromText,
  normalizeAccountIdentifier
} from './duplicateDetection';
import {
  detectCurrencyFromText,
  extractStatementBalancesFromText,
  finalizeStatementTransactions,
  identifyStatementProvider,
  isNonTransactionStatementRow,
  normalizeCurrencyCode,
  normalizeStatementDate,
  parseMonetaryAmount,
  pruneOpayDuplicateMirrorCandidates,
  RawNormalizedCandidate,
  StatementImportError
} from './statementNormalization';
import {
  buildStructuredPdfDocumentFromText,
  compactStatementExtractedText,
  extractStructuredPdfPage,
  PdfTextItemLike,
  StructuredPdfDocument,
  StructuredPdfPage
} from './structuredPdfStatementParser';
import { getCurrentUserIdToken } from './firebase';

let pdfWorkerInitPromise: Promise<void> | null = null;

/**
 * Configure pdfjs-dist v6 legacy worker reliably in both browser (Vite) and Node.js runtimes.
 * Setting workerSrc = '' causes pdfjs-dist v6 to throw "No GlobalWorkerOptions.workerSrc specified",
 * which previously caused EVERY PDF to skip local text extraction and fall back to raw binary upload.
 */
async function ensurePdfJsWorkerConfigured(): Promise<void> {
  if (pdfWorkerInitPromise) {
    return pdfWorkerInitPromise;
  }

  pdfWorkerInitPromise = (async () => {
    const globalRef = globalThis as Record<string, unknown>;

    // In browser environments, point GlobalWorkerOptions.workerSrc to Vite-bundled worker asset
    if (typeof window !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      try {
        pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
          'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
          import.meta.url
        ).toString();
      } catch {
        // Fall through to in-thread pdfjsWorker registration below
      }
    }

    // Ensure globalThis.pdfjsWorker is registered for Node.js or environments where Web Workers are unavailable
    if (
      typeof window === 'undefined' ||
      !pdfjsLib.GlobalWorkerOptions.workerSrc
    ) {
      if (!globalRef.pdfjsWorker) {
        try {
          // @ts-expect-error pdfjs-dist does not ship TypeScript declarations for its worker bundle
          const workerModule = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs');
          if (workerModule && typeof workerModule === 'object' && 'WorkerMessageHandler' in workerModule) {
            globalRef.pdfjsWorker = workerModule;
          }
        } catch (err) {
          console.warn('PDF worker fallback initialization warning:', err);
        }
      }
    }
  })();

  return pdfWorkerInitPromise;
}

export function isOpayInternalMirrorRow(text: string): boolean {
  return isNonTransactionStatementRow(text);
}

interface ServerParsedTransaction {
  date?: string;
  narration?: string;
  amount?: number | string;
  type?: string;
  bankName?: string;
  transactionRef?: string;
  sessionId?: string;
  accountIdentifier?: string;
}

interface ServerParseResponse {
  success?: boolean;
  stage?: StatementImportStage;
  error?: string;
  upstreamStatus?: number;
  errorCategory?: string;
  requestId?: string;
  result?: {
    bankName?: string;
    currency?: string;
    accountIdentifier?: string;
    openingBalance?: number | null;
    closingBalance?: number | null;
    fileName?: string;
    transactions?: ServerParsedTransaction[];
  };
}

// Client-side timeout exceeds the server's 100-second processing deadline so server responses arrive first
const CLIENT_PARSE_TIMEOUT_MS = 115_000;
export const CLIENT_MAX_EXTRACTED_TEXT_CHARS = 95_000;

/**
 * Reconstruct row-aligned text from pdfjs-dist text items so tabular bank statements
 * (like OPay, GTBank, Access, and Zenith multi-page PDFs) keep each transaction on its own line
 * rather than collapsing the entire page into a single line.
 */
export function extractStructuredPdfPageText(items: PdfTextItemLike[]): string {
  return extractStructuredPdfPage(items, 1).text;
}

/**
 * Verify that locally extracted PDF text actually contains readable statement content
 * rather than only a short legal watermark or garbled custom-font glyphs.
 * Returns false so the client automatically falls back to sending the binary PDF for visual OCR.
 */
export function hasUsableStatementText(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (trimmed.length <= 50) return false;

  const replacementMatches = trimmed.match(/\uFFFD/g);
  if (replacementMatches && replacementMatches.length / trimmed.length > 0.05) {
    return false;
  }

  const hasAmountLike = /\d[\d,.]*(?:[.,]\d{2})?/.test(trimmed);
  const hasDateOrStatementCue =
    /\b\d{4}[\/\- ]\d{1,2}[\/\- ]\d{1,2}\b/.test(trimmed) ||
    /\b\d{4}\s+[A-Za-z]{3,9}\s+\d{1,2}\b/.test(trimmed) ||
    /\b\d{1,2}[\/\- ](?:\d{1,2}|[A-Za-z]{3,9})[\/\- ]\d{2,4}\b/.test(trimmed) ||
    /\b[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}\b/.test(trimmed) ||
    /\b(?:debit|credit|balance|transfer|withdrawal|deposit|narration|description|transaction|pos|airtime|money\s+out|money\s+in|outflow|inflow)\b/i.test(
      trimmed
    );

  return hasAmountLike && hasDateOrStatementCue;
}

function getSafeUserErrorMessage(status: number, serverError?: string, requestId?: string): string {
  const cleanedServerError =
    typeof serverError === 'string' &&
    serverError.trim().length > 0 &&
    serverError.trim().length <= 300 &&
    !/^\s*<!doctype|^\s*<html|<pre>|\bat\s+\S+\s*\(/i.test(serverError)
      ? serverError.trim()
      : '';

  const baseMessage =
    cleanedServerError ||
    (() => {
      switch (status) {
        case 400:
          return 'This statement file could not be processed. Please verify the file is a valid PDF or image, or upload an Excel (.xlsx) or CSV statement.';
        case 401:
          return 'Please sign in to analyze PDF or image statements, or upload an Excel (.xlsx) or CSV statement.';
        case 403:
          return 'Your current session is not permitted to use AI statement analysis. Please sign in or upload an Excel (.xlsx) or CSV statement.';
        case 413:
          return 'This statement file is too large for AI analysis. Please upload a smaller PDF or image (under 10 MB), or upload an Excel (.xlsx) or CSV statement.';
        case 415:
          return 'Unsupported document format. Please upload a valid PDF, PNG, JPEG, or WebP file, or upload an Excel (.xlsx) or CSV statement.';
        case 429:
          return 'You have reached the temporary limit for AI statement scans. Please try again shortly, or upload an Excel (.xlsx) or CSV statement.';
        case 502:
          return 'The statement analysis service returned an unexpected response. Please try again in a moment, or upload an Excel (.xlsx) or CSV statement.';
        case 503:
          return 'The statement analysis service is temporarily unavailable. Please try again shortly, or upload an Excel (.xlsx) or CSV statement.';
        case 504:
          return 'Statement analysis timed out before completing. Please try again, or upload an Excel (.xlsx) or CSV statement.';
        default:
          return 'Statement analysis could not be completed right now. Please try again, or upload an Excel (.xlsx) or CSV statement.';
      }
    })();

  if (requestId && /^stmt_[a-f0-9]{6,16}$/i.test(requestId) && !baseMessage.includes(requestId)) {
    return `${baseMessage} (Ref: ${requestId})`;
  }
  return baseMessage;
}

function resolveStageForHttpStatus(
  status: number,
  usedOcrMode: boolean,
  serverStage?: StatementImportStage
): StatementImportStage {
  if (serverStage) return serverStage;
  if (status === 400 || status === 401 || status === 403 || status === 413 || status === 415) {
    return 'file_validation';
  }
  return usedOcrMode ? 'ocr' : 'ai_parsing';
}

function isHtmlResponsePayload(rawText: string, contentType: string): boolean {
  if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
    return true;
  }
  return /^\s*(<!doctype\s+html|<html\b)/i.test(rawText);
}

function tryParseServerJson(rawText: string): ServerParseResponse | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as ServerParseResponse;
    }
    return null;
  } catch {
    return null;
  }
}

function inferStatementMimeType(file: File, isPdf: boolean): string | undefined {
  const declared = (file.type || '').trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream') {
    return declared;
  }
  const lowerName = (file.name || '').toLowerCase();
  if (isPdf || lowerName.endsWith('.pdf')) return 'application/pdf';
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return undefined;
}

function readFileAsBase64(file: File): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        resolve(result.includes(',') ? result.split(',')[1] : result);
      };
      reader.onerror = () =>
        reject(
          new StatementImportError('Could not read the selected statement file.', {
            stage: 'file_validation',
            code: 'file_read_error'
          })
        );
      reader.readAsDataURL(file);
    });
  }

  return file.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  });
}

export interface StatementAiParserDeps {
  getIdToken?: (forceRefresh?: boolean) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  extractPdfText?: (file: File, password?: string) => Promise<string | null | undefined>;
  preExtractedDocument?: StructuredPdfDocument;
}

/**
 * Extract positioned pages and sanitized full text from a PDF file once using pdfjs-dist.
 * Reused by both deterministic local structured PDF parsing and the Gemini fallback so
 * PDF.js never has to decode the same file twice.
 */
export async function extractPdfDocumentLocally(
  file: File,
  password?: string,
  onProgress?: (currentPage: number, totalPages: number, status: string) => void,
  deps?: Pick<StatementAiParserDeps, 'extractPdfText'>
): Promise<{ doc: StructuredPdfDocument; sanitizedFullText: string; pageCount: number }> {
  if (deps?.extractPdfText) {
    const raw = (await deps.extractPdfText(file, password)) ?? '';
    const sanitized = raw.replace(/\u0000/g, '');
    const doc = buildStructuredPdfDocumentFromText(sanitized);
    return {
      doc,
      sanitizedFullText: sanitized,
      pageCount: doc.pageCount
    };
  }

  try {
    await ensurePdfJsWorkerConfigured();
    const arrayBuffer = await file.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({
      data: arrayBuffer,
      password: password || undefined
    });
    const pdf = await loadingTask.promise;
    const pages: StructuredPdfPage[] = [];
    let fullText = '';
    const numPages = pdf.numPages;

    try {
      for (let pageNum = 1; pageNum <= numPages; pageNum++) {
        onProgress?.(pageNum, numPages, `Reading page ${pageNum} of ${numPages} locally...`);
        const page = await pdf.getPage(pageNum);
        const textContent = await page.getTextContent();
        const structuredPage = extractStructuredPdfPage(textContent.items as PdfTextItemLike[], pageNum);
        pages.push(structuredPage);
        if (structuredPage.text) {
          fullText += `\n--- Page ${pageNum} ---\n` + structuredPage.text;
        }
      }
    } finally {
      if (typeof loadingTask.destroy === 'function') {
        await loadingTask.destroy().catch(() => {});
      }
    }

    const sanitizedFullText = fullText.replace(/\u0000/g, '');
    return {
      doc: {
        pages,
        fullText: sanitizedFullText,
        pageCount: numPages
      },
      sanitizedFullText,
      pageCount: numPages
    };
  } catch (pdfErr: unknown) {
    const errObj = pdfErr as { name?: string; message?: string } | null;
    console.warn('Local PDF text extraction warning:', pdfErr);
    if (
      errObj?.name === 'PasswordException' ||
      (typeof errObj?.message === 'string' && errObj.message.toLowerCase().includes('password'))
    ) {
      throw pdfErr; // Let password prompt modal handle it
    }
    return {
      doc: { pages: [], fullText: '', pageCount: 0 },
      sanitizedFullText: '',
      pageCount: 0
    };
  }
}

export async function parseStatementWithAiOcr(
  file: File,
  onProgress?: (status: string) => void,
  password?: string,
  userName?: string | null,
  deps?: StatementAiParserDeps
): Promise<StatementParseResult> {
  if (!file || file.size === 0) {
    throw new StatementImportError(
      'This statement file is empty. Please upload a valid PDF or image statement.',
      { stage: 'file_validation', code: 'empty_file' }
    );
  }

  onProgress?.('Extracting text from statement...');

  let sanitizedFullText = '';
  let pageCount = 0;
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

  // 1. Reuse pre-extracted PDF text if already extracted by parseStatementPdf, else read locally
  if (deps?.preExtractedDocument) {
    sanitizedFullText = (deps.preExtractedDocument.fullText || '').replace(/\u0000/g, '');
    pageCount = deps.preExtractedDocument.pageCount;
  } else if (isPdf) {
    const extracted = await extractPdfDocumentLocally(
      file,
      password,
      (_current, _total, status) => onProgress?.(status),
      deps
    );
    sanitizedFullText = extracted.sanitizedFullText;
    pageCount = extracted.pageCount;
  }

  const useExtractedTextMode = hasUsableStatementText(sanitizedFullText);
  const usedOcrMode = !useExtractedTextMode;

  onProgress?.(
    usedOcrMode
      ? 'Running OCR and AI-assisted transaction extraction...'
      : 'Sending statement text for AI-assisted transaction extraction...'
  );

  let requestBody: Record<string, string | number>;
  if (useExtractedTextMode) {
    // Prune standalone OWealth mirrors and repeated multi-page boilerplate BEFORE checking the size cap
    const { compactedText } = compactStatementExtractedText(sanitizedFullText);
    const textForAi = compactedText.length > 0 ? compactedText : sanitizedFullText.trim();

    // Never silently truncate trailing transactions!
    if (textForAi.length > CLIENT_MAX_EXTRACTED_TEXT_CHARS) {
      throw new StatementImportError(
        'This PDF statement exceeds the single-upload AI text limit after compaction, so we stopped rather than dropping trailing transactions. Please export a shorter date range, or upload an Excel (.xlsx) or CSV statement.',
        {
          stage: 'extraction',
          code: 'statement_text_too_large',
          retryable: false,
          status: 413
        }
      );
    }

    requestBody = {
      extractedText: textForAi,
      fileName: file.name,
      ...(pageCount > 0 ? { pageCount } : {}),
      extractedTextChars: textForAi.length
    };
  } else {
    const base64Data = await readFileAsBase64(file);
    const inferredMimeType = inferStatementMimeType(file, isPdf);

    requestBody = {
      fileBase64: base64Data,
      ...(inferredMimeType ? { mimeType: inferredMimeType } : {}),
      fileName: file.name,
      ...(pageCount > 0 ? { pageCount } : {})
    };
  }

  const resolveIdToken = deps?.getIdToken ?? getCurrentUserIdToken;
  const fetchFn = deps?.fetchImpl ?? fetch;

  const initialIdToken = await resolveIdToken(false);
  if (!initialIdToken) {
    throw new StatementImportError(getSafeUserErrorMessage(401), {
      stage: 'file_validation',
      code: 'auth_required',
      status: 401
    });
  }

  const sendParseRequest = async (idToken: string): Promise<Response> => {
    const controller = new AbortController();
    let clientTimedOut = false;
    const timeoutId = setTimeout(() => {
      clientTimedOut = true;
      controller.abort();
    }, CLIENT_PARSE_TIMEOUT_MS);

    try {
      return await fetchFn('/api/parse-statement', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${idToken}`,
          'X-Statement-Structured-Errors': '1'
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });
    } catch (fetchErr: unknown) {
      const errName = fetchErr instanceof Error ? fetchErr.name : '';
      if (clientTimedOut || errName === 'AbortError') {
        throw new StatementImportError(
          'Statement analysis timed out waiting for the server. Please try again, or upload an Excel (.xlsx) or CSV statement.',
          {
            stage: usedOcrMode ? 'ocr' : 'ai_parsing',
            code: 'client_timeout',
            retryable: true,
            status: 504
          }
        );
      }
      throw new StatementImportError(
        'Could not reach the statement analysis server. Please check your internet connection and try again, or upload an Excel (.xlsx) or CSV statement.',
        {
          stage: usedOcrMode ? 'ocr' : 'ai_parsing',
          code: 'network_error',
          retryable: true
        }
      );
    } finally {
      clearTimeout(timeoutId);
    }
  };

  let response = await sendParseRequest(initialIdToken);

  // If the cached Firebase ID token expired right before the request, force-refresh once and retry
  if (response.status === 401) {
    const refreshedToken = await resolveIdToken(true);
    if (refreshedToken && refreshedToken !== initialIdToken) {
      response = await sendParseRequest(refreshedToken);
    }
  }

  const headerRequestId = response.headers.get('x-request-id') || undefined;

  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    throw new StatementImportError(getSafeUserErrorMessage(response.status, undefined, headerRequestId), {
      stage: resolveStageForHttpStatus(response.status, usedOcrMode),
      code: `http_${response.status}`,
      retryable: response.status >= 500 || response.status === 429,
      status: response.status,
      requestId: headerRequestId
    });
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const isJsonContentType = contentType.includes('application/json') || contentType.includes('+json');
  const isHtmlResponse = isHtmlResponsePayload(rawText, contentType);
  const payload = isHtmlResponse ? null : tryParseServerJson(rawText);
  const resolvedRequestId = payload?.requestId || headerRequestId;

  if (!response.ok) {
    const serverMessage = !isHtmlResponse && (isJsonContentType || payload) ? payload?.error : undefined;
    throw new StatementImportError(
      getSafeUserErrorMessage(response.status, serverMessage, resolvedRequestId),
      {
        stage: resolveStageForHttpStatus(response.status, usedOcrMode, payload?.stage),
        code: payload?.errorCategory ? `server_${payload.errorCategory}` : `http_${response.status}`,
        retryable: response.status >= 500 || response.status === 429,
        status: response.status,
        requestId: resolvedRequestId,
        errorCategory: payload?.errorCategory
      }
    );
  }

  if (isHtmlResponse) {
    throw new StatementImportError(getSafeUserErrorMessage(503, undefined, resolvedRequestId), {
      stage: usedOcrMode ? 'ocr' : 'ai_parsing',
      code: 'html_proxy_response',
      retryable: true,
      status: 503,
      requestId: resolvedRequestId
    });
  }

  // Handle proxy-safe structured error envelope (HTTP 200 with success: false & upstreamStatus 502/503/504)
  if (payload && payload.success === false) {
    const effectiveStatus =
      typeof payload.upstreamStatus === 'number' && payload.upstreamStatus >= 400 && payload.upstreamStatus < 600
        ? payload.upstreamStatus
        : 502;
    throw new StatementImportError(
      getSafeUserErrorMessage(effectiveStatus, payload.error, resolvedRequestId),
      {
        stage: resolveStageForHttpStatus(effectiveStatus, usedOcrMode, payload.stage),
        code: payload.errorCategory ? `server_${payload.errorCategory}` : `http_${effectiveStatus}`,
        retryable: effectiveStatus >= 500 || effectiveStatus === 429,
        status: effectiveStatus,
        requestId: resolvedRequestId,
        errorCategory: payload.errorCategory
      }
    );
  }

  if (
    !payload ||
    payload.success !== true ||
    !payload.result ||
    typeof payload.result !== 'object' ||
    Array.isArray(payload.result) ||
    !Array.isArray(payload.result.transactions)
  ) {
    throw new StatementImportError(getSafeUserErrorMessage(502, payload?.error, resolvedRequestId), {
      stage: 'normalization',
      code: 'invalid_server_payload',
      retryable: true,
      status: 502,
      requestId: resolvedRequestId
    });
  }

  const headerSlice = sanitizedFullText.slice(0, 1500);
  const serverBankName = payload.result.bankName?.trim();
  const detectedBank =
    serverBankName && serverBankName.toLowerCase() !== 'bank statement'
      ? serverBankName
      : identifyStatementProvider(file.name, headerSlice);

  const textHeaderAccount = extractIdentifiersFromText(headerSlice).accountIdentifier;
  const statementAccountId =
    normalizeAccountIdentifier(payload.result.accountIdentifier) || textHeaderAccount;

  const textBalances = extractStatementBalancesFromText(sanitizedFullText);
  const openingBalance =
    typeof payload.result.openingBalance === 'number' && Number.isFinite(payload.result.openingBalance)
      ? payload.result.openingBalance
      : textBalances.openingBalance;
  const closingBalance =
    typeof payload.result.closingBalance === 'number' && Number.isFinite(payload.result.closingBalance)
      ? payload.result.closingBalance
      : textBalances.closingBalance;

  const detectedCurrency =
    normalizeCurrencyCode(payload.result.currency) || detectCurrencyFromText(headerSlice);

  const rawTxs = Array.isArray(payload.result.transactions) ? payload.result.transactions : [];
  const candidates: RawNormalizedCandidate[] = [];
  let skippedRowCount = 0;

  for (const t of rawTxs) {
    const rawNarration = (t.narration || '').trim();
    if (isNonTransactionStatementRow(rawNarration)) {
      continue;
    }

    const parsedAmt = parseMonetaryAmount(t.amount);
    if (!parsedAmt || parsedAmt.value <= 0) {
      if (rawNarration.length > 0 || (t.date && t.date.trim().length > 0)) {
        skippedRowCount++;
      }
      continue;
    }

    const explicitType = String(t.type || '').trim().toUpperCase();
    const type: 'CREDIT' | 'DEBIT' =
      explicitType === 'CREDIT'
        ? 'CREDIT'
        : explicitType === 'DEBIT'
          ? 'DEBIT'
          : parsedAmt.explicitType ?? 'DEBIT';

    const parsedTs = normalizeStatementDate(t.date);

    candidates.push({
      amount: parsedAmt.value,
      type,
      narration: rawNarration || 'Bank Statement Item',
      timestamp: parsedTs,
      bankName: t.bankName,
      transactionRef: t.transactionRef,
      sessionId: t.sessionId,
      accountIdentifier: statementAccountId,
      currency: parsedAmt.currency
    });
  }

  const { candidates: cleanedCandidates } = pruneOpayDuplicateMirrorCandidates(
    candidates,
    detectedBank
  );

  const finalized = finalizeStatementTransactions({
    bankName: detectedBank,
    fileName: file.name,
    candidates: cleanedCandidates,
    userName,
    statementAccountIdentifier: statementAccountId,
    openingBalance,
    closingBalance,
    currency: detectedCurrency,
    skippedRowCount
  });

  return {
    ...finalized,
    extractionMethod: usedOcrMode ? 'ai_ocr' : 'ai_text'
  };
}