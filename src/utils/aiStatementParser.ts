import * as pdfjsLib from 'pdfjs-dist';
import { StatementParseResult, TransactionEntity, CategoryKey } from '../types';
import { matchCategoryFromNarration, generateSimpleHash } from './smsParser';
import {
  buildTransactionFingerprint,
  extractIdentifiersFromText,
  normalizeAccountIdentifier,
  normalizeProviderName,
  normalizeUniqueId,
  parseStatementTimestamp
} from './duplicateDetection';
import { getCurrentUserIdToken } from './firebase';

// Disable separate worker file requirement for reliable containerized execution
try {
  pdfjsLib.GlobalWorkerOptions.workerSrc = '';
} catch (e) {
  console.warn('Could not disable PDF worker:', e);
}

export function isOpayInternalMirrorRow(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase().trim();
  return (
    lower.includes('owealth withdrawal(transaction payment)') ||
    lower.includes('owealth withdrawal (transaction payment)') ||
    lower === 'owealth withdrawal' ||
    lower === '(transaction payment)' ||
    lower === 'transaction payment' ||
    lower.includes('auto-save to owealth balance') ||
    lower.includes('auto-save to owealth') ||
    lower.includes('opening balance') ||
    lower.includes('closing balance')
  );
}

interface ServerParsedTransaction {
  date?: string;
  narration?: string;
  amount?: number;
  type?: string;
  bankName?: string;
  transactionRef?: string;
  sessionId?: string;
  accountIdentifier?: string;
}

interface ServerParseResponse {
  success?: boolean;
  error?: string;
  result?: {
    bankName?: string;
    accountIdentifier?: string;
    fileName?: string;
    transactions?: ServerParsedTransaction[];
  };
}

// Client-side timeout exceeds the server's 25-second processing deadline so server 504s arrive first
const CLIENT_PARSE_TIMEOUT_MS = 35_000;

