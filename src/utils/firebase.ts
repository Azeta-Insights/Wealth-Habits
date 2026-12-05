import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signInAnonymously,
  updateProfile,
  signOut,
  onAuthStateChanged,
  Auth,
  User
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  setDoc,
  getDoc,
  getDocs,
  collection,
  query,
  where,
  onSnapshot,
  deleteDoc,
  deleteField,
  writeBatch,
  orderBy,
  limit,
  DocumentReference,
  Firestore
} from 'firebase/firestore';
import { TransactionEntity, ReflectionType, UserProfile } from '../types';
import provisionedAppletConfig from '../../firebase-applet-config.json';
import {
  validateDisplayName,
  validateEmailForProfile,
  validateUserProfileFields,
  validateTransactionCategory,
  normalizeBankNameForPersistence
} from './firestoreValidation';

export interface RawFirebaseAppletConfig {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

export interface FirebaseEnvOverrides {
  VITE_FIREBASE_API_KEY?: string;
  VITE_FIREBASE_AUTH_DOMAIN?: string;
  VITE_FIREBASE_PROJECT_ID?: string;
  VITE_FIREBASE_DATABASE_ID?: string;
  VITE_FIREBASE_STORAGE_BUCKET?: string;
  VITE_FIREBASE_MESSAGING_SENDER_ID?: string;
  VITE_FIREBASE_APP_ID?: string;
}

export interface ResolvedFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  firestoreDatabaseId: string;
}

export interface FirebaseConfigValidationResult {
  isValid: boolean;
  config: ResolvedFirebaseConfig | null;
  projectId: string;
  firestoreDatabaseId: string;
  error: string | null;
}

const PLACEHOLDER_VALUES = new Set([
  'remixed-project-id',
  'your-project-id',
  'your_project_id',
  'your-api-key',
  'your_api_key',
  'todo',
  'placeholder'
]);

export const DEFAULT_FIRESTORE_DATABASE_ID = '(default)';

const NAMED_DATABASE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,62}$/;

function normalizeConfigString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDER_VALUES.has(value.toLowerCase());
}

function isValidFirestoreDatabaseId(databaseId: string): boolean {
  if (!databaseId || isPlaceholderValue(databaseId)) {
    return false;
  }
  if (databaseId === DEFAULT_FIRESTORE_DATABASE_ID) {
    return true;
  }
  if (databaseId.toLowerCase() === 'default') {
    return false;
  }
  return NAMED_DATABASE_ID_PATTERN.test(databaseId);
}

/**
 * Resolve and strictly validate Firebase client configuration from firebase-applet-config.json
 * plus optional VITE_FIREBASE_* environment overrides.
 *
 * Security & consistency guarantees:
 * - Explicitly supports the verified `(default)` Firestore database as well as valid named DBs.
 * - Rejects environment overrides that conflict with the configured projectId, appId,
 *   messagingSenderId, authDomain, storageBucket, or firestoreDatabaseId in firebase-applet-config.json.
 * - Fails closed (returns isValid: false, config: null) when required configuration is missing
 *   or inconsistent.
 */
export function resolveAndValidateFirebaseConfig(
  appletConfig: RawFirebaseAppletConfig | null | undefined,
  env: FirebaseEnvOverrides = {}
): FirebaseConfigValidationResult {
  const provisionedProjectId = normalizeConfigString(appletConfig?.projectId);
  const provisionedDatabaseId = normalizeConfigString(appletConfig?.firestoreDatabaseId);
  const provisionedApiKey = normalizeConfigString(appletConfig?.apiKey);
  const provisionedAuthDomain = normalizeConfigString(appletConfig?.authDomain);
  const provisionedStorageBucket = normalizeConfigString(appletConfig?.storageBucket);
  const provisionedMessagingSenderId = normalizeConfigString(appletConfig?.messagingSenderId);
  const provisionedAppId = normalizeConfigString(appletConfig?.appId);

  const envProjectId = normalizeConfigString(env.VITE_FIREBASE_PROJECT_ID);
  const envDatabaseId = normalizeConfigString(env.VITE_FIREBASE_DATABASE_ID);
  const envApiKey = normalizeConfigString(env.VITE_FIREBASE_API_KEY);
  const envAuthDomain = normalizeConfigString(env.VITE_FIREBASE_AUTH_DOMAIN);
  const envStorageBucket = normalizeConfigString(env.VITE_FIREBASE_STORAGE_BUCKET);
  const envMessagingSenderId = normalizeConfigString(env.VITE_FIREBASE_MESSAGING_SENDER_ID);
  const envAppId = normalizeConfigString(env.VITE_FIREBASE_APP_ID);

  // Prevent environment overrides from silently redirecting to a different Firebase project
  if (provisionedProjectId && envProjectId && envProjectId !== provisionedProjectId) {
    return {
      isValid: false,
      config: null,
      projectId: '',
      firestoreDatabaseId: '',
      error:
        'Firebase configuration mismatch: VITE_FIREBASE_PROJECT_ID does not match the configured projectId in firebase-applet-config.json. Cloud operations have been disabled.'
    };
  }

  // Prevent environment overrides from silently redirecting to a different Firestore database
  if (provisionedDatabaseId && envDatabaseId && envDatabaseId !== provisionedDatabaseId) {
    return {
      isValid: false,
      config: null,
      projectId: '',
      firestoreDatabaseId: '',
      error:
        'Firestore database configuration mismatch: VITE_FIREBASE_DATABASE_ID does not match the configured firestoreDatabaseId in firebase-applet-config.json. Cloud operations have been disabled.'
    };
  }

  // Prevent conflicting appId or messagingSenderId overrides
  if (provisionedAppId && envAppId && envAppId !== provisionedAppId) {
    return {
      isValid: false,
      config: null,
      projectId: '',
      firestoreDatabaseId: '',
      error:
        'Firebase configuration mismatch: VITE_FIREBASE_APP_ID does not match the configured appId in firebase-applet-config.json. Cloud operations have been disabled.'
    };
  }

  if (
    provisionedMessagingSenderId &&
    envMessagingSenderId &&
    envMessagingSenderId !== provisionedMessagingSenderId
  ) {
    return {
      isValid: false,
      config: null,
      projectId: '',
      firestoreDatabaseId: '',
      error:
        'Firebase configuration mismatch: VITE_FIREBASE_MESSAGING_SENDER_ID does not match the configured messagingSenderId in firebase-applet-config.json. Cloud operations have been disabled.'
    };
  }

  const projectId = envProjectId || provisionedProjectId;
  const firestoreDatabaseId = envDatabaseId || provisionedDatabaseId;
  const apiKey = envApiKey || provisionedApiKey;
  const authDomain = envAuthDomain || provisionedAuthDomain;
  const storageBucket = envStorageBucket || provisionedStorageBucket;
  const messagingSenderId = envMessagingSenderId || provisionedMessagingSenderId;
  const appId = envAppId || provisionedAppId;

  if (!projectId || isPlaceholderValue(projectId)) {
    return {
      isValid: false,
      config: null,
      projectId: '',
      firestoreDatabaseId: '',
      error:
        'Firebase projectId is missing or invalid. Cloud operations have been disabled.'
    };
  }

  if (!isValidFirestoreDatabaseId(firestoreDatabaseId)) {
    return {
      isValid: false,
      config: null,
      projectId,
      firestoreDatabaseId: '',
      error:
        'Firestore database ID is missing or invalid. Specify "(default)" or a valid named database ID; cloud operations have been disabled.'
    };
  }

  if (!apiKey || isPlaceholderValue(apiKey) || !authDomain || !appId) {
    return {
      isValid: false,
      config: null,
      projectId,
      firestoreDatabaseId,
      error:
        'Incomplete Firebase client configuration (apiKey, authDomain, or appId missing). Cloud operations have been disabled.'
    };
  }

  // Reject conflicting firebaseapp.com or web.app authDomain overrides that point to another project
  const lowerAuthDomain = authDomain.toLowerCase();
  const lowerProjectId = projectId.toLowerCase();
  if (
    (lowerAuthDomain.endsWith('.firebaseapp.com') &&
      lowerAuthDomain !== `${lowerProjectId}.firebaseapp.com`) ||
    (lowerAuthDomain.endsWith('.web.app') &&
      lowerAuthDomain !== `${lowerProjectId}.web.app`)
  ) {
    return {
      isValid: false,
      config: null,
      projectId,
      firestoreDatabaseId,
      error:
        'Firebase authDomain does not match the configured projectId. Cloud operations have been disabled.'
    };
  }

  // Reject conflicting Firebase Storage bucket overrides pointing to another project
  const lowerBucket = storageBucket.toLowerCase();
  if (
    lowerBucket &&
    (lowerBucket.endsWith('.firebasestorage.app') || lowerBucket.endsWith('.appspot.com')) &&
    !lowerBucket.startsWith(`${lowerProjectId}.`)
  ) {
    return {
      isValid: false,
      config: null,
      projectId,
      firestoreDatabaseId,
      error:
        'Firebase storageBucket does not match the configured projectId. Cloud operations have been disabled.'
    };
  }

  // Validate messagingSenderId consistency with appId when both are provided
  if (messagingSenderId && !appId.startsWith(`1:${messagingSenderId}:`)) {
    return {
      isValid: false,
      config: null,
      projectId,
      firestoreDatabaseId,
      error:
        'Firebase messagingSenderId does not match the configured appId. Cloud operations have been disabled.'
    };
  }

  return {
    isValid: true,
    config: {
      apiKey,
      authDomain,
      projectId,
      storageBucket,
      messagingSenderId,
      appId,
      firestoreDatabaseId
    },
    projectId,
    firestoreDatabaseId,
    error: null
  };
}

export interface FirebaseSdkInitAdapters {
  getApps: () => FirebaseApp[];
  getApp: () => FirebaseApp;
  initializeApp: (options: Record<string, string>) => FirebaseApp;
  getAuth: (firebaseApp: FirebaseApp) => Auth;
  getFirestore: (firebaseApp: FirebaseApp, databaseId?: string) => Firestore;
}

export interface InitializedFirebaseServices {
  isConfigured: boolean;
  config: ResolvedFirebaseConfig | null;
  projectId: string;
  firestoreDatabaseId: string;
  configError: string | null;
  app: FirebaseApp | null;
  auth: Auth;
  db: Firestore | null;
}

const defaultSdkAdapters: FirebaseSdkInitAdapters = {
  getApps,
  getApp,
  initializeApp: (options) => initializeApp(options),
  getAuth: (firebaseApp) => getAuth(firebaseApp),
  getFirestore: (firebaseApp, databaseId) =>
    databaseId && databaseId !== DEFAULT_FIRESTORE_DATABASE_ID
      ? getFirestore(firebaseApp, databaseId)
      : getFirestore(firebaseApp)
};

