import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Plus, CheckCircle2, AlertTriangle, X } from 'lucide-react';
import { Navbar, NavTab } from './components/Navbar';
import { Onboarding } from './components/Onboarding';
import { SignInModal } from './components/SignInModal';
import { HomeView } from './components/HomeView';
import { GoalsView } from './components/GoalsView';
import { WealthView } from './components/WealthView';
import { InsightsView } from './components/InsightsView';
import { TransactionsView } from './components/TransactionsView';
import {
  AddImportView,
  StatementBatchFailure,
  StatementReviewOutcome
} from './components/AddImportView';
import { StatementReviewModal } from './components/StatementReviewModal';
import { SettingsView } from './components/SettingsView';
import { PinLockModal } from './components/PinLockModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  CategoryKey,
  ReflectionType,
  StatementParseResult,
  TransactionEntity,
  TransactionType,
  UserProfile
} from './types';
import {
  clearLocalAccountFinancialData,
  clearLocalFinancialHistory,
  LocalAccountClearResult,
  LocalFinancialHistoryClearResult,
  LocalOwnershipReconciliationResult,
  getStoredUserProfile,
  isOnboardingDone,
  loadStoredReflectionsSafely,
  loadStoredTransactionsSafely,
  loadStoredUserProfileSafely,
  persistStoredTransactionsSafely,
  reconcileLocalDataOwnership,
  saveStoredReflectionsSafely,
  saveStoredTransactionsSafely,
  saveStoredUserProfileSafely,
  setOnboardingDone
} from './utils/storage';
import {
  isPinLockEnabled,
  isSessionLocked,
  lockSession
} from './utils/cryptoStorage';
import { migrateIndexedDbCacheForPinLock } from './utils/indexedDbStorage';
import { initDailyReminderCheck } from './utils/reminders';
import { generateInsights } from './utils/insightEngine';
import {
  CategoryRule,
  learnCategoryRuleSafely,
  loadLearnedRulesSafely
} from './utils/categoryRules';
import {
  buildTransactionFingerprint,
  filterOutConfirmedDuplicates
} from './utils/duplicateDetection';
import {
  applyCrossAccountPairSelfTransferUpdates,
  applyHistoricalSelfTransferUpdates,
  ConfirmedTransferPairSelection
} from './utils/historicalTransferReview';
import {
  auth,
  db,
  isFirebaseConfigured,
  onAuthUserChanged,
  mapFirebaseUserToProfile,
  logOut,
  saveTransactionToFirestore,
  deleteTransactionFromFirestore,
  deleteStatementTransactionsFromFirestore,
  deleteAllFinancialHistoryFromFirestore,
  CloudStatementDeletionResult,
  CloudFinancialHistoryDeletionResult,
  saveReflectionToFirestore,
  deleteReflectionFromFirestore,
  createInsightReflectionCoordinator,
  createTransactionDeletionCoordinator,
  subscribeToUserTransactions,
  subscribeToUserReflections
} from './utils/firebase';
import {
  validateTransactionCategory,
  normalizeBankNameForPersistence
} from './utils/firestoreValidation';
import { getStatementStageLabel } from './utils/statementNormalization';
import {
  CloudRetryStateSnapshot,
  createCloudTransactionRetryCoordinator,
  guardStatementTransactionsForNgnLedger
} from './utils/statementPersistence';
import type { User } from 'firebase/auth';

export interface ClearStatementDataResult {
  status: 'success' | 'partial' | 'error' | 'noop';
  localDeletedCount: number;
  cloudDeletedCount: number;
  cloudMatchedCount: number;
  cloudFailedCount: number;
  cloudSyncActive: boolean;
  message: string;
}

/**
 * Merge Firestore snapshot transactions into local state while blocking any statement
 * records that were already deleted in this session from resurrecting via stale snapshots.
 */
export function mergeSnapshotWithoutDeletedStatements(
  prev: TransactionEntity[],
  firestoreTxs: TransactionEntity[],
  deletedStatementIds: Set<number>
): TransactionEntity[] {
  return mergeSnapshotWithoutDeletedTransactions(
    prev,
    firestoreTxs,
    deletedStatementIds,
    new Set<number>()
  );
}

/**
 * Merge Firestore snapshot transactions into local state while blocking both deleted
 * statement transactions and deleted financial-history transactions from resurrecting
 * via stale or latency-compensated onSnapshot callbacks.
 */
