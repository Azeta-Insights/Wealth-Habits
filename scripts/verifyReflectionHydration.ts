import assert from 'node:assert/strict';
import type { User } from 'firebase/auth';
import { ReflectionType, TransactionEntity, UserProfile } from '../src/types';

// Minimal browser globals for importing App lifecycle controller in Node
const storageMap = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    clear: () => {
      storageMap.clear();
    }
  },
  configurable: true
});

import {
  createGuardedReflectionSubscription,
  createInsightReflectionCoordinator,
  GuardedReflectionDoc,
  ReflectionMutationResult
} from '../src/utils/firebase';
import { createPinLockBoundaryController } from '../src/App';

function makeFirebaseUser(uid: string): User {
  return {
    uid,
    displayName: `User ${uid}`,
    email: `${uid}@example.com`,
    photoURL: null,
    isAnonymous: false
  } as unknown as User;
}

function makeProfile(user: User): UserProfile {
  return {
    id: user.uid,
    displayName: user.displayName || 'User',
    email: user.email || '',
    photoUrl: user.photoURL,
    lastUpdated: Date.now()
  };
}

function makeTx(id: number, reflection: ReflectionType | null = null): TransactionEntity {
  return {
    id,
    amount: 15000,
    type: 'DEBIT',
    category: 'FOOD',
    narration: 'GROCERY RUN',
    bankName: 'GTBank',
    source: 'STATEMENT',
    timestamp: 1712900000000,
    reflection
  };
}

interface SimulatedReflectionChannel {
  uid: string;
  emitDocs: (docs: GuardedReflectionDoc[]) => void;
  emitError: (err: unknown) => void;
  isUnsubscribed: () => boolean;
}

