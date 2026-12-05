import { ReflectionType, TransactionEntity, UserProfile } from '../types';
import { idbSaveTransactions, idbClearTransactions } from './indexedDbStorage';
import {
  bumpStorageSessionGeneration,
  getStoredItemSynchronous,
  isPinLockEnabled,
  isSessionLocked,
  ProtectedStorageWriteResult,
  readProtectedStoredItem,
  removeProtectedStoredItem,
  writeProtectedStoredItem
} from './cryptoStorage';

const STORAGE_KEYS = {
  TRANSACTIONS: 'wealth_habits_transactions',
  USER_PROFILE: 'wealth_habits_profile',
  ONBOARDING_COMPLETED: 'wealth_habits_onboarding_done',
  SIGN_IN_SKIPPED: 'wealth_habits_signin_skipped',
  ANSWERED_REFLECTIONS: 'wealth_habits_reflections',
  AUTO_PARSE_CLIPBOARD: 'wealth_habits_auto_clipboard',
  CATEGORY_RULES: 'wealth_habits_category_rules',
  DISMISSED_TRANSFER_SUGGESTIONS: 'wealth_habits_dismissed_transfer_suggestions',
  DISMISSED_TRANSFER_PAIRS: 'wealth_habits_dismissed_transfer_pairs',
  LOCAL_DATA_OWNER: 'wealth_habits_local_data_owner',
  UNOWNED_QUARANTINE: 'wealth_habits_unowned_quarantine'
};

export interface LocalDataOwnerMetadata {
  uid: string | null;
  mode: 'firebase' | 'local';
  updatedAt: number;
}

export interface QuarantinedLocalDataEntry {
  quarantinedAt: number;
  reason: 'unowned_legacy_data' | 'offline_local_data';
  triggeredByUid: string;
  encryptedAtQuarantine: boolean;
  keys: {
    transactions?: string;
    reflections?: string;
    profile?: string;
    categoryRules?: string;
  };
}

export interface QuarantinedLocalDataRecord {
  version: 1;
  entries: QuarantinedLocalDataEntry[];
}

export interface LocalAccountClearResult {
  success: boolean;
  localStorageCleared: boolean;
  indexedDbCleared: boolean;
  error?: string;
}

export type LocalOwnershipReconciliationAction =
  | 'matched_owner'
  | 'claimed_empty'
  | 'cleared_previous_user'
  | 'quarantined_unowned'
  | 'cleared_signed_out_user'
  | 'kept_local_offline'
  | 'deferred_locked';

export interface LocalOwnershipReconciliationResult {
  action: LocalOwnershipReconciliationAction;
  canHydrateLocal: boolean;
  ownerUid: string | null;
  quarantinedKeys: string[];
  error?: string;
}

export function getLocalDataOwner(): LocalDataOwnerMetadata | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.LOCAL_DATA_OWNER);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalDataOwnerMetadata> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.mode === 'firebase' && typeof parsed.uid === 'string' && parsed.uid.length > 0) {
      return {
        uid: parsed.uid,
        mode: 'firebase',
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now()
      };
    }
    if (parsed.mode === 'local') {
      return {
        uid: null,
        mode: 'local',
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now()
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function setLocalDataOwner(owner: LocalDataOwnerMetadata | null): void {
  try {
    if (!owner) {
      localStorage.removeItem(STORAGE_KEYS.LOCAL_DATA_OWNER);
      return;
    }
    localStorage.setItem(STORAGE_KEYS.LOCAL_DATA_OWNER, JSON.stringify(owner));
  } catch (err) {
    console.warn('Failed to update local data ownership metadata', err);
  }
}

export function getQuarantinedUnownedLocalData(): QuarantinedLocalDataRecord | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.UNOWNED_QUARANTINE);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<QuarantinedLocalDataRecord> | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      return null;
    }
    return {
      version: 1,
      entries: parsed.entries
    };
  } catch {
    return null;
  }
}

function isNonEmptyStoredPayload(raw: string | null): raw is string {
  if (raw === null) return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  // Treat explicit empty JSON containers as empty only when unencrypted
  if (trimmed === '[]' || trimmed === '{}' || trimmed === 'null') {
    return false;
  }
  return true;
}

