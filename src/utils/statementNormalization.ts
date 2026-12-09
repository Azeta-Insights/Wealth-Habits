import {
  CategoryKey,
  StatementImportStage,
  StatementParseResult,
  TransactionEntity,
  TransactionType
} from '../types';
import { generateSimpleHash, matchCategoryFromNarration } from './smsParser';
import {
  buildTransactionFingerprint,
  extractIdentifiersFromText,
  isMeaningfulNarration,
  normalizeAccountIdentifier,
  normalizeNarration,
  normalizeProviderName,
  normalizeUniqueId,
  parseStatementTimestamp
} from './duplicateDetection';

export class StatementImportError extends Error {
  public readonly stage: StatementImportStage;
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly status?: number;
  public readonly requestId?: string;
  public readonly errorCategory?: string;

  constructor(
    message: string,
    options: {
      stage: StatementImportStage;
      code: string;
      retryable?: boolean;
      status?: number;
      requestId?: string;
      errorCategory?: string;
    }
  ) {
    super(message);
    this.name = 'StatementImportError';
    this.stage = options.stage;
    this.code = options.code;
    this.retryable = Boolean(options.retryable);
    this.status = options.status;
    this.requestId = options.requestId;
    this.errorCategory = options.errorCategory;
  }
}

export function isStatementImportError(err: unknown): err is StatementImportError {
  return (
    err instanceof StatementImportError ||
    (Boolean(err) &&
      typeof err === 'object' &&
      (err as { name?: string }).name === 'StatementImportError' &&
      typeof (err as { stage?: unknown }).stage === 'string')
  );
}

export function getStatementStageLabel(stage: StatementImportStage): string {
  switch (stage) {
    case 'file_validation':
      return 'File validation';
    case 'extraction':
      return 'Statement extraction';
    case 'ocr':
      return 'Document OCR';
    case 'ai_parsing':
      return 'AI statement parsing';
    case 'normalization':
      return 'Transaction normalization';
    case 'transaction_validation':
      return 'Transaction validation';
  }
}

export interface ParsedMonetaryAmount {
  /** Always non-negative numeric amount */
  value: number;
  /** -1 if negative or parenthesized, 1 if explicitly positive or unsigned > 0, 0 if zero */
  sign: -1 | 0 | 1;
  /** Explicit direction derived from sign, parentheses, or DR/CR marker (null if unsigned & unmarked) */
  explicitType: TransactionType | null;
  /** Detected ISO currency code if embedded in the cell */
  currency: string | null;
}

const EMPTY_VALUE_PLACEHOLDERS = new Set([
  '',
  '-',
  '--',
  '---',
  '—',
  '–',
  'n/a',
  'na',
  'nil',
  'none',
  'null',
  '.'
]);

const CURRENCY_CODE_MAP: Array<{ code: string; regex: RegExp }> = [
  { code: 'NGN', regex: /₦|\bNGN\b|\bNAIRA\b/i },
  { code: 'GBP', regex: /\bGBP\b|£/i },
  { code: 'EUR', regex: /\bEUR\b|€/i },
  { code: 'CAD', regex: /\bCAD\b|CA\$|C\$/i },
  { code: 'AUD', regex: /\bAUD\b|A\$/i },
  { code: 'USD', regex: /\bUSD\b|US\$|\$/i },
  { code: 'GHS', regex: /\bGHS\b|₵/i },
  { code: 'KES', regex: /\bKES\b|\bKSH\b/i },
  { code: 'ZAR', regex: /\bZAR\b/i }
];

const SUPPORTED_CURRENCY_CODES = new Set(['NGN', 'USD', 'GBP', 'EUR', 'CAD', 'AUD', 'GHS', 'KES', 'ZAR']);

export function normalizeCurrencyCode(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  if (SUPPORTED_CURRENCY_CODES.has(trimmed)) return trimmed;
  if (trimmed === '₦' || trimmed === 'NAIRA') return 'NGN';
  if (trimmed === '$' || trimmed === 'US$') return 'USD';
  if (trimmed === '£') return 'GBP';
  if (trimmed === '€') return 'EUR';
  if (trimmed === '₵') return 'GHS';
  if (trimmed === 'KSH') return 'KES';
  return null;
}

export function isForeignCurrency(currency?: string | null): boolean {
  const code = normalizeCurrencyCode(currency);
  return Boolean(code && code !== 'NGN');
}

const CURRENCY_SYMBOL_MAP: Record<string, string> = {
  NGN: '₦',
  USD: '$',
  GBP: '£',
  EUR: '€',
  CAD: 'CA$',
  AUD: 'A$',
  GHS: '₵',
  KES: 'KSh ',
  ZAR: 'R'
};

/**
 * Format a monetary value using the statement's actual currency symbol (never displaying ₦
 * for USD/GBP/EUR statements) and preserving 2 decimal places when fractional kobo/cents exist.
 */
export function formatStatementAmount(amount: number, currency?: string | null): string {
  const safeAmount = Number.isFinite(amount) ? Math.abs(amount) : 0;
  const code = normalizeCurrencyCode(currency) || 'NGN';
  const symbol = CURRENCY_SYMBOL_MAP[code] || `${code} `;
  const hasFraction = Math.round(safeAmount * 100) % 100 !== 0;
  const formatted = safeAmount.toLocaleString('en-US', {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0
  });
  return `${symbol}${formatted}`;
}

/**
 * Parse a monetary value from diverse Nigerian and international bank statement conventions:
 * - Numeric primitives (preserving negative/positive sign)
 * - Currency prefixes/suffixes (₦, NGN, N, $, USD, £, GBP, €, EUR, CAD, GHS, KES, ZAR)
 * - Accounting parentheses: (4,500.00) -> DEBIT
 * - Explicit +/- signs: -2,500.00 -> DEBIT, +50,000.00 -> CREDIT
 * - Trailing/leading DR/CR markers: 4,500.00 DR, 50,000.00 CR
 * - English thousands/decimal (1,250,000.50) and European format (1.250,50 or 45,50)
 * Rejects dates, timestamps, long reference/account IDs, and placeholder dashes.
 */
export function parseMonetaryAmount(raw: unknown): ParsedMonetaryAmount | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    if (Math.abs(raw) >= 1_000_000_000_000) return null;
    if (raw === 0) {
      return { value: 0, sign: 0, explicitType: null, currency: null };
    }
    return {
      value: Math.round(Math.abs(raw) * 100) / 100,
      sign: raw < 0 ? -1 : 1,
      explicitType: raw < 0 ? 'DEBIT' : null,
      currency: null
    };
  }

  let text = String(raw).replace(/\u00A0/g, ' ').trim();
  if (!text) return null;
  if (EMPTY_VALUE_PLACEHOLDERS.has(text.toLowerCase())) return null;

  // Reject dates, timestamps, or slash/colon-separated identifiers immediately
  if (/[/:]/.test(text)) return null;

  let currency: string | null = null;
  for (const entry of CURRENCY_CODE_MAP) {
    if (entry.regex.test(text)) {
      currency = entry.code;
      break;
    }
  }

  let explicitType: TransactionType | null = null;
  let isNegative = false;
  let isExplicitPositive = false;

  // Accounting parentheses: (4,500.00) or (₦4,500.00)
  const parenMatch = /^\(\s*(.+?)\s*\)$/.exec(text);
  if (parenMatch) {
    isNegative = true;
    explicitType = 'DEBIT';
    text = parenMatch[1].trim();
  }

  // Leading or trailing DR / CR / DEBIT / CREDIT markers
  const trailingDrCr = /\s+(DR|CR|DEBIT|CREDIT)\.?$/i.exec(text);
  if (trailingDrCr) {
    const marker = trailingDrCr[1].toUpperCase();
    explicitType = marker === 'CR' || marker === 'CREDIT' ? 'CREDIT' : 'DEBIT';
    text = text.slice(0, trailingDrCr.index).trim();
  } else {
    const leadingDrCr = /^(DR|CR|DEBIT|CREDIT)\.?\s+/i.exec(text);
    if (leadingDrCr) {
      const marker = leadingDrCr[1].toUpperCase();
      explicitType = marker === 'CR' || marker === 'CREDIT' ? 'CREDIT' : 'DEBIT';
      text = text.slice(leadingDrCr[0].length).trim();
    }
  }

  // Strip currency codes/symbols (including leading N before digits, e.g., N4,500.00)
  text = text
    .replace(/^(?:NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR|KSH|NAIRA|US\$|CA\$|C\$|A\$|[₦$£€₵])\s*/i, '')
    .replace(/\s*(?:NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR|KSH|NAIRA|[₦$£€₵])$/i, '')
    .trim();

  // Leading sign (+/- or Unicode minus)
  if (/^[-−]/.test(text)) {
    isNegative = true;
    if (!explicitType) explicitType = 'DEBIT';
    text = text.slice(1).trim();
  } else if (/^\+/.test(text)) {
    isExplicitPositive = true;
    if (!explicitType) explicitType = 'CREDIT';
    text = text.slice(1).trim();
  }

  // Strip currency again if sign came before currency (e.g., "-₦2,500.00", "+$150.00", "-N4,500.00")
  if (!currency) {
    for (const entry of CURRENCY_CODE_MAP) {
      if (entry.regex.test(text)) {
        currency = entry.code;
        break;
      }
    }
  }
  text = text
    .replace(/^(?:NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR|KSH|NAIRA|US\$|CA\$|C\$|A\$|[₦$£€₵])\s*/i, '')
    .replace(/^N(?=\s*\d)/i, () => {
      if (!currency) currency = 'NGN';
      return '';
    })
    .trim();

  // Trailing minus sign (e.g., "4,500.00-")
  if (text.endsWith('-') || text.endsWith('−')) {
    isNegative = true;
    if (!explicitType) explicitType = 'DEBIT';
    text = text.slice(0, -1).trim();
  }

  // Remove internal spaces used as thousands separators (e.g., "1 250,50" or "4 500.00")
  if (/^\d{1,3}(?:\s\d{3})+(?:[.,]\d{1,2})?$/.test(text)) {
    text = text.replace(/\s+/g, '');
  }

  // Reject anything that still has letters or stray symbols
  if (!/^\d[\d.,]*$/.test(text)) return null;

  // Normalize European vs English decimal/thousands separators
  let normalizedNumeric: string;
  const hasComma = text.includes(',');
  const hasDot = text.includes('.');

  if (hasComma && hasDot) {
    const lastComma = text.lastIndexOf(',');
    const lastDot = text.lastIndexOf('.');
    if (lastComma > lastDot) {
      // European: 1.250,50
      if (!/^\d{1,3}(?:\.\d{3})*,\d{1,2}$/.test(text)) return null;
      normalizedNumeric = text.replace(/\./g, '').replace(',', '.');
    } else {
      // English: 1,250.50
      if (!/^\d{1,3}(?:,\d{3})*\.\d{1,2}$/.test(text)) return null;
      normalizedNumeric = text.replace(/,/g, '');
    }
  } else if (hasComma) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(text)) {
      // English integer thousands: 4,500 or 1,250,000
      normalizedNumeric = text.replace(/,/g, '');
    } else if (/^\d+,\d{1,2}$/.test(text)) {
      // European decimal comma: 45,50 or 1250,75
      normalizedNumeric = text.replace(',', '.');
    } else {
      return null;
    }
  } else if (hasDot) {
    if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(text)) {
      // European integer thousands with multiple dots: 1.250.000
      normalizedNumeric = text.replace(/\./g, '');
    } else if (/^\d+\.\d{1,2}$/.test(text)) {
      normalizedNumeric = text;
    } else {
      return null;
    }
  } else {
    // Plain integer digits: reject 10+ digit account/phone numbers unless explicitly currency-prefixed
    if (text.length >= 10 && !currency && !isNegative && !isExplicitPositive && !explicitType) {
      return null;
    }
    normalizedNumeric = text;
  }

  const parsed = Number.parseFloat(normalizedNumeric);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 1_000_000_000_000) return null;

  if (parsed === 0) {
    return { value: 0, sign: 0, explicitType: null, currency };
  }

  const rounded = Math.round(parsed * 100) / 100;
  return {
    value: rounded,
    sign: isNegative ? -1 : 1,
    explicitType: explicitType ?? (isNegative ? 'DEBIT' : isExplicitPositive ? 'CREDIT' : null),
    currency
  };
}

