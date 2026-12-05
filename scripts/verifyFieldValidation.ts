import assert from 'node:assert/strict';
import { TransactionEntity } from '../src/types';
import {
  MAX_BANK_NAME_LENGTH,
  MAX_CATEGORY_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_EMAIL_LENGTH,
  MAX_PHOTO_URL_LENGTH,
  normalizeBankNameForPersistence,
  validateDisplayName,
  validateEmailForProfile,
  validatePhotoUrl,
  validateTransactionCategory,
  validateUserProfileFields
} from '../src/utils/firestoreValidation';
import {
  addCustomCategory,
  addCustomCategorySafely,
  buildCustomCategoryKey,
  CustomCategory,
  getCustomCategories,
  validateCustomCategoryInput
} from '../src/utils/customCategories';
import {
  createInsightReflectionCoordinator,
  saveTransactionToFirestore,
  syncUserProfile,
  TransactionSaveAdapter,
  UserProfileSyncAdapter
} from '../src/utils/firebase';
import { buildTransactionFingerprint } from '../src/utils/duplicateDetection';

// Minimal in-memory localStorage polyfill for Node test execution
function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    }
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true
  });
  return storage;
}

function createMockProfileFirestore(timestamps: string[]) {
  const docs = new Map<string, Record<string, unknown>>();
  const writes: Array<{ userId: string; payload: Record<string, unknown> }> = [];
  let reads = 0;
  let tsIdx = 0;

  const adapter: UserProfileSyncAdapter = {
    isAuthorized: () => true,
    nowIso: () => timestamps[Math.min(tsIdx++, timestamps.length - 1)],
    getExistingProfile: async (userId) => {
      reads++;
      const existing = docs.get(userId);
      return existing ? { exists: true, data: { ...existing } } : { exists: false };
    },
    setProfile: async (userId, data) => {
      writes.push({ userId, payload: { ...data } });
      const prev = docs.get(userId) ?? {};
      docs.set(userId, { ...prev, ...data });
    }
  };

  return {
    adapter,
    docs,
    writes,
    getReadCount: () => reads
  };
}

function createMockTransactionFirestore(timestamps: string[]) {
  const docs = new Map<string, Record<string, unknown>>();
  const writes: Array<{ key: string; payload: Record<string, unknown> }> = [];
  let reads = 0;
  let tsIdx = 0;

  const adapter: TransactionSaveAdapter = {
    isAuthorized: () => true,
    nowIso: () => timestamps[Math.min(tsIdx++, timestamps.length - 1)],
    getExistingTransaction: async (userId, txId) => {
      reads++;
      const existing = docs.get(`${userId}/${txId}`);
      return existing ? { exists: true, data: { ...existing } } : { exists: false };
    },
    setTransaction: async (userId, txId, data) => {
      const key = `${userId}/${txId}`;
      writes.push({ key, payload: { ...data } });
      const prev = docs.get(key) ?? {};
      docs.set(key, { ...prev, ...data });
    }
  };

  return {
    adapter,
    docs,
    writes,
    getReadCount: () => reads
  };
}

