import assert from 'node:assert/strict';
import { deleteField, FieldValue } from 'firebase/firestore';
import { ReflectionType, TransactionEntity } from '../src/types';
import {
  createInsightReflectionCoordinator,
  deleteReflectionFromFirestore,
  ReflectionPersistenceAdapter,
  saveReflectionToFirestore,
  saveTransactionToFirestore,
  TransactionSaveAdapter
} from '../src/utils/firebase';

const DELETE_FIELD_SENTINEL = deleteField();

function isDeleteFieldSentinel(value: unknown): boolean {
  return value instanceof FieldValue && DELETE_FIELD_SENTINEL.isEqual(value);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createInMemoryReflectionFirestore(options?: {
  authorizedUid?: string | null;
  failWriteWith?: Error | null;
  failDeleteWith?: Error | null;
  writeDelayMs?: number;
  deleteDelayMs?: number;
}) {
  const reflectionDocs = new Map<string, Record<string, unknown>>();
  const txDocs = new Map<string, Record<string, unknown>>();
  let writeCalls = 0;
  let deleteCalls = 0;
  let readCalls = 0;
  let clock = 1712800000000;

  let currentFailWrite = options?.failWriteWith ?? null;
  let currentFailDelete = options?.failDeleteWith ?? null;
  let currentAuthorizedUid = options?.authorizedUid;

  const refKey = (uid: string, id: string) => `users/${uid}/reflections/${id}`;
  const txKey = (uid: string, id: string) => `users/${uid}/transactions/${id}`;

  const reflectionAdapter: ReflectionPersistenceAdapter = {
    isAuthorized: (uid: string) =>
      currentAuthorizedUid === undefined ? true : currentAuthorizedUid === uid,
    nowMs: () => {
      clock += 1000;
      return clock;
    },
    getExistingReflection: async (uid: string, id: string) => {
      readCalls += 1;
      const existing = reflectionDocs.get(refKey(uid, id));
      return existing ? { exists: true, data: { ...existing } } : { exists: false };
    },
    setReflection: async (uid, id, data) => {
      writeCalls += 1;
      if (options?.writeDelayMs) await sleep(options.writeDelayMs);
      if (currentFailWrite) throw currentFailWrite;

      // Simulate Firestore rules schema validation for reflections
      const keys = Object.keys(data).sort();
      assert.deepEqual(keys, ['id', 'reflection', 'updatedAt', 'userId']);
      assert.equal(data.id, id);
      assert.equal(data.userId, uid);
      assert.ok(data.reflection === 'NEED' || data.reflection === 'WANT');
      assert.equal(typeof data.updatedAt, 'number');
      assert.ok(data.updatedAt > 0);

      reflectionDocs.set(refKey(uid, id), { ...data });
    },
    deleteReflection: async (uid, id) => {
      deleteCalls += 1;
      if (options?.deleteDelayMs) await sleep(options.deleteDelayMs);
      if (currentFailDelete) throw currentFailDelete;
      reflectionDocs.delete(refKey(uid, id));
    }
  };

  const txAdapter: TransactionSaveAdapter = {
    isAuthorized: (uid: string) =>
      currentAuthorizedUid === undefined ? true : currentAuthorizedUid === uid,
    nowIso: () => '2026-04-11T08:00:00.000Z',
    getExistingTransaction: async (uid: string, id: string) => {
      const existing = txDocs.get(txKey(uid, id));
      return existing ? { exists: true, data: { ...existing } } : { exists: false };
    },
    setTransaction: async (uid, id, data, writeOptions) => {
      const key = txKey(uid, id);
      const existing = txDocs.get(key);
      const merged: Record<string, unknown> = existing && writeOptions.merge ? { ...existing } : {};
      for (const [k, v] of Object.entries(data)) {
        if (isDeleteFieldSentinel(v)) {
          delete merged[k];
        } else {
          merged[k] = v;
        }
      }
      txDocs.set(key, merged);
    }
  };

  return {
    reflectionAdapter,
    txAdapter,
    reflectionDocs,
    txDocs,
    getReflectionDoc: (uid: string, id: string) => reflectionDocs.get(refKey(uid, id)),
    getTxDoc: (uid: string, id: number | string) => txDocs.get(txKey(uid, String(id))),
    setFailWrite: (err: Error | null) => {
      currentFailWrite = err;
    },
    setFailDelete: (err: Error | null) => {
      currentFailDelete = err;
    },
    setAuthorizedUid: (uid: string | null | undefined) => {
      currentAuthorizedUid = uid;
    },
    getCounts: () => ({ readCalls, writeCalls, deleteCalls })
  };
}

function makeTx(overrides: Partial<TransactionEntity> = {}): TransactionEntity {
  return {
    id: 1712800001001,
    amount: 25000,
    type: 'DEBIT',
    category: 'FOOD',
    narration: 'SPAR GROCERIES VICTORIA ISLAND',
    bankName: 'GTBank',
    source: 'STATEMENT',
    timestamp: 1712800000000,
    reflection: null,
    deduplicationHash: 'hash_insight_refl_001',
    ...overrides
  };
}

function createTestAppHarness(
  firestore: ReturnType<typeof createInMemoryReflectionFirestore>,
  initialUid: string | null,
  initialTransactions: TransactionEntity[] = []
) {
  let cloudUid: string | null = initialUid;
  let uiReflections: Record<string, ReflectionType> = {};
  let persistedReflections: Record<string, ReflectionType> = {};
  let uiTransactions: TransactionEntity[] = [...initialTransactions];
  let persistedTransactions: TransactionEntity[] = [...initialTransactions];
  let lastError: string | null = null;
  const errorHistory: Array<string | null> = [];

  const coordinator = createInsightReflectionCoordinator({
    getVerifiedCloudUid: () => cloudUid,
    getCurrentReflections: () => uiReflections,
    applyLocalReflections: (next, persistToStorage) => {
      uiReflections = { ...next };
      if (persistToStorage) {
        persistedReflections = { ...next };
      }
    },
    getCurrentTransactions: () => uiTransactions,
    applyLocalTransactions: (next, persistToStorage) => {
      uiTransactions = [...next];
      if (persistToStorage) {
        persistedTransactions = [...next];
      }
    },
    saveReflection: (uid, id, refl) =>
      saveReflectionToFirestore(uid, id, refl, firestore.reflectionAdapter),
    deleteReflection: (uid, id) =>
      deleteReflectionFromFirestore(uid, id, firestore.reflectionAdapter),
    saveTransaction: (uid, tx) => saveTransactionToFirestore(uid, tx, firestore.txAdapter),
    onError: (msg) => {
      lastError = msg;
      errorHistory.push(msg);
    }
  });

  return {
    coordinator,
    setCloudUid: (uid: string | null) => {
      cloudUid = uid;
    },
    getState: () => ({
      uiReflections,
      persistedReflections,
      uiTransactions,
      persistedTransactions,
      lastError,
      errorHistory
    })
  };
}

async function runTests() {
  const uid = 'uid_insight_owner';
  let passed = 0;

  // 1. Creating an insight reflection persists value + updatedAt in Firestore and local storage
  {
    const fs = createInMemoryReflectionFirestore({ authorizedUid: uid });
    const app = createTestAppHarness(fs, uid);

    const res = await app.coordinator.applyReflectionChange({
      insightId: 'weekly_summary_2935',
      reflection: 'NEED'
    });

    assert.equal(res.success, true);
    const stored = fs.getReflectionDoc(uid, 'weekly_summary_2935');
    assert.ok(stored);
    assert.equal(stored.id, 'weekly_summary_2935');
    assert.equal(stored.userId, uid);
    assert.equal(stored.reflection, 'NEED');
    assert.equal(typeof stored.updatedAt, 'number');
    assert.equal(app.getState().uiReflections['weekly_summary_2935'], 'NEED');
    assert.equal(app.getState().persistedReflections['weekly_summary_2935'], 'NEED');
    assert.equal(app.getState().lastError, null);
    passed++;
  }

  // 2. Updating an insight reflection (NEED -> WANT) updates reflection and advances updatedAt
  {
    const fs = createInMemoryReflectionFirestore({ authorizedUid: uid });
    const app = createTestAppHarness(fs, uid);

    await app.coordinator.applyReflectionChange({
      insightId: 'cat_change_FOOD_6848',
      reflection: 'NEED'
    });
    const firstUpdatedAt = fs.getReflectionDoc(uid, 'cat_change_FOOD_6848')?.updatedAt as number;

    const res = await app.coordinator.applyReflectionChange({
      insightId: 'cat_change_FOOD_6848',
      reflection: 'WANT'
    });

    assert.equal(res.success, true);
    const updated = fs.getReflectionDoc(uid, 'cat_change_FOOD_6848');
    assert.ok(updated);
    assert.equal(updated.reflection, 'WANT');
    assert.ok((updated.updatedAt as number) > firstUpdatedAt);
    assert.equal(app.getState().uiReflections['cat_change_FOOD_6848'], 'WANT');
    assert.equal(app.getState().persistedReflections['cat_change_FOOD_6848'], 'WANT');
    passed++;
  }

  // 3. Clearing an insight reflection deletes the Firestore document and clears local state
  {
    const fs = createInMemoryReflectionFirestore({ authorizedUid: uid });
    const app = createTestAppHarness(fs, uid);

    await app.coordinator.applyReflectionChange({
      insightId: 'monthly_summary_1',
      reflection: 'WANT'
    });
    assert.ok(fs.getReflectionDoc(uid, 'monthly_summary_1'));

    const clearRes = await app.coordinator.applyReflectionChange({
      insightId: 'monthly_summary_1',
      reflection: undefined
    });

    assert.equal(clearRes.success, true);
    assert.equal(fs.getReflectionDoc(uid, 'monthly_summary_1'), undefined);
    assert.equal('monthly_summary_1' in app.getState().uiReflections, false);
    assert.equal('monthly_summary_1' in app.getState().persistedReflections, false);
    assert.equal(app.getState().lastError, null);

    // Clearing again when document is already absent succeeds idempotently without calling deleteDoc
    const countsBefore = fs.getCounts();
    const secondClear = await app.coordinator.applyReflectionChange({
      insightId: 'monthly_summary_1',
      reflection: undefined
    });
    assert.equal(secondClear.success, true);
    assert.equal(fs.getCounts().deleteCalls, countsBefore.deleteCalls);
    passed++;
  }

  // 4. Failed Firestore deletion does NOT conceal failure: rolls back local state + reports error
  {
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      const fs = createInMemoryReflectionFirestore({ authorizedUid: uid });
      const tx = makeTx({ id: 1712800001010 });
      await saveTransactionToFirestore(uid, tx, fs.txAdapter);
      const app = createTestAppHarness(fs, uid, [tx]);

      // Seed an unrelated insight + the target linked insight
      await app.coordinator.applyReflectionChange({
        insightId: 'welcome_seed',
        reflection: 'NEED'
      });
      await app.coordinator.applyReflectionChange({
        insightId: `spike_${tx.id}`,
        relatedTxId: tx.id,
        reflection: 'WANT'
      });

      assert.equal(fs.getReflectionDoc(uid, `spike_${tx.id}`)?.reflection, 'WANT');
      assert.equal(fs.getTxDoc(uid, tx.id)?.reflection, 'WANT');

      // Inject cloud deletion failure
      fs.setFailDelete(new Error('Network unavailable'));

      const failedClear = await app.coordinator.applyReflectionChange({
        insightId: `spike_${tx.id}`,
        relatedTxId: tx.id,
        reflection: undefined
      });

      assert.equal(failedClear.success, false);
      assert.ok(app.getState().lastError, 'User-visible error must be surfaced on failed deletion');

      // Local state and durable storage must roll back to WANT (consistent with Firestore)
      assert.equal(app.getState().uiReflections[`spike_${tx.id}`], 'WANT');
      assert.equal(app.getState().persistedReflections[`spike_${tx.id}`], 'WANT');
      assert.equal(app.getState().uiTransactions[0].reflection, 'WANT');
      assert.equal(app.getState().persistedTransactions[0].reflection, 'WANT');
      assert.equal(fs.getReflectionDoc(uid, `spike_${tx.id}`)?.reflection, 'WANT');

      // Unrelated reflection remains intact
      assert.equal(app.getState().uiReflections['welcome_seed'], 'NEED');
    } finally {
      console.error = originalConsoleError;
    }
    passed++;
  }

  // 5. Failed Firestore creation rolls back optimistic local state and surfaces error
  {
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      const fs = createInMemoryReflectionFirestore({
        authorizedUid: uid,
        failWriteWith: new Error('Permission denied')
      });
      const app = createTestAppHarness(fs, uid);

      const failedSave = await app.coordinator.applyReflectionChange({
        insightId: 'weekly_summary_fail',
        reflection: 'NEED'
      });

      assert.equal(failedSave.success, false);
      assert.ok(app.getState().lastError);
      assert.equal('weekly_summary_fail' in app.getState().uiReflections, false);
      assert.equal('weekly_summary_fail' in app.getState().persistedReflections, false);
      assert.equal(fs.getReflectionDoc(uid, 'weekly_summary_fail'), undefined);
    } finally {
      console.error = originalConsoleError;
    }
    passed++;
  }

  // 6. Ownership rejection: unauthorized UID cannot save or delete another user's reflection,
  //    and mismatched stored document userId blocks deletion
  {
    const ownerUid = 'uid_user_a';
    const otherUid = 'uid_user_b';
    const fs = createInMemoryReflectionFirestore({ authorizedUid: ownerUid });

    // Owner creates reflection
    const created = await saveReflectionToFirestore(
      ownerUid,
      'weekly_summary_owned',
      'NEED',
      fs.reflectionAdapter
    );
    assert.equal(created.success, true);

    // Switch active session to User B and try to save or delete under User A's path
    fs.setAuthorizedUid(otherUid);
    const countsBefore = fs.getCounts();

    const blockedWrite = await saveReflectionToFirestore(
      ownerUid,
      'weekly_summary_owned',
      'WANT',
      fs.reflectionAdapter
    );
    const blockedDelete = await deleteReflectionFromFirestore(
      ownerUid,
      'weekly_summary_owned',
      fs.reflectionAdapter
    );

    assert.equal(blockedWrite.success, false);
    assert.equal(blockedDelete.success, false);
    assert.deepEqual(fs.getCounts(), countsBefore);
    assert.equal(fs.getReflectionDoc(ownerUid, 'weekly_summary_owned')?.reflection, 'NEED');

    // Stored document ownership mismatch guard: even if path matches active UID, refuse to delete
    // if the stored document's userId belongs to someone else
    fs.setAuthorizedUid(ownerUid);
    fs.reflectionDocs.set(`users/${ownerUid}/reflections/corrupted_owner_doc`, {
      id: 'corrupted_owner_doc',
      userId: otherUid,
      reflection: 'WANT',
      updatedAt: 1712800000999
    });
    const mismatchDelete = await deleteReflectionFromFirestore(
      ownerUid,
      'corrupted_owner_doc',
      fs.reflectionAdapter
    );
    assert.equal(mismatchDelete.success, false);
    assert.ok(fs.getReflectionDoc(ownerUid, 'corrupted_owner_doc'));
    passed++;
  }

  // 7. Rapid repeated toggles (slow NEED -> clear -> WANT -> clear):
  //    stale async operations cannot restore a cleared reflection in Firestore or local state
  {
    const fs = createInMemoryReflectionFirestore({
      authorizedUid: uid,
      writeDelayMs: 25,
      deleteDelayMs: 5
    });
    const app = createTestAppHarness(fs, uid);

    const results = await Promise.all([
      app.coordinator.applyReflectionChange({ insightId: 'rapid_insight', reflection: 'NEED' }),
      app.coordinator.applyReflectionChange({ insightId: 'rapid_insight', reflection: undefined }),
      app.coordinator.applyReflectionChange({ insightId: 'rapid_insight', reflection: 'WANT' }),
      app.coordinator.applyReflectionChange({ insightId: 'rapid_insight', reflection: undefined })
    ]);

    assert.equal(results[3].success, true);
    assert.equal(results[3].superseded, undefined);
    assert.equal(fs.getReflectionDoc(uid, 'rapid_insight'), undefined);
    assert.equal('rapid_insight' in app.getState().uiReflections, false);
    assert.equal('rapid_insight' in app.getState().persistedReflections, false);
    assert.equal(app.getState().lastError, null);
    passed++;
  }

  // 8. Linked transaction-reflection compatibility: setting then clearing removes both the
  //    insight reflection doc AND the transaction's reflection field while preserving createdAt
  {
    const fs = createInMemoryReflectionFirestore({ authorizedUid: uid });
    const tx = makeTx({ id: 1712800001020 });
    await saveTransactionToFirestore(uid, tx, fs.txAdapter);
    const originalCreatedAt = fs.getTxDoc(uid, tx.id)?.createdAt;
    assert.equal(typeof originalCreatedAt, 'string');

    const app = createTestAppHarness(fs, uid, [tx]);

    await app.coordinator.applyReflectionChange({
      insightId: `spike_${tx.id}`,
      relatedTxId: tx.id,
      reflection: 'NEED'
    });
    assert.equal(fs.getReflectionDoc(uid, `spike_${tx.id}`)?.reflection, 'NEED');
    assert.equal(fs.getTxDoc(uid, tx.id)?.reflection, 'NEED');

    await app.coordinator.applyReflectionChange({
      insightId: `spike_${tx.id}`,
      relatedTxId: tx.id,
      reflection: undefined
    });

    assert.equal(fs.getReflectionDoc(uid, `spike_${tx.id}`), undefined);
    const storedTx = fs.getTxDoc(uid, tx.id);
    assert.ok(storedTx);
    assert.equal('reflection' in storedTx, false);
    assert.equal(storedTx.createdAt, originalCreatedAt);
    assert.equal(app.getState().uiTransactions[0].reflection, null);
    assert.equal(app.getState().persistedTransactions[0].reflection, null);
    passed++;
  }

  // 9. Sign-out / account switch reset mid-flight prevents stale completion from mutating next user
  {
    const fs = createInMemoryReflectionFirestore({
      authorizedUid: uid,
      writeDelayMs: 30
    });
    const app = createTestAppHarness(fs, uid);

    const pendingSave = app.coordinator.applyReflectionChange({
      insightId: 'in_flight_insight',
      reflection: 'NEED'
    });

    // User signs out before the async save finishes
    app.coordinator.reset();
    app.setCloudUid(null);
    fs.setAuthorizedUid(null);

    const res = await pendingSave;
    assert.equal(res.superseded, true);
    assert.equal('in_flight_insight' in app.getState().persistedReflections, false);
    passed++;
  }

  // 10. Guest / local-only mode updates and clears locally without calling Firestore
  {
    const fs = createInMemoryReflectionFirestore({ authorizedUid: null });
    const app = createTestAppHarness(fs, null);

    await app.coordinator.applyReflectionChange({ insightId: 'guest_insight', reflection: 'NEED' });
    assert.equal(app.getState().uiReflections['guest_insight'], 'NEED');
    assert.equal(app.getState().persistedReflections['guest_insight'], 'NEED');

    await app.coordinator.applyReflectionChange({
      insightId: 'guest_insight',
      reflection: undefined
    });
    assert.equal('guest_insight' in app.getState().uiReflections, false);
    assert.equal('guest_insight' in app.getState().persistedReflections, false);
    assert.deepEqual(fs.getCounts(), { readCalls: 0, writeCalls: 0, deleteCalls: 0 });
    passed++;
  }

  console.log(`PASS: All ${passed} insight reflection persistence tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
