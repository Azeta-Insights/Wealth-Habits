import { CategoryKey, TRANSACTION_CATEGORIES, TransactionEntity } from '../types';
import { matchLearnedCategory } from './categoryRules';
import { matchCustomCategory } from './customCategories';
import {
  buildTransactionFingerprint,
  extractIdentifiersFromText
} from './duplicateDetection';

export interface BankSenderRule {
  bankName: string;
  senderPatterns: string[];
}

export const BANK_RULES: BankSenderRule[] = [
  { bankName: 'GTBank', senderPatterns: ['gtbank', 'gtb', '014264', 'gtworld', 'guaranty trust', 'gtco'] },
  { bankName: 'Access Bank', senderPatterns: ['access bank', 'accessbank', 'diamond bank', 'access'] },
  { bankName: 'Zenith Bank', senderPatterns: ['zenith bank', 'zenithbank', 'zenith direct', 'zenith'] },
  { bankName: 'Kuda', senderPatterns: ['kuda microfinance', 'kuda bank', 'kudabank', 'kuda'] },
  { bankName: 'OPay', senderPatterns: ['opay digital', 'opayng', 'opay', 'paycom'] },
  { bankName: 'PalmPay', senderPatterns: ['palmpay', 'palm pay'] },
  { bankName: 'UBA', senderPatterns: ['united bank for africa', 'ubagroup', 'uba'] },
  { bankName: 'First Bank', senderPatterns: ['first bank', 'firstbank', 'firstmonie', 'first bank of nigeria'] },
  { bankName: 'Stanbic IBTC', senderPatterns: ['stanbic ibtc', 'stanbicibtc', 'stanbic'] },
  { bankName: 'Moniepoint', senderPatterns: ['moniepoint', 'monie point', 'teamapt'] },
  { bankName: 'Fidelity Bank', senderPatterns: ['fidelity bank', 'fidelitybank', 'fidelity'] },
  { bankName: 'FCMB', senderPatterns: ['first city monument', 'fcmb'] },
  { bankName: 'Sterling Bank', senderPatterns: ['sterling bank', 'sterlingbank', 'sterling'] },
  { bankName: 'Wema Bank', senderPatterns: ['wema bank', 'wemabank', 'alat by wema', 'wema', 'alat'] },
  { bankName: 'Union Bank', senderPatterns: ['union bank', 'unionbank'] },
  { bankName: 'Polaris Bank', senderPatterns: ['polaris bank', 'polarisbank', 'polaris'] },
  { bankName: 'Providus Bank', senderPatterns: ['providus bank', 'providusbank', 'providus'] },
  { bankName: 'Keystone Bank', senderPatterns: ['keystone bank', 'keystonebank', 'keystone'] },
  { bankName: 'Jaiz Bank', senderPatterns: ['jaiz bank', 'jaizbank', 'jaiz'] },
  { bankName: 'TAJBank', senderPatterns: ['taj bank', 'tajbank'] },
  { bankName: 'Pocket by PiggyVest', senderPatterns: ['pocket by piggyvest', 'pocketapp', 'pocket app'] },
  { bankName: 'PiggyVest', senderPatterns: ['piggyvest', 'piggy vest', 'piggybank'] }
];

const EXTRA_SELF_TRANSFER_PROVIDERS = [
  'wema', 'alat', 'sterling', 'fcmb', 'ecobank', 'union bank', 'polaris',
  'providus', 'keystone', 'jaiz', 'taj', 'carbon', 'fairmoney', 'vbank',
  'piggyvest', 'piggy vest', 'cowrywise', 'owealth', 'bamboo', 'risevest',
  'trove', 'chaka'
];

const OWN_ACCOUNT_NOUNS = [
  'account', 'acct', 'a c', 'bank', 'wallet', 'savings', 'save', 'vault'
];

const PLACEHOLDER_DISPLAY_NAMES = new Set([
  'guest',
  'guest explorer',
  'user',
  'wealth habits user',
  'personal wealth journal',
  'anonymous',
  'anonymous user'
]);

const EXPLICIT_TRANSFER_WORDING_REGEX =
  /\b(?:trf|transfer|xfer|nip|fip|inward|outward|interbank|instant\s*pay)\b/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeClassificationText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeFullDisplayName(userName?: string | null): string | null {
  if (!userName || typeof userName !== 'string') return null;
  if (userName.includes('@')) return null;

  const normalized = normalizeClassificationText(userName);
  if (!normalized || PLACEHOLDER_DISPLAY_NAMES.has(normalized)) return null;

  const tokens = normalized.split(' ').filter(Boolean);
  const substantiveAlphabeticTokens = tokens.filter((t) => /^[a-z]{2,}$/.test(t));
  if (tokens.length < 2 || substantiveAlphabeticTokens.length < 2 || normalized.length < 5) {
    return null;
  }

  return normalized;
}

