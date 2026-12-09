import crypto from 'node:crypto';
import express from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  createFirebaseTokenVerifier,
  extractBearerToken,
  resolveServerFirebaseProjectId,
  FirebaseTokenVerifier,
  VerifiedFirebaseUser
} from './firebaseTokenVerifier';
import {
  applyApiSecurityHeaders,
  ConcurrencyLimiter,
  getClientIpKey,
  isAllowedRequestOrigin,
  MAX_STATEMENT_JSON_BYTES,
  resolveAllowedOrigins,
  SlidingWindowRateLimiter,
  validateStatementRequestPayload
} from './statementSecurity';

export const GEMINI_STATEMENT_MODEL = 'gemini-3.1-flash-lite';
export const GEMINI_STATEMENT_MODELS = ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'] as const;
const STATEMENT_ANALYSIS_DEADLINE_MS = 100_000;
const PRIMARY_SINGLE_ATTEMPT_BUDGET_MS = 32_000;
const PRIMARY_CHUNK_ATTEMPT_BUDGET_MS = 22_000;
const FALLBACK_SINGLE_ATTEMPT_BUDGET_MS = 35_000;
const FALLBACK_CHUNK_ATTEMPT_BUDGET_MS = 26_000;
const BISECT_SUBCHUNK_BUDGET_MS = 18_000;
const MIN_ATTEMPT_BUDGET_MS = 2_500;
const MAX_ATTEMPTS_PER_KEY = 3;

export const MAX_TEXT_CHUNK_CHARS = 5_200;
export const MAX_TEXT_CHUNKS = 18;
const MAX_PARALLEL_TEXT_CHUNKS = 4;
const MIN_BISECT_CHUNK_CHARS = 2_200;

const DEFAULT_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_IP_RATE_LIMIT = 30;
const DEFAULT_USER_RATE_LIMIT = 12;
const DEFAULT_ANON_RATE_LIMIT = 6;
const DEFAULT_MAX_CONCURRENT_PER_USER = 2;

export interface StatementGeminiClient {
  generateStatementJson: (params: {
    apiKey: string;
    model: string;
    contents: Array<Record<string, unknown>>;
    abortSignal: AbortSignal;
    timeoutMs: number;
  }) => Promise<{ text?: string; finishReason?: string }>;
}

export interface ApiAppOptions {
  tokenVerifier?: FirebaseTokenVerifier | null;
  getGeminiKeys?: () => string[];
  geminiClient?: StatementGeminiClient;
  allowedOrigins?: string[];
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
  rateLimits?: {
    windowMs?: number;
    ipMax?: number;
    userMax?: number;
    anonMax?: number;
    maxConcurrentPerUser?: number;
  };
  /** Optional hook for structured operational logging without sensitive data */
  logWarn?: (message: string) => void;
}

interface AuthenticatedRequest extends express.Request {
  authUser?: VerifiedFirebaseUser;
  requestId?: string;
}

function createStatementRequestId(): string {
  return `stmt_${crypto.randomBytes(6).toString('hex')}`;
}

function wantsStructuredUpstreamErrors(req: express.Request): boolean {
  return String(req.headers['x-statement-structured-errors'] || '').trim() === '1';
}

function sendStructuredUpstreamError(
  req: express.Request,
  res: express.Response,
  params: {
    status: 502 | 503 | 504;
    stage: 'file_validation' | 'extraction' | 'ocr' | 'ai_parsing' | 'normalization';
    errorCategory: string;
    requestId: string;
    error: string;
  }
): express.Response {
  // When the browser client opts in via X-Statement-Structured-Errors: 1, return HTTP 200
  // with success:false + upstreamStatus so preview reverse proxies (error_page 502 503 504 = /warmup.html)
  // never overwrite our structured JSON error body with an HTML warmup page.
  if (wantsStructuredUpstreamErrors(req)) {
    return res.status(200).json({
      success: false,
      upstreamStatus: params.status,
      stage: params.stage,
      errorCategory: params.errorCategory,
      requestId: params.requestId,
      error: params.error
    });
  }
  return res.status(params.status).json({
    success: false,
    stage: params.stage,
    errorCategory: params.errorCategory,
    requestId: params.requestId,
    error: params.error
  });
}

type GeminiErrorCategory =
  | 'timeout'
  | 'auth_config'
  | 'invalid_argument'
  | 'quota'
  | 'transient'
  | 'service_error';

export function isOpayInternalMirrorRow(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase().replace(/\s+/g, ' ').trim();
  return (
    lower.includes('owealth withdrawal(transaction payment)') ||
    lower.includes('owealth withdrawal (transaction payment)') ||
    lower === 'owealth withdrawal' ||
    lower === '(transaction payment)' ||
    lower === 'transaction payment' ||
    lower.includes('auto-save to owealth balance') ||
    lower.includes('auto-save to owealth') ||
    lower.includes('owealth deposit(auto-save)') ||
    lower.includes('owealth deposit (auto-save)') ||
    lower.includes('opening balance') ||
    lower.includes('closing balance') ||
    lower.includes('beginning balance') ||
    lower.includes('ending balance') ||
    lower.includes('balance brought forward') ||
    lower.includes('balance carried forward') ||
    /\b(?:bal(?:ance)?\s*)?(?:b\/f|c\/f)\b/.test(lower) ||
    lower === 'total debit' ||
    lower === 'total debits' ||
    lower === 'total credit' ||
    lower === 'total credits' ||
    lower === 'subtotal' ||
    lower === 'grand total'
  );
}

function isStandaloneOpayMirrorLine(line: string): boolean {
  const lower = line.toLowerCase().trim();
  if (!lower || lower.length > 420) return false;
  return (
    lower.includes('owealth withdrawal(transaction payment)') ||
    lower.includes('owealth withdrawal (transaction payment)') ||
    lower.includes('auto-save to owealth balance') ||
    lower.includes('auto-save to owealth') ||
    lower.includes('owealth deposit(auto-save)') ||
    lower.includes('owealth deposit (auto-save)')
  );
}

function normalizeServerNumericString(raw: string): string {
  let cleaned = raw
    .replace(/₦|NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR|KSH|US\$|CA\$|C\$|A\$|[$£€₵]|\s/gi, '')
    .replace(/^\((.+)\)$/, '$1')
    .replace(/(?:DR|CR)$/i, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.includes(',') && cleaned.includes('.')) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (/^\d+,\d{1,2}$/.test(cleaned)) {
    cleaned = cleaned.replace(',', '.');
  } else {
    cleaned = cleaned.replace(/,/g, '');
  }
  return cleaned;
}

function parseSafeAmount(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.abs(raw) : 0;
  }
  if (typeof raw === 'string') {
    const cleaned = normalizeServerNumericString(raw);
    if (!cleaned) return 0;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) ? Math.abs(parsed) : 0;
  }
  return 0;
}