/**
 * Inspect whether active localStorage keys hold financial records (plaintext or encrypted).
 */
export function hasActiveLocalFinancialData(): boolean {
  try {
    return (
      isNonEmptyStoredPayload(localStorage.getItem(STORAGE_KEYS.TRANSACTIONS)) ||
      isNonEmptyStoredPayload(localStorage.getItem(STORAGE_KEYS.ANSWERED_REFLECTIONS)) ||
      isNonEmptyStoredPayload(localStorage.getItem(STORAGE_KEYS.CATEGORY_RULES))
    );
  } catch {
    return false;
  }
}

function quarantineRawUnownedLocalFinancialData(params: {
  triggeredByUid: string;
  reason: 'unowned_legacy_data' | 'offline_local_data';
}): { quarantined: boolean; keys: string[] } {
  const rawTransactions = localStorage.getItem(STORAGE_KEYS.TRANSACTIONS);
  const rawReflections = localStorage.getItem(STORAGE_KEYS.ANSWERED_REFLECTIONS);
  const rawProfile = localStorage.getItem(STORAGE_KEYS.USER_PROFILE);
  const rawRules = localStorage.getItem(STORAGE_KEYS.CATEGORY_RULES);

  const keysPayload: QuarantinedLocalDataEntry['keys'] = {};
  const quarantinedKeys: string[] = [];

  if (isNonEmptyStoredPayload(rawTransactions)) {
    keysPayload.transactions = rawTransactions;
    quarantinedKeys.push('transactions');
  }
  if (isNonEmptyStoredPayload(rawReflections)) {
    keysPayload.reflections = rawReflections;
    quarantinedKeys.push('reflections');
  }
  if (isNonEmptyStoredPayload(rawRules)) {
    keysPayload.categoryRules = rawRules;
    quarantinedKeys.push('categoryRules');
  }
  if (quarantinedKeys.length > 0 && isNonEmptyStoredPayload(rawProfile)) {
    keysPayload.profile = rawProfile;
    quarantinedKeys.push('profile');
  }

  if (quarantinedKeys.length === 0) {
    return { quarantined: false, keys: [] };
  }

  const encryptedAtQuarantine = Object.values(keysPayload).some(
    (v) => typeof v === 'string' && v.startsWith('__WH_ENC__:')
  );

  const existing = getQuarantinedUnownedLocalData();
  const nextRecord: QuarantinedLocalDataRecord = {
    version: 1,
    entries: [
      ...(existing?.entries ?? []),
      {
        quarantinedAt: Date.now(),
        reason: params.reason,
        triggeredByUid: params.triggeredByUid,
        encryptedAtQuarantine,
        keys: keysPayload
      }
    ]
  };

  localStorage.setItem(STORAGE_KEYS.UNOWNED_QUARANTINE, JSON.stringify(nextRecord));
  return { quarantined: true, keys: quarantinedKeys };
}

/**
 * Clear all active account-scoped local financial datasets (transactions, reflections,
 * user profile, learned category rules, transfer dismissals, owner metadata, and IndexedDB cache)
 * while preserving onboarding, PIN/biometric security configuration, reminders, custom categories,
 * and any quarantined unowned records. Never touches Firestore cloud records.
 */
