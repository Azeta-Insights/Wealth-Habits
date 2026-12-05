import assert from 'node:assert/strict';
import { deleteField, FieldValue } from 'firebase/firestore';
import { TransactionEntity } from '../src/types';
import {
  createGuardedTransactionSubscription,
  saveTransactionToFirestore,
  TransactionSaveAdapter
} from '../src/utils/firebase';

const DELETE_FIELD_SENTINEL = deleteField();

function isDeleteFieldSentinel(value: unknown): boolean {
  return value instanceof FieldValue && DELETE_FIELD_SENTINEL.isEqual(value);
}

interface RecordedWrite {
  userId: string;
  txId: string;
  payload: Record<string, unknown>;
  options: { merge: true };
}

/**
 * In-memory Firestore harness simulating `setDoc(..., { merge: true })`,
 * `deleteField()` transforms, immutable `createdAt`, and planned strict
 * `reflection in ['NEED', 'WANT']` rules (rejecting `null` or invalid strings).
 */
function createReflectionFirestoreHarness(options?: {
  rejectExtendedFields?: boolean;
  authorizedUid?: string | null;
  delayMs?: number;
}) {
  const store = new Map<string, Record<string, unknown>>();
  const writes: RecordedWrite[] = [];
  let clock = 0;
  const timestamps = [
    '2026-04-10T09:00:00.000Z',
    '2026-04-10T10:00:00.000Z',
    '2026-04-10T11:00:00.000Z',
    '2026-04-10T12:00:00.000Z'
  ];

  const keyFor = (userId: string, txId: string) => `users/${userId}/transactions/${txId}`;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const adapter: TransactionSaveAdapter = {
    isAuthorized: (uid: string) =>
      options?.authorizedUid === undefined ? true : options.authorizedUid === uid,
    nowIso: () => {
      const iso = timestamps[Math.min(clock, timestamps.length - 1)];
      clock += 1;
      return iso;
    },
    getExistingTransaction: async (userId: string, txId: string) => {
      if (options?.delayMs) await sleep(options.delayMs);
      const existing = store.get(keyFor(userId, txId));
      return existing ? { exists: true, data: { ...existing } } : { exists: false };
    },
    setTransaction: async (
      userId: string,
      txId: string,
      data: Record<string, unknown>,
      writeOptions: { merge: true }
    ) => {
      if (options?.delayMs) await sleep(options.delayMs);

      const extendedKeys = ['deduplicationHash', 'transactionRef', 'sessionId', 'accountIdentifier'];
      if (options?.rejectExtendedFields && extendedKeys.some((k) => k in data)) {
        const err = new Error('Missing or insufficient permissions.') as Error & { code: string };
        err.code = 'permission-denied';
        throw err;
      }

      const key = keyFor(userId, txId);
      const existing = store.get(key);

      // Apply Firestore merge + deleteField() removal semantics
      const merged: Record<string, unknown> = existing && writeOptions.merge ? { ...existing } : {};
      for (const [field, value] of Object.entries(data)) {
        if (isDeleteFieldSentinel(value)) {
          delete merged[field];
        } else {
          merged[field] = value;
        }
      }

      // Enforce immutable createdAt on update
      if (existing && 'createdAt' in existing && merged.createdAt !== existing.createdAt) {
        const err = new Error('Immutable createdAt violation: permission-denied') as Error & {
          code: string;
        };
        err.code = 'permission-denied';
        throw err;
      }

      // Enforce planned Firestore rule: (!('reflection' in data) || data.reflection in ['NEED', 'WANT'])
      if ('reflection' in merged && merged.reflection !== 'NEED' && merged.reflection !== 'WANT') {
        const err = new Error(
          `Reflection schema violation (${String(merged.reflection)}): permission-denied`
        ) as Error & { code: string };
        err.code = 'permission-denied';
        throw err;
      }

      writes.push({
        userId,
        txId,
        payload: { ...data },
        options: writeOptions
      });
      store.set(key, merged);
    }
  };

  return {
    adapter,
    writes,
    getStored: (userId: string, txId: string | number) => store.get(keyFor(userId, String(txId))),
    listStoredForUser: (userId: string) => {
      const prefix = `users/${userId}/transactions/`;
      const docs: Array<Record<string, unknown>> = [];
      for (const [k, v] of store.entries()) {
        if (k.startsWith(prefix)) {
          docs.push({ ...v });
        }
      }
      return docs;
    }
  };
}