function parseSafeBalance(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const cleaned = normalizeServerNumericString(raw);
    if (!cleaned) return undefined;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

const VALID_CURRENCIES = new Set(['NGN', 'USD', 'GBP', 'EUR', 'CAD', 'AUD', 'GHS', 'KES', 'ZAR']);

function parseSafeCurrency(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase();
  return VALID_CURRENCIES.has(upper) ? upper : undefined;
}

function parseGeminiStatementJson(rawText: string): Record<string, unknown> | null {
  let candidate = rawText.trim();
  if (!candidate) return null;

  // Unwrap optional markdown code fences if emitted around JSON
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(candidate);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
  }

  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function looksLikeTransactionLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 15) return false;
  const hasDate =
    /\b\d{4}[\/\- ]\d{1,2}[\/\- ]\d{1,2}\b/.test(trimmed) ||
    /\b\d{4}\s+[A-Za-z]{3,9}\s+\d{1,2}\b/.test(trimmed) ||
    /\b\d{1,2}[\/\- ](?:\d{1,2}|[A-Za-z]{3,9})[\/\- ]\d{2,4}\b/.test(trimmed) ||
    /\b[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}\b/.test(trimmed);
  const hasAmount = /[+-]?\s*(?:₦|NGN|USD|GBP|EUR|[$£€])?\s*\(?\d{1,3}(?:[,.]\d{3})*(?:[.,]\d{2})\)?/.test(trimmed);
  return hasDate && hasAmount;
}

function isStatementBalanceLine(line: string): boolean {
  return /\b(?:opening|closing|beginning|ending)\s+(?:available\s+)?bal|\bbalance\s+(?:brought|carried)\s+forward|\b(?:b\/f|c\/f)\b/i.test(
    line
  );
}

/**
 * Compact redundant horizontal whitespace and remove repeated multi-page boilerplate
 * (disclaimers, license footers, repeated column headers appearing 3+ times) while strictly
 * preserving every transaction row, balance summary line, page marker, and first header occurrence.
 */
function compactStatementLines(lines: string[]): string[] {
  const normalizedLines = lines
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .filter((line) => line.length > 0 && !isStandaloneOpayMirrorLine(line));

  if (normalizedLines.length < 20) {
    return normalizedLines;
  }

  // Count exact repeated non-transaction boilerplate lines across multi-page statements
  const boilerplateCounts = new Map<string, number>();
  for (const line of normalizedLines) {
    if (
      /^---\s*Page\s+\d+\s*---$/i.test(line) ||
      looksLikeTransactionLine(line) ||
      isStatementBalanceLine(line)
    ) {
      continue;
    }
    const key = line.toLowerCase();
    boilerplateCounts.set(key, (boilerplateCounts.get(key) ?? 0) + 1);
  }

  const seenRepeatedBoilerplate = new Set<string>();
  const compacted: string[] = [];
  for (const line of normalizedLines) {
    const key = line.toLowerCase();
    const count = boilerplateCounts.get(key) ?? 0;
    if (count >= 3) {
      if (seenRepeatedBoilerplate.has(key)) {
        continue;
      }
      seenRepeatedBoilerplate.add(key);
    }
    compacted.push(line);
  }

  return compacted.length > 0 ? compacted : normalizedLines;
}

/**
 * Split a dense text chunk cleanly in half along a line boundary while preserving any
 * `[Statement Header Context]` prefix on both halves so adaptive timeout/503 recovery
 * can process smaller batches without losing bank/column context.
 */
export function bisectStatementChunk(chunkText: string): [string, string] | null {
  const trimmed = chunkText.trim();
  if (trimmed.length < MIN_BISECT_CHUNK_CHARS || !trimmed.includes('\n')) {
    return null;
  }

  const continuationMarker = '\n[Continued Rows]\n';
  const markerIdx = trimmed.indexOf(continuationMarker);
  let headerPrefix = '';
  let bodyText = trimmed;

  if (markerIdx !== -1) {
    headerPrefix = trimmed.slice(0, markerIdx + continuationMarker.length);
    bodyText = trimmed.slice(markerIdx + continuationMarker.length);
  } else {
    const lines = trimmed.split('\n');
    const headerLines: string[] = [];
    let headerLen = 0;
    let bodyStartIdx = 0;
    for (let i = 0; i < Math.min(lines.length, 12); i++) {
      const line = lines[i].trim();
      if (!line) {
        bodyStartIdx = i + 1;
        continue;
      }
      if (i >= 2 && looksLikeTransactionLine(line)) {
        break;
      }
      if (headerLen + line.length + 1 > 600) {
        break;
      }
      headerLines.push(line);
      headerLen += line.length + 1;
      bodyStartIdx = i + 1;
    }
    if (headerLines.length > 0 && bodyStartIdx < lines.length - 2) {
      headerPrefix = `[Statement Header Context]\n${headerLines.join('\n')}\n[Continued Rows]\n`;
      bodyText = lines.slice(bodyStartIdx).join('\n');
    }
  }

  const bodyLines = bodyText.split('\n').filter((l) => l.trim().length > 0);
  if (bodyLines.length < 4) {
    return null;
  }

  const targetCharMid = Math.floor(bodyText.length / 2);
  let bestSplitIdx = Math.floor(bodyLines.length / 2);
  let runningChars = 0;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let i = 1; i < bodyLines.length - 1; i++) {
    runningChars += bodyLines[i - 1].length + 1;
    const dist = Math.abs(runningChars - targetCharMid);
    if (dist < bestDistance) {
      bestDistance = dist;
      bestSplitIdx = i;
    }
  }

  const leftBody = bodyLines.slice(0, bestSplitIdx).join('\n').trim();
  const rightBody = bodyLines.slice(bestSplitIdx).join('\n').trim();
  if (!leftBody || !rightBody) {
    return null;
  }

  const leftChunk = headerPrefix ? `${headerPrefix}${leftBody}` : leftBody;
  const rightChunk = headerPrefix ? `${headerPrefix}${rightBody}` : rightBody;
  return [leftChunk, rightChunk];
}

/**
 * Split multi-page extracted statement text into bounded chunks along page and row boundaries.
 * Short statements (e.g., Pocket / 1-2 page statements) remain a single chunk with zero overhead.
 * Multi-page statements (e.g., OPay monthly PDFs) prune standalone OWealth mirror lines and
 * repeated page boilerplate while preserving statement header context on every chunk.
 */