/**
 * Initialize Firebase App, Auth, and Firestore against the validated project configuration.
 * Uses standard default Firestore initialization (`getFirestore(app)`) when `firestoreDatabaseId`
 * is `(default)`, and passes the explicit database ID when a named database is configured.
 */
export function initializeFirebaseServices(
  validation: FirebaseConfigValidationResult,
  sdk: FirebaseSdkInitAdapters = defaultSdkAdapters
): InitializedFirebaseServices {
  if (!validation.isValid || !validation.config) {
    if (validation.error) {
      console.error('Firebase initialization disabled:', validation.error);
    }
    return {
      isConfigured: false,
      config: null,
      projectId: validation.projectId,
      firestoreDatabaseId: validation.firestoreDatabaseId,
      configError: validation.error,
      app: null,
      auth: { currentUser: null } as unknown as Auth,
      db: null
    };
  }

  const resolved = validation.config;
  const sdkOptions: Record<string, string> = {
    apiKey: resolved.apiKey,
    authDomain: resolved.authDomain,
    projectId: resolved.projectId,
    storageBucket: resolved.storageBucket,
    messagingSenderId: resolved.messagingSenderId,
    appId: resolved.appId
  };

  let firebaseApp: FirebaseApp;
  if (sdk.getApps().length === 0) {
    firebaseApp = sdk.initializeApp(sdkOptions);
  } else {
    const existingApp = sdk.getApp();
    if (existingApp.options?.projectId && existingApp.options.projectId !== resolved.projectId) {
      const mismatchError =
        'Existing Firebase app instance projectId does not match validated configuration. Cloud operations have been disabled.';
      console.error('Firebase initialization disabled:', mismatchError);
      return {
        isConfigured: false,
        config: null,
        projectId: resolved.projectId,
        firestoreDatabaseId: resolved.firestoreDatabaseId,
        configError: mismatchError,
        app: null,
        auth: { currentUser: null } as unknown as Auth,
        db: null
      };
    }
    firebaseApp = existingApp;
  }

  const firebaseAuth = sdk.getAuth(firebaseApp);
  const firestoreDb =
    resolved.firestoreDatabaseId === DEFAULT_FIRESTORE_DATABASE_ID
      ? sdk.getFirestore(firebaseApp)
      : sdk.getFirestore(firebaseApp, resolved.firestoreDatabaseId);

  return {
    isConfigured: true,
    config: resolved,
    projectId: resolved.projectId,
    firestoreDatabaseId: resolved.firestoreDatabaseId,
    configError: null,
    app: firebaseApp,
    auth: firebaseAuth,
    db: firestoreDb
  };
}

const currentEnvOverrides: FirebaseEnvOverrides = {
  VITE_FIREBASE_API_KEY: import.meta.env ? import.meta.env.VITE_FIREBASE_API_KEY : undefined,
  VITE_FIREBASE_AUTH_DOMAIN: import.meta.env ? import.meta.env.VITE_FIREBASE_AUTH_DOMAIN : undefined,
  VITE_FIREBASE_PROJECT_ID: import.meta.env ? import.meta.env.VITE_FIREBASE_PROJECT_ID : undefined,
  VITE_FIREBASE_DATABASE_ID: import.meta.env ? import.meta.env.VITE_FIREBASE_DATABASE_ID : undefined,
  VITE_FIREBASE_STORAGE_BUCKET: import.meta.env ? import.meta.env.VITE_FIREBASE_STORAGE_BUCKET : undefined,
  VITE_FIREBASE_MESSAGING_SENDER_ID: import.meta.env ? import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID : undefined,
  VITE_FIREBASE_APP_ID: import.meta.env ? import.meta.env.VITE_FIREBASE_APP_ID : undefined
};

const firebaseValidation = resolveAndValidateFirebaseConfig(
  provisionedAppletConfig as RawFirebaseAppletConfig,
  currentEnvOverrides
);

const initializedFirebase = initializeFirebaseServices(firebaseValidation);

export const firebaseConfig: ResolvedFirebaseConfig = initializedFirebase.config ?? {
  apiKey: '',
  authDomain: '',
  projectId: '',
  storageBucket: '',
  messagingSenderId: '',
  appId: '',
  firestoreDatabaseId: ''
};

export const isFirebaseConfigured: boolean = initializedFirebase.isConfigured;
export const firestoreDatabaseId: string = initializedFirebase.firestoreDatabaseId;
export const firebaseConfigError: string | null = initializedFirebase.configError;
export const app: FirebaseApp | null = initializedFirebase.app;
export const auth: Auth = initializedFirebase.auth;
export const db: Firestore | null = initializedFirebase.db;

// Google Auth Provider setup
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo: auth?.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  return errInfo;
}

function ensureAuthReady(): Auth {
  if (!isFirebaseConfigured || !app || !db) {
    throw new Error(
      firebaseConfigError ||
        'Cloud sync is not configured in this environment. Verify firebase-applet-config.json or continue in Guest mode.'
    );
  }
  return auth;
}

/**
 * Sign in with Google Popup (with redirect fallback for restricted iframes)
 */
export async function signInWithGoogle(): Promise<User> {
  const activeAuth = ensureAuthReady();
  try {
    const result = await signInWithPopup(activeAuth, googleProvider);
    if (result.user) {
      const syncResult = await syncUserProfile(result.user);
      if (!syncResult.success && syncResult.validationError) {
        throw new Error(syncResult.validationError);
      }
    }
    return result.user;
  } catch (err: unknown) {
    const error = err as { code?: string; message?: string };
    if (error.code === 'auth/popup-blocked' || error.code === 'auth/popup-closed-by-user') {
      try {
        await signInWithRedirect(activeAuth, googleProvider);
      } catch (redirectErr) {
        console.warn('Redirect sign-in error:', redirectErr);
      }
    }
    throw err;
  }
}

/**
 * Sign in with Email and Password
 */
export async function signInWithEmail(email: string, pass: string): Promise<User> {
  const emailCheck = validateEmailForProfile(email);
  if (!emailCheck.valid) {
    throw new Error(emailCheck.error);
  }
  const activeAuth = ensureAuthReady();
  const cred = await signInWithEmailAndPassword(activeAuth, emailCheck.value, pass);
  return cred.user;
}

/**
 * Create a new account with Email and Password
 */
export async function registerWithEmail(email: string, pass: string, displayName: string): Promise<User> {
  const nameCheck = validateDisplayName(displayName);
  if (!nameCheck.valid) {
    throw new Error(nameCheck.error);
  }
  const emailCheck = validateEmailForProfile(email);
  if (!emailCheck.valid) {
    throw new Error(emailCheck.error);
  }

  const activeAuth = ensureAuthReady();
  const cred = await createUserWithEmailAndPassword(activeAuth, emailCheck.value, pass);
  await updateProfile(cred.user, { displayName: nameCheck.value });
  const syncResult = await syncUserProfile(cred.user, nameCheck.value);
  if (!syncResult.success && syncResult.validationError) {
    throw new Error(syncResult.validationError);
  }
  return cred.user;
}

/**
 * Reset password via email
 */
export async function resetPassword(email: string): Promise<void> {
  const emailCheck = validateEmailForProfile(email);
  if (!emailCheck.valid) {
    throw new Error(emailCheck.error);
  }
  const activeAuth = ensureAuthReady();
  await sendPasswordResetEmail(activeAuth, emailCheck.value);
}

/**
 * Sign in as Guest / Anonymous user for instant private session
 */
export async function signInAsGuest(): Promise<User> {
  if (!isFirebaseConfigured || !app) {
    // Pure local guest fallback if Firebase env vars aren't set
    return {
      uid: `local_guest_${Date.now()}`,
      isAnonymous: true,
      displayName: 'Guest Explorer',
      email: 'guest@wealthhabits.local',
      photoURL: null
    } as unknown as User;
  }
  const cred = await signInAnonymously(auth);
  return cred.user;
}

/**
 * Log out of Firebase
 */
export async function logOut(): Promise<void> {
  if (!isFirebaseConfigured || !app) return;
  await signOut(auth);
}

/**
 * Map Firebase User to App UserProfile
 */
export function mapFirebaseUserToProfile(user: User): UserProfile {
  const names = (user.displayName || '').split(' ');
  const givenName = names[0] || (user.isAnonymous ? 'Guest' : 'User');
  const familyName = names.slice(1).join(' ') || undefined;

  return {
    id: user.uid,
    displayName: user.displayName || (user.isAnonymous ? 'Guest Explorer' : user.email?.split('@')[0] || 'User'),
    email: user.email || (user.isAnonymous ? 'guest@wealthhabits.local' : ''),
    photoUrl: user.photoURL || null,
    givenName,
    familyName,
    lastUpdated: Date.now()
  };
}

/**
 * Verify that an explicit target userId matches the currently authenticated Firebase user.
 * Prevents stale UI callbacks or mismatched user IDs from reading/writing another user's path.
 */
export function isAuthorizedForUserId(
  userId: string | null | undefined,
  currentUser: { uid?: string | null } | null | undefined = auth?.currentUser
): boolean {
  return Boolean(userId && currentUser?.uid && currentUser.uid === userId);
}

/**
 * Retrieve the currently signed-in Firebase user's ID token (including anonymous
 * Firebase guest sessions) for authenticating server-side API calls.
 * Returns null if no real Firebase Auth session is active.
 */
export async function getCurrentUserIdToken(forceRefresh = false): Promise<string | null> {
  if (!isFirebaseConfigured || !auth?.currentUser) {
    return null;
  }
  const currentUser = auth.currentUser;
  if (typeof currentUser.getIdToken !== 'function') {
    return null;
  }
  try {
    const token = await currentUser.getIdToken(forceRefresh);
    return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null;
  } catch {
    return null;
  }
}

export interface UserProfileSyncResult {
  success: boolean;
  skipped?: boolean;
  error?: string;
  validationError?: string;
}

export interface UserProfileSyncAdapter {
  getExistingProfile: (userId: string) => Promise<{
    exists: boolean;
    data?: Record<string, unknown>;
  }>;
  setProfile: (
    userId: string,
    data: Record<string, unknown>,
    options: { merge: true }
  ) => Promise<void>;
  isAuthorized?: (userId: string) => boolean;
  nowIso?: () => string;
}

/**
 * Sync user profile doc to Firestore.
 * Validates displayName (trimmed, 1..100), email (1..200, never truncated), and optional
 * photoUrl (valid HTTP(S) URL <= 1,024 chars or empty string) before writing, and preserves
 * original `createdAt` on updates.
 */