function createBoundaryAndCoordinatorHarness(options?: {
  initialLocked?: boolean;
  pinEnabled?: boolean;
  initialLocalReflections?: Record<string, ReflectionType>;
  initialTransactions?: TransactionEntity[];
}) {
  let currentFirebaseUser: User | null = null;
  let pinEnabled = options?.pinEnabled ?? false;
  let cryptoLocked = options?.initialLocked ?? false;
  let uiLocked = options?.initialLocked ?? false;
  let uiReflections: Record<string, ReflectionType> = { ...(options?.initialLocalReflections ?? {}) };
  let persistedReflections: Record<string, ReflectionType> = {
    ...(options?.initialLocalReflections ?? {})
  };
  let uiTransactions: TransactionEntity[] = [...(options?.initialTransactions ?? [])];
  let persistedTransactions: TransactionEntity[] = [...(options?.initialTransactions ?? [])];
  let lastError: string | null = null;
  const reflectionChannels: SimulatedReflectionChannel[] = [];
  let txSubscribeCount = 0;
  let txUnsubscribeCount = 0;

  let saveReflectionImpl: (
    uid: string,
    id: string,
    reflection: ReflectionType
  ) => Promise<ReflectionMutationResult> = async () => ({ success: true });
  let deleteReflectionImpl: (
    uid: string,
    id: string
  ) => Promise<ReflectionMutationResult> = async () => ({ success: true });
  let savedTxCalls: Array<{ uid: string; tx: TransactionEntity }> = [];

  const getVerifiedCloudUid = (): string | null => {
    if (boundary.isCurrentlyLocked()) return null;
    const sessionUid = boundary.getActiveSessionUid();
    const authUid = currentFirebaseUser?.uid ?? null;
    if (!sessionUid || !authUid || sessionUid !== authUid) return null;
    return authUid;
  };

  const coordinator = createInsightReflectionCoordinator({
    getVerifiedCloudUid,
    getCurrentReflections: () => uiReflections,
    applyLocalReflections: (next, persistToStorage) => {
      uiReflections = { ...next };
      if (persistToStorage) {
        persistedReflections = { ...next };
      }
    },
    persistReflectionsOnly: (next) => {
      persistedReflections = { ...next };
    },
    getCurrentTransactions: () => uiTransactions,
    applyLocalTransactions: (next, persistToStorage) => {
      uiTransactions = [...next];
      if (persistToStorage) {
        persistedTransactions = [...next];
      }
    },
    saveReflection: (uid, id, refl) => saveReflectionImpl(uid, id, refl),
    deleteReflection: (uid, id) => deleteReflectionImpl(uid, id),
    saveTransaction: async (uid, tx) => {
      savedTxCalls.push({ uid, tx: { ...tx } });
    },
    onError: (msg) => {
      lastError = msg;
    }
  });

  const boundary = createPinLockBoundaryController({
    initialLocked: options?.initialLocked ?? false,
    isPinEnabled: () => pinEnabled,
    isSessionLocked: () => cryptoLocked,
    lockCryptoSession: () => {
      cryptoLocked = true;
    },
    getCurrentFirebaseUser: () => currentFirebaseUser,
    isOnboarded: () => true,
    mapProfile: makeProfile,
    getStoredProfile: () => null,
    applyUnlockedProfile: () => {},
    hydrateLocalData: async () => ({
      success: true,
      locked: false,
      transactions: [...persistedTransactions],
      reflections: { ...persistedReflections },
      profile: null,
      learnedRules: [],
      failedDatasets: []
    }),
    clearLocalAccountData: async () => {
      persistedReflections = {};
      persistedTransactions = [];
      return { success: true, localStorageCleared: true, indexedDbCleared: true };
    },
    reconcileAccountOwnership: async (uid) => ({
      action: uid ? 'claimed_empty' : 'kept_local_offline',
      ownerUid: uid,
      canHydrateLocal: true,
      quarantinedKeys: []
    }),
    onStorageError: (err) => {
      lastError = err;
    },
    scrubSensitiveState: () => {
      uiReflections = {};
      uiTransactions = [];
      lastError = null;
      coordinator.reset();
    },
    setLockedState: (locked) => {
      uiLocked = locked;
    },
    subscribeToTransactions: (_uid, _onUpdate) => {
      txSubscribeCount += 1;
      return () => {
        txUnsubscribeCount += 1;
      };
    },
    onTransactionsReceived: () => {},
    subscribeToReflections: (uid, onUpdate, onError) => {
      let unsubscribed = false;
      let onNextCb: ((docs: GuardedReflectionDoc[]) => void) | null = null;
      let onErrCb: ((err: unknown) => void) | null = null;

      const unsub = createGuardedReflectionSubscription(uid, onUpdate, onError, {
        getCurrentUid: () => currentFirebaseUser?.uid ?? null,
        subscribe: (onNext, onListenerError) => {
          onNextCb = onNext;
          onErrCb = onListenerError;
          return () => {
            unsubscribed = true;
          };
        }
      });

      reflectionChannels.push({
        uid,
        emitDocs: (docs) => onNextCb?.(docs),
        emitError: (err) => onErrCb?.(err),
        isUnsubscribed: () => unsubscribed
      });

      return unsub;
    },
    onReflectionsReceived: (cloudReflections, uid, isStillValid) => {
      if (!isStillValid()) return;
      coordinator.applyCloudSnapshot(cloudReflections, uid);
    },
    onReflectionsError: (message, uid, isStillValid) => {
      if (!isStillValid()) return;
      coordinator.handleCloudSubscriptionError(message, uid);
    }
  });

  return {
    boundary,
    coordinator,
    reflectionChannels,
    setFirebaseUser: (u: User | null) => {
      currentFirebaseUser = u;
    },
    setCryptoLocked: (val: boolean) => {
      cryptoLocked = val;
    },
    setPinEnabled: (val: boolean) => {
      pinEnabled = val;
    },
    setSaveReflectionImpl: (fn: typeof saveReflectionImpl) => {
      saveReflectionImpl = fn;
    },
    setDeleteReflectionImpl: (fn: typeof deleteReflectionImpl) => {
      deleteReflectionImpl = fn;
    },
    getState: () => ({
      uiReflections,
      persistedReflections,
      uiTransactions,
      persistedTransactions,
      lastError,
      uiLocked,
      txSubscribeCount,
      txUnsubscribeCount,
      savedTxCalls
    })
  };
}

