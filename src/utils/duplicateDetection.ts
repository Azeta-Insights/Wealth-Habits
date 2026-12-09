import { TransactionEntity } from '../types';

export type DuplicateConfidence = 'none' | 'possible' | 'confirmed';

export interface DuplicateAssessment {
  confidence: DuplicateConfidence;
  reason: string | null;
  matchedTransactionId?: number;
  matchedWithinBatchIndex?: number;
}

export type TransactionCandidate = Omit<TransactionEntity, 'id'> & { id?: number };

export interface ExtractedIdentifiers {
  transactionRef: string | null;
  sessionId: string | null;
  accountIdentifier: string | null;
}

const PROVIDER_ALIASES: Array<{ canonical: string; patterns: string[] }> = [
  { canonical: 'gtbank', patterns: ['gtbank', 'gtb', 'guaranty trust', 'gtworld', 'gtco', '014264'] },
  { canonical: 'accessbank', patterns: ['access bank', 'accessbank', 'access', 'diamond bank'] },
  { canonical: 'zenithbank', patterns: ['zenith bank', 'zenithbank', 'zenith'] },
  { canonical: 'kuda', patterns: ['kuda microfinance', 'kuda bank', 'kudabank', 'kuda'] },
  { canonical: 'opay', patterns: ['opay digital', 'opayng', 'opay', 'paycom'] },
  { canonical: 'palmpay', patterns: ['palm pay', 'palmpay'] },
  { canonical: 'uba', patterns: ['united bank for africa', 'ubagroup', 'uba'] },
  { canonical: 'firstbank', patterns: ['first bank', 'firstbank', 'firstmonie', 'fbn'] },
  { canonical: 'stanbicibtc', patterns: ['stanbic ibtc', 'stanbicibtc', 'stanbic'] },
  { canonical: 'moniepoint', patterns: ['monie point', 'moniepoint', 'teamapt'] },
  { canonical: 'fidelitybank', patterns: ['fidelity bank', 'fidelitybank', 'fidelity'] },
  { canonical: 'wema', patterns: ['wema bank', 'wema', 'alat'] },
  { canonical: 'sterling', patterns: ['sterling bank', 'sterling'] },
  { canonical: 'fcmb', patterns: ['first city monument', 'fcmb'] },
  { canonical: 'ecobank', patterns: ['ecobank', 'eco bank'] },
  { canonical: 'unionbank', patterns: ['union bank', 'unionbank'] },
  { canonical: 'polaris', patterns: ['polaris bank', 'polaris'] },
  { canonical: 'providus', patterns: ['providus bank', 'providus'] },
  { canonical: 'keystone', patterns: ['keystone bank', 'keystone'] },
  { canonical: 'jaiz', patterns: ['jaiz bank', 'jaiz'] },
  { canonical: 'taj', patterns: ['taj bank', 'tajbank'] },
  { canonical: 'carbon', patterns: ['carbon'] },
  { canonical: 'fairmoney', patterns: ['fairmoney', 'fair money'] },
  { canonical: 'vbank', patterns: ['vfd', 'vbank'] },
  { canonical: 'piggyvest', patterns: ['piggyvest', 'piggy vest', 'piggybank', 'piggy bank'] },
  { canonical: 'pocket', patterns: ['pocketapp', 'pocket app'] },
  { canonical: 'wise', patterns: ['transferwise', 'wise payments', 'wise'] },
  { canonical: 'revolut', patterns: ['revolut'] },
  { canonical: 'monzo', patterns: ['monzo'] },
  { canonical: 'barclays', patterns: ['barclays'] },
  { canonical: 'hsbc', patterns: ['hsbc'] },
  { canonical: 'chase', patterns: ['jpmorgan chase', 'chase bank', 'chase'] },
  { canonical: 'bankofamerica', patterns: ['bank of america', 'bofa'] },
  { canonical: 'citibank', patterns: ['citibank', 'citigroup'] },
  { canonical: 'payoneer', patterns: ['payoneer'] }
];