export async function clearLocalAccountFinancialData(): Promise<LocalAccountClearResult> {
  if (isPinLockEnabled() && isSessionLocked()) {
    return {
      success: false,
      localStorageCleared: false,
      indexedDbCleared: false,
      error: 'Session is locked. Unlock before modifying locally protected account data.'
    };
  }

  // Immediately invalidate any in-flight async encrypted localStorage or IndexedDB writes
  bumpStorageSessionGeneration();

  const protectedKeysToRemove = [
    STORAGE_KEYS.TRANSACTIONS,
    STORAGE_KEYS.ANSWERED_REFLECTIONS,
    STORAGE_KEYS.USER_PROFILE,
    STORAGE_KEYS.CATEGORY_RULES
  ];

  for (const key of protectedKeysToRemove) {
    const res = removeProtectedStoredItem(key);
    if (!res.success) {
      return {
        success: false,
        localStorageCleared: false,
        indexedDbCleared: false,
        error: res.error || 'Could not clear local account data.'
      };
    }
  }

  try {
    localStorage.removeItem(STORAGE_KEYS.DISMISSED_TRANSFER_SUGGESTIONS);
    localStorage.removeItem(STORAGE_KEYS.DISMISSED_TRANSFER_PAIRS);
    localStorage.removeItem(STORAGE_KEYS.LOCAL_DATA_OWNER);
  } catch (err) {
    console.warn('Could not clear auxiliary local account keys', err);
  }

  const idbResult = await idbClearTransactions();
  if (!idbResult.cleared) {
    return {
      success: false,
      localStorageCleared: true,
      indexedDbCleared: false,
      error:
        idbResult.error ||
        'Local account storage was cleared, but the offline IndexedDB cache could not be cleared.'
    };
  }

  return {
    success: true,
    localStorageCleared: true,
    indexedDbCleared: true
  };
}

/**
 * Establish and enforce explicit local financial data ownership before hydrating local state
 * or subscribing to Firestore.
 *
 * - Never assumes unowned/legacy local data belongs to a newly authenticated Firebase user.
 * - Quarantines unowned local financial records (preserving raw ciphertext if PIN-protected)
 *   without displaying, merging, or uploading them to any cloud account.
 * - Clears another Firebase user's local records on account switch or after sign-out.
 * - Preserves PIN/biometric credentials, onboarding state, and Firestore cloud records.
 */
export async function reconcileLocalDataOwnership(
  targetFirebaseUid: string | null
): Promise<LocalOwnershipReconciliationResult> {
  if (isPinLockEnabled() && isSessionLocked()) {
    return {
      action: 'deferred_locked',
      canHydrateLocal: false,
      ownerUid: null,
      quarantinedKeys: []
    };
  }

  const currentOwner = getLocalDataOwner();

  // Case A: Signed-out / unauthenticated session
  if (!targetFirebaseUid) {
    if (currentOwner?.mode === 'firebase') {
      // Previous Firebase user is no longer signed in -> scrub their local financial data
      const cleared = await clearLocalAccountFinancialData();
      return {
        action: 'cleared_signed_out_user',
        canHydrateLocal: false,
        ownerUid: null,
        quarantinedKeys: [],
        error: cleared.error
      };
    }

    // Pure offline session (no Firebase owner) -> keep local offline data untouched
    return {
      action: 'kept_local_offline',
      canHydrateLocal: true,
      ownerUid: null,
      quarantinedKeys: []
    };
  }

  // Case B: Authenticated Firebase user matches explicit local owner
  if (currentOwner?.mode === 'firebase' && currentOwner.uid === targetFirebaseUid) {
    return {
      action: 'matched_owner',
      canHydrateLocal: true,
      ownerUid: targetFirebaseUid,
      quarantinedKeys: []
    };
  }

  // Case C: Local data explicitly belongs to a DIFFERENT Firebase user (account switch)
  if (currentOwner?.mode === 'firebase' && currentOwner.uid && currentOwner.uid !== targetFirebaseUid) {
    const cleared = await clearLocalAccountFinancialData();
    setLocalDataOwner({
      uid: targetFirebaseUid,
      mode: 'firebase',
      updatedAt: Date.now()
    });
    return {
      action: 'cleared_previous_user',
      canHydrateLocal: false,
      ownerUid: targetFirebaseUid,
      quarantinedKeys: [],
      error: cleared.error
    };
  }

  // Case D: Legacy unowned or offline local data when a Firebase user signs in
  if (hasActiveLocalFinancialData()) {
    const reason = currentOwner?.mode === 'local' ? 'offline_local_data' : 'unowned_legacy_data';
    let quarantinedKeys: string[] = [];
    try {
      const qRes = quarantineRawUnownedLocalFinancialData({
        triggeredByUid: targetFirebaseUid,
        reason
      });
      quarantinedKeys = qRes.keys;
    } catch (err) {
      console.error('Failed to quarantine unowned local financial data', err);
      // Fail closed: still prevent displaying or syncing unowned data into the new account
      return {
        action: 'quarantined_unowned',
        canHydrateLocal: false,
        ownerUid: null,
        quarantinedKeys: [],
        error:
          'Existing unowned local financial records could not be moved into quarantine safely. They were kept untouched and excluded from your signed-in account.'
      };
    }

    const cleared = await clearLocalAccountFinancialData();
    setLocalDataOwner({
      uid: targetFirebaseUid,
      mode: 'firebase',
      updatedAt: Date.now()
    });

    return {
      action: 'quarantined_unowned',
      canHydrateLocal: false,
      ownerUid: targetFirebaseUid,
      quarantinedKeys,
      error: cleared.error
    };
  }

  // Case E: No active local financial data -> clean slate for authenticated user
  const cleared = await clearLocalAccountFinancialData();
  setLocalDataOwner({
    uid: targetFirebaseUid,
    mode: 'firebase',
    updatedAt: Date.now()
  });

  return {
    action: 'claimed_empty',
    canHydrateLocal: false,
    ownerUid: targetFirebaseUid,
    quarantinedKeys: [],
    error: cleared.error
  };
}