export async function syncUserProfile(
  user: Pick<User, 'uid' | 'displayName' | 'email' | 'photoURL' | 'isAnonymous'>,
  customName?: string,
  adapter?: UserProfileSyncAdapter
): Promise<UserProfileSyncResult> {
  if (!user?.uid) {
    return { success: false, skipped: true };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(user.uid)) {
      return { success: false, skipped: true };
    }
  } else if (adapter.isAuthorized && !adapter.isAuthorized(user.uid)) {
    return { success: false, skipped: true };
  }

  const candidateDisplayName =
    customName !== undefined
      ? customName
      : user.displayName?.trim() ||
        (user.isAnonymous ? 'Guest Explorer' : user.email?.split('@')[0]?.trim() || 'Wealth Habits User');
  const candidateEmail =
    user.email || (user.isAnonymous ? `${user.uid}@wealthhabits.app` : 'user@wealthhabits.app');
  const candidatePhotoUrl = user.photoURL ?? '';

  const validation = validateUserProfileFields({
    displayName: candidateDisplayName,
    email: candidateEmail,
    photoUrl: candidatePhotoUrl
  });
  if (!validation.valid) {
    console.warn(`Profile validation failed for users/${user.uid}: ${validation.error}`);
    return {
      success: false,
      error: validation.error,
      validationError: validation.error
    };
  }

  const path = `users/${user.uid}`;
  const activeDb = db;
  const effectiveAdapter: UserProfileSyncAdapter = adapter || {
    getExistingProfile: async (uid: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const userRef = doc(activeDb, 'users', uid);
      const existingSnap = await getDoc(userRef);
      return {
        exists: existingSnap.exists(),
        data: existingSnap.exists()
          ? (existingSnap.data() as Record<string, unknown>)
          : undefined
      };
    },
    setProfile: async (
      uid: string,
      data: Record<string, unknown>,
      options: { merge: true }
    ) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const userRef = doc(activeDb, 'users', uid);
      await setDoc(userRef, data, options);
    }
  };

  try {
    const existingSnap = await effectiveAdapter.getExistingProfile(user.uid);
    const nowIso = effectiveAdapter.nowIso
      ? effectiveAdapter.nowIso()
      : new Date().toISOString();

    const profileData: Record<string, unknown> = {
      id: user.uid,
      displayName: validation.value.displayName,
      email: validation.value.email,
      photoUrl: validation.value.photoUrl,
      lastLogin: nowIso,
      ...(existingSnap.exists ? {} : { createdAt: nowIso })
    };

    await effectiveAdapter.setProfile(user.uid, profileData, { merge: true });
    return { success: true };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    return {
      success: false,
      error: 'Could not sync your account profile to cloud storage.'
    };
  }
}

export interface TransactionSaveResult {
  success: boolean;
  skipped?: boolean;
  /** True when the transaction core fields were saved via the permission-denied compatibility fallback and extended metadata had to be omitted. */
  degraded?: boolean;
  /** Extended metadata field names omitted during a degraded fallback save. */
  omittedFields?: string[];
  /** User-facing warning explaining any degraded save limitation. */
  warning?: string;
  error?: string;
  validationError?: string;
}

/**
 * Per-document in-flight queue to serialize rapid create/update saves for the
 * same transaction document so an immediate update cannot race ahead of
 * initial creation and overwrite `createdAt`.
 */
const pendingTransactionSaves = new Map<string, Promise<TransactionSaveResult>>();

export interface TransactionSaveAdapter {
  getExistingTransaction: (
    userId: string,
    txId: string
  ) => Promise<{
    exists: boolean;
    data?: Record<string, unknown>;
  }>;
  setTransaction: (
    userId: string,
    txId: string,
    data: Record<string, unknown>,
    options: { merge: true }
  ) => Promise<void>;
  isAuthorized?: (userId: string) => boolean;
  nowIso?: () => string;
}

/**
 * Save transaction to Firestore.
 * - Validates `category` (non-empty trimmed string <= 64 chars; never silently replaced with `'OTHER'`).
 * - Deterministically normalizes optional `bankName` display metadata to <= 100 chars without
 *   altering `id` or deduplication fields.
 * - Sets `createdAt` only when the transaction document is first created, and omits `createdAt`
 *   on subsequent merged updates so the original stored timestamp is preserved intact.
 */
export async function saveTransactionToFirestore(
  userId: string,
  tx: TransactionEntity,
  adapter?: TransactionSaveAdapter
): Promise<TransactionSaveResult> {
  if (!userId) return { success: false, skipped: true };

  if (!adapter) {
    if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) {
      return { success: false, skipped: true };
    }
  } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
    return { success: false, skipped: true };
  }

  const categoryCheck = validateTransactionCategory(tx.category);
  if (!categoryCheck.valid) {
    console.warn(`Transaction validation failed for id=${tx.id}: ${categoryCheck.error}`);
    return {
      success: false,
      error: categoryCheck.error,
      validationError: categoryCheck.error
    };
  }

  const txIdStr = String(tx.id);
  const path = `users/${userId}/transactions/${txIdStr}`;
  const queueKey = `${userId}/${txIdStr}`;

  const executeSave = async (): Promise<TransactionSaveResult> => {
    // Re-check authorization inside the serialized task in case auth changed while queued
    if (!adapter) {
      if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) {
        return { success: false, skipped: true };
      }
    } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
      return { success: false, skipped: true };
    }

    const activeDb = db;
    const effectiveAdapter: TransactionSaveAdapter = adapter || {
      getExistingTransaction: async (uid: string, id: string) => {
        if (!activeDb) {
          throw new Error('Firestore is unavailable.');
        }
        const txRef = doc(activeDb, 'users', uid, 'transactions', id);
        const existingSnap = await getDoc(txRef);
        return {
          exists: existingSnap.exists(),
          data: existingSnap.exists()
            ? (existingSnap.data() as Record<string, unknown>)
            : undefined
        };
      },
      setTransaction: async (
        uid: string,
        id: string,
        data: Record<string, unknown>,
        options: { merge: true }
      ) => {
        if (!activeDb) {
          throw new Error('Firestore is unavailable.');
        }
        const txRef = doc(activeDb, 'users', uid, 'transactions', id);
        await setDoc(txRef, data, options);
      }
    };

    let existingDoc: { exists: boolean; data?: Record<string, unknown> };
    try {
      existingDoc = await effectiveAdapter.getExistingTransaction(userId, txIdStr);
    } catch (error: unknown) {
      // Fail closed rather than guessing existence and potentially mutating an immutable createdAt
      handleFirestoreError(error, OperationType.GET, path);
      return {
        success: false,
        error: 'Could not verify existing transaction in cloud storage. Please retry.'
      };
    }

    const coreData: Record<string, unknown> = {
      id: txIdStr,
      userId,
      amount: tx.amount,
      type: tx.type,
      category: categoryCheck.value,
      narration: tx.narration.substring(0, 500),
      source: tx.source,
      timestamp: tx.timestamp
    };

    // Include createdAt strictly on initial creation; omit on updates so
    // setDoc(..., { merge: true }) preserves the original createdAt untouched.
    if (!existingDoc.exists) {
      coreData.createdAt = effectiveAdapter.nowIso
        ? effectiveAdapter.nowIso()
        : new Date().toISOString();
    }

    const normalizedBankName = normalizeBankNameForPersistence(tx.bankName);
    if (normalizedBankName) {
      coreData.bankName = normalizedBankName;
    }

    if (tx.reflection === 'NEED' || tx.reflection === 'WANT') {
      coreData.reflection = tx.reflection;
    } else if (
      existingDoc.exists &&
      (existingDoc.data === undefined ||
        (existingDoc.data !== null && 'reflection' in existingDoc.data))
    ) {
      // Explicitly remove a previously stored reflection instead of omitting it
      // (which setDoc(..., { merge: true }) would otherwise leave untouched) or writing null.
      coreData.reflection = deleteField();
    }

    const extendedData: Record<string, unknown> = { ...coreData };
    const extendedFields: string[] = [];
    if (tx.deduplicationHash) {
      extendedData.deduplicationHash = tx.deduplicationHash.substring(0, 160);
      extendedFields.push('deduplicationHash');
    }
    if (tx.transactionRef) {
      extendedData.transactionRef = tx.transactionRef.substring(0, 80);
      extendedFields.push('transactionRef');
    }
    if (tx.sessionId) {
      extendedData.sessionId = tx.sessionId.substring(0, 80);
      extendedFields.push('sessionId');
    }
    if (tx.accountIdentifier) {
      extendedData.accountIdentifier = tx.accountIdentifier.substring(0, 32);
      extendedFields.push('accountIdentifier');
    }

    try {
      await effectiveAdapter.setTransaction(userId, txIdStr, extendedData, { merge: true });
      return { success: true };
    } catch (error: unknown) {
      const code = (error as { code?: string } | null)?.code || '';
      const message = error instanceof Error ? error.message : String(error);
      const isPermissionError =
        code === 'permission-denied' || message.toLowerCase().includes('permission');

      // Backwards-compatibility fallback: if a remote project's older deployed Firestore rules
      // whitelist only core transaction keys (without deduplication/account metadata), retry
      // with coreData ONLY and return an explicit degraded result so callers never treat
      // omitted metadata as a full, uncompromised save.
      if (extendedFields.length > 0 && isPermissionError) {
        handleFirestoreError(error, OperationType.WRITE, path);
        try {
          await effectiveAdapter.setTransaction(userId, txIdStr, coreData, { merge: true });
          return {
            success: true,
            degraded: true,
            omittedFields: extendedFields,
            warning: `Transaction was saved to cloud storage, but extended metadata (${extendedFields.join(', ')}) was omitted because current cloud rules did not permit those fields.`
          };
        } catch (fallbackErr) {
          handleFirestoreError(fallbackErr, OperationType.WRITE, path);
          return {
            success: false,
            error: 'Could not save transaction to cloud storage. Please retry.'
          };
        }
      }
      handleFirestoreError(error, OperationType.WRITE, path);
      return {
        success: false,
        error: isPermissionError
          ? 'You do not have permission to save this transaction to cloud storage.'
          : 'Could not save transaction to cloud storage. Please retry.'
      };
    }
  };

  const previous =
    pendingTransactionSaves.get(queueKey) ?? Promise.resolve<TransactionSaveResult>({ success: true });
  const current = previous.then(executeSave, executeSave);
  pendingTransactionSaves.set(queueKey, current);

  try {
    return await current;
  } finally {
    if (pendingTransactionSaves.get(queueKey) === current) {
      pendingTransactionSaves.delete(queueKey);
    }
  }
}

export interface TransactionDeleteResult {
  success: boolean;
  skipped?: boolean;
  error?: string;
  code?: string;
}

