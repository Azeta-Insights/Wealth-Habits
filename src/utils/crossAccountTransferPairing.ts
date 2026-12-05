import { CategoryKey, TransactionEntity } from '../types';
import { CategoryRule, cleanPatternText, getLearnedRules } from './categoryRules';
import { getCustomCategories } from './customCategories';
import {
  areAccountIdentifiersCompatible,
  extractIdentifiersFromText,
  getAmountKobo,
  getCalendarDayKey,
  hasExplicitTimeOfDay,
  normalizeAccountIdentifier,
  normalizeProviderName,
  normalizeUniqueId
} from './duplicateDetection';
import { isSelfTransferNarration } from './smsParser';

export type CrossAccountMatchConfidence = 'high' | 'medium';

export interface CrossAccountTransferPair {
  debitTransactionId: number;
  creditTransactionId: number;
  debitTransaction: TransactionEntity;
  creditTransaction: TransactionEntity;
  confidence: CrossAccountMatchConfidence;
  reason: string;
  debitCategory: CategoryKey;
  creditCategory: CategoryKey;
}

const SAME_DAY_MAX_TIME_GAP_MS = 12 * 60 * 60 * 1000;
const CROSS_MIDNIGHT_MAX_TIME_GAP_MS = 2 * 60 * 60 * 1000;
const SESSION_MATCH_MAX_TIME_GAP_MS = 48 * 60 * 60 * 1000;

const SAVINGS_PLATFORM_PROVIDERS = new Set([
  'piggyvest',
  'cowrywise',
  'owealth',
  'bamboo',
  'risevest',
  'trove',
  'chaka'
]);

const PROVIDER_NARRATION_PATTERNS: Array<{ canonical: string; regex: RegExp }> = [
  { canonical: 'gtbank', regex: /\b(?:gtbank|gtb|guaranty\s+trust|gtworld|gtco)\b/i },
  {
    canonical: 'accessbank',
    regex: /\b(?:access\s*bank|accessbank|diamond\s*bank)\b|\b(?:to|from|via|at|on|my)\s+access\b/i
  },
  { canonical: 'zenithbank', regex: /\b(?:zenith\s*bank|zenithbank|zenith)\b/i },
  { canonical: 'kuda', regex: /\b(?:kuda\s*microfinance|kuda\s*bank|kudabank|kuda)\b/i },
  { canonical: 'opay', regex: /\b(?:opay\s*digital|opayng|opay|paycom)\b/i },
  { canonical: 'palmpay', regex: /\b(?:palm\s*pay|palmpay)\b/i },
  { canonical: 'uba', regex: /\b(?:united\s+bank\s+for\s+africa|ubagroup|uba)\b/i },
  { canonical: 'firstbank', regex: /\b(?:first\s*bank|firstbank|firstmonie|fbn)\b/i },
  { canonical: 'stanbicibtc', regex: /\b(?:stanbic\s*ibtc|stanbicibtc|stanbic)\b/i },
  { canonical: 'moniepoint', regex: /\b(?:monie\s*point|moniepoint|teamapt)\b/i },
  { canonical: 'fidelitybank', regex: /\b(?:fidelity\s*bank|fidelitybank|fidelity)\b/i },
  { canonical: 'wema', regex: /\b(?:wema\s*bank|wema|alat)\b/i },
  { canonical: 'sterling', regex: /\b(?:sterling\s*bank|sterling)\b/i },
  { canonical: 'fcmb', regex: /\b(?:first\s+city\s+monument|fcmb)\b/i },
  { canonical: 'ecobank', regex: /\b(?:ecobank|eco\s*bank)\b/i },
  { canonical: 'unionbank', regex: /\b(?:union\s*bank|unionbank)\b/i },
  { canonical: 'polaris', regex: /\b(?:polaris\s*bank|polaris)\b/i },
  { canonical: 'providus', regex: /\b(?:providus\s*bank|providus)\b/i },
  { canonical: 'keystone', regex: /\b(?:keystone\s*bank|keystone)\b/i },
  { canonical: 'jaiz', regex: /\b(?:jaiz\s*bank|jaiz)\b/i },
  { canonical: 'taj', regex: /\b(?:taj\s*bank|tajbank)\b/i },
  { canonical: 'carbon', regex: /\bcarbon\b/i },
  { canonical: 'fairmoney', regex: /\b(?:fairmoney|fair\s*money)\b/i },
  { canonical: 'vbank', regex: /\b(?:vfd|vbank)\b/i },
  { canonical: 'piggyvest', regex: /\b(?:piggyvest|piggy\s*vest|piggybank|piggy\s*bank)\b/i },
  { canonical: 'cowrywise', regex: /\b(?:cowrywise|cowry\s*wise)\b/i },
  { canonical: 'owealth', regex: /\b(?:owealth|o\s*wealth|opay\s*wealth)\b/i },
  { canonical: 'bamboo', regex: /\bbamboo\b/i },
  { canonical: 'risevest', regex: /\b(?:risevest|rise\s*vest)\b/i },
  { canonical: 'trove', regex: /\btrove\b/i },
  { canonical: 'chaka', regex: /\bchaka\b/i }
];