/**
 * Detect statement currency from header metadata or explicit column symbols.
 * Defaults to 'NGN' for Wealth Habits compatibility when no foreign currency is declared.
 */
export function detectCurrencyFromText(text: string): string {
  if (!text || !text.trim()) return 'NGN';

  const explicitDecl =
    /(?:account\s*)?(?:currency|ccy)\s*[:=\-]?\s*(NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR)\b/i.exec(text) ||
    /(?:debit|credit|amount|balance)\s*\(\s*(NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR|₦|\$|£|€)\s*\)/i.exec(text);
  if (explicitDecl?.[1]) {
    const code = normalizeCurrencyCode(explicitDecl[1]);
    if (code) return code;
  }

  if (/₦|\bNGN\b|\bNAIRA\b/i.test(text)) return 'NGN';
  if (/\bGBP\b|£/i.test(text)) return 'GBP';
  if (/\bEUR\b|€/i.test(text)) return 'EUR';
  if (/\bCAD\b|CA\$|C\$/i.test(text)) return 'CAD';
  if (/\bAUD\b|A\$/i.test(text)) return 'AUD';
  if (/\bUSD\b|US\$|\$\s*\d/i.test(text)) return 'USD';
  if (/\bGHS\b|₵/i.test(text)) return 'GHS';
  if (/\bKES\b|\bKSH\b/i.test(text)) return 'KES';
  if (/\bZAR\b/i.test(text)) return 'ZAR';

  return 'NGN';
}

interface ProviderPatternRule {
  bankName: string;
  patterns: RegExp[];
}

const STATEMENT_PROVIDER_RULES: ProviderPatternRule[] = [
  // Nigerian commercial banks & fintechs
  { bankName: 'GTBank', patterns: [/\bgtbank\b/i, /\bgtco\b/i, /\bguaranty\s+trust\b/i, /\bgtworld\b/i, /\bgtb\b/i] },
  { bankName: 'UBA', patterns: [/\bunited\s+bank\s+for\s+africa\b/i, /\bubagroup\b/i, /\buba\b/i] },
  { bankName: 'Access Bank', patterns: [/\baccess\s+bank\b/i, /\baccessbank\b/i, /\bdiamond\s+bank\b/i, /\baccess\s+more\b/i] },
  { bankName: 'Zenith Bank', patterns: [/\bzenith\s+bank\b/i, /\bzenithbank\b/i, /\bzenith\s+direct\b/i, /\bzenith\b/i] },
  { bankName: 'First Bank', patterns: [/\bfirst\s+bank\b/i, /\bfirstbank\b/i, /\bfirstmonie\b/i, /\bfbn\b/i] },
  { bankName: 'Fidelity Bank', patterns: [/\bfidelity\s+bank\b/i, /\bfidelitybank\b/i, /\bfidelity\b/i] },
  { bankName: 'FCMB', patterns: [/\bfirst\s+city\s+monument\b/i, /\bfcmb\b/i] },
  { bankName: 'Stanbic IBTC', patterns: [/\bstanbic\s+ibtc\b/i, /\bstanbicibtc\b/i, /\bstanbic\b/i] },
  { bankName: 'Sterling Bank', patterns: [/\bsterling\s+bank\b/i, /\bsterlingbank\b/i, /\bsterling\b/i] },
  { bankName: 'Wema Bank', patterns: [/\bwema\s+bank\b/i, /\bwemabank\b/i, /\balat\s+by\s+wema\b/i, /\bwema\b/i, /\balat\b/i] },
  { bankName: 'Moniepoint', patterns: [/\bmoniepoint\b/i, /\bmonie\s+point\b/i, /\bteamapt\b/i] },
  { bankName: 'Kuda', patterns: [/\bkuda\s+microfinance\b/i, /\bkuda\s+bank\b/i, /\bkudabank\b/i, /\bkuda\b/i] },
  { bankName: 'OPay', patterns: [/\bopay\s+digital\b/i, /\bopayng\b/i, /\bopay\b/i, /\bpaycom\b/i] },
  { bankName: 'PalmPay', patterns: [/\bpalmpay\b/i, /\bpalm\s+pay\b/i] },
  { bankName: 'Pocket by PiggyVest', patterns: [/\bpocket\s+by\s+piggyvest\b/i, /\bpocketapp\b/i, /\bpocket\s+app\b/i] },
  { bankName: 'PiggyVest', patterns: [/\bpiggyvest\b/i, /\bpiggy\s+vest\b/i, /\bpiggybank\b/i] },
  { bankName: 'Ecobank', patterns: [/\becobank\b/i, /\beco\s+bank\b/i] },
  { bankName: 'Union Bank', patterns: [/\bunion\s+bank\b/i, /\bunionbank\b/i] },
  { bankName: 'Polaris Bank', patterns: [/\bpolaris\s+bank\b/i, /\bpolarisbank\b/i, /\bpolaris\b/i] },
  { bankName: 'Providus Bank', patterns: [/\bprovidus\s+bank\b/i, /\bprovidusbank\b/i, /\bprovidus\b/i] },
  { bankName: 'Keystone Bank', patterns: [/\bkeystone\s+bank\b/i, /\bkeystonebank\b/i, /\bkeystone\b/i] },
  { bankName: 'Jaiz Bank', patterns: [/\bjaiz\s+bank\b/i, /\bjaizbank\b/i, /\bjaiz\b/i] },
  { bankName: 'TAJBank', patterns: [/\btaj\s+bank\b/i, /\btajbank\b/i] },
  { bankName: 'Carbon', patterns: [/\bcarbon\s+microfinance\b/i, /\bgetcarbon\b/i] },
  { bankName: 'FairMoney', patterns: [/\bfairmoney\b/i, /\bfair\s+money\b/i] },
  { bankName: 'VBank', patterns: [/\bvfd\s+microfinance\b/i, /\bvbank\b/i] },
  // International institutions & multi-currency fintechs
  { bankName: 'Wise', patterns: [/\btransferwise\b/i, /\bwise\s+payments\b/i, /\bwise\s+(?:bank|account|statement|usd|gbp|eur)\b/i, /(?:^|[\s_\-])wise(?:$|[\s_\-.])/i] },
  { bankName: 'Revolut', patterns: [/\brevolut\b/i] },
  { bankName: 'Monzo', patterns: [/\bmonzo\b/i] },
  { bankName: 'Starling Bank', patterns: [/\bstarling\s+bank\b/i, /\bstarling\b/i] },
  { bankName: 'Barclays', patterns: [/\bbarclays\b/i] },
  { bankName: 'HSBC', patterns: [/\bhsbc\b/i] },
  { bankName: 'Lloyds Bank', patterns: [/\blloyds\s+bank\b/i, /\blloyds\b/i] },
  { bankName: 'NatWest', patterns: [/\bnatwest\b/i] },
  { bankName: 'Santander', patterns: [/\bsantander\b/i] },
  { bankName: 'Standard Chartered', patterns: [/\bstandard\s+chartered\b/i] },
  { bankName: 'Chase', patterns: [/\bjpmorgan\s+chase\b/i, /\bchase\s+bank\b/i, /\bchase\s+(?:checking|savings|statement)\b/i] },
  { bankName: 'Bank of America', patterns: [/\bbank\s+of\s+america\b/i, /\bbofa\b/i] },
  { bankName: 'Wells Fargo', patterns: [/\bwells\s+fargo\b/i] },
  { bankName: 'Citibank', patterns: [/\bcitibank\b/i, /\bcitigroup\b/i] },
  { bankName: 'Capital One', patterns: [/\bcapital\s+one\b/i] },
  { bankName: 'Payoneer', patterns: [/\bpayoneer\b/i] },
  { bankName: 'N26', patterns: [/\bn26\s+bank\b/i, /\bn26\b/i] }
];