function buildSampleTx(overrides: Partial<TransactionEntity> = {}): TransactionEntity {
  return {
    id: 5001,
    amount: 12500,
    type: 'DEBIT',
    category: 'FOOD',
    narration: 'POS Purchase Shoprite Victoria Island',
    bankName: 'GTBank',
    source: 'SMS',
    timestamp: 1730000000000,
    reflection: null,
    deduplicationHash: 'gtbank-12500-debit-1730000000-pos-purchase-shoprite',
    transactionRef: 'REF-123456',
    sessionId: '000013241027000000000001',
    accountIdentifier: '4321',
    ...overrides
  };
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
  };

  const memoryStorage = installMemoryLocalStorage();

  // 1. User profile: exact boundary lengths (100 / 200 / 1024) succeed
  await test('Profile validation accepts exact 100-char displayName, 200-char email, and 1,024-char HTTPS photoUrl', async () => {
    const exactName = 'A'.repeat(MAX_DISPLAY_NAME_LENGTH);
    const domain = '@wealthhabits.app';
    const exactEmail = `${'u'.repeat(MAX_EMAIL_LENGTH - domain.length)}${domain}`;
    const photoPrefix = 'https://example.com/avatars/';
    const exactPhotoUrl = `${photoPrefix}${'p'.repeat(MAX_PHOTO_URL_LENGTH - photoPrefix.length)}`;

    assert.equal(exactName.length, 100);
    assert.equal(exactEmail.length, 200);
    assert.equal(exactPhotoUrl.length, 1024);

    const res = validateUserProfileFields({
      displayName: `  ${exactName}  `,
      email: exactEmail,
      photoUrl: exactPhotoUrl
    });
    assert.equal(res.valid, true);
    if (res.valid) {
      assert.equal(res.value.displayName, exactName);
      assert.equal(res.value.email, exactEmail);
      assert.equal(res.value.photoUrl, exactPhotoUrl);
    }

    const harness = createMockProfileFirestore([
      '2026-01-01T10:00:00.000Z',
      '2026-01-02T12:00:00.000Z'
    ]);
    const sync1 = await syncUserProfile(
      {
        uid: 'uid_boundary',
        displayName: `  ${exactName}  `,
        email: exactEmail,
        photoURL: exactPhotoUrl,
        isAnonymous: false
      },
      undefined,
      harness.adapter
    );
    assert.equal(sync1.success, true);
    assert.equal(harness.writes.length, 1);
    assert.equal(harness.docs.get('uid_boundary')?.createdAt, '2026-01-01T10:00:00.000Z');
    assert.equal(harness.docs.get('uid_boundary')?.displayName, exactName);

    // Subsequent sync preserves original createdAt
    const sync2 = await syncUserProfile(
      {
        uid: 'uid_boundary',
        displayName: 'Updated Name',
        email: exactEmail,
        photoURL: null,
        isAnonymous: false
      },
      '  Updated Name  ',
      harness.adapter
    );
    assert.equal(sync2.success, true);
    assert.equal(harness.docs.get('uid_boundary')?.createdAt, '2026-01-01T10:00:00.000Z');
    assert.equal(harness.docs.get('uid_boundary')?.displayName, 'Updated Name');
    assert.equal(harness.docs.get('uid_boundary')?.photoUrl, '');
    assert.equal(harness.docs.get('uid_boundary')?.lastLogin, '2026-01-02T12:00:00.000Z');
  });

  // 2. User profile: over-limit displayName, email, and photoUrl rejected without silent truncation
  await test('Profile validation rejects over-limit displayName (101), email (201), and photoUrl (1,025) with zero Firestore writes', async () => {
    const overName = 'B'.repeat(MAX_DISPLAY_NAME_LENGTH + 1);
    const domain = '@wealthhabits.app';
    const overEmail = `${'e'.repeat(MAX_EMAIL_LENGTH - domain.length + 1)}${domain}`;
    const photoPrefix = 'https://example.com/avatars/';
    const overPhoto = `${photoPrefix}${'z'.repeat(MAX_PHOTO_URL_LENGTH - photoPrefix.length + 1)}`;

    assert.equal(validateDisplayName(overName).valid, false);
    assert.equal(validateEmailForProfile(overEmail).valid, false);
    assert.equal(validatePhotoUrl(overPhoto).valid, false);

    const harness = createMockProfileFirestore(['2026-01-01T10:00:00.000Z']);

    const resName = await syncUserProfile(
      {
        uid: 'uid_invalid',
        displayName: overName,
        email: 'ok@wealthhabits.app',
        photoURL: null,
        isAnonymous: false
      },
      overName,
      harness.adapter
    );
    assert.equal(resName.success, false);
    assert.ok(resName.validationError);

    const resEmail = await syncUserProfile(
      {
        uid: 'uid_invalid',
        displayName: 'Valid Name',
        email: overEmail,
        photoURL: null,
        isAnonymous: false
      },
      undefined,
      harness.adapter
    );
    assert.equal(resEmail.success, false);
    assert.ok(resEmail.validationError);

    const resPhoto = await syncUserProfile(
      {
        uid: 'uid_invalid',
        displayName: 'Valid Name',
        email: 'ok@wealthhabits.app',
        photoURL: overPhoto,
        isAnonymous: false
      },
      undefined,
      harness.adapter
    );
    assert.equal(resPhoto.success, false);
    assert.ok(resPhoto.validationError);

    assert.equal(harness.getReadCount(), 0);
    assert.equal(harness.writes.length, 0);
  });

  // 3. User profile: whitespace-only & malformed URLs rejected
  await test('Profile validation rejects whitespace-only displayName/email and malformed or non-HTTP(S) photoUrl', () => {
    assert.equal(validateDisplayName('   \t\n ').valid, false);
    assert.equal(validateEmailForProfile('   ').valid, false);
    assert.equal(validatePhotoUrl('javascript:alert(1)').valid, false);
    assert.equal(validatePhotoUrl('not-a-valid-url').valid, false);
    assert.equal(validatePhotoUrl('ftp://example.com/pic.png').valid, false);
    assert.deepEqual(validatePhotoUrl('   '), { valid: true, value: '' });
    assert.deepEqual(validatePhotoUrl(null), { valid: true, value: '' });
    assert.deepEqual(validatePhotoUrl(undefined), { valid: true, value: '' });
  });

  // 4. Custom categories: exact 64-char key passes, 65-char rejected without truncation
  await test('Custom category validation allows exact 64-char CUSTOM_* key and rejects 65-char key without truncation', () => {
    memoryStorage.clear();
    const maxRawName = 'C'.repeat(MAX_CATEGORY_LENGTH - 'CUSTOM_'.length); // 57 chars
    const exactKey = buildCustomCategoryKey(maxRawName);
    assert.equal(exactKey.length, 64);

    const created = addCustomCategorySafely(maxRawName, '🪙', ['savings']);
    assert.equal(created.success, true);
    if (created.success) {
      assert.equal(created.category.key, exactKey);
    }

    const overRawName = 'D'.repeat(MAX_CATEGORY_LENGTH - 'CUSTOM_'.length + 1); // 58 chars -> key length 65
    const overKey = buildCustomCategoryKey(overRawName);
    assert.equal(overKey.length, 65);

    const rejected = addCustomCategorySafely(overRawName, '🪙', ['over']);
    assert.equal(rejected.success, false);
    if (!rejected.success) {
      assert.match(rejected.error, /64/);
    }

    // Legacy throwing helper also rejects invalid over-limit input
    assert.throws(() => addCustomCategory(overRawName));

    // Existing valid category remains intact
    const saved = getCustomCategories();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].key, exactKey);
  });

  // 5. Custom categories: whitespace-only, symbol-only, and key collisions rejected without overwriting
  await test('Custom category validation rejects whitespace, symbol-only names, and key collisions without overwriting', () => {
    memoryStorage.clear();

    assert.equal(addCustomCategorySafely('   ').success, false);
    assert.equal(addCustomCategorySafely('!!! $$$').success, false);

    const first = addCustomCategorySafely('Ajo / Esusu', '🤝', ['ajo', 'esusu']);
    assert.equal(first.success, true);
    if (first.success) {
      assert.equal(first.category.key, 'CUSTOM_AJO_ESUSU');
    }

    // Different punctuation that normalizes to the exact same CUSTOM_AJO_ESUSU key
    const collidingKey = addCustomCategorySafely('Ajo-Esusu', '🪙', ['thrift']);
    assert.equal(collidingKey.success, false);
    if (!collidingKey.success) {
      assert.match(collidingKey.error, /Ajo \/ Esusu/);
    }

    // Case-insensitive duplicate display name
    const duplicateName = validateCustomCategoryInput('  ajo / esusu ', getCustomCategories() as CustomCategory[]);
    assert.equal(duplicateName.valid, false);

    // Original category was NOT overwritten
    const stored = getCustomCategories();
    assert.equal(stored.length, 1);
    assert.equal(stored[0].displayName, 'Ajo / Esusu');
    assert.equal(stored[0].emoji, '🤝');
  });

  // 6. Transaction category: boundary lengths and rejection without 'OTHER' fallback
  await test('Transaction category validation accepts up to 64 chars and rejects empty or 65-char categories without OTHER fallback', async () => {
    const exactCat = `CUSTOM_${'X'.repeat(57)}`;
    const overCat = `CUSTOM_${'X'.repeat(58)}`;
    assert.equal(exactCat.length, 64);
    assert.equal(overCat.length, 65);

    assert.deepEqual(validateTransactionCategory(`  ${exactCat}  `), {
      valid: true,
      value: exactCat
    });
    assert.equal(validateTransactionCategory('').valid, false);
    assert.equal(validateTransactionCategory('   ').valid, false);
    assert.equal(validateTransactionCategory(overCat).valid, false);

    const harness = createMockTransactionFirestore(['2026-01-05T08:00:00.000Z']);

    // Valid exact-64 category writes exact category across MANUAL, SMS, and STATEMENT
    for (const [idx, source] of (['MANUAL', 'SMS', 'STATEMENT'] as const).entries()) {
      const tx = buildSampleTx({ id: 6000 + idx, category: exactCat, source });
      const res = await saveTransactionToFirestore('user_1', tx, harness.adapter);
      assert.equal(res.success, true);
      assert.equal(harness.docs.get(`user_1/${tx.id}`)?.category, exactCat);
    }

    const readsBeforeInvalid = harness.getReadCount();
    const writesBeforeInvalid = harness.writes.length;

    // Invalid over-limit category MUST fail and MUST NOT write 'OTHER'
    const invalidOverRes = await saveTransactionToFirestore(
      'user_1',
      buildSampleTx({ id: 7001, category: overCat }),
      harness.adapter
    );
    assert.equal(invalidOverRes.success, false);
    assert.ok(invalidOverRes.validationError);
    assert.equal(harness.docs.has('user_1/7001'), false);

    // Invalid whitespace-only category MUST fail and MUST NOT write 'OTHER'
    const invalidBlankRes = await saveTransactionToFirestore(
      'user_1',
      buildSampleTx({ id: 7002, category: '   ' }),
      harness.adapter
    );
    assert.equal(invalidBlankRes.success, false);
    assert.ok(invalidBlankRes.validationError);
    assert.equal(harness.docs.has('user_1/7002'), false);

    assert.equal(harness.getReadCount(), readsBeforeInvalid);
    assert.equal(harness.writes.length, writesBeforeInvalid);
  });

  // 7. Bank name: deterministic normalization up to 100 chars without breaking deduplication/identity
  await test('Bank name normalization bounds over-100-char values deterministically without altering deduplication metadata or IDs', async () => {
    assert.equal(normalizeBankNameForPersistence(null), undefined);
    assert.equal(normalizeBankNameForPersistence(undefined), undefined);
    assert.equal(normalizeBankNameForPersistence('   \n\t  '), undefined);

    const exactBank = 'B'.repeat(MAX_BANK_NAME_LENGTH);
    assert.equal(normalizeBankNameForPersistence(exactBank), exactBank);

    const messyBank = `  Guaranty   Trust  Bank   Plc   Victoria   Island   Branch   Corporate   Headquarters   Lagos   Nigeria   Statement   Header  `;
    assert.ok(messyBank.length > MAX_BANK_NAME_LENGTH);
    const normalizedA = normalizeBankNameForPersistence(messyBank);
    const normalizedB = normalizeBankNameForPersistence(messyBank);
    assert.ok(normalizedA);
    assert.equal(normalizedA, normalizedB); // Deterministic
    assert.ok(normalizedA!.length <= MAX_BANK_NAME_LENGTH);
    assert.equal(normalizedA!.includes('  '), false);

    const rawTx = buildSampleTx({
      id: 8001,
      bankName: messyBank,
      source: 'STATEMENT'
    });
    const originalFingerprint = buildTransactionFingerprint(rawTx);
    rawTx.deduplicationHash = originalFingerprint;

    const harness = createMockTransactionFirestore([
      '2026-01-06T09:00:00.000Z',
      '2026-01-06T10:00:00.000Z'
    ]);
    const res = await saveTransactionToFirestore('user_1', rawTx, harness.adapter);
    assert.equal(res.success, true);

    const saved = harness.docs.get('user_1/8001');
    assert.ok(saved);
    assert.equal(saved.id, '8001');
    assert.equal(saved.bankName, normalizedA);
    assert.equal((saved.bankName as string).length <= MAX_BANK_NAME_LENGTH, true);
    // Deduplication and identity fields remain untouched
    assert.equal(saved.deduplicationHash, originalFingerprint);
    assert.equal(saved.transactionRef, rawTx.transactionRef);
    assert.equal(saved.sessionId, rawTx.sessionId);
    assert.equal(saved.accountIdentifier, rawTx.accountIdentifier);
    // Caller object was not mutated
    assert.equal(rawTx.bankName, messyBank);

    // Blank bankName is omitted on create
    const blankBankTx = buildSampleTx({ id: 8002, bankName: '   ' });
    const blankRes = await saveTransactionToFirestore('user_1', blankBankTx, harness.adapter);
    assert.equal(blankRes.success, true);
    assert.equal('bankName' in (harness.docs.get('user_1/8002') || {}), false);
  });

  // 8. Insight reflection coordinator surfaces linked transaction validation failure instead of concealing it
  await test('Insight reflection coordinator reports linked transaction validation errors via onError', async () => {
    const errors: Array<string | null> = [];
    let reflections: Record<string, 'NEED' | 'WANT'> = {};
    let txs: TransactionEntity[] = [
      buildSampleTx({ id: 9001, category: 'C'.repeat(65) })
    ];
    const txHarness = createMockTransactionFirestore(['2026-01-07T08:00:00.000Z']);

    const coordinator = createInsightReflectionCoordinator({
      getVerifiedCloudUid: () => 'user_1',
      getCurrentReflections: () => reflections,
      applyLocalReflections: (next) => {
        reflections = next;
      },
      getCurrentTransactions: () => txs,
      applyLocalTransactions: (next) => {
        txs = next;
      },
      saveReflection: async () => ({ success: true }),
      deleteReflection: async () => ({ success: true }),
      saveTransaction: (uid, tx) => saveTransactionToFirestore(uid, tx, txHarness.adapter),
      onError: (msg) => errors.push(msg)
    });

    const outcome = await coordinator.applyReflectionChange({
      insightId: 'ins_9001',
      relatedTxId: 9001,
      reflection: 'NEED'
    });

    assert.equal(outcome.success, false);
    assert.ok(outcome.error);
    assert.ok(errors.some((e) => typeof e === 'string' && e.includes('64')));
    assert.equal(txHarness.writes.length, 0);
  });

  console.log(`PASS: All ${passed} H3 field-validation and boundary compatibility tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL: H3 field-validation tests failed:', err);
  process.exit(1);
});