const EXCLUDED_CATEGORIES = new Set<string>(['BANK_CHARGES', 'FEES_TAXES', 'DATA_AIRTIME']);

const EXCLUDED_NARRATION_PATTERNS: RegExp[] = [
  /(?:^|\b)(?:pos\s*(?:purchase|pur|txn|pmt|payment|web|terminal|withdrawal|wdl|agent)|pos\/|web\s+purchase)\b/i,
  /^pos[\s:/\-]/i,
  /\b(?:atm\s*(?:wdl|withdrawal|cash|txn|dispense)|cash\s*withdrawal|cwdr)\b/i,
  /^atm[\s:/\-]/i,
  /\b(?:airtime|data\s*bundle|mobile\s*data|vtu|recharge|mtn|airtel|glo|9mobile|spectranet|starlink)\b/i,
  /\b(?:stamp\s*duty|electronic\s*money\s*transfer\s*levy|emt\s*levy|emtl|sms\s*(?:alert\s*)?(?:fee|charge)|card\s*maintenance|account\s*maintenance|vat\s+on|transfer\s*(?:fee|charge)|nip\s*(?:fee|charge)|withdrawal\s*charge|pos\s*charge|bank\s*charge|commission)\b/i,
  /\b(?:salary|salaries|payroll|wages|paycheck|monthly\s*stipend|remuneration)\b/i
];

const TRANSFER_CONTEXT_REGEX =
  /\b(?:trf|transfer|xfer|nip|fip|inward|outward|interbank|instant\s*pay|fund(?:ing|ed)?|top[\s\-]*up|wallet|savings|autosave|safelock|flex|deposit|withdrawal|withdraw|payout|pay[\s\-]*out)\b/i;

const SAVINGS_DEPOSIT_REGEX =
  /\b(?:deposit|top[\s\-]*up|autosave|save|saving|savings|safelock|flex|wallet|funding|fund|transfer|credit)\b/i;

const SAVINGS_WITHDRAWAL_REGEX =
  /\b(?:withdrawal|withdraw|payout|pay[\s\-]*out|redemption|redeem|flex|wallet|transfer|debit)\b/i;

