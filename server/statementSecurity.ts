import type express from 'express';

export const ALLOWED_STATEMENT_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp'
]);

export const MAX_STATEMENT_JSON_BYTES = 16 * 1024 * 1024; // 16 MB JSON envelope
export const MAX_STATEMENT_BINARY_BYTES = 10 * 1024 * 1024; // 10 MB decoded PDF/image
export const MIN_STATEMENT_BINARY_BYTES = 32;
export const MAX_EXTRACTED_TEXT_INPUT_CHARS = 100_000;
export const MAX_EXTRACTED_TEXT_GEMINI_CHARS = MAX_EXTRACTED_TEXT_INPUT_CHARS;
export const MIN_EXTRACTED_TEXT_CHARS = 51;
export const MAX_FILE_NAME_LENGTH = 200;

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly nowMs: () => number;
  private opsSincePrune = 0;

  constructor(options: {
    maxRequests: number;
    windowMs: number;
    maxKeys?: number;
    nowMs?: () => number;
  }) {
    this.maxRequests = Math.max(1, options.maxRequests);
    this.windowMs = Math.max(1_000, options.windowMs);
    this.maxKeys = options.maxKeys ?? 10_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  consume(key: string): RateLimitDecision {
    const now = this.nowMs();
    const cutoff = now - this.windowMs;

    this.opsSincePrune++;
    if (this.opsSincePrune >= 250 || this.buckets.size > this.maxKeys) {
      this.prune(cutoff);
      this.opsSincePrune = 0;
    }

    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0];
      const retryAfterMs = Math.max(1_000, oldest + this.windowMs - now);
      this.buckets.set(key, active);
      return {
        allowed: false,
        remaining: 0,
        limit: this.maxRequests,
        retryAfterSec: Math.ceil(retryAfterMs / 1000)
      };
    }

    active.push(now);
    this.buckets.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      limit: this.maxRequests,
      retryAfterSec: 0
    };
  }

  private prune(cutoff: number): void {
    for (const [k, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(k);
      } else {
        this.buckets.set(k, active);
      }
    }
    // Hard cap to prevent unbounded memory growth under randomized keys
    while (this.buckets.size > this.maxKeys) {
      const firstKey = this.buckets.keys().next().value;
      if (firstKey === undefined) break;
      this.buckets.delete(firstKey);
    }
  }
}

export class ConcurrencyLimiter {
  private readonly activeCounts = new Map<string, number>();
  private readonly maxConcurrent: number;

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  tryAcquire(key: string): boolean {
    const current = this.activeCounts.get(key) ?? 0;
    if (current >= this.maxConcurrent) {
      return false;
    }
    this.activeCounts.set(key, current + 1);
    return true;
  }

  release(key: string): void {
    const current = this.activeCounts.get(key) ?? 0;
    if (current <= 1) {
      this.activeCounts.delete(key);
    } else {
      this.activeCounts.set(key, current - 1);
    }
  }
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Build the allowlist of permitted browser origins from server environment variables.
 * Never uses wildcard `*`.
 */
export function resolveAllowedOrigins(
  env: Record<string, string | undefined> = process.env,
  explicitOrigins?: string[]
): Set<string> {
  const allowed = new Set<string>();

  const candidates: string[] = [];
  if (explicitOrigins) {
    candidates.push(...explicitOrigins);
  }
  if (env.APP_URL) {
    candidates.push(env.APP_URL);
  }
  if (env.ALLOWED_ORIGINS) {
    candidates.push(...env.ALLOWED_ORIGINS.split(','));
  }

  // Allow local dev origins only outside production
  if (env.NODE_ENV !== 'production') {
    const port = env.PORT || '3000';
    candidates.push(`http://localhost:${port}`, `http://127.0.0.1:${port}`);
  }

  for (const candidate of candidates) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  return allowed;
}

/**
 * Determine whether a request's Origin header matches either the configured
 * allowlist or the request's own Host / X-Forwarded-Host (same-origin).
 */
export function isAllowedRequestOrigin(
  req: express.Request,
  allowedOrigins: Set<string>
): { hasOrigin: boolean; allowed: boolean; normalizedOrigin: string | null } {
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin !== 'string' || rawOrigin.trim().length === 0) {
    return { hasOrigin: false, allowed: true, normalizedOrigin: null };
  }

  const normalizedOrigin = normalizeOrigin(rawOrigin);
  if (!normalizedOrigin) {
    return { hasOrigin: true, allowed: false, normalizedOrigin: null };
  }

  if (allowedOrigins.has(normalizedOrigin)) {
    return { hasOrigin: true, allowed: true, normalizedOrigin };
  }

  // Check strict same-origin match against X-Forwarded-Host / Host
  const forwardedHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : '';
  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  const requestHost = forwardedHost || hostHeader;

  if (requestHost) {
    try {
      const originUrl = new URL(normalizedOrigin);
      if (originUrl.host.toLowerCase() === requestHost.toLowerCase()) {
        return { hasOrigin: true, allowed: true, normalizedOrigin };
      }
    } catch {
      return { hasOrigin: true, allowed: false, normalizedOrigin: null };
    }
  }