/**
 * Identify the statement's issuing institution from filename and top statement header block.
 * Checks headerText first (authoritative), then fileName, using boundary-aware patterns so
 * short names (e.g. UBA, Wise, ALAT) never false-match inside unrelated words.
 */
export function identifyStatementProvider(fileName: string, headerText: string): string {
  const normalizedHeader = (headerText || '').replace(/[_-]+/g, ' ');
  const normalizedFileName = (fileName || '').replace(/[_-]+/g, ' ');

  for (const rule of STATEMENT_PROVIDER_RULES) {
    if (rule.patterns.some((p) => p.test(normalizedHeader))) {
      return rule.bankName;
    }
  }
  for (const rule of STATEMENT_PROVIDER_RULES) {
    if (rule.patterns.some((p) => p.test(normalizedFileName))) {
      return rule.bankName;
    }
  }
  return 'Bank Statement';
}

/**
 * Detect non-transaction summary, balance, mirror, repeated-header, or footer rows
 * that must NOT be imported as user transactions.
 */
export function isNonTransactionStatementRow(narration: string, fullRowText?: string): boolean {
  const lower = (narration || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const fullLower = (fullRowText || '').toLowerCase().replace(/\s+/g, ' ').trim();

  // 1. OPay internal mirror rows (keep genuine OWealth Interest earned!)
  if (
    lower.includes('owealth withdrawal(transaction payment)') ||
    lower.includes('owealth withdrawal (transaction payment)') ||
    lower === 'owealth withdrawal' ||
    lower === '(transaction payment)' ||
    lower === 'transaction payment' ||
    lower.includes('auto-save to owealth balance') ||
    lower.includes('auto-save to owealth') ||
    lower.includes('owealth deposit(auto-save)') ||
    lower.includes('owealth deposit (auto-save)')
  ) {
    return true;
  }

  // 2. Opening, Closing, Brought Forward, Carried Forward balance lines
  if (
    /^(?:opening|closing|beginning|ending|starting|statement|closing\s+available)\s+balance\b/.test(lower) ||
    /\bbalance\s+(?:brought|carried)\s+forward\b/.test(lower) ||
    /\b(?:bal(?:ance)?\s*)?(?:b\/f|c\/f|b\.f\.?|c\.f\.?)\b/.test(lower) ||
    /^(?:brought|carried)\s+forward\b/.test(lower) ||
    lower === 'opening bal' ||
    lower === 'closing bal'
  ) {
    return true;
  }

  // 3. Statement total / summary / subtotal rows
  if (
    /^(?:total|sub\s*total|subtotal|grand\s+total)\b/.test(lower) ||
    /\b(?:total\s+debits?|total\s+credits?|total\s+outflow|total\s+inflow|total\s+withdrawals?|total\s+deposits?|transaction\s+summary|account\s+summary|summary\s+of\s+transactions)\b/.test(
      lower
    )
  ) {
    return true;
  }

  // 4. Page footer / disclaimer rows
  if (
    /^page\s+\d+\s*(?:of\s+\d+)?$/.test(lower) ||
    /^end\s+of\s+statement\b/.test(lower) ||
    /computer\s+generated\s+statement/.test(lower)
  ) {
    return true;
  }

  // 5. Repeated table headers embedded mid-export (e.g., page 2 header repeated in CSV/Excel)
  const headerOnlyLabels = new Set([
    'narration',
    'description',
    'particulars',
    'remarks',
    'details',
    'transaction details',
    'transaction description',
    'trans. description',
    'memo'
  ]);
  if (headerOnlyLabels.has(lower)) {
    if (!fullLower || /\b(?:date|debit|credit|amount|balance|withdrawal|deposit)\b/.test(fullLower)) {
      return true;
    }
  }

  return false;
}

/**
 * Extract optional opening and closing balances from raw header/summary text or balance rows.
 * Uses horizontal-only same-line matching first (never crossing newlines into adjacent cards or dates),
 * with a strict standalone 2-line fallback when a label sits alone on its line above a single monetary value.
 */
export function extractStatementBalancesFromText(text: string): {
  openingBalance?: number;
  closingBalance?: number;
} {
  if (!text || !text.trim()) return {};

  const result: { openingBalance?: number; closingBalance?: number } = {};
  const normalizedLines = text.replace(/\r\n/g, '\n').split('\n');

  const currencyTokenPattern = '(?:[₦$£€₵][ \\t]*)?(?:(?:NGN|USD|GBP|EUR|CAD|GHS|KES|ZAR)[ \\t]*)?';
  const amountValuePattern = `(${currencyTokenPattern}[0-9][0-9,.]{0,20}(?:[ \\t]\\d{3}(?:\\.\\d{1,2})?)*)`;

  const openingSameLineRegex = new RegExp(
    `(?:opening\\s+bal(?:ance)?|beginning\\s+bal(?:ance)?|starting\\s+bal(?:ance)?|balance\\s+(?:brought\\s+forward|b\\/f))[ \\t]*[:=\\-]?[ \\t]*${amountValuePattern}(?![\\/-]\\d|[ \\t]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\\b)`,
    'i'
  );
  const closingSameLineRegex = new RegExp(
    `(?:closing\\s+(?:available\\s+)?bal(?:ance)?|ending\\s+bal(?:ance)?|balance\\s+(?:carried\\s+forward|c\\/f))[ \\t]*[:=\\-]?[ \\t]*${amountValuePattern}(?![\\/-]\\d|[ \\t]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\\b)`,
    'i'
  );

  const isStandaloneMoneyLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    // Reject dates like "01 Sep 2026", "01/09/2026", "2026-09-01" or multi-column numeric rows
    if (
      /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(trimmed) ||
      /\d{1,4}[\/\-]\d{1,2}[\/\-]\d{1,4}/.test(trimmed)
    ) {
      return false;
    }
    return /^(?:[+-−]\s*)?(?:[₦$£€₵]\s*)?(?:(?:NGN|USD|GBP|EUR|CAD|GHS|KES|ZAR)\s*)?(?:[+-−]\s*)?\d{1,3}(?:,\d{3})*(?:\.\d{2})?$|^(?:[+-−]\s*)?(?:[₦$£€₵]\s*)?(?:(?:NGN|USD|GBP|EUR|CAD|GHS|KES|ZAR)\s*)?(?:[+-−]\s*)?\d+(?:\.\d{2})?$/i.test(
      trimmed
    );
  };

  for (let i = 0; i < normalizedLines.length; i++) {
    const line = normalizedLines[i].trim();
    if (!line) continue;

    if (result.openingBalance === undefined) {
      const m = openingSameLineRegex.exec(line);
      if (m?.[1]) {
        const parsed = parseMonetaryAmount(m[1].trim());
        if (parsed && parsed.value >= 0) {
          result.openingBalance = parsed.value;
        }
      } else if (/^(?:opening|beginning|starting)\s+bal(?:ance)?\s*[:=\-]?$/i.test(line)) {
        const nextLine = (normalizedLines[i + 1] || '').trim();
        if (isStandaloneMoneyLine(nextLine)) {
          const parsed = parseMonetaryAmount(nextLine);
          if (parsed && parsed.value >= 0) {
            result.openingBalance = parsed.value;
          }
        }
      }
    }

    if (result.closingBalance === undefined) {
      const m = closingSameLineRegex.exec(line);
      if (m?.[1]) {
        const parsed = parseMonetaryAmount(m[1].trim());
        if (parsed && parsed.value >= 0) {
          result.closingBalance = parsed.value;
        }
      } else if (/^(?:closing|ending)(?:\s+available)?\s+bal(?:ance)?\s*[:=\-]?$/i.test(line)) {
        const nextLine = (normalizedLines[i + 1] || '').trim();
        if (isStandaloneMoneyLine(nextLine)) {
          const parsed = parseMonetaryAmount(nextLine);
          if (parsed && parsed.value >= 0) {
            result.closingBalance = parsed.value;
          }
        }
      }
    }

    if (result.openingBalance !== undefined && result.closingBalance !== undefined) {
      break;
    }
  }

  return result;
}