const PROVIDER_AND_BANKING_NOISE_WORDS = new Set([
  'to',
  'from',
  'via',
  'for',
  'on',
  'at',
  'in',
  'by',
  'my',
  'own',
  'self',
  'me',
  'myself',
  'internal',
  'account',
  'accounts',
  'acct',
  'bank',
  'banks',
  'wallet',
  'wallets',
  'savings',
  'save',
  'autosave',
  'safelock',
  'flex',
  'vault',
  'funding',
  'fund',
  'topup',
  'top',
  'up',
  'deposit',
  'withdrawal',
  'withdraw',
  'payout',
  'transfer',
  'trf',
  'xfer',
  'nip',
  'fip',
  'inward',
  'outward',
  'interbank',
  'instant',
  'pay',
  'payment',
  'mobile',
  'app',
  'web',
  'microfinance',
  'mfb',
  'limited',
  'ltd',
  'plc',
  'digital',
  'ng',
  'nigeria',
  'gtbank',
  'gtb',
  'guaranty',
  'trust',
  'gtworld',
  'gtco',
  'access',
  'accessbank',
  'diamond',
  'zenith',
  'zenithbank',
  'kuda',
  'kudabank',
  'opay',
  'opayng',
  'paycom',
  'palmpay',
  'palm',
  'uba',
  'ubagroup',
  'united',
  'africa',
  'firstbank',
  'first',
  'firstmonie',
  'fbn',
  'stanbic',
  'stanbicibtc',
  'ibtc',
  'moniepoint',
  'monie',
  'point',
  'teamapt',
  'fidelity',
  'fidelitybank',
  'wema',
  'alat',
  'sterling',
  'fcmb',
  'ecobank',
  'union',
  'unionbank',
  'polaris',
  'providus',
  'keystone',
  'jaiz',
  'taj',
  'tajbank',
  'carbon',
  'fairmoney',
  'vfd',
  'vbank',
  'piggyvest',
  'piggy',
  'vest',
  'piggybank',
  'cowrywise',
  'owealth',
  'bamboo',
  'risevest',
  'trove',
  'chaka',
  'naira',
  'ngn'
]);

const PLACEHOLDER_DISPLAY_NAMES = new Set([
  'guest',
  'guest explorer',
  'user',
  'wealth habits user',
  'personal wealth journal',
  'anonymous',
  'anonymous user'
]);

interface NormalizedTxContext {
  tx: TransactionEntity;
  amountKobo: number;
  provider: string;
  providerLabel: string;
  accountIdentifier: string | null;
  sessionId: string | null;
  transactionRef: string | null;
  narrationAccountRefs: string[];
  mentionedProviders: string[];
  calendarDay: string;
  hasTimeOfDay: boolean;
  explicitSelfTransfer: boolean;
  hasThirdPartyCounterparty: boolean;
}

