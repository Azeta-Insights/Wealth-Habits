import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FIREBASE_SECURE_TOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

const MAX_TOKEN_LENGTH = 8_192;
const CLOCK_SKEW_TOLERANCE_SEC = 5;
const CERT_FETCH_TIMEOUT_MS = 5_000;
const MIN_CERT_CACHE_TTL_MS = 60_000;
const DEFAULT_CERT_CACHE_TTL_MS = 3_600_000;
const FORCED_REFRESH_COOLDOWN_MS = 10_000;

export interface VerifiedFirebaseUser {
  uid: string;
  signInProvider: string;
  isAnonymous: boolean;
  authTime: number;
  issuedAt: number;
  expiresAt: number;
}

export type TokenVerificationFailureCode =
  | 'missing_token'
  | 'malformed_token'
  | 'unsupported_algorithm'
  | 'unknown_key'
  | 'invalid_signature'
  | 'token_expired'
  | 'invalid_claims'
  | 'anonymous_not_allowed'
  | 'verifier_unavailable';

export type TokenVerificationResult =
  | { valid: true; user: VerifiedFirebaseUser }
  | { valid: false; code: TokenVerificationFailureCode; status: 401 | 403 | 503 };

export interface CertCacheEntry {
  certs: Record<string, string>;
  expiresAtMs: number;
}

export type PublicCertFetcher = () => Promise<{
  certs: Record<string, string>;
  maxAgeSec?: number;
}>;

export interface FirebaseTokenVerifierOptions {
  projectId: string;
  allowAnonymous?: boolean;
  fetchPublicCerts?: PublicCertFetcher;
  nowMs?: () => number;
}

export interface FirebaseTokenVerifier {
  projectId: string;
  verifyIdToken: (rawToken: string) => Promise<TokenVerificationResult>;
}

/**
 * Resolve the expected Firebase project ID from server environment and
 * `firebase-applet-config.json`. Fails closed (returns null) if an explicit
 * `FIREBASE_PROJECT_ID` env override conflicts with the workspace config.
 */
export function resolveServerFirebaseProjectId(
  env: Record<string, string | undefined> = process.env,
  configPath: string = path.resolve(process.cwd(), 'firebase-applet-config.json')
): { projectId: string | null; error?: string } {
  let configuredProjectId = '';
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projectId?: unknown };
      if (typeof parsed?.projectId === 'string') {
        configuredProjectId = parsed.projectId.trim();
      }
    }
  } catch {
    return {
      projectId: null,
      error: 'Could not read Firebase project configuration.'
    };
  }

  const envProjectId = (env.FIREBASE_PROJECT_ID || '').trim();
  if (configuredProjectId && envProjectId && envProjectId !== configuredProjectId) {
    return {
      projectId: null,
      error: 'FIREBASE_PROJECT_ID does not match firebase-applet-config.json.'
    };
  }

  const resolved = envProjectId || configuredProjectId;
  if (!resolved || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(resolved)) {
    return {
      projectId: null,
      error: 'Firebase project ID is missing or invalid.'
    };
  }

  return { projectId: resolved };
}

/**
 * Parse a Bearer token from an Authorization header value without logging or echoing it.
 */
export function extractBearerToken(authorizationHeader: unknown): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  if (!trimmed) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match) {
    return null;
  }
  const token = match[1];
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return null;
  }
  return token;
}

function decodeBase64UrlToBuffer(segment: string): Buffer | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    return null;
  }
  const remainder = segment.length % 4;
  if (remainder === 1) {
    return null;
  }
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - remainder) % 4);
  try {
    return Buffer.from(padded, 'base64');
  } catch {
    return null;
  }
}