export function mergeSnapshotWithoutDeletedTransactions(
  prev: TransactionEntity[],
  firestoreTxs: TransactionEntity[],
  deletedStatementIds: Set<number>,
  deletedTransactionIds: Set<number>
): TransactionEntity[] {
  const map = new Map<number, TransactionEntity>();
  prev.forEach((t) => map.set(t.id, t));
  firestoreTxs.forEach((t) => {
    if (deletedTransactionIds.has(t.id)) {
      return;
    }
    if (t.source === 'STATEMENT' && deletedStatementIds.has(t.id)) {
      return;
    }
    const existing = map.get(t.id);
    map.set(
      t.id,
      existing
        ? {
            ...t,
            deduplicationHash: t.deduplicationHash || existing.deduplicationHash || null,
            transactionRef: t.transactionRef || existing.transactionRef || null,
            sessionId: t.sessionId || existing.sessionId || null,
            accountIdentifier: t.accountIdentifier || existing.accountIdentifier || null
          }
        : t
    );
  });
  return Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Safe Clear Statement Transactions workflow:
 * 1. Deletes verified Firestore STATEMENT records first when signed in.
 * 2. Leaves local records untouched on cloud error or partial cloud batch failure.
 * 3. Removes only source === 'STATEMENT' from in-memory transactions and persists via
 *    PIN-encryption-safe storage (including IndexedDB).
 */
export async function executeClearStatementWorkflow(params: {
  currentTransactions: TransactionEntity[];
  activeUid: string | null;
  deleteCloudStatements: (uid: string) => Promise<CloudStatementDeletionResult>;
  persistRetainedTransactions: (retained: TransactionEntity[]) => Promise<boolean>;
  commitLocalState: (retained: TransactionEntity[]) => void;
  recordDeletedStatementIds: (ids: number[]) => void;
}): Promise<ClearStatementDataResult> {
  const {
    currentTransactions,
    activeUid,
    deleteCloudStatements,
    persistRetainedTransactions,
    commitLocalState,
    recordDeletedStatementIds
  } = params;

  const localStatementTxs = currentTransactions.filter((t) => t.source === 'STATEMENT');
  const retainedTxs = currentTransactions.filter((t) => t.source !== 'STATEMENT');

  let cloudDeletedCount = 0;
  let cloudMatchedCount = 0;

  if (activeUid) {
    const cloudResult = await deleteCloudStatements(activeUid);
    if (cloudResult.deletedIds.length > 0) {
      recordDeletedStatementIds(cloudResult.deletedIds);
    }

    if (!cloudResult.success) {
      return {
        status: cloudResult.partial ? 'partial' : 'error',
        localDeletedCount: 0,
        cloudDeletedCount: cloudResult.deletedCount,
        cloudMatchedCount: cloudResult.matchedCount,
        cloudFailedCount: cloudResult.failedCount,
        cloudSyncActive: true,
        message:
          cloudResult.error ||
          'Could not remove synced statement transactions from cloud storage. Your local records were kept—please retry.'
      };
    }

    cloudDeletedCount = cloudResult.deletedCount;
    cloudMatchedCount = cloudResult.matchedCount;
  } else if (localStatementTxs.length === 0) {
    return {
      status: 'noop',
      localDeletedCount: 0,
      cloudDeletedCount: 0,
      cloudMatchedCount: 0,
      cloudFailedCount: 0,
      cloudSyncActive: false,
      message: 'No statement transactions are available to remove on this device.'
    };
  }

  const deletedLocalIds = localStatementTxs.map((t) => t.id);
  if (deletedLocalIds.length > 0) {
    recordDeletedStatementIds(deletedLocalIds);
  }

  const persisted = await persistRetainedTransactions(retainedTxs);
  if (!persisted) {
    return {
      status: activeUid && cloudDeletedCount > 0 ? 'partial' : 'error',
      localDeletedCount: 0,
      cloudDeletedCount,
      cloudMatchedCount,
      cloudFailedCount: 0,
      cloudSyncActive: Boolean(activeUid),
      message:
        activeUid && cloudDeletedCount > 0
          ? `Removed ${cloudDeletedCount} synced statement transaction${cloudDeletedCount === 1 ? '' : 's'} from cloud storage, but could not update protected local storage. Unlock your passcode vault and retry.`
          : 'Could not update protected local storage while your passcode vault is locked. Unlock your vault and retry.'
    };
  }

  commitLocalState(retainedTxs);

  const localDeletedCount = localStatementTxs.length;
  if (activeUid) {
    if (localDeletedCount === 0 && cloudDeletedCount === 0) {
      return {
        status: 'noop',
        localDeletedCount: 0,
        cloudDeletedCount: 0,
        cloudMatchedCount: 0,
        cloudFailedCount: 0,
        cloudSyncActive: true,
        message: 'No statement transactions were found on this device or in synced cloud storage.'
      };
    }
    return {
      status: 'success',
      localDeletedCount,
      cloudDeletedCount,
      cloudMatchedCount,
      cloudFailedCount: 0,
      cloudSyncActive: true,
      message: `Removed ${localDeletedCount} statement transaction${localDeletedCount === 1 ? '' : 's'} from this device and ${cloudDeletedCount} from synced cloud storage. Manual and SMS transactions were kept.`
    };
  }

  return {
    status: 'success',
    localDeletedCount,
    cloudDeletedCount: 0,
    cloudMatchedCount: 0,
    cloudFailedCount: 0,
    cloudSyncActive: false,
    message: `Removed ${localDeletedCount} statement transaction${localDeletedCount === 1 ? '' : 's'} from this device. Manual and SMS transactions were kept.`
  };
}

export interface ClearFinancialHistoryResult {
  status: 'success' | 'partial' | 'error' | 'noop';
  localDeletedTransactionsCount: number;
  localDeletedReflectionsCount: number;
  cloudDeletedTransactionsCount: number;
  cloudDeletedReflectionsCount: number;
  cloudFailedTransactionsCount: number;
  cloudFailedReflectionsCount: number;
  cloudSyncActive: boolean;
  message: string;
}

/**
 * Cloud-first Clear Financial History workflow:
 * 1. Deletes verified Firestore transactions & reflections first when signed in.
 * 2. Retains local financial history untouched on cloud failure or partial batch failure.
 * 3. Records deleted transaction IDs so stale onSnapshot callbacks cannot restore them.
 * 4. Clears local transactions, reflections, and IndexedDB cache while preserving
 *    authentication, profile, PIN/biometric config, learned rules, custom categories, and reminders.
 */
export async function executeClearFinancialHistoryWorkflow(params: {
  currentTransactions: TransactionEntity[];
  currentReflections: Record<string, ReflectionType>;
  activeUid: string | null;
  deleteCloudFinancialHistory: (uid: string) => Promise<CloudFinancialHistoryDeletionResult>;
  clearLocalHistory: () => Promise<LocalFinancialHistoryClearResult>;
  commitClearedLocalState: () => void;
  recordDeletedTransactionIds: (ids: number[]) => void;
}): Promise<ClearFinancialHistoryResult> {
  const {
    currentTransactions,
    currentReflections,
    activeUid,
    deleteCloudFinancialHistory,
    clearLocalHistory,
    commitClearedLocalState,
    recordDeletedTransactionIds
  } = params;

  const localTransactionsCount = currentTransactions.length;
  const localReflectionsCount = Object.keys(currentReflections).length;

  let cloudDeletedTransactionsCount = 0;
  let cloudDeletedReflectionsCount = 0;

  if (activeUid) {
    const cloudResult = await deleteCloudFinancialHistory(activeUid);
    if (cloudResult.deletedTransactionIds.length > 0) {
      recordDeletedTransactionIds(cloudResult.deletedTransactionIds);
    }

    if (!cloudResult.success) {
      return {
        status: cloudResult.partial ? 'partial' : 'error',
        localDeletedTransactionsCount: 0,
        localDeletedReflectionsCount: 0,
        cloudDeletedTransactionsCount: cloudResult.deletedTransactionsCount,
        cloudDeletedReflectionsCount: cloudResult.deletedReflectionsCount,
        cloudFailedTransactionsCount: cloudResult.failedTransactionsCount,
        cloudFailedReflectionsCount: cloudResult.failedReflectionsCount,
        cloudSyncActive: true,
        message:
          cloudResult.error ||
          'Could not clear your synced financial history from cloud storage. Your local financial history was kept—please retry.'
      };
    }

    cloudDeletedTransactionsCount = cloudResult.deletedTransactionsCount;
    cloudDeletedReflectionsCount = cloudResult.deletedReflectionsCount;
  } else if (localTransactionsCount === 0 && localReflectionsCount === 0) {
    return {
      status: 'noop',
      localDeletedTransactionsCount: 0,
      localDeletedReflectionsCount: 0,
      cloudDeletedTransactionsCount: 0,
      cloudDeletedReflectionsCount: 0,
      cloudFailedTransactionsCount: 0,
      cloudFailedReflectionsCount: 0,
      cloudSyncActive: false,
      message:
        'No financial history was found on this device. Because you are signed out, any cloud records in an account were not affected.'
    };
  }

  const localTxIds = currentTransactions.map((t) => t.id);
  if (localTxIds.length > 0) {
    recordDeletedTransactionIds(localTxIds);
  }

  const localClearResult = await clearLocalHistory();
  if (!localClearResult.success) {
    const hadAnyProgress =
      localClearResult.localStorageCleared ||
      cloudDeletedTransactionsCount > 0 ||
      cloudDeletedReflectionsCount > 0;
    return {
      status: hadAnyProgress ? 'partial' : 'error',
      localDeletedTransactionsCount: 0,
      localDeletedReflectionsCount: 0,
      cloudDeletedTransactionsCount,
      cloudDeletedReflectionsCount,
      cloudFailedTransactionsCount: 0,
      cloudFailedReflectionsCount: 0,
      cloudSyncActive: Boolean(activeUid),
      message:
        localClearResult.error ||
        'Could not finish clearing local financial history from this device. Please retry.'
    };
  }

  commitClearedLocalState();

  if (activeUid) {
    const totalRemoved =
      localTransactionsCount +
      localReflectionsCount +
      cloudDeletedTransactionsCount +
      cloudDeletedReflectionsCount;

    if (totalRemoved === 0) {
      return {
        status: 'noop',
        localDeletedTransactionsCount: 0,
        localDeletedReflectionsCount: 0,
        cloudDeletedTransactionsCount: 0,
        cloudDeletedReflectionsCount: 0,
        cloudFailedTransactionsCount: 0,
        cloudFailedReflectionsCount: 0,
        cloudSyncActive: true,
        message:
          'No financial history was found on this device or in synced cloud storage. Your account and preferences remain intact.'
      };
    }

    return {
      status: 'success',
      localDeletedTransactionsCount: localTransactionsCount,
      localDeletedReflectionsCount: localReflectionsCount,
      cloudDeletedTransactionsCount,
      cloudDeletedReflectionsCount,
      cloudFailedTransactionsCount: 0,
      cloudFailedReflectionsCount: 0,
      cloudSyncActive: true,
      message:
        'Cleared financial history from this device and synced cloud storage. Your account, profile, security lock, rules, custom categories and reminders remain intact.'
    };
  }

  return {
    status: 'success',
    localDeletedTransactionsCount: localTransactionsCount,
    localDeletedReflectionsCount: localReflectionsCount,
    cloudDeletedTransactionsCount: 0,
    cloudDeletedReflectionsCount: 0,
    cloudFailedTransactionsCount: 0,
    cloudFailedReflectionsCount: 0,
    cloudSyncActive: false,
    message:
      'Cleared financial history on this device only. Because you are signed out, any synced cloud records in an account were not deleted. Your profile, security lock, rules, custom categories and reminders remain intact.'
  };
}

interface StatementReviewSession {
  queue: StatementParseResult[];
  totalCount: number;
  completedCount: number;
  savedCount: number;
  outcomes: StatementReviewOutcome[];
  failedFiles: StatementBatchFailure[];
}

const EMPTY_REVIEW_SESSION: StatementReviewSession = {
  queue: [],
  totalCount: 0,
  completedCount: 0,
  savedCount: 0,
  outcomes: [],
  failedFiles: []
};

export interface InitialAppSecurityState {
  onboarded: boolean;
  isPinEnabled: boolean;
  isLocked: boolean;
}

/**
 * Synchronously determines initial onboarding and PIN-lock state before the first React render.
 * Prevents any first-paint flash of onboarding or protected financial views while locked.
 */
export function resolveInitialSecurityState(deps?: {
  readOnboardingDone?: () => boolean;
  readPinLockEnabled?: () => boolean;
  readSessionLocked?: () => boolean;
}): InitialAppSecurityState {
  const readOnboardingDone = deps?.readOnboardingDone ?? isOnboardingDone;
  const readPinLockEnabled = deps?.readPinLockEnabled ?? isPinLockEnabled;
  const readSessionLocked = deps?.readSessionLocked ?? isSessionLocked;

  try {
    if (typeof localStorage === 'undefined') {
      return { onboarded: false, isPinEnabled: false, isLocked: false };
    }
    const onboarded = readOnboardingDone();
    const pinEnabled = readPinLockEnabled();
    const locked = pinEnabled && readSessionLocked();
    return {
      onboarded,
      isPinEnabled: pinEnabled,
      isLocked: locked
    };
  } catch {
    return { onboarded: false, isPinEnabled: false, isLocked: false };
  }
}

export type ProtectedDatasetName =
  | 'transactions'
  | 'reflections'
  | 'profile'
  | 'learnedRules';

export interface LocalHydrationResult {
  success: boolean;
  locked: boolean;
  transactions: TransactionEntity[];
  reflections: Record<string, ReflectionType>;
  profile: UserProfile | null;
  learnedRules: CategoryRule[];
  failedDatasets: ProtectedDatasetName[];
  error?: string;
}

/**
 * Authenticated local-data hydration for all four protected local datasets:
 * transactions, reflections, user profile, and learned category rules.
 * Decrypts __WH_ENC__: records only when unlocked, validates parsed payloads,
 * and never silently treats decryption failures as empty datasets or overwrites storage.
 */
export async function hydrateProtectedLocalDatasets(): Promise<LocalHydrationResult> {
  const [txRes, refRes, profileRes, rulesRes] = await Promise.all([
    loadStoredTransactionsSafely(),
    loadStoredReflectionsSafely(),
    loadStoredUserProfileSafely(),
    loadLearnedRulesSafely()
  ]);

  const failedDatasets: ProtectedDatasetName[] = [];
  if (!txRes.success) failedDatasets.push('transactions');
  if (!refRes.success) failedDatasets.push('reflections');
  if (!profileRes.success) failedDatasets.push('profile');
  if (!rulesRes.success) failedDatasets.push('learnedRules');

  if (failedDatasets.length > 0) {
    const anyLocked = txRes.locked || refRes.locked || profileRes.locked || rulesRes.locked;
    const firstError =
      txRes.error || refRes.error || profileRes.error || rulesRes.error;
    return {
      success: false,
      locked: anyLocked,
      transactions: [],
      reflections: {},
      profile: null,
      learnedRules: [],
      failedDatasets,
      error: anyLocked
        ? 'Your session is locked. Enter your passcode or use biometrics to access locally protected data.'
        : firstError ||
          `Could not decrypt locally protected data (${failedDatasets.join(', ')}). Your original encrypted records were preserved untouched.`
    };
  }

  return {
    success: true,
    locked: false,
    transactions: txRes.data,
    reflections: refRes.data,
    profile: profileRes.data,
    learnedRules: rulesRes.data,
    failedDatasets: []
  };
}

export interface PinLockBoundaryDeps {
  initialLocked: boolean;
  isPinEnabled: () => boolean;
  isSessionLocked: () => boolean;
  lockCryptoSession: () => void;
  getCurrentFirebaseUser: () => User | null;
  isOnboarded?: () => boolean;
  mapProfile: (user: User) => UserProfile;
  getStoredProfile: () => UserProfile | null;
  applyUnlockedProfile: (profile: UserProfile | null, fromFirebase: boolean) => void;
  hydrateLocalData: () => Promise<LocalHydrationResult>;
  clearLocalAccountData?: () => Promise<LocalAccountClearResult>;
  reconcileAccountOwnership?: (uid: string | null) => Promise<LocalOwnershipReconciliationResult>;
  onUnownedDataQuarantined?: (result: LocalOwnershipReconciliationResult) => void;
  onStorageError?: (error: string | null) => void;
  onActiveSessionUidChange?: (uid: string | null) => void;
  scrubSensitiveState: () => void;
  setLockedState: (locked: boolean) => void;
  setHydrationError?: (error: string | null) => void;
  subscribeToTransactions: (
    uid: string,
    onUpdate: (txs: TransactionEntity[]) => void,
    onError?: (message: string) => void
  ) => () => void;
  onTransactionsReceived: (
    txs: TransactionEntity[],
    isStillValid: () => boolean
  ) => void;
  onTransactionsError?: (
    message: string,
    uid: string,
    isStillValid: () => boolean
  ) => void;
  subscribeToReflections?: (
    uid: string,
    onUpdate: (reflections: Record<string, ReflectionType>) => void,
    onError: (message: string) => void
  ) => () => void;
  onReflectionsReceived?: (
    reflections: Record<string, ReflectionType>,
    uid: string,
    isStillValid: () => boolean
  ) => void;
  onReflectionsError?: (
    message: string,
    uid: string,
    isStillValid: () => boolean
  ) => void;
}

export interface AuthStateTransitionResult {
  applied: boolean;
  uid: string | null;
  reconciliation?: LocalOwnershipReconciliationResult | null;
}

export interface PinLockBoundaryController {
  isCurrentlyLocked: () => boolean;
  getGeneration: () => number;
  getActiveSubscribedUid: () => string | null;
  getActiveSessionUid: () => string | null;
  teardownTransactionSubscription: () => void;
  syncTransactionSubscription: (params: {
    onboarded: boolean;
    firebaseUid: string | null;
  }) => boolean;
  handleAuthStateChange: (firebaseUser: User | null) => {
    applied: boolean;
    uid: string | null;
  };
  handleAuthStateChangeAsync: (
    firebaseUser: User | null,
    options?: { onboarded?: boolean }
  ) => Promise<AuthStateTransitionResult>;
  signOutAndIsolate: (performSignOut: () => Promise<void>) => Promise<void>;
  lockNow: () => void;
  handleVisibilityChange: (params: {
    visibilityState: DocumentVisibilityState | string;
    onboarded: boolean;
  }) => boolean;
  handleUnlockSuccess: (params: { onboarded: boolean }) => Promise<boolean>;
  handleOnboardingCompleted: () => Promise<boolean>;
}

export interface VisibilityEventTargetLike {
  visibilityState: DocumentVisibilityState | string;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

/**
 * Registers a document visibilitychange listener that automatically locks an unlocked,
 * onboarded PIN-protected session when the document becomes hidden, and returns a
 * cleanup function to remove the listener on unmount.
 */
export function attachBackgroundVisibilityLock(params: {
  doc: VisibilityEventTargetLike | null | undefined;
  controller: Pick<PinLockBoundaryController, 'handleVisibilityChange'>;
  isOnboarded: () => boolean;
}): () => void {
  const { doc, controller, isOnboarded } = params;
  if (!doc || typeof doc.addEventListener !== 'function') {
    return () => {};
  }

  const onVisibilityChange = () => {
    controller.handleVisibilityChange({
      visibilityState: doc.visibilityState,
      onboarded: isOnboarded()
    });
  };

  doc.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    doc.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

/**
 * Coordinates the local PIN security boundary, session-generation cancellation guard,
 * per-user local data ownership reconciliation, central sign-out isolation,
 * Firebase listener gating, sensitive-state scrubbing on Lock Now/Sign Out/Account Switch,
 * authenticated encrypted local hydration on unlock, and single-subscription enforcement.
 */
export function createPinLockBoundaryController(
  deps: PinLockBoundaryDeps
): PinLockBoundaryController {
  let locked = deps.initialLocked;
  let generation = deps.initialLocked ? 0 : 1;
  let activeUnsubscribe: (() => void) | null = null;
  let activeSubscribedUid: string | null = null;
  let activeSessionUid: string | null = null;
  let latestFirebaseUser: User | null = deps.getCurrentFirebaseUser();
  let hasReconciledSession = false;
  let hasHydratedForOnboarded = false;
  let isSigningOut = false;
  let inFlightAuthUid: string | null | undefined = undefined;
  let inFlightAuthPromise: Promise<AuthStateTransitionResult> | null = null;

  const clearLocalAccountData =
    deps.clearLocalAccountData ?? clearLocalAccountFinancialData;
  const reconcileAccountOwnership =
    deps.reconcileAccountOwnership ?? reconcileLocalDataOwnership;
  const readIsOnboarded = () => (deps.isOnboarded ? deps.isOnboarded() : true);

  const isCurrentlyLocked = () => locked || (deps.isPinEnabled() && deps.isSessionLocked());

  const teardownTransactionSubscription = () => {
    if (activeUnsubscribe) {
      const unsub = activeUnsubscribe;
      activeUnsubscribe = null;
      activeSubscribedUid = null;
      unsub();
    } else {
      activeSubscribedUid = null;
    }
  };

  const syncTransactionSubscription = (params: {
    onboarded: boolean;
    firebaseUid: string | null;
  }): boolean => {
    const { onboarded, firebaseUid } = params;
    const currentUser = latestFirebaseUser ?? deps.getCurrentFirebaseUser();
    const verifiedUid =
      !isSigningOut &&
      hasReconciledSession &&
      firebaseUid &&
      activeSessionUid === firebaseUid &&
      currentUser &&
      currentUser.uid === firebaseUid
        ? firebaseUid
        : null;

    if (!onboarded || isCurrentlyLocked() || !verifiedUid) {
      teardownTransactionSubscription();
      return false;
    }

    if (activeUnsubscribe && activeSubscribedUid === verifiedUid) {
      return true;
    }

    teardownTransactionSubscription();

    const subscribedGeneration = generation;
    let cancelled = false;
    activeSubscribedUid = verifiedUid;

    const isStillValid = () =>
      !cancelled &&
      !isSigningOut &&
      !isCurrentlyLocked() &&
      generation === subscribedGeneration &&
      activeSubscribedUid === verifiedUid &&
      activeSessionUid === verifiedUid &&
      (latestFirebaseUser?.uid ?? deps.getCurrentFirebaseUser()?.uid ?? null) === verifiedUid;

    let rawUnsubscribe: (() => void) | null = null;
    let rawReflectionsUnsubscribe: (() => void) | null = null;
    try {
      rawUnsubscribe = deps.subscribeToTransactions(
        verifiedUid,
        (firestoreTxs) => {
          if (!isStillValid()) {
            return;
          }
          deps.onTransactionsReceived(firestoreTxs, isStillValid);
        },
        (errorMessage) => {
          if (!isStillValid()) {
            return;
          }
          deps.onTransactionsError?.(errorMessage, verifiedUid, isStillValid);
        }
      );

      if (deps.subscribeToReflections) {
        rawReflectionsUnsubscribe = deps.subscribeToReflections(
          verifiedUid,
          (firestoreReflections) => {
            if (!isStillValid()) {
              return;
            }
            deps.onReflectionsReceived?.(firestoreReflections, verifiedUid, isStillValid);
          },
          (errorMessage) => {
            if (!isStillValid()) {
              return;
            }
            deps.onReflectionsError?.(errorMessage, verifiedUid, isStillValid);
          }
        );
      }
    } catch (err) {
      cancelled = true;
      activeSubscribedUid = null;
      if (rawUnsubscribe) {
        try {
          rawUnsubscribe();
        } catch {
          // Best-effort cleanup if transaction listener had already attached
        }
      }
      throw err;
    }

    const safeUnsubscribe = () => {
      if (cancelled) return;
      cancelled = true;
      if (rawUnsubscribe) {
        const unsubTx = rawUnsubscribe;
        rawUnsubscribe = null;
        unsubTx();
      }
      if (rawReflectionsUnsubscribe) {
        const unsubRef = rawReflectionsUnsubscribe;
        rawReflectionsUnsubscribe = null;
        unsubRef();
      }
    };

    activeUnsubscribe = safeUnsubscribe;
    return true;
  };

  const reconcileAndHydrateForUser = async (params: {
    firebaseUser: User | null;
    onboarded: boolean;
    targetGeneration: number;
    strictLockOnHydrationFailure: boolean;
  }): Promise<{
    applied: boolean;
    ok: boolean;
    uid: string | null;
    reconciliation: LocalOwnershipReconciliationResult | null;
    hydrationError?: string;
  }> => {
    const uid = params.firebaseUser ? params.firebaseUser.uid : null;
    const isBlocked = () =>
      params.strictLockOnHydrationFailure
        ? deps.isPinEnabled() && deps.isSessionLocked()
        : isCurrentlyLocked();

    if (isBlocked() || generation !== params.targetGeneration) {
      return { applied: false, ok: false, uid, reconciliation: null };
    }

    const reconciliation = await reconcileAccountOwnership(uid);

    if (isBlocked() || generation !== params.targetGeneration) {
      return { applied: false, ok: false, uid, reconciliation };
    }

    if (reconciliation.action === 'deferred_locked') {
      return { applied: false, ok: false, uid, reconciliation };
    }

    if (reconciliation.error) {
      deps.onStorageError?.(reconciliation.error);
    }

    if (reconciliation.action === 'quarantined_unowned') {
      deps.onUnownedDataQuarantined?.(reconciliation);
    }

    activeSessionUid = reconciliation.ownerUid;
    hasReconciledSession = true;
    deps.onActiveSessionUidChange?.(activeSessionUid);

    let hydratedProfile: UserProfile | null = null;
    if (reconciliation.canHydrateLocal && params.onboarded) {
      const hydrationResult = await deps.hydrateLocalData();

      if (generation !== params.targetGeneration || (deps.isPinEnabled() && deps.isSessionLocked())) {
        return { applied: false, ok: false, uid, reconciliation };
      }

      if (!hydrationResult.success) {
        if (params.strictLockOnHydrationFailure) {
          locked = true;
          activeSessionUid = null;
          hasReconciledSession = false;
          hasHydratedForOnboarded = false;
          deps.onActiveSessionUidChange?.(null);
          teardownTransactionSubscription();
          deps.setHydrationError?.(
            hydrationResult.error ||
              'Could not decrypt locally protected records. Original encrypted data has been preserved.'
          );
          deps.setLockedState(true);
        }
        return {
          applied: false,
          ok: false,
          uid,
          reconciliation,
          hydrationError: hydrationResult.error
        };
      }

      hydratedProfile = hydrationResult.profile;
      hasHydratedForOnboarded = true;
    } else if (params.onboarded) {
      // Non-hydrating transitions (previous user cleared, unowned data quarantined, empty claim,
      // or signed-out user scrubbed) intentionally start with a clean in-memory slate.
      hasHydratedForOnboarded = true;
    }

    if (params.strictLockOnHydrationFailure) {
      locked = false;
      deps.setLockedState(false);
    }

    if (params.firebaseUser && activeSessionUid === params.firebaseUser.uid) {
      deps.applyUnlockedProfile(deps.mapProfile(params.firebaseUser), true);
    } else if (!params.firebaseUser && reconciliation.canHydrateLocal) {
      const resolvedProfile =
        hydratedProfile ?? (deps.isPinEnabled() ? null : deps.getStoredProfile());
      deps.applyUnlockedProfile(resolvedProfile, false);
    } else {
      deps.applyUnlockedProfile(null, false);
    }

    syncTransactionSubscription({
      onboarded: params.onboarded,
      firebaseUid: activeSessionUid
    });

    return {
      applied: true,
      ok: true,
      uid: activeSessionUid,
      reconciliation
    };
  };

  const handleAuthStateChangeAsync = async (
    firebaseUser: User | null,
    options?: { onboarded?: boolean }
  ): Promise<AuthStateTransitionResult> => {
    latestFirebaseUser = firebaseUser;
    const uid = firebaseUser ? firebaseUser.uid : null;

    // Never populate profile state or touch localStorage while locked
    if (isCurrentlyLocked()) {
      generation += 1;
      activeSessionUid = null;
      hasReconciledSession = false;
      hasHydratedForOnboarded = false;
      deps.onActiveSessionUidChange?.(null);
      teardownTransactionSubscription();
      return { applied: false, uid, reconciliation: null };
    }

    // If an explicit sign-out is already tearing down this session and auth fires null,
    // wait for signOutAndIsolate to finish scrubbing before settling.
    if (isSigningOut && uid === null) {
      return { applied: true, uid: null, reconciliation: null };
    }

    // Idempotent deduplication when SignInModal and onAuthStateChanged report the same user
    if (inFlightAuthPromise && inFlightAuthUid === uid) {
      return inFlightAuthPromise;
    }

    const onboarded = options?.onboarded ?? readIsOnboarded();

    if (hasReconciledSession && activeSessionUid === uid && (hasHydratedForOnboarded || !onboarded)) {
      if (firebaseUser) {
        deps.applyUnlockedProfile(deps.mapProfile(firebaseUser), true);
      }
      syncTransactionSubscription({ onboarded, firebaseUid: activeSessionUid });
      return { applied: true, uid: activeSessionUid, reconciliation: null };
    }

    // Account switch or initial auth reconciliation: immediately invalidate prior listeners & state
    const isAccountSwitch = hasReconciledSession && activeSessionUid !== uid;
    const transitionGeneration = ++generation;
    teardownTransactionSubscription();

    if (isAccountSwitch || activeSessionUid !== null) {
      activeSessionUid = null;
      hasReconciledSession = false;
      hasHydratedForOnboarded = false;
      deps.onActiveSessionUidChange?.(null);
      deps.scrubSensitiveState();
    }

    inFlightAuthUid = uid;
    const task = (async (): Promise<AuthStateTransitionResult> => {
      try {
        const res = await reconcileAndHydrateForUser({
          firebaseUser,
          onboarded,
          targetGeneration: transitionGeneration,
          strictLockOnHydrationFailure: false
        });
        return {
          applied: res.applied,
          uid: res.uid,
          reconciliation: res.reconciliation
        };
      } finally {
        if (inFlightAuthUid === uid) {
          inFlightAuthUid = undefined;
          inFlightAuthPromise = null;
        }
      }
    })();

    inFlightAuthPromise = task;
    return task;
  };

  const handleAuthStateChange = (firebaseUser: User | null) => {
    latestFirebaseUser = firebaseUser;
    const uid = firebaseUser ? firebaseUser.uid : null;

    if (isCurrentlyLocked()) {
      generation += 1;
      activeSessionUid = null;
      hasReconciledSession = false;
      hasHydratedForOnboarded = false;
      deps.onActiveSessionUidChange?.(null);
      teardownTransactionSubscription();
      return { applied: false, uid };
    }

    void handleAuthStateChangeAsync(firebaseUser);
    return { applied: true, uid };
  };

  const signOutAndIsolate = async (performSignOut: () => Promise<void>): Promise<void> => {
    isSigningOut = true;
    generation += 1;
    inFlightAuthUid = undefined;
    inFlightAuthPromise = null;
    teardownTransactionSubscription();
    activeSessionUid = null;
    latestFirebaseUser = null;
    hasReconciledSession = false;
    hasHydratedForOnboarded = false;
    deps.onActiveSessionUidChange?.(null);
    deps.scrubSensitiveState();

    try {
      if (!isCurrentlyLocked()) {
        const clearResult = await clearLocalAccountData();
        if (!clearResult.success) {
          deps.onStorageError?.(
            clearResult.error || 'Could not clear all locally stored account data on sign-out.'
          );
        }
      }
      await performSignOut();
    } finally {
      isSigningOut = false;
    }
  };

  const lockNow = () => {
    deps.lockCryptoSession();
    generation += 1;
    locked = true;
    inFlightAuthUid = undefined;
    inFlightAuthPromise = null;
    activeSessionUid = null;
    hasReconciledSession = false;
    hasHydratedForOnboarded = false;
    deps.onActiveSessionUidChange?.(null);
    teardownTransactionSubscription();
    deps.scrubSensitiveState();
    deps.setHydrationError?.(null);
    deps.setLockedState(true);
  };

  const handleVisibilityChange = (params: {
    visibilityState: DocumentVisibilityState | string;
    onboarded: boolean;
  }): boolean => {
    // Only lock when the document transitions to hidden; returning to visible never unlocks
    if (params.visibilityState !== 'hidden') {
      return false;
    }

    // Do not interfere with initial onboarding or users who have not enabled PIN protection
    if (!params.onboarded || !deps.isPinEnabled()) {
      return false;
    }

    // Avoid duplicate lock operations when both the UI boundary and crypto session are already locked
    if (locked && deps.isSessionLocked()) {
      return false;
    }

    lockNow();
    return true;
  };

  const handleUnlockSuccess = async (params: { onboarded: boolean }): Promise<boolean> => {
    // Defense-in-depth: fail closed if the cryptographic session is still locked
    if (deps.isPinEnabled() && deps.isSessionLocked()) {
      locked = true;
      teardownTransactionSubscription();
      deps.setLockedState(true);
      return false;
    }

    const unlockGeneration = ++generation;
    deps.setHydrationError?.(null);
    const activeUser = latestFirebaseUser ?? deps.getCurrentFirebaseUser();

    const res = await reconcileAndHydrateForUser({
      firebaseUser: activeUser,
      onboarded: params.onboarded,
      targetGeneration: unlockGeneration,
      strictLockOnHydrationFailure: true
    });

    return res.ok;
  };

  const handleOnboardingCompleted = async (): Promise<boolean> => {
    if (isCurrentlyLocked()) {
      lockNow();
      return false;
    }
    const activeUser = latestFirebaseUser ?? deps.getCurrentFirebaseUser();
    const res = await handleAuthStateChangeAsync(activeUser, { onboarded: true });
    return res.applied;
  };

  return {
    isCurrentlyLocked,
    getGeneration: () => generation,
    getActiveSubscribedUid: () => activeSubscribedUid,
    getActiveSessionUid: () => activeSessionUid,
    teardownTransactionSubscription,
    syncTransactionSubscription,
    handleAuthStateChange,
    handleAuthStateChangeAsync,
    signOutAndIsolate,
    lockNow,
    handleVisibilityChange,
    handleUnlockSuccess,
    handleOnboardingCompleted
  };
}

export function App() {
  const [initialSecurity] = useState<InitialAppSecurityState>(() => resolveInitialSecurityState());
  const [onboarded, setOnboarded] = useState<boolean>(initialSecurity.onboarded);
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [transactions, setTransactions] = useState<TransactionEntity[]>([]);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [answeredReflections, setAnsweredReflections] = useState<Record<string, ReflectionType>>({});
  const [isSignInModalOpen, setIsSignInModalOpen] = useState<boolean>(false);
  const [firebaseUid, setFirebaseUid] = useState<string | null>(() => auth?.currentUser?.uid ?? null);

  // Sequential Statement Review Queue State
  const [reviewSession, setReviewSession] = useState<StatementReviewSession>(EMPTY_REVIEW_SESSION);
  const reviewSessionRef = useRef<StatementReviewSession>(EMPTY_REVIEW_SESSION);
  const pendingEncryptedCountRef = useRef<number>(0);
  const maxTxIdRef = useRef<number>(0);
  const transactionsRef = useRef<TransactionEntity[]>([]);
  transactionsRef.current = transactions;
  const reflectionsRef = useRef<Record<string, ReflectionType>>({});
  reflectionsRef.current = answeredReflections;
  const onboardedRef = useRef<boolean>(onboarded);
  onboardedRef.current = onboarded;
  const isClearingStatementsRef = useRef<boolean>(false);
  const isClearingFinancialHistoryRef = useRef<boolean>(false);
  const deletedStatementIdsRef = useRef<Set<number>>(new Set());
  const deletedTransactionIdsRef = useRef<Set<number>>(new Set());
  const reflectionCoordinatorRef = useRef<ReturnType<
    typeof createInsightReflectionCoordinator
  > | null>(null);
  const transactionDeletionCoordinatorRef = useRef<ReturnType<
    typeof createTransactionDeletionCoordinator
  > | null>(null);
  const cloudRetryCoordinatorRef = useRef<ReturnType<
    typeof createCloudTransactionRetryCoordinator
  > | null>(null);
  const [cloudRetryState, setCloudRetryState] = useState<CloudRetryStateSnapshot>({
    pendingCount: 0,
    isRetrying: false,
    pendingUid: null
  });
  const [completedBatchBanner, setCompletedBatchBanner] = useState<{
    outcomes: StatementReviewOutcome[];
    failedFiles: StatementBatchFailure[];
  } | null>(null);

  // Security Lock State (initialized synchronously before first render)
  const [isPinEnabled, setIsPinEnabled] = useState<boolean>(initialSecurity.isPinEnabled);
  const [isLocked, setIsLocked] = useState<boolean>(initialSecurity.isLocked);
  const [hydrationError, setHydrationError] = useState<string | null>(null);
  const [storageWriteError, setStorageWriteError] = useState<string | null>(null);
  const [storageErrorSource, setStorageErrorSource] = useState<'local' | 'cloud' | null>(null);
  const storageErrorSourceRef = useRef<'local' | 'cloud' | null>(null);
  const [quarantinedNotice, setQuarantinedNotice] = useState<string | null>(null);
  const [learnedRules, setLearnedRules] = useState<CategoryRule[]>([]);
  const [hydrationRevision, setHydrationRevision] = useState<number>(0);

  const commitReviewSession = useCallback((next: StatementReviewSession) => {
    reviewSessionRef.current = next;
    setReviewSession(next);
  }, []);

  const handlePendingEncryptedCountChange = useCallback((count: number) => {
    pendingEncryptedCountRef.current = count;
  }, []);

  // Keep max transaction ID ref updated against loaded storage and Firestore snapshots
  useEffect(() => {
    let maxId = maxTxIdRef.current;
    for (const tx of transactions) {
      if (tx.id > maxId) maxId = tx.id;
    }
    maxTxIdRef.current = maxId;
  }, [transactions]);

  const allocateTransactionIds = useCallback((count: number): number[] => {
    const startId = Math.max(Date.now(), maxTxIdRef.current + 1);
    maxTxIdRef.current = startId + Math.max(count, 1) - 1;
    return Array.from({ length: count }, (_, idx) => startId + idx);
  }, []);

  // Reload and decrypt all four protected local datasets when unlocked
  const reloadDataFromStorage = useCallback(async (): Promise<LocalHydrationResult> => {
    if (isPinLockEnabled() && isSessionLocked()) {
      return {
        success: false,
        locked: true,
        transactions: [],
        reflections: {},
        profile: null,
        learnedRules: [],
        failedDatasets: ['transactions', 'reflections', 'profile', 'learnedRules'],
        error: 'Session is locked. Unlock to access protected local data.'
      };
    }

    const startGeneration = lockBoundaryRef.current?.getGeneration() ?? 0;
    const result = await hydrateProtectedLocalDatasets();

    // Ignore stale hydration completion if session locked or rotated while decrypting
    if (
      (isPinLockEnabled() && isSessionLocked()) ||
      (lockBoundaryRef.current && lockBoundaryRef.current.getGeneration() !== startGeneration)
    ) {
      return {
        success: false,
        locked: true,
        transactions: [],
        reflections: {},
        profile: null,
        learnedRules: [],
        failedDatasets: [],
        error: 'Session locked while loading local data.'
      };
    }

    if (!result.success) {
      setHydrationError(
        result.error ||
          'Could not decrypt locally protected data. Your original encrypted records were preserved.'
      );
      return result;
    }

    setHydrationError(null);
    transactionsRef.current = result.transactions;
    reflectionsRef.current = result.reflections;
    setTransactions(result.transactions);
    setAnsweredReflections(result.reflections);
    setUserProfile(result.profile);
    setLearnedRules(result.learnedRules);
    setHydrationRevision((rev) => rev + 1);

    // Ensure any legacy plaintext IndexedDB transaction cache from prior versions is purged
    // once authenticated under PIN protection, without modifying authoritative localStorage.
    if (isPinLockEnabled() && !isSessionLocked()) {
      void migrateIndexedDbCacheForPinLock().then((migration) => {
        if (!migration.secure && !lockBoundaryRef.current?.isCurrentlyLocked()) {
          setStorageWriteError(
            migration.error ||
              'Could not clear legacy plaintext transactions from the offline IndexedDB cache. Your encrypted localStorage records remain intact.'
          );
        }
      });
    }

    return result;
  }, []);

  const reportStorageError = useCallback((message: string | null, source: 'local' | 'cloud') => {
    if (!message) {
      if (storageErrorSourceRef.current === source || storageErrorSourceRef.current === null) {
        storageErrorSourceRef.current = null;
        setStorageErrorSource(null);
        setStorageWriteError(null);
      }
      return;
    }
    storageErrorSourceRef.current = source;
    setStorageErrorSource(source);
    setStorageWriteError(message);
  }, []);

  const clearAllStorageErrors = useCallback(() => {
    storageErrorSourceRef.current = null;
    setStorageErrorSource(null);
    setStorageWriteError(null);
  }, []);

  const scrubSensitiveInMemoryState = useCallback(() => {
    transactionsRef.current = [];
    reflectionsRef.current = {};
    reviewSessionRef.current = EMPTY_REVIEW_SESSION;
    pendingEncryptedCountRef.current = 0;
    maxTxIdRef.current = 0;
    deletedStatementIdsRef.current.clear();
    deletedTransactionIdsRef.current.clear();
    reflectionCoordinatorRef.current?.reset();
    transactionDeletionCoordinatorRef.current?.reset();
    cloudRetryCoordinatorRef.current?.reset();
    setCloudRetryState({ pendingCount: 0, isRetrying: false, pendingUid: null });
    setTransactions([]);
    setAnsweredReflections({});
    setUserProfile(null);
    setLearnedRules([]);
    setHydrationRevision((rev) => rev + 1);
    setReviewSession(EMPTY_REVIEW_SESSION);
    setCompletedBatchBanner(null);
    clearAllStorageErrors();
    setQuarantinedNotice(null);
    setIsSignInModalOpen(false);
  }, [clearAllStorageErrors]);

  const persistTransactionsProtected = useCallback(
    (nextTxs: TransactionEntity[]) => {
      const writeGeneration = lockBoundaryRef.current?.getGeneration() ?? 0;
      void persistStoredTransactionsSafely(nextTxs).then((res) => {
        if (
          lockBoundaryRef.current?.isCurrentlyLocked() ||
          (lockBoundaryRef.current && lockBoundaryRef.current.getGeneration() !== writeGeneration)
        ) {
          return;
        }
        if (!res.success) {
          reportStorageError(
            res.error ||
              'Could not save transactions safely to local storage. Existing protected records remain intact.',
            'local'
          );
        } else {
          reportStorageError(null, 'local');
        }
      });
    },
    [reportStorageError]
  );

  const persistReflectionsProtected = useCallback(
    (nextReflections: Record<string, ReflectionType>) => {
      const writeGeneration = lockBoundaryRef.current?.getGeneration() ?? 0;
      void saveStoredReflectionsSafely(nextReflections).then((res) => {
        if (
          lockBoundaryRef.current?.isCurrentlyLocked() ||
          (lockBoundaryRef.current && lockBoundaryRef.current.getGeneration() !== writeGeneration)
        ) {
          return;
        }
        if (!res.success) {
          reportStorageError(
            res.error ||
              'Could not save reflections safely to local storage. Existing protected records remain intact.',
            'local'
          );
        } else {
          reportStorageError(null, 'local');
        }
      });
    },
    [reportStorageError]
  );

  const persistProfileProtected = useCallback(
    (nextProfile: UserProfile | null) => {
      const writeGeneration = lockBoundaryRef.current?.getGeneration() ?? 0;
      void saveStoredUserProfileSafely(nextProfile).then((res) => {
        if (
          lockBoundaryRef.current?.isCurrentlyLocked() ||
          (lockBoundaryRef.current && lockBoundaryRef.current.getGeneration() !== writeGeneration)
        ) {
          return;
        }
        if (!res.success) {
          reportStorageError(
            res.error ||
              'Could not save profile safely to local storage. Existing protected records remain intact.',
            'local'
          );
        } else {
          reportStorageError(null, 'local');
        }
      });
    },
    [reportStorageError]
  );

  const persistLearnedRuleProtected = useCallback(
    (narration: string, category: CategoryKey) => {
      const writeGeneration = lockBoundaryRef.current?.getGeneration() ?? 0;
      void learnCategoryRuleSafely(narration, category).then(({ rules, writeResult }) => {
        if (
          lockBoundaryRef.current?.isCurrentlyLocked() ||
          (lockBoundaryRef.current && lockBoundaryRef.current.getGeneration() !== writeGeneration)
        ) {
          return;
        }
        if (writeResult.success) {
          setLearnedRules(rules);
          reportStorageError(null, 'local');
        } else {
          reportStorageError(
            writeResult.error ||
              'Could not save learned category rule safely. Existing protected records remain intact.',
            'local'
          );
        }
      });
    },
    [reportStorageError]
  );

  const applyUnlockedProfile = useCallback(
    (profile: UserProfile | null, fromFirebase: boolean) => {
      setUserProfile(profile);
      // Persist via safe protected storage (encrypted when PIN lock is enabled; refused if locked)
      if (fromFirebase && profile) {
        persistProfileProtected(profile);
      }
    },
    [persistProfileProtected]
  );

  const lockBoundaryRef = useRef<PinLockBoundaryController | null>(null);
  if (!lockBoundaryRef.current) {
    lockBoundaryRef.current = createPinLockBoundaryController({
      initialLocked: initialSecurity.isLocked,
      isPinEnabled: isPinLockEnabled,
      isSessionLocked,
      lockCryptoSession: lockSession,
      getCurrentFirebaseUser: () => auth?.currentUser ?? null,
      isOnboarded: () => onboardedRef.current,
      mapProfile: mapFirebaseUserToProfile,
      getStoredProfile: getStoredUserProfile,
      applyUnlockedProfile,
      hydrateLocalData: reloadDataFromStorage,
      clearLocalAccountData: clearLocalAccountFinancialData,
      reconcileAccountOwnership: reconcileLocalDataOwnership,
      onUnownedDataQuarantined: (reconciliation) => {
        if (reconciliation.quarantinedKeys.length > 0) {
          setQuarantinedNotice(
            'Pre-existing local financial records on this browser had no verified account owner, so they were safely quarantined and excluded from your signed-in account.'
          );
        }
      },
      onStorageError: (msg) => reportStorageError(msg, 'local'),
      onActiveSessionUidChange: setFirebaseUid,
      scrubSensitiveState: scrubSensitiveInMemoryState,
      setLockedState: setIsLocked,
      setHydrationError,
      subscribeToTransactions: (uid, onUpdate, onError) =>
        subscribeToUserTransactions(uid, onUpdate, onError),
      onTransactionsReceived: (firestoreTxs, isStillValid) => {
        if (!isStillValid() || !firestoreTxs || firestoreTxs.length === 0) {
          return;
        }
        setTransactions((prev) => {
          if (!isStillValid()) {
            return prev;
          }
          const merged = mergeSnapshotWithoutDeletedTransactions(
            prev,
            firestoreTxs,
            deletedStatementIdsRef.current,
            deletedTransactionIdsRef.current
          );
          transactionsRef.current = merged;
          persistTransactionsProtected(merged);
          return merged;
        });
      },
      onTransactionsError: (errorMessage, _uid, isStillValid) => {
        if (!isStillValid()) {
          return;
        }
        reportStorageError(errorMessage, 'cloud');
      },
      subscribeToReflections: (uid, onUpdate, onError) =>
        subscribeToUserReflections(uid, onUpdate, onError),
      onReflectionsReceived: (cloudReflections, uid, isStillValid) => {
        if (!isStillValid()) {
          return;
        }
        getInsightReflectionCoordinator().applyCloudSnapshot(cloudReflections, uid);
      },
      onReflectionsError: (errorMessage, uid, isStillValid) => {
        if (!isStillValid()) {
          return;
        }
        getInsightReflectionCoordinator().handleCloudSubscriptionError(errorMessage, uid);
      }
    });
  }

  // Verified active cloud UID: requires unlocked session, reconciled ownership, and matching Firebase user
  const getVerifiedCloudUid = useCallback((): string | null => {
    const boundary = lockBoundaryRef.current;
    if (!boundary || boundary.isCurrentlyLocked()) return null;
    const sessionUid = boundary.getActiveSessionUid();
    const authUid = auth?.currentUser?.uid ?? null;
    if (!sessionUid || !authUid || sessionUid !== authUid) return null;
    return authUid;
  }, []);

  // Listen to Firebase Auth state (reconciles local data ownership before hydrating or subscribing)
  useEffect(() => {
    const boundary = lockBoundaryRef.current!;
    const unsubscribe = onAuthUserChanged((firebaseUser) => {
      void boundary.handleAuthStateChangeAsync(firebaseUser, {
        onboarded: onboardedRef.current
      });
    });
    return () => unsubscribe();
  }, []);

  // Gate Firestore real-time transaction subscription behind onboarding + reconciled unlocked session
  useEffect(() => {
    lockBoundaryRef.current?.syncTransactionSubscription({
      onboarded,
      firebaseUid
    });
  }, [onboarded, isLocked, firebaseUid]);

  // Always tear down any active Firestore subscription on App unmount
  useEffect(() => {
    const boundary = lockBoundaryRef.current;
    return () => {
      boundary?.teardownTransactionSubscription();
    };
  }, []);

  // Automatically lock unlocked PIN-protected sessions when the browser document becomes hidden
  useEffect(() => {
    const boundary = lockBoundaryRef.current;
    if (!boundary || typeof document === 'undefined') {
      return;
    }
    return attachBackgroundVisibilityLock({
      doc: document,
      controller: boundary,
      isOnboarded: () => onboardedRef.current
    });
  }, []);

  // Gentle Evening Cash & POS Check-In Reminders
  useEffect(() => {
    const cleanup = initDailyReminderCheck(() => {
      if (!lockBoundaryRef.current?.isCurrentlyLocked()) {
        setActiveTab('add');
      }
    });
    return cleanup;
  }, []);

  // Handle Unlocked callback from PinLockModal
  const handleSessionUnlocked = useCallback(async () => {
    await lockBoundaryRef.current?.handleUnlockSuccess({
      onboarded: onboardedRef.current
    });
  }, []);

  // Handle Manual Lock Now (from Navbar or Settings)
  const handleLockNow = useCallback(() => {
    lockBoundaryRef.current?.lockNow();
  }, []);

  // Sync transactions to protected storage
  const updateTransactions = (newTxs: TransactionEntity[]) => {
    transactionsRef.current = newTxs;
    setTransactions(newTxs);
    persistTransactionsProtected(newTxs);
  };

  // Sync reflections to React state and (when confirmed) protected local storage
  const updateReflections = (
    newReflections: Record<string, ReflectionType>,
    persistToStorage: boolean = true
  ) => {
    reflectionsRef.current = newReflections;
    setAnsweredReflections(newReflections);
    if (persistToStorage) {
      persistReflectionsProtected(newReflections);
    }
  };

  // Dynamic Insights calculation
  const insights = useMemo(() => {
    return generateInsights(transactions, answeredReflections);
  }, [transactions, answeredReflections]);

  const getVerifiedCloudUidRef = useRef(getVerifiedCloudUid);
  getVerifiedCloudUidRef.current = getVerifiedCloudUid;

  const getInsightReflectionCoordinator = () => {
    if (!reflectionCoordinatorRef.current) {
      reflectionCoordinatorRef.current = createInsightReflectionCoordinator({
        getVerifiedCloudUid: () => getVerifiedCloudUidRef.current(),
        getCurrentReflections: () => reflectionsRef.current,
        applyLocalReflections: (next, persistToStorage) => {
          updateReflections(next, persistToStorage);
        },
        persistReflectionsOnly: (next) => {
          persistReflectionsProtected(next);
        },
        getCurrentTransactions: () => transactionsRef.current,
        applyLocalTransactions: (next, persistToStorage) => {
          transactionsRef.current = next;
          setTransactions(next);
          if (persistToStorage) {
            persistTransactionsProtected(next);
          }
        },
        saveReflection: (uid, id, refl) => saveReflectionToFirestore(uid, id, refl),
        deleteReflection: (uid, id) => deleteReflectionFromFirestore(uid, id),
        saveTransaction: (uid, tx) => saveTransactionToFirestore(uid, tx),
        onError: (message) => reportStorageError(message, 'cloud')
      });
    }
    return reflectionCoordinatorRef.current;
  };

  const getTransactionDeletionCoordinator = () => {
    if (!transactionDeletionCoordinatorRef.current) {
      transactionDeletionCoordinatorRef.current = createTransactionDeletionCoordinator({
        getVerifiedCloudUid: () => getVerifiedCloudUidRef.current(),
        getSessionGeneration: () => lockBoundaryRef.current?.getGeneration() ?? 0,
        getCurrentTransactions: () => transactionsRef.current,
        applyLocalTransactions: (next, persistToStorage) => {
          transactionsRef.current = next;
          setTransactions(next);
          if (persistToStorage) {
            persistTransactionsProtected(next);
          }
        },
        persistTransactionsOnly: (next) => {
          persistTransactionsProtected(next);
        },
        recordDeletedTransactionId: (txId) => {
          deletedTransactionIdsRef.current.add(txId);
        },
        unrecordDeletedTransactionId: (txId) => {
          deletedTransactionIdsRef.current.delete(txId);
        },
        deleteFromCloud: (uid, txId) => deleteTransactionFromFirestore(uid, txId),
        onError: (message) => reportStorageError(message, 'cloud')
      });
    }
    return transactionDeletionCoordinatorRef.current;
  };

  // Handle Reflection Answer (create, update, or clear in both local state and Firestore)
  const handleAnswerReflection = (insightId: string, relatedTxId?: number, reflection?: ReflectionType) => {
    void getInsightReflectionCoordinator().applyReflectionChange({
      insightId,
      relatedTxId,
      reflection
    });
  };

  const getCloudRetryCoordinator = useCallback(() => {
    if (!cloudRetryCoordinatorRef.current) {
      cloudRetryCoordinatorRef.current = createCloudTransactionRetryCoordinator({
        getVerifiedCloudUid: () => getVerifiedCloudUidRef.current(),
        getSessionGeneration: () => lockBoundaryRef.current?.getGeneration() ?? 0,
        saveTransaction: (uid, tx) => saveTransactionToFirestore(uid, tx),
        onError: (message) => {
          if (message) {
            reportStorageError(message, 'cloud');
          } else if (storageErrorSourceRef.current === 'cloud') {
            clearAllStorageErrors();
          }
        },
        onStateChange: (snapshot) => {
          setCloudRetryState(snapshot);
        }
      });
    }
    return cloudRetryCoordinatorRef.current;
  }, [clearAllStorageErrors, reportStorageError]);

  const syncTransactionWithFeedback = useCallback(
    (cloudUid: string, tx: TransactionEntity) => {
      void getCloudRetryCoordinator().syncBatch(cloudUid, [tx]);
    },
    [getCloudRetryCoordinator]
  );

  const handleRetryFailedCloudSaves = useCallback(() => {
    void getCloudRetryCoordinator().retryFailed();
  }, [getCloudRetryCoordinator]);

  // Handle Toggle Reflection directly on a transaction
  const handleToggleTransactionReflection = (tx: TransactionEntity, reflection: ReflectionType) => {
    const newReflection = tx.reflection === reflection ? null : reflection;
    const updatedTxs = transactions.map((t) =>
      t.id === tx.id ? { ...t, reflection: newReflection } : t
    );
    updateTransactions(updatedTxs);

    const target = updatedTxs.find((t) => t.id === tx.id);
    const cloudUid = getVerifiedCloudUid();
    if (target && cloudUid) {
      syncTransactionWithFeedback(cloudUid, target);
    }
  };

  // Update Category for a transaction
  const handleUpdateCategory = (transactionId: number, category: CategoryKey) => {
    const categoryCheck = validateTransactionCategory(category);
    if (!categoryCheck.valid) {
      setStorageWriteError(categoryCheck.error);
      return;
    }

    const validatedCategory = categoryCheck.value as CategoryKey;
    const updatedTxs = transactions.map((t) =>
      t.id === transactionId ? { ...t, category: validatedCategory } : t
    );
    updateTransactions(updatedTxs);

    const target = updatedTxs.find((t) => t.id === transactionId);
    if (target) {
      if (target.narration && target.narration.trim().length >= 3) {
        persistLearnedRuleProtected(target.narration, validatedCategory);
      }
      const cloudUid = getVerifiedCloudUid();
      if (cloudUid) {
        syncTransactionWithFeedback(cloudUid, target);
      }
    }
  };

  // Reclassify user-confirmed historical internal transfers without altering other fields
  const handleConfirmHistoricalSelfTransfers = useCallback(
    (selectedIds: number[]) => {
      if (!selectedIds || selectedIds.length === 0) return;

      const { updatedTransactions, changedTransactions } = applyHistoricalSelfTransferUpdates(
        transactionsRef.current,
        selectedIds
      );
      if (changedTransactions.length === 0) return;

      transactionsRef.current = updatedTransactions;
      setTransactions(updatedTransactions);
      persistTransactionsProtected(updatedTransactions);

      const cloudUid = getVerifiedCloudUid();
      if (cloudUid) {
        changedTransactions.forEach((tx) => {
          syncTransactionWithFeedback(cloudUid, tx);
        });
      }
    },
    [getVerifiedCloudUid, persistTransactionsProtected, syncTransactionWithFeedback]
  );

  // Reclassify user-confirmed cross-account internal transfer pairs atomically
  const handleConfirmCrossAccountTransferPairs = useCallback(
    (selectedPairs: ConfirmedTransferPairSelection[]) => {
      if (!selectedPairs || selectedPairs.length === 0) return;

      const { updatedTransactions, changedTransactions } = applyCrossAccountPairSelfTransferUpdates(
        transactionsRef.current,
        selectedPairs,
        userProfile?.displayName
      );
      if (changedTransactions.length === 0) return;

      transactionsRef.current = updatedTransactions;
      setTransactions(updatedTransactions);
      persistTransactionsProtected(updatedTransactions);

      const cloudUid = getVerifiedCloudUid();
      if (cloudUid) {
        changedTransactions.forEach((tx) => {
          syncTransactionWithFeedback(cloudUid, tx);
        });
      }
    },
    [userProfile?.displayName, getVerifiedCloudUid, persistTransactionsProtected, syncTransactionWithFeedback]
  );

  // Delete single transaction (cloud-confirmed with rollback when signed in; immediate local delete in guest mode)
  const handleDeleteTransaction = (transactionId: number) => {
    void getTransactionDeletionCoordinator().deleteTransaction(transactionId);
  };

  // Add Manual 3-Tap Transaction
  const handleAddManual = (
    amount: number,
    category: CategoryKey,
    type: TransactionType,
    narration: string,
    bankName?: string | null,
    timestamp?: number
  ): boolean => {
    const categoryCheck = validateTransactionCategory(category);
    if (!categoryCheck.valid) {
      setStorageWriteError(categoryCheck.error);
      return false;
    }

    const validatedCategory = categoryCheck.value as CategoryKey;
    const normalizedBankName = normalizeBankNameForPersistence(bankName) ?? null;

    const [id] = allocateTransactionIds(1);
    const now = Date.now();
    const resolvedTimestamp =
      typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
        ? Math.min(timestamp, now)
        : now;

    const newTx: TransactionEntity = {
      id,
      amount,
      category: validatedCategory,
      type,
      narration: narration || `${validatedCategory} (Manual)`,
      bankName: normalizedBankName,
      source: 'MANUAL',
      timestamp: resolvedTimestamp,
      reflection: null
    };

    setTransactions((prev) => {
      const next = [newTx, ...prev].sort((a, b) => b.timestamp - a.timestamp);
      transactionsRef.current = next;
      persistTransactionsProtected(next);
      return next;
    });

    if (narration && narration.trim().length >= 3) {
      persistLearnedRuleProtected(narration.trim(), validatedCategory);
    }

    const cloudUid = getVerifiedCloudUid();
    if (cloudUid) {
      syncTransactionWithFeedback(cloudUid, newTx);
    }
    return true;
  };

  // Add Batch (Pasted alerts) with defense-in-depth confirmed-duplicate protection
  const handleAddBatchTransactions = (items: Array<Omit<TransactionEntity, 'id'>>) => {
    const { accepted } = filterOutConfirmedDuplicates(items, transactionsRef.current);
    if (accepted.length === 0) return;

    const validAccepted: Array<{
      item: Omit<TransactionEntity, 'id'>;
      category: CategoryKey;
      deduplicationHash: string | null;
    }> = [];
    let firstValidationError: string | null = null;
    let invalidCount = 0;

    for (const item of accepted) {
      const categoryCheck = validateTransactionCategory(item.category);
      if (!categoryCheck.valid) {
        invalidCount++;
        if (!firstValidationError) firstValidationError = categoryCheck.error;
        continue;
      }
      validAccepted.push({
        item,
        category: categoryCheck.value as CategoryKey,
        // Preserve deduplication hash computed from the original parsed item before normalizing display metadata
        deduplicationHash: item.deduplicationHash || buildTransactionFingerprint(item)
      });
    }

    if (invalidCount > 0) {
      setStorageWriteError(
        `${invalidCount} transaction${invalidCount > 1 ? 's were' : ' was'} skipped due to an invalid category: ${firstValidationError}`
      );
    }
    if (validAccepted.length === 0) return;

    const ids = allocateTransactionIds(validAccepted.length);
    const newEntities: TransactionEntity[] = validAccepted.map(({ item, category, deduplicationHash }, idx) => ({
      ...item,
      id: ids[idx],
      category,
      bankName: normalizeBankNameForPersistence(item.bankName) ?? null,
      deduplicationHash
    }));

    setTransactions((prev) => {
      const { accepted: safeToMerge } = filterOutConfirmedDuplicates(newEntities, prev);
      if (safeToMerge.length === 0) return prev;
      const map = new Map<number, TransactionEntity>();
      prev.forEach((t) => map.set(t.id, t));
      safeToMerge.forEach((t) => map.set(t.id, t));
      const merged = Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp);
      transactionsRef.current = merged;
      persistTransactionsProtected(merged);
      return merged;
    });

    const cloudUid = getVerifiedCloudUid();
    if (cloudUid) {
      void getCloudRetryCoordinator().syncBatch(cloudUid, newEntities);
    }
    setActiveTab('money');
  };

  // Start a new statement upload batch
  const handleStartNewStatementBatch = useCallback(() => {
    setCompletedBatchBanner(null);
    if (reviewSessionRef.current.queue.length === 0) {
      commitReviewSession(EMPTY_REVIEW_SESSION);
    }
  }, [commitReviewSession]);

  // Queue independently parsed statements for sequential review
  const handleQueueStatementReviews = useCallback(
    (results: StatementParseResult[], failures: StatementBatchFailure[]) => {
      const prev = reviewSessionRef.current;
      const isStartingQueue = prev.queue.length === 0;
      const nextQueue = [...prev.queue, ...results];

      commitReviewSession({
        queue: nextQueue,
        totalCount: isStartingQueue ? results.length : prev.totalCount + results.length,
        completedCount: isStartingQueue ? 0 : prev.completedCount,
        savedCount: prev.savedCount,
        outcomes: prev.outcomes,
        failedFiles: [...prev.failedFiles, ...failures]
      });
    },
    [commitReviewSession]
  );

  // Record an encrypted PDF that the user chose to skip
  const handleSkipEncryptedStatement = useCallback(
    (fileName: string) => {
      const prev = reviewSessionRef.current;
      const skippedOutcome: StatementReviewOutcome = {
        fileName,
        bankName: 'Protected PDF',
        status: 'skipped',
        transactionCount: 0
      };
      commitReviewSession({
        ...prev,
        outcomes: [...prev.outcomes, skippedOutcome]
      });
    },
    [commitReviewSession]
  );

  // Save current statement in the sequential review queue
  const handleConfirmStatementImport = useCallback(
    (items: Array<Omit<TransactionEntity, 'id'>>, rowIds?: number[]) => {
      const prev = reviewSessionRef.current;
      const currentStatement = prev.queue[0];
      if (!currentStatement) return;

      // Multi-currency defense-in-depth guard: never allow foreign-currency statements or rows into NGN ledger totals
      const currencyGuard = guardStatementTransactionsForNgnLedger(currentStatement, items, rowIds);
      if (currencyGuard.blockedReason) {
        reportStorageError(currencyGuard.blockedReason, 'local');
      }

      // Final defense-in-depth guard against confirmed duplicates using the latest ledger
      const { accepted } = filterOutConfirmedDuplicates(
        currencyGuard.accepted,
        transactionsRef.current
      );

      const validAccepted: Array<{
        item: Omit<TransactionEntity, 'id'>;
        category: CategoryKey;
        deduplicationHash: string | null;
      }> = [];
      let firstValidationError: string | null = null;
      let invalidCount = 0;

      for (const item of accepted) {
        const categoryCheck = validateTransactionCategory(item.category);
        if (!categoryCheck.valid) {
          invalidCount++;
          if (!firstValidationError) firstValidationError = categoryCheck.error;
          continue;
        }
        validAccepted.push({
          item,
          category: categoryCheck.value as CategoryKey,
          // Preserve deduplication hash computed from the original parsed item before normalizing display metadata
          deduplicationHash: item.deduplicationHash || buildTransactionFingerprint(item)
        });
      }

      if (invalidCount > 0) {
        setStorageWriteError(
          `${invalidCount} statement transaction${invalidCount > 1 ? 's were' : ' was'} skipped due to an invalid category: ${firstValidationError}`
        );
      }

      const ids = allocateTransactionIds(validAccepted.length);
      const newEntities: TransactionEntity[] = validAccepted.map(({ item, category, deduplicationHash }, idx) => ({
        ...item,
        id: ids[idx],
        category,
        bankName: normalizeBankNameForPersistence(item.bankName) ?? null,
        deduplicationHash
      }));

      if (newEntities.length > 0) {
        setTransactions((prevTxs) => {
          const { accepted: safeToMerge } = filterOutConfirmedDuplicates(newEntities, prevTxs);
          if (safeToMerge.length === 0) return prevTxs;
          const map = new Map<number, TransactionEntity>();
          prevTxs.forEach((t) => map.set(t.id, t));
          safeToMerge.forEach((t) => map.set(t.id, t));
          const merged = Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp);
          transactionsRef.current = merged;
          persistTransactionsProtected(merged);
          return merged;
        });

        const cloudUid = getVerifiedCloudUid();
        if (cloudUid) {
          void getCloudRetryCoordinator().syncBatch(cloudUid, newEntities);
        }
      }

      const savedOutcome: StatementReviewOutcome = {
        fileName: currentStatement.fileName,
        bankName: currentStatement.bankName,
        status: newEntities.length > 0 ? 'saved' : 'skipped',
        transactionCount: newEntities.length
      };

      const remainingQueue = prev.queue.slice(1);
      const updatedOutcomes = [...prev.outcomes, savedOutcome];
      const updatedSavedCount = prev.savedCount + (newEntities.length > 0 ? 1 : 0);

      if (remainingQueue.length === 0) {
        commitReviewSession({
          queue: [],
          totalCount: 0,
          completedCount: 0,
          savedCount: updatedSavedCount,
          outcomes: updatedOutcomes,
          failedFiles: prev.failedFiles
        });

        if (updatedSavedCount > 0 && pendingEncryptedCountRef.current === 0) {
          setCompletedBatchBanner({
            outcomes: updatedOutcomes,
            failedFiles: prev.failedFiles
          });
          setActiveTab('money');
        }
      } else {
        commitReviewSession({
          ...prev,
          queue: remainingQueue,
          completedCount: prev.completedCount + 1,
          savedCount: updatedSavedCount,
          outcomes: updatedOutcomes
        });
      }
    },
    [
      allocateTransactionIds,
      commitReviewSession,
      getCloudRetryCoordinator,
      getVerifiedCloudUid,
      persistTransactionsProtected,
      reportStorageError
    ]
  );

  // Skip current statement without saving its transactions or discarding remaining statements
  const handleSkipStatementReview = useCallback(() => {
    const prev = reviewSessionRef.current;
    const currentStatement = prev.queue[0];
    if (!currentStatement) return;

    const skippedOutcome: StatementReviewOutcome = {
      fileName: currentStatement.fileName,
      bankName: currentStatement.bankName,
      status: 'skipped',
      transactionCount: currentStatement.transactions.length
    };

    const remainingQueue = prev.queue.slice(1);
    const updatedOutcomes = [...prev.outcomes, skippedOutcome];

    if (remainingQueue.length === 0) {
      commitReviewSession({
        queue: [],
        totalCount: 0,
        completedCount: 0,
        savedCount: prev.savedCount,
        outcomes: updatedOutcomes,
        failedFiles: prev.failedFiles
      });

      if (prev.savedCount > 0 && pendingEncryptedCountRef.current === 0) {
        setCompletedBatchBanner({
          outcomes: updatedOutcomes,
          failedFiles: prev.failedFiles
        });
        setActiveTab('money');
      }
    } else {
      commitReviewSession({
        ...prev,
        queue: remainingQueue,
        completedCount: prev.completedCount + 1,
        outcomes: updatedOutcomes
      });
    }
  }, [commitReviewSession]);

  // User Profile
  const handleSaveProfile = useCallback(
    (profile: UserProfile) => {
      setUserProfile(profile);
      persistProfileProtected(profile);
    },
    [persistProfileProtected]
  );

  // Handle SignInModal authentication handoff through ownership reconciliation before persisting profile
  const handleAuthenticatedUser = useCallback(
    async (user: User) => {
      if (!isFirebaseConfigured) {
        handleSaveProfile(mapFirebaseUserToProfile(user));
        return;
      }
      await lockBoundaryRef.current?.handleAuthStateChangeAsync(user, {
        onboarded: onboardedRef.current
      });
    },
    [handleSaveProfile]
  );

  // Central sign-out lifecycle used by BOTH Settings and SignInModal
  const handleSignOut = useCallback(async () => {
    const boundary = lockBoundaryRef.current;
    if (!boundary) return;
    try {
      await boundary.signOutAndIsolate(async () => {
        try {
          await logOut();
        } catch (e) {
          console.warn('Sign out warning:', e);
        }
      });
    } finally {
      setFirebaseUid(null);
    }
  }, []);

  // Data management
  const handleDeleteStatementData = useCallback(async (): Promise<ClearStatementDataResult> => {
    if (isClearingStatementsRef.current) {
      return {
        status: 'noop',
        localDeletedCount: 0,
        cloudDeletedCount: 0,
        cloudMatchedCount: 0,
        cloudFailedCount: 0,
        cloudSyncActive: Boolean(getVerifiedCloudUid() && isFirebaseConfigured && db),
        message: 'Statement deletion is already in progress.'
      };
    }

    isClearingStatementsRef.current = true;
    try {
      const verifiedUid = getVerifiedCloudUid();
      const activeUid = verifiedUid && isFirebaseConfigured && db ? verifiedUid : null;
      return await executeClearStatementWorkflow({
        currentTransactions: transactionsRef.current,
        activeUid,
        deleteCloudStatements: (uid) => deleteStatementTransactionsFromFirestore(uid),
        persistRetainedTransactions: (retained) => saveStoredTransactionsSafely(retained),
        commitLocalState: (retained) => {
          transactionsRef.current = retained;
          setTransactions(retained);
        },
        recordDeletedStatementIds: (ids) => {
          ids.forEach((id) => deletedStatementIdsRef.current.add(id));
        }
      });
    } finally {
      isClearingStatementsRef.current = false;
    }
  }, [getVerifiedCloudUid]);

  const handleDeleteAllData = useCallback(async (): Promise<ClearFinancialHistoryResult> => {
    if (isClearingFinancialHistoryRef.current) {
      return {
        status: 'noop',
        localDeletedTransactionsCount: 0,
        localDeletedReflectionsCount: 0,
        cloudDeletedTransactionsCount: 0,
        cloudDeletedReflectionsCount: 0,
        cloudFailedTransactionsCount: 0,
        cloudFailedReflectionsCount: 0,
        cloudSyncActive: Boolean(getVerifiedCloudUid() && isFirebaseConfigured && db),
        message: 'Clearing financial history is already in progress.'
      };
    }

    isClearingFinancialHistoryRef.current = true;
    try {
      const verifiedUid = getVerifiedCloudUid();
      const activeUid = verifiedUid && isFirebaseConfigured && db ? verifiedUid : null;
      return await executeClearFinancialHistoryWorkflow({
        currentTransactions: transactionsRef.current,
        currentReflections: reflectionsRef.current,
        activeUid,
        deleteCloudFinancialHistory: (uid) => deleteAllFinancialHistoryFromFirestore(uid),
        clearLocalHistory: () => clearLocalFinancialHistory(),
        commitClearedLocalState: () => {
          transactionsRef.current = [];
          reflectionsRef.current = {};
          setTransactions([]);
          setAnsweredReflections({});
        },
        recordDeletedTransactionIds: (ids) => {
          ids.forEach((id) => deletedTransactionIdsRef.current.add(id));
        }
      });
    } finally {
      isClearingFinancialHistoryRef.current = false;
    }
  }, [getVerifiedCloudUid]);

  // Enforce genuine PIN lock boundary: render ONLY the full-screen PIN lock interface while locked
  if (isLocked) {
    return (
      <div className="min-h-screen bg-[#1B241D]" data-testid="pin-lock-boundary">
        <PinLockModal
          isOpen={true}
          onUnlocked={handleSessionUnlocked}
          externalError={hydrationError}
        />
      </div>
    );
  }

  // If not onboarded, show onboarding
  if (!onboarded) {
    return (
      <Onboarding
        onComplete={() => {
          setOnboardingDone(true);
          onboardedRef.current = true;
          setOnboarded(true);
          void lockBoundaryRef.current?.handleOnboardingCompleted();
        }}
      />
    );
  }

  const usesWarmIvoryCanvas =
    activeTab === 'home' ||
    activeTab === 'money' ||
    activeTab === 'goals' ||
    activeTab === 'wealth';

  return (
    <div
      className={`min-h-screen flex flex-col relative overflow-x-hidden ${
        usesWarmIvoryCanvas
          ? 'bg-[#F7F5EF] text-[#292D2A]'
          : 'bg-gradient-to-b from-[#F9FAF7] via-[#FAF7F0] to-[#F4EFE6] text-[#1F2922]'
      }`}
    >
      {/* Soft Background Ambient Radiance (kept off Home, Money, Goals & Wealth to preserve calm Warm Ivory) */}
      {!usesWarmIvoryCanvas && (
        <>
          <div className="fixed -top-40 -right-40 w-96 h-96 rounded-full bg-[#10B981]/8 blur-3xl pointer-events-none" />
          <div className="fixed top-1/3 -left-40 w-96 h-96 rounded-full bg-[#F59E0B]/6 blur-3xl pointer-events-none" />
        </>
      )}

      {/* Offline Status Alert Banner */}
      <OfflineIndicator />

      {/* Top Navbar */}
      <Navbar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        userProfile={userProfile}
        onOpenSignIn={() => setIsSignInModalOpen(true)}
        isPinEnabled={isPinEnabled}
        onLockNow={handleLockNow}
      />

      {/* Main Content Area */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-20 relative z-10">
        {quarantinedNotice && (
          <div
            role="status"
            className="mb-5 p-4 rounded-2xl bg-[#F4F7F4] border border-[#CFE0D2] shadow-sm text-xs flex items-start justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 text-[#233227]">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#3D5A45]" />
              <div className="space-y-0.5">
                <p className="font-bold text-[#1B2B20]">Account data isolated</p>
                <p className="text-[#4B594D]">{quarantinedNotice}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setQuarantinedNotice(null)}
              aria-label="Dismiss account isolation notice"
              className="text-[#6B7268] hover:text-[#233227] p-0.5 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {(storageWriteError || cloudRetryState.pendingCount > 0) && (
          <div
            role="alert"
            className="mb-5 p-4 rounded-2xl bg-[#FFF7ED] border border-[#F5CBA7] shadow-sm text-xs flex items-start justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 text-[#9A3412] flex-1 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" />
              <div className="space-y-1.5 flex-1 min-w-0">
                <p className="font-bold text-[#7C2D12]">
                  {storageErrorSource === 'cloud' || cloudRetryState.pendingCount > 0
                    ? 'Cloud sync notice'
                    : 'Could not save locally protected data'}
                </p>
                <p>
                  {storageWriteError ||
                    `${cloudRetryState.pendingCount} transaction${cloudRetryState.pendingCount === 1 ? ' is' : 's are'} waiting to sync to cloud storage. Click Retry Cloud Sync to finish saving without creating duplicates.`}
                </p>
                {cloudRetryState.pendingCount > 0 && (
                  <div className="pt-0.5">
                    <button
                      type="button"
                      onClick={handleRetryFailedCloudSaves}
                      disabled={cloudRetryState.isRetrying}
                      className="px-3 py-1.5 rounded-lg bg-[#7C2D12] hover:bg-[#9A3412] text-white text-xs font-semibold transition-colors disabled:opacity-50"
                    >
                      {cloudRetryState.isRetrying
                        ? 'Retrying cloud sync...'
                        : `Retry Cloud Sync (${cloudRetryState.pendingCount})`}
                    </button>
                  </div>
                )}
              </div>
            </div>
            {cloudRetryState.pendingCount === 0 && (
              <button
                type="button"
                onClick={clearAllStorageErrors}
                aria-label="Dismiss storage error"
                className="text-[#9A3412]/70 hover:text-[#7C2D12] p-0.5 shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        )}

        {completedBatchBanner && activeTab === 'money' && (
          <div className="mb-5 p-4 rounded-2xl bg-white border border-[#CCE3D1] shadow-sm text-xs space-y-1.5 animate-fadeIn">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-bold text-[#143D22]">
                <CheckCircle2 className="w-4 h-4 text-[#059669] shrink-0" />
                <span>Statement Review Complete</span>
              </div>
              <button
                type="button"
                onClick={() => setCompletedBatchBanner(null)}
                aria-label="Dismiss statement summary"
                className="text-[#8A9588] hover:text-[#233227] p-0.5"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {completedBatchBanner.outcomes.filter((o) => o.status === 'saved').length > 0 && (
              <p className="text-[#065F46]">
                <span className="font-semibold">Saved: </span>
                {completedBatchBanner.outcomes
                  .filter((o) => o.status === 'saved')
                  .map((o) => `${o.fileName} (${o.transactionCount})`)
                  .join(', ')}
              </p>
            )}
            {completedBatchBanner.outcomes.filter((o) => o.status === 'skipped').length > 0 && (
              <p className="text-[#636C62]">
                <span className="font-semibold">Skipped: </span>
                {completedBatchBanner.outcomes
                  .filter((o) => o.status === 'skipped')
                  .map((o) => o.fileName)
                  .join(', ')}
              </p>
            )}
            {completedBatchBanner.failedFiles.length > 0 && (
              <div className="text-[#B25E1A] flex items-start gap-1.5 pt-0.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>
                  <span className="font-semibold">Could not process: </span>
                  {completedBatchBanner.failedFiles
                    .map((f) =>
                      f.stage
                        ? `${f.fileName} [${getStatementStageLabel(f.stage)}] (${f.error})`
                        : `${f.fileName} (${f.error})`
                    )
                    .join('; ')}
                </span>
              </div>
            )}
          </div>
        )}

        <ErrorBoundary fallbackTitle="Unable to display this tab">
          {activeTab === 'home' && (
            <HomeView
              transactions={transactions}
              insights={insights}
              userProfile={userProfile}
              onAnswerReflection={handleAnswerReflection}
              onNavigateToAdd={() => setActiveTab('add')}
              onNavigateToTransactions={() => setActiveTab('money')}
              onNavigateToInsights={() => setActiveTab('insights')}
            />
          )}

          {activeTab === 'money' && (
            <TransactionsView
              transactions={transactions}
              userProfile={userProfile}
              onToggleReflection={handleToggleTransactionReflection}
              onUpdateCategory={handleUpdateCategory}
              onDeleteTransaction={handleDeleteTransaction}
              onConfirmHistoricalTransfers={handleConfirmHistoricalSelfTransfers}
              onConfirmCrossAccountPairs={handleConfirmCrossAccountTransferPairs}
            />
          )}

          {activeTab === 'goals' && (
            <GoalsView onNavigateToMoney={() => setActiveTab('money')} />
          )}

          {activeTab === 'wealth' && (
            <WealthView onNavigateToMoney={() => setActiveTab('money')} />
          )}

          {activeTab === 'insights' && (
            <InsightsView
              insights={insights}
              allTransactions={transactions}
              userProfile={userProfile}
              onAnswerReflection={handleAnswerReflection}
              onNavigateToAdd={() => setActiveTab('add')}
              onNavigateToTransactions={() => setActiveTab('money')}
            />
          )}

          {activeTab === 'add' && (
            <AddImportView
              onAddManual={handleAddManual}
              onAddBatchTransactions={handleAddBatchTransactions}
              onQueueStatementReviews={handleQueueStatementReviews}
              onStartNewStatementBatch={handleStartNewStatementBatch}
              onSkipEncryptedStatement={handleSkipEncryptedStatement}
              onPendingEncryptedCountChange={handlePendingEncryptedCountChange}
              statementReviewOutcomes={reviewSession.outcomes}
              existingTransactions={transactions}
              userProfile={userProfile}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              userProfile={userProfile}
              transactions={transactions}
              reflectionCount={Object.keys(answeredReflections).length}
              hydratedRules={learnedRules}
              hydrationRevision={hydrationRevision}
              onOpenSignIn={() => setIsSignInModalOpen(true)}
              onSignOut={handleSignOut}
              onDeleteStatementData={handleDeleteStatementData}
              onDeleteAllData={handleDeleteAllData}
              onSessionLocked={handleLockNow}
              onPinStatusChange={setIsPinEnabled}
            />
          )}
        </ErrorBoundary>
      </main>

      {/* Floating Action Button (FAB) with High Energy Gradient & Ripple */}
      {activeTab !== 'add' && !isLocked && (
        <button
          onClick={() => setActiveTab('add')}
          aria-label="Quick Add Transaction"
          className="fixed bottom-6 right-6 z-40 w-14 h-14 rounded-full text-white shadow-xl shadow-[#059669]/30 hover:shadow-2xl hover:shadow-[#059669]/40 flex items-center justify-center transition-all duration-200 hover:scale-110 active:scale-95 group focus:outline-none focus:ring-4 focus:ring-[#10B981]/30"
          style={{
            background: 'linear-gradient(135deg, #15803D 0%, #059669 60%, #047857 100%)'
          }}
        >
          <Plus className="w-6 h-6 transition-transform duration-200 group-hover:rotate-90" />
        </button>
      )}

      {/* Modals */}
      <SignInModal
        isOpen={isSignInModalOpen}
        onClose={() => setIsSignInModalOpen(false)}
        onSaveProfile={handleSaveProfile}
        onSignOut={handleSignOut}
        onAuthenticatedUser={handleAuthenticatedUser}
        initialProfile={userProfile}
      />

      <StatementReviewModal
        isOpen={reviewSession.queue.length > 0}
        result={reviewSession.queue[0] ?? null}
        existingTransactions={transactions}
        currentIndex={reviewSession.completedCount + 1}
        totalCount={reviewSession.totalCount}
        onSkip={handleSkipStatementReview}
        onConfirm={handleConfirmStatementImport}
      />
    </div>
  );
}

export default App;