const OPAY_GENERIC_MIRROR_NARRATIONS = new Set([
  'transaction',
  'transaction payment',
  'owealth',
  'owealth withdrawal',
  'owealth deposit',
  'owealth auto save',
  'auto save',
  'auto save to owealth',
  'auto save to owealth balance',
  'wallet transaction'
]);

function isOpayGenericMirrorNarration(narration: string): boolean {
  const norm = normalizeNarration(narration);
  if (!norm) return true;
  if (/\binterest\b/.test(norm)) return false;
  return OPAY_GENERIC_MIRROR_NARRATIONS.has(norm);
}

function getCandidateDayKey(timestamp: number | null): string | null {
  if (timestamp === null || !Number.isFinite(timestamp)) return null;
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Defense-in-depth 1-to-1 mirror pruning for OPay statements.
 * On OWealth-enabled OPay statements, the secondary OWealth ledger records generic rows
 * (most commonly labelled literally "Transaction") with the EXACT same date, amount, and
 * debit/credit direction as the detailed Wallet transaction they funded or auto-saved.
 *
 * Strictly matches 1-to-1 against meaningful-narration Wallet rows so genuine repeat
 * transactions are never dropped, and OWealth Interest rows are always preserved.
 */
export function pruneOpayDuplicateMirrorCandidates<T extends RawNormalizedCandidate>(
  candidates: T[],
  bankName: string
): { candidates: T[]; prunedMirrorCount: number } {
  if ((bankName || '').trim().toLowerCase() !== 'opay' || candidates.length < 2) {
    return { candidates, prunedMirrorCount: 0 };
  }

  const detailedIndices: number[] = [];
  const genericIndices: number[] = [];

  candidates.forEach((cand, idx) => {
    const norm = normalizeNarration(cand.narration);
    if (isOpayGenericMirrorNarration(cand.narration)) {
      genericIndices.push(idx);
    } else if (isMeaningfulNarration(norm)) {
      detailedIndices.push(idx);
    }
  });

  if (genericIndices.length === 0 || detailedIndices.length === 0) {
    return { candidates, prunedMirrorCount: 0 };
  }

  const consumedDetailed = new Set<number>();
  const prunedGeneric = new Set<number>();

  for (const gIdx of genericIndices) {
    const g = candidates[gIdx];
    const gKobo = Math.round(Math.abs(g.amount) * 100);
    const gDay = getCandidateDayKey(g.timestamp);
    if (!gDay || gKobo <= 0) continue;

    let matchedDetailedIdx: number | null = null;
    for (const dIdx of detailedIndices) {
      if (consumedDetailed.has(dIdx)) continue;
      const d = candidates[dIdx];
      if (d.type !== g.type) continue;
      if (Math.round(Math.abs(d.amount) * 100) !== gKobo) continue;

      const dDay = getCandidateDayKey(d.timestamp);
      const sameDay = dDay !== null && dDay === gDay;
      const within10Min =
        d.timestamp !== null &&
        g.timestamp !== null &&
        Math.abs(d.timestamp - g.timestamp) <= 10 * 60 * 1000;

      if (sameDay || within10Min) {
        matchedDetailedIdx = dIdx;
        break;
      }
    }

    if (matchedDetailedIdx !== null) {
      consumedDetailed.add(matchedDetailedIdx);
      prunedGeneric.add(gIdx);
    }
  }

  if (prunedGeneric.size === 0) {
    return { candidates, prunedMirrorCount: 0 };
  }

  return {
    candidates: candidates.filter((_, idx) => !prunedGeneric.has(idx)),
    prunedMirrorCount: prunedGeneric.size
  };
}

/**
 * Detect whether a date column predominantly uses US MM/DD/YYYY vs international/Nigerian DD/MM/YYYY
 * by counting unambiguous samples where one numeric component exceeds 12.
 */
export function detectDateColumnPreference(samples: unknown[]): { preferMonthFirst: boolean } {
  let dmyVotes = 0;
  let mdyVotes = 0;

  for (const sample of samples) {
    if (typeof sample !== 'string') continue;
    const trimmed = sample.trim();
    const m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:\s|$|T)/.exec(trimmed);
    if (!m) continue;
    const first = Number.parseInt(m[1], 10);
    const second = Number.parseInt(m[2], 10);
    if (first > 12 && second >= 1 && second <= 12) {
      dmyVotes++;
    } else if (second > 12 && first >= 1 && first <= 12) {
      mdyVotes++;
    }
  }

  return { preferMonthFirst: mdyVotes > dmyVotes };
}