export interface TransactionDeleteAdapter {
  deleteTransaction: (userId: string, txId: string) => Promise<void>;
  isAuthorized?: (userId: string) => boolean;
}

/**
 * Delete a single transaction document from Firestore.
 * Returns an explicit structured result so callers never conceal failed cloud deletions.
 */
export async function deleteTransactionFromFirestore(
  userId: string,
  txId: number,
  adapter?: TransactionDeleteAdapter
): Promise<TransactionDeleteResult> {
  if (!userId) {
    return { success: false, skipped: true };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) {
      return { success: false, skipped: true };
    }
  } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
    return { success: false, skipped: true };
  }

  const txIdStr = String(txId);
  const path = `users/${userId}/transactions/${txIdStr}`;
  const activeDb = db;
  const effectiveAdapter: TransactionDeleteAdapter = adapter || {
    deleteTransaction: async (uid: string, id: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const txRef = doc(activeDb, 'users', uid, 'transactions', id);
      await deleteDoc(txRef);
    }
  };

  try {
    await effectiveAdapter.deleteTransaction(userId, txIdStr);
    return { success: true };
  } catch (error: unknown) {
    handleFirestoreError(error, OperationType.DELETE, path);
    const code = (error as { code?: string } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    const isPermissionError =
      code === 'permission-denied' ||
      code === 'unauthenticated' ||
      message.toLowerCase().includes('permission');
    return {
      success: false,
      code,
      error: isPermissionError
        ? 'You do not have permission to delete this transaction from cloud storage. Your transaction was kept.'
        : 'Could not delete this transaction from cloud storage. Your transaction was kept—please retry.'
    };
  }
}

export interface TransactionDeletionCoordinatorDeps {
  getVerifiedCloudUid: () => string | null;
  getSessionGeneration: () => number;
  getCurrentTransactions: () => TransactionEntity[];
  applyLocalTransactions: (next: TransactionEntity[], persistToStorage: boolean) => void;
  persistTransactionsOnly?: (next: TransactionEntity[]) => void;
  recordDeletedTransactionId?: (txId: number) => void;
  unrecordDeletedTransactionId?: (txId: number) => void;
  deleteFromCloud: (userId: string, txId: number) => Promise<TransactionDeleteResult>;
  onError: (message: string | null) => void;
}

/**
 * Coordinates single-transaction deletion across local state, protected storage, and Firestore:
 * - Guest / local-only mode: removes immediately and durably without touching Firestore.
 * - Signed-in cloud mode: removes optimistically from UI while deferring durable storage commit
 *   until Firestore confirms deletion. On cloud failure, restores the exact transaction and
 *   surfaces a visible error.
 * - Session-generation and UID guards ensure account switches, sign-out, or PIN lock never
 *   allow a stale async completion to mutate another user's state.
 */
export function createTransactionDeletionCoordinator(deps: TransactionDeletionCoordinatorDeps) {
  let hasActiveDeleteError = false;
  const pendingDeletes = new Map<
    number,
    { tx: TransactionEntity; uid: string; generation: number }
  >();

  const buildDurableTransactions = (uiTransactions: TransactionEntity[]): TransactionEntity[] => {
    if (pendingDeletes.size === 0) {
      return [...uiTransactions];
    }
    const map = new Map<number, TransactionEntity>();
    for (const tx of uiTransactions) {
      map.set(tx.id, tx);
    }
    for (const entry of pendingDeletes.values()) {
      if (!map.has(entry.tx.id)) {
        map.set(entry.tx.id, entry.tx);
      }
    }
    return Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp);
  };

  const reset = () => {
    pendingDeletes.clear();
    hasActiveDeleteError = false;
  };

  const deleteTransaction = async (transactionId: number): Promise<TransactionDeleteResult> => {
    if (pendingDeletes.has(transactionId)) {
      return { success: false, skipped: true };
    }

    const currentTxs = deps.getCurrentTransactions();
    const target = currentTxs.find((t) => t.id === transactionId);
    if (!target) {
      return { success: false, skipped: true };
    }

    const withoutTarget = currentTxs.filter((t) => t.id !== transactionId);
    const cloudUid = deps.getVerifiedCloudUid();

    // Guest / local-only mode: delete immediately and durably
    if (!cloudUid) {
      deps.recordDeletedTransactionId?.(transactionId);
      deps.applyLocalTransactions(withoutTarget, true);
      if (hasActiveDeleteError) {
        hasActiveDeleteError = false;
        deps.onError(null);
      }
      return { success: true };
    }

    const startGeneration = deps.getSessionGeneration();
    pendingDeletes.set(transactionId, {
      tx: target,
      uid: cloudUid,
      generation: startGeneration
    });

    // Optimistic UI update without committing durable local removal until cloud confirms
    deps.recordDeletedTransactionId?.(transactionId);
    deps.applyLocalTransactions(withoutTarget, false);

    let cloudResult: TransactionDeleteResult;
    try {
      cloudResult = await deps.deleteFromCloud(cloudUid, transactionId);
    } catch {
      cloudResult = {
        success: false,
        error: 'Could not delete this transaction from cloud storage. Your transaction was kept—please retry.'
      };
    }

    const pendingEntry = pendingDeletes.get(transactionId);
    const isStale =
      !pendingEntry ||
      pendingEntry.uid !== cloudUid ||
      pendingEntry.generation !== startGeneration ||
      deps.getSessionGeneration() !== startGeneration ||
      deps.getVerifiedCloudUid() !== cloudUid;

    if (isStale) {
      if (pendingEntry?.generation === startGeneration) {
        pendingDeletes.delete(transactionId);
      }
      return {
        success: cloudResult.success,
        skipped: true,
        error: cloudResult.error,
        code: cloudResult.code
      };
    }

    pendingDeletes.delete(transactionId);

    if (cloudResult.success) {
      const latestTxs = deps.getCurrentTransactions().filter((t) => t.id !== transactionId);
      if (pendingDeletes.size === 0) {
        deps.applyLocalTransactions(latestTxs, true);
      } else {
        deps.applyLocalTransactions(latestTxs, false);
        deps.persistTransactionsOnly?.(buildDurableTransactions(latestTxs));
      }
      if (hasActiveDeleteError) {
        hasActiveDeleteError = false;
        deps.onError(null);
      }
      return { success: true };
    }

    // Cloud deletion failed: restore ONLY this transaction and surface visible error
    deps.unrecordDeletedTransactionId?.(transactionId);
    const latestTxs = deps.getCurrentTransactions();
    const restored = latestTxs.some((t) => t.id === transactionId)
      ? latestTxs
      : [target, ...latestTxs].sort((a, b) => b.timestamp - a.timestamp);

    if (pendingDeletes.size === 0) {
      deps.applyLocalTransactions(restored, true);
    } else {
      deps.applyLocalTransactions(restored, false);
      deps.persistTransactionsOnly?.(buildDurableTransactions(restored));
    }

    hasActiveDeleteError = true;
    deps.onError(
      cloudResult.error ||
        'Could not delete this transaction from cloud storage. Your transaction was kept—please retry.'
    );
    return {
      success: false,
      error: cloudResult.error,
      code: cloudResult.code
    };
  };

  return {
    deleteTransaction,
    isPending: (transactionId: number) => pendingDeletes.has(transactionId),
    reset
  };
}

export const FIRESTORE_DELETE_BATCH_LIMIT = 450;

export type CloudExistenceCheckStatus = 'found' | 'empty' | 'error' | 'unavailable';

export interface CloudExistenceCheckResult {
  status: CloudExistenceCheckStatus;
  exists: boolean;
  error?: string;
  code?: string;
}

export interface CloudStatementExistenceAdapter {
  fetchOneStatementDoc: (
    userId: string
  ) => Promise<Array<Record<string, unknown> | undefined>>;
  isAuthorized?: (userId: string) => boolean;
}

export interface CloudFinancialHistoryExistenceAdapter {
  hasAnyTransactionDoc: (userId: string) => Promise<boolean>;
  hasAnyReflectionDoc: (userId: string) => Promise<boolean>;
  isAuthorized?: (userId: string) => boolean;
}

export interface CloudStatementDeletionResult {
  success: boolean;
  matchedCount: number;
  deletedCount: number;
  failedCount: number;
  partial: boolean;
  deletedIds: number[];
  error?: string;
}

export interface StatementDocCandidate<TRef = DocumentReference> {
  id: string;
  ref: TRef;
  data: Record<string, unknown> | undefined;
}

export interface StatementDeletionAdapter<TRef = DocumentReference> {
  fetchStatementDocs: (userId: string) => Promise<Array<StatementDocCandidate<TRef>>>;
  commitDeleteChunk: (refs: TRef[]) => Promise<void>;
}

/**
 * Check whether the authenticated user has at least one statement transaction stored in Firestore.
 * Distinguishes an actual empty result (`status: 'empty'`) from permission/network errors
 * (`status: 'error'`) and unauthenticated/offline states (`status: 'unavailable'`).
 */
export async function hasCloudStatementTransactions(
  userId: string,
  adapter?: CloudStatementExistenceAdapter
): Promise<CloudExistenceCheckResult> {
  if (!userId) {
    return { status: 'unavailable', exists: false };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) {
      return { status: 'unavailable', exists: false };
    }
  } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
    return { status: 'unavailable', exists: false };
  }

  const path = `users/${userId}/transactions`;
  const activeDb = db;
  const effectiveAdapter: CloudStatementExistenceAdapter = adapter || {
    fetchOneStatementDoc: async (uid: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const txCollection = collection(activeDb, 'users', uid, 'transactions');
      const q = query(txCollection, where('source', '==', 'STATEMENT'), limit(1));
      const snapshot = await getDocs(q);
      const docs: Array<Record<string, unknown> | undefined> = [];
      snapshot.forEach((docSnap) => {
        docs.push(docSnap.data() as Record<string, unknown> | undefined);
      });
      return docs;
    }
  };

  try {
    const docs = await effectiveAdapter.fetchOneStatementDoc(userId);
    const found = docs.some((data) => data?.source === 'STATEMENT');
    return found ? { status: 'found', exists: true } : { status: 'empty', exists: false };
  } catch (error: unknown) {
    handleFirestoreError(error, OperationType.LIST, path);
    const code = (error as { code?: string } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    const isPermissionError =
      code === 'permission-denied' ||
      code === 'unauthenticated' ||
      message.toLowerCase().includes('permission');
    return {
      status: 'error',
      exists: false,
      code,
      error: isPermissionError
        ? 'Could not check synced cloud statement records due to missing permissions.'
        : 'Could not check synced cloud statement records right now.'
    };
  }
}