function getSafeUserErrorMessage(status: number, serverError?: string): string {
  const cleanedServerError =
    typeof serverError === 'string' &&
    serverError.trim().length > 0 &&
    serverError.trim().length <= 300 &&
    !/^\s*<!doctype|^\s*<html|<pre>|\bat\s+\S+\s*\(/i.test(serverError)
      ? serverError.trim()
      : '';

  if (cleanedServerError) {
    return cleanedServerError;
  }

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
}

function tryParseServerJson(rawText: string): ServerParseResponse | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  // Reject obvious HTML error pages quickly without throwing noisy parse errors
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

export async function parseStatementWithAiOcr(
  file: File,
  onProgress?: (status: string) => void,
  password?: string,
  userName?: string | null
): Promise<StatementParseResult> {
  onProgress?.('Extracting text from statement...');

  let fullText = '';
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

  // 1. Try reading PDF text locally with pdfjs-dist (running synchronously without worker)
  if (isPdf) {
    try {
      const arrayBuffer = await file.arrayBuffer();
      const loadingTask = pdfjsLib.getDocument({
        data: arrayBuffer,
        password: password || undefined
      });
      const pdf = await loadingTask.promise;
      const numPages = pdf.numPages;

      for (let pageNum = 1; pageNum <= numPages; pageNum++) {
        onProgress?.(`Reading page ${pageNum} of ${numPages} locally...`);
        const page = await pdf.getPage(pageNum);
        const textContent = await page.getTextContent();
        const pageText = textContent.items.map((item: any) => item.str).join(' ');
        fullText += `\n--- Page ${pageNum} ---\n` + pageText;
      }
    } catch (pdfErr: any) {
      console.warn('Local PDF text extraction warning:', pdfErr);
      if (
        pdfErr?.name === 'PasswordException' ||
        (pdfErr?.message && pdfErr.message.toLowerCase().includes('password'))
      ) {
        throw pdfErr; // Let password prompt modal handle it
      }
    }
  }

  onProgress?.('Sending statement for AI-assisted transaction extraction...');

  let requestBody: Record<string, string>;
  if (fullText.trim().length > 50) {
    requestBody = {
      extractedText: fullText.slice(0, 30000),
      fileName: file.name
    };
  } else {
    const base64Data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        resolve(result.includes(',') ? result.split(',')[1] : result);
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

    requestBody = {
      fileBase64: base64Data,
      mimeType: file.type || (isPdf ? 'application/pdf' : 'image/jpeg'),
      fileName: file.name
    };
  }

  const initialIdToken = await getCurrentUserIdToken(false);
  if (!initialIdToken) {
    throw new Error(getSafeUserErrorMessage(401));
  }

  const sendParseRequest = async (idToken: string): Promise<Response> => {
    const controller = new AbortController();
    let clientTimedOut = false;
    const timeoutId = setTimeout(() => {
      clientTimedOut = true;
      controller.abort();
    }, CLIENT_PARSE_TIMEOUT_MS);

    try {
      return await fetch('/api/parse-statement', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });
    } catch (fetchErr: unknown) {
      const errName = fetchErr instanceof Error ? fetchErr.name : '';
      if (clientTimedOut || errName === 'AbortError') {
        throw new Error(
          'Statement analysis timed out waiting for the server. Please try again, or upload an Excel (.xlsx) or CSV statement.'
        );
      }
      throw new Error(
        'Could not reach the statement analysis server. Please check your internet connection and try again, or upload an Excel (.xlsx) or CSV statement.'
      );
    } finally {
      clearTimeout(timeoutId);
    }
  };

  let response = await sendParseRequest(initialIdToken);

  // If the cached Firebase ID token expired right before the request, force-refresh once and retry
  if (response.status === 401) {
    const refreshedToken = await getCurrentUserIdToken(true);
    if (refreshedToken && refreshedToken !== initialIdToken) {
      response = await sendParseRequest(refreshedToken);
    }
  }

  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    throw new Error(getSafeUserErrorMessage(response.status));
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const isJsonContentType = contentType.includes('application/json') || contentType.includes('+json');
  const payload = tryParseServerJson(rawText);

  if (!response.ok) {
    const serverMessage = isJsonContentType || payload ? payload?.error : undefined;
    throw new Error(getSafeUserErrorMessage(response.status, serverMessage));
  }

  if (!payload || !payload.success || !payload.result) {
    throw new Error(getSafeUserErrorMessage(502, payload?.error));
  }

  const detectedBank = payload.result.bankName || 'Bank Statement';
  const hasRecognizedStatementProvider = Boolean(normalizeProviderName(detectedBank));
  const textHeaderAccount = extractIdentifiersFromText(fullText.slice(0, 1500)).accountIdentifier;
  const statementAccountId =
    normalizeAccountIdentifier(payload.result.accountIdentifier) || textHeaderAccount;
  let rawTxs = Array.isArray(payload.result.transactions) ? payload.result.transactions : [];

  // Code-level safeguard filter for OPay internal mirror rows
  rawTxs = rawTxs.filter((t) => !isOpayInternalMirrorRow(t.narration || ''));

  let totalCredits = 0;
  let totalDebits = 0;

  const fallbackTodayMidnight = (() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
  })();

  const transactions: Array<Omit<TransactionEntity, 'id'>> = rawTxs.map((t) => {
    const amount = Number(t.amount) || 0;
    const type = (t.type === 'CREDIT' ? 'CREDIT' : 'DEBIT') as 'CREDIT' | 'DEBIT';

    const timestamp = parseStatementTimestamp(t.date) ?? fallbackTodayMidnight;
    const cleanNarration = t.narration || 'Bank Statement Item';
    const category: CategoryKey = matchCategoryFromNarration(cleanNarration, userName);

    if (category !== 'SELF_TRANSFER') {
      if (type === 'CREDIT') totalCredits += amount;
      else totalDebits += amount;
    }

    // Always use the statement's issuing provider when recognized so a destination/counterparty
    // bank mentioned in a withdrawal or transfer row never replaces the statement provider.
    const bankName = hasRecognizedStatementProvider ? detectedBank : t.bankName || detectedBank;
    const inlineIds = extractIdentifiersFromText(cleanNarration);
    const sessionId = normalizeUniqueId(t.sessionId, 8) || inlineIds.sessionId;
    const rawRef = normalizeUniqueId(t.transactionRef, 6) || inlineIds.transactionRef;
    const transactionRef = rawRef && rawRef !== sessionId ? rawRef : null;
    // Always use statement-level issuing account identity; never use beneficiary/destination accounts from narration.
    const accountIdentifier = statementAccountId;

    const candidate: Omit<TransactionEntity, 'id'> = {
      amount,
      type,
      category,
      narration: cleanNarration,
      bankName,
      source: 'STATEMENT' as const,
      timestamp,
      reflection: null,
      transactionRef,
      sessionId,
      accountIdentifier
    };

    candidate.deduplicationHash =
      buildTransactionFingerprint(candidate) ||
      generateSimpleHash(bankName, amount, type, timestamp, cleanNarration);

    return candidate;
  });

  return {
    bankName: detectedBank,
    fileName: file.name,
    transactions,
    totalCredits,
    totalDebits
  };
}