  return { hasOrigin: true, allowed: false, normalizedOrigin };
}

/**
 * Apply privacy-focused security headers to every `/api/*` response.
 */
export function applyApiSecurityHeaders(res: express.Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/**
 * Extract a client identifier for pre-auth IP rate limiting.
 */
export function getClientIpKey(req: express.Request): string {
  const ip = typeof req.ip === 'string' && req.ip.trim() ? req.ip.trim() : req.socket?.remoteAddress;
  return ip || 'unknown';
}

export function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== 'string') {
    return 'statement';
  }
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[/\\]/g, '_')
    .trim()
    .slice(0, MAX_FILE_NAME_LENGTH);
  return cleaned || 'statement';
}

/**
 * Detect actual binary format strictly from decoded file magic bytes.
 * Returns null for unrecognized or unsupported file formats.
 */
export function detectMimeTypeFromMagicBytes(buf: Buffer): string | null {
  if (buf.length < 12) {
    return null;
  }

  // PDF: %PDF- (optionally preceded by UTF-8 BOM or leading ASCII whitespace only)
  let pdfOffset = 0;
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    pdfOffset = 3;
  }
  while (
    pdfOffset < Math.min(buf.length - 5, 64) &&
    (buf[pdfOffset] === 0x20 ||
      buf[pdfOffset] === 0x09 ||
      buf[pdfOffset] === 0x0a ||
      buf[pdfOffset] === 0x0d)
  ) {
    pdfOffset++;
  }
  if (
    buf[pdfOffset] === 0x25 &&
    buf[pdfOffset + 1] === 0x50 &&
    buf[pdfOffset + 2] === 0x44 &&
    buf[pdfOffset + 3] === 0x46 &&
    buf[pdfOffset + 4] === 0x2d
  ) {
    return 'application/pdf';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

function normalizeDeclaredMimeType(rawMime: string): string {
  const lower = rawMime.trim().toLowerCase().split(';')[0].trim();
  if (lower === 'image/jpg' || lower === 'image/pjpeg') {
    return 'image/jpeg';
  }
  return lower;
}

export type ValidatedStatementPayload =
  | {
      valid: true;
      mode: 'text';
      safeFileName: string;
      sanitizedText: string;
      pageCount?: number;
      extractedTextChars?: number;
    }
  | {
      valid: true;
      mode: 'binary';
      safeFileName: string;
      cleanBase64: string;
      detectedMimeType: string;
      decodedByteLength: number;
      pageCount?: number;
    }
  | {
      valid: false;
      status: 400 | 413 | 415;
      error: string;
    };

/**
 * Strictly validate and normalize the JSON body for POST /api/parse-statement.
 * Never trusts or uses any UID field from the request body.
 */
export function validateStatementRequestPayload(body: unknown): ValidatedStatementPayload {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      valid: false,
      status: 400,
      error: 'Invalid statement analysis request payload. Please try uploading your file again.'
    };
  }

  const record = body as Record<string, unknown>;
  const { extractedText, fileBase64, mimeType, fileName, pageCount, extractedTextChars } = record;

  if (fileName !== undefined && typeof fileName !== 'string') {
    return {
      valid: false,
      status: 400,
      error: 'Invalid statement file name.'
    };
  }
  if (mimeType !== undefined && typeof mimeType !== 'string') {
    return {
      valid: false,
      status: 400,
      error: 'Invalid statement file type metadata.'
    };
  }
  if (extractedText !== undefined && typeof extractedText !== 'string') {
    return {
      valid: false,
      status: 400,
      error: 'Invalid statement text payload.'
    };
  }
  if (fileBase64 !== undefined && typeof fileBase64 !== 'string') {
    return {
      valid: false,
      status: 400,
      error: 'Invalid statement document payload.'
    };
  }

  let safePageCount: number | undefined;
  if (pageCount !== undefined) {
    if (
      typeof pageCount !== 'number' ||
      !Number.isInteger(pageCount) ||
      pageCount < 0 ||
      pageCount > 1_000
    ) {
      return {
        valid: false,
        status: 400,
        error: 'Invalid statement page metadata.'
      };
    }
    safePageCount = pageCount;
  }

  let safeExtractedTextChars: number | undefined;
  if (extractedTextChars !== undefined) {
    if (
      typeof extractedTextChars !== 'number' ||
      !Number.isInteger(extractedTextChars) ||
      extractedTextChars < 0 ||
      extractedTextChars > 5_000_000
    ) {
      return {
        valid: false,
        status: 400,
        error: 'Invalid statement size metadata.'
      };
    }
    safeExtractedTextChars = extractedTextChars;
  }

  const safeFileName = sanitizeFileName(fileName);

  // Branch 1: Extracted PDF text payload
  if (typeof extractedText === 'string' && extractedText.trim().length > 0) {
    if (extractedText.length > MAX_EXTRACTED_TEXT_INPUT_CHARS) {
      return {
        valid: false,
        status: 413,
        error:
          'The extracted statement text is too large to analyze in one request. Please upload a smaller statement, or upload an Excel (.xlsx) or CSV statement.'
      };
    }

    if (extractedText.includes('\u0000')) {
      return {
        valid: false,
        status: 400,
        error: 'The statement text payload contains invalid binary characters.'
      };
    }

    const trimmedText = extractedText.trim();
    if (trimmedText.length >= MIN_EXTRACTED_TEXT_CHARS) {
      return {
        valid: true,
        mode: 'text',
        safeFileName,
        sanitizedText: trimmedText.slice(0, MAX_EXTRACTED_TEXT_GEMINI_CHARS),
        ...(safePageCount !== undefined ? { pageCount: safePageCount } : {}),
        ...(safeExtractedTextChars !== undefined ? { extractedTextChars: safeExtractedTextChars } : {})
      };
    }

    // If extractedText was too short and no fileBase64 fallback was sent, reject clearly
    if (!fileBase64 || !fileBase64.trim()) {
      return {
        valid: false,
        status: 400,
        error:
          'The extracted statement text is too short to analyze. Please upload a clearer PDF or receipt photo.'
      };
    }
  }

  // Branch 2: Base64 PDF or image document payload
  if (typeof fileBase64 === 'string' && fileBase64.trim().length > 0) {
    let cleanBase64 = fileBase64.trim();
    let dataUriMime = '';

    if (cleanBase64.startsWith('data:')) {
      const commaIdx = cleanBase64.indexOf(',');
      if (commaIdx === -1) {
        return {
          valid: false,
          status: 400,
          error: 'Malformed statement document data. Please upload the file again.'
        };
      }
      const headerPart = cleanBase64.slice(5, commaIdx);
      if (!/;base64$/i.test(headerPart)) {
        return {
          valid: false,
          status: 400,
          error: 'Statement document data must be base64-encoded.'
        };
      }
      dataUriMime = normalizeDeclaredMimeType(headerPart.replace(/;base64$/i, ''));
      cleanBase64 = cleanBase64.slice(commaIdx + 1);
    }

    cleanBase64 = cleanBase64.replace(/\s+/g, '');

    // Fast length check before allocating Buffer
    const estimatedDecodedBytes = Math.floor((cleanBase64.length * 3) / 4);
    if (estimatedDecodedBytes > MAX_STATEMENT_BINARY_BYTES) {
      return {
        valid: false,
        status: 413,
        error:
          'This statement file is too large to analyze. Please upload a smaller PDF or image (under 10 MB), or upload an Excel (.xlsx) or CSV statement.'
      };
    }

    if (
      cleanBase64.length < 32 ||
      cleanBase64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)
    ) {
      return {
        valid: false,
        status: 400,
        error:
          'The provided document data is malformed or too short. Please upload a valid PDF, PNG, JPEG, or WebP statement.'
      };
    }

    const decoded = Buffer.from(cleanBase64, 'base64');
    if (decoded.length < MIN_STATEMENT_BINARY_BYTES) {
      return {
        valid: false,
        status: 400,
        error:
          'The provided document is empty or too short. Please upload a clear bank statement PDF or receipt photo.'
      };
    }

    if (decoded.length > MAX_STATEMENT_BINARY_BYTES) {
      return {
        valid: false,
        status: 413,
        error:
          'This statement file is too large to analyze. Please upload a smaller PDF or image (under 10 MB), or upload an Excel (.xlsx) or CSV statement.'
      };
    }

    // Strict magic-byte verification (never guess image/jpeg on unknown bytes)
    const magicMimeType = detectMimeTypeFromMagicBytes(decoded);
    if (!magicMimeType || !ALLOWED_STATEMENT_MIME_TYPES.has(magicMimeType)) {
      return {
        valid: false,
        status: 415,
        error:
          'Unsupported document format. Please upload a valid PDF, PNG, JPEG, or WebP file.'
      };
    }

    // Validate declared MIME types against the actual magic-byte type
    const declaredMime = typeof mimeType === 'string' ? normalizeDeclaredMimeType(mimeType) : '';
    if (declaredMime && declaredMime !== 'application/octet-stream') {
      if (!ALLOWED_STATEMENT_MIME_TYPES.has(declaredMime) || declaredMime !== magicMimeType) {
        return {
          valid: false,
          status: 415,
          error:
            'The uploaded file type does not match its document format. Please upload a valid PDF, PNG, JPEG, or WebP file.'
        };
      }
    }

    if (dataUriMime && dataUriMime !== 'application/octet-stream') {
      if (!ALLOWED_STATEMENT_MIME_TYPES.has(dataUriMime) || dataUriMime !== magicMimeType) {
        return {
          valid: false,
          status: 415,
          error:
            'The uploaded file type does not match its document format. Please upload a valid PDF, PNG, JPEG, or WebP file.'
        };
      }
    }

    return {
      valid: true,
      mode: 'binary',
      safeFileName,
      cleanBase64,
      detectedMimeType: magicMimeType,
      decodedByteLength: decoded.length,
      ...(safePageCount !== undefined ? { pageCount: safePageCount } : {})
    };
  }

  return {
    valid: false,
    status: 400,
    error: 'No statement text or document data received. Please select a valid PDF or receipt image.'
  };
}