/**
 * Delete all statement transactions (source === 'STATEMENT') belonging to the authenticated user
 * across their entire Firestore transactions collection using <= 450-operation writeBatch chunks.
 * Verifies every document's source field before deleting and never silently swallows Firestore errors.
 */
export async function deleteStatementTransactionsFromFirestore<TRef = DocumentReference>(
  userId: string,
  adapter?: StatementDeletionAdapter<TRef>
): Promise<CloudStatementDeletionResult> {
  const path = `users/${userId}/transactions`;

  if (!userId) {
    return {
      success: false,
      matchedCount: 0,
      deletedCount: 0,
      failedCount: 0,
      partial: false,
      deletedIds: [],
      error: 'You must be signed in to remove synced statement transactions.'
    };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured) {
      return {
        success: false,
        matchedCount: 0,
        deletedCount: 0,
        failedCount: 0,
        partial: false,
        deletedIds: [],
        error: 'Cloud synchronisation is not available in this environment.'
      };
    }
    if (!auth?.currentUser || auth.currentUser.uid !== userId) {
      return {
        success: false,
        matchedCount: 0,
        deletedCount: 0,
        failedCount: 0,
        partial: false,
        deletedIds: [],
        error: 'Your sign-in session could not be verified. Please sign in again and retry.'
      };
    }
  }

  const activeDb = db;
  const effectiveAdapter: StatementDeletionAdapter<TRef> = adapter || {
    fetchStatementDocs: async (uid: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const txCollection = collection(activeDb, 'users', uid, 'transactions');
      const statementQuery = query(txCollection, where('source', '==', 'STATEMENT'));
      const snapshot = await getDocs(statementQuery);
      const candidates: Array<StatementDocCandidate<TRef>> = [];
      snapshot.forEach((docSnap) => {
        candidates.push({
          id: docSnap.id,
          ref: docSnap.ref as unknown as TRef,
          data: docSnap.data() as Record<string, unknown> | undefined
        });
      });
      return candidates;
    },
    commitDeleteChunk: async (refs: TRef[]) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const batch = writeBatch(activeDb);
      for (const ref of refs) {
        batch.delete(ref as unknown as DocumentReference);
      }
      await batch.commit();
    }
  };

  let rawCandidates: Array<StatementDocCandidate<TRef>>;
  try {
    rawCandidates = await effectiveAdapter.fetchStatementDocs(userId);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return {
      success: false,
      matchedCount: 0,
      deletedCount: 0,
      failedCount: 0,
      partial: false,
      deletedIds: [],
      error:
        'Could not read synced statement transactions from cloud storage. Your local records were kept unchanged—please retry.'
    };
  }

  // Strictly verify each cloud document is actually a STATEMENT record before deleting
  const verifiedDocs = rawCandidates.filter(
    (candidate) => candidate.data && candidate.data.source === 'STATEMENT'
  );

  if (verifiedDocs.length === 0) {
    return {
      success: true,
      matchedCount: 0,
      deletedCount: 0,
      failedCount: 0,
      partial: false,
      deletedIds: []
    };
  }

  let deletedCount = 0;
  const deletedIds: number[] = [];
  const totalMatched = verifiedDocs.length;

  for (let i = 0; i < totalMatched; i += FIRESTORE_DELETE_BATCH_LIMIT) {
    const chunk = verifiedDocs.slice(i, i + FIRESTORE_DELETE_BATCH_LIMIT);
    try {
      await effectiveAdapter.commitDeleteChunk(chunk.map((item) => item.ref));
      deletedCount += chunk.length;
      for (const item of chunk) {
        const numericId = Number(item.data?.id ?? item.id);
        if (Number.isFinite(numericId)) {
          deletedIds.push(numericId);
        }
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
      const remaining = totalMatched - deletedCount;
      const isPartial = deletedCount > 0;
      return {
        success: false,
        matchedCount: totalMatched,
        deletedCount,
        failedCount: remaining,
        partial: isPartial,
        deletedIds,
        error: isPartial
          ? `Deleted ${deletedCount} of ${totalMatched} synced statement transaction${totalMatched === 1 ? '' : 's'} in cloud storage before an error interrupted the batch. ${remaining} could not be deleted yet and your local records were kept—please retry.`
          : 'Could not delete synced statement transactions from cloud storage. Your local records were kept unchanged—please retry.'
      };
    }
  }

  return {
    success: true,
    matchedCount: totalMatched,
    deletedCount,
    failedCount: 0,
    partial: false,
    deletedIds
  };
}

export interface CloudFinancialHistoryDeletionResult {
  success: boolean;
  matchedTransactionsCount: number;
  deletedTransactionsCount: number;
  failedTransactionsCount: number;
  matchedReflectionsCount: number;
  deletedReflectionsCount: number;
  failedReflectionsCount: number;
  partial: boolean;
  deletedTransactionIds: number[];
  error?: string;
}

export interface FinancialHistoryDocCandidate<TRef = DocumentReference> {
  collection: 'transactions' | 'reflections';
  id: string;
  path: string;
  ref: TRef;
  data: Record<string, unknown> | undefined;
}

export interface FinancialHistoryDeletionAdapter<TRef = DocumentReference> {
  fetchFinancialDocs: (
    userId: string
  ) => Promise<{
    transactions: Array<FinancialHistoryDocCandidate<TRef>>;
    reflections: Array<FinancialHistoryDocCandidate<TRef>>;
  }>;
  commitDeleteChunk: (refs: TRef[]) => Promise<void>;
}

/**
 * Check whether the authenticated user has any synced transaction or reflection documents
 * in Firestore. Distinguishes an actual empty result (`status: 'empty'`) from permission,
 * network, or other Firestore errors (`status: 'error'`) and signed-out/unconfigured states
 * (`status: 'unavailable'`).
 */
export async function hasCloudFinancialHistory(
  userId: string,
  adapter?: CloudFinancialHistoryExistenceAdapter
): Promise<CloudExistenceCheckResult> {
  if (!userId) {
    return { status: 'unavailable', exists: false };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) {
      return { status: 'unavailable', exists: false };
    }
  } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
    return { status: 'unavailable', exists: false };
  }

  const txPath = `users/${userId}/transactions`;
  const refPath = `users/${userId}/reflections`;
  const activeDb = db;
  const effectiveAdapter: CloudFinancialHistoryExistenceAdapter = adapter || {
    hasAnyTransactionDoc: async (uid: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const txSnap = await getDocs(query(collection(activeDb, 'users', uid, 'transactions'), limit(1)));
      return !txSnap.empty;
    },
    hasAnyReflectionDoc: async (uid: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const refSnap = await getDocs(query(collection(activeDb, 'users', uid, 'reflections'), limit(1)));
      return !refSnap.empty;
    }
  };

  try {
    const hasTx = await effectiveAdapter.hasAnyTransactionDoc(userId);
    if (hasTx) {
      return { status: 'found', exists: true };
    }
    const hasRef = await effectiveAdapter.hasAnyReflectionDoc(userId);
    return hasRef ? { status: 'found', exists: true } : { status: 'empty', exists: false };
  } catch (error: unknown) {
    handleFirestoreError(error, OperationType.LIST, `${txPath} | ${refPath}`);
    const code = (error as { code?: string } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    const isPermissionError =
      code === 'permission-denied' ||
      code === 'unauthenticated' ||
      message.toLowerCase().includes('permission');
    return {
      status: 'error',
      exists: false,
      code,
      error: isPermissionError
        ? 'Could not check synced cloud financial history due to missing permissions.'
        : 'Could not check synced cloud financial history right now.'
    };
  }
}

/**
 * Delete all financial history records (users/{uid}/transactions and users/{uid}/reflections)
 * belonging to the authenticated user using <= 450-operation writeBatch chunks.
 * Verifies every document belongs to the expected collection and authenticated user,
 * returns separate counts for transactions and reflections, and never swallows errors.
 */
