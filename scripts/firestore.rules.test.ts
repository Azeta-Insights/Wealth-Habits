import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  RulesTestEnvironment
} from '@firebase/rules-unit-testing';
import {
  doc,
  collection,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  query,
  where,
  orderBy,
  limit,
  writeBatch,
  setLogLevel
} from 'firebase/firestore';

const PROJECT_ID = 'wealthhabitsapp';
const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const FIRESTORE_DELETE_BATCH_LIMIT = 450;

const UID_A = 'userA_wealthhabits_12345';
const UID_B = 'userB_wealthhabits_67890';
const UID_ANON = 'anon_guest_wealthhabits_999';

const ISO_T1 = '2026-01-15T10:30:00.000Z';
const ISO_T2 = '2026-01-16T12:45:30.123Z';
const EPOCH_T1 = 1768473000000;
const EPOCH_T2 = 1768567530000;

function makeProfile(uid: string, overrides: Record<string, unknown> = {}) {
  return {
    id: uid,
    displayName: 'Adaeze Okafor',
    email: `${uid}@wealthhabits.app`,
    photoUrl: 'https://lh3.googleusercontent.com/a/example-photo',
    createdAt: ISO_T1,
    lastLogin: ISO_T1,
    ...overrides
  };
}

function makeTransaction(
  uid: string,
  txId: string,
  overrides: Record<string, unknown> = {}
) {
  return {
    id: txId,
    userId: uid,
    amount: 12500.5,
    type: 'DEBIT',
    category: 'FOOD',
    narration: 'POS Purchase at Chicken Republic Lekki',
    source: 'MANUAL',
    timestamp: EPOCH_T1,
    createdAt: ISO_T1,
    ...overrides
  };
}

function makeReflection(
  uid: string,
  reflectionId: string,
  overrides: Record<string, unknown> = {}
) {
  return {
    id: reflectionId,
    userId: uid,
    reflection: 'NEED',
    updatedAt: EPOCH_T1,
    ...overrides
  };
}

type TestCase = {
  name: string;
  run: (testEnv: RulesTestEnvironment) => Promise<void>;
};