interface CandidateMatchEvaluation {
  debitCtx: NormalizedTxContext;
  creditCtx: NormalizedTxContext;
  confidence: CrossAccountMatchConfidence;
  score: number;
  timeDiffMs: number;
  reason: string;
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeFullUserName(userDisplayName?: string | null): string | null {
  if (!userDisplayName || typeof userDisplayName !== 'string') return null;
  if (userDisplayName.includes('@')) return null;

  const normalized = normalizeText(userDisplayName);
  if (!normalized || PLACEHOLDER_DISPLAY_NAMES.has(normalized)) return null;

  const tokens = normalized.split(' ').filter(Boolean);
  const substantiveAlphabeticTokens = tokens.filter((t) => /^[a-z]{2,}$/.test(t));
  if (tokens.length < 2 || substantiveAlphabeticTokens.length < 2 || normalized.length < 5) {
    return null;
  }

  return normalized;
}

function matchUserCreatedRule(narration: string, userRules: CategoryRule[]): CategoryRule | null {
  if (!narration || !narration.trim() || userRules.length === 0) return null;
  const lower = narration.toLowerCase();
  const cleaned = cleanPatternText(narration);

  for (const rule of userRules) {
    if (
      lower.includes(rule.merchantPattern) ||
      (cleaned && cleaned.includes(rule.merchantPattern))
    ) {
      return rule;
    }
  }

  return null;
}

function isExcludedByNarrationOrCategory(tx: TransactionEntity): boolean {
  if (EXCLUDED_CATEGORIES.has(tx.category)) {
    return true;
  }
  const narration = tx.narration || '';
  return EXCLUDED_NARRATION_PATTERNS.some((pattern) => pattern.test(narration));
}

function extractMentionedProviders(narration: string): string[] {
  if (!narration || !narration.trim()) return [];
  const found: string[] = [];
  for (const entry of PROVIDER_NARRATION_PATTERNS) {
    if (entry.regex.test(narration)) {
      found.push(entry.canonical);
    }
  }
  return found;
}

function extractNarrationAccountReferences(narration: string): string[] {
  if (!narration || !narration.trim()) return [];
  const refs = new Set<string>();

  const extracted = extractIdentifiersFromText(narration);
  if (extracted.accountIdentifier) {
    refs.add(extracted.accountIdentifier);
  }

  // Also capture 10-digit NUBAN or masked account suffixes like 012****789 / ***6789
  const nubanOrMaskedMatches = narration.match(/\b(?:\d{10}|\d{3,4}[*xX]{2,}\d{3,4}|[*xX]{3,}\d{3,4})\b/g);
  if (nubanOrMaskedMatches) {
    for (const rawMatch of nubanOrMaskedMatches) {
      const normalized = normalizeAccountIdentifier(rawMatch);
      if (normalized) refs.add(normalized);
    }
  }

  return Array.from(refs);
}

function detectThirdPartyCounterparty(narration: string, normalizedFullUserName: string | null): boolean {
  if (!narration || !narration.trim()) return false;

  const isUserNameMatch = (cleanedSegment: string): boolean =>
    Boolean(
      normalizedFullUserName &&
        (cleanedSegment === normalizedFullUserName ||
          cleanedSegment.includes(normalizedFullUserName))
    );

  const clauseRegex =
    /\b(?:to|from|beneficiary|recipient|sender)\s*[:/\-]?\s*([a-z][a-z\s]{2,50}?)(?=\s*(?:[\/\-|,:]|\b(?:to|from|for|via|on|at|ref|ses|session|acct|account|with)\b|$))/gi;

  let match: RegExpExecArray | null;
  while ((match = clauseRegex.exec(narration)) !== null) {
    const rawSegment = match[1] || '';
    const cleanedSegment = normalizeText(rawSegment);
    if (!cleanedSegment || isUserNameMatch(cleanedSegment)) continue;

    const residualTokens = cleanedSegment
      .split(' ')
      .filter(
        (token) =>
          token.length >= 2 &&
          /^[a-z]+$/.test(token) &&
          !PROVIDER_AND_BANKING_NOISE_WORDS.has(token)
      );

    if (residualTokens.length >= 2 || (residualTokens.length === 1 && residualTokens[0].length >= 3)) {
      return true;
    }
  }

  // Also check slash/pipe/dash-delimited segments such as "NIP/CHINEDU OKAFOR/OPAY"
  const segments = narration.split(/[\/|]+|\s+-\s+/);
  for (const segment of segments) {
    const cleanedSegment = normalizeText(segment);
    if (!cleanedSegment || /^(?:for|via|ref|ses|session)\b/.test(cleanedSegment)) {
      continue;
    }
    if (isUserNameMatch(cleanedSegment)) {
      continue;
    }
    const residualTokens = cleanedSegment
      .split(' ')
      .filter(
        (token) =>
          token.length >= 2 &&
          /^[a-z]+$/.test(token) &&
          !PROVIDER_AND_BANKING_NOISE_WORDS.has(token)
      );

    if (residualTokens.length >= 2) {
      return true;
    }
  }

  return false;
}

function areDistinctAccounts(a: NormalizedTxContext, b: NormalizedTxContext): boolean {
  const hasDistinctRecognizedProviders =
    Boolean(a.provider) && Boolean(b.provider) && a.provider !== b.provider;

  if (hasDistinctRecognizedProviders) {
    return true;
  }

  const sameRecognizedProvider = Boolean(a.provider) && Boolean(b.provider) && a.provider === b.provider;
  const hasDistinctAccountIds =
    Boolean(a.accountIdentifier) &&
    Boolean(b.accountIdentifier) &&
    !areAccountIdentifiersCompatible(a.accountIdentifier, b.accountIdentifier);

  if (sameRecognizedProvider) {
    return hasDistinctAccountIds;
  }

  // If either provider is generic/unknown, only treat as distinct accounts if both carry distinct account IDs.
  return hasDistinctAccountIds;
}

function isWithinTransferTimeWindow(
  a: NormalizedTxContext,
  b: NormalizedTxContext,
  hasSessionMatch: boolean
): boolean {
  if (!Number.isFinite(a.tx.timestamp) || !Number.isFinite(b.tx.timestamp)) {
    return false;
  }

  const diffMs = Math.abs(a.tx.timestamp - b.tx.timestamp);

  if (hasSessionMatch) {
    return diffMs <= SESSION_MATCH_MAX_TIME_GAP_MS;
  }

  if (a.calendarDay !== 'unknown' && a.calendarDay === b.calendarDay) {
    if (a.hasTimeOfDay && b.hasTimeOfDay) {
      return diffMs <= SAME_DAY_MAX_TIME_GAP_MS;
    }
    return true;
  }

  if (a.hasTimeOfDay && b.hasTimeOfDay) {
    return diffMs <= CROSS_MIDNIGHT_MAX_TIME_GAP_MS;
  }

  return false;
}

function hasProviderContradiction(debitCtx: NormalizedTxContext, creditCtx: NormalizedTxContext): boolean {
  const debitOtherProviders = debitCtx.mentionedProviders.filter((p) => p !== debitCtx.provider);
  if (
    debitOtherProviders.length > 0 &&
    creditCtx.provider &&
    !debitOtherProviders.includes(creditCtx.provider)
  ) {
    return true;
  }

  const creditOtherProviders = creditCtx.mentionedProviders.filter((p) => p !== creditCtx.provider);
  if (
    creditOtherProviders.length > 0 &&
    debitCtx.provider &&
    !creditOtherProviders.includes(debitCtx.provider)
  ) {
    return true;
  }

  return false;
}

function narrationMentionsAccountId(ctx: NormalizedTxContext, targetAccountId: string | null): boolean {
  if (!targetAccountId) return false;
  return ctx.narrationAccountRefs.some((ref) =>
    areAccountIdentifiersCompatible(ref, targetAccountId)
  );
}

function getProviderDisplayLabel(tx: TransactionEntity, normalizedProvider: string): string {
  if (tx.bankName && tx.bankName.trim()) {
    return tx.bankName.trim();
  }
  return normalizedProvider || 'Account';
}

function evaluateCandidatePair(
  debitCtx: NormalizedTxContext,
  creditCtx: NormalizedTxContext
): CandidateMatchEvaluation | null {
  // 1. Exact amount match to the kobo
  if (debitCtx.amountKobo <= 0 || debitCtx.amountKobo !== creditCtx.amountKobo) {
    return null;
  }

  // 2. If both are already categorized as SELF_TRANSFER, nothing needs review/pairing
  if (
    debitCtx.tx.category === 'SELF_TRANSFER' &&
    creditCtx.tx.category === 'SELF_TRANSFER'
  ) {
    return null;
  }

  // 3. Must belong to distinct accounts or distinct recognised providers
  if (!areDistinctAccounts(debitCtx, creditCtx)) {
    return null;
  }

  // 4. Reject conflicting NIP session IDs immediately
  const hasConflictingSessionIds =
    Boolean(debitCtx.sessionId) &&
    Boolean(creditCtx.sessionId) &&
    debitCtx.sessionId !== creditCtx.sessionId;
  if (hasConflictingSessionIds) {
    return null;
  }

  const hasSessionMatch =
    Boolean(debitCtx.sessionId) &&
    Boolean(creditCtx.sessionId) &&
    debitCtx.sessionId === creditCtx.sessionId;

  // 5. Enforce matching date or narrow time window
  if (!isWithinTransferTimeWindow(debitCtx, creditCtx, hasSessionMatch)) {
    return null;
  }

  const timeDiffMs = Math.abs(debitCtx.tx.timestamp - creditCtx.tx.timestamp);

  // Evidence Type A: Matching NIP session IDs
  if (hasSessionMatch) {
    return {
      debitCtx,
      creditCtx,
      confidence: 'high',
      score: 100,
      timeDiffMs,
      reason: `Matching NIP session ID (${debitCtx.sessionId}) across ${debitCtx.providerLabel} and ${creditCtx.providerLabel}.`
    };
  }

  // Reject if a narration explicitly points to a different third-party provider
  if (hasProviderContradiction(debitCtx, creditCtx)) {
    return null;
  }

  const debitMentionsCreditProvider =
    Boolean(creditCtx.provider) && debitCtx.mentionedProviders.includes(creditCtx.provider);
  const creditMentionsDebitProvider =
    Boolean(debitCtx.provider) && creditCtx.mentionedProviders.includes(debitCtx.provider);

  const debitMentionsCreditAcct = narrationMentionsAccountId(debitCtx, creditCtx.accountIdentifier);
  const creditMentionsDebitAcct = narrationMentionsAccountId(creditCtx, debitCtx.accountIdentifier);

  // Evidence Type B: Explicit self-transfer wording on either side
  if (debitCtx.explicitSelfTransfer || creditCtx.explicitSelfTransfer) {
    const bothSelf = debitCtx.explicitSelfTransfer && creditCtx.explicitSelfTransfer;
    const crossReferenced =
      debitMentionsCreditProvider ||
      creditMentionsDebitProvider ||
      debitMentionsCreditAcct ||
      creditMentionsDebitAcct;

    if (bothSelf || crossReferenced) {
      return {
        debitCtx,
        creditCtx,
        confidence: 'high',
        score: 90,
        timeDiffMs,
        reason: `Explicit self-transfer wording corroborated across ${debitCtx.providerLabel} and ${creditCtx.providerLabel}.`
      };
    }

    const partnerHasTransferContext = debitCtx.explicitSelfTransfer
      ? TRANSFER_CONTEXT_REGEX.test(creditCtx.tx.narration) && !creditCtx.hasThirdPartyCounterparty
      : TRANSFER_CONTEXT_REGEX.test(debitCtx.tx.narration) && !debitCtx.hasThirdPartyCounterparty;

    if (partnerHasTransferContext) {
      return {
        debitCtx,
        creditCtx,
        confidence: 'medium',
        score: 75,
        timeDiffMs,
        reason: `Explicit self-transfer narration matched with ${creditCtx.providerLabel}/${debitCtx.providerLabel} transfer activity.`
      };
    }
  }

  // Evidence Type C: Recognised savings-platform deposit/withdrawal pairing
  const creditIsSavingsPlatform = SAVINGS_PLATFORM_PROVIDERS.has(creditCtx.provider);
  const debitIsSavingsPlatform = SAVINGS_PLATFORM_PROVIDERS.has(debitCtx.provider);

  if (creditIsSavingsPlatform && !debitCtx.hasThirdPartyCounterparty) {
    const debitSupportsSavings =
      debitMentionsCreditProvider || debitMentionsCreditAcct;
    const creditLooksLikeDeposit = SAVINGS_DEPOSIT_REGEX.test(creditCtx.tx.narration);

    if (debitSupportsSavings && creditLooksLikeDeposit) {
      return {
        debitCtx,
        creditCtx,
        confidence: 'high',
        score: 88,
        timeDiffMs,
        reason: `${debitCtx.providerLabel} transfer matched with ${creditCtx.providerLabel} deposit.`
      };
    }
  }

  if (debitIsSavingsPlatform && !creditCtx.hasThirdPartyCounterparty) {
    const creditSupportsSavings =
      creditMentionsDebitProvider || creditMentionsDebitAcct;
    const debitLooksLikeWithdrawal = SAVINGS_WITHDRAWAL_REGEX.test(debitCtx.tx.narration);

    if (creditSupportsSavings && debitLooksLikeWithdrawal) {
      return {
        debitCtx,
        creditCtx,
        confidence: 'high',
        score: 88,
        timeDiffMs,
        reason: `${debitCtx.providerLabel} withdrawal matched with ${creditCtx.providerLabel} credit.`
      };
    }
  }

  // Evidence Type D: Cross-narration account identifier or provider identification (without third-party person names)
  const debitHasTransferContext = TRANSFER_CONTEXT_REGEX.test(debitCtx.tx.narration);
  const creditHasTransferContext = TRANSFER_CONTEXT_REGEX.test(creditCtx.tx.narration);

  if (
    debitHasTransferContext &&
    creditHasTransferContext &&
    !debitCtx.hasThirdPartyCounterparty &&
    !creditCtx.hasThirdPartyCounterparty
  ) {
    if (debitMentionsCreditAcct || creditMentionsDebitAcct) {
      return {
        debitCtx,
        creditCtx,
        confidence: 'high',
        score: 85,
        timeDiffMs,
        reason: `Transfer narration references matching account identifier across ${debitCtx.providerLabel} and ${creditCtx.providerLabel}.`
      };
    }

    if (debitMentionsCreditProvider && creditMentionsDebitProvider) {
      return {
        debitCtx,
        creditCtx,
        confidence: 'high',
        score: 82,
        timeDiffMs,
        reason: `Mutual provider references across ${debitCtx.providerLabel} and ${creditCtx.providerLabel} with matching transfer details.`
      };
    }

    if (debitMentionsCreditProvider || creditMentionsDebitProvider) {
      return {
        debitCtx,
        creditCtx,
        confidence: 'medium',
        score: 70,
        timeDiffMs,
        reason: `Transfer narration identifies ${debitMentionsCreditProvider ? creditCtx.providerLabel : debitCtx.providerLabel} with matching amount and date.`
      };
    }
  }

  return null;
}

/**
 * Pure detection engine for Stage 2A cross-account internal transfer pairing.
 * Finds 1-to-1 candidate DEBIT/CREDIT transfer pairs across a user's distinct financial accounts
 * without mutating any transaction records or categories.
 */
export function findCrossAccountTransferPairs(
  transactions: TransactionEntity[],
  userDisplayName?: string | null
): CrossAccountTransferPair[] {
  if (!Array.isArray(transactions) || transactions.length < 2) {
    return [];
  }

  const normalizedFullUserName = normalizeFullUserName(userDisplayName);
  const customCategoryKeys = new Set(
    getCustomCategories().flatMap((cat) => [cat.key, cat.id])
  );
  const userCreatedRules = getLearnedRules()
    .filter(
      (rule) =>
        Boolean(rule.merchantPattern) &&
        (!rule.id.startsWith('default-') || rule.usageCount > 1)
    )
    .sort((a, b) => b.merchantPattern.length - a.merchantPattern.length);

  const eligibleDebits: NormalizedTxContext[] = [];
  const eligibleCredits: NormalizedTxContext[] = [];

  for (const tx of transactions) {
    if (!tx || typeof tx.id !== 'number') continue;
    if (tx.source === 'MANUAL') continue;
    if (tx.category.startsWith('CUSTOM_') || customCategoryKeys.has(tx.category)) continue;

    const matchedRule = matchUserCreatedRule(tx.narration, userCreatedRules);
    if (matchedRule && matchedRule.category !== 'SELF_TRANSFER') {
      continue;
    }

    if (isExcludedByNarrationOrCategory(tx)) {
      continue;
    }

    const amountKobo = getAmountKobo(tx.amount);
    if (amountKobo <= 0) continue;

    const extracted = extractIdentifiersFromText(tx.narration);
    const provider = normalizeProviderName(tx.bankName);
    const accountIdentifier =
      normalizeAccountIdentifier(tx.accountIdentifier) ??
      extractIdentifiersFromText(tx.bankName).accountIdentifier;
    const sessionId =
      normalizeUniqueId(tx.sessionId, 8) ?? extracted.sessionId;
    const transactionRef =
      normalizeUniqueId(tx.transactionRef, 6) ?? extracted.transactionRef;

    const ctx: NormalizedTxContext = {
      tx,
      amountKobo,
      provider,
      providerLabel: getProviderDisplayLabel(tx, provider),
      accountIdentifier,
      sessionId,
      transactionRef,
      narrationAccountRefs: extractNarrationAccountReferences(tx.narration),
      mentionedProviders: extractMentionedProviders(tx.narration),
      calendarDay: getCalendarDayKey(tx.timestamp),
      hasTimeOfDay: hasExplicitTimeOfDay(tx.timestamp),
      explicitSelfTransfer: isSelfTransferNarration(tx.narration, userDisplayName),
      hasThirdPartyCounterparty: detectThirdPartyCounterparty(tx.narration, normalizedFullUserName)
    };

    if (tx.type === 'DEBIT') {
      eligibleDebits.push(ctx);
    } else if (tx.type === 'CREDIT') {
      eligibleCredits.push(ctx);
    }
  }

  if (eligibleDebits.length === 0 || eligibleCredits.length === 0) {
    return [];
  }

  // Group credits by exact amount in kobo for fast lookup
  const creditsByKobo = new Map<number, NormalizedTxContext[]>();
  for (const creditCtx of eligibleCredits) {
    const bucket = creditsByKobo.get(creditCtx.amountKobo);
    if (bucket) {
      bucket.push(creditCtx);
    } else {
      creditsByKobo.set(creditCtx.amountKobo, [creditCtx]);
    }
  }

  const candidatePairs: CandidateMatchEvaluation[] = [];
  for (const debitCtx of eligibleDebits) {
    const sameAmountCredits = creditsByKobo.get(debitCtx.amountKobo);
    if (!sameAmountCredits) continue;

    for (const creditCtx of sameAmountCredits) {
      if (debitCtx.tx.id === creditCtx.tx.id) continue;
      const evaluation = evaluateCandidatePair(debitCtx, creditCtx);
      if (evaluation) {
        candidatePairs.push(evaluation);
      }
    }
  }

  // Deterministic ranking: highest evidence score first, then smallest timestamp delta, then IDs
  candidatePairs.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.timeDiffMs !== b.timeDiffMs) return a.timeDiffMs - b.timeDiffMs;
    if (a.debitCtx.tx.id !== b.debitCtx.tx.id) return a.debitCtx.tx.id - b.debitCtx.tx.id;
    return a.creditCtx.tx.id - b.creditCtx.tx.id;
  });

  const usedDebitIds = new Set<number>();
  const usedCreditIds = new Set<number>();
  const usedTxIds = new Set<number>();
  const selectedPairs: CrossAccountTransferPair[] = [];

  for (const candidate of candidatePairs) {
    const debitId = candidate.debitCtx.tx.id;
    const creditId = candidate.creditCtx.tx.id;

    if (
      usedDebitIds.has(debitId) ||
      usedCreditIds.has(creditId) ||
      usedTxIds.has(debitId) ||
      usedTxIds.has(creditId)
    ) {
      continue;
    }

    usedDebitIds.add(debitId);
    usedCreditIds.add(creditId);
    usedTxIds.add(debitId);
    usedTxIds.add(creditId);

    selectedPairs.push({
      debitTransactionId: debitId,
      creditTransactionId: creditId,
      debitTransaction: candidate.debitCtx.tx,
      creditTransaction: candidate.creditCtx.tx,
      confidence: candidate.confidence,
      reason: candidate.reason,
      debitCategory: candidate.debitCtx.tx.category,
      creditCategory: candidate.creditCtx.tx.category
    });
  }

  return selectedPairs;
}