async function runTests() {
  let passed = 0;

  // 1. Initial hydration on sign-in restores valid reflections on a fresh device / cleared storage
  {
    const h = createBoundaryAndCoordinatorHarness();
    const userA = makeFirebaseUser('uid_a');
    h.setFirebaseUser(userA);

    await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });
    assert.equal(h.reflectionChannels.length, 1);
    assert.equal(h.reflectionChannels[0].uid, 'uid_a');

    h.reflectionChannels[0].emitDocs([
      {
        docId: 'weekly_summary_2935',
        data: {
          id: 'weekly_summary_2935',
          userId: 'uid_a',
          reflection: 'NEED',
          updatedAt: 1712900001000
        }
      },
      {
        docId: 'cat_change_FOOD_6848',
        data: {
          id: 'cat_change_FOOD_6848',
          userId: 'uid_a',
          reflection: 'WANT',
          updatedAt: 1712900002000
        }
      }
    ]);

    assert.deepEqual(h.getState().uiReflections, {
      weekly_summary_2935: 'NEED',
      cat_change_FOOD_6848: 'WANT'
    });
    assert.deepEqual(h.getState().persistedReflections, {
      weekly_summary_2935: 'NEED',
      cat_change_FOOD_6848: 'WANT'
    });
    assert.equal(h.getState().lastError, null);
    passed++;
  }

  // 2. Updates and deletions in cloud snapshots update local state and remove deleted entries
  {
    const h = createBoundaryAndCoordinatorHarness();
    const userA = makeFirebaseUser('uid_a');
    h.setFirebaseUser(userA);
    await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });

    // Initial snapshot with two reflections
    h.reflectionChannels[0].emitDocs([
      {
        docId: 'insight_1',
        data: { id: 'insight_1', userId: 'uid_a', reflection: 'NEED', updatedAt: 1712900001000 }
      },
      {
        docId: 'insight_2',
        data: { id: 'insight_2', userId: 'uid_a', reflection: 'WANT', updatedAt: 1712900002000 }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, { insight_1: 'NEED', insight_2: 'WANT' });

    // Update insight_1 to WANT, delete insight_2, add insight_3
    h.reflectionChannels[0].emitDocs([
      {
        docId: 'insight_1',
        data: { id: 'insight_1', userId: 'uid_a', reflection: 'WANT', updatedAt: 1712900003000 }
      },
      {
        docId: 'insight_3',
        data: { id: 'insight_3', userId: 'uid_a', reflection: 'NEED', updatedAt: 1712900004000 }
      }
    ]);

    assert.deepEqual(h.getState().uiReflections, { insight_1: 'WANT', insight_3: 'NEED' });
    assert.deepEqual(h.getState().persistedReflections, { insight_1: 'WANT', insight_3: 'NEED' });
    assert.equal('insight_2' in h.getState().uiReflections, false);
    assert.equal('insight_2' in h.getState().persistedReflections, false);

    // Delete all remaining reflections in cloud
    h.reflectionChannels[0].emitDocs([]);
    assert.deepEqual(h.getState().uiReflections, {});
    assert.deepEqual(h.getState().persistedReflections, {});
    passed++;
  }

  // 3. Invalid documents and mismatched ownership inside snapshots are rejected cleanly
  {
    const h = createBoundaryAndCoordinatorHarness();
    const userA = makeFirebaseUser('uid_a');
    h.setFirebaseUser(userA);
    await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });

    h.reflectionChannels[0].emitDocs([
      // Valid doc
      {
        docId: 'valid_need',
        data: { id: 'valid_need', userId: 'uid_a', reflection: 'NEED', updatedAt: 1712900001000 }
      },
      // Wrong owner UID
      {
        docId: 'foreign_doc',
        data: { id: 'foreign_doc', userId: 'uid_b', reflection: 'WANT', updatedAt: 1712900001000 }
      },
      // Missing owner UID
      {
        docId: 'unowned_doc',
        data: { id: 'unowned_doc', reflection: 'NEED', updatedAt: 1712900001000 }
      },
      // Invalid reflection value
      {
        docId: 'bad_enum',
        data: { id: 'bad_enum', userId: 'uid_a', reflection: 'MAYBE', updatedAt: 1712900001000 }
      },
      // Null reflection value
      {
        docId: 'null_refl',
        data: { id: 'null_refl', userId: 'uid_a', reflection: null, updatedAt: 1712900001000 }
      },
      // Mismatched document ID
      {
        docId: 'doc_a',
        data: { id: 'doc_other', userId: 'uid_a', reflection: 'WANT', updatedAt: 1712900001000 }
      },
      // Invalid updatedAt timestamp
      {
        docId: 'bad_ts',
        data: { id: 'bad_ts', userId: 'uid_a', reflection: 'WANT', updatedAt: 'not-a-number' }
      },
      // Non-positive timestamp
      {
        docId: 'zero_ts',
        data: { id: 'zero_ts', userId: 'uid_a', reflection: 'WANT', updatedAt: 0 }
      }
    ]);

    assert.deepEqual(h.getState().uiReflections, { valid_need: 'NEED' });
    assert.deepEqual(h.getState().persistedReflections, { valid_need: 'NEED' });
    passed++;
  }

  // 4. Ownership guard refuses to attach subscription when auth UID does not match target userId
  {
    let subscribed = false;
    let received: Array<Record<string, ReflectionType>> = [];
    const unsub = createGuardedReflectionSubscription(
      'uid_victim',
      (r) => received.push(r),
      undefined,
      {
        getCurrentUid: () => 'uid_attacker',
        subscribe: () => {
          subscribed = true;
          return () => {};
        }
      }
    );
    unsub();
    assert.equal(subscribed, false);
    assert.equal(received.length, 0);
    passed++;
  }

  // 5. Pending local mutations (both pending SET and pending CLEAR) are NOT overwritten by older cloud snapshots
  {
    const h = createBoundaryAndCoordinatorHarness();
    const userA = makeFirebaseUser('uid_a');
    h.setFirebaseUser(userA);
    await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });

    // Seed initial cloud state: insight_clear is NEED, insight_keep is WANT
    h.reflectionChannels[0].emitDocs([
      {
        docId: 'insight_clear',
        data: { id: 'insight_clear', userId: 'uid_a', reflection: 'NEED', updatedAt: 1712900001000 }
      },
      {
        docId: 'insight_keep',
        data: { id: 'insight_keep', userId: 'uid_a', reflection: 'WANT', updatedAt: 1712900001000 }
      }
    ]);

    let resolveSave!: (res: ReflectionMutationResult) => void;
    let resolveDelete!: (res: ReflectionMutationResult) => void;
    h.setSaveReflectionImpl(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        })
    );
    h.setDeleteReflectionImpl(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        })
    );

    // Start two in-flight local mutations: SET insight_new = WANT and CLEAR insight_clear
    const pendingSet = h.coordinator.applyReflectionChange({
      insightId: 'insight_new',
      reflection: 'WANT'
    });
    const pendingClear = h.coordinator.applyReflectionChange({
      insightId: 'insight_clear',
      reflection: undefined
    });

    assert.equal(h.coordinator.hasPendingMutation('insight_new'), true);
    assert.equal(h.coordinator.hasPendingMutation('insight_clear'), true);

    // While both are still in flight, an older cloud snapshot arrives (still has insight_clear=NEED,
    // does NOT yet have insight_new, and adds insight_from_other_device=NEED)
    h.reflectionChannels[0].emitDocs([
      {
        docId: 'insight_clear',
        data: { id: 'insight_clear', userId: 'uid_a', reflection: 'NEED', updatedAt: 1712900001000 }
      },
      {
        docId: 'insight_keep',
        data: { id: 'insight_keep', userId: 'uid_a', reflection: 'WANT', updatedAt: 1712900001000 }
      },
      {
        docId: 'insight_from_other_device',
        data: {
          id: 'insight_from_other_device',
          userId: 'uid_a',
          reflection: 'NEED',
          updatedAt: 1712900005000
        }
      }
    ]);

    // UI must preserve BOTH pending local mutations AND hydrate insight_from_other_device
    assert.deepEqual(h.getState().uiReflections, {
      insight_keep: 'WANT',
      insight_from_other_device: 'NEED',
      insight_new: 'WANT'
    });
    assert.equal('insight_clear' in h.getState().uiReflections, false);

    // Durable storage must persist confirmed cloud state without prematurely committing unconfirmed local mutations
    assert.deepEqual(h.getState().persistedReflections, {
      insight_clear: 'NEED',
      insight_keep: 'WANT',
      insight_from_other_device: 'NEED'
    });

    // Complete pending SET (succeeds) and pending CLEAR (fails -> rolls back cleanly to NEED!)
    resolveSave({ success: true });
    await pendingSet;
    assert.equal(h.getState().persistedReflections['insight_new'], 'WANT');

    resolveDelete({ success: false, error: 'Could not clear reflection.' });
    await pendingClear;

    assert.equal(h.getState().uiReflections['insight_clear'], 'NEED');
    assert.equal(h.getState().persistedReflections['insight_clear'], 'NEED');
    assert.equal(h.getState().uiReflections['insight_new'], 'WANT');
    assert.equal(h.getState().uiReflections['insight_from_other_device'], 'NEED');
    assert.ok(h.getState().lastError);
    passed++;
  }

  // 6. Account switching (User A -> User B) & sign-out isolate reflections and drop stale callbacks
  {
    const h = createBoundaryAndCoordinatorHarness();
    const userA = makeFirebaseUser('uid_a');
    const userB = makeFirebaseUser('uid_b');

    h.setFirebaseUser(userA);
    await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });
    const channelA = h.reflectionChannels[0];
    channelA.emitDocs([
      {
        docId: 'user_a_secret',
        data: { id: 'user_a_secret', userId: 'uid_a', reflection: 'NEED', updatedAt: 1712900001000 }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, { user_a_secret: 'NEED' });

    // Switch directly to User B
    h.setFirebaseUser(userB);
    await h.boundary.handleAuthStateChangeAsync(userB, { onboarded: true });

    assert.equal(channelA.isUnsubscribed(), true, 'User A reflection listener must unsubscribe');
    assert.equal(h.reflectionChannels.length, 2);
    const channelB = h.reflectionChannels[1];
    assert.equal(channelB.uid, 'uid_b');
    assert.deepEqual(h.getState().uiReflections, {});

    // Stale callback from User A arrives late: must be completely ignored!
    channelA.emitDocs([
      {
        docId: 'user_a_late_leak',
        data: {
          id: 'user_a_late_leak',
          userId: 'uid_a',
          reflection: 'WANT',
          updatedAt: 1712900009000
        }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, {});

    // User B receives their own reflections
    channelB.emitDocs([
      {
        docId: 'user_b_only',
        data: { id: 'user_b_only', userId: 'uid_b', reflection: 'WANT', updatedAt: 1712900010000 }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, { user_b_only: 'WANT' });

    // Explicit sign-out unsubscribes User B and scrubs state
    await h.boundary.signOutAndIsolate(async () => {
      h.setFirebaseUser(null);
    });
    assert.equal(channelB.isUnsubscribed(), true);
    assert.deepEqual(h.getState().uiReflections, {});
    assert.deepEqual(h.getState().persistedReflections, {});

    // Late callback after sign-out must be dropped
    channelB.emitDocs([
      {
        docId: 'user_b_after_signout',
        data: {
          id: 'user_b_after_signout',
          userId: 'uid_b',
          reflection: 'NEED',
          updatedAt: 1712900011000
        }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, {});
    passed++;
  }

  // 7. PIN lock unsubscribes, scrubs, drops stale callbacks while locked, and re-hydrates on unlock;
  //    unmount teardown also unsubscribes and invalidates callbacks
  {
    const h = createBoundaryAndCoordinatorHarness({ pinEnabled: true, initialLocked: false });
    const userA = makeFirebaseUser('uid_a');
    h.setFirebaseUser(userA);
    await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });

    const channelBeforeLock = h.reflectionChannels[0];
    channelBeforeLock.emitDocs([
      {
        docId: 'private_insight',
        data: {
          id: 'private_insight',
          userId: 'uid_a',
          reflection: 'NEED',
          updatedAt: 1712900001000
        }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, { private_insight: 'NEED' });

    // Lock Now
    h.boundary.lockNow();
    assert.equal(channelBeforeLock.isUnsubscribed(), true);
    assert.equal(h.getState().uiLocked, true);
    assert.deepEqual(h.getState().uiReflections, {});

    // Late snapshot while locked must be dropped
    channelBeforeLock.emitDocs([
      {
        docId: 'leaked_while_locked',
        data: {
          id: 'leaked_while_locked',
          userId: 'uid_a',
          reflection: 'WANT',
          updatedAt: 1712900002000
        }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, {});

    // Unlock restores subscription and re-hydrates cloud reflections
    h.setCryptoLocked(false);
    const unlocked = await h.boundary.handleUnlockSuccess({ onboarded: true });
    assert.equal(unlocked, true);
    assert.equal(h.reflectionChannels.length, 2);
    const channelAfterUnlock = h.reflectionChannels[1];

    channelAfterUnlock.emitDocs([
      {
        docId: 'private_insight',
        data: {
          id: 'private_insight',
          userId: 'uid_a',
          reflection: 'WANT',
          updatedAt: 1712900003000
        }
      }
    ]);
    assert.deepEqual(h.getState().uiReflections, { private_insight: 'WANT' });

    // Component unmount teardown
    h.boundary.teardownTransactionSubscription();
    assert.equal(channelAfterUnlock.isUnsubscribed(), true);
    channelAfterUnlock.emitDocs([]);
    // Ignored after teardown — existing local state is not clobbered by post-unmount event
    assert.deepEqual(h.getState().uiReflections, { private_insight: 'WANT' });
    passed++;
  }

  // 8. Listener error does NOT treat failure as an empty collection, keeps local state intact,
  //    surfaces a visible error, and recovers when a subsequent snapshot succeeds
  {
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      const h = createBoundaryAndCoordinatorHarness({
        initialLocalReflections: { existing_local: 'NEED' }
      });
      const userA = makeFirebaseUser('uid_a');
      h.setFirebaseUser(userA);
      await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });

      assert.deepEqual(h.getState().uiReflections, { existing_local: 'NEED' });

      // Simulate permission-denied or network failure on the reflections listener
      h.reflectionChannels[0].emitError(new Error('Missing or insufficient permissions.'));

      // Local reflections MUST remain intact (NOT wiped to {}) and error MUST be surfaced
      assert.deepEqual(h.getState().uiReflections, { existing_local: 'NEED' });
      assert.deepEqual(h.getState().persistedReflections, { existing_local: 'NEED' });
      assert.ok(h.getState().lastError);

      // Recovery: once a valid snapshot arrives, error clears and cloud data hydrates
      h.reflectionChannels[0].emitDocs([
        {
          docId: 'existing_local',
          data: {
            id: 'existing_local',
            userId: 'uid_a',
            reflection: 'NEED',
            updatedAt: 1712900001000
          }
        },
        {
          docId: 'recovered_cloud',
          data: {
            id: 'recovered_cloud',
            userId: 'uid_a',
            reflection: 'WANT',
            updatedAt: 1712900002000
          }
        }
      ]);
      assert.deepEqual(h.getState().uiReflections, {
        existing_local: 'NEED',
        recovered_cloud: 'WANT'
      });
      assert.equal(h.getState().lastError, null);
    } finally {
      console.error = originalConsoleError;
    }
    passed++;
  }

  // 9. Guest / local-only mode never attaches a Firestore reflection subscription and preserves local updates
  {
    const h = createBoundaryAndCoordinatorHarness({
      initialLocalReflections: { guest_saved: 'WANT' }
    });
    h.setFirebaseUser(null);
    await h.boundary.handleAuthStateChangeAsync(null, { onboarded: true });

    assert.equal(h.reflectionChannels.length, 0);
    assert.deepEqual(h.getState().uiReflections, { guest_saved: 'WANT' });

    const res = await h.coordinator.applyReflectionChange({
      insightId: 'guest_new',
      reflection: 'NEED'
    });
    assert.equal(res.success, true);
    assert.deepEqual(h.getState().uiReflections, { guest_saved: 'WANT', guest_new: 'NEED' });
    assert.deepEqual(h.getState().persistedReflections, { guest_saved: 'WANT', guest_new: 'NEED' });
    passed++;
  }

  // 10. Linked transaction reflections remain driven by transaction state/mutations without competing writes
  {
    const tx = makeTx(1712900001099, 'NEED');
    const h = createBoundaryAndCoordinatorHarness({
      initialTransactions: [tx]
    });
    const userA = makeFirebaseUser('uid_a');
    h.setFirebaseUser(userA);
    await h.boundary.handleAuthStateChangeAsync(userA, { onboarded: true });

    // Cloud reflection hydration arrives for a linked insight
    h.reflectionChannels[0].emitDocs([
      {
        docId: `spike_${tx.id}`,
        data: {
          id: `spike_${tx.id}`,
          userId: 'uid_a',
          reflection: 'WANT',
          updatedAt: 1712900001000
        }
      }
    ]);

    // Reflection state hydrates cleanly WITHOUT triggering spurious writes back to transactions
    assert.equal(h.getState().uiReflections[`spike_${tx.id}`], 'WANT');
    assert.equal(h.getState().savedTxCalls.length, 0);
    assert.equal(h.getState().uiTransactions[0].reflection, 'NEED');
    passed++;
  }

  console.log(`PASS: All ${passed} reflection hydration & lifecycle tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