const GENERIC_PROVIDERS = new Set([
  '',
  'bank',
  'bank alert',
  'bank statement',
  'statement',
  'cash',
  'cash / physical wallet',
  'physical wallet',
  'wallet',
  'unknown',
  'n/a',
  'other'
]);

const GENERIC_NARRATIONS = new Set([
  '',
  'bank statement item',
  'statement transaction',
  'debit transaction',
  'credit received',
  'bank transaction',
  'transaction',
  'transfer',
  'debit',
  'credit',
  'pos',
  'pos purchase',
  'payment',
  'withdrawal',
  'deposit',
  'inward transfer',
  'outward transfer',
  'mobile transfer',
  'web purchase',
  'atm withdrawal',
  'other'
]);

// Action-only statement descriptions that are real row labels on providers such as PiggyVest.
// These remain excluded from GENERIC confirmed-duplicate matching and can only produce a
// POSSIBLE duplicate when both records belong to the same recognized provider and match exactly.
const PROVIDER_SCOPED_ACTION_NARRATIONS = new Set(['withdrawal', 'deposit']);

const STOP_WORDS = new Set([
  'to',
  'from',
  'for',
  'the',
  'and',
  'with',
  'via',
  'on',
  'at',
  'in',
  'of',
  'by',
  'trf',
  'transfer',
  'payment',
  'pos',
  'web',
  'atm',
  'nip',
  'ngn',
  'naira',
  'acct',
  'account',
  'debit',
  'credit',
  'txn',
  'ref',
  'purchase',
  'sent',
  'paid',
  'received',
  'bank'
]);

/**
 * Normalize Nigerian bank / provider names to canonical identifiers.
 * Generic placeholders return '' so they never falsely equate unrelated providers.
 */
export function normalizeProviderName(bankName?: string | null): string {
  if (!bankName) return '';
  const cleaned = bankName.toLowerCase().replace(/\s+/g, ' ').trim();
  if (GENERIC_PROVIDERS.has(cleaned)) return '';

  for (const entry of PROVIDER_ALIASES) {
    if (entry.patterns.some((p) => cleaned.includes(p))) {
      return entry.canonical;
    }
  }

  return cleaned.replace(/[^a-z0-9]/g, '');
}

/**
 * Normalize a transaction reference or session ID.
 * Requires a minimum length, at least one digit, and rejects repeated-character placeholders.
 */