export async function deleteAllFinancialHistoryFromFirestore<TRef = DocumentReference>(
  userId: string,
  adapter?: FinancialHistoryDeletionAdapter<TRef>
): Promise<CloudFinancialHistoryDeletionResult> {
  const basePath = `users/${userId}/transactions & users/${userId}/reflections`;

  if (!userId) {
    return {
      success: false,
      matchedTransactionsCount: 0,
      deletedTransactionsCount: 0,
      failedTransactionsCount: 0,
      matchedReflectionsCount: 0,
      deletedReflectionsCount: 0,
      failedReflectionsCount: 0,
      partial: false,
      deletedTransactionIds: [],
      error: 'You must be signed in to clear synced cloud financial history.'
    };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured) {
      return {
        success: false,
        matchedTransactionsCount: 0,
        deletedTransactionsCount: 0,
        failedTransactionsCount: 0,
        matchedReflectionsCount: 0,
        deletedReflectionsCount: 0,
        failedReflectionsCount: 0,
        partial: false,
        deletedTransactionIds: [],
        error: 'Cloud synchronisation is not available in this environment.'
      };
    }
    if (!auth?.currentUser || auth.currentUser.uid !== userId) {
      return {
        success: false,
        matchedTransactionsCount: 0,
        deletedTransactionsCount: 0,
        failedTransactionsCount: 0,
        matchedReflectionsCount: 0,
        deletedReflectionsCount: 0,
        failedReflectionsCount: 0,
        partial: false,
        deletedTransactionIds: [],
        error: 'Your sign-in session could not be verified. Please sign in again and retry.'
      };
    }
  }

  const activeDb = db;
  const effectiveAdapter: FinancialHistoryDeletionAdapter<TRef> = adapter || {
    fetchFinancialDocs: async (uid: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const [txSnap, refSnap] = await Promise.all([
        getDocs(collection(activeDb, 'users', uid, 'transactions')),
        getDocs(collection(activeDb, 'users', uid, 'reflections'))
      ]);

      const transactions: Array<FinancialHistoryDocCandidate<TRef>> = [];
      txSnap.forEach((docSnap) => {
        transactions.push({
          collection: 'transactions',
          id: docSnap.id,
          path: docSnap.ref.path,
          ref: docSnap.ref as unknown as TRef,
          data: docSnap.data() as Record<string, unknown> | undefined
        });
      });

      const reflections: Array<FinancialHistoryDocCandidate<TRef>> = [];
      refSnap.forEach((docSnap) => {
        reflections.push({
          collection: 'reflections',
          id: docSnap.id,
          path: docSnap.ref.path,
          ref: docSnap.ref as unknown as TRef,
          data: docSnap.data() as Record<string, unknown> | undefined
        });
      });

      return { transactions, reflections };
    },
    commitDeleteChunk: async (refs: TRef[]) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const batch = writeBatch(activeDb);
      for (const ref of refs) {
        batch.delete(ref as unknown as DocumentReference);
      }
      await batch.commit();
    }
  };

  let fetched: {
    transactions: Array<FinancialHistoryDocCandidate<TRef>>;
    reflections: Array<FinancialHistoryDocCandidate<TRef>>;
  };

  try {
    fetched = await effectiveAdapter.fetchFinancialDocs(userId);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, basePath);
    return {
      success: false,
      matchedTransactionsCount: 0,
      deletedTransactionsCount: 0,
      failedTransactionsCount: 0,
      matchedReflectionsCount: 0,
      deletedReflectionsCount: 0,
      failedReflectionsCount: 0,
      partial: false,
      deletedTransactionIds: [],
      error:
        'Could not read your synced financial history from cloud storage. Your local records were kept unchanged—please retry.'
    };
  }

  const expectedTxPrefix = `users/${userId}/transactions/`;
  const expectedRefPrefix = `users/${userId}/reflections/`;

  // Verify every document belongs to the expected collection and authenticated user
  const verifiedTransactions = fetched.transactions.filter(
    (docItem) =>
      docItem.collection === 'transactions' &&
      docItem.path === `${expectedTxPrefix}${docItem.id}` &&
      docItem.data?.userId === userId
  );

  const verifiedReflections = fetched.reflections.filter(
    (docItem) =>
      docItem.collection === 'reflections' &&
      docItem.path === `${expectedRefPrefix}${docItem.id}` &&
      docItem.data?.userId === userId
  );

  const matchedTransactionsCount = verifiedTransactions.length;
  const matchedReflectionsCount = verifiedReflections.length;

  const deleteQueue: Array<FinancialHistoryDocCandidate<TRef>> = [
    ...verifiedTransactions,
    ...verifiedReflections
  ];

  if (deleteQueue.length === 0) {
    return {
      success: true,
      matchedTransactionsCount: 0,
      deletedTransactionsCount: 0,
      failedTransactionsCount: 0,
      matchedReflectionsCount: 0,
      deletedReflectionsCount: 0,
      failedReflectionsCount: 0,
      partial: false,
      deletedTransactionIds: []
    };
  }

  let deletedTransactionsCount = 0;
  let deletedReflectionsCount = 0;
  const deletedTransactionIds: number[] = [];

  for (let i = 0; i < deleteQueue.length; i += FIRESTORE_DELETE_BATCH_LIMIT) {
    const chunk = deleteQueue.slice(i, i + FIRESTORE_DELETE_BATCH_LIMIT);
    try {
      await effectiveAdapter.commitDeleteChunk(chunk.map((item) => item.ref));
      for (const item of chunk) {
        if (item.collection === 'transactions') {
          deletedTransactionsCount += 1;
          const numericId = Number(item.data?.id ?? item.id);
          if (Number.isFinite(numericId)) {
            deletedTransactionIds.push(numericId);
          }
        } else {
          deletedReflectionsCount += 1;
        }
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, basePath);
      const failedTransactionsCount = matchedTransactionsCount - deletedTransactionsCount;
      const failedReflectionsCount = matchedReflectionsCount - deletedReflectionsCount;
      const totalDeleted = deletedTransactionsCount + deletedReflectionsCount;
      const totalRemaining = failedTransactionsCount + failedReflectionsCount;
      const isPartial = totalDeleted > 0;

      return {
        success: false,
        matchedTransactionsCount,
        deletedTransactionsCount,
        failedTransactionsCount,
        matchedReflectionsCount,
        deletedReflectionsCount,
        failedReflectionsCount,
        partial: isPartial,
        deletedTransactionIds,
        error: isPartial
          ? `Deleted ${deletedTransactionsCount} transaction${deletedTransactionsCount === 1 ? '' : 's'} and ${deletedReflectionsCount} reflection${deletedReflectionsCount === 1 ? '' : 's'} from cloud storage before an error interrupted the batch. ${totalRemaining} cloud record${totalRemaining === 1 ? '' : 's'} still remain and your local financial history was kept—please retry.`
          : 'Could not delete your synced financial history from cloud storage. Your local records were kept unchanged—please retry.'
      };
    }
  }

  return {
    success: true,
    matchedTransactionsCount,
    deletedTransactionsCount,
    failedTransactionsCount: 0,
    matchedReflectionsCount,
    deletedReflectionsCount,
    failedReflectionsCount: 0,
    partial: false,
    deletedTransactionIds
  };
}

export interface ReflectionMutationResult {
  success: boolean;
  superseded?: boolean;
  notFound?: boolean;
  error?: string;
}

export interface ReflectionPersistenceAdapter {
  getExistingReflection: (
    userId: string,
    reflectionId: string
  ) => Promise<{
    exists: boolean;
    data?: Record<string, unknown>;
  }>;
  setReflection: (
    userId: string,
    reflectionId: string,
    data: {
      id: string;
      userId: string;
      reflection: ReflectionType;
      updatedAt: number;
    },
    options: { merge: true }
  ) => Promise<void>;
  deleteReflection: (userId: string, reflectionId: string) => Promise<void>;
  isAuthorized?: (userId: string) => boolean;
  nowMs?: () => number;
}

/**
 * Per-reflection operation queue and monotonic sequence counter so rapid
 * repeated toggles (`NEED` -> clear -> `WANT` -> clear) execute in order and
 * stale async operations can never restore a cleared reflection.
 */
const pendingReflectionOps = new Map<string, Promise<void>>();
const latestReflectionOpSeq = new Map<string, number>();

async function enqueueReflectionOperation(
  queueKey: string,
  task: (isSuperseded: () => boolean) => Promise<ReflectionMutationResult>
): Promise<ReflectionMutationResult> {
  const opSeq = (latestReflectionOpSeq.get(queueKey) ?? 0) + 1;
  latestReflectionOpSeq.set(queueKey, opSeq);

  const isSuperseded = () => latestReflectionOpSeq.get(queueKey) !== opSeq;
  const previous = pendingReflectionOps.get(queueKey) ?? Promise.resolve();

  let result: ReflectionMutationResult = {
    success: false,
    error: 'Reflection operation did not complete.'
  };

  const current = previous
    .catch(() => undefined)
    .then(async () => {
      if (isSuperseded()) {
        result = { success: true, superseded: true };
        return;
      }
      result = await task(isSuperseded);
    });

  pendingReflectionOps.set(queueKey, current);

  try {
    await current;
    return result;
  } finally {
    if (pendingReflectionOps.get(queueKey) === current) {
      pendingReflectionOps.delete(queueKey);
    }
  }
}

function createDefaultReflectionAdapter(activeDb: Firestore | null): ReflectionPersistenceAdapter {
  return {
    getExistingReflection: async (uid: string, id: string) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const refRef = doc(activeDb, 'users', uid, 'reflections', id);
      const snap = await getDoc(refRef);
      return {
        exists: snap.exists(),
        data: snap.exists() ? (snap.data() as Record<string, unknown>) : undefined
      };
    },
    setReflection: async (uid, id, data, options) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const refRef = doc(activeDb, 'users', uid, 'reflections', id);
      await setDoc(refRef, data, options);
    },
    deleteReflection: async (uid, id) => {
      if (!activeDb) {
        throw new Error('Firestore is unavailable.');
      }
      const refRef = doc(activeDb, 'users', uid, 'reflections', id);
      await deleteDoc(refRef);
    }
  };
}

/**
 * Save (create or update) an insight reflection in Firestore under
 * `users/{userId}/reflections/{reflectionId}`.
 */
export async function saveReflectionToFirestore(
  userId: string,
  reflectionId: string,
  reflection: ReflectionType,
  adapter?: ReflectionPersistenceAdapter
): Promise<ReflectionMutationResult> {
  if (!userId || !reflectionId) {
    return { success: false, error: 'Missing user or reflection identifier.' };
  }
  if (reflection !== 'NEED' && reflection !== 'WANT') {
    return { success: false, error: 'Invalid reflection value.' };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured) {
      return { success: false, error: 'Cloud synchronization is not available in this environment.' };
    }
    if (!isAuthorizedForUserId(userId)) {
      return { success: false, error: 'You are not authorized to save reflections for this account.' };
    }
  } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
    return { success: false, error: 'You are not authorized to save reflections for this account.' };
  }

  const path = `users/${userId}/reflections/${reflectionId}`;
  const queueKey = `${userId}/${reflectionId}`;

  return enqueueReflectionOperation(queueKey, async (isSuperseded) => {
    if (!adapter) {
      if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) {
        return {
          success: false,
          superseded: isSuperseded(),
          error: 'Your sign-in session could not be verified. Please sign in again and retry.'
        };
      }
    } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
      return {
        success: false,
        superseded: isSuperseded(),
        error: 'You are not authorized to save reflections for this account.'
      };
    }

    const effectiveAdapter = adapter || createDefaultReflectionAdapter(db);
    const updatedAt = effectiveAdapter.nowMs ? effectiveAdapter.nowMs() : Date.now();

    try {
      await effectiveAdapter.setReflection(
        userId,
        reflectionId,
        {
          id: reflectionId,
          userId,
          reflection,
          updatedAt
        },
        { merge: true }
      );
      return { success: true, superseded: isSuperseded() };
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
      return {
        success: false,
        superseded: isSuperseded(),
        error: 'Could not save your reflection to cloud storage. Please retry.'
      };
    }
  });
}

/**
 * Explicitly delete a cleared insight reflection from Firestore under
 * `users/{userId}/reflections/{reflectionId}`, verifying both session UID
 * authorization and stored document ownership before deletion.
 */
export async function deleteReflectionFromFirestore(
  userId: string,
  reflectionId: string,
  adapter?: ReflectionPersistenceAdapter
): Promise<ReflectionMutationResult> {
  if (!userId || !reflectionId) {
    return { success: false, error: 'Missing user or reflection identifier.' };
  }

  if (!adapter) {
    if (!db || !isFirebaseConfigured) {
      return { success: false, error: 'Cloud synchronization is not available in this environment.' };
    }
    if (!isAuthorizedForUserId(userId)) {
      return { success: false, error: 'You are not authorized to clear reflections for this account.' };
    }
  } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
    return { success: false, error: 'You are not authorized to clear reflections for this account.' };
  }

  const path = `users/${userId}/reflections/${reflectionId}`;
  const queueKey = `${userId}/${reflectionId}`;

  return enqueueReflectionOperation(queueKey, async (isSuperseded) => {
    if (!adapter) {
      if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) {
        return {
          success: false,
          superseded: isSuperseded(),
          error: 'Your sign-in session could not be verified. Please sign in again and retry.'
        };
      }
    } else if (adapter.isAuthorized && !adapter.isAuthorized(userId)) {
      return {
        success: false,
        superseded: isSuperseded(),
        error: 'You are not authorized to clear reflections for this account.'
      };
    }

    const effectiveAdapter = adapter || createDefaultReflectionAdapter(db);

    try {
      const existing = await effectiveAdapter.getExistingReflection(userId, reflectionId);
      if (!existing.exists) {
        return { success: true, notFound: true, superseded: isSuperseded() };
      }

      if (
        existing.data &&
        typeof existing.data.userId === 'string' &&
        existing.data.userId !== userId
      ) {
        return {
          success: false,
          superseded: isSuperseded(),
          error: 'Reflection ownership mismatch. Cloud deletion was blocked.'
        };
      }

      await effectiveAdapter.deleteReflection(userId, reflectionId);
      return { success: true, superseded: isSuperseded() };
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, path);
      return {
        success: false,
        superseded: isSuperseded(),
        error: 'Could not clear your reflection from cloud storage. Please retry.'
      };
    }
  });
}