function buildOwnAccountProviderPattern(): string {
  const providerTerms = new Set<string>([
    ...OWN_ACCOUNT_NOUNS,
    ...EXTRA_SELF_TRANSFER_PROVIDERS
  ]);

  for (const rule of BANK_RULES) {
    const normalizedBankName = normalizeClassificationText(rule.bankName);
    if (normalizedBankName) providerTerms.add(normalizedBankName);
    for (const pattern of rule.senderPatterns) {
      const normalizedPattern = normalizeClassificationText(pattern);
      if (normalizedPattern && !/^\d+$/.test(normalizedPattern)) {
        providerTerms.add(normalizedPattern);
      }
    }
  }

  return Array.from(providerTerms)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
}

const OWN_ACCOUNT_TARGET_PATTERN = buildOwnAccountProviderPattern();
const MY_ACCOUNT_OR_PROVIDER_REGEX = new RegExp(
  `\\b(?:to|from|into|in|on|via)\\s+(?:my\\s+own|my)\\s+(?:${OWN_ACCOUNT_TARGET_PATTERN})\\b`
);

export function isSelfTransferNarration(narration: string, userName?: string | null): boolean {
  if (!narration || !narration.trim()) return false;

  const lower = narration.toLowerCase();
  const normalized = normalizeClassificationText(narration);
  if (!normalized) return false;

  const selfTransferKeywords = TRANSACTION_CATEGORIES.SELF_TRANSFER?.keywords || [];
  for (const keyword of selfTransferKeywords) {
    const normalizedKeyword = normalizeClassificationText(keyword);
    if (
      keyword &&
      (lower.includes(keyword.toLowerCase()) ||
        (normalizedKeyword && normalized.includes(normalizedKeyword)))
    ) {
      return true;
    }
  }

  if (
    /\b(?:self\s+(?:trf|transfer|xfer|funding|deposit|withdrawal)|(?:trf|transfer|xfer)\s+(?:to|from)\s+self)\b/.test(
      normalized
    ) ||
    /\b(?:internal|inter\s*account)\s+(?:trf|transfer|xfer|funding|movement)\b/.test(normalized) ||
    /\bown\s+(?:bank\s+|savings\s+|wallet\s+)?(?:account|acct|trf|transfer|xfer)\b/.test(normalized) ||
    /\b(?:to|from|into|between)\s+(?:my\s+)?own\s+(?:[a-z0-9]+\s+){0,2}(?:account|acct|bank|wallet|savings)\b/.test(
      normalized
    ) ||
    /\bbetween\s+(?:my\s+)?accounts\b/.test(normalized) ||
    MY_ACCOUNT_OR_PROVIDER_REGEX.test(normalized)
  ) {
    return true;
  }

  // Match complete normalized user display name only together with explicit transfer wording
  const normalizedFullName = normalizeFullDisplayName(userName);
  if (normalizedFullName && EXPLICIT_TRANSFER_WORDING_REGEX.test(normalized)) {
    const fullNameRegex = new RegExp(`(?:^|\\s)${escapeRegExp(normalizedFullName)}(?:\\s|$)`);
    if (fullNameRegex.test(normalized)) {
      return true;
    }
  }

  return false;
}

/**
 * 5-Priority Hierarchical Matching:
 * 1. User-learned custom rules (matchLearnedCategory)
 * 2. Custom user-created categories (matchCustomCategory)
 * 3. Internal / Self Transfer detection (checked before generic categories like SAVINGS_INVEST)
 * 4. Expanded Nigerian category keyword lists
 * 5. Fallback: Default to 'OTHER'
 */
export function matchCategoryFromNarration(narration: string, userName?: string | null): CategoryKey {
  if (!narration || !narration.trim()) return 'OTHER';

  // 1. First Priority: Check user-learned merchant patterns
  const learnedMatch = matchLearnedCategory(narration);
  if (learnedMatch) {
    return learnedMatch;
  }

  // 2. Second Priority: Check custom user-created categories
  const customCat = matchCustomCategory(narration);
  if (customCat) {
    return customCat as CategoryKey;
  }

  // 3. Third Priority: Check SELF_TRANSFER before generic categories (e.g. SAVINGS_INVEST)
  if (isSelfTransferNarration(narration, userName)) {
    return 'SELF_TRANSFER';
  }

  const lower = narration.toLowerCase();

  // 4. Fourth Priority: Check remaining Nigerian category keywords
  for (const [key, category] of Object.entries(TRANSACTION_CATEGORIES)) {
    if (key === 'OTHER' || key === 'SELF_TRANSFER') continue;
    for (const keyword of category.keywords) {
      if (keyword && lower.includes(keyword.toLowerCase())) {
        return key as CategoryKey;
      }
    }
  }

  // 5. Fallback: Default to OTHER only if no match is found
  return 'OTHER';
}