export interface ProtectedDatasetReadResult<T> {
  success: boolean;
  locked: boolean;
  data: T;
  hasStoredRecord: boolean;
  error?: string;
}

function isValidTransactionEntity(item: unknown): item is TransactionEntity {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const candidate = item as Record<string, unknown>;
  return (
    typeof candidate.id === 'number' &&
    Number.isFinite(candidate.id) &&
    typeof candidate.amount === 'number' &&
    Number.isFinite(candidate.amount) &&
    (candidate.type === 'DEBIT' || candidate.type === 'CREDIT') &&
    typeof candidate.category === 'string' &&
    typeof candidate.timestamp === 'number' &&
    Number.isFinite(candidate.timestamp)
  );
}

function isValidReflectionRecord(value: unknown): value is Record<string, ReflectionType> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (entry !== 'NEED' && entry !== 'WANT') {
      return false;
    }
  }
  return true;
}

function isValidUserProfile(value: unknown): value is UserProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    (typeof candidate.displayName === 'string' || typeof candidate.email === 'string')
  );
}

export async function loadStoredTransactionsSafely(): Promise<
  ProtectedDatasetReadResult<TransactionEntity[]>
> {
  const result = await readProtectedStoredItem(STORAGE_KEYS.TRANSACTIONS);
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
        'Could not decrypt locally stored transactions. Original encrypted records were preserved.'
    };
  }

  try {
    const parsed: unknown = JSON.parse(result.value);
    if (!Array.isArray(parsed) || !parsed.every(isValidTransactionEntity)) {
      return {
        success: false,
        locked: false,
        data: [],
        hasStoredRecord: true,
        error:
          'Stored transaction data failed validation. Original encrypted records were preserved untouched.'
      };
    }

    const cleaned = parsed.filter(
      (t) => !t.deduplicationHash || !t.deduplicationHash.startsWith('sample-')
    );
    // Preserve unencrypted legacy sample cleanup only when PIN protection is not enabled
    if (cleaned.length !== parsed.length && !result.encrypted && !isPinLockEnabled()) {
      saveStoredTransactions(cleaned);
    }

    return {
      success: true,
      locked: false,
      data: cleaned,
      hasStoredRecord: true
    };
  } catch {
    return {
      success: false,
      locked: false,
      data: [],
      hasStoredRecord: true,
      error:
        'Stored transaction data could not be parsed after decryption. Original encrypted records were preserved.'
    };
  }
}

export async function loadStoredReflectionsSafely(): Promise<
  ProtectedDatasetReadResult<Record<string, ReflectionType>>