const tests: TestCase[] = [
  // =========================================================================
  // 1. Unauthenticated access denied across all collections & operations
  // =========================================================================
  {
    name: '1. Unauthenticated users are denied all read/list/create/update/delete access',
    run: async (testEnv) => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const adminDb = ctx.firestore();
        await setDoc(doc(adminDb, 'users', UID_A), makeProfile(UID_A));
        await setDoc(
          doc(adminDb, 'users', UID_A, 'transactions', '1001'),
          makeTransaction(UID_A, '1001')
        );
        await setDoc(
          doc(adminDb, 'users', UID_A, 'reflections', 'welcome_seed'),
          makeReflection(UID_A, 'welcome_seed')
        );
      });

      const unauthDb = testEnv.unauthenticatedContext().firestore();

      // Profiles
      await assertFails(getDoc(doc(unauthDb, 'users', UID_A)));
      await assertFails(getDocs(collection(unauthDb, 'users')));
      await assertFails(setDoc(doc(unauthDb, 'users', 'anon_new'), makeProfile('anon_new')));
      await assertFails(
        setDoc(doc(unauthDb, 'users', UID_A), { lastLogin: ISO_T2 }, { merge: true })
      );
      await assertFails(deleteDoc(doc(unauthDb, 'users', UID_A)));

      // Transactions
      await assertFails(getDoc(doc(unauthDb, 'users', UID_A, 'transactions', '1001')));
      await assertFails(getDocs(collection(unauthDb, 'users', UID_A, 'transactions')));
      await assertFails(
        setDoc(
          doc(unauthDb, 'users', UID_A, 'transactions', '1002'),
          makeTransaction(UID_A, '1002')
        )
      );
      await assertFails(
        setDoc(
          doc(unauthDb, 'users', UID_A, 'transactions', '1001'),
          { category: 'BILLS' },
          { merge: true }
        )
      );
      await assertFails(deleteDoc(doc(unauthDb, 'users', UID_A, 'transactions', '1001')));

      // Reflections
      await assertFails(getDoc(doc(unauthDb, 'users', UID_A, 'reflections', 'welcome_seed')));
      await assertFails(getDocs(collection(unauthDb, 'users', UID_A, 'reflections')));
      await assertFails(
        setDoc(
          doc(unauthDb, 'users', UID_A, 'reflections', 'spike_1001'),
          makeReflection(UID_A, 'spike_1001')
        )
      );
      await assertFails(
        setDoc(
          doc(unauthDb, 'users', UID_A, 'reflections', 'welcome_seed'),
          { reflection: 'WANT', updatedAt: EPOCH_T2 },
          { merge: true }
        )
      );
      await assertFails(deleteDoc(doc(unauthDb, 'users', UID_A, 'reflections', 'welcome_seed')));
    }
  },

  // =========================================================================
  // 2. Authenticated owner access (including unverified email & anonymous auth)
  // =========================================================================
  {
    name: '2. User A (unverified email) and Anonymous Guest user can access their own records',
    run: async (testEnv) => {
      // Unverified email/password user (email_verified: false MUST remain supported)
      const userADb = testEnv
        .authenticatedContext(UID_A, { email: 'ada@wealthhabits.app', email_verified: false })
        .firestore();

      await assertSucceeds(setDoc(doc(userADb, 'users', UID_A), makeProfile(UID_A)));
      const profSnap = await assertSucceeds(getDoc(doc(userADb, 'users', UID_A)));
      assert.equal(profSnap.exists(), true);

      await assertSucceeds(
        setDoc(doc(userADb, 'users', UID_A, 'transactions', '2001'), makeTransaction(UID_A, '2001'))
      );
      const txSnap = await assertSucceeds(
        getDoc(doc(userADb, 'users', UID_A, 'transactions', '2001'))
      );
      assert.equal(txSnap.data()?.amount, 12500.5);

      await assertSucceeds(
        setDoc(
          doc(userADb, 'users', UID_A, 'reflections', 'welcome_seed'),
          makeReflection(UID_A, 'welcome_seed')
        )
      );
      await assertSucceeds(deleteDoc(doc(userADb, 'users', UID_A, 'reflections', 'welcome_seed')));
      await assertSucceeds(deleteDoc(doc(userADb, 'users', UID_A, 'transactions', '2001')));
      await assertSucceeds(deleteDoc(doc(userADb, 'users', UID_A)));

      // Anonymous auth user (signInAnonymously flow MUST remain supported)
      const anonDb = testEnv
        .authenticatedContext(UID_ANON, {
          firebase: { sign_in_provider: 'anonymous' }
        })
        .firestore();

      await assertSucceeds(
        setDoc(
          doc(anonDb, 'users', UID_ANON),
          makeProfile(UID_ANON, {
            displayName: 'Guest Explorer',
            email: `${UID_ANON}@wealthhabits.app`,
            photoUrl: ''
          })
        )
      );
      await assertSucceeds(
        setDoc(
          doc(anonDb, 'users', UID_ANON, 'transactions', '3001'),
          makeTransaction(UID_ANON, '3001')
        )
      );
      await assertSucceeds(
        setDoc(
          doc(anonDb, 'users', UID_ANON, 'reflections', 'single_tx_3001'),
          makeReflection(UID_ANON, 'single_tx_3001')
        )
      );
      const anonTxList = await assertSucceeds(
        getDocs(collection(anonDb, 'users', UID_ANON, 'transactions'))
      );
      assert.equal(anonTxList.size, 1);
    }
  },

  // =========================================================================
  // 3. Cross-user isolation (User A cannot read/write/delete User B's data)
  // =========================================================================
  {
    name: '3. User A cannot get, list, create, update, or delete User B records (and cannot list /users)',
    run: async (testEnv) => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const adminDb = ctx.firestore();
        await setDoc(doc(adminDb, 'users', UID_B), makeProfile(UID_B));
        await setDoc(
          doc(adminDb, 'users', UID_B, 'transactions', '4001'),
          makeTransaction(UID_B, '4001')
        );
        await setDoc(
          doc(adminDb, 'users', UID_B, 'reflections', 'welcome_seed'),
          makeReflection(UID_B, 'welcome_seed')
        );
      });

      const userADb = testEnv.authenticatedContext(UID_A).firestore();

      // Cannot enumerate /users
      await assertFails(getDocs(collection(userADb, 'users')));

      // Profile of User B
      await assertFails(getDoc(doc(userADb, 'users', UID_B)));
      await assertFails(
        setDoc(doc(userADb, 'users', UID_B), { displayName: 'Hijacked' }, { merge: true })
      );
      await assertFails(deleteDoc(doc(userADb, 'users', UID_B)));

      // Transactions of User B
      await assertFails(getDoc(doc(userADb, 'users', UID_B, 'transactions', '4001')));
      await assertFails(getDocs(collection(userADb, 'users', UID_B, 'transactions')));
      await assertFails(
        setDoc(
          doc(userADb, 'users', UID_B, 'transactions', '4002'),
          makeTransaction(UID_B, '4002')
        )
      );
      await assertFails(
        setDoc(
          doc(userADb, 'users', UID_B, 'transactions', '4002'),
          makeTransaction(UID_A, '4002')
        )
      );
      await assertFails(
        setDoc(
          doc(userADb, 'users', UID_B, 'transactions', '4001'),
          { category: 'OTHER' },
          { merge: true }
        )
      );
      await assertFails(deleteDoc(doc(userADb, 'users', UID_B, 'transactions', '4001')));

      // Reflections of User B
      await assertFails(getDoc(doc(userADb, 'users', UID_B, 'reflections', 'welcome_seed')));
      await assertFails(getDocs(collection(userADb, 'users', UID_B, 'reflections')));
      await assertFails(
        setDoc(
          doc(userADb, 'users', UID_B, 'reflections', 'spike_4001'),
          makeReflection(UID_B, 'spike_4001')
        )
      );
      await assertFails(
        setDoc(
          doc(userADb, 'users', UID_B, 'reflections', 'welcome_seed'),
          { reflection: 'WANT', updatedAt: EPOCH_T2 },
          { merge: true }
        )
      );
      await assertFails(deleteDoc(doc(userADb, 'users', UID_B, 'reflections', 'welcome_seed')));
    }
  },

  // =========================================================================
  // 4. Valid profiles, transactions (MANUAL/SMS/STATEMENT + metadata), reflections
  // =========================================================================
  {
    name: '4. Valid profile, transaction (all sources + boundary metadata), and reflection writes succeed',
    run: async (testEnv) => {
      const db = testEnv.authenticatedContext(UID_A).firestore();

      // Profile with boundary lengths (100 displayName, 200 email, 1024 https photoUrl)
      const maxDisplayName = 'A'.repeat(100);
      const maxEmail = `${'e'.repeat(184)}@wealthhabit.app`; // 200 chars
      const maxPhotoUrl = `https://cdn.wealthhabits.app/${'p'.repeat(1024 - 'https://cdn.wealthhabits.app/'.length)}`;
      assert.equal(maxEmail.length, 200);
      assert.equal(maxPhotoUrl.length, 1024);

      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A),
          makeProfile(UID_A, {
            displayName: maxDisplayName,
            email: maxEmail,
            photoUrl: maxPhotoUrl
          }),
          { merge: true }
        )
      );

      // Update profile with empty photoUrl (standard for email/anonymous users)
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A),
          {
            id: UID_A,
            displayName: 'Adaeze',
            email: 'adaeze@wealthhabits.app',
            photoUrl: '',
            lastLogin: ISO_T2
          },
          { merge: true }
        )
      );

      // MANUAL transaction with zero amount and empty narration
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '5001'),
          makeTransaction(UID_A, '5001', {
            source: 'MANUAL',
            amount: 0,
            narration: '',
            type: 'CREDIT',
            category: 'INCOME'
          }),
          { merge: true }
        )
      );

      // SMS transaction with bankName + reflection
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '5002'),
          makeTransaction(UID_A, '5002', {
            source: 'SMS',
            bankName: 'GTBank',
            reflection: 'NEED',
            category: 'CUSTOM_AJO_ESUSU'
          }),
          { merge: true }
        )
      );

      // STATEMENT transaction with all extended metadata at exact upper bounds
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '5003'),
          makeTransaction(UID_A, '5003', {
            source: 'STATEMENT',
            category: `CUSTOM_${'X'.repeat(57)}`, // 64 chars
            narration: 'N'.repeat(500),
            bankName: 'B'.repeat(100),
            reflection: 'WANT',
            deduplicationHash: 'h'.repeat(160),
            transactionRef: 'r'.repeat(80),
            sessionId: 's'.repeat(80),
            accountIdentifier: '9'.repeat(32)
          }),
          { merge: true }
        )
      );

      // Valid insight reflections with realistic insightEngine IDs
      const reflectionIds = [
        'welcome_seed',
        `cat_change_CUSTOM_${'A'.repeat(40)}_6789`,
        'cat_new_FOOD_6789',
        'spike_5003',
        'weekly_summary_2950',
        'monthly_summary_680',
        'single_tx_5001'
      ];
      for (const refId of reflectionIds) {
        await assertSucceeds(
          setDoc(
            doc(db, 'users', UID_A, 'reflections', refId),
            makeReflection(UID_A, refId, { reflection: refId === 'spike_5003' ? 'WANT' : 'NEED' }),
            { merge: true }
          )
        );
      }
    }
  },

  // =========================================================================
  // 5. Schema, type, length, enum, timestamp, and ghost-field rejections
  // =========================================================================
  {
    name: '5. Invalid field types, lengths, enums, ghost fields, and malformed timestamps are rejected',
    run: async (testEnv) => {
      const db = testEnv.authenticatedContext(UID_A).firestore();

      // --- Profile rejections ---
      // Missing createdAt on create
      const noCreatedAtProfile = makeProfile(UID_A);
      delete (noCreatedAtProfile as Record<string, unknown>).createdAt;
      await assertFails(setDoc(doc(db, 'users', UID_A), noCreatedAtProfile));

      // Missing lastLogin on create
      const noLastLoginProfile = makeProfile(UID_A);
      delete (noLastLoginProfile as Record<string, unknown>).lastLogin;
      await assertFails(setDoc(doc(db, 'users', UID_A), noLastLoginProfile));

      // Empty or overly long displayName / email
      await assertFails(setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { displayName: '' })));
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { displayName: 'A'.repeat(101) }))
      );
      await assertFails(setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { email: '' })));
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { email: `${'a'.repeat(190)}@wealth.app` }))
      );

      // Malformed / oversized / javascript: photoUrl
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { photoUrl: 'javascript:alert(1)' }))
      );
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { photoUrl: 'not-a-url' }))
      );
      await assertFails(
        setDoc(
          doc(db, 'users', UID_A),
          makeProfile(UID_A, { photoUrl: `https://a.co/${'x'.repeat(1013)}` })
        )
      );
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { photoUrl: null }))
      );

      // Malformed ISO createdAt / lastLogin
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { createdAt: '2026/01/15' }))
      );
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { lastLogin: 1768473000000 }))
      );

      // Ghost/shadow field on profile
      await assertFails(
        setDoc(doc(db, 'users', UID_A), makeProfile(UID_A, { isAdmin: true, role: 'admin' }))
      );

      // --- Transaction rejections ---
      const txRef = (id: string) => doc(db, 'users', UID_A, 'transactions', id);

      // Missing createdAt on create
      const noCreatedAtTx = makeTransaction(UID_A, '6001');
      delete (noCreatedAtTx as Record<string, unknown>).createdAt;
      await assertFails(setDoc(txRef('6001'), noCreatedAtTx));

      // Negative amount or string amount
      await assertFails(setDoc(txRef('6002'), makeTransaction(UID_A, '6002', { amount: -0.01 })));
      await assertFails(setDoc(txRef('6003'), makeTransaction(UID_A, '6003', { amount: '500' })));

      // Invalid enum values (type, source, reflection)
      await assertFails(setDoc(txRef('6004'), makeTransaction(UID_A, '6004', { type: 'TRANSFER' })));
      await assertFails(setDoc(txRef('6005'), makeTransaction(UID_A, '6005', { source: 'CSV' })));
      await assertFails(
        setDoc(txRef('6006'), makeTransaction(UID_A, '6006', { reflection: 'MAYBE' }))
      );
      await assertFails(
        setDoc(txRef('6007'), makeTransaction(UID_A, '6007', { reflection: null }))
      );
      await assertFails(
        setDoc(txRef('6008'), makeTransaction(UID_A, '6008', { reflection: '' }))
      );

      // Invalid string lengths (category, narration, bankName, extended metadata)
      await assertFails(setDoc(txRef('6009'), makeTransaction(UID_A, '6009', { category: '' })));
      await assertFails(
        setDoc(txRef('6010'), makeTransaction(UID_A, '6010', { category: 'C'.repeat(65) }))
      );
      await assertFails(
        setDoc(txRef('6011'), makeTransaction(UID_A, '6011', { narration: 'N'.repeat(501) }))
      );
      await assertFails(setDoc(txRef('6012'), makeTransaction(UID_A, '6012', { bankName: '' })));
      await assertFails(
        setDoc(txRef('6013'), makeTransaction(UID_A, '6013', { bankName: 'B'.repeat(101) }))
      );
      await assertFails(
        setDoc(txRef('6014'), makeTransaction(UID_A, '6014', { deduplicationHash: 'h'.repeat(161) }))
      );
      await assertFails(
        setDoc(txRef('6015'), makeTransaction(UID_A, '6015', { deduplicationHash: '' }))
      );
      await assertFails(
        setDoc(txRef('6016'), makeTransaction(UID_A, '6016', { transactionRef: 'r'.repeat(81) }))
      );
      await assertFails(
        setDoc(txRef('6017'), makeTransaction(UID_A, '6017', { sessionId: 's'.repeat(81) }))
      );
      await assertFails(
        setDoc(txRef('6018'), makeTransaction(UID_A, '6018', { accountIdentifier: '9'.repeat(33) }))
      );

      // Non-positive or malformed timestamps
      await assertFails(setDoc(txRef('6019'), makeTransaction(UID_A, '6019', { timestamp: 0 })));
      await assertFails(setDoc(txRef('6020'), makeTransaction(UID_A, '6020', { timestamp: -50 })));
      await assertFails(
        setDoc(txRef('6021'), makeTransaction(UID_A, '6021', { timestamp: '1768473000000' }))
      );
      await assertFails(
        setDoc(txRef('6022'), makeTransaction(UID_A, '6022', { createdAt: 'not-a-timestamp' }))
      );

      // Ghost/shadow field on transaction
      await assertFails(
        setDoc(txRef('6023'), makeTransaction(UID_A, '6023', { ghostField: 'sneaky' }))
      );

      // --- Reflection rejections ---
      const refDoc = (id: string) => doc(db, 'users', UID_A, 'reflections', id);
      await assertFails(
        setDoc(refDoc('bad_enum'), makeReflection(UID_A, 'bad_enum', { reflection: 'NEUTRAL' }))
      );
      await assertFails(
        setDoc(refDoc('null_val'), makeReflection(UID_A, 'null_val', { reflection: null }))
      );
      await assertFails(
        setDoc(refDoc('zero_ts'), makeReflection(UID_A, 'zero_ts', { updatedAt: 0 }))
      );
      await assertFails(
        setDoc(refDoc('neg_ts'), makeReflection(UID_A, 'neg_ts', { updatedAt: -1 }))
      );
      await assertFails(
        setDoc(refDoc('str_ts'), makeReflection(UID_A, 'str_ts', { updatedAt: ISO_T1 }))
      );
      await assertFails(
        setDoc(refDoc('ghost_ref'), makeReflection(UID_A, 'ghost_ref', { isAdmin: true }))
      );
    }
  },

  // =========================================================================
  // 6. Document ID and ownership field manipulation rejected
  // =========================================================================
  {
    name: '6. Document IDs and ownership fields cannot be spoofed or contain invalid characters',
    run: async (testEnv) => {
      const db = testEnv.authenticatedContext(UID_A).firestore();

      // Profile data.id mismatch
      await assertFails(setDoc(doc(db, 'users', UID_A), makeProfile(UID_B)));

      // Transaction data.id != docId
      await assertFails(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '7001'),
          makeTransaction(UID_A, '7002')
        )
      );

      // Transaction data.userId != uid
      await assertFails(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '7001'),
          makeTransaction(UID_B, '7001')
        )
      );

      // Reflection data.id != docId and data.userId != uid
      await assertFails(
        setDoc(
          doc(db, 'users', UID_A, 'reflections', 'ref_a'),
          makeReflection(UID_A, 'ref_b')
        )
      );
      await assertFails(
        setDoc(
          doc(db, 'users', UID_A, 'reflections', 'ref_a'),
          makeReflection(UID_B, 'ref_a')
        )
      );

      // Invalid document ID characters or excessive length (>128)
      const invalidIds = ['bad.id', 'bad id', 'tx$1', 'x'.repeat(129)];
      for (const badId of invalidIds) {
        await assertFails(
          setDoc(
            doc(db, 'users', UID_A, 'transactions', badId),
            makeTransaction(UID_A, badId)
          )
        );
        await assertFails(
          setDoc(
            doc(db, 'users', UID_A, 'reflections', badId),
            makeReflection(UID_A, badId)
          )
        );
      }

      // Defense-in-depth: pre-existing document under UID_A path whose stored userId is UID_B
      // cannot be retrieved, updated, or deleted by UID_A
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const adminDb = ctx.firestore();
        await setDoc(
          doc(adminDb, 'users', UID_A, 'transactions', 'corrupted_7999'),
          makeTransaction(UID_B, 'corrupted_7999')
        );
        await setDoc(
          doc(adminDb, 'users', UID_A, 'reflections', 'corrupted_ref'),
          makeReflection(UID_B, 'corrupted_ref')
        );
      });

      await assertFails(getDoc(doc(db, 'users', UID_A, 'transactions', 'corrupted_7999')));
      await assertFails(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', 'corrupted_7999'),
          { category: 'FOOD' },
          { merge: true }
        )
      );
      await assertFails(deleteDoc(doc(db, 'users', UID_A, 'transactions', 'corrupted_7999')));

      await assertFails(getDoc(doc(db, 'users', UID_A, 'reflections', 'corrupted_ref')));
      await assertFails(deleteDoc(doc(db, 'users', UID_A, 'reflections', 'corrupted_ref')));
    }
  },

  // =========================================================================
  // 7. Immutable fields protected on update (plus legacy missing createdAt)
  // =========================================================================
  {
    name: '7. Immutable fields (id, userId, source, createdAt) cannot be modified or deleted after creation',
    run: async (testEnv) => {
      const db = testEnv.authenticatedContext(UID_A).firestore();

      await assertSucceeds(setDoc(doc(db, 'users', UID_A), makeProfile(UID_A)));
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '8001'),
          makeTransaction(UID_A, '8001', { source: 'STATEMENT' })
        )
      );
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'reflections', 'welcome_seed'),
          makeReflection(UID_A, 'welcome_seed')
        )
      );

      // Profile immutability: id & createdAt
      await assertFails(
        setDoc(doc(db, 'users', UID_A), { createdAt: ISO_T2, lastLogin: ISO_T2 }, { merge: true })
      );
      await assertFails(
        updateDoc(doc(db, 'users', UID_A), { createdAt: deleteField(), lastLogin: ISO_T2 })
      );
      await assertFails(setDoc(doc(db, 'users', UID_A), { id: UID_B }, { merge: true }));

      // Transaction immutability: id, userId, source, createdAt
      const txRef = doc(db, 'users', UID_A, 'transactions', '8001');
      await assertFails(setDoc(txRef, { createdAt: ISO_T2 }, { merge: true }));
      await assertFails(updateDoc(txRef, { createdAt: deleteField() }));
      await assertFails(setDoc(txRef, { source: 'MANUAL' }, { merge: true }));
      await assertFails(setDoc(txRef, { id: '8002' }, { merge: true }));
      await assertFails(setDoc(txRef, { userId: UID_B }, { merge: true }));

      // Reflection immutability: id, userId
      const refDoc = doc(db, 'users', UID_A, 'reflections', 'welcome_seed');
      await assertFails(setDoc(refDoc, { id: 'other_id' }, { merge: true }));
      await assertFails(setDoc(refDoc, { userId: UID_B }, { merge: true }));

      // Legacy transaction without createdAt (seeded before createdAt enforcement)
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const legacy = makeTransaction(UID_A, '8002');
        delete (legacy as Record<string, unknown>).createdAt;
        await setDoc(doc(ctx.firestore(), 'users', UID_A, 'transactions', '8002'), legacy);
      });

      const legacyRef = doc(db, 'users', UID_A, 'transactions', '8002');
      // Legitimate update omitting createdAt succeeds
      await assertSucceeds(
        setDoc(
          legacyRef,
          {
            id: '8002',
            userId: UID_A,
            amount: 12500.5,
            type: 'DEBIT',
            category: 'BILLS',
            narration: 'Updated legacy tx',
            source: 'MANUAL',
            timestamp: EPOCH_T1
          },
          { merge: true }
        )
      );
      // Attempting to inject/backfill createdAt on update is rejected
      await assertFails(setDoc(legacyRef, { createdAt: ISO_T2 }, { merge: true }));
    }
  },

  // =========================================================================
  // 8. Legitimate updates succeed via exact app setDoc(..., { merge: true }) pattern
  // =========================================================================
  {
    name: '8. Legitimate transaction updates (category, self-transfer, edit) and profile updates succeed while preserving createdAt',
    run: async (testEnv) => {
      const db = testEnv.authenticatedContext(UID_A).firestore();

      await assertSucceeds(setDoc(doc(db, 'users', UID_A), makeProfile(UID_A)));
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '9001'),
          makeTransaction(UID_A, '9001', {
            source: 'STATEMENT',
            bankName: 'Access Bank',
            deduplicationHash: 'v2:ref:ABC123',
            transactionRef: 'ABC123',
            sessionId: 'SES001',
            accountIdentifier: '0123456789'
          }),
          { merge: true }
        )
      );

      // Category change to custom category (omits createdAt, exactly like saveTransactionToFirestore)
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '9001'),
          {
            id: '9001',
            userId: UID_A,
            amount: 12500.5,
            type: 'DEBIT',
            category: 'CUSTOM_AJO_ESUSU',
            narration: 'POS Purchase at Chicken Republic Lekki',
            source: 'STATEMENT',
            timestamp: EPOCH_T1,
            bankName: 'Access Bank',
            deduplicationHash: 'v2:ref:ABC123',
            transactionRef: 'ABC123',
            sessionId: 'SES001',
            accountIdentifier: '0123456789'
          },
          { merge: true }
        )
      );

      // Self-transfer reclassification + narration/amount edit
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A, 'transactions', '9001'),
          {
            id: '9001',
            userId: UID_A,
            amount: 15000,
            type: 'DEBIT',
            category: 'SELF_TRANSFER',
            narration: 'Transfer to Own Savings Account',
            source: 'STATEMENT',
            timestamp: EPOCH_T2,
            bankName: 'Access Bank',
            deduplicationHash: 'v2:ref:ABC123',
            transactionRef: 'ABC123',
            sessionId: 'SES001',
            accountIdentifier: '0123456789'
          },
          { merge: true }
        )
      );

      const updatedTx = await getDoc(doc(db, 'users', UID_A, 'transactions', '9001'));
      assert.equal(updatedTx.data()?.category, 'SELF_TRANSFER');
      assert.equal(updatedTx.data()?.amount, 15000);
      assert.equal(updatedTx.data()?.createdAt, ISO_T1);

      // Profile update (omits createdAt, exactly like syncUserProfile)
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_A),
          {
            id: UID_A,
            displayName: 'Adaeze N. Okafor',
            email: `${UID_A}@wealthhabits.app`,
            photoUrl: 'https://lh3.googleusercontent.com/a/updated-photo',
            lastLogin: ISO_T2
          },
          { merge: true }
        )
      );

      const updatedProfile = await getDoc(doc(db, 'users', UID_A));
      assert.equal(updatedProfile.data()?.displayName, 'Adaeze N. Okafor');
      assert.equal(updatedProfile.data()?.createdAt, ISO_T1);
      assert.equal(updatedProfile.data()?.lastLogin, ISO_T2);
    }
  },

  // =========================================================================
  // 9. Reflection NEED/WANT updates & deleteField() clearing
  // =========================================================================
  {
    name: '9. Transaction reflection NEED/WANT updates and deleteField() clearing succeed (null/invalid rejected)',
    run: async (testEnv) => {
      const db = testEnv.authenticatedContext(UID_A).firestore();
      const txRef = doc(db, 'users', UID_A, 'transactions', '9501');

      // Initial create without reflection
      await assertSucceeds(setDoc(txRef, makeTransaction(UID_A, '9501'), { merge: true }));

      // Set reflection to NEED
      await assertSucceeds(
        setDoc(
          txRef,
          {
            id: '9501',
            userId: UID_A,
            amount: 12500.5,
            type: 'DEBIT',
            category: 'FOOD',
            narration: 'POS Purchase at Chicken Republic Lekki',
            source: 'MANUAL',
            timestamp: EPOCH_T1,
            reflection: 'NEED'
          },
          { merge: true }
        )
      );
      assert.equal((await getDoc(txRef)).data()?.reflection, 'NEED');

      // Change reflection to WANT
      await assertSucceeds(setDoc(txRef, { reflection: 'WANT' }, { merge: true }));
      assert.equal((await getDoc(txRef)).data()?.reflection, 'WANT');

      // Attempting to clear via null or empty string MUST fail
      await assertFails(setDoc(txRef, { reflection: null }, { merge: true }));
      await assertFails(setDoc(txRef, { reflection: '' }, { merge: true }));
      await assertFails(setDoc(txRef, { reflection: 'OTHER' }, { merge: true }));

      // Clearing via deleteField() with full merged payload (exact app saveTransactionToFirestore flow) MUST succeed
      await assertSucceeds(
        setDoc(
          txRef,
          {
            id: '9501',
            userId: UID_A,
            amount: 12500.5,
            type: 'DEBIT',
            category: 'FOOD',
            narration: 'POS Purchase at Chicken Republic Lekki',
            source: 'MANUAL',
            timestamp: EPOCH_T1,
            reflection: deleteField()
          },
          { merge: true }
        )
      );

      const clearedSnap = await getDoc(txRef);
      assert.equal(clearedSnap.exists(), true);
      assert.equal('reflection' in (clearedSnap.data() ?? {}), false);
      assert.equal(clearedSnap.data()?.createdAt, ISO_T1);

      // Insight reflection create -> update -> delete
      const refDoc = doc(db, 'users', UID_A, 'reflections', 'spike_9501');
      await assertSucceeds(
        setDoc(refDoc, makeReflection(UID_A, 'spike_9501', { reflection: 'NEED' }), { merge: true })
      );
      await assertSucceeds(
        setDoc(
          refDoc,
          makeReflection(UID_A, 'spike_9501', { reflection: 'WANT', updatedAt: EPOCH_T2 }),
          { merge: true }
        )
      );
      assert.equal((await getDoc(refDoc)).data()?.reflection, 'WANT');
      await assertSucceeds(deleteDoc(refDoc));
      assert.equal((await getDoc(refDoc)).exists(), false);
    }
  },

  // =========================================================================
  // 10. All existing app list queries work WITHOUT where('userId', '==', uid)
  // =========================================================================
  {
    name: '10. All existing owner-scoped list queries succeed without requiring where("userId", "==", uid)',
    run: async (testEnv) => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const adminDb = ctx.firestore();
        await setDoc(
          doc(adminDb, 'users', UID_A, 'transactions', '10001'),
          makeTransaction(UID_A, '10001', { source: 'MANUAL', timestamp: EPOCH_T1 })
        );
        await setDoc(
          doc(adminDb, 'users', UID_A, 'transactions', '10002'),
          makeTransaction(UID_A, '10002', { source: 'STATEMENT', timestamp: EPOCH_T2 })
        );
        await setDoc(
          doc(adminDb, 'users', UID_A, 'reflections', 'welcome_seed'),
          makeReflection(UID_A, 'welcome_seed')
        );
      });

      const db = testEnv.authenticatedContext(UID_A).firestore();
      const txCol = collection(db, 'users', UID_A, 'transactions');
      const refCol = collection(db, 'users', UID_A, 'reflections');

      // 1. Primary transaction subscription query: orderBy('timestamp', 'desc') + limit(250)
      const qOrdered = await assertSucceeds(
        getDocs(query(txCol, orderBy('timestamp', 'desc'), limit(250)))
      );
      assert.equal(qOrdered.size, 2);
      assert.equal(qOrdered.docs[0].id, '10002');

      // 2. Fallback transaction subscription query: limit(250)
      const qLimited = await assertSucceeds(getDocs(query(txCol, limit(250))));
      assert.equal(qLimited.size, 2);

      // 3. hasCloudStatementTransactions: where('source', '==', 'STATEMENT') + limit(1)
      const qHasStmt = await assertSucceeds(
        getDocs(query(txCol, where('source', '==', 'STATEMENT'), limit(1)))
      );
      assert.equal(qHasStmt.size, 1);

      // 4. deleteAllStatementTransactionsFromFirestore: where('source', '==', 'STATEMENT')
      const qAllStmt = await assertSucceeds(
        getDocs(query(txCol, where('source', '==', 'STATEMENT')))
      );
      assert.equal(qAllStmt.size, 1);

      // 5. hasCloudFinancialHistory: limit(1) on transactions & reflections
      const qTxOne = await assertSucceeds(getDocs(query(txCol, limit(1))));
      assert.equal(qTxOne.size, 1);
      const qRefOne = await assertSucceeds(getDocs(query(refCol, limit(1))));
      assert.equal(qRefOne.size, 1);

      // 6. deleteAllCloudFinancialHistory: full collection scans on transactions & reflections
      const qAllTx = await assertSucceeds(getDocs(txCol));
      assert.equal(qAllTx.size, 2);
      const qAllRef = await assertSucceeds(getDocs(refCol));
      assert.equal(qAllRef.size, 1);

      // 7. subscribeToUserReflections: limit(500)
      const qRefSub = await assertSucceeds(getDocs(query(refCol, limit(500))));
      assert.equal(qRefSub.size, 1);

      // 8. Top-level /users enumeration remains denied
      await assertFails(getDocs(collection(db, 'users')));
    }
  },

  // =========================================================================
  // 11. Missing-document getDoc and idempotent deleteDoc on absent docs
  // =========================================================================
  {
    name: '11. Missing-document getDoc checks and idempotent deleteDoc succeed for owner and fail for others',
    run: async (testEnv) => {
      const userADb = testEnv.authenticatedContext(UID_A).firestore();
      const userBDb = testEnv.authenticatedContext(UID_B).firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();

      // Owner getDoc on absent profile, transaction, reflection -> succeeds with exists() === false
      const missingProf = await assertSucceeds(getDoc(doc(userADb, 'users', UID_A)));
      assert.equal(missingProf.exists(), false);
      const missingTx = await assertSucceeds(
        getDoc(doc(userADb, 'users', UID_A, 'transactions', 'absent_tx_1'))
      );
      assert.equal(missingTx.exists(), false);
      const missingRef = await assertSucceeds(
        getDoc(doc(userADb, 'users', UID_A, 'reflections', 'absent_ref_1'))
      );
      assert.equal(missingRef.exists(), false);

      // Owner deleteDoc on absent documents -> succeeds (idempotent)
      await assertSucceeds(deleteDoc(doc(userADb, 'users', UID_A)));
      await assertSucceeds(deleteDoc(doc(userADb, 'users', UID_A, 'transactions', 'absent_tx_1')));
      await assertSucceeds(deleteDoc(doc(userADb, 'users', UID_A, 'reflections', 'absent_ref_1')));

      // Non-owner and unauthenticated getDoc / deleteDoc on absent documents under UID_A -> denied
      await assertFails(getDoc(doc(userBDb, 'users', UID_A)));
      await assertFails(getDoc(doc(userBDb, 'users', UID_A, 'transactions', 'absent_tx_1')));
      await assertFails(deleteDoc(doc(userBDb, 'users', UID_A, 'transactions', 'absent_tx_1')));
      await assertFails(deleteDoc(doc(userBDb, 'users', UID_A, 'reflections', 'absent_ref_1')));
      await assertFails(getDoc(doc(unauthDb, 'users', UID_A, 'transactions', 'absent_tx_1')));
      await assertFails(deleteDoc(doc(unauthDb, 'users', UID_A, 'transactions', 'absent_tx_1')));
    }
  },

  // =========================================================================
  // 12. Batch deletion within app's FIRESTORE_DELETE_BATCH_LIMIT (450 docs)
  // =========================================================================
  {
    name: '12. Batch deletion succeeds for 450 docs in a single writeBatch and fails atomically on cross-user batch',
    run: async (testEnv) => {
      // Seed 450 statement transactions for User A + 2 reflections + 1 tx for User B
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const adminDb = ctx.firestore();
        const seedBatch = writeBatch(adminDb);
        for (let i = 0; i < FIRESTORE_DELETE_BATCH_LIMIT; i++) {
          const txId = `120000_${i}`;
          seedBatch.set(
            doc(adminDb, 'users', UID_A, 'transactions', txId),
            makeTransaction(UID_A, txId, { source: 'STATEMENT', timestamp: EPOCH_T1 + i })
          );
        }
        await seedBatch.commit();

        const extraSeed = writeBatch(adminDb);
        extraSeed.set(
          doc(adminDb, 'users', UID_A, 'transactions', 'manual_keep_then_wipe'),
          makeTransaction(UID_A, 'manual_keep_then_wipe', { source: 'MANUAL' })
        );
        extraSeed.set(
          doc(adminDb, 'users', UID_A, 'reflections', 'welcome_seed'),
          makeReflection(UID_A, 'welcome_seed')
        );
        extraSeed.set(
          doc(adminDb, 'users', UID_B, 'transactions', 'user_b_tx'),
          makeTransaction(UID_B, 'user_b_tx')
        );
        await extraSeed.commit();
      });

      const userADb = testEnv.authenticatedContext(UID_A).firestore();

      // Exact deleteAllStatementTransactionsFromFirestore pattern: query STATEMENT + 450-doc writeBatch
      const stmtSnap = await assertSucceeds(
        getDocs(
          query(
            collection(userADb, 'users', UID_A, 'transactions'),
            where('source', '==', 'STATEMENT')
          )
        )
      );
      assert.equal(stmtSnap.size, FIRESTORE_DELETE_BATCH_LIMIT);

      const batch450 = writeBatch(userADb);
      for (const docSnap of stmtSnap.docs) {
        batch450.delete(docSnap.ref);
      }
      await assertSucceeds(batch450.commit());

      // Verify all 450 STATEMENT docs are gone while MANUAL doc remains
      const remainingTx = await assertSucceeds(
        getDocs(collection(userADb, 'users', UID_A, 'transactions'))
      );
      assert.equal(remainingTx.size, 1);
      assert.equal(remainingTx.docs[0].id, 'manual_keep_then_wipe');

      // Cross-user batch attempt must fail atomically (neither doc deleted)
      const mixedCrossUserBatch = writeBatch(userADb);
      mixedCrossUserBatch.delete(
        doc(userADb, 'users', UID_A, 'transactions', 'manual_keep_then_wipe')
      );
      mixedCrossUserBatch.delete(doc(userADb, 'users', UID_B, 'transactions', 'user_b_tx'));
      await assertFails(mixedCrossUserBatch.commit());

      // Verify User A's doc was NOT deleted by the failed atomic batch
      assert.equal(
        (await getDoc(doc(userADb, 'users', UID_A, 'transactions', 'manual_keep_then_wipe'))).exists(),
        true
      );

      // Mixed owner transactions + reflections batch (exact deleteAllCloudFinancialHistory pattern)
      const wipeBatch = writeBatch(userADb);
      wipeBatch.delete(doc(userADb, 'users', UID_A, 'transactions', 'manual_keep_then_wipe'));
      wipeBatch.delete(doc(userADb, 'users', UID_A, 'reflections', 'welcome_seed'));
      await assertSucceeds(wipeBatch.commit());

      assert.equal((await getDocs(collection(userADb, 'users', UID_A, 'transactions'))).size, 0);
      assert.equal((await getDocs(collection(userADb, 'users', UID_A, 'reflections'))).size, 0);
    }
  },

  // =========================================================================
  // 13. Unmatched paths denied by explicit catch-all rule
  // =========================================================================
  {
    name: '13. Unmatched top-level and nested paths are denied for authenticated and unauthenticated users',
    run: async (testEnv) => {
      const userADb = testEnv.authenticatedContext(UID_A).firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();

      const deniedPaths: [string, ...string[]][] = [
        ['otherCollection', 'doc1'],
        ['admins', UID_A],
        ['public', 'config'],
        ['users', UID_A, 'customCategories', 'cat1'],
        ['users', UID_A, 'unknownSubcollection', 'item1'],
        ['users', UID_A, 'transactions', '1001', 'nestedNotes', 'note1'],
        ['users', UID_A, 'reflections', 'welcome_seed', 'history', 'h1']
      ];

      for (const pathSegments of deniedPaths) {
        const [first, ...rest] = pathSegments;
        await assertFails(getDoc(doc(userADb, first, ...rest)));
        await assertFails(setDoc(doc(userADb, first, ...rest), { test: true }));
        await assertFails(deleteDoc(doc(userADb, first, ...rest)));

        await assertFails(getDoc(doc(unauthDb, first, ...rest)));
        await assertFails(setDoc(doc(unauthDb, first, ...rest), { test: true }));
      }
    }
  }
];

async function main() {
  // Suppress verbose expected PERMISSION_DENIED SDK warnings during negative rules assertions
  setLogLevel('error');

  const rules = fs.readFileSync(RULES_PATH, 'utf8');
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: '127.0.0.1',
      port: 8080
    }
  });

  let passed = 0;
  let failed = 0;

  try {
    console.log(
      `Running ${tests.length} Firebase Emulator Firestore security-rules tests against project "${PROJECT_ID}"...\n`
    );

    for (const tc of tests) {
      await testEnv.clearFirestore();
      try {
        await tc.run(testEnv);
        passed++;
        console.log(`PASS: ${tc.name}`);
      } catch (err) {
        failed++;
        console.error(`FAIL: ${tc.name}`);
        console.error(err);
      }
    }
  } finally {
    await testEnv.cleanup();
  }

  console.log(`\nEmulator Security Rules Summary: ${passed} passed, ${failed} failed (total ${tests.length}).`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal emulator test runner error:', err);
  process.exit(1);
});