export function normalizeUniqueId(raw?: string | null, minLength = 6): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (cleaned.length < minLength || cleaned.length > 80) return null;
  if (!/\d/.test(cleaned)) return null;
  if (/^(.)\1+$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Normalize an account identifier to its trailing 3-4 visible digits for privacy-safe matching
 * across masked SMS alerts (e.g. 012****789) and statement headers (e.g. 0123456789).
 */
export function normalizeAccountIdentifier(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Prefer the last contiguous group of 3+ digits (handles masked values like 012****789 or ***6789)
  const digitGroups = trimmed.match(/\d{3,}/g);
  if (!digitGroups || digitGroups.length === 0) return null;

  const lastGroup = digitGroups[digitGroups.length - 1];
  const suffix = lastGroup.length >= 4 ? lastGroup.slice(-4) : lastGroup;
  if (/^0+$/.test(suffix)) return null;
  return suffix;
}

/**
 * Extract transaction reference, NIP session ID, and account identifier from free text
 * (such as bank SMS alerts, statement headers, or historical narrations).
 */
export function extractIdentifiersFromText(text?: string | null): ExtractedIdentifiers {
  if (!text || !text.trim()) {
    return { transactionRef: null, sessionId: null, accountIdentifier: null };
  }

  let sessionId: string | null = null;
  let transactionRef: string | null = null;
  let accountIdentifier: string | null = null;

  // 1. Session ID patterns (explicit labels or standard Nigerian 24-35 digit NIP session IDs)
  const sessionPatterns = [
    /(?:nip\s*)?(?:session\s*id|sess(?:ion)?\s*(?:no|num|number|id)?)\s*[:=#\-]?\s*([A-Za-z0-9\-_/]{8,48})/i,
    /\b(\d{24,35})\b/
  ];
  for (const pattern of sessionPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const normalized = normalizeUniqueId(match[1], 8);
      if (normalized) {
        sessionId = normalized;
        break;
      }
    }
  }

  // 2. Transaction Reference / Transaction ID patterns
  const refPatterns = [
    /(?:txn\s*ref(?:erence)?|trans(?:action)?\s*(?:ref(?:erence)?|id|no)|trn\s*(?:ref|id)|order\s*(?:no|id)|receipt\s*(?:no|id)|doc(?:ument)?\s*no|ref(?:erence)?\s*(?:no|num|number|id)?)\s*[:=#\-]?\s*([A-Za-z0-9\-_/]{6,48})/i,
    /\b(FT\d{7,}[A-Z0-9]*)\b/i,
    /\b([A-Z]{2,6}\d{10,24})\b/
  ];
  for (const pattern of refPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const normalized = normalizeUniqueId(match[1], 6);
      if (normalized && normalized !== sessionId) {
        transactionRef = normalized;
        break;
      }
    }
  }

  // 3. Account identifier patterns (e.g. Acct: 012****789, Account No: 0123456789)
  const accountPatterns = [
    /(?:acct|account|a\/c|ac)\s*(?:no|num|number|#)?\s*[:=\-]?\s*([0-9*xX\-]{4,20})/i
  ];
  for (const pattern of accountPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const normalized = normalizeAccountIdentifier(match[1]);
      if (normalized) {
        accountIdentifier = normalized;
        break;
      }
    }
  }

  return { transactionRef, sessionId, accountIdentifier };
}

/**
 * Normalize narration for stable comparison across SMS alerts, PDFs, CSVs, and Excel exports.
 */
export function normalizeNarration(raw?: string | null): string {
  if (!raw) return '';
  let text = raw
    .toLowerCase()
    .replace(/(?:nip\s*)?(?:session\s*id|sess\s*id|ref(?:erence)?|txn\s*ref|trans(?:action)?\s*id|bal(?:ance)?|avail(?:able)?|date|time)\s*[:=#\-]?\s*[a-z0-9\-_/:.*]+/gi, ' ')
    .replace(/\b\d{18,35}\b/g, ' ')
    .replace(/\btrf\b/g, 'transfer')
    .replace(/\btransferred\b/g, 'transfer')
    .replace(/\bwithdrawn\b/g, 'withdrawal')
    .replace(/\bdeposited\b/g, 'deposit')
    .replace(/pos\s+purchase/g, 'pos')
    .replace(/₦|ngn/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Remove standalone bank prefixes like "transfer to " only when checking tokens, keep full cleaned string here
  if (text.length > 120) {
    text = text.slice(0, 120).trim();
  }
  return text;
}

/**
 * Ensure we never match generic fallback descriptions (which would degrade into amount + date alone).
 */
export function isMeaningfulNarration(normalized: string): boolean {
  if (!normalized || normalized.length < 4) return false;
  if (GENERIC_NARRATIONS.has(normalized)) return false;

  const tokens = normalized.split(' ').filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  return tokens.length > 0;
}

function getNarrationTokens(normalized: string): string[] {
  return normalized
    .split(' ')
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

/**
 * Compute normalized narration similarity in [0, 1].
 * Handles truncation differences across parsers (e.g. 50-char SMS vs 80-char Excel).
 */
export function narrationSimilarity(normA: string, normB: string): number {
  if (!isMeaningfulNarration(normA) || !isMeaningfulNarration(normB)) return 0;
  if (normA === normB) return 1;

  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  if (shorter.length >= 6 && longer.includes(shorter)) {
    return 0.92;
  }

  const tokensA = getNarrationTokens(normA);
  const tokensB = getNarrationTokens(normB);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }

  const union = new Set([...setA, ...setB]).size;
  if (union === 0) return 0;

  const jaccard = intersection / union;
  const minSize = Math.min(setA.size, setB.size);
  const overlapCoeff = minSize > 0 ? intersection / minSize : 0;

  // Reward full token containment when one narration has extra bank boilerplate words
  if (minSize >= 2 && overlapCoeff === 1) {
    return Math.max(jaccard, 0.85);
  }

  return jaccard;
}

/**
 * Fast, deterministic FNV-1a 32-bit hex hash (zero external dependencies).
 */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function getAmountKobo(amount: number): number {
  return Math.round(Math.abs(Number(amount) || 0) * 100);
}

/**
 * Detect exact UTC midnight timestamps (such as legacy Date.parse('YYYY-MM-DD') imports).
 */
export function isUtcMidnightTimestamp(timestamp: number): boolean {
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return false;
  return (
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  );
}

/**
 * Calendar day string (YYYY-MM-DD) for date-level grouping.
 * Preserves the original calendar date of legacy UTC-midnight records across all timezones
 * (Nigeria UTC+1 and west-of-UTC international timezones) while preserving local dates for
 * explicit local timestamps.
 */
export function getCalendarDayKey(timestamp: number): string {
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return 'unknown';

  if (isUtcMidnightTimestamp(timestamp)) {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Detect whether a timestamp includes real time-of-day precision (as opposed to date-only midnight).
 */
export function hasExplicitTimeOfDay(timestamp: number): boolean {
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return false;
  const localHasTime =
    d.getHours() !== 0 || d.getMinutes() !== 0 || d.getSeconds() !== 0 || d.getMilliseconds() !== 0;
  const utcHasTime =
    d.getUTCHours() !== 0 ||
    d.getUTCMinutes() !== 0 ||
    d.getUTCSeconds() !== 0 ||
    d.getUTCMilliseconds() !== 0;
  return localHasTime && utcHasTime;
}

export function hasSecondPrecision(timestamp: number): boolean {
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return false;
  return d.getSeconds() !== 0;
}

export function areProvidersCompatible(providerA: string, providerB: string): boolean {
  if (!providerA || !providerB) return true;
  return providerA === providerB;
}

export function areAccountIdentifiersCompatible(
  accountA?: string | null,
  accountB?: string | null
): boolean {
  if (!accountA || !accountB) return true;
  return accountA === accountB || accountA.endsWith(accountB) || accountB.endsWith(accountA);
}

const MONTH_PREFIXES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function parseMonthIndex(rawMonth: string): number {
  const numeric = Number(rawMonth);
  if (!isNaN(numeric) && /^\d+$/.test(rawMonth)) {
    const idx = numeric - 1;
    return idx >= 0 && idx <= 11 ? idx : -1;
  }
  return MONTH_PREFIXES.indexOf(rawMonth.toLowerCase().slice(0, 3));
}

function applyMeridiem(hour: number, meridiem?: string): number {
  const upper = meridiem?.toUpperCase();
  if (upper === 'PM' && hour < 12) return hour + 12;
  if (upper === 'AM' && hour === 12) return 0;
  return hour;
}

/**
 * Parse a date or datetime string into epoch ms while avoiding UTC midnight timezone drift
 * for date-only ISO strings (YYYY-MM-DD) and month-name statement formats (e.g. OPay/Pocket).
 */
export function parseStatementTimestamp(rawDate?: string | null): number | null {
  if (!rawDate || !rawDate.trim()) return null;
  const trimmed = rawDate.trim();

  // ISO YYYY-MM-DD with optional time (HH:MM or HH:MM:SS, optional AM/PM)
  const isoMatch = trimmed.match(
    /^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?/i
  );
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    const hour = applyMeridiem(isoMatch[4] ? parseInt(isoMatch[4], 10) : 0, isoMatch[7]);
    const minute = isoMatch[5] ? parseInt(isoMatch[5], 10) : 0;
    const second = isoMatch[6] ? parseInt(isoMatch[6], 10) : 0;
    const dt = new Date(year, month, day, hour, minute, second, 0);
    if (!isNaN(dt.getTime())) return dt.getTime();
  }

  // Year-first month-name format (e.g. OPay "2026 Apr 15 14:32:10" or "2026-Apr-15 14:32:10")
  const ymdNamedMatch = trimmed.match(
    /^(\d{4})[\/\-. ]+([A-Za-z]{3,9})[\/\-. ]+(\d{1,2})(?:[,\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?/i
  );
  if (ymdNamedMatch) {
    const year = parseInt(ymdNamedMatch[1], 10);
    const month = parseMonthIndex(ymdNamedMatch[2]);
    const day = parseInt(ymdNamedMatch[3], 10);
    if (month !== -1) {
      const hour = applyMeridiem(ymdNamedMatch[4] ? parseInt(ymdNamedMatch[4], 10) : 0, ymdNamedMatch[7]);
      const minute = ymdNamedMatch[5] ? parseInt(ymdNamedMatch[5], 10) : 0;
      const second = ymdNamedMatch[6] ? parseInt(ymdNamedMatch[6], 10) : 0;
      const dt = new Date(year, month, day, hour, minute, second, 0);
      if (!isNaN(dt.getTime())) return dt.getTime();
    }
  }

  // Nigerian DD/MM/YYYY, DD-MM-YYYY, DD-MMM-YYYY, DD MMM YYYY with optional time
  const dmyMatch = trimmed.match(
    /^(\d{1,2})[\/\-. ]([0-9]{1,2}|[A-Za-z]{3,9})[\/\-. ](\d{2,4})(?:[,\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?/i
  );
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseMonthIndex(dmyMatch[2]);
    let year = parseInt(dmyMatch[3], 10);
    if (year < 100) year += 2000;

    if (month !== -1) {
      const hour = applyMeridiem(dmyMatch[4] ? parseInt(dmyMatch[4], 10) : 0, dmyMatch[7]);
      const minute = dmyMatch[5] ? parseInt(dmyMatch[5], 10) : 0;
      const second = dmyMatch[6] ? parseInt(dmyMatch[6], 10) : 0;
      const dt = new Date(year, month, day, hour, minute, second, 0);
      if (!isNaN(dt.getTime())) return dt.getTime();
    }
  }

  // Month-first named format (e.g. "Apr 15, 2026 14:32:10" or "April 15, 2026 02:32 PM")
  const mdyNamedMatch = trimmed.match(
    /^([A-Za-z]{3,9})[\s\-]+(\d{1,2})(?:st|nd|rd|th)?[,\s\-]+(\d{4})(?:[,\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?/i
  );
  if (mdyNamedMatch) {
    const month = parseMonthIndex(mdyNamedMatch[1]);
    const day = parseInt(mdyNamedMatch[2], 10);
    const year = parseInt(mdyNamedMatch[3], 10);
    if (month !== -1) {
      const hour = applyMeridiem(mdyNamedMatch[4] ? parseInt(mdyNamedMatch[4], 10) : 0, mdyNamedMatch[7]);
      const minute = mdyNamedMatch[5] ? parseInt(mdyNamedMatch[5], 10) : 0;
      const second = mdyNamedMatch[6] ? parseInt(mdyNamedMatch[6], 10) : 0;
      const dt = new Date(year, month, day, hour, minute, second, 0);
      if (!isNaN(dt.getTime())) return dt.getTime();
    }
  }

  const parsed = Date.parse(trimmed);
  return !isNaN(parsed) && parsed > 0 ? parsed : null;
}

interface NormalizedRecord {
  id?: number;
  amountKobo: number;
  type: 'DEBIT' | 'CREDIT';
  source: 'MANUAL' | 'SMS' | 'STATEMENT';
  timestamp: number;
  dayKey: string;
  hasTime: boolean;
  hasSeconds: boolean;
  provider: string;
  account: string | null;
  transactionRef: string | null;
  sessionId: string | null;
  normNarration: string;
  meaningfulNarration: boolean;
  storedStrongHash: string | null;
}

function normalizeRecord(tx: TransactionCandidate): NormalizedRecord {
  const inline = extractIdentifiersFromText(tx.narration);
  const sessionId = normalizeUniqueId(tx.sessionId, 8) || inline.sessionId;
  const rawRef = normalizeUniqueId(tx.transactionRef, 6) || inline.transactionRef;
  const transactionRef = rawRef && rawRef !== sessionId ? rawRef : null;
  // Never treat a beneficiary/destination account embedded in a transaction narration as
  // the user's issuing account identifier. Treat missing/ambiguous historical account IDs as unknown.
  const account = normalizeAccountIdentifier(tx.accountIdentifier);
  const provider = normalizeProviderName(tx.bankName);
  const normNarration = normalizeNarration(tx.narration);
  const storedHash = tx.deduplicationHash || null;
  const storedStrongHash =
    storedHash && (storedHash.startsWith('v2:sid:') || storedHash.startsWith('v2:ref:'))
      ? storedHash
      : null;

  return {
    id: tx.id,
    amountKobo: getAmountKobo(tx.amount),
    type: tx.type,
    source: tx.source,
    timestamp: tx.timestamp,
    dayKey: getCalendarDayKey(tx.timestamp),
    hasTime: hasExplicitTimeOfDay(tx.timestamp),
    hasSeconds: hasSecondPrecision(tx.timestamp),
    provider,
    account,
    transactionRef,
    sessionId,
    normNarration,
    meaningfulNarration: isMeaningfulNarration(normNarration),
    storedStrongHash
  };
}

/**
 * Build a deterministic, backward-compatible deduplication fingerprint for storage.
 * Never produces a fingerprint based on amount and date alone.
 */
export function buildTransactionFingerprint(tx: TransactionCandidate): string | null {
  const rec = normalizeRecord(tx);

  if (rec.sessionId) {
    return `v2:sid:${rec.sessionId}|${rec.type}|${rec.amountKobo}`;
  }

  if (rec.transactionRef) {
    return `v2:ref:${rec.provider || 'any'}|${rec.transactionRef}|${rec.type}|${rec.amountKobo}`;
  }

  if (!rec.meaningfulNarration) {
    return null;
  }

  const descHash = fnv1aHex(rec.normNarration);
  if (rec.hasTime) {
    const minuteBucket = Math.floor(rec.timestamp / 60_000);
    return `v2:ts:${rec.provider || 'any'}|${rec.account || 'any'}|${minuteBucket}|${rec.type}|${rec.amountKobo}|${descHash}`;
  }

  return `v2:soft:${rec.provider || 'any'}|${rec.account || 'any'}|${rec.dayKey}|${rec.type}|${rec.amountKobo}|${descHash}`;
}

function hasConflictingUniqueIds(a: NormalizedRecord, b: NormalizedRecord): boolean {
  if (a.sessionId && b.sessionId && a.sessionId !== b.sessionId) {
    return true;
  }
  if (a.transactionRef && b.transactionRef && a.transactionRef !== b.transactionRef) {
    return true;
  }
  return false;
}

function checkConfirmedMatch(
  candidate: NormalizedRecord,
  existing: NormalizedRecord
): string | null {
  if (candidate.type !== existing.type || candidate.amountKobo !== existing.amountKobo) {
    return null;
  }

  // Never mark two transactions with distinct unique identifiers as duplicates
  if (hasConflictingUniqueIds(candidate, existing)) {
    return null;
  }

  // 1. Strongest: Matching NIP / Transfer Session ID
  if (candidate.sessionId && existing.sessionId && candidate.sessionId === existing.sessionId) {
    return 'Already imported (matching session ID)';
  }

  // 2. Strong: Matching Bank Transaction Reference / Transaction ID
  if (
    candidate.transactionRef &&
    existing.transactionRef &&
    candidate.transactionRef === existing.transactionRef &&
    areProvidersCompatible(candidate.provider, existing.provider) &&
    areAccountIdentifiersCompatible(candidate.account, existing.account)
  ) {
    return 'Already imported (matching bank reference)';
  }

  // 3. Stored strong fingerprint match (v2:sid: or v2:ref:)
  if (
    candidate.storedStrongHash &&
    existing.storedStrongHash &&
    candidate.storedStrongHash === existing.storedStrongHash
  ) {
    return 'Already imported (matching transaction ID)';
  }

  // 4. Exact timestamp with time-of-day precision + bank + account + exact meaningful narration
  if (
    candidate.hasTime &&
    existing.hasTime &&
    candidate.meaningfulNarration &&
    existing.meaningfulNarration &&
    areProvidersCompatible(candidate.provider, existing.provider) &&
    areAccountIdentifiersCompatible(candidate.account, existing.account)
  ) {
    const sim = narrationSimilarity(candidate.normNarration, existing.normNarration);
    if (sim >= 0.92) {
      const timeDiffMs = Math.abs(candidate.timestamp - existing.timestamp);

      // Second-level precision match (within 5s)
      if (candidate.hasSeconds && existing.hasSeconds && timeDiffMs <= 5_000) {
        return 'Already imported (exact date, time & description)';
      }

      // Same minute with matching known bank (e.g., re-pasted SMS alert or timestamped bank statement)
      const sameMinute =
        Math.floor(candidate.timestamp / 60_000) === Math.floor(existing.timestamp / 60_000);
      const bothKnownSameBank = Boolean(candidate.provider && candidate.provider === existing.provider);
      const bothKnownSameAccount = Boolean(
        candidate.account &&
          existing.account &&
          areAccountIdentifiersCompatible(candidate.account, existing.account)
      );

      if (
        sameMinute &&
        (bothKnownSameBank || bothKnownSameAccount) &&
        (candidate.source === 'SMS' || existing.source === 'SMS' || timeDiffMs === 0)
      ) {
        return 'Already imported (same bank, date, time & description)';
      }
    }
  }

  return null;
}

function checkPossibleMatch(
  candidate: NormalizedRecord,
  existing: NormalizedRecord
): string | null {
  if (candidate.type !== existing.type || candidate.amountKobo !== existing.amountKobo) {
    return null;
  }

  // Distinct unique identifiers prove they are separate legitimate transactions
  if (hasConflictingUniqueIds(candidate, existing)) {
    return null;
  }

  // Require compatible provider and account
  if (!areProvidersCompatible(candidate.provider, existing.provider)) {
    return null;
  }
  if (!areAccountIdentifiersCompatible(candidate.account, existing.account)) {
    return null;
  }

  // Date/time window check: same calendar day, or within 12 hours (handles late-night SMS vs next-day posting)
  const sameDay = candidate.dayKey !== 'unknown' && candidate.dayKey === existing.dayKey;
  const timeDiffMs = Math.abs(candidate.timestamp - existing.timestamp);
  const within12Hours = timeDiffMs <= 12 * 60 * 60 * 1000;

  // Provider-scoped exact generic action descriptions (e.g., "Withdrawal" / "Deposit" on PiggyVest):
  // Never confirmed duplicates, and only possible duplicates when both records belong to the same
  // recognized provider, have identical calendar dates, and match descriptions exactly after normalization.
  const isProviderScopedExactActionMatch =
    PROVIDER_SCOPED_ACTION_NARRATIONS.has(candidate.normNarration) &&
    candidate.normNarration === existing.normNarration &&
    Boolean(candidate.provider) &&
    candidate.provider === existing.provider &&
    sameDay;

  if (!isProviderScopedExactActionMatch) {
    // Strictly refuse to flag duplicates on amount and date alone — require meaningful description match
    if (!candidate.meaningfulNarration || !existing.meaningfulNarration) {
      return null;
    }

    const sim = narrationSimilarity(candidate.normNarration, existing.normNarration);
    if (sim < 0.72) {
      return null;
    }

    if (!sameDay && !within12Hours) {
      return null;
    }
  }

  // If both have explicit time-of-day and differ by more than 10 minutes on the same day,
  // they are very likely two distinct visits/purchases unless one is SMS and the other is STATEMENT
  if (
    candidate.hasTime &&
    existing.hasTime &&
    candidate.source === existing.source &&
    timeDiffMs > 10 * 60 * 1000
  ) {
    return null;
  }

  if (isProviderScopedExactActionMatch) {
    return 'Possible duplicate (same provider, date, amount & description)';
  }

  return sameDay
    ? 'Possible duplicate (same date, amount & description)'
    : 'Possible duplicate (similar transaction already saved)';
}

/**
 * Evaluate a list of incoming transactions (from a statement or pasted alerts) against
 * the existing ledger and earlier items in the same import batch.
 *
 * - Confirmed duplicates: matched by strong unique identifiers (session ID, bank ref, or exact
 *   timestamp+bank+description). Checked against both existing ledger and earlier items in batch.
 * - Possible duplicates: matched without strong unique IDs (date + amount + direction + bank/account
 *   + meaningful description). Uses 1-to-1 ledger matching so legitimate repeat payments in the same
 *   statement are not falsely discarded.
 */
export function evaluateDuplicateCandidates(
  candidates: TransactionCandidate[],
  existingLedger: TransactionEntity[],
  options?: { flagWithinBatchPossible?: boolean }
): DuplicateAssessment[] {
  const normalizedLedger = existingLedger.map(normalizeRecord);
  const normalizedCandidates = candidates.map(normalizeRecord);
  const consumedLedgerIndicesForPossible = new Set<number>();
  const acceptedBatchIndices: number[] = [];

  return normalizedCandidates.map((cand, candIdx) => {
    // 1. Check for CONFIRMED duplicate against existing ledger
    for (let i = 0; i < normalizedLedger.length; i++) {
      const reason = checkConfirmedMatch(cand, normalizedLedger[i]);
      if (reason) {
        return {
          confidence: 'confirmed',
          reason,
          matchedTransactionId: normalizedLedger[i].id
        };
      }
    }

    // 2. Check for CONFIRMED duplicate against earlier non-confirmed items in the same batch
    for (const prevIdx of acceptedBatchIndices) {
      const reason = checkConfirmedMatch(cand, normalizedCandidates[prevIdx]);
      if (reason) {
        return {
          confidence: 'confirmed',
          reason: 'Duplicate row within this import',
          matchedWithinBatchIndex: prevIdx
        };
      }
    }

    // 3. Check for POSSIBLE duplicate against existing ledger (1-to-1 match consumption)
    for (let i = 0; i < normalizedLedger.length; i++) {
      if (consumedLedgerIndicesForPossible.has(i)) continue;
      const reason = checkPossibleMatch(cand, normalizedLedger[i]);
      if (reason) {
        consumedLedgerIndicesForPossible.add(i);
        acceptedBatchIndices.push(candIdx);
        return {
          confidence: 'possible',
          reason,
          matchedTransactionId: normalizedLedger[i].id
        };
      }
    }

    // 4. Optionally check possible duplicates within the same paste batch (e.g., pasting an undated alert twice)
    if (options?.flagWithinBatchPossible) {
      for (const prevIdx of acceptedBatchIndices) {
        const reason = checkPossibleMatch(cand, normalizedCandidates[prevIdx]);
        if (reason) {
          acceptedBatchIndices.push(candIdx);
          return {
            confidence: 'possible',
            reason: 'Possible duplicate within pasted alerts',
            matchedWithinBatchIndex: prevIdx
          };
        }
      }
    }

    acceptedBatchIndices.push(candIdx);
    return {
      confidence: 'none',
      reason: null
    };
  });
}

/**
 * Defense-in-depth filter used right before saving imported transactions:
 * removes confirmed duplicates against the latest ledger and within the incoming batch,
 * while preserving unique items and user-approved possible duplicates.
 */
export function filterOutConfirmedDuplicates<T extends TransactionCandidate>(
  incoming: T[],
  existingLedger: TransactionEntity[]
): { accepted: T[]; skippedConfirmedCount: number } {
  const assessments = evaluateDuplicateCandidates(incoming, existingLedger);
  const accepted: T[] = [];
  let skippedConfirmedCount = 0;

  incoming.forEach((item, idx) => {
    if (assessments[idx]?.confidence === 'confirmed') {
      skippedConfirmedCount++;
    } else {
      accepted.push(item);
    }
  });

  return { accepted, skippedConfirmedCount };
}