export interface InsightReflectionCoordinatorDeps {
  getVerifiedCloudUid: () => string | null;
  getCurrentReflections: () => Record<string, ReflectionType>;
  applyLocalReflections: (next: Record<string, ReflectionType>, persistToStorage: boolean) => void;
  persistReflectionsOnly?: (next: Record<string, ReflectionType>) => void;
  getCurrentTransactions: () => TransactionEntity[];
  applyLocalTransactions: (next: TransactionEntity[], persistToStorage: boolean) => void;
  saveReflection: (
    userId: string,
    reflectionId: string,
    reflection: ReflectionType
  ) => Promise<ReflectionMutationResult>;
  deleteReflection: (
    userId: string,
    reflectionId: string
  ) => Promise<ReflectionMutationResult>;
  saveTransaction: (userId: string, tx: TransactionEntity) => Promise<void | TransactionSaveResult>;
  onError: (message: string | null) => void;
}

export interface InsightReflectionChangeInput {
  insightId: string;
  relatedTxId?: number;
  reflection?: ReflectionType;
}

/**
 * Coordinates local React/storage state with Firestore insight reflection writes,
 * deletes, and real-time cloud hydration:
 * - Updates UI state immediately for responsive toggling while deferring localStorage
 *   confirmation until Firestore succeeds when signed in.
 * - Rolls back the specific insight (and linked transaction reflection) and reports a
 *   visible error if the cloud write or deletion fails, so failures are never concealed.
 * - Preserves pending local mutations when an authoritative cloud snapshot arrives, while
 *   hydrating new/updated cloud reflections and removing reflections deleted in Firestore.
 * - Tracks per-insight monotonic tokens and resets cleanly on sign-out/lock so stale
 *   async completions or snapshots can never restore a cleared reflection or leak across accounts.
 */
export function createInsightReflectionCoordinator(deps: InsightReflectionCoordinatorDeps) {
  let sessionEpoch = 0;
  let hasActiveReflectionError = false;
  const latestOpToken = new Map<string, number>();
  const pendingMutations = new Map<
    string,
    { opToken: number; desiredValue: ReflectionType | undefined }
  >();
  const confirmedReflectionValue = new Map<string, ReflectionType | undefined>();
  const confirmedTxReflectionValue = new Map<number, ReflectionType | null>();

  const buildDurableReflections = (
    uiState: Record<string, ReflectionType>
  ): Record<string, ReflectionType> => {
    if (pendingMutations.size === 0) {
      return { ...uiState };
    }
    const durable: Record<string, ReflectionType> = { ...uiState };
    for (const insightId of pendingMutations.keys()) {
      const confirmed = confirmedReflectionValue.get(insightId);
      if (confirmed) {
        durable[insightId] = confirmed;
      } else {
        delete durable[insightId];
      }
    }
    return durable;
  };

  const reset = () => {
    sessionEpoch += 1;
    hasActiveReflectionError = false;
    latestOpToken.clear();
    pendingMutations.clear();
    confirmedReflectionValue.clear();
    confirmedTxReflectionValue.clear();
  };

  const applyCloudSnapshot = (
    cloudReflections: Record<string, ReflectionType>,
    snapshotUid: string
  ): boolean => {
    const activeUid = deps.getVerifiedCloudUid();
    if (!snapshotUid || !activeUid || activeUid !== snapshotUid) {
      return false;
    }

    const mergedUi: Record<string, ReflectionType> = { ...cloudReflections };

    // Overlay any in-flight local mutations so an older cloud snapshot never overwrites
    // a newer pending local set or clear, while keeping rollback targets fresh.
    for (const [insightId, pending] of pendingMutations.entries()) {
      confirmedReflectionValue.set(insightId, cloudReflections[insightId]);
      if (pending.desiredValue) {
        mergedUi[insightId] = pending.desiredValue;
      } else {
        delete mergedUi[insightId];
      }
    }

    if (pendingMutations.size === 0) {
      deps.applyLocalReflections(mergedUi, true);
    } else {
      deps.applyLocalReflections(mergedUi, false);
      if (deps.persistReflectionsOnly) {
        deps.persistReflectionsOnly(buildDurableReflections(mergedUi));
      }
    }

    if (hasActiveReflectionError) {
      hasActiveReflectionError = false;
      deps.onError(null);
    }

    return true;
  };

  const handleCloudSubscriptionError = (message: string, snapshotUid: string): void => {
    const activeUid = deps.getVerifiedCloudUid();
    if (!snapshotUid || !activeUid || activeUid !== snapshotUid) {
      return;
    }
    hasActiveReflectionError = true;
    deps.onError(message);
  };

  const applyReflectionChange = async ({
    insightId,
    relatedTxId,
    reflection
  }: InsightReflectionChangeInput): Promise<ReflectionMutationResult> => {
    const cloudUid = deps.getVerifiedCloudUid();
    const currentReflections = deps.getCurrentReflections();

    const nextReflections = { ...currentReflections };
    if (reflection) {
      nextReflections[insightId] = reflection;
    } else {
      delete nextReflections[insightId];
    }

    const updateLinkedTxLocally = (
      targetReflection: ReflectionType | null,
      persistToStorage: boolean
    ): TransactionEntity | undefined => {
      if (relatedTxId === undefined) return undefined;
      const currentTxs = deps.getCurrentTransactions();
      const existing = currentTxs.find((t) => t.id === relatedTxId);
      if (!existing) return undefined;
      const updatedTxs = currentTxs.map((t) =>
        t.id === relatedTxId ? { ...t, reflection: targetReflection } : t
      );
      deps.applyLocalTransactions(updatedTxs, persistToStorage);
      return updatedTxs.find((t) => t.id === relatedTxId);
    };

    // Guest / signed-out local-only mode: persist immediately with no cloud calls
    if (!cloudUid) {
      deps.applyLocalReflections(nextReflections, true);
      updateLinkedTxLocally(reflection ?? null, true);
      return { success: true };
    }

    const captureEpoch = sessionEpoch;
    const opToken = (latestOpToken.get(insightId) ?? 0) + 1;
    latestOpToken.set(insightId, opToken);
    pendingMutations.set(insightId, { opToken, desiredValue: reflection });

    if (!confirmedReflectionValue.has(insightId)) {
      confirmedReflectionValue.set(insightId, currentReflections[insightId]);
    }
    if (relatedTxId !== undefined && !confirmedTxReflectionValue.has(relatedTxId)) {
      const existingTx = deps.getCurrentTransactions().find((t) => t.id === relatedTxId);
      if (existingTx) {
        confirmedTxReflectionValue.set(relatedTxId, existingTx.reflection ?? null);
      }
    }

    // Optimistic in-memory UI update; defer durable localStorage write until cloud confirms
    deps.applyLocalReflections(nextReflections, false);
    updateLinkedTxLocally(reflection ?? null, false);

    const cloudResult = reflection
      ? await deps.saveReflection(cloudUid, insightId, reflection)
      : await deps.deleteReflection(cloudUid, insightId);

    const isStale =
      captureEpoch !== sessionEpoch ||
      latestOpToken.get(insightId) !== opToken ||
      deps.getVerifiedCloudUid() !== cloudUid;

    if (isStale) {
      return { success: cloudResult.success, superseded: true, error: cloudResult.error };
    }

    pendingMutations.delete(insightId);

    if (cloudResult.success) {
      confirmedReflectionValue.delete(insightId);
      if (relatedTxId !== undefined) {
        confirmedTxReflectionValue.delete(relatedTxId);
      }

      // Persist confirmed local reflections to protected storage (without prematurely persisting
      // any other unrelated insight that may still be in flight)
      const latestReflections = { ...deps.getCurrentReflections() };
      if (pendingMutations.size === 0) {
        deps.applyLocalReflections(latestReflections, true);
      } else if (deps.persistReflectionsOnly) {
        deps.persistReflectionsOnly(buildDurableReflections(latestReflections));
      }

      if (hasActiveReflectionError) {
        hasActiveReflectionError = false;
        deps.onError(null);
      }

      // Sync linked transaction reflection (uses deleteField() when reflection is null)
      if (relatedTxId !== undefined) {
        const latestTx = deps.getCurrentTransactions().find((t) => t.id === relatedTxId);
        if (latestTx) {
          deps.applyLocalTransactions([...deps.getCurrentTransactions()], true);
          const txSaveResult = await deps.saveTransaction(cloudUid, latestTx);
          if (txSaveResult && !txSaveResult.success && !txSaveResult.skipped) {
            hasActiveReflectionError = true;
            deps.onError(
              txSaveResult.error ||
                'Could not update the linked transaction in cloud storage. Please retry.'
            );
            return { success: false, error: txSaveResult.error };
          }
          if (txSaveResult && txSaveResult.success && txSaveResult.degraded) {
            hasActiveReflectionError = true;
            deps.onError(
              txSaveResult.warning ||
                'Linked transaction was saved to cloud storage with limited metadata.'
            );
          }
        }
      }

      return { success: true };
    }

    // Cloud save/delete failed: roll back ONLY this insight (and linked tx) to last confirmed value
    const previousConfirmed = confirmedReflectionValue.get(insightId);
    confirmedReflectionValue.delete(insightId);

    const rolledBackReflections = { ...deps.getCurrentReflections() };
    if (previousConfirmed) {
      rolledBackReflections[insightId] = previousConfirmed;
    } else {
      delete rolledBackReflections[insightId];
    }
    if (pendingMutations.size === 0) {
      deps.applyLocalReflections(rolledBackReflections, true);
    } else {
      deps.applyLocalReflections(rolledBackReflections, false);
      if (deps.persistReflectionsOnly) {
        deps.persistReflectionsOnly(buildDurableReflections(rolledBackReflections));
      }
    }

    if (relatedTxId !== undefined && confirmedTxReflectionValue.has(relatedTxId)) {
      const prevTxReflection = confirmedTxReflectionValue.get(relatedTxId) ?? null;
      confirmedTxReflectionValue.delete(relatedTxId);
      updateLinkedTxLocally(prevTxReflection, true);
    }

    hasActiveReflectionError = true;
    deps.onError(
      cloudResult.error ||
        (reflection
          ? 'Could not save your reflection to cloud storage. Your previous state was restored—please retry.'
          : 'Could not clear your reflection from cloud storage. Your previous reflection was kept—please retry.')
    );

    return { success: false, error: cloudResult.error };
  };

  return {
    applyReflectionChange,
    applyCloudSnapshot,
    handleCloudSubscriptionError,
    hasPendingMutation: (insightId: string) => pendingMutations.has(insightId),
    reset
  };
}