function makeTx(overrides: Partial<TransactionEntity> = {}): TransactionEntity {
  return {
    id: 1712739600001,
    amount: 8500,
    type: 'DEBIT',
    category: 'FOOD',
    narration: 'CHOWDECK LUNCH ORDER',
    bankName: 'Kuda Bank',
    source: 'STATEMENT',
    timestamp: 1712739600000,
    reflection: null,
    deduplicationHash: 'hash_reflection_test_001',
    transactionRef: 'REF-REFL-001',
    sessionId: '000013260410090000112233445566',
    accountIdentifier: '9876543210',
    ...overrides
  };
}

async function runTests() {
  const uid = 'uid_reflection_owner';
  let passed = 0;

  // 1. Setting reflection to NEED persists NEED and preserves all unrelated fields
  {
    const harness = createReflectionFirestoreHarness();
    const tx = makeTx();

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    assert.equal('reflection' in harness.writes[0].payload, false);
    assert.equal('reflection' in (harness.getStored(uid, tx.id) || {}), false);

    await saveTransactionToFirestore(uid, { ...tx, reflection: 'NEED' }, harness.adapter);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.reflection, 'NEED');
    assert.equal(stored.createdAt, '2026-04-10T09:00:00.000Z');
    assert.equal(stored.amount, 8500);
    assert.equal(stored.category, 'FOOD');
    assert.equal(stored.narration, 'CHOWDECK LUNCH ORDER');
    assert.equal(stored.bankName, 'Kuda Bank');
    assert.equal(stored.deduplicationHash, 'hash_reflection_test_001');
    assert.equal(stored.transactionRef, 'REF-REFL-001');
    assert.equal(stored.sessionId, '000013260410090000112233445566');
    assert.equal(stored.accountIdentifier, '9876543210');
    passed++;
  }

  // 2. Setting reflection to WANT updates stored value to WANT and preserves all unrelated fields
  {
    const harness = createReflectionFirestoreHarness();
    const tx = makeTx({ id: 1712739600002, reflection: 'NEED' });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    assert.equal(harness.getStored(uid, tx.id)?.reflection, 'NEED');

    await saveTransactionToFirestore(uid, { ...tx, reflection: 'WANT' }, harness.adapter);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.reflection, 'WANT');
    assert.equal(stored.createdAt, '2026-04-10T09:00:00.000Z');
    assert.equal(stored.deduplicationHash, 'hash_reflection_test_001');
    assert.equal(stored.transactionRef, 'REF-REFL-001');
    passed++;
  }

  // 3. Clearing an existing reflection explicitly sends deleteField(), removes the Firestore key,
  //    never writes null, preserves all unrelated fields, and maps back to reflection: null locally
  {
    const harness = createReflectionFirestoreHarness();
    const tx = makeTx({ id: 1712739600003, reflection: 'NEED' });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    assert.equal(harness.getStored(uid, tx.id)?.reflection, 'NEED');

    // Clear reflection (e.g., user toggles NEED off or clears insight reflection)
    await saveTransactionToFirestore(uid, { ...tx, reflection: null }, harness.adapter);

    assert.equal(harness.writes.length, 2);
    const clearWrite = harness.writes[1];
    assert.deepEqual(clearWrite.options, { merge: true });
    assert.equal(
      isDeleteFieldSentinel(clearWrite.payload.reflection),
      true,
      'Clearing an existing reflection must pass Firestore deleteField() sentinel'
    );
    assert.notEqual(clearWrite.payload.reflection, null);
    assert.equal('createdAt' in clearWrite.payload, false);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal('reflection' in stored, false, 'reflection key must be deleted from Firestore doc');
    assert.equal(stored.createdAt, '2026-04-10T09:00:00.000Z');
    assert.equal(stored.amount, 8500);
    assert.equal(stored.category, 'FOOD');
    assert.equal(stored.narration, 'CHOWDECK LUNCH ORDER');
    assert.equal(stored.bankName, 'Kuda Bank');
    assert.equal(stored.deduplicationHash, 'hash_reflection_test_001');
    assert.equal(stored.transactionRef, 'REF-REFL-001');
    assert.equal(stored.sessionId, '000013260410090000112233445566');
    assert.equal(stored.accountIdentifier, '9876543210');

    // Verify realtime subscription mapping stays consistent with cleared state
    let mappedTxs: TransactionEntity[] = [];
    const unsub = createGuardedTransactionSubscription(
      uid,
      (txs) => {
        mappedTxs = txs;
      },
      {
        getCurrentUid: () => uid,
        subscribePrimary: (onNext) => {
          onNext(harness.listStoredForUser(uid));
          return () => {};
        },
        subscribeFallback: () => () => {}
      }
    );
    unsub();
    assert.equal(mappedTxs.length, 1);
    assert.equal(mappedTxs[0].reflection, null);
    assert.equal(mappedTxs[0].category, 'FOOD');
    assert.equal(mappedTxs[0].deduplicationHash, 'hash_reflection_test_001');
    passed++;
  }

  // 4. Clearing with `reflection: undefined` also deletes an existing WANT reflection
  {
    const harness = createReflectionFirestoreHarness();
    const tx = makeTx({ id: 1712739600004, reflection: 'WANT' });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    assert.equal(harness.getStored(uid, tx.id)?.reflection, 'WANT');

    await saveTransactionToFirestore(uid, { ...tx, reflection: undefined }, harness.adapter);

    assert.equal(isDeleteFieldSentinel(harness.writes[1].payload.reflection), true);
    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal('reflection' in stored, false);
    assert.equal(stored.createdAt, '2026-04-10T09:00:00.000Z');
    passed++;
  }

  // 5. Unrelated update on a transaction that has NO reflection does not unnecessarily send deleteField()
  {
    const harness = createReflectionFirestoreHarness();
    const tx = makeTx({ id: 1712739600005, reflection: null });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    await saveTransactionToFirestore(uid, { ...tx, category: 'TRANSPORT' }, harness.adapter);

    assert.equal('reflection' in harness.writes[1].payload, false);
    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.category, 'TRANSPORT');
    assert.equal('reflection' in stored, false);
    assert.equal(stored.createdAt, '2026-04-10T09:00:00.000Z');
    passed++;
  }

  // 6. Rapid back-to-back set -> clear -> set -> clear serializes accurately without leaving stale reflection
  {
    const harness = createReflectionFirestoreHarness({ delayMs: 10 });
    const tx = makeTx({ id: 1712739600006, reflection: null });

    await saveTransactionToFirestore(uid, tx, harness.adapter);

    await Promise.all([
      saveTransactionToFirestore(uid, { ...tx, reflection: 'NEED' }, harness.adapter),
      saveTransactionToFirestore(uid, { ...tx, reflection: null }, harness.adapter),
      saveTransactionToFirestore(uid, { ...tx, reflection: 'WANT' }, harness.adapter),
      saveTransactionToFirestore(uid, { ...tx, reflection: null }, harness.adapter)
    ]);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal('reflection' in stored, false);
    assert.equal(stored.createdAt, '2026-04-10T09:00:00.000Z');
    passed++;
  }

  // 7. Bulk clearing across multiple transactions removes reflections on each while preserving all other fields
  {
    const harness = createReflectionFirestoreHarness();
    const txs = [
      makeTx({ id: 1712739600010, reflection: 'NEED', amount: 3000 }),
      makeTx({ id: 1712739600011, reflection: 'WANT', amount: 4500 }),
      makeTx({ id: 1712739600012, reflection: null, amount: 6000 })
    ];

    await Promise.all(txs.map((t) => saveTransactionToFirestore(uid, t, harness.adapter)));
    assert.equal(harness.getStored(uid, 1712739600010)?.reflection, 'NEED');
    assert.equal(harness.getStored(uid, 1712739600011)?.reflection, 'WANT');
    assert.equal('reflection' in (harness.getStored(uid, 1712739600012) || {}), false);

    // Bulk clear
    await Promise.all(
      txs.map((t) => saveTransactionToFirestore(uid, { ...t, reflection: null }, harness.adapter))
    );

    for (const t of txs) {
      const stored = harness.getStored(uid, t.id);
      assert.ok(stored);
      assert.equal('reflection' in stored, false);
      assert.equal(stored.amount, t.amount);
      assert.equal(typeof stored.createdAt, 'string');
    }
    passed++;
  }

  // 8. Extended-field permission-denied fallback also deletes existing reflection cleanly
  {
    const harness = createReflectionFirestoreHarness({ rejectExtendedFields: true });
    const tx = makeTx({ id: 1712739600020, reflection: 'NEED' });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    assert.equal(harness.getStored(uid, tx.id)?.reflection, 'NEED');

    await saveTransactionToFirestore(uid, { ...tx, reflection: null }, harness.adapter);

    assert.equal(isDeleteFieldSentinel(harness.writes[1].payload.reflection), true);
    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal('reflection' in stored, false);
    assert.equal(stored.createdAt, '2026-04-10T09:00:00.000Z');
    passed++;
  }

  // 9. Unauthorized user cannot set or clear a reflection
  {
    const harness = createReflectionFirestoreHarness({ authorizedUid: 'uid_different_user' });
    const tx = makeTx({ id: 1712739600030, reflection: 'NEED' });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    assert.equal(harness.writes.length, 0);
    passed++;
  }

  console.log(`PASS: All ${passed} transaction reflection set/clear tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
