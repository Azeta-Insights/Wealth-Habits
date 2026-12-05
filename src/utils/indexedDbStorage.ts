import { TransactionEntity } from '../types';
import {
  getCryptoSessionGeneration,
  isPinLockEnabled,
  isSessionLocked
} from './cryptoStorage';

const DB_NAME = 'wealth_habits_db';
const DB_VERSION = 1;
const STORE_NAME = 'transactions_cache';

let dbInstance: IDBDatabase | null = null;
let dbFactoryRef: IDBFactory | null = null;

export interface IndexedDbWriteResult {
  written: boolean;
  skippedForPinProtection: boolean;
  abortedDueToLockRace: boolean;
  error?: string;
}

export interface IndexedDbReadResult {
  success: boolean;
  locked: boolean;
  disabledByPin: boolean;
  data: TransactionEntity[];
  error?: string;
}

export interface IndexedDbPlaintextInspectionResult {
  inspected: boolean;
  supported: boolean;
  hasPlaintextRecords: boolean;
  recordCount: number;
  error?: string;
}

export interface IndexedDbPinMigrationResult {
  secure: boolean;
  action: 'none' | 'cleared_plaintext' | 'unsupported' | 'failed';
  removedCount: number;
  error?: string;
}

let lastPinMigrationResult: IndexedDbPinMigrationResult | null = null;

export function getLastIndexedDbPinMigrationResult(): IndexedDbPinMigrationResult | null {
  return lastPinMigrationResult;
}

function openIndexedDB(): Promise<IDBDatabase> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    dbInstance = null;
    dbFactoryRef = null;
    return Promise.reject(new Error('IndexedDB not supported in current environment'));
  }

  if (dbInstance && dbFactoryRef === window.indexedDB) {
    return Promise.resolve(dbInstance);
  }

  const factory = window.indexedDB;

  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('category', 'category', { unique: false });
      }
    };

    request.onsuccess = (event) => {
      const opened = (event.target as IDBOpenDBRequest).result;
      opened.onclose = () => {
        if (dbInstance === opened) {
          dbInstance = null;
          dbFactoryRef = null;
        }
      };
      opened.onversionchange = () => {
        try {
          opened.close();
        } catch {
          // ignore close errors
        }
        if (dbInstance === opened) {
          dbInstance = null;
          dbFactoryRef = null;
        }
      };
      dbInstance = opened;
      dbFactoryRef = factory;
      resolve(opened);
    };

    request.onerror = () => {
      reject(request.error || new Error('Failed to open IndexedDB'));
    };
  });
}

function abortTransactionSafely(tx: IDBTransaction): void {
  try {
    if (typeof tx.abort === 'function') {
      tx.abort();
    }
  } catch {
    // Ignore abort errors if transaction already finished
  }
}

/**
 * Persist transactions in IndexedDB for fast offline queries when PIN protection is disabled.
 * When PIN protection is enabled, the plaintext IndexedDB transaction cache is disabled so
 * financial transactions are never written to IndexedDB in plaintext.
 * Includes multi-stage lock/session-generation checks so a write racing with Lock Now or
 * enabling PIN lock cannot leave plaintext records behind.
 */
