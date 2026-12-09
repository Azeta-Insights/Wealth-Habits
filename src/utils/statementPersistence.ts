import { StatementParseResult, TransactionEntity } from '../types';
import { isForeignCurrency, normalizeCurrencyCode } from './statementNormalization';
import type { TransactionSaveResult } from './firebase';

export interface NgnLedgerGuardResult {
  accepted: Array<Omit<TransactionEntity, 'id'>>;
  isolatedCount: number;
  blockedCurrency: string | null;
  blockedReason: string | null;
}

/**
 * Defense-in-depth multi-currency guard before committing statement transactions into
 * Wealth Habits' NGN-only ledger.
 *
 * - Blocks entire non-NGN statements (e.g. USD, GBP, EUR) so foreign amounts can NEVER
 *   silently enter NGN totals without currency conversion.
 * - Filters out individual foreign-currency rows from mixed-currency statements.
 */
export function guardStatementTransactionsForNgnLedger(
  statement: StatementParseResult,
  items: Array<Omit<TransactionEntity, 'id'>>,
  itemRowIds?: number[]
): NgnLedgerGuardResult {
  const statementCurrency = normalizeCurrencyCode(statement.currency);
  if (isForeignCurrency(statementCurrency)) {
    return {
      accepted: [],
      isolatedCount: items.length,
      blockedCurrency: statementCurrency,
      blockedReason: `Blocked ${statementCurrency} statement from entering NGN totals. Wealth Habits currently supports NGN ledgers only.`
    };
  }

  if (!statement.rowCurrencies || Object.keys(statement.rowCurrencies).length === 0) {
    return {
      accepted: items,
      isolatedCount: 0,
      blockedCurrency: null,
      blockedReason: null
    };
  }

  const accepted: Array<Omit<TransactionEntity, 'id'>> = [];
  let isolatedCount = 0;
  let firstBlockedCurrency: string | null = null;

  for (let i = 0; i < items.length; i++) {
    const rowId = itemRowIds ? itemRowIds[i] : i;
    const rowCcy =
      typeof rowId === 'number' ? normalizeCurrencyCode(statement.rowCurrencies[rowId]) : null;
    if (isForeignCurrency(rowCcy)) {
      isolatedCount++;
      if (!firstBlockedCurrency) firstBlockedCurrency = rowCcy;
      continue;
    }
    accepted.push(items[i]);
  }

  return {
    accepted,
    isolatedCount,
    blockedCurrency: firstBlockedCurrency,
    blockedReason:
      isolatedCount > 0
        ? `Excluded ${isolatedCount} non-NGN transaction${isolatedCount === 1 ? '' : 's'} (${firstBlockedCurrency || 'foreign currency'}) so foreign amounts do not enter NGN totals.`
        : null
  };
}

export interface CloudSyncBatchSummary {
  attemptedCount: number;
  succeededCount: number;
  failedCount: number;
  abortedDueToSessionChange: boolean;
  errorMessage: string | null;
  warningMessage: string | null;
}

export interface CloudRetryStateSnapshot {
  pendingCount: number;
  isRetrying: boolean;
  pendingUid: string | null;
}

export interface CloudTransactionRetryCoordinatorDeps {
  getVerifiedCloudUid: () => string | null;
  getSessionGeneration: () => number;
  saveTransaction: (uid: string, tx: TransactionEntity) => Promise<TransactionSaveResult>;
  onError: (message: string | null) => void;
  onStateChange?: (snapshot: CloudRetryStateSnapshot) => void;
  concurrency?: number;
}

/**
 * Coordinates bounded-concurrency Firestore writes for imported batches and tracks
 * any failed transactions per verified user/session so the user sees explicit cloud-sync
 * errors and can retry ONLY the failed transactions with their exact existing IDs
 * (zero duplicate creation in local state or Firestore).
 *
 * Automatically aborts and discards pending retries whenever the active UID or session
 * generation changes (sign-out, account switch, or PIN lock).
 */
