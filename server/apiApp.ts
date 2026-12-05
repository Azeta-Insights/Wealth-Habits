import express from 'express';
import { GoogleGenAI, Type } from '@google/genai';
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

export const GEMINI_STATEMENT_MODEL = 'gemini-3.8-flash';
const STATEMENT_ANALYSIS_DEADLINE_MS = 25_000;
const MIN_ATTEMPT_BUDGET_MS = 2_500;
const MAX_ATTEMPTS_PER_KEY = 3;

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
  }) => Promise<{ text?: string }>;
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
}

type GeminiErrorCategory =
  | 'timeout'
  | 'auth_config'
  | 'invalid_argument'
  | 'quota'
  | 'transient'
  | 'service_error';

function isOpayInternalMirrorRow(text: string): boolean {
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
    accountIdentifier: { type: Type.STRING },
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

    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        temperature: 0,
        responseMimeType: 'application/json',
        abortSignal,
        httpOptions: {
          timeout: timeoutMs
        },
        responseSchema: STATEMENT_RESPONSE_SCHEMA
      }
    });

    return { text: response.text };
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
Extract all individual user transactions from the provided document or text.

CRITICAL RULES:
1. OPAY STATEMENTS: IGNORE and EXCLUDE internal funding mirror rows like "OWealth Withdrawal (Transaction Payment)", "(Transaction Payment)", "OWealth Withdrawal", "Auto-save to OWealth Balance", "Opening Balance", and "Closing Balance".
2. STATEMENT PROVIDER: Set top-level bankName (and each row's bankName) strictly to the statement's ISSUING institution (e.g., PiggyVest, OPay, GTBank, Access Bank, Zenith Bank, Kuda). NEVER substitute a destination, beneficiary, or counterparty bank mentioned inside a withdrawal or transfer row as bankName.
3. FAITHFUL NARRATIONS: Preserve each transaction's narration as faithfully as possible to the wording printed on the original statement (do not paraphrase or rewrite descriptions).
4. For each valid transaction, extract:
   - date: Standard ISO date string YYYY-MM-DD (or YYYY-MM-DDTHH:MM:SS if time-of-day is explicitly shown on the statement)
   - narration: Faithful description from the statement row
   - amount: Positive number
   - type: 'DEBIT' or 'CREDIT'
   - bankName: The statement's issuing institution (same as top-level bankName)
   - transactionRef: Optional bank transaction reference or transaction ID if explicitly shown on the row (otherwise omit)
   - sessionId: Optional NIP or transfer Session ID if explicitly shown on the row (otherwise omit)
5. ISSUING ACCOUNT ONLY: If the statement header shows the account holder's own account number, return its masked/last-4 digits as top-level accountIdentifier (optional). NEVER use a beneficiary or destination account number from a transfer or withdrawal row.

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
  app.all('/api/parse-statement', (req, res, next) => {
    res.setHeader('Vary', 'Origin');

    const originCheck = isAllowedRequestOrigin(req, allowedOrigins);
    if (originCheck.hasOrigin && !originCheck.allowed) {
      logWarn('statement_origin_rejected');
      return res.status(403).json({
        success: false,
        error: 'Requests from this origin are not permitted.'
      });
    }

    if (originCheck.hasOrigin && originCheck.normalizedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', originCheck.normalizedOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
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
    const ipDecision = ipLimiter.consume(getClientIpKey(req));
    if (!ipDecision.allowed) {
      res.setHeader('Retry-After', String(ipDecision.retryAfterSec));
      logWarn('statement_ip_rate_limited');
      return res.status(429).json({
        success: false,
        error: 'Too many statement analysis requests. Please wait a few minutes and try again.'
      });
    }

    if (!tokenVerifier) {
      logWarn('statement_auth_verifier_unavailable');
      return res.status(503).json({
        success: false,
        error:
          'Statement analysis authentication is temporarily unavailable. Please try again later, or upload an Excel (.xlsx) or CSV statement.'
      });
    }

    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="wealthhabits-api"');
      return res.status(401).json({
        success: false,
        error: 'Please sign in to analyze PDF or image statements, or upload an Excel (.xlsx) or CSV statement.'
      });
    }

    const verification = await tokenVerifier.verifyIdToken(token);
    if (!verification.valid) {
      logWarn(`statement_auth_rejected code=${verification.code}`);
      if (verification.status === 401) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="wealthhabits-api", error="invalid_token"');
        return res.status(401).json({
          success: false,
          error:
            verification.code === 'token_expired'
              ? 'Your sign-in session has expired. Please refresh or sign in again to analyze statements.'
              : 'Your sign-in session could not be verified. Please sign in again to analyze statements.'
        });
      }
      if (verification.status === 403) {
        return res.status(403).json({
          success: false,
          error:
            'Please sign in with an account to use AI statement analysis, or upload an Excel (.xlsx) or CSV statement.'
        });
      }
      return res.status(503).json({
        success: false,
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
    const authUser = req.authUser;
    if (!authUser) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="wealthhabits-api"');
      return res.status(401).json({
        success: false,
        error: 'Authentication is required to analyze statements.'
      });
    }

    if (!concurrencyLimiter.tryAcquire(authUser.uid)) {
      res.setHeader('Retry-After', '5');
      return res.status(429).json({
        success: false,
        error:
          'Another statement scan is already in progress for your session. Please wait a moment and try again.'
      });
    }

    const requestController = new AbortController();
    let deadlineExceeded = false;
    let clientDisconnected = false;

    const deadlineAt = nowMs() + STATEMENT_ANALYSIS_DEADLINE_MS;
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
          error: validated.error
        });
      }

      const apiKeys = getGeminiKeys();
      if (apiKeys.length === 0) {
        return res.status(503).json({
          success: false,
          error:
            'The statement analysis service is not configured right now. Please try again later, or upload an Excel (.xlsx) or CSV statement.'
        });
      }

      const contentsPayload: Array<Record<string, unknown>> =
        validated.mode === 'text'
          ? [
              {
                text: `You are an expert Nigerian bank statement parser. Extract all user transactions from this statement text:\n\n${validated.sanitizedText}`
              }
            ]
          : [
              {
                inlineData: {
                  data: validated.cleanBase64,
                  mimeType: validated.detectedMimeType
                }
              },
              {
                text: 'Analyze this bank statement document and extract all individual user transactions.'
              }
            ];

      let responseText: string | undefined;
      let lastErrorCategory: GeminiErrorCategory | null = null;
      let hasError = false;

      outer: for (let keyIdx = 0; keyIdx < apiKeys.length; keyIdx++) {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_KEY; attempt++) {
          const remainingMs = deadlineAt - nowMs();
          if (requestController.signal.aborted || remainingMs < MIN_ATTEMPT_BUDGET_MS) {
            deadlineExceeded = !clientDisconnected;
            hasError = true;
            lastErrorCategory = 'timeout';
            break outer;
          }

          const attemptController = new AbortController();
          let attemptTimedOut = false;

          const onParentAbort = () => attemptController.abort();
          requestController.signal.addEventListener('abort', onParentAbort, { once: true });

          const attemptTimer = setTimeout(() => {
            attemptTimedOut = true;
            attemptController.abort();
          }, remainingMs);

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
              model: GEMINI_STATEMENT_MODEL,
              contents: [...contentsPayload, { text: STATEMENT_EXTRACTION_PROMPT }],
              abortSignal: attemptController.signal,
              timeoutMs: remainingMs
            });

            // Prevent unhandled rejection if abortPromise settles first
            generatePromise.catch(() => {});

            const response = await Promise.race([generatePromise, abortPromise]);
            responseText = response.text;
            hasError = false;
            lastErrorCategory = null;
            break outer;
          } catch (geminiError: unknown) {
            hasError = true;
            const timedOut = deadlineExceeded || attemptTimedOut;
            const category = classifyGeminiError(geminiError, timedOut);
            lastErrorCategory = category;

            if (clientDisconnected) {
              return;
            }

            if (
              category === 'timeout' ||
              category === 'auth_config' ||
              category === 'invalid_argument' ||
              category === 'service_error'
            ) {
              break outer;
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
              const backoffMs = 1500 * attempt;
              if (deadlineAt - nowMs() <= backoffMs + MIN_ATTEMPT_BUDGET_MS) {
                break outer;
              }
              try {
                await sleepWithAbort(backoffMs, requestController.signal);
              } catch {
                if (clientDisconnected) return;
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

      if (clientDisconnected || res.headersSent) {
        return;
      }

      if (hasError && lastErrorCategory) {
        logWarn(`statement_parse_failed category=${lastErrorCategory}`);

        if (lastErrorCategory === 'timeout') {
          return res.status(504).json({
            success: false,
            error:
              'Statement analysis timed out before completing. Please try again, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'auth_config') {
          return res.status(503).json({
            success: false,
            error:
              'The statement analysis service is temporarily unavailable due to a server configuration issue. Please try again later, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'quota') {
          return res.status(429).json({
            success: false,
            error:
              'The statement analysis service is temporarily at its usage limit. Please try again shortly, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'invalid_argument') {
          return res.status(400).json({
            success: false,
            error:
              'The uploaded file could not be recognized as a valid image or PDF document. Please verify the file is not corrupted, or try an Excel (.xlsx) or CSV statement.'
          });
        }

        if (lastErrorCategory === 'transient') {
          return res.status(503).json({
            success: false,
            error:
              'The statement analysis service is temporarily overloaded. Please try again in a moment, or upload an Excel (.xlsx) or CSV statement.'
          });
        }

        return res.status(502).json({
          success: false,
          error:
            'The statement analysis service could not complete this request. Please try again in a moment, or upload an Excel (.xlsx) or CSV statement.'
        });
      }

      if (!responseText || !responseText.trim()) {
        return res.status(502).json({
          success: false,
          error:
            'The statement analysis service returned an empty response. Please try again, or upload an Excel (.xlsx) or CSV statement.'
        });
      }

      let parsedData: Record<string, unknown>;
      try {
        const parsed = JSON.parse(responseText.trim());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Unexpected JSON root');
        }
        parsedData = parsed as Record<string, unknown>;
      } catch {
        logWarn('statement_parse_invalid_json');
        return res.status(502).json({
          success: false,
          error:
            'The statement analysis service returned an unreadable response. Please try again, or upload an Excel (.xlsx) or CSV statement.'
        });
      }

      const detectedBank =
        typeof parsedData.bankName === 'string' && parsedData.bankName.trim()
          ? parsedData.bankName.trim()
          : 'Bank Statement';
      const statementAccountIdentifier =
        typeof parsedData.accountIdentifier === 'string' && parsedData.accountIdentifier.trim()
          ? parsedData.accountIdentifier.trim().slice(0, 32)
          : undefined;
      const rawTxns = Array.isArray(parsedData.transactions) ? parsedData.transactions : [];

      const filteredTxns = rawTxns
        .filter((t: Record<string, unknown>) => !isOpayInternalMirrorRow(String(t?.narration || '')))
        .map((t: Record<string, unknown>) => ({
          date: typeof t?.date === 'string' ? t.date : '',
          narration:
            typeof t?.narration === 'string' && t.narration.trim()
              ? t.narration.trim()
              : 'Bank Statement Item',
          amount: Math.abs(Number(t?.amount)) || 0,
          type: String(t?.type || 'DEBIT').toUpperCase() === 'CREDIT' ? 'CREDIT' : 'DEBIT',
          bankName:
            detectedBank !== 'Bank Statement'
              ? detectedBank
              : typeof t?.bankName === 'string' && t.bankName.trim()
                ? t.bankName.trim()
                : detectedBank,
          transactionRef:
            typeof t?.transactionRef === 'string' && t.transactionRef.trim()
              ? t.transactionRef.trim().slice(0, 80)
              : undefined,
          sessionId:
            typeof t?.sessionId === 'string' && t.sessionId.trim()
              ? t.sessionId.trim().slice(0, 80)
              : undefined,
          accountIdentifier: statementAccountIdentifier
        }));

      return res.json({
        success: true,
        result: {
          bankName: detectedBank,
          accountIdentifier: statementAccountIdentifier,
          fileName: validated.safeFileName,
          transactions: filteredTxns
        }
      });
    } catch {
      if (clientDisconnected || res.headersSent) {
        return;
      }
      logWarn('statement_parse_unhandled_error');
      return res.status(500).json({
        success: false,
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