function buildValidatedLocalTimestamp(
  year: number,
  monthZeroBased: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0
): number | null {
  if (year < 1990 || year > 2100) return null;
  if (monthZeroBased < 0 || monthZeroBased > 11) return null;
  if (day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;

  const dt = new Date(year, monthZeroBased, day, hour, minute, second, 0);
  if (
    isNaN(dt.getTime()) ||
    dt.getFullYear() !== year ||
    dt.getMonth() !== monthZeroBased ||
    dt.getDate() !== day
  ) {
    return null;
  }
  return dt.getTime();
}

/**
 * Convert an Excel 1900-system serial date number to local epoch milliseconds without UTC timezone drift.
 */
export function parseExcelSerialDate(serial: number): number | null {
  if (!Number.isFinite(serial) || serial < 25_000 || serial > 75_000) return null;
  const wholeDays = Math.floor(serial);
  const fractionalDay = serial - wholeDays;

  // Excel epoch: 1899-12-30 (accounting for Excel's 1900 leap-year bug)
  const utcMs = Date.UTC(1899, 11, 30) + wholeDays * 86_400_000;
  const utcDate = new Date(utcMs);

  const totalSeconds = Math.round(fractionalDay * 86_400);
  const hours = Math.floor(totalSeconds / 3600) % 24;
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return buildValidatedLocalTimestamp(
    utcDate.getUTCFullYear(),
    utcDate.getUTCMonth(),
    utcDate.getUTCDate(),
    hours,
    minutes,
    seconds
  );
}

/**
 * Normalize dates from CSV strings, Excel Date objects/serials, or AI-extracted ISO/named formats.
 * Never silently fabricates a date (returns null when unparseable so callers can decide whether to skip or flag).
 */
export function normalizeStatementDate(
  raw: unknown,
  options?: { preferMonthFirst?: boolean; timeCell?: unknown }
): number | null {
  if (raw === null || raw === undefined) return null;

  let baseTs: number | null = null;

  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return null;
    baseTs = buildValidatedLocalTimestamp(
      raw.getFullYear(),
      raw.getMonth(),
      raw.getDate(),
      raw.getHours(),
      raw.getMinutes(),
      raw.getSeconds()
    );
  } else if (typeof raw === 'number') {
    baseTs = parseExcelSerialDate(raw);
  } else {
    const trimmed = String(raw).replace(/\u00A0/g, ' ').trim();
    if (!trimmed || EMPTY_VALUE_PLACEHOLDERS.has(trimmed.toLowerCase())) return null;

    // Handle numeric slash/dash/dot dates explicitly so DD/MM/YYYY vs MM/DD/YYYY is validated
    // and impossible dates (like 04/28/2026 under DD/MM) never roll over to the next year.
    const numericThreePart =
      /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:[,\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i.exec(
        trimmed
      );
    if (numericThreePart) {
      const part1 = Number.parseInt(numericThreePart[1], 10);
      const part2 = Number.parseInt(numericThreePart[2], 10);
      let year = Number.parseInt(numericThreePart[3], 10);
      if (year < 100) year += 2000;

      let hour = numericThreePart[4] ? Number.parseInt(numericThreePart[4], 10) : 0;
      const minute = numericThreePart[5] ? Number.parseInt(numericThreePart[5], 10) : 0;
      const second = numericThreePart[6] ? Number.parseInt(numericThreePart[6], 10) : 0;
      const meridiem = numericThreePart[7]?.toUpperCase();
      if (meridiem === 'PM' && hour < 12) hour += 12;
      if (meridiem === 'AM' && hour === 12) hour = 0;

      const useMonthFirst =
        (part1 <= 12 && part2 > 12) || (Boolean(options?.preferMonthFirst) && part1 <= 12 && part2 <= 31);

      const month = (useMonthFirst ? part1 : part2) - 1;
      const day = useMonthFirst ? part2 : part1;
      baseTs = buildValidatedLocalTimestamp(year, month, day, hour, minute, second);
    } else {
      const parsed = parseStatementTimestamp(trimmed);
      if (parsed !== null) {
        const dt = new Date(parsed);
        if (!isNaN(dt.getTime()) && dt.getFullYear() >= 1990 && dt.getFullYear() <= 2100) {
          baseTs = parsed;
        }
      }
    }
  }

  if (baseTs === null) return null;

  // Combine separate Time column if present and base date has midnight time
  if (options?.timeCell !== undefined && options.timeCell !== null && options.timeCell !== '') {
    const dt = new Date(baseTs);
    const hasExistingTime = dt.getHours() !== 0 || dt.getMinutes() !== 0 || dt.getSeconds() !== 0;
    if (!hasExistingTime) {
      if (typeof options.timeCell === 'number' && options.timeCell >= 0 && options.timeCell < 1) {
        const totalSeconds = Math.round(options.timeCell * 86_400);
        const h = Math.floor(totalSeconds / 3600) % 24;
        const m = Math.floor((totalSeconds % 3600) / 60);
        const s = totalSeconds % 60;
        const merged = buildValidatedLocalTimestamp(dt.getFullYear(), dt.getMonth(), dt.getDate(), h, m, s);
        if (merged !== null) return merged;
      } else {
        const timeMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i.exec(
          String(options.timeCell).trim()
        );
        if (timeMatch) {
          let h = Number.parseInt(timeMatch[1], 10);
          const m = Number.parseInt(timeMatch[2], 10);
          const s = timeMatch[3] ? Number.parseInt(timeMatch[3], 10) : 0;
          const mer = timeMatch[4]?.toUpperCase();
          if (mer === 'PM' && h < 12) h += 12;
          if (mer === 'AM' && h === 12) h = 0;
          const merged = buildValidatedLocalTimestamp(dt.getFullYear(), dt.getMonth(), dt.getDate(), h, m, s);
          if (merged !== null) return merged;
        }
      }
    }
  }

  return baseTs;
}

export function looksLikeStatementDate(raw: unknown): boolean {
  if (raw instanceof Date) return !isNaN(raw.getTime());
  if (typeof raw === 'number') return raw >= 25_000 && raw <= 75_000;
  const str = String(raw || '').trim();
  if (str.length < 6) return false;
  return (
    /^\d{1,2}[\/\-. ](?:\d{1,2}|[A-Za-z]{3,9})[\/\-. ]\d{2,4}/.test(str) ||
    /^\d{4}[\/\-. ](?:\d{1,2}|[A-Za-z]{3,9})[\/\-. ]\d{1,2}/.test(str) ||
    /^[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}/.test(str)
  );
}

export interface DetectedStatementColumns {
  headerRowIndex: number;
  dateColIdx: number;
  valueDateColIdx: number;
  timeColIdx: number;
  narrationColIdx: number;
  secondaryNarrationColIdx: number;
  debitColIdx: number;
  creditColIdx: number;
  amountColIdx: number;
  typeColIdx: number;
  balanceColIdx: number;
  currencyColIdx: number;
  refColIdx: number;
  sessionColIdx: number;
  accountColIdx: number;
}

function normalizeHeaderCell(cell: unknown): string {
  return String(cell ?? '')
    .toLowerCase()
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Bank-agnostic column header detector for CSV and Excel bank statements.
 * Scans up to 40 top rows, handles multi-column Nigerian/international layouts,
 * prefers Transaction Date over Value Date, and explicitly tracks Running Balance
 * so it is NEVER mistaken for a transaction amount.
 */
export function detectStatementColumns(
  rows: Array<Array<unknown>>,
  maxScanRows = 40
): DetectedStatementColumns | null {
  let bestMatch: { score: number; cols: DetectedStatementColumns } | null = null;
  const limit = Math.min(rows.length, maxScanRows);

  for (let r = 0; r < limit; r++) {
    const rawRow = rows[r];
    if (!Array.isArray(rawRow) || rawRow.length < 2) continue;

    const cells = rawRow.map(normalizeHeaderCell);
    let dateColIdx = -1;
    let valueDateColIdx = -1;
    let timeColIdx = -1;
    let narrationColIdx = -1;
    let secondaryNarrationColIdx = -1;
    let debitColIdx = -1;
    let creditColIdx = -1;
    let amountColIdx = -1;
    let typeColIdx = -1;
    let balanceColIdx = -1;
    let currencyColIdx = -1;
    let refColIdx = -1;
    let sessionColIdx = -1;
    let accountColIdx = -1;
    let ambiguousDebitCreditColIdx = -1;

    for (let c = 0; c < cells.length; c++) {
      const col = cells[c];
      if (!col || col.length > 50) continue;

      // Balance column (check BEFORE debit/credit/amount so "Closing Balance" / "Balance After" isn't misclassified)
      if (
        balanceColIdx === -1 &&
        (/\bbalance\b/.test(col) || col === 'bal' || /^bal\s*\(/.test(col) || col.includes('balance after'))
      ) {
        balanceColIdx = c;
        continue;
      }

      // Separate Time column (only when not a combined "Trans. Time" date+time column — check below)
      if (col === 'time' || col === 'txn time' || col === 'transaction time') {
        if (timeColIdx === -1) timeColIdx = c;
        continue;
      }

      // Date columns (prefer Transaction/Posting/Trans. Time date over Value Date)
      if (col.includes('value date') || col === 'val date') {
        if (valueDateColIdx === -1) valueDateColIdx = c;
        continue;
      }
      if (
        col.includes('date') ||
        col === 'trans. time' ||
        col === 'trans time' ||
        col === 'datetime' ||
        col === 'timestamp' ||
        col === 'posted' ||
        col === 'completed'
      ) {
        if (dateColIdx === -1) {
          dateColIdx = c;
        }
        continue;
      }

      // Combined Debit/Credit column (OPay uses "Debit/Credit(₦)" for signed amounts; UBA uses "Dr/Cr" for type)
      if (
        /^(?:debit\s*\/\s*credit|credit\s*\/\s*debit|dr\s*\/\s*cr|cr\s*\/\s*dr|d\s*\/\s*c)(?:\s*\([^)]*\))?$/.test(
          col
        )
      ) {
        ambiguousDebitCreditColIdx = c;
        continue;
      }

      // Debit / Outflow column
      if (
        debitColIdx === -1 &&
        !col.includes('credit') &&
        (/\bdebit\b/.test(col) ||
          /\bdebits\b/.test(col) ||
          col === 'dr' ||
          /^dr\s*\(/.test(col) ||
          col.includes('withdrawal') ||
          col.includes('money out') ||
          col.includes('paid out') ||
          col.includes('outflow') ||
          col.includes('amount out') ||
          col === 'spent')
      ) {
        debitColIdx = c;
        continue;
      }

      // Credit / Inflow column
      if (
        creditColIdx === -1 &&
        !col.includes('debit') &&
        (/\bcredit\b/.test(col) ||
          /\bcredits\b/.test(col) ||
          col === 'cr' ||
          /^cr\s*\(/.test(col) ||
          col.includes('deposit') ||
          col.includes('money in') ||
          col.includes('paid in') ||
          col.includes('inflow') ||
          col.includes('amount in') ||
          col.includes('lodgement') ||
          col.includes('lodgment'))
      ) {
        creditColIdx = c;
        continue;
      }

      // Single Amount column
      if (
        amountColIdx === -1 &&
        (col === 'amount' ||
          /^amount\s*\([^)]*\)$/.test(col) ||
          col.includes('txn amount') ||
          col.includes('trans amount') ||
          col.includes('transaction amount') ||
          col.includes('net amount') ||
          col === 'value')
      ) {
        amountColIdx = c;
        continue;
      }

      // Type / Direction column
      if (
        typeColIdx === -1 &&
        (col === 'type' ||
          col === 'txn type' ||
          col === 'trans type' ||
          col === 'transaction type' ||
          col === 'entry type' ||
          col === 'direction' ||
          col === 'indicator' ||
          col === 'sign')
      ) {
        typeColIdx = c;
        continue;
      }

      // Currency column
      if (currencyColIdx === -1 && (col === 'currency' || col === 'ccy' || col === 'curr')) {
        currencyColIdx = c;
        continue;
      }

      // Session ID column
      if (sessionColIdx === -1 && col.includes('session')) {
        sessionColIdx = c;
        continue;
      }

      // Reference / Order / Transaction ID column
      if (
        refColIdx === -1 &&
        !col.includes('session') &&
        !col.includes('refund') &&
        (col === 'ref' ||
          /\bref\.?\s*(?:no|num|number|id|#)?\b/.test(col) ||
          col.includes('reference') ||
          col.includes('txn id') ||
          col.includes('trans id') ||
          col.includes('transaction id') ||
          col.includes('tran id') ||
          col.includes('order no') ||
          col.includes('order id') ||
          col.includes('doc no') ||
          col.includes('receipt no') ||
          col.includes('trace no') ||
          col.includes('payment ref'))
      ) {
        refColIdx = c;
        continue;
      }

      // Account column
      if (
        accountColIdx === -1 &&
        (col === 'account' ||
          col === 'acct' ||
          col.includes('account no') ||
          col.includes('account number') ||
          col.includes('acct no'))
      ) {
        accountColIdx = c;
        continue;
      }

      // Primary & secondary narration/description columns
      if (
        col.includes('narration') ||
        col.includes('description') ||
        col.includes('particulars') ||
        col.includes('details') ||
        col.includes('remark') ||
        col === 'memo' ||
        col === 'desc'
      ) {
        if (narrationColIdx === -1) {
          narrationColIdx = c;
        } else if (secondaryNarrationColIdx === -1) {
          secondaryNarrationColIdx = c;
        }
        continue;
      }

      if (
        col === 'merchant' ||
        col === 'counterparty' ||
        col === 'beneficiary' ||
        col === 'payee' ||
        col === 'recipient'
      ) {
        if (narrationColIdx === -1) {
          narrationColIdx = c;
        } else if (secondaryNarrationColIdx === -1) {
          secondaryNarrationColIdx = c;
        }
      }
    }

    // Disambiguate combined Debit/Credit column by sampling the next few non-empty data rows
    if (ambiguousDebitCreditColIdx !== -1) {
      let numericHits = 0;
      let labelHits = 0;
      for (let look = r + 1; look < Math.min(rows.length, r + 8); look++) {
        const sampleVal = rows[look]?.[ambiguousDebitCreditColIdx];
        if (sampleVal === null || sampleVal === undefined || String(sampleVal).trim() === '') continue;
        const s = String(sampleVal).trim().toLowerCase();
        if (/^(?:dr|cr|debit|credit|d|c)$/.test(s)) {
          labelHits++;
        } else if (parseMonetaryAmount(sampleVal) !== null) {
          numericHits++;
        }
      }

      if (numericHits > labelHits && amountColIdx === -1) {
        amountColIdx = ambiguousDebitCreditColIdx;
      } else if (typeColIdx === -1) {
        typeColIdx = ambiguousDebitCreditColIdx;
      }
    }

    // Promote valueDate to dateColIdx if no dedicated transaction date column exists
    if (dateColIdx === -1 && valueDateColIdx !== -1) {
      dateColIdx = valueDateColIdx;
      valueDateColIdx = -1;
    }

    const hasAmountSignal = debitColIdx !== -1 || creditColIdx !== -1 || amountColIdx !== -1;
    const hasRowSignal = dateColIdx !== -1 || narrationColIdx !== -1;

    if (!hasAmountSignal || !hasRowSignal) continue;

    let score = 0;
    if (dateColIdx !== -1) score += 3;
    if (narrationColIdx !== -1) score += 3;
    if (debitColIdx !== -1) score += 3;
    if (creditColIdx !== -1) score += 3;
    if (amountColIdx !== -1) score += 3;
    if (balanceColIdx !== -1) score += 2;
    if (typeColIdx !== -1) score += 1;
    if (refColIdx !== -1) score += 1;
    if (sessionColIdx !== -1) score += 1;

    if (!bestMatch || score > bestMatch.score) {
      bestMatch = {
        score,
        cols: {
          headerRowIndex: r,
          dateColIdx,
          valueDateColIdx,
          timeColIdx,
          narrationColIdx,
          secondaryNarrationColIdx,
          debitColIdx,
          creditColIdx,
          amountColIdx,
          typeColIdx,
          balanceColIdx,
          currencyColIdx,
          refColIdx,
          sessionColIdx,
          accountColIdx
        }
      };
    }
  }

  return bestMatch ? bestMatch.cols : null;
}

/**
 * Determine transaction direction from an explicit Type / DR-CR cell value.
 */
export function parseExplicitDirection(rawType: unknown): TransactionType | null {
  if (rawType === null || rawType === undefined) return null;
  const t = String(rawType).trim().toLowerCase();
  if (!t) return null;

  if (
    t === 'cr' ||
    t === 'c' ||
    t === 'credit' ||
    t.includes('credit') ||
    t.includes('inward') ||
    t.includes('inflow') ||
    t.includes('deposit') ||
    t.includes('money in') ||
    t === 'in'
  ) {
    return 'CREDIT';
  }
  if (
    t === 'dr' ||
    t === 'd' ||
    t === 'debit' ||
    t.includes('debit') ||
    t.includes('outward') ||
    t.includes('outflow') ||
    t.includes('withdrawal') ||
    t.includes('money out') ||
    t === 'out'
  ) {
    return 'DEBIT';
  }
  return null;
}

/**
 * Infer debit/credit direction from narration only as a fallback when no explicit column/sign exists.
 * Returns whether the cue was clear or defaulted.
 */
export function inferDirectionFromNarration(narration: string): {
  type: TransactionType;
  confident: boolean;
} {
  const lower = (narration || '').toLowerCase();
  if (
    /\b(?:credit|credited|inward|deposit|deposited|salary|payroll|refund|reversal|cashback|interest\s+earned|owealth\s+interest|received\s+from|transfer\s+from|trf\s+from|nip\s+cr|fip\s+cr)\b/.test(
      lower
    ) ||
    lower.includes('/cr') ||
    lower.includes('cr:')
  ) {
    return { type: 'CREDIT', confident: true };
  }

  if (
    /\b(?:debit|debited|outward|withdrawal|withdrawn|pos|atm|purchase|airtime|data\s+bundle|transfer\s+to|trf\s+to|sent\s+to|paid\s+to|fee|charge|levy|stamp\s+duty|bill\s+payment|nip\s+dr)\b/.test(
      lower
    ) ||
    lower.includes('/dr') ||
    lower.includes('dr:')
  ) {
    return { type: 'DEBIT', confident: true };
  }

  return { type: 'DEBIT', confident: false };
}

/**
 * Clean a statement narration minimally without truncating references or altering original merchant wording.
 */
export function preserveStatementNarration(raw: string): string {
  return (raw || '')
    .replace(/^"+|"+$/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

export interface RawNormalizedCandidate {
  amount: number;
  type: TransactionType;
  narration: string;
  timestamp: number | null;
  bankName?: string | null;
  transactionRef?: string | null;
  sessionId?: string | null;
  accountIdentifier?: string | null;
  currency?: string | null;
  flags?: string[];
}

export interface FinalizeStatementInput {
  bankName: string;
  fileName: string;
  candidates: RawNormalizedCandidate[];
  userName?: string | null;
  statementAccountIdentifier?: string | null;
  openingBalance?: number | null;
  closingBalance?: number | null;
  currency?: string;
  skippedRowCount?: number;
  extraWarnings?: string[];
}

/**
 * Unified transaction normalization, categorization, deduplication fingerprinting,
 * and review-flag generation shared by CSV, Excel, and PDF/Image statement imports.
 * Never introduces bank-specific category assumptions; always delegates to matchCategoryFromNarration.
 */
export function finalizeStatementTransactions(input: FinalizeStatementInput): StatementParseResult {
  const detectedBank = input.bankName?.trim() || 'Bank Statement';
  const hasRecognizedProvider = Boolean(normalizeProviderName(detectedBank));
  const statementAccountId = normalizeAccountIdentifier(input.statementAccountIdentifier);

  const fallbackTodayMidnight = (() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
  })();

  const transactions: Array<Omit<TransactionEntity, 'id'>> = [];
  const flaggedRows: Record<number, string[]> = {};
  const rowCurrencies: Record<number, string> = {};
  const statementCurrency = normalizeCurrencyCode(input.currency) || 'NGN';
  const statementIsForeign = isForeignCurrency(statementCurrency);
  let totalCredits = 0;
  let totalDebits = 0;
  let missingDateCount = 0;
  let ambiguousDirectionCount = 0;
  let genericNarrationCount = 0;
  let mixedForeignRowCount = 0;

  for (const item of input.candidates) {
    if (!Number.isFinite(item.amount) || item.amount <= 0) continue;

    const cleanedNarration = preserveStatementNarration(item.narration) || 'Bank Statement Item';
    if (isNonTransactionStatementRow(cleanedNarration)) continue;

    const rowFlags = new Set<string>(item.flags || []);
    let resolvedTimestamp = item.timestamp;
    if (resolvedTimestamp === null || !Number.isFinite(resolvedTimestamp)) {
      resolvedTimestamp = fallbackTodayMidnight;
      rowFlags.add('Missing or unreadable date (verify before saving)');
      missingDateCount++;
    }

    const normalizedNarr = normalizeNarration(cleanedNarration);
    if (!isMeaningfulNarration(normalizedNarr)) {
      rowFlags.add('Generic description (review merchant details)');
      genericNarrationCount++;
    }

    if (rowFlags.has('Direction inferred (verify debit/credit)')) {
      ambiguousDirectionCount++;
    }

    const itemCurrency = normalizeCurrencyCode(item.currency);
    const isMixedForeignRow = !statementIsForeign && isForeignCurrency(itemCurrency);
    if (isMixedForeignRow && itemCurrency) {
      rowFlags.add(`Foreign currency (${itemCurrency}) — isolated from NGN totals`);
      mixedForeignRowCount++;
    }

    const bankName = hasRecognizedProvider
      ? detectedBank
      : item.bankName?.trim() || detectedBank;

    const inlineIds = extractIdentifiersFromText(cleanedNarration);
    const sessionId = normalizeUniqueId(item.sessionId, 8) || inlineIds.sessionId;
    const rawRef = normalizeUniqueId(item.transactionRef, 6) || inlineIds.transactionRef;
    const transactionRef = rawRef && rawRef !== sessionId ? rawRef : null;
    const accountIdentifier = statementAccountId || normalizeAccountIdentifier(item.accountIdentifier);

    // Strictly use Wealth Habits' existing categorization engine (no bank-specific category bias)
    const category: CategoryKey = matchCategoryFromNarration(cleanedNarration, input.userName);

    const roundedAmount = Math.round(Math.abs(item.amount) * 100) / 100;

    if (category !== 'SELF_TRANSFER' && !isMixedForeignRow) {
      if (item.type === 'CREDIT') {
        totalCredits += roundedAmount;
      } else {
        totalDebits += roundedAmount;
      }
    }

    const candidate: Omit<TransactionEntity, 'id'> = {
      amount: roundedAmount,
      type: item.type,
      category,
      narration: cleanedNarration,
      bankName,
      source: 'STATEMENT',
      timestamp: resolvedTimestamp,
      reflection: null,
      transactionRef,
      sessionId,
      accountIdentifier
    };

    candidate.deduplicationHash =
      buildTransactionFingerprint(candidate) ||
      generateSimpleHash(bankName, roundedAmount, item.type, resolvedTimestamp, cleanedNarration);

    const rowIdx = transactions.length;
    if (rowFlags.size > 0) {
      flaggedRows[rowIdx] = Array.from(rowFlags);
    }
    if (isMixedForeignRow && itemCurrency) {
      rowCurrencies[rowIdx] = itemCurrency;
    }
    transactions.push(candidate);
  }

  const reviewWarnings: string[] = [...(input.extraWarnings || [])];
  const skippedRowCount = input.skippedRowCount ?? 0;

  if (statementIsForeign) {
    reviewWarnings.push(
      `Statement currency detected as ${statementCurrency}. Wealth Habits tracks NGN ledgers only (no automatic currency conversion), so this ${statementCurrency} statement is isolated for review and blocked from entering NGN totals.`
    );
  } else if (mixedForeignRowCount > 0) {
    reviewWarnings.push(
      `${mixedForeignRowCount} row${mixedForeignRowCount === 1 ? '' : 's'} used a non-NGN currency and ${mixedForeignRowCount === 1 ? 'has been isolated' : 'have been isolated'} so foreign amounts cannot enter NGN totals.`
    );
  }
  if (skippedRowCount > 0) {
    reviewWarnings.push(
      `${skippedRowCount} row${skippedRowCount === 1 ? '' : 's'} could not be parsed as valid transactions and ${skippedRowCount === 1 ? 'was' : 'were'} skipped.`
    );
  }
  if (missingDateCount > 0) {
    reviewWarnings.push(
      `${missingDateCount} row${missingDateCount === 1 ? '' : 's'} had a missing or unreadable date and ${missingDateCount === 1 ? 'was' : 'were'} flagged for review.`
    );
  }
  if (ambiguousDirectionCount > 0) {
    reviewWarnings.push(
      `${ambiguousDirectionCount} row${ambiguousDirectionCount === 1 ? '' : 's'} had no explicit debit/credit marker; please verify direction.`
    );
  }
  if (genericNarrationCount > 0 && genericNarrationCount === transactions.length) {
    reviewWarnings.push('Descriptions in this statement are generic; verify categories before saving.');
  }

  const hasOpening = typeof input.openingBalance === 'number' && Number.isFinite(input.openingBalance);
  const hasClosing = typeof input.closingBalance === 'number' && Number.isFinite(input.closingBalance);

  return {
    bankName: detectedBank,
    fileName: input.fileName,
    transactions,
    totalCredits: Math.round(totalCredits * 100) / 100,
    totalDebits: Math.round(totalDebits * 100) / 100,
    ...(hasOpening ? { openingBalance: input.openingBalance as number } : {}),
    ...(hasClosing ? { closingBalance: input.closingBalance as number } : {}),
    ...(input.currency ? { currency: statementCurrency } : {}),
    ...(Object.keys(rowCurrencies).length > 0 ? { rowCurrencies } : {}),
    ...(skippedRowCount > 0 ? { skippedRowCount } : {}),
    ...(reviewWarnings.length > 0 ? { reviewWarnings } : {}),
    ...(Object.keys(flaggedRows).length > 0 ? { flaggedRows } : {})
  };
}

export interface TabularStatementInput {
  rows: Array<Array<unknown>>;
  fileName: string;
  userName?: string | null;
}

function isEmptyCell(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  const trimmed = String(val).replace(/\u00A0/g, ' ').trim();
  return trimmed.length === 0 || EMPTY_VALUE_PLACEHOLDERS.has(trimmed.toLowerCase());
}

/**
 * Shared bank-agnostic tabular statement extractor used by both CSV and Excel parsers.
 * Handles 2-column Debit/Credit, single signed Amount (+/- or parentheses), single Amount + DR/CR Type,
 * running balance exclusion, opening/closing balance preservation, wrapped narration rows,
 * multi-currency detection, and ambiguous-row flagging.
 */
export function extractTransactionsFromStatementTable(
  input: TabularStatementInput
): StatementParseResult {
  const { rows, fileName, userName } = input;
  const nonEmptyRows = rows.filter(
    (row) => Array.isArray(row) && row.some((cell) => String(cell ?? '').trim().length > 0)
  );

  if (nonEmptyRows.length === 0) {
    throw new StatementImportError(
      'This statement file appears to be empty and contains no readable rows.',
      { stage: 'file_validation', code: 'empty_statement' }
    );
  }

  const columns = detectStatementColumns(nonEmptyRows);
  const headerEndRow = columns ? Math.max(columns.headerRowIndex + 1, 1) : Math.min(12, nonEmptyRows.length);

  // Build statement header text strictly from rows above/including the table header so counterparty banks
  // inside transaction rows never override the issuing statement provider.
  const headerLinesText = nonEmptyRows
    .slice(0, headerEndRow)
    .map((r) => r.map((c) => String(c ?? '').trim()).filter(Boolean).join(' '))
    .join('\n');

  const bankName = identifyStatementProvider(fileName, headerLinesText);
  const headerAccountIdentifier = extractIdentifiersFromText(headerLinesText).accountIdentifier;
  const headerBalances = extractStatementBalancesFromText(headerLinesText);
  let openingBalance = headerBalances.openingBalance;
  let closingBalance = headerBalances.closingBalance;
  const headerDetectedCurrency = detectCurrencyFromText(headerLinesText);
  const headerExplicitlyDeclaredNgn = /₦|\bNGN\b|\bNAIRA\b/i.test(headerLinesText);

  const startRow = columns ? columns.headerRowIndex + 1 : 0;
  const dataRows = nonEmptyRows.slice(startRow);

  // Detect MM/DD/YYYY vs DD/MM/YYYY preference from column date samples
  const dateSamples: unknown[] = [];
  if (columns && columns.dateColIdx !== -1) {
    for (const row of dataRows.slice(0, 60)) {
      dateSamples.push(row[columns.dateColIdx]);
    }
  } else {
    for (const row of dataRows.slice(0, 40)) {
      for (let c = 0; c < Math.min(3, row.length); c++) {
        dateSamples.push(row[c]);
      }
    }
  }
  const { preferMonthFirst } = detectDateColumnPreference(dateSamples);

  // Detect whether a single Amount column uses signed convention (negative values for debits, positive for credits)
  let singleAmountUsesSignedConvention = false;
  if (columns && columns.amountColIdx !== -1 && columns.debitColIdx === -1 && columns.creditColIdx === -1) {
    for (const row of dataRows.slice(0, 100)) {
      const parsed = parseMonetaryAmount(row[columns.amountColIdx]);
      if (parsed && (parsed.sign < 0 || parsed.explicitType === 'CREDIT')) {
        singleAmountUsesSignedConvention = true;
        break;
      }
    }
  }

  const candidates: RawNormalizedCandidate[] = [];
  let skippedRowCount = 0;

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    if (!Array.isArray(row) || row.length === 0) continue;

    const fullRowText = row
      .map((c) => String(c ?? '').trim())
      .filter(Boolean)
      .join(' ');
    if (!fullRowText) continue;

    // Extract raw narration
    let primaryNarr =
      columns && columns.narrationColIdx !== -1
        ? String(row[columns.narrationColIdx] ?? '').trim()
        : '';
    const secondaryNarr =
      columns && columns.secondaryNarrationColIdx !== -1
        ? String(row[columns.secondaryNarrationColIdx] ?? '').trim()
        : '';
    if (secondaryNarr && secondaryNarr.toLowerCase() !== primaryNarr.toLowerCase()) {
      primaryNarr = primaryNarr ? `${primaryNarr} - ${secondaryNarr}` : secondaryNarr;
    }

    // Capture opening/closing balances from dedicated summary rows before excluding them
    const rowLower = (primaryNarr || fullRowText).toLowerCase();
    if (
      isNonTransactionStatementRow(primaryNarr || fullRowText, fullRowText) ||
      isNonTransactionStatementRow(fullRowText, fullRowText)
    ) {
      const balCell =
        columns && columns.balanceColIdx !== -1 ? parseMonetaryAmount(row[columns.balanceColIdx]) : null;
      const fallbackBal = extractStatementBalancesFromText(fullRowText);
      const isOpeningRow =
        /\b(?:opening|beginning|starting)\s+bal|\bbalance\s+(?:brought\s+forward|b\/f)|\bb\/f\b/.test(
          rowLower
        );
      const isClosingRow =
        /\b(?:closing|ending)\s+(?:available\s+)?bal|\bbalance\s+(?:carried\s+forward|c\/f)|\bc\/f\b/.test(
          rowLower
        );

      if (isOpeningRow && openingBalance === undefined) {
        openingBalance = balCell?.value ?? fallbackBal.openingBalance;
      } else if (isClosingRow) {
        const val = balCell?.value ?? fallbackBal.closingBalance;
        if (val !== undefined) closingBalance = val;
      }
      continue;
    }

    // Extract date
    let rawDateVal: unknown = columns && columns.dateColIdx !== -1 ? row[columns.dateColIdx] : null;
    if (isEmptyCell(rawDateVal) && columns && columns.valueDateColIdx !== -1) {
      rawDateVal = row[columns.valueDateColIdx];
    }
    const timeVal = columns && columns.timeColIdx !== -1 ? row[columns.timeColIdx] : undefined;

    if (!columns && isEmptyCell(rawDateVal)) {
      for (let c = 0; c < Math.min(3, row.length); c++) {
        if (looksLikeStatementDate(row[c])) {
          rawDateVal = row[c];
          break;
        }
      }
    }

    const parsedTimestamp = normalizeStatementDate(rawDateVal, {
      preferMonthFirst,
      timeCell: timeVal
    });

    // Check explicit currency column if present (track per-row so mixed-currency statements isolate only foreign rows)
    let rowCurrency: string | null = null;
    if (columns && columns.currencyColIdx !== -1) {
      const rowCcy = normalizeCurrencyCode(String(row[columns.currencyColIdx] ?? ''));
      if (rowCcy) {
        rowCurrency = rowCcy;
      }
    }

    // Determine amount and direction WITHOUT ever reading the running balance column
    let amount = 0;
    let type: TransactionType = 'DEBIT';
    let directionAmbiguous = false;
    let hadCorruptAmountCell = false;

    const hasSplitDebitCredit = Boolean(columns && (columns.debitColIdx !== -1 || columns.creditColIdx !== -1));

    if (hasSplitDebitCredit && columns) {
      const debitRaw = columns.debitColIdx !== -1 ? row[columns.debitColIdx] : null;
      const creditRaw = columns.creditColIdx !== -1 ? row[columns.creditColIdx] : null;
      const debitParsed = parseMonetaryAmount(debitRaw);
      const creditParsed = parseMonetaryAmount(creditRaw);

      if (!rowCurrency && debitParsed?.currency) {
        rowCurrency = debitParsed.currency;
      } else if (!rowCurrency && creditParsed?.currency) {
        rowCurrency = creditParsed.currency;
      }

      if (debitParsed && debitParsed.value > 0 && (!creditParsed || creditParsed.value === 0)) {
        amount = debitParsed.value;
        type = 'DEBIT';
      } else if (creditParsed && creditParsed.value > 0 && (!debitParsed || debitParsed.value === 0)) {
        amount = creditParsed.value;
        type = 'CREDIT';
      } else if (debitParsed && debitParsed.value > 0 && creditParsed && creditParsed.value > 0) {
        // Rare malformed row with both columns populated: pick the non-balance amount and flag
        amount = debitParsed.value;
        type = 'DEBIT';
        directionAmbiguous = true;
      } else if ((!isEmptyCell(debitRaw) && debitParsed === null) || (!isEmptyCell(creditRaw) && creditParsed === null)) {
        hadCorruptAmountCell = true;
      }
    }

    if (amount === 0 && columns && columns.amountColIdx !== -1) {
      const amtRaw = row[columns.amountColIdx];
      const parsedAmt = parseMonetaryAmount(amtRaw);
      if (!rowCurrency && parsedAmt?.currency) {
        rowCurrency = parsedAmt.currency;
      }

      if (parsedAmt && parsedAmt.value > 0) {
        amount = parsedAmt.value;
        const explicitFromTypeCol =
          columns.typeColIdx !== -1 ? parseExplicitDirection(row[columns.typeColIdx]) : null;

        if (explicitFromTypeCol) {
          type = explicitFromTypeCol;
        } else if (parsedAmt.explicitType) {
          type = parsedAmt.explicitType;
        } else if (singleAmountUsesSignedConvention && parsedAmt.sign > 0) {
          type = 'CREDIT';
        } else {
          const inferred = inferDirectionFromNarration(primaryNarr || fullRowText);
          type = inferred.type;
          if (!inferred.confident) {
            directionAmbiguous = true;
          }
        }
      } else if (!isEmptyCell(amtRaw) && parsedAmt === null) {
        hadCorruptAmountCell = true;
      }
    }

    // Headerless fallback: ONLY run when no recognized header columns were detected at all
    if (!columns && amount === 0) {
      const numericMatches: Array<{ idx: number; parsed: ParsedMonetaryAmount }> = [];
      for (let c = 0; c < row.length; c++) {
        if (looksLikeStatementDate(row[c])) continue;
        const parsed = parseMonetaryAmount(row[c]);
        if (parsed && parsed.value > 0) {
          numericMatches.push({ idx: c, parsed });
        }
      }
      if (numericMatches.length > 0) {
        // Pick the first monetary column (running balance is typically the rightmost column)
        const chosen = numericMatches[0].parsed;
        amount = chosen.value;
        if (!rowCurrency && chosen.currency) {
          rowCurrency = chosen.currency;
        }
        if (chosen.explicitType) {
          type = chosen.explicitType;
        } else {
          const inferred = inferDirectionFromNarration(primaryNarr || fullRowText);
          type = inferred.type;
          if (!inferred.confident) {
            directionAmbiguous = true;
          }
        }
      }
    }

    // Handle multi-line wrapped narrations (blank date, blank amount, non-empty narration text)
    if (amount === 0 && parsedTimestamp === null && !hadCorruptAmountCell) {
      const continuationText = primaryNarr.trim();
      if (
        continuationText.length >= 2 &&
        candidates.length > 0 &&
        !isNonTransactionStatementRow(continuationText, fullRowText) &&
        (!columns ||
          (columns.balanceColIdx === -1 || isEmptyCell(row[columns.balanceColIdx])))
      ) {
        const prev = candidates[candidates.length - 1];
        if (prev.narration.length + continuationText.length + 1 <= 240) {
          prev.narration = `${prev.narration} ${continuationText}`.trim();
        }
      }
      continue;
    }

    // Count corrupted/unparseable transaction-like rows instead of silently pretending everything parsed cleanly
    if (amount <= 0) {
      if (hadCorruptAmountCell && (parsedTimestamp !== null || primaryNarr.length >= 3)) {
        skippedRowCount++;
      }
      continue;
    }

    // Resolve narration fallback if narration column was missing or blank
    if (!primaryNarr) {
      let bestText = '';
      for (let c = 0; c < row.length; c++) {
        if (
          columns &&
          (c === columns.dateColIdx ||
            c === columns.valueDateColIdx ||
            c === columns.timeColIdx ||
            c === columns.debitColIdx ||
            c === columns.creditColIdx ||
            c === columns.amountColIdx ||
            c === columns.balanceColIdx ||
            c === columns.typeColIdx ||
            c === columns.currencyColIdx)
        ) {
          continue;
        }
        const cellStr = String(row[c] ?? '').trim();
        if (
          cellStr.length > bestText.length &&
          !looksLikeStatementDate(cellStr) &&
          parseMonetaryAmount(cellStr) === null
        ) {
          bestText = cellStr;
        }
      }
      primaryNarr = bestText || 'Bank Statement Item';
    }

    // Avoid turning random non-date footer/metadata lines into transactions when date is missing AND narration is short
    if (parsedTimestamp === null && !columns) {
      continue;
    }

    const colSessionId =
      columns && columns.sessionColIdx !== -1
        ? normalizeUniqueId(String(row[columns.sessionColIdx] ?? ''), 8)
        : null;
    const colTransactionRef =
      columns && columns.refColIdx !== -1
        ? normalizeUniqueId(String(row[columns.refColIdx] ?? ''), 6)
        : null;
    const colAccountId =
      columns && columns.accountColIdx !== -1
        ? normalizeAccountIdentifier(String(row[columns.accountColIdx] ?? ''))
        : null;

    const flags: string[] = [];
    if (directionAmbiguous) {
      flags.push('Direction inferred (verify debit/credit)');
    }
    if (!columns) {
      flags.push('Header row not detected (verify columns)');
    }

    candidates.push({
      amount,
      type,
      narration: primaryNarr,
      timestamp: parsedTimestamp,
      bankName,
      transactionRef: colTransactionRef,
      sessionId: colSessionId,
      accountIdentifier: headerAccountIdentifier || colAccountId,
      currency: rowCurrency,
      flags
    });
  }

  // Determine statement-level currency:
  // 1. If the statement header declared a foreign currency (e.g. USD/GBP/EUR), use it.
  // 2. Else if all currency-tagged rows share one foreign currency and there are no NGN rows
  //    (and header didn't explicitly declare NGN), promote that foreign currency to statement level.
  // 3. Otherwise keep statement currency as 'NGN' so finalizeStatementTransactions isolates
  //    only individual foreign-currency rows in rowCurrencies.
  let resolvedStatementCurrency = headerDetectedCurrency;
  if (!isForeignCurrency(resolvedStatementCurrency)) {
    const distinctRowCurrencies = new Set<string>();
    for (const c of candidates) {
      if (c.currency) distinctRowCurrencies.add(c.currency);
    }
    const hasNgnRow = distinctRowCurrencies.has('NGN');
    const foreignRowCurrencies = Array.from(distinctRowCurrencies).filter((ccy) =>
      isForeignCurrency(ccy)
    );
    if (!headerExplicitlyDeclaredNgn && !hasNgnRow && foreignRowCurrencies.length === 1) {
      const allRowsTaggedOrConsistent = candidates.every(
        (c) => !c.currency || c.currency === foreignRowCurrencies[0]
      );
      if (allRowsTaggedOrConsistent) {
        resolvedStatementCurrency = foreignRowCurrencies[0];
      }
    }
  }

  return finalizeStatementTransactions({
    bankName,
    fileName,
    candidates,
    userName,
    statementAccountIdentifier: headerAccountIdentifier,
    openingBalance,
    closingBalance,
    currency: resolvedStatementCurrency,
    skippedRowCount
  });
}

