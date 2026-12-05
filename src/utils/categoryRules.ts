import { CategoryKey } from '../types';
import {
  getStoredItemSynchronous,
  isPinLockEnabled,
  isSessionLocked,
  ProtectedStorageWriteResult,
  readProtectedStoredItem,
  writeProtectedStoredItem
} from './cryptoStorage';
import type { ProtectedDatasetReadResult } from './storage';

export interface CategoryRule {
  id: string;
  merchantPattern: string;
  category: CategoryKey;
  createdAt: number;
  usageCount: number;
}

const RULES_STORAGE_KEY = 'wealth_habits_category_rules';

function isValidCategoryRule(item: unknown): item is CategoryRule {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const candidate = item as Record<string, unknown>;
  return (
    typeof candidate.merchantPattern === 'string' &&
    candidate.merchantPattern.length > 0 &&
    typeof candidate.category === 'string' &&
    candidate.category.length > 0
  );
}

/**
 * Authenticated read for locally stored learned category rules.
 * Decrypts __WH_ENC__: payloads only when unlocked, validates structure,
 * and never silently treats decryption failures as empty data or overwrites storage.
 */
export async function loadLearnedRulesSafely(): Promise<
  ProtectedDatasetReadResult<CategoryRule[]>
> {
  const result = await readProtectedStoredItem(RULES_STORAGE_KEY);
  if (result.status === 'missing') {
    return { success: true, locked: false, data: [], hasStoredRecord: false };
  }
  if (result.status === 'locked') {
    return {
      success: false,
      locked: true,
      data: [],
      hasStoredRecord: true,
      error: result.error
    };
  }
  if (result.status === 'error' || result.value === null) {
    return {
      success: false,
      locked: false,
      data: [],
      hasStoredRecord: true,
      error:
        result.error ||
        'Could not decrypt locally stored learned rules. Original encrypted records were preserved.'
    };
  }

  try {
    const parsed: unknown = JSON.parse(result.value);
    if (!Array.isArray(parsed) || !parsed.every(isValidCategoryRule)) {
      return {
        success: false,
        locked: false,
        data: [],
        hasStoredRecord: true,
        error:
          'Stored learned category rules failed validation. Original encrypted records were preserved untouched.'
      };
    }

    return {
      success: true,
      locked: false,
      data: parsed,
      hasStoredRecord: true
    };
  } catch {
    return {
      success: false,
      locked: false,
      data: [],
      hasStoredRecord: true,
      error:
        'Stored learned category rules could not be parsed after decryption. Original encrypted records were preserved.'
    };
  }
}

export function getLearnedRules(): CategoryRule[] {
  try {
    const raw = getStoredItemSynchronous(RULES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CategoryRule[]) : [];
  } catch {
    return [];
  }
}

/**
 * Persist learned category rules safely while respecting active PIN encryption.
 * Never writes plaintext to localStorage when PIN lock is enabled.
 */
export async function saveLearnedRulesSafely(
  rules: CategoryRule[]
): Promise<ProtectedStorageWriteResult> {
  return writeProtectedStoredItem(RULES_STORAGE_KEY, JSON.stringify(rules));
}

export function saveLearnedRules(rules: CategoryRule[]): void {
  void saveLearnedRulesSafely(rules);
}

/**
 * Strips Nigerian bank boilerplate (POS PUR, NIP/, TRF TO, MOBILE, long reference IDs,
 * masked card PANs, timestamps, and locations) to isolate the core merchant pattern.
 */