export async function idbSaveTransactions(
  transactions: TransactionEntity[]
): Promise<IndexedDbWriteResult> {
  if (isPinLockEnabled()) {
    return {
      written: false,
      skippedForPinProtection: true,
      abortedDueToLockRace: false
    };
  }

  const startGeneration = getCryptoSessionGeneration();

  try {
    const db = await openIndexedDB();

    if (isPinLockEnabled() || getCryptoSessionGeneration() !== startGeneration) {
      return {
        written: false,
        skippedForPinProtection: isPinLockEnabled(),
        abortedDueToLockRace: true
      };
    }

    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    let abortedDueToRace = false;

    await new Promise<void>((res, rej) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        res();
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        rej(err);
      };

      tx.oncomplete = done;
      tx.onerror = () => fail(tx.error || new Error('IndexedDB write transaction failed'));
      tx.onabort = () => {
        if (abortedDueToRace) {
          done();
        } else {
          fail(tx.error || new Error('IndexedDB write transaction aborted'));
        }
      };

      const clearReq = store.clear();
      clearReq.onerror = () => fail(clearReq.error || new Error('IndexedDB clear failed'));
      clearReq.onsuccess = () => {
        if (isPinLockEnabled() || getCryptoSessionGeneration() !== startGeneration) {
          abortedDueToRace = true;
          abortTransactionSafely(tx);
          done();
          return;
        }

        for (const item of transactions) {
          if (isPinLockEnabled() || getCryptoSessionGeneration() !== startGeneration) {
            abortedDueToRace = true;
            abortTransactionSafely(tx);
            done();
            return;
          }
          store.put(item);
        }
      };
    });

    if (abortedDueToRace) {
      return {
        written: false,
        skippedForPinProtection: isPinLockEnabled(),
        abortedDueToLockRace: true
      };
    }

    // Post-commit race guard: if PIN lock or Lock Now activated while the transaction
    // was committing, immediately purge the cache so zero plaintext can remain behind.
    if (isPinLockEnabled() || getCryptoSessionGeneration() !== startGeneration) {
      await idbClearTransactions();
      return {
        written: false,
        skippedForPinProtection: isPinLockEnabled(),
        abortedDueToLockRace: true
      };
    }

    return {
      written: true,
      skippedForPinProtection: false,
      abortedDueToLockRace: false
    };
  } catch (err) {
    console.warn('Could not save to IndexedDB, fallback active:', err);
    return {
      written: false,
      skippedForPinProtection: isPinLockEnabled(),
      abortedDueToLockRace: false,
      error: err instanceof Error ? err.message : 'IndexedDB write failed'
    };
  }
}

/**
 * Safe structured read from the IndexedDB transaction cache.
 * Rejects all reads when PIN protection is enabled (both when locked and when unlocked,
 * preventing any bypass of authenticated encrypted localStorage hydration).
 */
export async function idbReadTransactionsSafely(): Promise<IndexedDbReadResult> {
  if (isPinLockEnabled()) {
    const locked = isSessionLocked();
    return {
      success: false,
      locked,
      disabledByPin: true,
      data: [],
      error: locked
        ? 'Session is locked. Offline IndexedDB cache reads are blocked while passcode protection is active.'
        : 'Offline IndexedDB transaction cache is disabled while passcode protection is active. Use authenticated encrypted localStorage hydration.'
    };
  }

  const startGeneration = getCryptoSessionGeneration();

  try {
    const db = await openIndexedDB();

    if (isPinLockEnabled() || getCryptoSessionGeneration() !== startGeneration) {
      return {
        success: false,
        locked: isSessionLocked(),
        disabledByPin: isPinLockEnabled(),
        data: [],
        error: 'Session security state changed before IndexedDB read could complete.'
      };
    }

    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);

    const results = await new Promise<TransactionEntity[]>((resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => {
        const items = (request.result as TransactionEntity[]) || [];
        items.sort((a, b) => b.timestamp - a.timestamp);
        resolve(items);
      };
      request.onerror = () => reject(request.error || new Error('IndexedDB read failed'));
    });

    if (isPinLockEnabled() || getCryptoSessionGeneration() !== startGeneration) {
      return {
        success: false,
        locked: isSessionLocked(),
        disabledByPin: isPinLockEnabled(),
        data: [],
        error: 'Session security state changed while reading IndexedDB cache. Read discarded.'
      };
    }

    return {
      success: true,
      locked: false,
      disabledByPin: false,
      data: results
    };
  } catch (err) {
    console.warn('Could not read from IndexedDB:', err);
    return {
      success: false,
      locked: false,
      disabledByPin: false,
      data: [],
      error: err instanceof Error ? err.message : 'Could not read from IndexedDB'
    };
  }
}

/**
 * Retrieve transactions from IndexedDB when PIN protection is disabled.
 * Returns an empty array without reading IndexedDB when PIN protection is active.
 */
export async function idbGetTransactions(): Promise<TransactionEntity[]> {
  const result = await idbReadTransactionsSafely();
  return result.success ? result.data : [];
}

/**
 * Empty the IndexedDB transactions_cache store and await full transaction completion.
 * Surfaces errors honestly instead of swallowing failures.
 */