> {
  const result = await readProtectedStoredItem(STORAGE_KEYS.ANSWERED_REFLECTIONS);
  if (result.status === 'missing') {
    return { success: true, locked: false, data: {}, hasStoredRecord: false };
  }
  if (result.status === 'locked') {
    return {
      success: false,
      locked: true,
      data: {},
      hasStoredRecord: true,
      error: result.error
    };
  }
  if (result.status === 'error' || result.value === null) {
    return {
      success: false,
      locked: false,
      data: {},
      hasStoredRecord: true,
      error:
        result.error ||
        'Could not decrypt locally stored reflections. Original encrypted records were preserved.'
    };
  }

  try {
    const parsed: unknown = JSON.parse(result.value);
    if (!isValidReflectionRecord(parsed)) {
      return {
        success: false,
        locked: false,
        data: {},
        hasStoredRecord: true,
        error:
          'Stored reflection data failed validation. Original encrypted records were preserved untouched.'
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
      data: {},
      hasStoredRecord: true,
      error:
        'Stored reflection data could not be parsed after decryption. Original encrypted records were preserved.'
    };
  }
}

export async function loadStoredUserProfileSafely(): Promise<
  ProtectedDatasetReadResult<UserProfile | null>
> {
  const result = await readProtectedStoredItem(STORAGE_KEYS.USER_PROFILE);
  if (result.status === 'missing') {
    return { success: true, locked: false, data: null, hasStoredRecord: false };
  }
  if (result.status === 'locked') {
    return {
      success: false,
      locked: true,
      data: null,
      hasStoredRecord: true,
      error: result.error
    };
  }
  if (result.status === 'error' || result.value === null) {
    return {
      success: false,
      locked: false,
      data: null,
      hasStoredRecord: true,
      error:
        result.error ||
        'Could not decrypt locally stored profile. Original encrypted records were preserved.'
    };
  }

  try {
    const parsed: unknown = JSON.parse(result.value);
    if (!isValidUserProfile(parsed)) {
      return {
        success: false,
        locked: false,
        data: null,
        hasStoredRecord: true,
        error:
          'Stored user profile failed validation. Original encrypted records were preserved untouched.'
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
      data: null,
      hasStoredRecord: true,
      error:
        'Stored user profile could not be parsed after decryption. Original encrypted records were preserved.'
    };
  }
}

export function getStoredTransactions(): TransactionEntity[] {
  try {
    const raw = getStoredItemSynchronous(STORAGE_KEYS.TRANSACTIONS);
    if (!raw) {
      return [];
    }
    const parsed: TransactionEntity[] = JSON.parse(raw);
    // Purge any legacy sample mock data that was previously seeded
    const cleaned = parsed.filter(
      (t) => !t.deduplicationHash || !t.deduplicationHash.startsWith('sample-')
    );
    if (cleaned.length !== parsed.length && !isPinLockEnabled()) {
      saveStoredTransactions(cleaned);
      return cleaned;
    }
    return cleaned;
  } catch {
    return [];
  }
}

/**
 * Persist transactions safely while respecting active PIN encryption and returning
 * structured write status. Never writes plaintext to localStorage when PIN lock is enabled.
 */
export async function persistStoredTransactionsSafely(
  transactions: TransactionEntity[]
): Promise<ProtectedStorageWriteResult> {
  const serialized = JSON.stringify(transactions);
  const writeResult = await writeProtectedStoredItem(STORAGE_KEYS.TRANSACTIONS, serialized);
  if (!writeResult.success) {
    return writeResult;
  }
  await idbSaveTransactions(transactions);
  return writeResult;
}

export function saveStoredTransactions(transactions: TransactionEntity[]): void {
  void persistStoredTransactionsSafely(transactions);
}

/**
 * Persist transactions safely while respecting active PIN encryption.
 * Never writes decrypted transaction JSON back to localStorage in plaintext when PIN lock is enabled.
 */
export async function saveStoredTransactionsSafely(
  transactions: TransactionEntity[]
): Promise<boolean> {
  const result = await persistStoredTransactionsSafely(transactions);
  return result.success;
}

export function getStoredUserProfile(): UserProfile | null {
  try {
    const raw = getStoredItemSynchronous(STORAGE_KEYS.USER_PROFILE);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Persist or clear user profile safely while respecting active PIN encryption.
 * Never writes plaintext to localStorage when PIN lock is enabled and never mutates while locked.
 */
export async function saveStoredUserProfileSafely(
  profile: UserProfile | null
): Promise<ProtectedStorageWriteResult> {
  if (!profile) {
    return removeProtectedStoredItem(STORAGE_KEYS.USER_PROFILE);
  }
  return writeProtectedStoredItem(STORAGE_KEYS.USER_PROFILE, JSON.stringify(profile));
}

export function saveStoredUserProfile(profile: UserProfile | null): void {
  void saveStoredUserProfileSafely(profile);
}

export function isOnboardingDone(): boolean {
  return localStorage.getItem(STORAGE_KEYS.ONBOARDING_COMPLETED) === 'true';
}

export function setOnboardingDone(done: boolean): void {
  localStorage.setItem(STORAGE_KEYS.ONBOARDING_COMPLETED, done ? 'true' : 'false');
}

export function isSignInSkipped(): boolean {
  return localStorage.getItem(STORAGE_KEYS.SIGN_IN_SKIPPED) === 'true';
}

export function setSignInSkipped(skipped: boolean): void {
  localStorage.setItem(STORAGE_KEYS.SIGN_IN_SKIPPED, skipped ? 'true' : 'false');
}

export function getStoredReflections(): Record<string, ReflectionType> {
  try {
    const raw = getStoredItemSynchronous(STORAGE_KEYS.ANSWERED_REFLECTIONS);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/**
 * Persist answered Need/Want reflections safely while respecting active PIN encryption.
 * Never writes plaintext to localStorage when PIN lock is enabled.
 */
export async function saveStoredReflectionsSafely(
  reflections: Record<string, ReflectionType>
): Promise<ProtectedStorageWriteResult> {
  return writeProtectedStoredItem(STORAGE_KEYS.ANSWERED_REFLECTIONS, JSON.stringify(reflections));
}

export function saveStoredReflections(reflections: Record<string, ReflectionType>): void {
  void saveStoredReflectionsSafely(reflections);
}

export function clearStatementOnlyData(): number {
  if (isPinLockEnabled() && isSessionLocked()) {
    return 0;
  }
  const current = getStoredTransactions();
  const filtered = current.filter(t => t.source !== 'STATEMENT');
  const removed = current.length - filtered.length;
  void saveStoredTransactionsSafely(filtered);
  return removed;
}

export function clearAllAppData(): void {
  removeProtectedStoredItem(STORAGE_KEYS.TRANSACTIONS);
  removeProtectedStoredItem(STORAGE_KEYS.ANSWERED_REFLECTIONS);
  removeProtectedStoredItem(STORAGE_KEYS.USER_PROFILE);
}

export interface LocalFinancialHistoryClearResult {
  success: boolean;
  localStorageCleared: boolean;
  indexedDbCleared: boolean;
  error?: string;
}

/**
 * Safely clear local financial history (transactions + reflections + IndexedDB cache)
 * while preserving user profile, PIN/biometric security, learned rules, custom categories,
 * reminders, dismissed transfer suggestions, and onboarding state.
 * Never writes decrypted financial records back to localStorage.
 */
export async function clearLocalFinancialHistory(): Promise<LocalFinancialHistoryClearResult> {
  const txRemoved = removeProtectedStoredItem(STORAGE_KEYS.TRANSACTIONS);
  if (!txRemoved.success) {
    return {
      success: false,
      localStorageCleared: false,
      indexedDbCleared: false,
      error:
        txRemoved.error ||
        'Could not remove local financial history from browser storage. Please retry.'
    };
  }

  const reflRemoved = removeProtectedStoredItem(STORAGE_KEYS.ANSWERED_REFLECTIONS);
  if (!reflRemoved.success) {
    return {
      success: false,
      localStorageCleared: false,
      indexedDbCleared: false,
      error:
        reflRemoved.error ||
        'Could not remove local reflections from browser storage. Please retry.'
    };
  }

  const localStorageCleared = true;

  const idbResult = await idbClearTransactions();
  if (!idbResult.cleared) {
    return {
      success: false,
      localStorageCleared,
      indexedDbCleared: false,
      error:
        idbResult.error ||
        'Local storage keys were removed, but the offline transaction cache could not be cleared. Please retry.'
    };
  }

  return {
    success: true,
    localStorageCleared: true,
    indexedDbCleared: true
  };
}