export function splitStatementTextIntoChunks(
  rawText: string,
  maxChunkChars: number = MAX_TEXT_CHUNK_CHARS,
  maxChunks: number = MAX_TEXT_CHUNKS
): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const hasMultipleLines = normalized.includes('\n');
  const rawLines = hasMultipleLines ? normalized.split('\n') : [normalized];
  const filteredLines = hasMultipleLines ? compactStatementLines(rawLines) : rawLines;
  const cleanedText = (filteredLines.length > 0 ? filteredLines : rawLines).join('\n').trim();

  if (cleanedText.length <= maxChunkChars) {
    return [cleanedText];
  }

  // Extract compact header context (bank name, account ID, balances, table header) for continuation chunks
  const headerLines: string[] = [];
  let headerLen = 0;
  for (let i = 0; i < Math.min(filteredLines.length, 15); i++) {
    const line = filteredLines[i].trim();
    if (!line) continue;
    if (i >= 2 && looksLikeTransactionLine(line)) {
      break;
    }
    if (headerLen + line.length + 1 > 650) {
      break;
    }
    headerLines.push(line);
    headerLen += line.length + 1;
  }

  const headerPrefix =
    headerLines.length > 0 ? `[Statement Header Context]\n${headerLines.join('\n')}\n[Continued Rows]\n` : '';
  const bodyBudget = Math.max(1_500, maxChunkChars - headerPrefix.length);

  // Split any abnormally long single line (e.g., unformatted single-line PDF extraction) safely on whitespace
  const atomicUnits: string[] = [];
  for (const line of filteredLines) {
    if (line.length <= bodyBudget) {
      atomicUnits.push(line);
    } else {
      let cursor = 0;
      while (cursor < line.length) {
        let end = Math.min(cursor + bodyBudget, line.length);
        if (end < line.length) {
          const lastSpace = line.lastIndexOf(' ', end);
          if (lastSpace > cursor + Math.floor(bodyBudget * 0.5)) {
            end = lastSpace;
          }
        }
        const piece = line.slice(cursor, end).trim();
        if (piece) atomicUnits.push(piece);
        cursor = end;
        while (cursor < line.length && line[cursor] === ' ') cursor++;
      }
    }
  }

  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLen = 0;

  const flushChunk = () => {
    if (currentLines.length === 0) return;
    const body = currentLines.join('\n').trim();
    if (!body) {
      currentLines = [];
      currentLen = 0;
      return;
    }
    const content = chunks.length === 0 || !headerPrefix ? body : `${headerPrefix}${body}`;
    chunks.push(content);
    currentLines = [];
    currentLen = 0;
  };

  for (const unit of atomicUnits) {
    const isPageBreak = /^---\s*Page\s+\d+\s*---$/i.test(unit.trim());
    const projectedLen = currentLen + unit.length + (currentLines.length > 0 ? 1 : 0);

    // Prefer splitting cleanly on page markers once a chunk is reasonably full
    if (
      (isPageBreak && currentLen >= Math.floor(bodyBudget * 0.65)) ||
      (projectedLen > bodyBudget && currentLines.length > 0)
    ) {
      flushChunk();
      if (chunks.length >= maxChunks) {
        break;
      }
    }

    currentLines.push(unit);
    currentLen += unit.length + (currentLines.length > 1 ? 1 : 0);
  }

  if (chunks.length < maxChunks) {
    flushChunk();
  }

  return chunks.length > 0 ? chunks : [cleanedText.slice(0, maxChunkChars)];
}

function defaultGetServerGeminiKeys(env: Record<string, string | undefined>): string[] {
  const raw = env.GEMINI_API_KEY || '';
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

const STATEMENT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    bankName: { type: Type.STRING },
    currency: { type: Type.STRING },
    accountIdentifier: { type: Type.STRING },
    openingBalance: { type: Type.NUMBER },
    closingBalance: { type: Type.NUMBER },
    transactions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          date: { type: Type.STRING },
          narration: { type: Type.STRING },
          amount: { type: Type.NUMBER },
          type: { type: Type.STRING, enum: ['DEBIT', 'CREDIT'] },
          bankName: { type: Type.STRING },
          transactionRef: { type: Type.STRING },
          sessionId: { type: Type.STRING }
        },
        required: ['date', 'narration', 'amount', 'type']
      }
    }
  },
  required: ['bankName', 'transactions']
};

const defaultGeminiClient: StatementGeminiClient = {
  generateStatementJson: async ({ apiKey, model, contents, abortSignal, timeoutMs }) => {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: STATEMENT_ANALYSIS_DEADLINE_MS,
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });

    const isGemini4Model = model.startsWith('gemini-4-');
    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        ...(isGemini4Model
          ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
          : {}),
        responseMimeType: 'application/json',
        abortSignal,
        httpOptions: {
          timeout: timeoutMs
        },
        responseSchema: STATEMENT_RESPONSE_SCHEMA
      }
    });

    return {
      text: response.text,
      finishReason: response.candidates?.[0]?.finishReason
    };
  }
};