function parseJsonObjectSegment(segment: string): Record<string, unknown> | null {
  const buf = decodeBase64UrlToBuffer(segment);
  if (!buf) return null;
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseMaxAgeFromCacheControl(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const match = /max-age=(\d+)/i.exec(headerValue);
  if (!match) return undefined;
  const seconds = Number.parseInt(match[1], 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/**
 * Fetch Google's official Firebase Secure Token X.509 public signing certificates.
 * Requires no service account credentials because Firebase ID tokens are verified
 * cryptographically against Google's published public keys.
 */
export async function fetchGoogleSecureTokenCerts(): Promise<{
  certs: Record<string, string>;
  maxAgeSec?: number;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CERT_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(FIREBASE_SECURE_TOKEN_CERTS_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`Public key fetch failed with status ${response.status}`);
    }

    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Unexpected public key response format');
    }

    const certs: Record<string, string> = {};
    for (const [kid, pem] of Object.entries(raw as Record<string, unknown>)) {
      if (
        typeof kid === 'string' &&
        kid.length > 0 &&
        kid.length <= 128 &&
        typeof pem === 'string' &&
        pem.includes('BEGIN CERTIFICATE')
      ) {
        certs[kid] = pem;
      }
    }

    if (Object.keys(certs).length === 0) {
      throw new Error('No valid signing certificates received');
    }

    return {
      certs,
      maxAgeSec: parseMaxAgeFromCacheControl(response.headers.get('cache-control'))
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create a cryptographic Firebase ID token verifier following Firebase's official
 * RS256 ID token verification rules:
 * - Header: alg === "RS256", non-empty kid matching Google's X.509 signing certs
 * - Signature: verified with Node crypto RSA-SHA256 against the X.509 cert for kid
 * - Claims: aud === projectId, iss === https://securetoken.google.com/{projectId},
 *   non-empty sub <= 128 chars, exp > now, iat <= now + skew, auth_time <= now + skew
 */
export function createFirebaseTokenVerifier(
  options: FirebaseTokenVerifierOptions
): FirebaseTokenVerifier {
  const projectId = options.projectId.trim();
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  const allowAnonymous = options.allowAnonymous !== false;
  const fetchCerts = options.fetchPublicCerts ?? fetchGoogleSecureTokenCerts;
  const nowMs = options.nowMs ?? (() => Date.now());

  let cache: CertCacheEntry | null = null;
  let lastForcedRefreshMs = 0;
  let inFlightFetch: Promise<CertCacheEntry> | null = null;

  async function loadCerts(forceRefresh: boolean): Promise<Record<string, string> | null> {
    const currentMs = nowMs();

    if (!forceRefresh && cache && currentMs < cache.expiresAtMs) {
      return cache.certs;
    }

    if (forceRefresh && cache && currentMs - lastForcedRefreshMs < FORCED_REFRESH_COOLDOWN_MS) {
      return cache.certs;
    }

    if (!inFlightFetch) {
      if (forceRefresh) {
        lastForcedRefreshMs = currentMs;
      }
      inFlightFetch = fetchCerts()
        .then(({ certs, maxAgeSec }) => {
          const ttlMs = maxAgeSec
            ? Math.max(MIN_CERT_CACHE_TTL_MS, maxAgeSec * 1000)
            : DEFAULT_CERT_CACHE_TTL_MS;
          const entry: CertCacheEntry = {
            certs,
            expiresAtMs: nowMs() + ttlMs
          };
          cache = entry;
          return entry;
        })
        .finally(() => {
          inFlightFetch = null;
        });
    }

    try {
      const entry = await inFlightFetch;
      return entry.certs;
    } catch {
      // Fail closed if no valid cached certificates exist
      if (cache && currentMs < cache.expiresAtMs) {
        return cache.certs;
      }
      return null;
    }
  }

  async function verifyIdToken(rawToken: string): Promise<TokenVerificationResult> {
    if (!projectId) {
      return { valid: false, code: 'verifier_unavailable', status: 503 };
    }

    if (typeof rawToken !== 'string' || rawToken.length === 0 || rawToken.length > MAX_TOKEN_LENGTH) {
      return { valid: false, code: 'malformed_token', status: 401 };
    }

    const parts = rawToken.split('.');
    if (parts.length !== 3) {
      return { valid: false, code: 'malformed_token', status: 401 };
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = parseJsonObjectSegment(encodedHeader);
    const payload = parseJsonObjectSegment(encodedPayload);
    const signatureBuffer = decodeBase64UrlToBuffer(encodedSignature);

    if (!header || !payload || !signatureBuffer || signatureBuffer.length === 0) {
      return { valid: false, code: 'malformed_token', status: 401 };
    }

    if (header.alg !== 'RS256') {
      return { valid: false, code: 'unsupported_algorithm', status: 401 };
    }

    const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
    if (!kid || kid.length > 128) {
      return { valid: false, code: 'malformed_token', status: 401 };
    }

    // Look up signing certificate, with one cooldown-bounded refresh if kid rotated
    let certs = await loadCerts(false);
    if (!certs) {
      return { valid: false, code: 'verifier_unavailable', status: 503 };
    }

    let certPem = certs[kid];
    if (!certPem) {
      certs = await loadCerts(true);
      if (!certs) {
        return { valid: false, code: 'verifier_unavailable', status: 503 };
      }
      certPem = certs[kid];
    }

    if (!certPem) {
      return { valid: false, code: 'unknown_key', status: 401 };
    }

    // Verify RS256 cryptographic signature BEFORE trusting any claim
    let signatureValid = false;
    try {
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(`${encodedHeader}.${encodedPayload}`, 'ascii');
      verifier.end();
      signatureValid = verifier.verify(certPem, signatureBuffer);
    } catch {
      signatureValid = false;
    }

    if (!signatureValid) {
      return { valid: false, code: 'invalid_signature', status: 401 };
    }

    // Validate Firebase ID token claims
    const nowSec = Math.floor(nowMs() / 1000);
    const exp = payload.exp;
    const iat = payload.iat;
    const authTime = payload.auth_time;
    const aud = payload.aud;
    const iss = payload.iss;
    const sub = payload.sub;

    if (typeof exp !== 'number' || !Number.isFinite(exp)) {
      return { valid: false, code: 'invalid_claims', status: 401 };
    }
    if (exp <= nowSec) {
      return { valid: false, code: 'token_expired', status: 401 };
    }

    if (
      typeof iat !== 'number' ||
      !Number.isFinite(iat) ||
      iat > nowSec + CLOCK_SKEW_TOLERANCE_SEC
    ) {
      return { valid: false, code: 'invalid_claims', status: 401 };
    }

    if (
      typeof authTime !== 'number' ||
      !Number.isFinite(authTime) ||
      authTime > nowSec + CLOCK_SKEW_TOLERANCE_SEC
    ) {
      return { valid: false, code: 'invalid_claims', status: 401 };
    }

    if (aud !== projectId || iss !== expectedIssuer) {
      return { valid: false, code: 'invalid_claims', status: 401 };
    }

    if (typeof sub !== 'string' || sub.trim().length === 0 || sub.length > 128) {
      return { valid: false, code: 'invalid_claims', status: 401 };
    }

    const firebaseClaim =
      payload.firebase && typeof payload.firebase === 'object' && !Array.isArray(payload.firebase)
        ? (payload.firebase as Record<string, unknown>)
        : null;
    const signInProvider =
      typeof firebaseClaim?.sign_in_provider === 'string'
        ? firebaseClaim.sign_in_provider
        : 'unknown';
    const isAnonymous = signInProvider === 'anonymous';

    if (isAnonymous && !allowAnonymous) {
      return { valid: false, code: 'anonymous_not_allowed', status: 403 };
    }

    return {
      valid: true,
      user: {
        uid: sub,
        signInProvider,
        isAnonymous,
        authTime,
        issuedAt: iat,
        expiresAt: exp
      }
    };
  }

  return {
    projectId,
    verifyIdToken
  };
}