export function cleanPatternText(text: string): string {
  if (!text) return '';

  let cleaned = text.trim();

  // 1. Repeatedly strip common Nigerian banking channel prefixes
  let prev = '';
  while (prev !== cleaned) {
    prev = cleaned;
    cleaned = cleaned.replace(
      /^(?:POS|WEB|PUR|PURCHASE|NIP|TRF|TRANSFER|TO|FROM|VIA|MOBILE|APP|BANKING|USSD|ATM|WDL|WITHDRAWAL|CWDR|CARD|PMT|PAYMENT|BILL|TXN|DR|CR|INWARD|OUTWARD|REF|REMARKS|DESC|DETAILS)\s*[:\/\-\s]+/i,
      ''
    );
  }

  // 2. Strip Nigerian phone numbers and NUBAN account numbers
  cleaned = cleaned.replace(/(?:\+?234|0)[789][01]\d{8}\b/g, ' ');
  cleaned = cleaned.replace(/\b\d{10,11}\b/g, ' ');

  // 3. Strip leading or embedded reference numbers & account numbers (6+ digits)
  cleaned = cleaned.replace(/\b\d{6,}\b/g, ' ');

  // 3. Strip masked card numbers (e.g. 5399****1234 or 5399...1234)
  cleaned = cleaned.replace(/\b\d{4}[*\.]{2,}\d{4}\b/g, ' ');

  // 4. Strip trailing or embedded dates & timestamps (e.g., 23-OCT, 23/10/2026, 14:32:00)
  cleaned = cleaned
    .replace(/\b\d{1,2}[-\/](?:[a-z]{3}|\d{1,2})[-\/]\d{2,4}\b/gi, ' ')
    .replace(/\b\d{1,2}[-\/][a-z]{3}\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/\b(?:on|at)\s+\d{1,2}[-\/][a-z0-9]+\b/gi, ' ');

  // 5. Strip trailing bank metadata / reference tags & channels
  cleaned = cleaned
    .replace(/\b(?:ref|trn|ses|val|dt|stan|term|terminal|auth|seq)\s*[:\/\-=]?\s*[a-z0-9]+\b/gi, ' ')
    .replace(/\b(?:via|by)\s+(?:mobile|ussd|web|pos|atm|nip|app|quickteller|interswitch|paystack|flutterwave)\b/gi, ' ')
    .replace(/\b(?:lagos|abuja|ibadan|ph|portharcourt|kano|ikeja|vi|lekki|ng|nga|nigeria)\b/gi, ' ');

  // 6. Strip trailing isolated reference tokens
  cleaned = cleaned.replace(/[\/\-\s]+(?:ref|trn|ses|stan|auth|term|terminal|val|dt)[\/\-\s]*$/i, '');

  // 6. Normalize punctuation and whitespace to lowercase letters & numbers
  cleaned = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // If stripping preserved a clean merchant pattern of at least 2 chars, use it
  if (cleaned.length >= 2) {
    return cleaned;
  }

  // Fallback to simple normalization if aggressive stripping left nothing
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface CategoryRuleMutationResult {
  rule: CategoryRule | null;
  rules: CategoryRule[];
  writeResult: ProtectedStorageWriteResult;
}

function buildUpdatedRuleList(
  existingRules: CategoryRule[],
  pattern: string,
  category: CategoryKey
): { updatedRule: CategoryRule; nextRules: CategoryRule[] } {
  const existingIndex = existingRules.findIndex((r) => r.merchantPattern === pattern);
  const nextRules = existingRules.map((r) => ({ ...r }));

  let updatedRule: CategoryRule;
  if (existingIndex >= 0) {
    nextRules[existingIndex].category = category;
    nextRules[existingIndex].usageCount += 1;
    updatedRule = nextRules[existingIndex];
  } else {
    updatedRule = {
      id: `rule-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      merchantPattern: pattern,
      category,
      createdAt: Date.now(),
      usageCount: 1
    };
    nextRules.unshift(updatedRule);
  }

  return { updatedRule, nextRules };
}

/**
 * Safely learns or updates a category rule while preserving PIN encryption.
 * Reads existing rules via authenticated read first so valid ciphertext is never
 * overwritten with a partial list if decryption fails or the session is locked.
 */
export async function learnCategoryRuleSafely(
  merchantText: string,
  category: CategoryKey
): Promise<CategoryRuleMutationResult> {
  if (!merchantText || merchantText.trim().length < 3) {
    return {
      rule: null,
      rules: [],
      writeResult: {
        success: false,
        locked: false,
        encrypted: false,
        error: 'Merchant keyword must be at least 3 characters.'
      }
    };
  }
  const pattern = cleanPatternText(merchantText);
  if (!pattern || pattern.length < 2) {
    return {
      rule: null,
      rules: [],
      writeResult: {
        success: false,
        locked: false,
        encrypted: false,
        error: 'Merchant keyword could not be normalized into a valid pattern.'
      }
    };
  }

  if (isPinLockEnabled() && isSessionLocked()) {
    return {
      rule: null,
      rules: [],
      writeResult: {
        success: false,
        locked: true,
        encrypted: false,
        error: 'Session is locked. Unlock with your passcode before updating learned rules.'
      }
    };
  }

  const loaded = await loadLearnedRulesSafely();
  if (!loaded.success) {
    return {
      rule: null,
      rules: [],
      writeResult: {
        success: false,
        locked: loaded.locked,
        encrypted: false,
        error:
          loaded.error ||
          'Could not read existing learned rules. Your previous rules were preserved untouched.'
      }
    };
  }

  const { updatedRule, nextRules } = buildUpdatedRuleList(loaded.data, pattern, category);
  const writeResult = await saveLearnedRulesSafely(nextRules);
  return {
    rule: writeResult.success ? updatedRule : null,
    rules: writeResult.success ? nextRules : loaded.data,
    writeResult
  };
}

/**
 * Automatically learns or updates a category rule for a merchant pattern.
 * When PIN lock is enabled, routes through encrypted safe storage and refuses writes while locked.
 */
export function learnCategoryRule(merchantText: string, category: CategoryKey): CategoryRule | null {
  if (!merchantText || merchantText.trim().length < 3) return null;
  const pattern = cleanPatternText(merchantText);
  if (!pattern || pattern.length < 2) return null;

  if (isPinLockEnabled()) {
    if (isSessionLocked()) {
      return null;
    }
    const { updatedRule } = buildUpdatedRuleList(getLearnedRules(), pattern, category);
    void learnCategoryRuleSafely(merchantText, category);
    return updatedRule;
  }

  const { updatedRule, nextRules } = buildUpdatedRuleList(getLearnedRules(), pattern, category);
  saveLearnedRules(nextRules);
  return updatedRule;
}

export const DEFAULT_CATEGORY_RULES: Array<{ merchantPattern: string; category: CategoryKey }> = [
  // Food & Groceries
  { merchantPattern: 'chowdeck', category: 'FOOD' },
  { merchantPattern: 'glovo', category: 'FOOD' },
  { merchantPattern: 'spar', category: 'FOOD' },
  { merchantPattern: 'swoop', category: 'FOOD' },
  { merchantPattern: 'chicken republic', category: 'FOOD' },
  { merchantPattern: 'shoprite', category: 'FOOD' },
  { merchantPattern: 'amala', category: 'FOOD' },
  { merchantPattern: 'bukka', category: 'FOOD' },
  { merchantPattern: 'kilimanjaro', category: 'FOOD' },
  { merchantPattern: 'domino', category: 'FOOD' },
  { merchantPattern: 'the place', category: 'FOOD' },
  { merchantPattern: 'mama cass', category: 'FOOD' },
  { merchantPattern: 'sweet sensation', category: 'FOOD' },
  { merchantPattern: 'restaurant', category: 'FOOD' },

  // Transport & Mobility
  { merchantPattern: 'bolt', category: 'TRANSPORT' },
  { merchantPattern: 'uber', category: 'TRANSPORT' },
  { merchantPattern: 'indrive', category: 'TRANSPORT' },
  { merchantPattern: 'lagride', category: 'TRANSPORT' },
  { merchantPattern: 'keke', category: 'TRANSPORT' },
  { merchantPattern: 'danfo', category: 'TRANSPORT' },
  { merchantPattern: 'cowry', category: 'TRANSPORT' },
  { merchantPattern: 'air peace', category: 'TRANSPORT' },
  { merchantPattern: 'ibom air', category: 'TRANSPORT' },

  // Power, Fuel & Gas
  { merchantPattern: 'phcn', category: 'POWER_FUEL' },
  { merchantPattern: 'ikedc', category: 'POWER_FUEL' },
  { merchantPattern: 'ekedc', category: 'POWER_FUEL' },
  { merchantPattern: 'buypower', category: 'POWER_FUEL' },
  { merchantPattern: 'total', category: 'POWER_FUEL' },
  { merchantPattern: 'nnpc', category: 'POWER_FUEL' },
  { merchantPattern: 'oando', category: 'POWER_FUEL' },
  { merchantPattern: 'conoil', category: 'POWER_FUEL' },
  { merchantPattern: 'bovas', category: 'POWER_FUEL' },
  { merchantPattern: 'fuel', category: 'POWER_FUEL' },
  { merchantPattern: 'petrol', category: 'POWER_FUEL' },
  { merchantPattern: 'diesel', category: 'POWER_FUEL' },
  { merchantPattern: 'cooking gas', category: 'POWER_FUEL' },

  // Rent & Housing
  { merchantPattern: 'rent', category: 'RENT' },
  { merchantPattern: 'landlord', category: 'RENT' },
  { merchantPattern: 'estate dues', category: 'RENT' },
  { merchantPattern: 'service charge', category: 'RENT' },
  { merchantPattern: 'lawma', category: 'RENT' },

  // Data & Airtime
  { merchantPattern: 'mtn', category: 'DATA_AIRTIME' },
  { merchantPattern: 'airtel', category: 'DATA_AIRTIME' },
  { merchantPattern: 'glo', category: 'DATA_AIRTIME' },
  { merchantPattern: '9mobile', category: 'DATA_AIRTIME' },
  { merchantPattern: 'airtime', category: 'DATA_AIRTIME' },
  { merchantPattern: 'data bundle', category: 'DATA_AIRTIME' },
  { merchantPattern: 'spectranet', category: 'DATA_AIRTIME' },
  { merchantPattern: 'smile', category: 'DATA_AIRTIME' },
  { merchantPattern: 'ipnx', category: 'DATA_AIRTIME' },
  { merchantPattern: 'starlink', category: 'DATA_AIRTIME' },
  { merchantPattern: 'fibre', category: 'DATA_AIRTIME' },
  { merchantPattern: 'fiber', category: 'DATA_AIRTIME' },

  // Family & Support
  { merchantPattern: 'family', category: 'FAMILY' },
  { merchantPattern: 'mum', category: 'FAMILY' },
  { merchantPattern: 'dad', category: 'FAMILY' },
  { merchantPattern: 'mama', category: 'FAMILY' },
  { merchantPattern: 'papa', category: 'FAMILY' },
  { merchantPattern: 'upkeep', category: 'FAMILY' },
  { merchantPattern: 'allowance', category: 'FAMILY' },
  { merchantPattern: 'black tax', category: 'FAMILY' },

  // Health & Personal Care
  { merchantPattern: 'pharmacy', category: 'HEALTH_CARE' },
  { merchantPattern: 'medplus', category: 'HEALTH_CARE' },
  { merchantPattern: 'healthplus', category: 'HEALTH_CARE' },
  { merchantPattern: 'hospital', category: 'HEALTH_CARE' },
  { merchantPattern: 'clinic', category: 'HEALTH_CARE' },
  { merchantPattern: 'gym', category: 'HEALTH_CARE' },
  { merchantPattern: 'fitness', category: 'HEALTH_CARE' },
  { merchantPattern: 'salon', category: 'HEALTH_CARE' },
  { merchantPattern: 'barber', category: 'HEALTH_CARE' },

  // Lifestyle & Outings
  { merchantPattern: 'netflix', category: 'LIFESTYLE' },
  { merchantPattern: 'spotify', category: 'LIFESTYLE' },
  { merchantPattern: 'dstv', category: 'LIFESTYLE' },
  { merchantPattern: 'gotv', category: 'LIFESTYLE' },
  { merchantPattern: 'showmax', category: 'LIFESTYLE' },
  { merchantPattern: 'cinema', category: 'LIFESTYLE' },
  { merchantPattern: 'filmhouse', category: 'LIFESTYLE' },

  // Shopping & Gadgets
  { merchantPattern: 'jumia', category: 'SHOPPING' },
  { merchantPattern: 'konga', category: 'SHOPPING' },
  { merchantPattern: 'aliexpress', category: 'SHOPPING' },
  { merchantPattern: 'shein', category: 'SHOPPING' },
  { merchantPattern: 'slot', category: 'SHOPPING' },
  { merchantPattern: 'pointek', category: 'SHOPPING' },

  // Tithe, Offering & Charity
  { merchantPattern: 'tithe', category: 'GIVING_FAITH' },
  { merchantPattern: 'offering', category: 'GIVING_FAITH' },
  { merchantPattern: 'church', category: 'GIVING_FAITH' },
  { merchantPattern: 'mosque', category: 'GIVING_FAITH' },
  { merchantPattern: 'zakat', category: 'GIVING_FAITH' },
  { merchantPattern: 'charity', category: 'GIVING_FAITH' },

  // Savings & Investments
  { merchantPattern: 'piggyvest', category: 'SAVINGS_INVEST' },
  { merchantPattern: 'cowrywise', category: 'SAVINGS_INVEST' },
  { merchantPattern: 'bamboo', category: 'SAVINGS_INVEST' },
  { merchantPattern: 'risevest', category: 'SAVINGS_INVEST' },
  { merchantPattern: 'trove', category: 'SAVINGS_INVEST' },
  { merchantPattern: 'chaka', category: 'SAVINGS_INVEST' },
  { merchantPattern: 'owealth save', category: 'SAVINGS_INVEST' },

  // Education & Courses
  { merchantPattern: 'school fees', category: 'EDUCATION' },
  { merchantPattern: 'tuition', category: 'EDUCATION' },
  { merchantPattern: 'udemy', category: 'EDUCATION' },
  { merchantPattern: 'coursera', category: 'EDUCATION' },
  { merchantPattern: 'alx', category: 'EDUCATION' },
  { merchantPattern: 'exam', category: 'EDUCATION' },

  // Bank & POS Charges
  { merchantPattern: 'stamp duty', category: 'BANK_CHARGES' },
  { merchantPattern: 'sms alert fee', category: 'BANK_CHARGES' },
  { merchantPattern: 'sms charge', category: 'BANK_CHARGES' },
  { merchantPattern: 'card maintenance', category: 'BANK_CHARGES' },
  { merchantPattern: 'vat', category: 'BANK_CHARGES' },
  { merchantPattern: 'transfer fee', category: 'BANK_CHARGES' },
  { merchantPattern: 'pos charge', category: 'BANK_CHARGES' },
  { merchantPattern: 'emt levy', category: 'BANK_CHARGES' },
  { merchantPattern: 'nip fee', category: 'BANK_CHARGES' },

  // Business & Work
  { merchantPattern: 'inventory', category: 'BUSINESS' },
  { merchantPattern: 'supplier', category: 'BUSINESS' },
  { merchantPattern: 'pos settlement', category: 'BUSINESS' },
  { merchantPattern: 'invoice', category: 'BUSINESS' },

  // Internal / Self Transfer
  { merchantPattern: 'self transfer', category: 'SELF_TRANSFER' },
  { merchantPattern: 'trf to self', category: 'SELF_TRANSFER' },
  { merchantPattern: 'own account', category: 'SELF_TRANSFER' },
  { merchantPattern: 'to my kuda', category: 'SELF_TRANSFER' },
  { merchantPattern: 'to my opay', category: 'SELF_TRANSFER' },
  { merchantPattern: 'internal transfer', category: 'SELF_TRANSFER' }
];

function createDefaultCategoryRuleList(): CategoryRule[] {
  return DEFAULT_CATEGORY_RULES.map((r, i) => ({
    id: `default-${i}`,
    merchantPattern: r.merchantPattern,
    category: r.category,
    createdAt: Date.now(),
    usageCount: 1
  }));
}

export async function resetCategoryRulesToDefaultSafely(): Promise<{
  rules: CategoryRule[];
  writeResult: ProtectedStorageWriteResult;
}> {
  if (isPinLockEnabled() && isSessionLocked()) {
    return {
      rules: [],
      writeResult: {
        success: false,
        locked: true,
        encrypted: false,
        error: 'Session is locked. Unlock with your passcode before resetting learned rules.'
      }
    };
  }
  const seeded = createDefaultCategoryRuleList();
  const writeResult = await saveLearnedRulesSafely(seeded);
  return {
    rules: writeResult.success ? seeded : [],
    writeResult
  };
}

export function resetCategoryRulesToDefault(): CategoryRule[] {
  if (isPinLockEnabled()) {
    if (isSessionLocked()) return [];
    const seeded = createDefaultCategoryRuleList();
    void saveLearnedRulesSafely(seeded);
    return seeded;
  }
  const seeded = createDefaultCategoryRuleList();
  saveLearnedRules(seeded);
  return seeded;
}

export async function removeCategoryRuleSafely(idOrPattern: string): Promise<{
  rules: CategoryRule[];
  writeResult: ProtectedStorageWriteResult;
}> {
  if (isPinLockEnabled() && isSessionLocked()) {
    return {
      rules: [],
      writeResult: {
        success: false,
        locked: true,
        encrypted: false,
        error: 'Session is locked. Unlock with your passcode before removing learned rules.'
      }
    };
  }

  const loaded = await loadLearnedRulesSafely();
  if (!loaded.success) {
    return {
      rules: [],
      writeResult: {
        success: false,
        locked: loaded.locked,
        encrypted: false,
        error:
          loaded.error ||
          'Could not read existing learned rules. Your previous rules were preserved untouched.'
      }
    };
  }

  const filtered = loaded.data.filter(
    (r) => r.id !== idOrPattern && r.merchantPattern !== idOrPattern
  );
  const writeResult = await saveLearnedRulesSafely(filtered);
  return {
    rules: writeResult.success ? filtered : loaded.data,
    writeResult
  };
}

export function removeCategoryRule(idOrPattern: string): void {
  if (isPinLockEnabled()) {
    if (isSessionLocked()) return;
    void removeCategoryRuleSafely(idOrPattern);
    return;
  }
  const rules = getLearnedRules().filter(
    (r) => r.id !== idOrPattern && r.merchantPattern !== idOrPattern
  );
  saveLearnedRules(rules);
}

/**
 * Priority 1 matching: Check user-learned merchant patterns against narration.
 * Matches longest patterns first for high precision.
 */
export function matchLearnedCategory(narration: string): CategoryKey | null {
  if (!narration || !narration.trim()) return null;
  const lower = narration.toLowerCase();
  const cleaned = cleanPatternText(narration);
  const rules = getLearnedRules();

  // Match by longest matching merchant pattern first for precision
  const sorted = [...rules].sort(
    (a, b) => b.merchantPattern.length - a.merchantPattern.length
  );

  for (const rule of sorted) {
    if (!rule.merchantPattern) continue;
    if (lower.includes(rule.merchantPattern) || (cleaned && cleaned.includes(rule.merchantPattern))) {
      return rule.category;
    }
  }

  return null;
}