function classifyGeminiError(err: unknown, timedOut: boolean): GeminiErrorCategory {
  if (timedOut) return 'timeout';

  const errObj = err as { name?: string; status?: number; code?: number; message?: string } | null;
  const errName = typeof errObj?.name === 'string' ? errObj.name : '';
  const errStatus = typeof errObj?.status === 'number' ? errObj.status : errObj?.code;
  const errMsg = err instanceof Error ? err.message : String(err || '');
  const lower = errMsg.toLowerCase();

  if (
    errName === 'AbortError' ||
    errStatus === 504 ||
    errStatus === 408 ||
    errMsg.includes('DEADLINE_EXCEEDED') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborted')
  ) {
    return 'timeout';
  }

  if (
    errStatus === 401 ||
    errStatus === 403 ||
    errMsg.includes('API_KEY_INVALID') ||
    errMsg.includes('PERMISSION_DENIED') ||
    errMsg.includes('UNAUTHENTICATED') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key')
  ) {
    return 'auth_config';
  }

  if (
    errStatus === 400 ||
    errMsg.includes('INVALID_ARGUMENT') ||
    lower.includes('unable to process input image') ||
    lower.includes('invalid argument')
  ) {
    return 'invalid_argument';
  }

  if (
    errStatus === 429 ||
    errMsg.includes('429') ||
    errMsg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  ) {
    return 'quota';
  }

  if (
    errStatus === 503 ||
    errStatus === 502 ||
    errStatus === 500 ||
    errMsg.includes('503') ||
    errMsg.includes('UNAVAILABLE') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  ) {
    return 'transient';
  }

  if (
    errStatus === 404 ||
    errMsg.includes('NOT_FOUND') ||
    lower.includes('model not found')
  ) {
    return 'service_error';
  }

  return 'service_error';
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Operation aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Operation aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const STATEMENT_EXTRACTION_PROMPT = `
Extract all individual user transactions from the provided bank statement document or text excerpt.
Support Nigerian commercial banks and fintechs (GTBank, UBA, Access Bank, Zenith Bank, FirstBank, Fidelity Bank, FCMB, Stanbic IBTC, Sterling Bank, Wema Bank/ALAT, Moniepoint, Kuda, OPay, PalmPay, Pocket/PiggyVest) as well as international bank statements (Wise, Revolut, Monzo, Barclays, HSBC, Chase, Bank of America, etc.).

CRITICAL RULES:
1. SUMMARY, BALANCE & INTERNAL MIRROR ROWS: IGNORE and EXCLUDE:
   - OPay internal funding mirror rows ("OWealth Withdrawal(Transaction Payment)", "OWealth Withdrawal (Transaction Payment)", "(Transaction Payment)", "OWealth Withdrawal", "Auto-save to OWealth Balance", "Auto-save to OWealth", "OWealth Deposit(Auto-save)").
   - Statement summary/balance rows ("Opening Balance", "Closing Balance", "Balance Brought Forward", "Balance B/F", "Balance Carried Forward", "Balance C/F", "Beginning Balance", "Ending Balance", "Total Debit", "Total Debits", "Total Credit", "Total Credits", "Subtotal", "Grand Total").
   - Repeated table headers and page footers across multi-page statements.
   - Keep genuine user transactions including transfers, POS, bills, airtime, bank fees/levies, and "OWealth Interest".
2. STATEMENT PROVIDER & CURRENCY:
   - Set top-level bankName strictly to the statement's ISSUING institution. Omit per-row bankName unless a specific row belongs to a different bank. NEVER substitute a destination, beneficiary, or counterparty bank mentioned inside a transfer row as bankName.
   - Set optional top-level currency to the 3-letter ISO currency code shown on the statement (e.g., NGN, USD, GBP, EUR, CAD, GHS, KES, ZAR).
3. DEBIT/CREDIT & AMOUNTS:
   - Handle ALL layout conventions:
     * Two-column layouts (Debit/Credit, Withdrawal/Deposit, Money Out/Money In, Outflow/Inflow where empty cells may be "--", "-", or blank).
     * Single signed amount columns (e.g. "-2,500.00" or "(2,500.00)" = DEBIT, "+5,000.00" = CREDIT).
     * Single amount + Type/DR/CR column ("DR"/"D" = DEBIT, "CR"/"C" = CREDIT).
     * Both English (1,250.50) and European (1.250,50) number formats.
   - Return amount strictly as a positive number (no currency symbols, commas, parentheses, or minus signs).
   - NEVER use the running "Balance" / "Balance After" column as the transaction amount.
4. DATES & TIMES: Normalize dates to ISO YYYY-MM-DD (or YYYY-MM-DDTHH:MM:SS when time-of-day is shown). Prefer Transaction Date/Time over Value Date when both columns exist. Combine wrapped multi-line descriptions belonging to the same transaction row.
5. FAITHFUL NARRATIONS: Preserve each transaction's original description/narration faithfully without paraphrasing, dropping merchant names, or inventing categories.
6. BALANCES: If the statement header or summary explicitly states Opening Balance and/or Closing Balance, return them as optional positive numbers in top-level openingBalance and closingBalance (while still excluding summary rows from transactions).
7. IDENTIFIERS:
   - transactionRef: Optional bank transaction reference / order no / transaction ID if shown on the row.
   - sessionId: Optional NIP or transfer Session ID if shown on the row.
   - accountIdentifier: Optional masked/last-4 digits of the statement holder's OWN account from the header ONLY (never a beneficiary account).
8. COMPLETENESS: Extract every real transaction row present in this document/excerpt across all pages shown without omitting rows.

Return the data strictly matching the requested JSON schema.
`;

/**
 * Create the Express app with hardened `/api/*` endpoints.
 * Mounts API routes, security middleware, and safe error handling without
 * exposing tokens, statement content, or stack traces.
 */
export function createApiApp(options: ApiAppOptions = {}): express.Express {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const logWarn = options.logWarn ?? ((msg: string) => console.warn(msg));
  const getGeminiKeys = options.getGeminiKeys ?? (() => defaultGetServerGeminiKeys(env));
  const geminiClient = options.geminiClient ?? defaultGeminiClient;

  let tokenVerifier: FirebaseTokenVerifier | null = null;
  if (options.tokenVerifier !== undefined) {
    tokenVerifier = options.tokenVerifier;
  } else {
    const projectResolution = resolveServerFirebaseProjectId(env);
    if (projectResolution.projectId) {
      const allowAnonymous =
        (env.ALLOW_ANONYMOUS_STATEMENT_PARSING ?? 'true').trim().toLowerCase() !== 'false';
      tokenVerifier = createFirebaseTokenVerifier({
        projectId: projectResolution.projectId,
        allowAnonymous,
        nowMs
      });
    } else {
      logWarn('statement_auth_config_missing');
    }
  }

  const allowedOrigins = resolveAllowedOrigins(env, options.allowedOrigins);

  const windowMs = options.rateLimits?.windowMs ?? DEFAULT_RATE_WINDOW_MS;
  const ipLimiter = new SlidingWindowRateLimiter({
    maxRequests:
      options.rateLimits?.ipMax ??
      parsePositiveIntEnv(env.STATEMENT_IP_RATE_LIMIT, DEFAULT_IP_RATE_LIMIT),
    windowMs,
    nowMs
  });
  const userLimiter = new SlidingWindowRateLimiter({
    maxRequests:
      options.rateLimits?.userMax ??
      parsePositiveIntEnv(env.STATEMENT_USER_RATE_LIMIT, DEFAULT_USER_RATE_LIMIT),
    windowMs,
    nowMs
  });
  const anonLimiter = new SlidingWindowRateLimiter({
    maxRequests:
      options.rateLimits?.anonMax ??
      parsePositiveIntEnv(env.STATEMENT_ANON_RATE_LIMIT, DEFAULT_ANON_RATE_LIMIT),
    windowMs,
    nowMs
  });
  const concurrencyLimiter = new ConcurrencyLimiter(
    options.rateLimits?.maxConcurrentPerUser ?? DEFAULT_MAX_CONCURRENT_PER_USER
  );

  const app = express();
  app.disable('x-powered-by');
  // Trust the first reverse proxy hop (e.g., Cloud Run / nginx) for accurate req.ip & X-Forwarded-Host
  app.set('trust proxy', 1);

  // Apply non-caching and defensive security headers to all /api/* responses
  app.use('/api', (_req, res, next) => {
    applyApiSecurityHeaders(res);
    next();
  });

  // Health check (does not require large JSON parsing)
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', time: nowMs() });
  });

  // ---------------------------------------------------------------------------
  // POST /api/parse-statement — Strict layered security pipeline
  // 1. Origin/CORS allowlist & method check (POST / OPTIONS only)
  // 2. Content-Type & Content-Length pre-checks
  // 3. Pre-auth IP rate limit
  // 4. Server-side Firebase Auth ID token verification (BEFORE parsing large JSON)
  // 5. Per-UID rate limit (standard vs anonymous) & per-UID concurrency cap
  // 6. Route-scoped JSON body parser (16 MB cap)
  // 7. Strict payload & binary magic-byte validation (10 MB binary / 100 KB text)
  // 8. Bounded Gemini invocation & privacy-safe error handling
  // ---------------------------------------------------------------------------
  const statementJsonParser = express.json({
    limit: MAX_STATEMENT_JSON_BYTES,
    strict: true
  });

  // Origin/CORS & HTTP method enforcement for /api/parse-statement
  app.all('/api/parse-statement', (req: AuthenticatedRequest, res, next) => {
    const requestId = createStatementRequestId();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Vary', 'Origin');

    const originCheck = isAllowedRequestOrigin(req, allowedOrigins);
    if (originCheck.hasOrigin && !originCheck.allowed) {
      logWarn(`statement_origin_rejected requestId=${requestId}`);
      return res.status(403).json({
        success: false,
        requestId,
        error: 'Requests from this origin are not permitted.'
      });
    }

    if (originCheck.hasOrigin && originCheck.normalizedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', originCheck.normalizedOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Accept, X-Statement-Structured-Errors'
      );
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.status(405).json({
        success: false,
        error: 'Method not allowed. Use POST with a JSON body.'
      });
    }

    // Require application/json Content-Type before accepting request body
    const contentType = (req.headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json') && !contentType.includes('+json')) {
      return res.status(415).json({
        success: false,
        error: 'Content-Type must be application/json.'
      });
    }

    // Early Content-Length cap before auth/body buffering
    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string' && rawContentLength.trim().length > 0) {
      const declaredBytes = Number.parseInt(rawContentLength, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_STATEMENT_JSON_BYTES) {
        return res.status(413).json({
          success: false,
          error:
            'This statement file is too large to analyze. Please upload a smaller PDF or image (under 10 MB), or upload an Excel (.xlsx) or CSV statement.'
        });
      }
    }

    return next();
  });

  // Pre-auth IP rate limit + Firebase ID token verification + per-UID rate limit
  app.post('/api/parse-statement', async (req: AuthenticatedRequest, res, next) => {
    const requestId = req.requestId || createStatementRequestId();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const ipDecision = ipLimiter.consume(getClientIpKey(req));
    if (!ipDecision.allowed) {
      res.setHeader('Retry-After', String(ipDecision.retryAfterSec));
      logWarn(`statement_ip_rate_limited requestId=${requestId}`);
      return res.status(429).json({
        success: false,
        requestId,
        error: 'Too many statement analysis requests. Please wait a few minutes and try again.'
      });
    }

    if (!tokenVerifier) {
      logWarn(`statement_auth_verifier_unavailable requestId=${requestId}`);
      return sendStructuredUpstreamError(req, res, {
        status: 503,
        stage: 'file_validation',
        errorCategory: 'auth_verifier_unavailable',
        requestId,
        error:
          'Statement analysis authentication is temporarily unavailable. Please try again later, or upload an Excel (.xlsx) or CSV statement.'
      });
    }

    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="wealthhabits-api"');
      return res.status(401).json({
        success: false,
        requestId,
        error: 'Please sign in to analyze PDF or image statements, or upload an Excel (.xlsx) or CSV statement.'
      });
    }

    const verification = await tokenVerifier.verifyIdToken(token);
    if (!verification.valid) {
      logWarn(`statement_auth_rejected requestId=${requestId} code=${verification.code}`);
      if (verification.status === 401) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="wealthhabits-api", error="invalid_token"');
        return res.status(401).json({
          success: false,
          requestId,
          error:
            verification.code === 'token_expired'
              ? 'Your sign-in session has expired. Please refresh or sign in again to analyze statements.'
              : 'Your sign-in session could not be verified. Please sign in again to analyze statements.'
        });
      }
      if (verification.status === 403) {
        return res.status(403).json({
          success: false,
          requestId,
          error:
            'Please sign in with an account to use AI statement analysis, or upload an Excel (.xlsx) or CSV statement.'
        });
      }
      return sendStructuredUpstreamError(req, res, {
        status: 503,
        stage: 'file_validation',
        errorCategory: 'auth_verifier_unavailable',
        requestId,
        error:
          'Authentication verification is temporarily unavailable. Please try again in a moment.'
      });
    }

    // Bind verified identity strictly from the verified token (never from req.body)
    req.authUser = verification.user;

    // Enforce per-user sliding-window rate limit keyed by verified Firebase UID
    const limiter = verification.user.isAnonymous ? anonLimiter : userLimiter;
    const userDecision = limiter.consume(verification.user.uid);
    if (!userDecision.allowed) {
      res.setHeader('Retry-After', String(userDecision.retryAfterSec));
      logWarn('statement_user_rate_limited');
      return res.status(429).json({
        success: false,
        error:
          'You have reached the temporary limit for AI statement scans. Please wait a few minutes and try again, or upload an Excel (.xlsx) or CSV statement.'
      });
    }

    return next();
  });

  // Parse JSON strictly after auth and rate-limit checks pass
  app.post('/api/parse-statement', statementJsonParser);

  // Validated, authenticated Gemini statement extraction handler
  app.post('/api/parse-statement', async (req: AuthenticatedRequest, res) => {
    const requestId = req.requestId || createStatementRequestId();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const authUser = req.authUser;
    if (!authUser) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="wealthhabits-api"');
      return res.status(401).json({
        success: false,
        requestId,
        error: 'Authentication is required to analyze statements.'
      });
    }

    if (!concurrencyLimiter.tryAcquire(authUser.uid)) {
      res.setHeader('Retry-After', '5');
      return res.status(429).json({
        success: false,
        requestId,
        error:
          'Another statement scan is already in progress for your session. Please wait a moment and try again.'
      });
    }

    const requestController = new AbortController();
    let deadlineExceeded = false;
    let clientDisconnected = false;

    const requestStartMs = nowMs();
    const deadlineAt = requestStartMs + STATEMENT_ANALYSIS_DEADLINE_MS;
    const deadlineTimer = setTimeout(() => {
      deadlineExceeded = true;
      requestController.abort();
    }, STATEMENT_ANALYSIS_DEADLINE_MS);

    const onResponseClose = () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        requestController.abort();
      }
    };
    res.on('close', onResponseClose);

    try {
      const validated = validateStatementRequestPayload(req.body);
      if (!validated.valid) {
        return res.status(validated.status).json({
          success: false,
          stage: 'file_validation',
          requestId,
          error: validated.error
        });
      }

      const apiKeys = getGeminiKeys();
      if (apiKeys.length === 0) {
        logWarn(`statement_parse_config_missing requestId=${requestId} mode=${validated.mode}`);
        return sendStructuredUpstreamError(req, res, {
          status: 503,
          stage: 'ai_parsing',
          errorCategory: 'service_not_configured',
          requestId,
          error:
            'The statement analysis service is not configured right now. Please try again later, or upload an Excel (.xlsx) or CSV statement.'
        });
      }

      const textChunks =
        validated.mode === 'text' ? splitStatementTextIntoChunks(validated.sanitizedText) : [];

      const buildTextChunkPayload = (
        chunkText: string,
        partLabel: string
      ): Array<Record<string, unknown>> => [
        {
          text: partLabel
            ? `You are an expert cross-bank statement parser. Extract all user transactions from ${partLabel} of this statement text:\n\n${chunkText}`
            : `You are an expert cross-bank statement parser. Extract all user transactions from this statement text:\n\n${chunkText}`
        }
      ];

      const payloadBatches: Array<{
        contents: Array<Record<string, unknown>>;
        rawChunkText?: string;
      }> =
        validated.mode === 'text'
          ? textChunks.map((chunkText, idx, arr) => ({
              contents: buildTextChunkPayload(
                chunkText,
                arr.length > 1 ? `part ${idx + 1} of ${arr.length}` : ''
              ),
              rawChunkText: chunkText
            }))
          : [
              {
                contents: [
                  {
                    inlineData: {
                      data: validated.cleanBase64,
                      mimeType: validated.detectedMimeType
                    }
                  },
                  {
                    text: 'Analyze this bank statement document and extract all individual user transactions.'
                  }
                ]
              }
            ];

      const totalChunks = payloadBatches.length;
      const primaryBudgetCapMs =
        totalChunks > 1 ? PRIMARY_CHUNK_ATTEMPT_BUDGET_MS : PRIMARY_SINGLE_ATTEMPT_BUDGET_MS;
      const fallbackBudgetCapMs =
        totalChunks > 1 ? FALLBACK_CHUNK_ATTEMPT_BUDGET_MS : FALLBACK_SINGLE_ATTEMPT_BUDGET_MS;
      const safePageCount = validated.pageCount ?? 0;
      const safePayloadChars =
        validated.mode === 'text' ? validated.sanitizedText.length : validated.decodedByteLength;

      type ChunkParseOutcome =
        | { ok: true; chunks: Array<Record<string, unknown>> }
        | { ok: false; kind: 'gemini_error'; category: GeminiErrorCategory }
        | { ok: false; kind: 'empty_response' }
        | { ok: false; kind: 'invalid_json' }
        | { ok: false; kind: 'disconnected' };

      const invokeGeminiSingleBatch = async (
        contentsPayload: Array<Record<string, unknown>>,
        chunkLabel: string,
        budgetCapMs: number
      ): Promise<ChunkParseOutcome> => {
        let responseText: string | undefined;
        let finishReason: string | undefined;
        let usedModel: string = GEMINI_STATEMENT_MODEL;
        let lastErrorCategory: GeminiErrorCategory | null = null;
        let hasError = false;

        outer: for (let keyIdx = 0; keyIdx < apiKeys.length; keyIdx++) {
          for (let modelIdx = 0; modelIdx < GEMINI_STATEMENT_MODELS.length; modelIdx++) {
            const activeModel = GEMINI_STATEMENT_MODELS[modelIdx];
            const hasFallbackModel = modelIdx + 1 < GEMINI_STATEMENT_MODELS.length;

            for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_KEY; attempt++) {
              const remainingMs = deadlineAt - nowMs();
              if (requestController.signal.aborted || remainingMs < MIN_ATTEMPT_BUDGET_MS) {
                deadlineExceeded = !clientDisconnected;
                hasError = true;
                lastErrorCategory = 'timeout';
                break outer;
              }

              // Give primary and fallback models bounded per-attempt budgets so a single upstream
              // 504 stall never consumes the entire request deadline before fallback or bisection runs.
              const attemptBudgetMs = hasFallbackModel
                ? Math.max(MIN_ATTEMPT_BUDGET_MS, Math.min(remainingMs, budgetCapMs))
                : Math.max(
                    MIN_ATTEMPT_BUDGET_MS,
                    Math.min(remainingMs, Math.min(fallbackBudgetCapMs, Math.max(budgetCapMs, fallbackBudgetCapMs)))
                  );

              const attemptController = new AbortController();
              let attemptTimedOut = false;
              const attemptStartMs = nowMs();

              const onParentAbort = () => attemptController.abort();
              requestController.signal.addEventListener('abort', onParentAbort, { once: true });

              const attemptTimer = setTimeout(() => {
                attemptTimedOut = true;
                attemptController.abort();
              }, attemptBudgetMs);

              let onAbortReject: (() => void) | null = null;
              const abortPromise = new Promise<never>((_resolve, reject) => {
                onAbortReject = () => reject(new Error('Statement analysis request timed out'));
                if (attemptController.signal.aborted) {
                  onAbortReject();
                } else {
                  attemptController.signal.addEventListener('abort', onAbortReject, { once: true });
                }
              });

              try {
                const generatePromise = geminiClient.generateStatementJson({
                  apiKey: apiKeys[keyIdx],
                  model: activeModel,
                  contents: [...contentsPayload, { text: STATEMENT_EXTRACTION_PROMPT }],
                  abortSignal: attemptController.signal,
                  timeoutMs: attemptBudgetMs
                });

                // Prevent unhandled rejection if abortPromise settles first
                generatePromise.catch(() => {});

                const response = await Promise.race([generatePromise, abortPromise]);
                responseText = response.text;
                finishReason = response.finishReason;
                usedModel = activeModel;
                hasError = false;
                lastErrorCategory = null;
                break outer;
              } catch (geminiError: unknown) {
                hasError = true;
                const timedOut = deadlineExceeded || attemptTimedOut;
                const category = classifyGeminiError(geminiError, timedOut);
                lastErrorCategory = category;

                if (clientDisconnected) {
                  return { ok: false, kind: 'disconnected' };
                }

                const elapsedMs = Math.max(0, nowMs() - attemptStartMs);
                logWarn(
                  `statement_parse_attempt_failed requestId=${requestId} mode=${validated.mode} pages=${safePageCount} chars=${safePayloadChars} chunk=${chunkLabel} model=${activeModel} category=${category} elapsedMs=${elapsedMs}`
                );

                // Never retry invalid API keys or invalid file arguments across models
                if (category === 'auth_config' || category === 'invalid_argument') {
                  break outer;
                }

                // On timeout, transient overload, or non-auth service errors, try fallback model if budget remains
                if (
                  (category === 'timeout' || category === 'transient' || category === 'service_error') &&
                  hasFallbackModel &&
                  !deadlineExceeded &&
                  deadlineAt - nowMs() >= MIN_ATTEMPT_BUDGET_MS
                ) {
                  break;
                }

                if (category === 'timeout' || category === 'service_error') {
                  break outer;
                }

                if (category === 'quota' && hasFallbackModel && deadlineAt - nowMs() >= MIN_ATTEMPT_BUDGET_MS) {
                  break;
                }

                if (category === 'quota' && keyIdx + 1 < apiKeys.length) {
                  if (deadlineAt - nowMs() >= MIN_ATTEMPT_BUDGET_MS) {
                    break;
                  }
                  deadlineExceeded = true;
                  lastErrorCategory = 'timeout';
                  break outer;
                }

                if ((category === 'transient' || category === 'quota') && attempt < MAX_ATTEMPTS_PER_KEY) {
                  const backoffMs = attempt === 1 ? 1_000 : 2_200;
                  if (deadlineAt - nowMs() <= backoffMs + MIN_ATTEMPT_BUDGET_MS) {
                    break outer;
                  }
                  try {
                    await sleepWithAbort(backoffMs, requestController.signal);
                  } catch {
                    if (clientDisconnected) return { ok: false, kind: 'disconnected' };
                    deadlineExceeded = true;
                    lastErrorCategory = 'timeout';
                    break outer;
                  }
                  continue;
                }

                break outer;
              } finally {
                clearTimeout(attemptTimer);
                requestController.signal.removeEventListener('abort', onParentAbort);
                if (onAbortReject) {
                  attemptController.signal.removeEventListener('abort', onAbortReject);
                }
              }
            }
          }
        }

        if (clientDisconnected) {
          return { ok: false, kind: 'disconnected' };
        }

        if (hasError && lastErrorCategory) {
          return { ok: false, kind: 'gemini_error', category: lastErrorCategory };
        }

        if (!responseText || !responseText.trim()) {
          logWarn(
            `statement_parse_empty_response requestId=${requestId} mode=${validated.mode} chunk=${chunkLabel} model=${usedModel} finishReason=${finishReason || 'unknown'}`
          );
          return { ok: false, kind: 'empty_response' };
        }

        const parsedData = parseGeminiStatementJson(responseText);
        if (!parsedData) {
          logWarn(
            `statement_parse_invalid_json requestId=${requestId} mode=${validated.mode} chunk=${chunkLabel} model=${usedModel} finishReason=${finishReason || 'unknown'}`
          );
          return { ok: false, kind: 'invalid_json' };
        }

        return { ok: true, chunks: [parsedData] };
      };

      const invokeGeminiForChunk = async (
        batch: { contents: Array<Record<string, unknown>>; rawChunkText?: string },
        chunkIndex: number
      ): Promise<ChunkParseOutcome> => {
        const chunkLabel = `${chunkIndex + 1}/${totalChunks}`;
        const primaryOutcome = await invokeGeminiSingleBatch(
          batch.contents,
          chunkLabel,
          primaryBudgetCapMs
        );
        if (primaryOutcome.ok || primaryOutcome.kind === 'disconnected') {
          return primaryOutcome;
        }

        // Adaptive bisection: if a dense text chunk timed out, returned truncated/invalid JSON,
        // or failed after hitting transient fallback overload, split ONLY that chunk in half
        // so smaller halves complete rapidly on fast models without discarding the whole statement.
        const shouldTryBisect =
          validated.mode === 'text' &&
          Boolean(batch.rawChunkText) &&
          !requestController.signal.aborted &&
          deadlineAt - nowMs() >= MIN_ATTEMPT_BUDGET_MS * 2 &&
          (primaryOutcome.kind === 'empty_response' ||
            primaryOutcome.kind === 'invalid_json' ||
            (primaryOutcome.kind === 'gemini_error' &&
              (primaryOutcome.category === 'timeout' || primaryOutcome.category === 'transient')));

        if (shouldTryBisect && batch.rawChunkText) {
          const halves = bisectStatementChunk(batch.rawChunkText);
          if (halves) {
            logWarn(`statement_parse_bisect_chunk requestId=${requestId} chunk=${chunkLabel}`);
            const subBudgetMs = Math.min(primaryBudgetCapMs, BISECT_SUBCHUNK_BUDGET_MS);
            const [leftRes, rightRes] = await Promise.all([
              invokeGeminiSingleBatch(
                buildTextChunkPayload(halves[0], `part ${chunkIndex + 1}a of ${totalChunks}`),
                `${chunkIndex + 1}a/${totalChunks}`,
                subBudgetMs
              ),
              invokeGeminiSingleBatch(
                buildTextChunkPayload(halves[1], `part ${chunkIndex + 1}b of ${totalChunks}`),
                `${chunkIndex + 1}b/${totalChunks}`,
                subBudgetMs
              )
            ]);
            if (leftRes.ok && rightRes.ok) {
              return { ok: true, chunks: [...leftRes.chunks, ...rightRes.chunks] };
            }
            if (!leftRes.ok) return leftRes;
            return rightRes;
          }
        }

        return primaryOutcome;
      };

      // Execute single or multi-page chunks with bounded concurrency inside one request
      const chunkOutcomes: Array<ChunkParseOutcome | undefined> = new Array(totalChunks);
      let nextChunkCursor = 0;
      let firstFailure: Exclude<ChunkParseOutcome, { ok: true }> | null = null;
      const workerCount = Math.min(MAX_PARALLEL_TEXT_CHUNKS, totalChunks);

      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!firstFailure && !requestController.signal.aborted) {
            const idx = nextChunkCursor++;
            if (idx >= totalChunks) break;
            const outcome = await invokeGeminiForChunk(payloadBatches[idx], idx);
            chunkOutcomes[idx] = outcome;
            if (!outcome.ok && !firstFailure) {
              firstFailure = outcome;
              requestController.abort();
            }
          }
        })
      );

      if (clientDisconnected || res.headersSent) {
        return;
      }

      if (firstFailure) {
        const failure = firstFailure as Exclude<ChunkParseOutcome, { ok: true }>;
        if (failure.kind === 'disconnected') {
          return;
        }

        const failureStage = validated.mode === 'binary' ? 'ocr' : 'ai_parsing';
        const totalElapsedMs = Math.max(0, nowMs() - requestStartMs);

        if (failure.kind === 'empty_response') {
          logWarn(
            `statement_parse_failed category=empty_response requestId=${requestId} mode=${validated.mode} pages=${safePageCount} chars=${safePayloadChars} chunks=${totalChunks} elapsedMs=${totalElapsedMs}`
          );
          return sendStructuredUpstreamError(req, res, {
            status: 502,
            stage: failureStage,
            errorCategory: 'empty_response',
            requestId,
            error:
              'The statement analysis service returned an empty response. Please try again, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        if (failure.kind === 'invalid_json') {
          logWarn(
            `statement_parse_failed category=invalid_json requestId=${requestId} mode=${validated.mode} pages=${safePageCount} chars=${safePayloadChars} chunks=${totalChunks} elapsedMs=${totalElapsedMs}`
          );
          return sendStructuredUpstreamError(req, res, {
            status: 502,
            stage: failureStage,
            errorCategory: 'invalid_json',
            requestId,
            error:
              'The statement analysis service returned an unreadable response. Please try again, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        const lastErrorCategory = failure.category;
        logWarn(
          `statement_parse_failed category=${lastErrorCategory} requestId=${requestId} mode=${validated.mode} pages=${safePageCount} chars=${safePayloadChars} chunks=${totalChunks} elapsedMs=${totalElapsedMs}`
        );

        if (lastErrorCategory === 'timeout') {
          return sendStructuredUpstreamError(req, res, {
            status: 504,
            stage: failureStage,
            errorCategory: 'timeout',
            requestId,
            error:
              'Statement analysis timed out before completing. Please try again, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'auth_config') {
          return sendStructuredUpstreamError(req, res, {
            status: 503,
            stage: failureStage,
            errorCategory: 'auth_config',
            requestId,
            error:
              'The statement analysis service is temporarily unavailable due to a server configuration issue. Please try again later, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'quota') {
          return res.status(429).json({
            success: false,
            stage: failureStage,
            errorCategory: 'quota',
            requestId,
            error:
              'The statement analysis service is temporarily at its usage limit. Please try again shortly, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'invalid_argument') {
          return res.status(400).json({
            success: false,
            stage: 'file_validation',
            errorCategory: 'invalid_argument',
            requestId,
            error:
              'The uploaded file could not be recognized as a valid image or PDF document. Please verify the file is not corrupted, or try an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'transient') {
          return sendStructuredUpstreamError(req, res, {
            status: 503,
            stage: failureStage,
            errorCategory: 'transient',
            requestId,
            error:
              'The statement analysis service is temporarily overloaded. Please try again in a moment, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        return sendStructuredUpstreamError(req, res, {
          status: 502,
          stage: failureStage,
          errorCategory: lastErrorCategory,
          requestId,
          error:
            'The statement analysis service could not complete this request. Please try again in a moment, or upload an Excel (.xlsx) or CSV statement.'
        });
      }

      const successfulChunks = chunkOutcomes
        .filter((o): o is { ok: true; chunks: Array<Record<string, unknown>> } => Boolean(o && o.ok))
        .flatMap((o) => o.chunks);

      if (successfulChunks.length === 0) {
        return sendStructuredUpstreamError(req, res, {
          status: 502,
          stage: validated.mode === 'binary' ? 'ocr' : 'ai_parsing',
          errorCategory: 'empty_response',
          requestId,
          error:
            'The statement analysis service returned an empty response. Please try again, or upload an Excel (.xlsx) or CSV statement.'
        });
      }

      let detectedBank = 'Bank Statement';
      let detectedCurrency: string | undefined;
      let statementAccountIdentifier: string | undefined;
      let openingBalance: number | undefined;
      let closingBalance: number | undefined;

      for (const chunkData of successfulChunks) {
        if (
          detectedBank === 'Bank Statement' &&
          typeof chunkData.bankName === 'string' &&
          chunkData.bankName.trim() &&
          chunkData.bankName.trim().toLowerCase() !== 'bank statement'
        ) {
          detectedBank = chunkData.bankName.trim();
        }
        if (!detectedCurrency) {
          detectedCurrency = parseSafeCurrency(chunkData.currency);
        }
        if (
          !statementAccountIdentifier &&
          typeof chunkData.accountIdentifier === 'string' &&
          chunkData.accountIdentifier.trim()
        ) {
          statementAccountIdentifier = chunkData.accountIdentifier.trim().slice(0, 32);
        }
        if (openingBalance === undefined) {
          openingBalance = parseSafeBalance(chunkData.openingBalance);
        }
        const chunkClosing = parseSafeBalance(chunkData.closingBalance);
        if (chunkClosing !== undefined) {
          closingBalance = chunkClosing;
        }
      }

      const seenCrossChunkIds = new Set<string>();
      const filteredTxns: Array<{
        date: string;
        narration: string;
        amount: number;
        type: 'DEBIT' | 'CREDIT';
        bankName: string;
        transactionRef?: string;
        sessionId?: string;
        accountIdentifier?: string;
      }> = [];

      for (const chunkData of successfulChunks) {
        const rawTxns = Array.isArray(chunkData.transactions) ? chunkData.transactions : [];
        for (const item of rawTxns) {
          const t = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
          const rawNarration = typeof t.narration === 'string' ? t.narration.trim() : '';
          if (isOpayInternalMirrorRow(rawNarration)) {
            continue;
          }

          const amount = parseSafeAmount(t.amount);
          if (amount <= 0) {
            continue;
          }

          const txType: 'DEBIT' | 'CREDIT' =
            String(t.type || 'DEBIT').toUpperCase() === 'CREDIT' ? 'CREDIT' : 'DEBIT';
          const transactionRef =
            typeof t.transactionRef === 'string' && t.transactionRef.trim()
              ? t.transactionRef.trim().slice(0, 80)
              : undefined;
          const sessionId =
            typeof t.sessionId === 'string' && t.sessionId.trim()
              ? t.sessionId.trim().slice(0, 80)
              : undefined;

          // Prevent duplicate rows if a multi-chunk split echoed an identical referenced row across boundaries
          if (totalChunks > 1) {
            const strongBoundaryKey = sessionId
              ? `sid:${sessionId}|${txType}|${Math.round(amount * 100)}`
              : transactionRef
                ? `ref:${transactionRef}|${txType}|${Math.round(amount * 100)}`
                : null;
            if (strongBoundaryKey) {
              if (seenCrossChunkIds.has(strongBoundaryKey)) {
                continue;
              }
              seenCrossChunkIds.add(strongBoundaryKey);
            }
          }

          filteredTxns.push({
            date: typeof t.date === 'string' ? t.date.trim() : '',
            narration: rawNarration || 'Bank Statement Item',
            amount,
            type: txType,
            bankName:
              detectedBank !== 'Bank Statement'
                ? detectedBank
                : typeof t.bankName === 'string' && t.bankName.trim()
                  ? t.bankName.trim()
                  : detectedBank,
            transactionRef,
            sessionId,
            accountIdentifier: statementAccountIdentifier
          });
        }
      }

      return res.json({
        success: true,
        requestId,
        result: {
          bankName: detectedBank,
          ...(detectedCurrency ? { currency: detectedCurrency } : {}),
          accountIdentifier: statementAccountIdentifier,
          fileName: validated.safeFileName,
          ...(openingBalance !== undefined ? { openingBalance } : {}),
          ...(closingBalance !== undefined ? { closingBalance } : {}),
          transactions: filteredTxns
        }
      });
    } catch {
      if (clientDisconnected || res.headersSent) {
        return;
      }
      logWarn(`statement_parse_unhandled_error requestId=${requestId}`);
      return res.status(500).json({
        success: false,
        requestId,
        error: 'Failed to process statement document. Please try again.'
      });
    } finally {
      clearTimeout(deadlineTimer);
      res.off('close', onResponseClose);
      concurrencyLimiter.release(authUser.uid);
    }
  });

  // Return structured JSON 404 for unknown /api/* routes instead of SPA HTML
  app.use('/api', (_req, res) => {
    return res.status(404).json({
      success: false,
      error: 'API endpoint not found.'
    });
  });

  // Express error-handling middleware for body-parser (400/413) and API route errors
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }

    const errObj = err as { type?: string; status?: number; statusCode?: number } | null;
    const status = errObj?.status ?? errObj?.statusCode;

    if (errObj?.type === 'entity.too.large' || status === 413) {
      return res.status(413).json({
        success: false,
        error:
          'This statement file is too large to analyze. Please upload a smaller PDF or image (under 10 MB), or upload an Excel (.xlsx) or CSV statement.'
      });
    }

    if (errObj?.type === 'entity.parse.failed' || (err instanceof SyntaxError && status === 400)) {
      return res.status(400).json({
        success: false,
        error: 'The request body could not be parsed as valid JSON. Please try uploading your statement again.'
      });
    }

    if (req.path.startsWith('/api/')) {
      const safeStatus = typeof status === 'number' && status >= 400 && status < 600 ? status : 500;
      logWarn(`api_middleware_error status=${safeStatus}`);
      return res.status(safeStatus).json({
        success: false,
        error: 'The statement analysis server could not complete this request. Please try again.'
      });
    }

    return next(err);
  });

  return app;
}