export async function idbClearTransactions(): Promise<{ cleared: boolean; error?: string }> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return { cleared: true };
  }

  try {
    const db = await openIndexedDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const clearReq = store.clear();
      clearReq.onerror = () => fail(clearReq.error || new Error('IndexedDB clear request failed'));

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      tx.onerror = () => fail(tx.error || new Error('IndexedDB clear transaction failed'));
      tx.onabort = () => fail(tx.error || new Error('IndexedDB clear transaction aborted'));
    });

    return { cleared: true };
  } catch (err) {
    console.error('Failed to clear IndexedDB transactions_cache:', err);
    return {
      cleared: false,
      error: 'Could not empty the offline transaction cache on this device. Please retry.'
    };
  }
}

/**
 * Inspect whether the IndexedDB transactions_cache currently holds plaintext records.
 * Does not modify localStorage or expose transaction contents.
 */
export async function inspectIndexedDbPlaintextCache(): Promise<IndexedDbPlaintextInspectionResult> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return {
      inspected: true,
      supported: false,
      hasPlaintextRecords: false,
      recordCount: 0
    };
  }

  try {
    const db = await openIndexedDB();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);

    const recordCount = await new Promise<number>((resolve, reject) => {
      if (typeof store.count === 'function') {
        const req = store.count();
        req.onsuccess = () => resolve(typeof req.result === 'number' ? req.result : 0);
        req.onerror = () => reject(req.error || new Error('IndexedDB count failed'));
      } else {
        const req = store.getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result.length : 0);
        req.onerror = () => reject(req.error || new Error('IndexedDB inspect read failed'));
      }
    });

    return {
      inspected: true,
      supported: true,
      hasPlaintextRecords: recordCount > 0,
      recordCount
    };
  } catch (err) {
    console.error('Failed to inspect IndexedDB transactions_cache:', err);
    return {
      inspected: false,
      supported: true,
      hasPlaintextRecords: false,
      recordCount: 0,
      error: 'Could not inspect the offline IndexedDB cache to verify whether plaintext transactions remain.'
    };
  }
}

/**
 * Safe PIN-lock migration for the IndexedDB transaction cache:
 * - Inspects whether existing plaintext records are present in IndexedDB.
 * - Clears any plaintext records when PIN protection is enabled, without touching
 *   or deleting the authoritative encrypted localStorage records.
 * - Verifies the cache is empty after clearing and reports an honest failure
 *   (secure: false) if inspection, clearing, or verification fails.
 */
export async function migrateIndexedDbCacheForPinLock(): Promise<IndexedDbPinMigrationResult> {
  if (!isPinLockEnabled()) {
    const result: IndexedDbPinMigrationResult = {
      secure: true,
      action: 'none',
      removedCount: 0
    };
    lastPinMigrationResult = result;
    return result;
  }

  const inspection = await inspectIndexedDbPlaintextCache();
  if (!inspection.supported) {
    const result: IndexedDbPinMigrationResult = {
      secure: true,
      action: 'unsupported',
      removedCount: 0
    };
    lastPinMigrationResult = result;
    return result;
  }

  if (!inspection.inspected) {
    const result: IndexedDbPinMigrationResult = {
      secure: false,
      action: 'failed',
      removedCount: 0,
      error:
        inspection.error ||
        'Could not inspect the offline IndexedDB cache. Cache security could not be verified.'
    };
    lastPinMigrationResult = result;
    return result;
  }

  if (!inspection.hasPlaintextRecords) {
    const result: IndexedDbPinMigrationResult = {
      secure: true,
      action: 'none',
      removedCount: 0
    };
    lastPinMigrationResult = result;
    return result;
  }

  const clearResult = await idbClearTransactions();
  if (!clearResult.cleared) {
    const result: IndexedDbPinMigrationResult = {
      secure: false,
      action: 'failed',
      removedCount: 0,
      error:
        clearResult.error ||
        'Existing plaintext transactions in the offline IndexedDB cache could not be cleared. The cache is not yet secure.'
    };
    lastPinMigrationResult = result;
    return result;
  }

  const verification = await inspectIndexedDbPlaintextCache();
  if (!verification.inspected || verification.hasPlaintextRecords) {
    const result: IndexedDbPinMigrationResult = {
      secure: false,
      action: 'failed',
      removedCount: 0,
      error:
        verification.error ||
        'Plaintext transactions could not be confirmed removed from the offline IndexedDB cache. The cache is not yet secure.'
    };
    lastPinMigrationResult = result;
    return result;
  }

  const result: IndexedDbPinMigrationResult = {
    secure: true,
    action: 'cleared_plaintext',
    removedCount: inspection.recordCount
  };
  lastPinMigrationResult = result;
  return result;
}
