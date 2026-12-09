import assert from 'node:assert/strict';
import { TransactionEntity } from '../src/types';
import {
  createGuardedTransactionSubscription,
  createTransactionDeletionCoordinator,
  deleteTransactionFromFirestore,
  hasCloudFinancialHistory,
  hasCloudStatementTransactions,
  saveTransactionToFirestore,
  TransactionSaveAdapter
} from '../src/utils/firebase';
import { createPinLockBoundaryController } from '../src/App';

function buildTx(overrides: Partial<TransactionEntity> = {}): TransactionEntity {
  return {
    id: 1001,
    amount: 7500,
    type: 'DEBIT',
    category: 'FOOD',
    narration: 'Chicken Republic Ikeja',
    bankName: 'GTBank',
    source: 'SMS',
    timestamp: 1730000000000,
    reflection: null,
    deduplicationHash: 'gtbank-7500-debit-1730000000-chicken-republic',
    transactionRef: 'TX-9001',
    sessionId: 'SESS-9001',
    accountIdentifier: '8821',
    ...overrides
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
  };

  // 1. Failed save (permission-denied without extended fields + network failure + read failure)
  await test('Failed transaction save never reports success', async () => {
    const permErr = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied'
    });
    const netErr = Object.assign(new Error('Network unavailable'), {
      code: 'unavailable'
    });

    const coreOnlyTx = buildTx({
      id: 2001,
      deduplicationHash: null,
      transactionRef: null,
      sessionId: null,
      accountIdentifier: null
    });

    const permAdapter: TransactionSaveAdapter = {
      isAuthorized: () => true,
      getExistingTransaction: async () => ({ exists: false }),
      setTransaction: async () => {
        throw permErr;
      }
    };
    const permRes = await saveTransactionToFirestore('user_a', coreOnlyTx, permAdapter);
    assert.equal(permRes.success, false);
    assert.equal(permRes.degraded, undefined);
    assert.ok(permRes.error && permRes.error.toLowerCase().includes('permission'));

    const netAdapter: TransactionSaveAdapter = {
      isAuthorized: () => true,
      getExistingTransaction: async () => ({ exists: false }),
      setTransaction: async () => {
        throw netErr;
      }
    };
    const netRes = await saveTransactionToFirestore('user_a', buildTx({ id: 2002 }), netAdapter);
    assert.equal(netRes.success, false);
    assert.ok(netRes.error);

    const readFailAdapter: TransactionSaveAdapter = {
      isAuthorized: () => true,
      getExistingTransaction: async () => {
        throw permErr;
      },
      setTransaction: async () => {
        throw new Error('Should not be called');
      }
    };
    const readFailRes = await saveTransactionToFirestore('user_a', buildTx({ id: 2003 }), readFailAdapter);
    assert.equal(readFailRes.success, false);
    assert.ok(readFailRes.error);
  });

  // 2. Permission-denied fallback returns explicit degraded result when extended metadata is omitted
  await test('Permission-denied fallback returns explicit degraded result listing omitted fields and fails if fallback fails', async () => {
    const writes: Array<Record<string, unknown>> = [];
    const permErr = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied'
    });

    const degradedAdapter: TransactionSaveAdapter = {
      isAuthorized: () => true,
      nowIso: () => '2026-02-01T10:00:00.000Z',
      getExistingTransaction: async () => ({ exists: false }),
      setTransaction: async (_uid, _id, data) => {
        writes.push({ ...data });
        if ('deduplicationHash' in data || 'transactionRef' in data) {
          throw permErr;
        }
      }
    };

    const degradedRes = await saveTransactionToFirestore(
      'user_a',
      buildTx({ id: 2010 }),
      degradedAdapter
    );
    assert.equal(degradedRes.success, true);
    assert.equal(degradedRes.degraded, true);
    assert.deepEqual(degradedRes.omittedFields, [
      'deduplicationHash',
      'transactionRef',
      'sessionId',
      'accountIdentifier'
    ]);
    assert.ok(degradedRes.warning && degradedRes.warning.includes('deduplicationHash'));
    assert.equal(writes.length, 2);
    assert.equal(writes[1].createdAt, '2026-02-01T10:00:00.000Z');
    assert.equal('deduplicationHash' in writes[1], false);

    // If fallback write ALSO fails, must return success: false
    const bothFailAdapter: TransactionSaveAdapter = {
      isAuthorized: () => true,
      getExistingTransaction: async () => ({ exists: false }),
      setTransaction: async () => {
        throw permErr;
      }
    };
    const bothFailRes = await saveTransactionToFirestore(
      'user_a',
      buildTx({ id: 2011 }),
      bothFailAdapter
    );
    assert.equal(bothFailRes.success, false);
    assert.equal(bothFailRes.degraded, undefined);
    assert.ok(bothFailRes.error);
  });

  // 3. Successful single-transaction cloud deletion defers durable storage until cloud confirms
  await test('Successful signed-in deletion removes optimistically, defers durable persist until cloud confirms, then commits', async () => {
    const tx1 = buildTx({ id: 3001, timestamp: 2000 });
    const tx2 = buildTx({ id: 3002, timestamp: 1000 });
    let uiTransactions = [tx1, tx2];
    let durableTransactions = [tx1, tx2];
    const deletedIds = new Set<number>();
    const errors: Array<string | null> = [];
    const cloudDeferred = createDeferred<void>();

    const coordinator = createTransactionDeletionCoordinator({
      getVerifiedCloudUid: () => 'user_a',
      getSessionGeneration: () => 1,
      getCurrentTransactions: () => uiTransactions,
      applyLocalTransactions: (next, persist) => {
        uiTransactions = next;
        if (persist) durableTransactions = next;
      },
      recordDeletedTransactionId: (id) => deletedIds.add(id),
      unrecordDeletedTransactionId: (id) => deletedIds.delete(id),
      deleteFromCloud: (uid, id) =>
        deleteTransactionFromFirestore(uid, id, {
          isAuthorized: () => true,
          deleteTransaction: async () => cloudDeferred.promise
        }),
      onError: (msg) => errors.push(msg)
    });

    const pending = coordinator.deleteTransaction(3001);

    // Before cloud resolves: removed from UI, NOT yet committed to durable storage
    assert.deepEqual(
      uiTransactions.map((t) => t.id),
      [3002]
    );
    assert.deepEqual(
      durableTransactions.map((t) => t.id),
      [3001, 3002]
    );
    assert.equal(coordinator.isPending(3001), true);
    assert.equal(deletedIds.has(3001), true);

    cloudDeferred.resolve();
    const result = await pending;

    assert.equal(result.success, true);
    assert.equal(coordinator.isPending(3001), false);
    assert.deepEqual(
      durableTransactions.map((t) => t.id),
      [3002]
    );
    assert.equal(deletedIds.has(3001), true);
    assert.equal(errors.filter(Boolean).length, 0);
  });

  // 4. Failed signed-in cloud deletion rolls back transaction and surfaces visible error
  await test('Failed signed-in deletion restores transaction, clears deleted tombstone, and reports visible error', async () => {
    const tx1 = buildTx({ id: 3101, timestamp: 2000 });
    const tx2 = buildTx({ id: 3102, timestamp: 1000 });
    let uiTransactions = [tx1, tx2];
    let durableTransactions = [tx1, tx2];
    const deletedIds = new Set<number>();
    const errors: Array<string | null> = [];

    const permErr = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied'
    });

    const coordinator = createTransactionDeletionCoordinator({
      getVerifiedCloudUid: () => 'user_a',
      getSessionGeneration: () => 1,
      getCurrentTransactions: () => uiTransactions,
      applyLocalTransactions: (next, persist) => {
        uiTransactions = next;
        if (persist) durableTransactions = next;
      },
      recordDeletedTransactionId: (id) => deletedIds.add(id),
      unrecordDeletedTransactionId: (id) => deletedIds.delete(id),
      deleteFromCloud: (uid, id) =>
        deleteTransactionFromFirestore(uid, id, {
          isAuthorized: () => true,
          deleteTransaction: async () => {
            throw permErr;
          }
        }),
      onError: (msg) => errors.push(msg)
    });

    const result = await coordinator.deleteTransaction(3101);
    assert.equal(result.success, false);
    assert.equal(result.code, 'permission-denied');
    assert.deepEqual(
      uiTransactions.map((t) => t.id),
      [3101, 3102]
    );
    assert.deepEqual(
      durableTransactions.map((t) => t.id),
      [3101, 3102]
    );
    assert.equal(deletedIds.has(3101), false);
    assert.ok(errors.some((e) => typeof e === 'string' && e.toLowerCase().includes('permission')));
  });

  // 5. Account switch while deletion is in-flight prevents stale completion from mutating new user's state
  await test('Stale deletion completion after account switch cannot restore or error into another user session', async () => {
    const userATx = buildTx({ id: 3201, narration: 'User A Tx' });
    const userBTx = buildTx({ id: 3299, narration: 'User B Tx' });
    let activeUid: string | null = 'user_a';
    let sessionGeneration = 1;
    let uiTransactions = [userATx];
    let durableTransactions = [userATx];
    const errors: Array<string | null> = [];
    const cloudDeferred = createDeferred<void>();

    const coordinator = createTransactionDeletionCoordinator({
      getVerifiedCloudUid: () => activeUid,
      getSessionGeneration: () => sessionGeneration,
      getCurrentTransactions: () => uiTransactions,
      applyLocalTransactions: (next, persist) => {
        uiTransactions = next;
        if (persist) durableTransactions = next;
      },
      deleteFromCloud: (uid, id) =>
        deleteTransactionFromFirestore(uid, id, {
          isAuthorized: () => true,
          deleteTransaction: async () => cloudDeferred.promise
        }),
      onError: (msg) => errors.push(msg)
    });

    const pendingDelete = coordinator.deleteTransaction(3201);

    // Switch to User B and reset coordinator before User A's cloud delete fails
    activeUid = 'user_b';
    sessionGeneration = 2;
    coordinator.reset();
    uiTransactions = [userBTx];
    durableTransactions = [userBTx];

    cloudDeferred.reject(new Error('Network dropped'));
    const staleResult = await pendingDelete;

    assert.equal(staleResult.skipped, true);
    assert.deepEqual(
      uiTransactions.map((t) => t.id),
      [3299]
    );
    assert.deepEqual(
      durableTransactions.map((t) => t.id),
      [3299]
    );
    assert.equal(errors.length, 0);
  });

  // 6. Guest / local-only deletion deletes immediately without calling Firestore
  await test('Guest mode deletes locally and durably without touching Firestore', async () => {
    const tx1 = buildTx({ id: 3301 });
    let uiTransactions = [tx1];
    let durableTransactions = [tx1];
    let cloudCalls = 0;

    const coordinator = createTransactionDeletionCoordinator({
      getVerifiedCloudUid: () => null,
      getSessionGeneration: () => 1,
      getCurrentTransactions: () => uiTransactions,
      applyLocalTransactions: (next, persist) => {
        uiTransactions = next;
        if (persist) durableTransactions = next;
      },
      deleteFromCloud: async () => {
        cloudCalls++;
        return { success: true };
      },
      onError: () => {}
    });

    const res = await coordinator.deleteTransaction(3301);
    assert.equal(res.success, true);
    assert.equal(cloudCalls, 0);
    assert.equal(uiTransactions.length, 0);
    assert.equal(durableTransactions.length, 0);
  });

  // 7. Cloud existence checks distinguish found, empty, error, and unavailable
  await test('hasCloudStatementTransactions and hasCloudFinancialHistory distinguish found, empty, error, and unavailable', async () => {
    const permErr = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied'
    });
    const netErr = Object.assign(new Error('Failed to get documents because client is offline'), {
      code: 'unavailable'
    });

    // Statement checks
    assert.deepEqual(
      await hasCloudStatementTransactions('user_a', {
        isAuthorized: () => true,
        fetchOneStatementDoc: async () => [{ source: 'STATEMENT' }]
      }),
      { status: 'found', exists: true }
    );
    assert.deepEqual(
      await hasCloudStatementTransactions('user_a', {
        isAuthorized: () => true,
        fetchOneStatementDoc: async () => []
      }),
      { status: 'empty', exists: false }
    );
    const stmtPermRes = await hasCloudStatementTransactions('user_a', {
      isAuthorized: () => true,
      fetchOneStatementDoc: async () => {
        throw permErr;
      }
    });
    assert.equal(stmtPermRes.status, 'error');
    assert.equal(stmtPermRes.exists, false);
    assert.equal(stmtPermRes.code, 'permission-denied');
    assert.ok(stmtPermRes.error);

    assert.deepEqual(
      await hasCloudStatementTransactions('user_a', {
        isAuthorized: () => false,
        fetchOneStatementDoc: async () => [{ source: 'STATEMENT' }]
      }),
      { status: 'unavailable', exists: false }
    );

    // Financial history checks
    assert.deepEqual(
      await hasCloudFinancialHistory('user_a', {
        isAuthorized: () => true,
        hasAnyTransactionDoc: async () => false,
        hasAnyReflectionDoc: async () => true
      }),
      { status: 'found', exists: true }
    );
    assert.deepEqual(
      await hasCloudFinancialHistory('user_a', {
        isAuthorized: () => true,
        hasAnyTransactionDoc: async () => false,
        hasAnyReflectionDoc: async () => false
      }),
      { status: 'empty', exists: false }
    );
    // Transaction query empty, reflection query fails -> MUST be 'error', NOT 'empty'!
    const histErrRes = await hasCloudFinancialHistory('user_a', {
      isAuthorized: () => true,
      hasAnyTransactionDoc: async () => false,
      hasAnyReflectionDoc: async () => {
        throw netErr;
      }
    });
    assert.equal(histErrRes.status, 'error');
    assert.equal(histErrRes.exists, false);
    assert.equal(histErrRes.code, 'unavailable');
    assert.ok(histErrRes.error);

    assert.deepEqual(
      await hasCloudFinancialHistory('user_a', {
        isAuthorized: () => false,
        hasAnyTransactionDoc: async () => true,
        hasAnyReflectionDoc: async () => true
      }),
      { status: 'unavailable', exists: false }
    );
  });

  // 8. Transaction subscription surfaces permission-denied without fallback or erasing state, and ignores stale account errors
  await test('Guarded transaction subscription surfaces permission/fallback errors without erasing state and blocks fallback on permission-denied', () => {
    let currentUid: string | null = 'user_a';
    let fallbackAttached = 0;
    const updates: TransactionEntity[][] = [];
    const errors: string[] = [];
    let primaryErrCb: ((err: unknown) => void) | null = null;

    const unsub1 = createGuardedTransactionSubscription(
      'user_a',
      (txs) => updates.push(txs),
      {
        getCurrentUid: () => currentUid,
        subscribePrimary: (_onNext, onErr) => {
          primaryErrCb = onErr;
          return () => {};
        },
        subscribeFallback: () => {
          fallbackAttached++;
          return () => {};
        }
      },
      (msg) => errors.push(msg)
    );

    primaryErrCb!(
      Object.assign(new Error('Missing or insufficient permissions.'), {
        code: 'permission-denied'
      })
    );
    assert.equal(fallbackAttached, 0);
    assert.equal(updates.length, 0); // Existing local transactions NOT erased
    assert.equal(errors.length, 1);
    assert.ok(errors[0].toLowerCase().includes('permission'));
    unsub1();

    // Non-permission primary error attaches fallback; fallback failure surfaces onError
    let primaryErrCb2: ((err: unknown) => void) | null = null;
    let fallbackErrCb2: ((err: unknown) => void) | null = null;
    const errors2: string[] = [];

    const unsub2 = createGuardedTransactionSubscription(
      'user_a',
      (txs) => updates.push(txs),
      {
        getCurrentUid: () => currentUid,
        subscribePrimary: (_onNext, onErr) => {
          primaryErrCb2 = onErr;
          return () => {};
        },
        subscribeFallback: (_onNext, onErr) => {
          fallbackAttached++;
          fallbackErrCb2 = onErr;
          return () => {};
        }
      },
      (msg) => errors2.push(msg)
    );

    primaryErrCb2!(Object.assign(new Error('Requires index'), { code: 'failed-precondition' }));
    assert.equal(fallbackAttached, 1);
    assert.equal(errors2.length, 0);

    fallbackErrCb2!(Object.assign(new Error('Backend unavailable'), { code: 'unavailable' }));
    assert.equal(errors2.length, 1);
    assert.equal(updates.length, 0);

    // Account switch before a late error arrives -> error MUST be ignored
    currentUid = 'user_b';
    fallbackErrCb2!(Object.assign(new Error('Late error'), { code: 'unavailable' }));
    assert.equal(errors2.length, 1);
    unsub2();
  });

  // 9. Boundary controller routes transaction listener errors cleanly and blocks stale errors after account switch
  await test('PinLockBoundaryController forwards active transaction listener errors and drops stale errors after switch/lock', async () => {
    let activeUser: { uid: string } | null = { uid: 'user_a' };
    const listenerRef: { onError: ((msg: string) => void) | null } = { onError: null };
    const surfacedErrors: Array<{ uid: string; message: string }> = [];

    const controller = createPinLockBoundaryController({
      initialLocked: false,
      isPinEnabled: () => false,
      isSessionLocked: () => false,
      lockCryptoSession: () => {},
      getCurrentFirebaseUser: () => activeUser as never,
      isOnboarded: () => true,
      mapProfile: (u) => ({
        id: u.uid,
        displayName: 'Test',
        email: 'test@example.com',
        photoUrl: null,
        givenName: 'Test',
        lastUpdated: Date.now()
      }),
      getStoredProfile: () => null,
      applyUnlockedProfile: () => {},
      hydrateLocalData: async () => ({
        success: true,
        locked: false,
        transactions: [],
        reflections: {},
        profile: null,
        learnedRules: [],
        failedDatasets: []
      }),
      clearLocalAccountData: async () => ({
        success: true,
        localStorageCleared: true,
        indexedDbCleared: true
      }),
      reconcileAccountOwnership: async (uid) => ({
        action: uid ? 'claimed_empty' : 'kept_local_offline',
        ownerUid: uid,
        canHydrateLocal: true,
        quarantinedKeys: []
      }),
      scrubSensitiveState: () => {},
      setLockedState: () => {},
      subscribeToTransactions: (_uid, _onUpdate, onError) => {
        listenerRef.onError = onError ?? null;
        return () => {};
      },
      onTransactionsReceived: () => {},
      onTransactionsError: (message, uid, isStillValid) => {
        if (!isStillValid()) return;
        surfacedErrors.push({ uid, message });
      }
    });

    await controller.handleAuthStateChangeAsync(activeUser as never, { onboarded: true });
    controller.syncTransactionSubscription({ onboarded: true, firebaseUid: 'user_a' });
    assert.ok(listenerRef.onError);

    const userACallback = listenerRef.onError;
    userACallback('Permission denied for user_a');
    assert.equal(surfacedErrors.length, 1);
    assert.equal(surfacedErrors[0].uid, 'user_a');

    // Switch account to user_b; invoking user_a's stale callback must NOT surface
    activeUser = { uid: 'user_b' };
    await controller.handleAuthStateChangeAsync(activeUser as never, { onboarded: true });
    controller.syncTransactionSubscription({ onboarded: true, firebaseUid: 'user_b' });
    userACallback('Stale error from user_a');
    assert.equal(surfacedErrors.length, 1);

    // Lock session; invoking user_b's callback after lock must NOT surface
    assert.ok(listenerRef.onError);
    const userBCallback = listenerRef.onError;
    controller.lockNow();
    userBCallback('Late error after lock');
    assert.equal(surfacedErrors.length, 1);
  });

  console.log(`PASS: All ${passed} M2 Firestore failure-handling and concurrency tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL: M2 Firestore failure-handling tests failed:', err);
  process.exit(1);
});