export function createCloudTransactionRetryCoordinator(
  deps: CloudTransactionRetryCoordinatorDeps
) {
  const maxConcurrency = Math.max(1, Math.min(deps.concurrency ?? 5, 10));
  const failedById = new Map<number, TransactionEntity>();
  let failedOwnerUid: string | null = null;
  let failedSessionGen: number | null = null;
  let isRetrying = false;

  const emitState = () => {
    deps.onStateChange?.({
      pendingCount: failedById.size,
      isRetrying,
      pendingUid: failedOwnerUid
    });
  };

  const isContextValid = (uid: string, sessionGen: number): boolean => {
    return deps.getVerifiedCloudUid() === uid && deps.getSessionGeneration() === sessionGen;
  };

  const reset = () => {
    failedById.clear();
    failedOwnerUid = null;
    failedSessionGen = null;
    isRetrying = false;
    emitState();
  };

  const runBoundedSync = async (
    uid: string,
    sessionGen: number,
    batch: TransactionEntity[]
  ): Promise<CloudSyncBatchSummary> => {
    if (batch.length === 0) {
      return {
        attemptedCount: 0,
        succeededCount: 0,
        failedCount: 0,
        abortedDueToSessionChange: false,
        errorMessage: null,
        warningMessage: null
      };
    }

    // If pending failures belong to a different account or stale session generation, clear them first
    if (failedOwnerUid !== null && (failedOwnerUid !== uid || failedSessionGen !== sessionGen)) {
      failedById.clear();
    }
    failedOwnerUid = uid;
    failedSessionGen = sessionGen;

    let succeededCount = 0;
    let failedCount = 0;
    let abortedDueToSessionChange = false;
    let firstErrorMessage: string | null = null;
    let firstWarningMessage: string | null = null;

    let cursor = 0;
    const workerCount = Math.min(maxConcurrency, batch.length);

    const worker = async () => {
      while (cursor < batch.length) {
        if (!isContextValid(uid, sessionGen)) {
          abortedDueToSessionChange = true;
          return;
        }

        const idx = cursor++;
        const tx = batch[idx];
        let result: TransactionSaveResult;
        try {
          result = await deps.saveTransaction(uid, tx);
        } catch {
          result = {
            success: false,
            error: 'Could not save transaction to cloud storage. Please retry.'
          };
        }

        // Discard results if account switched, signed out, or PIN locked while write was in flight
        if (!isContextValid(uid, sessionGen)) {
          abortedDueToSessionChange = true;
          return;
        }

        if (result.success) {
          succeededCount++;
          failedById.delete(tx.id);
          if (result.degraded && result.warning && !firstWarningMessage) {
            firstWarningMessage = result.warning;
          }
        } else if (!result.skipped) {
          failedCount++;
          failedById.set(tx.id, tx);
          if (!firstErrorMessage) {
            firstErrorMessage =
              result.error || 'Could not save transaction to cloud storage. Please retry.';
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (abortedDueToSessionChange || !isContextValid(uid, sessionGen)) {
      failedById.clear();
      failedOwnerUid = null;
      failedSessionGen = null;
      emitState();
      return {
        attemptedCount: succeededCount + failedCount,
        succeededCount,
        failedCount,
        abortedDueToSessionChange: true,
        errorMessage: null,
        warningMessage: null
      };
    }

    const totalPending = failedById.size;
    let errorMessage: string | null = null;
    if (totalPending > 0) {
      errorMessage =
        totalPending === 1
          ? `Saved locally, but 1 transaction failed to sync to cloud storage (${firstErrorMessage || 'network or permission error'}). Click Retry Cloud Sync to save it without creating duplicates.`
          : `Saved locally, but ${totalPending} transactions failed to sync to cloud storage. Click Retry Cloud Sync to finish saving them without creating duplicates.`;
      deps.onError(errorMessage);
    } else if (firstWarningMessage) {
      deps.onError(firstWarningMessage);
    } else {
      deps.onError(null);
    }

    emitState();

    return {
      attemptedCount: batch.length,
      succeededCount,
      failedCount,
      abortedDueToSessionChange: false,
      errorMessage,
      warningMessage: firstWarningMessage
    };
  };

  const syncBatch = async (
    uid: string,
    transactions: TransactionEntity[]
  ): Promise<CloudSyncBatchSummary> => {
    const sessionGen = deps.getSessionGeneration();
    if (!isContextValid(uid, sessionGen)) {
      return {
        attemptedCount: 0,
        succeededCount: 0,
        failedCount: 0,
        abortedDueToSessionChange: true,
        errorMessage: null,
        warningMessage: null
      };
    }
    return runBoundedSync(uid, sessionGen, transactions);
  };

  const retryFailed = async (): Promise<CloudSyncBatchSummary> => {
    if (isRetrying) {
      return {
        attemptedCount: 0,
        succeededCount: 0,
        failedCount: failedById.size,
        abortedDueToSessionChange: false,
        errorMessage: null,
        warningMessage: null
      };
    }

    const activeUid = deps.getVerifiedCloudUid();
    const activeSessionGen = deps.getSessionGeneration();

    const wasSessionMismatch = Boolean(
      failedOwnerUid &&
        (failedOwnerUid !== activeUid || failedSessionGen !== activeSessionGen)
    );

    if (
      !activeUid ||
      failedOwnerUid !== activeUid ||
      failedSessionGen !== activeSessionGen ||
      failedById.size === 0
    ) {
      if (wasSessionMismatch) {
        reset();
      }
      return {
        attemptedCount: 0,
        succeededCount: 0,
        failedCount: 0,
        abortedDueToSessionChange: wasSessionMismatch,
        errorMessage: null,
        warningMessage: null
      };
    }

    isRetrying = true;
    emitState();
    try {
      const pendingList = Array.from(failedById.values());
      return await runBoundedSync(activeUid, activeSessionGen, pendingList);
    } finally {
      isRetrying = false;
      emitState();
    }
  };

  const getPendingFailedTransactions = (): TransactionEntity[] => {
    return Array.from(failedById.values());
  };

  return {
    syncBatch,
    retryFailed,
    reset,
    getPendingFailedTransactions
  };
}