export function identifyBankName(sender?: string | null, body?: string | null): string {
  const s = (sender || '').toLowerCase();
  const b = (body || '').toLowerCase();

  for (const rule of BANK_RULES) {
    for (const pattern of rule.senderPatterns) {
      if (s.includes(pattern) || b.includes(pattern)) {
        return rule.bankName;
      }
    }
  }
  return 'Bank Alert';
}

export function isDebitAlert(lower: string): boolean {
  const debitKeywords = [
    'debited', 'debit', 'dr:', 'dr.', 'dr ', 'txn:dr', 'txn: dr', 'txn:debit', 'withdrawal',
    'sent to', 'paid to', 'transferred to', 'transfer to', 'purchased',
    'pos purchase', 'web purchase', 'you just spent', 'you sent', 'tx:dr',
    'outward', 'withdrawn', 'atm wdl', 'pos:'
  ];
  return debitKeywords.some(k => lower.includes(k));
}

export function isCreditAlert(lower: string): boolean {
  const creditKeywords = [
    'credited', 'credit', 'cr:', 'cr.', 'cr ', 'txn:cr', 'txn: cr', 'txn:credit', 'deposit',
    'received from', 'received', 'acct credited', 'reversal credit',
    'refund', 'inward transfer', 'inward', 'tx:cr', 'bills to', 'acct was credited'
  ];
  return creditKeywords.some(k => lower.includes(k));
}

