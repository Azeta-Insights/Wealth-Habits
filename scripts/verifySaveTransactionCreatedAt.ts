import assert from 'node:assert/strict';
import { deleteField, FieldValue } from 'firebase/firestore';
import { TransactionEntity } from '../src/types';
import { saveTransactionToFirestore, TransactionSaveAdapter } from '../src/utils/firebase';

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
 * In-memory Firestore simulation enforcing immutable `createdAt` on updates
 * and `deleteField()` field-removal semantics (matching the stronger Firestore
 * Security Rules target behaviour).
 */
function createInMemoryFirestoreHarness(options?: {
  rejectExtendedFields?: boolean;
  failGetWith?: Error | null;
  authorizedUid?: string | null;
  getDelayMs?: number;
  setDelayMs?: number;
}) {
  const store = new Map<string, Record<string, unknown>>();
  const writes: RecordedWrite[] = [];
  let getCalls = 0;
  let clockTicks = 0;
  const timestamps = [
    '2026-04-01T08:00:00.000Z',
    '2026-04-02T09:15:00.000Z',
    '2026-04-03T10:30:00.000Z',
    '2026-04-04T11:45:00.000Z',
    '2026-04-05T12:00:00.000Z',
    '2026-04-06T13:15:00.000Z'
  ];

  const keyFor = (userId: string, txId: string) => `users/${userId}/transactions/${txId}`;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const adapter: TransactionSaveAdapter = {
    isAuthorized: (uid: string) =>
      options?.authorizedUid === undefined ? true : options.authorizedUid === uid,
    nowIso: () => {
      const value = timestamps[Math.min(clockTicks, timestamps.length - 1)];
      clockTicks += 1;
      return value;
    },
    getExistingTransaction: async (userId: string, txId: string) => {
      getCalls += 1;
      if (options?.getDelayMs) await sleep(options.getDelayMs);
      if (options?.failGetWith) throw options.failGetWith;
      const existing = store.get(keyFor(userId, txId));
      return existing ? { exists: true, data: { ...existing } } : { exists: false };
    },
    setTransaction: async (
      userId: string,
      txId: string,
      data: Record<string, unknown>,
      writeOptions: { merge: true }
    ) => {
      if (options?.setDelayMs) await sleep(options.setDelayMs);

      const extendedKeys = ['deduplicationHash', 'transactionRef', 'sessionId', 'accountIdentifier'];
      if (options?.rejectExtendedFields && extendedKeys.some((k) => k in data)) {
        const err = new Error('Missing or insufficient permissions.') as Error & { code: string };
        err.code = 'permission-denied';
        throw err;
      }

      const key = keyFor(userId, txId);
      const existing = store.get(key);

      // Simulate Firestore merge + deleteField() transforms
      const merged: Record<string, unknown> = existing && writeOptions.merge ? { ...existing } : {};
      for (const [field, value] of Object.entries(data)) {
        if (isDeleteFieldSentinel(value)) {
          delete merged[field];
        } else {
          merged[field] = value;
        }
      }

      // Simulate planned Firestore rules: immutable createdAt & strict reflection enum when present
      if (existing && 'createdAt' in existing) {
        if (merged.createdAt !== existing.createdAt) {
          const err = new Error('Immutable createdAt rule violation: permission-denied') as Error & {
            code: string;
          };
          err.code = 'permission-denied';
          throw err;
        }
      }
      if ('reflection' in merged && merged.reflection !== 'NEED' && merged.reflection !== 'WANT') {
        const err = new Error('Invalid reflection value rule violation: permission-denied') as Error & {
          code: string;
        };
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
    store,
    writes,
    getReadCount: () => getCalls,
    getStored: (userId: string, txId: string | number) => store.get(keyFor(userId, String(txId)))
  };
}

function makeBaseTransaction(overrides: Partial<TransactionEntity> = {}): TransactionEntity {
  return {
    id: 1711958400001,
    amount: 12500,
    type: 'DEBIT',
    category: 'OTHER',
    narration: 'POS PURCHASE CHICKEN REPUBLIC LEKKI',
    bankName: 'GTBank',
    source: 'STATEMENT',
    timestamp: 1711958400000,
    reflection: null,
    deduplicationHash: 'hash_abc123456789',
    transactionRef: 'REF-998877',
    sessionId: '000013260401080000123456789012',
    accountIdentifier: '0123456789',
    ...overrides
  };
}

async function runTests() {
  const uid = 'uid_test_user_1';
  let passed = 0;

  // 1. Initial creation sets createdAt and preserves all fields + deduplication metadata
  {
    const harness = createInMemoryFirestoreHarness();
    const tx = makeBaseTransaction();

    await saveTransactionToFirestore(uid, tx, harness.adapter);

    assert.equal(harness.writes.length, 1);
    assert.deepEqual(harness.writes[0].options, { merge: true });
    assert.equal(harness.writes[0].payload.createdAt, '2026-04-01T08:00:00.000Z');

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.id, String(tx.id));
    assert.equal(stored.userId, uid);
    assert.equal(stored.amount, 12500);
    assert.equal(stored.category, 'OTHER');
    assert.equal(stored.bankName, 'GTBank');
    assert.equal(stored.deduplicationHash, 'hash_abc123456789');
    assert.equal(stored.transactionRef, 'REF-998877');
    assert.equal(stored.sessionId, '000013260401080000123456789012');
    assert.equal(stored.accountIdentifier, '0123456789');
    assert.equal(stored.createdAt, '2026-04-01T08:00:00.000Z');
    passed++;
  }

  // 2. Subsequent category change omits createdAt from payload and preserves original createdAt
  {
    const harness = createInMemoryFirestoreHarness();
    const tx = makeBaseTransaction();

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    await saveTransactionToFirestore(uid, { ...tx, category: 'FOOD' }, harness.adapter);

    assert.equal(harness.writes.length, 2);
    assert.equal('createdAt' in harness.writes[1].payload, false);
    assert.deepEqual(harness.writes[1].options, { merge: true });

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.category, 'FOOD');
    assert.equal(stored.createdAt, '2026-04-01T08:00:00.000Z');
    assert.equal(stored.deduplicationHash, 'hash_abc123456789');
    passed++;
  }

  // 3. Subsequent reflection changes (NEED -> WANT -> null) preserve original createdAt
  {
    const harness = createInMemoryFirestoreHarness();
    const tx = makeBaseTransaction();

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    await saveTransactionToFirestore(uid, { ...tx, reflection: 'NEED' }, harness.adapter);
    await saveTransactionToFirestore(uid, { ...tx, reflection: 'WANT' }, harness.adapter);
    await saveTransactionToFirestore(uid, { ...tx, reflection: null }, harness.adapter);

    assert.equal(harness.writes.length, 4);
    assert.equal('createdAt' in harness.writes[1].payload, false);
    assert.equal('createdAt' in harness.writes[2].payload, false);
    assert.equal('createdAt' in harness.writes[3].payload, false);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.createdAt, '2026-04-01T08:00:00.000Z');
    passed++;
  }

  // 4. General transaction edit (amount, narration, bankName) preserves original createdAt
  {
    const harness = createInMemoryFirestoreHarness();
    const tx = makeBaseTransaction();

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    await saveTransactionToFirestore(
      uid,
      {
        ...tx,
        amount: 14200,
        narration: 'Updated Chicken Republic Dinner',
        bankName: 'Access Bank'
      },
      harness.adapter
    );

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.amount, 14200);
    assert.equal(stored.narration, 'Updated Chicken Republic Dinner');
    assert.equal(stored.bankName, 'Access Bank');
    assert.equal(stored.createdAt, '2026-04-01T08:00:00.000Z');
    assert.equal('createdAt' in harness.writes[1].payload, false);
    passed++;
  }

  // 5. Self-transfer reclassification preserves original createdAt and deduplication metadata
  {
    const harness = createInMemoryFirestoreHarness();
    const tx = makeBaseTransaction({
      id: 1711958400002,
      narration: 'NIP OUTWARD TRF TO OWN KUDA ACCT',
      category: 'OTHER'
    });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    await saveTransactionToFirestore(uid, { ...tx, category: 'SELF_TRANSFER' }, harness.adapter);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.category, 'SELF_TRANSFER');
    assert.equal(stored.createdAt, '2026-04-01T08:00:00.000Z');
    assert.equal(stored.sessionId, '000013260401080000123456789012');
    assert.equal(stored.accountIdentifier, '0123456789');
    assert.equal('createdAt' in harness.writes[1].payload, false);
    passed++;
  }

  // 6. Concurrent rapid create followed immediately by update serializes cleanly and preserves createdAt
  {
    const harness = createInMemoryFirestoreHarness({ getDelayMs: 15, setDelayMs: 15 });
    const tx = makeBaseTransaction({ id: 1711958400003, category: 'OTHER' });

    const createPromise = saveTransactionToFirestore(uid, tx, harness.adapter);
    const updatePromise = saveTransactionToFirestore(
      uid,
      { ...tx, category: 'TRANSPORT', reflection: 'NEED' },
      harness.adapter
    );

    await Promise.all([createPromise, updatePromise]);

    assert.equal(harness.writes.length, 2);
    assert.equal(harness.writes[0].payload.createdAt, '2026-04-01T08:00:00.000Z');
    assert.equal('createdAt' in harness.writes[1].payload, false);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.category, 'TRANSPORT');
    assert.equal(stored.reflection, 'NEED');
    assert.equal(stored.createdAt, '2026-04-01T08:00:00.000Z');
    passed++;
  }

  // 7. Extended-field permission-denied fallback preserves createdAt on both create and update
  {
    const harness = createInMemoryFirestoreHarness({ rejectExtendedFields: true });
    const tx = makeBaseTransaction({ id: 1711958400004 });

    await saveTransactionToFirestore(uid, tx, harness.adapter);
    await saveTransactionToFirestore(uid, { ...tx, category: 'SHOPPING' }, harness.adapter);

    assert.equal(harness.writes.length, 2);
    assert.equal(harness.writes[0].payload.createdAt, '2026-04-01T08:00:00.000Z');
    assert.equal('deduplicationHash' in harness.writes[0].payload, false);
    assert.equal('createdAt' in harness.writes[1].payload, false);

    const stored = harness.getStored(uid, tx.id);
    assert.ok(stored);
    assert.equal(stored.category, 'SHOPPING');
    assert.equal(stored.createdAt, '2026-04-01T08:00:00.000Z');
    passed++;
  }

  // 8. Fails closed without writing if getExistingTransaction fails (never fabricates createdAt)
  {
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      const harness = createInMemoryFirestoreHarness({
        failGetWith: new Error('Temporary network failure')
      });
      const tx = makeBaseTransaction({ id: 1711958400005 });

      await saveTransactionToFirestore(uid, tx, harness.adapter);

      assert.equal(harness.getReadCount(), 1);
      assert.equal(harness.writes.length, 0);
      assert.equal(harness.getStored(uid, tx.id), undefined);
    } finally {
      console.error = originalConsoleError;
    }
    passed++;
  }

  // 9. Rejects unauthorized userId without reading or writing
  {
    const harness = createInMemoryFirestoreHarness({ authorizedUid: 'uid_other_user' });
    const tx = makeBaseTransaction({ id: 1711958400006 });

    await saveTransactionToFirestore(uid, tx, harness.adapter);

    assert.equal(harness.getReadCount(), 0);
    assert.equal(harness.writes.length, 0);
    passed++;
  }

  console.log(`PASS: All ${passed} saveTransactionToFirestore createdAt preservation tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