export interface GuardedReflectionDoc {
  docId: string;
  data: Record<string, unknown>;
}

export interface GuardedReflectionSubscriptionAdapter {
  subscribe: (
    onNext: (docs: GuardedReflectionDoc[]) => void,
    onError: (error: unknown) => void
  ) => () => void;
  getCurrentUid: () => string | null;
}

/**
 * Guarded realtime insight-reflection subscription that:
 * 1. Verifies the authenticated UID matches `userId` on start and on every snapshot/error callback.
 * 2. Validates each reflection document's ownership (`data.userId === userId`), ID consistency
 *    (`data.id === docId`), reflection enum (`NEED` | `WANT`), and numeric `updatedAt` timestamp.
 * 3. Surfaces listener errors without emitting an empty snapshot, so failures never erase local state.
 * 4. Guarantees clean, idempotent unsubscribe teardown.
 */
export function createGuardedReflectionSubscription(
  userId: string,
  onUpdate: (reflections: Record<string, ReflectionType>) => void,
  onError: ((message: string) => void) | undefined,
  adapter: GuardedReflectionSubscriptionAdapter
): () => void {
  if (!userId || adapter.getCurrentUid() !== userId) {
    return () => {};
  }

  let unsubscribed = false;
  let activeUnsub: (() => void) | null = null;

  const isActiveForUser = () => !unsubscribed && adapter.getCurrentUid() === userId;

  activeUnsub = adapter.subscribe(
    (docs) => {
      if (!isActiveForUser()) return;
      const validated: Record<string, ReflectionType> = {};
      for (const entry of docs) {
        const { docId, data } = entry;
        if (typeof docId !== 'string' || docId.length === 0 || docId.length > 128) {
          continue;
        }
        if (!data || typeof data !== 'object') {
          continue;
        }
        if (data.userId !== userId) {
          continue;
        }
        if (typeof data.id !== 'string' || data.id !== docId) {
          continue;
        }
        if (data.reflection !== 'NEED' && data.reflection !== 'WANT') {
          continue;
        }
        if (
          typeof data.updatedAt !== 'number' ||
          !Number.isFinite(data.updatedAt) ||
          data.updatedAt <= 0
        ) {
          continue;
        }
        validated[docId] = data.reflection;
      }
      onUpdate(validated);
    },
    (error) => {
      if (!isActiveForUser()) return;
      handleFirestoreError(error, OperationType.LIST, `users/${userId}/reflections`);
      onError?.(
        'Could not sync your saved reflections from cloud storage. Your locally stored reflections remain intact.'
      );
    }
  );

  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    if (activeUnsub) {
      const unsub = activeUnsub;
      activeUnsub = null;
      unsub();
    }
  };
}

/**
 * Subscribe to realtime insight reflections in Firestore under `users/{userId}/reflections`.
 */
export function subscribeToUserReflections(
  userId: string,
  onUpdate: (reflections: Record<string, ReflectionType>) => void,
  onError?: (message: string) => void,
  maxLimit: number = 500
): () => void {
  if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) return () => {};
  const activeDb = db;
  const reflectionsCollection = collection(activeDb, 'users', userId, 'reflections');
  const q = query(reflectionsCollection, limit(maxLimit));

  return createGuardedReflectionSubscription(userId, onUpdate, onError, {
    getCurrentUid: () => auth?.currentUser?.uid ?? null,
    subscribe: (onNext, onListenerError) =>
      onSnapshot(
        q,
        (snapshot) => {
          const docs: GuardedReflectionDoc[] = [];
          snapshot.forEach((docSnap) => {
            docs.push({
              docId: docSnap.id,
              data: docSnap.data() as Record<string, unknown>
            });
          });
          onNext(docs);
        },
        onListenerError
      )
  });
}

export interface GuardedTransactionSubscriptionAdapter {
  subscribePrimary: (
    onNext: (docs: Array<Record<string, unknown>>) => void,
    onError: (error: unknown) => void
  ) => () => void;
  subscribeFallback: (
    onNext: (docs: Array<Record<string, unknown>>) => void,
    onError: (error: unknown) => void
  ) => () => void;
  getCurrentUid: () => string | null;
}

function mapFirestoreDocToTransaction(d: Record<string, unknown>): TransactionEntity {
  return {
    id: Number(d.id) || Date.now(),
    amount: Number(d.amount) || 0,
    type: d.type as 'DEBIT' | 'CREDIT',
    category: d.category as TransactionEntity['category'],
    narration: typeof d.narration === 'string' ? d.narration : '',
    bankName: typeof d.bankName === 'string' ? d.bankName : null,
    source: (d.source as TransactionEntity['source']) || 'MANUAL',
    timestamp: Number(d.timestamp) || Date.now(),
    reflection: (d.reflection as ReflectionType) || null,
    deduplicationHash: typeof d.deduplicationHash === 'string' ? d.deduplicationHash : null,
    transactionRef: typeof d.transactionRef === 'string' ? d.transactionRef : null,
    sessionId: typeof d.sessionId === 'string' ? d.sessionId : null,
    accountIdentifier: typeof d.accountIdentifier === 'string' ? d.accountIdentifier : null
  };
}

/**
 * Guarded realtime transaction subscription that:
 * 1. Verifies the authenticated UID matches `userId` on start and on every snapshot/error callback.
 * 2. Tracks the unsubscribe handle of both primary and fallback listeners so teardown never leaks.
 * 3. Refuses to attach a fallback listener on auth/permission errors or after teardown.
 * 4. Surfaces permission-denied and other listener failures via `onError` without emitting an
 *    empty snapshot, so existing transaction state is never erased on error.
 */
export function createGuardedTransactionSubscription(
  userId: string,
  onUpdate: (txs: TransactionEntity[]) => void,
  adapter: GuardedTransactionSubscriptionAdapter,
  onError?: (message: string) => void
): () => void {
  if (!userId || adapter.getCurrentUid() !== userId) {
    return () => {};
  }

  let unsubscribed = false;
  let activeUnsub: (() => void) | null = null;

  const isActiveForUser = () => !unsubscribed && adapter.getCurrentUid() === userId;

  const deliverDocs = (docs: Array<Record<string, unknown>>) => {
    if (!isActiveForUser()) return;
    const items: TransactionEntity[] = [];
    for (const data of docs) {
      if (typeof data.userId === 'string' && data.userId !== userId) {
        continue;
      }
      items.push(mapFirestoreDocToTransaction(data));
    }
    items.sort((a, b) => b.timestamp - a.timestamp);
    onUpdate(items);
  };

  activeUnsub = adapter.subscribePrimary(deliverDocs, (error: unknown) => {
    if (!isActiveForUser()) return;
    const code = (error as { code?: string } | null)?.code || '';
    const message = error instanceof Error ? error.message : String(error);
    const isPermissionError =
      code === 'permission-denied' ||
      code === 'unauthenticated' ||
      message.toLowerCase().includes('permission');

    if (isPermissionError) {
      handleFirestoreError(error, OperationType.LIST, `users/${userId}/transactions`);
      onError?.(
        'Could not sync your transactions from cloud storage due to missing permissions. Your locally stored transactions remain intact.'
      );
      return;
    }

    const previousUnsub = activeUnsub;
    activeUnsub = adapter.subscribeFallback(deliverDocs, (fallbackError: unknown) => {
      if (!isActiveForUser()) return;
      handleFirestoreError(fallbackError, OperationType.LIST, `users/${userId}/transactions`);
      const fbCode = (fallbackError as { code?: string } | null)?.code || '';
      const fbMsg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      const fbIsPermission =
        fbCode === 'permission-denied' ||
        fbCode === 'unauthenticated' ||
        fbMsg.toLowerCase().includes('permission');
      onError?.(
        fbIsPermission
          ? 'Could not sync your transactions from cloud storage due to missing permissions. Your locally stored transactions remain intact.'
          : 'Could not sync your transactions from cloud storage. Your locally stored transactions remain intact.'
      );
    });

    if (previousUnsub) {
      try {
        previousUnsub();
      } catch {
        // Primary listener already terminated with error
      }
    }
  });

  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    if (activeUnsub) {
      const unsub = activeUnsub;
      activeUnsub = null;
      unsub();
    }
  };
}

/**
 * Subscribe to realtime transactions in Firestore with optional error callback and limit.
 */
export function subscribeToUserTransactions(
  userId: string,
  onUpdate: (txs: TransactionEntity[]) => void,
  onError?: (message: string) => void,
  maxLimit: number = 250
): () => void {
  if (!db || !isFirebaseConfigured || !isAuthorizedForUserId(userId)) return () => {};
  const activeDb = db;
  const txCollection = collection(activeDb, 'users', userId, 'transactions');
  const q = query(txCollection, orderBy('timestamp', 'desc'), limit(maxLimit));
  const fallbackQ = query(txCollection, limit(maxLimit));

  return createGuardedTransactionSubscription(
    userId,
    onUpdate,
    {
      getCurrentUid: () => auth?.currentUser?.uid ?? null,
      subscribePrimary: (onNext, onListenerError) =>
        onSnapshot(
          q,
          (snapshot) => {
            const docs: Array<Record<string, unknown>> = [];
            snapshot.forEach((docSnap) => {
              docs.push(docSnap.data() as Record<string, unknown>);
            });
            onNext(docs);
          },
          onListenerError
        ),
      subscribeFallback: (onNext, onListenerError) =>
        onSnapshot(
          fallbackQ,
          (snapshot) => {
            const docs: Array<Record<string, unknown>> = [];
            snapshot.forEach((docSnap) => {
              docs.push(docSnap.data() as Record<string, unknown>);
            });
            onNext(docs);
          },
          onListenerError
        )
    },
    onError
  );
}

/**
 * Auth state listener
 */
export function onAuthUserChanged(callback: (user: User | null) => void): () => void {
  if (!isFirebaseConfigured || !app) {
    callback(null);
    return () => {};
  }
  return onAuthStateChanged(auth, callback);
}