export function extractAmount(text: string): number | null {
  const patterns = [
    // Amt:NGN 50,000.00 or Amt: 50,000.00 or Amount: NGN50000
    /(?:Amt|Amount|value|val)\s*[:=\-]?\s*(?:NGN|₦|N)?\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i,
    // NGN 50,000.00 or ₦50,000.00
    /(?:NGN|₦)\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i,
    // debited with / credited with
    /(?:debited|credited|spent|sent|received|paid)\s*(?:with|for|of)?\s*(?:NGN|₦|N)?\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i,
    // Numbers with commas and decimals like 50,000.00
    /([0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]{2}))/,
    // Plain NGN / ₦ followed by digits
    /(?:NGN|₦)\s*([0-9]+(?:\.[0-9]{1,2})?)/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const rawNumber = match[1].replace(/,/g, '').trim();
      const parsed = parseFloat(rawNumber);
      if (!isNaN(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

export function extractDateFromAlert(text: string): number {
  // Common Nigerian bank date patterns:
  // Date:12-08-2026 13:40 or Date: 12/08/2026 or 12-Aug-2026
  const datePatterns = [
    /(?:Date|Time|On)\s*[:=\-]?\s*([0-3]?[0-9][\/\-\.](?:[0-1]?[0-9]|[A-Za-z]{3})[\/\-\.](?:20[2-3][0-9]|[0-9]{2}))(?:\s+([0-2]?[0-9]:[0-5][0-9](?::[0-5][0-9])?))?/i,
    /([0-3]?[0-9][\/\-\.](?:[0-1]?[0-9]|[A-Za-z]{3})[\/\-\.](?:20[2-3][0-9]|[0-9]{2}))/
  ];

  for (const pattern of datePatterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const rawDateStr = match[1];
      const timeStr = match[2] || '';
      const parts = rawDateStr.split(/[\/\-\.]/);
      if (parts.length === 3) {
        const day = parseInt(parts[0], 10);
        const month = parts[1];
        let year = parseInt(parts[2], 10);
        if (year < 100) year += 2000;

        const months: Record<string, number> = {
          jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
          jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
        };

        let monthNum = 0;
        if (isNaN(Number(month))) {
          monthNum = months[month.toLowerCase().substring(0, 3)] ?? 0;
        } else {
          monthNum = Math.max(0, parseInt(month, 10) - 1);
        }

        let hours = 0;
        let mins = 0;
        let secs = 0;
        if (timeStr) {
          const timeParts = timeStr.split(':');
          hours = parseInt(timeParts[0], 10) || 0;
          mins = parseInt(timeParts[1], 10) || 0;
          secs = parseInt(timeParts[2], 10) || 0;
        }

        const d = new Date(year, monthNum, day, hours, mins, secs, 0);
        if (!isNaN(d.getTime())) {
          return d.getTime();
        }
      }
    }
  }

  // Fallback to local calendar midnight today when no date/time is present in the alert
  // so undated alerts are not treated as having an exact minute-level bank timestamp
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
}

export function extractNarration(text: string, isDebit: boolean): string {
  const lines = text.split('\n');
  const prefixes = [
    'des:', 'desc:', 'desc -', 'description:', 'narration:', 'narr:',
    'details:', 'remarks:', 'info:', 'to:', 'from:', 'ref:'
  ];

  for (const line of lines) {
    const l = line.trim();
    const lower = l.toLowerCase();
    const matchedPrefix = prefixes.find(p => lower.startsWith(p));
    if (matchedPrefix) {
      const cleaned = l.substring(matchedPrefix.length).trim();
      if (cleaned.length > 0) {
        return sanitizeNarration(cleaned);
      }
    }
  }

  // Regex match
  const regex = /(?:desc|des|narration|details|narr|to|at|paid to|for)\s*[:\-]?\s*([A-Za-z0-9\s/_\-]+?)(?:\s+on|\.|\sat|\sBal|Date:|Bal:|\n|$)/i;
  const match = text.match(regex);
  if (match && match[1]) {
    const found = match[1].trim();
    if (found.length > 2 && found.toLowerCase() !== 'acct') {
      return sanitizeNarration(found);
    }
  }

  // Push notifications format: "You just spent ₦2,500 on Chowdeck."
  const spentOn = /(?:spent\s+(?:NGN|₦|N)?\s*[0-9,.]+\s+on|paid\s+(?:NGN|₦|N)?\s*[0-9,.]+\s+to|from\s+[A-Za-z0-9\s]+\s+for)\s+([A-Za-z0-9\s]+)/i;
  const spentMatch = text.match(spentOn);
  if (spentMatch && spentMatch[1]) {
    const merchant = spentMatch[1].trim();
    if (merchant.length > 0) {
      return sanitizeNarration(merchant);
    }
  }

  return isDebit ? 'Debit Transaction' : 'Credit Received';
}

export function sanitizeNarration(raw: string): string {
  let clean = raw
    .replace(/Date:.*/i, '')
    .replace(/Bal:.*/i, '')
    .replace(/Avail.*/i, '')
    .replace(/Ref:.*/i, '')
    .trim();
  if (clean.length > 50) {
    clean = clean.substring(0, 50).trim();
  }
  return clean.length > 0 ? clean : 'Bank Transaction';
}

export function generateSimpleHash(
  bankName: string,
  amount: number,
  type: string,
  timestamp: number,
  narration: string
): string {
  const timeBucket = Math.floor(timestamp / (1000 * 60 * 60));
  return `${bankName}-${amount}-${type}-${timeBucket}-${narration}`.toLowerCase().replace(/\s+/g, '-');
}

export function parseSmsText(
  body: string,
  sender?: string,
  timestamp?: number,
  userName?: string | null
): Omit<TransactionEntity, 'id'> | null {
  if (!body || !body.trim()) return null;
  const lowerBody = body.toLowerCase();

  const debit = isDebitAlert(lowerBody);
  const credit = isCreditAlert(lowerBody);
  if (!debit && !credit) return null;

  const type = debit ? 'DEBIT' : 'CREDIT';
  const amount = extractAmount(body);
  if (!amount || amount <= 0) return null;

  const resolvedTimestamp = timestamp || extractDateFromAlert(body);
  const bankName = identifyBankName(sender, body);
  const narration = extractNarration(body, debit);
  const { transactionRef, sessionId, accountIdentifier } = extractIdentifiersFromText(body);
  let category = matchCategoryFromNarration(narration, userName);
  if (category === 'OTHER') {
    category = matchCategoryFromNarration(body, userName);
  }

  const candidate: Omit<TransactionEntity, 'id'> = {
    amount,
    type,
    category,
    narration,
    bankName,
    source: 'SMS',
    timestamp: resolvedTimestamp,
    transactionRef,
    sessionId,
    accountIdentifier
  };

  candidate.deduplicationHash =
    buildTransactionFingerprint(candidate) ||
    generateSimpleHash(bankName, amount, type, resolvedTimestamp, narration);

  return candidate;
}

export function parseBatchAlerts(
  text: string,
  userName?: string | null
): Array<Omit<TransactionEntity, 'id'>> {
  if (!text || !text.trim()) return [];
  // Split by multiple newlines or common delimiter separators
  const blocks = text.split(/(?:\r?\n\s*\r?\n|---|\*{3,})/);
  const results: Array<Omit<TransactionEntity, 'id'>> = [];

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const parsed = parseSmsText(trimmed, undefined, undefined, userName);
    if (parsed) {
      results.push(parsed);
    }
  }

  return results;
}
