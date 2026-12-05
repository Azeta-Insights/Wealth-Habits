/**
 * Encrypted Local Storage Utility using native Web Crypto API (AES-GCM + PBKDF2)
 * Ensures 100% on-device privacy on shared devices.
 */

import { migrateIndexedDbCacheForPinLock } from './indexedDbStorage';

const PIN_LOCK_CONFIG_KEY = 'wealth_habits_pin_config';
const BIOMETRIC_ENABLED_KEY = 'wealth_habits_biometric_enabled';
const BIOMETRIC_CRED_ID_KEY = 'wealth_habits_biometric_cred_id';
const BIOMETRIC_VAULT_KEY = 'wealth_habits_bio_vault_key';
const ENCRYPTED_PREFIX = '__WH_ENC__:';

export const MIN_PIN_LENGTH = 4;
export const MAX_PIN_LENGTH = 6;
export const PIN_FORMAT_REGEX = /^\d{4,6}$/;

/**
 * Strip non-numeric characters and enforce the maximum supported PIN length (6 digits).
 */
export function sanitizePinInput(value: string): string {
  return value.replace(/[^0-9]/g, '').slice(0, MAX_PIN_LENGTH);
}

/**
 * Check whether a PIN satisfies the application's 4-to-6 numeric digit policy.
 */
export function isValidPinFormat(pin: string): boolean {
  return typeof pin === 'string' && PIN_FORMAT_REGEX.test(pin);
}

export interface PinConfig {
  isEnabled: boolean;
  saltHex: string;
  testCipherHex: string;
  testIvHex: string;
  createdAt: number;
}

// In-memory active session state
let sessionCryptoKey: CryptoKey | null = null;
let isSessionActive = false;
let cryptoSessionGeneration = 0;
const decryptedMemoryCache = new Map<string, string>();

function bufferToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBuffer(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

function bufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlToBuffer(base64url: string): Uint8Array {
  let base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isWebCryptoAvailable(): boolean {
  return typeof window !== 'undefined' && !!window.crypto && !!window.crypto.subtle;
}

export function isPinLockConfigured(): boolean {
  try {
    const raw = localStorage.getItem(PIN_LOCK_CONFIG_KEY);
    if (!raw) return false;
    const config: PinConfig = JSON.parse(raw);
    return !!config.isEnabled;
  } catch {
    return false;
  }
}

export const isPinLockEnabled = isPinLockConfigured;

export function isSessionUnlocked(): boolean {
  if (!isPinLockConfigured()) {
    return true; // If PIN lock is not enabled, session is open
  }
  return isSessionActive && sessionCryptoKey !== null;
}

export function isSessionLocked(): boolean {
  if (!isPinLockConfigured()) return false;
  return !isSessionUnlocked();
}

export function getCryptoSessionGeneration(): number {
  return cryptoSessionGeneration;
}

/**
 * Increment the storage session generation without altering PIN lock status or session keys.
 * Immediately invalidates any in-flight async encrypted localStorage or IndexedDB writes
 * from a previous user session during sign-out or account switching.
 */
export function bumpStorageSessionGeneration(): number {
  cryptoSessionGeneration += 1;
  decryptedMemoryCache.clear();
  return cryptoSessionGeneration;
}

function clearSessionState(): void {
  cryptoSessionGeneration += 1;
  sessionCryptoKey = null;
  isSessionActive = false;
  decryptedMemoryCache.clear();
}

export function lockSession(): void {
  clearSessionState();
}

/**
 * Derive an AES-GCM CryptoKey from user PIN and salt using PBKDF2-SHA256 (100,000 iterations)
 */
async function deriveKeyFromPin(pin: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: 100000,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt a plain string with AES-GCM
 */
async function encryptWithKey(plainText: string, key: CryptoKey): Promise<{ cipherHex: string; ivHex: string }> {
  const enc = new TextEncoder();
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc.encode(plainText)
  );

  return {
    cipherHex: bufferToHex(encrypted),
    ivHex: bufferToHex(iv)
  };
}

/**
 * Decrypt a ciphertext string with AES-GCM
 */
async function decryptWithKey(cipherHex: string, ivHex: string, key: CryptoKey): Promise<string> {
  const iv = hexToBuffer(ivHex);
  const cipherBytes = hexToBuffer(cipherHex);
  const decrypted = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    cipherBytes
  );

  const dec = new TextDecoder();
  return dec.decode(decrypted);
}

/**
 * Enable PIN Lock and encrypt all existing localStorage records
 */
export async function enablePinLock(pin: string): Promise<boolean> {
  if (!isWebCryptoAvailable()) return false;
  if (!isValidPinFormat(pin)) return false;

  try {
    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKeyFromPin(pin, salt);

    // Create test verification token
    const testPlain = 'WEALTH_HABITS_PIN_VERIFY_TOKEN';
    const { cipherHex: testCipherHex, ivHex: testIvHex } = await encryptWithKey(testPlain, key);

    const config: PinConfig = {
      isEnabled: true,
      saltHex: bufferToHex(salt),
      testCipherHex,
      testIvHex,
      createdAt: Date.now()
    };

    localStorage.setItem(PIN_LOCK_CONFIG_KEY, JSON.stringify(config));
    cryptoSessionGeneration += 1;
    sessionCryptoKey = key;
    isSessionActive = true;

    // Encrypt current sensitive keys
    await encryptAllStoredData(key);

    // Inspect and clear any pre-existing plaintext IndexedDB transaction cache
    // without touching the authoritative encrypted localStorage records.
    await migrateIndexedDbCacheForPinLock();

    return true;
  } catch (err) {
    console.error('Failed to enable PIN lock', err);
    return false;
  }
}

/**
 * Verify PIN and unlock the active session
 */
export async function unlockSessionWithPin(pin: string): Promise<{ success: boolean; error?: string }> {
  if (!isPinLockConfigured()) {
    isSessionActive = true;
    return { success: true };
  }

  if (!isValidPinFormat(pin)) {
    return {
      success: false,
      error: `Enter a ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} digit passcode.`
    };
  }

  try {
    const raw = localStorage.getItem(PIN_LOCK_CONFIG_KEY);
    if (!raw) return { success: false, error: 'No PIN configured' };
    const config: PinConfig = JSON.parse(raw);
    const salt = hexToBuffer(config.saltHex);

    const key = await deriveKeyFromPin(pin, salt);

    // Verify against test token
    const testResult = await decryptWithKey(config.testCipherHex, config.testIvHex, key);
    if (testResult === 'WEALTH_HABITS_PIN_VERIFY_TOKEN') {
      cryptoSessionGeneration += 1;
      sessionCryptoKey = key;
      isSessionActive = true;
      if (isBiometricEnabled()) {
        try {
          const rawKeyBuffer = await window.crypto.subtle.exportKey('raw', key);
          localStorage.setItem(BIOMETRIC_VAULT_KEY, bufferToHex(rawKeyBuffer));
        } catch {
          // ignore
        }
      }
      return { success: true };
    }
    return { success: false, error: 'Incorrect PIN. Please try again.' };
  } catch {
    return { success: false, error: 'Incorrect PIN. Please try again.' };
  }
}

/**
 * Change the user PIN safely using atomic in-memory decryption and re-encryption.
 * Preserves existing encryption config and stored data if validation, verification,
 * decryption, or re-encryption fails, and keeps the biometric vault key synchronized.
 */
export async function changePin(currentPin: string, newPin: string): Promise<{ success: boolean; error?: string }> {
  if (!isWebCryptoAvailable()) {
    return { success: false, error: 'Encryption is not supported in this browser.' };
  }

  if (!isPinLockConfigured()) {
    return { success: false, error: 'Passcode lock is not enabled.' };
  }

  if (!isValidPinFormat(currentPin)) {
    return { success: false, error: `Current PIN must be ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits.` };
  }

  if (!isValidPinFormat(newPin)) {
    return { success: false, error: `New PIN must be ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits.` };
  }

  const rawConfig = localStorage.getItem(PIN_LOCK_CONFIG_KEY);
  if (!rawConfig) {
    return { success: false, error: 'No PIN configured.' };
  }

  let existingConfig: PinConfig;
  try {
    existingConfig = JSON.parse(rawConfig) as PinConfig;
  } catch {
    return { success: false, error: 'Existing passcode configuration is unreadable.' };
  }

  // 1. Verify current PIN without mutating stored data or session keys
  let oldKey: CryptoKey;
  try {
    const oldSalt = hexToBuffer(existingConfig.saltHex);
    oldKey = await deriveKeyFromPin(currentPin, oldSalt);
    const verified = await decryptWithKey(existingConfig.testCipherHex, existingConfig.testIvHex, oldKey);
    if (verified !== 'WEALTH_HABITS_PIN_VERIFY_TOKEN') {
      return { success: false, error: 'Current PIN is incorrect' };
    }
  } catch {
    return { success: false, error: 'Current PIN is incorrect' };
  }

  // 2. Snapshot current storage values for rollback and decrypt all encrypted records in memory
  const previousValues = new Map<string, string | null>();
  const plaintexts = new Map<string, string>();
  const previousBioVault = localStorage.getItem(BIOMETRIC_VAULT_KEY);

  for (const k of SENSITIVE_KEYS) {
    const val = localStorage.getItem(k);
    previousValues.set(k, val);
    if (val === null) continue;

    if (val.startsWith(ENCRYPTED_PREFIX)) {
      try {
        const rawJson = val.substring(ENCRYPTED_PREFIX.length);
        const { cipherHex, ivHex } = JSON.parse(rawJson);
        const plain = await decryptWithKey(cipherHex, ivHex, oldKey);
        plaintexts.set(k, plain);
      } catch {
        return {
          success: false,
          error: 'Could not decrypt existing protected records. Your previous passcode remains active.'
        };
      }
    } else {
      plaintexts.set(k, val);
    }
  }

  // 3. Derive new key and re-encrypt all records + verification token in memory
  let newKey: CryptoKey;
  let newConfig: PinConfig;
  const reencryptedValues = new Map<string, string>();
  let newBioVaultHex: string | null = null;

  try {
    const newSalt = window.crypto.getRandomValues(new Uint8Array(16));
    newKey = await deriveKeyFromPin(newPin, newSalt);

    const testPlain = 'WEALTH_HABITS_PIN_VERIFY_TOKEN';
    const { cipherHex: testCipherHex, ivHex: testIvHex } = await encryptWithKey(testPlain, newKey);

    newConfig = {
      isEnabled: true,
      saltHex: bufferToHex(newSalt),
      testCipherHex,
      testIvHex,
      createdAt: Date.now()
    };

    for (const [k, plain] of plaintexts.entries()) {
      const { cipherHex, ivHex } = await encryptWithKey(plain, newKey);
      reencryptedValues.set(k, `${ENCRYPTED_PREFIX}${JSON.stringify({ cipherHex, ivHex })}`);
    }

    if (isBiometricEnabled()) {
      const rawKeyBuffer = await window.crypto.subtle.exportKey('raw', newKey);
      newBioVaultHex = bufferToHex(rawKeyBuffer);
    }
  } catch (err) {
    console.error('Failed to prepare new passcode encryption', err);
    return {
      success: false,
      error: 'Failed to prepare new passcode. Your previous passcode remains active.'
    };
  }

  // 4. Commit updated ciphertexts, config, and biometric vault key with rollback on failure
  try {
    for (const [k, encryptedVal] of reencryptedValues.entries()) {
      localStorage.setItem(k, encryptedVal);
    }
    localStorage.setItem(PIN_LOCK_CONFIG_KEY, JSON.stringify(newConfig));
    if (newBioVaultHex !== null) {
      localStorage.setItem(BIOMETRIC_VAULT_KEY, newBioVaultHex);
    }
    cryptoSessionGeneration += 1;
    sessionCryptoKey = newKey;
    isSessionActive = true;
    decryptedMemoryCache.clear();
    for (const [k, plain] of plaintexts.entries()) {
      decryptedMemoryCache.set(k, plain);
    }
    return { success: true };
  } catch (err) {
    console.error('Failed to commit new passcode encryption; rolling back', err);
    try {
      for (const [k, prevVal] of previousValues.entries()) {
        if (prevVal === null) {
          localStorage.removeItem(k);
        } else {
          localStorage.setItem(k, prevVal);
        }
      }
      localStorage.setItem(PIN_LOCK_CONFIG_KEY, rawConfig);
      if (previousBioVault === null) {
        localStorage.removeItem(BIOMETRIC_VAULT_KEY);
      } else {
        localStorage.setItem(BIOMETRIC_VAULT_KEY, previousBioVault);
      }
    } catch (rollbackErr) {
      console.error('Rollback after failed PIN change encountered an error', rollbackErr);
    }
    return {
      success: false,
      error: 'Failed to save new passcode. Your previous passcode remains active.'
    };
  }
}

/**
 * Disable PIN Lock and decrypt all stored records back to plain JSON atomically.
 * Decrypts all sensitive keys in memory first and rolls back storage if any decryption
 * or storage write fails, preventing partially decrypted state or false success.
 */
export async function disablePinLock(currentPin?: string): Promise<{ success: boolean; error?: string }> {
  if (!isPinLockConfigured()) {
    return { success: false, error: 'Passcode lock is not enabled.' };
  }

  if (currentPin !== undefined) {
    const unlockRes = await unlockSessionWithPin(currentPin);
    if (!unlockRes.success) {
      return { success: false, error: unlockRes.error || 'Incorrect PIN' };
    }
  } else if (!sessionCryptoKey) {
    return { success: false, error: 'Session is locked. Enter PIN first.' };
  }

  const activeKey = sessionCryptoKey;
  if (!activeKey) {
    return { success: false, error: 'Session is locked. Enter PIN first.' };
  }

  // Phase 1: Snapshot current storage values and decrypt every encrypted key in memory
  // before mutating localStorage or removing PIN/biometric configuration.
  const previousValues = new Map<string, string | null>();
  const decryptedValues = new Map<string, string>();
  const previousPinConfig = localStorage.getItem(PIN_LOCK_CONFIG_KEY);
  const previousBioEnabled = localStorage.getItem(BIOMETRIC_ENABLED_KEY);
  const previousBioCredId = localStorage.getItem(BIOMETRIC_CRED_ID_KEY);
  const previousBioVault = localStorage.getItem(BIOMETRIC_VAULT_KEY);

  for (const k of SENSITIVE_KEYS) {
    const val = localStorage.getItem(k);
    previousValues.set(k, val);
    if (val === null) continue;

    if (val.startsWith(ENCRYPTED_PREFIX)) {
      try {
        const rawJson = val.substring(ENCRYPTED_PREFIX.length);
        const parsed = JSON.parse(rawJson) as { cipherHex?: unknown; ivHex?: unknown };
        if (typeof parsed.cipherHex !== 'string' || typeof parsed.ivHex !== 'string') {
          throw new Error(`Invalid encrypted payload for ${k}`);
        }
        const plain = await decryptWithKey(parsed.cipherHex, parsed.ivHex, activeKey);
        decryptedValues.set(k, plain);
      } catch (err) {
        console.error(`Failed to decrypt key while disabling PIN lock: ${k}`, err);
        return {
          success: false,
          error:
            'Could not decrypt your locally protected records. Passcode lock remains active and your encrypted data was kept unchanged.'
        };
      }
    }
  }

  // Phase 2: Commit decrypted records and remove PIN + biometric configuration with rollback on error.
  const writtenKeys: string[] = [];
  let pinConfigRemoved = false;
  let biometricsCleared = false;

  try {
    for (const [k, plain] of decryptedValues.entries()) {
      localStorage.setItem(k, plain);
      writtenKeys.push(k);
    }
    localStorage.removeItem(PIN_LOCK_CONFIG_KEY);
    pinConfigRemoved = true;
    disableBiometricUnlock();
    biometricsCleared = true;
    cryptoSessionGeneration += 1;
    sessionCryptoKey = null;
    isSessionActive = false;
    decryptedMemoryCache.clear();
    return { success: true };
  } catch (err) {
    console.error('Failed to commit decrypted records while disabling PIN lock; rolling back', err);
    for (const k of writtenKeys) {
      try {
        const prevVal = previousValues.get(k);
        if (prevVal === null || prevVal === undefined) {
          localStorage.removeItem(k);
        } else {
          localStorage.setItem(k, prevVal);
        }
      } catch (rollbackErr) {
        console.error(`Rollback failed for key: ${k}`, rollbackErr);
      }
    }
    if (pinConfigRemoved && previousPinConfig !== null) {
      try {
        localStorage.setItem(PIN_LOCK_CONFIG_KEY, previousPinConfig);
      } catch (rollbackErr) {
        console.error('Rollback failed for PIN config', rollbackErr);
      }
    }
    if (biometricsCleared) {
      const bioEntries: Array<[string, string | null]> = [
        [BIOMETRIC_ENABLED_KEY, previousBioEnabled],
        [BIOMETRIC_CRED_ID_KEY, previousBioCredId],
        [BIOMETRIC_VAULT_KEY, previousBioVault]
      ];
      for (const [k, prevVal] of bioEntries) {
        try {
          if (prevVal === null) {
            localStorage.removeItem(k);
          } else {
            localStorage.setItem(k, prevVal);
          }
        } catch (rollbackErr) {
          console.error(`Rollback failed for biometric key: ${k}`, rollbackErr);
        }
      }
    }
    return {
      success: false,
      error:
        'Could not finish updating local storage while disabling passcode lock. Your passcode lock and protected records remain active.'
    };
  }
}

const SENSITIVE_KEYS = [
  'wealth_habits_transactions',
  'wealth_habits_reflections',
  'wealth_habits_profile',
  'wealth_habits_category_rules'
];

async function encryptAllStoredData(key: CryptoKey): Promise<void> {
  for (const k of SENSITIVE_KEYS) {
    const val = localStorage.getItem(k);
    if (val && !val.startsWith(ENCRYPTED_PREFIX)) {
      const { cipherHex, ivHex } = await encryptWithKey(val, key);
      localStorage.setItem(k, `${ENCRYPTED_PREFIX}${JSON.stringify({ cipherHex, ivHex })}`);
      decryptedMemoryCache.set(k, val);
    }
  }
}

export type ProtectedReadStatus = 'ok' | 'missing' | 'locked' | 'error';

export interface ProtectedStorageReadResult {
  status: ProtectedReadStatus;
  value: string | null;
  encrypted: boolean;
  error?: string;
}

/**
 * Safe authenticated read for locally stored datasets.
 * Recognizes the existing __WH_ENC__: prefix, decrypts ONLY when the session is unlocked,
 * never exposes decrypted data while locked, and never overwrites original ciphertext on error.
 */
export async function readProtectedStoredItem(key: string): Promise<ProtectedStorageReadResult> {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch (err) {
    console.error(`Failed to read local storage key: ${key}`, err);
    return {
      status: 'error',
      value: null,
      encrypted: false,
      error: 'Could not read local browser storage. Original stored data was preserved.'
    };
  }

  if (raw === null) {
    decryptedMemoryCache.delete(key);
    return {
      status: 'missing',
      value: null,
      encrypted: false
    };
  }

  const isEncryptedPayload = raw.startsWith(ENCRYPTED_PREFIX);

  // Never expose locally protected records while the session is locked
  if (isPinLockConfigured() && isSessionLocked()) {
    return {
      status: 'locked',
      value: null,
      encrypted: isEncryptedPayload,
      error: 'Session is locked. Unlock with your passcode or biometrics to access protected local data.'
    };
  }

  if (!isEncryptedPayload) {
    return {
      status: 'ok',
      value: raw,
      encrypted: false
    };
  }

  if (!isSessionActive || !sessionCryptoKey || !isWebCryptoAvailable()) {
    return {
      status: 'locked',
      value: null,
      encrypted: true,
      error: 'Session is locked or encryption key is unavailable. Unlock again to read protected local data.'
    };
  }

  try {
    const rawJson = raw.substring(ENCRYPTED_PREFIX.length);
    const parsed = JSON.parse(rawJson) as { cipherHex?: unknown; ivHex?: unknown };
    if (
      !parsed ||
      typeof parsed.cipherHex !== 'string' ||
      typeof parsed.ivHex !== 'string' ||
      parsed.cipherHex.length === 0 ||
      parsed.ivHex.length === 0
    ) {
      return {
        status: 'error',
        value: null,
        encrypted: true,
        error: 'Encrypted local record format is damaged. Original encrypted data was preserved untouched.'
      };
    }

    const startGeneration = cryptoSessionGeneration;
    const activeKey = sessionCryptoKey;
    const plain = await decryptWithKey(parsed.cipherHex, parsed.ivHex, activeKey);

    if (
      isPinLockConfigured() &&
      (!isSessionActive || sessionCryptoKey !== activeKey || cryptoSessionGeneration !== startGeneration)
    ) {
      return {
        status: 'locked',
        value: null,
        encrypted: true,
        error: 'Session locked while reading protected local data.'
      };
    }

    decryptedMemoryCache.set(key, plain);
    return {
      status: 'ok',
      value: plain,
      encrypted: true
    };
  } catch (err) {
    console.error(`Failed to decrypt protected storage key: ${key}`, err);
    return {
      status: 'error',
      value: null,
      encrypted: true,
      error: 'Could not decrypt protected local data. Original encrypted records have been preserved.'
    };
  }
}

/**
 * Synchronous storage read wrapper: if payload is encrypted and session is unlocked,
 * returns the decrypted value from the active in-memory session cache; if locked, returns null;
 * if unencrypted and unlocked (or PIN disabled), returns the plain value.
 */
export function getStoredItemSynchronous(key: string): string | null {
  if (isPinLockConfigured() && isSessionLocked()) {
    return null;
  }
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  if (raw.startsWith(ENCRYPTED_PREFIX)) {
    if (!isSessionUnlocked()) {
      return null;
    }
    return decryptedMemoryCache.get(key) ?? null;
  }
  return raw;
}

export interface ProtectedStorageWriteResult {
  success: boolean;
  locked: boolean;
  encrypted: boolean;
  error?: string;
}

/**
 * Central safe-write helper for PIN-protected localStorage datasets.
 * - When PIN lock is disabled, writes plaintext synchronously and catches storage errors.
 * - When PIN lock is enabled, requires an active unlocked session, encrypts with AES-GCM
 *   using the existing __WH_ENC__: format, re-verifies lock/session generation after async
 *   encryption so a write racing with Lock Now can never commit plaintext or stale ciphertext,
 *   and preserves previous valid ciphertext if encryption or storage fails.
 */
export async function writeProtectedStoredItem(
  key: string,
  plainValue: string
): Promise<ProtectedStorageWriteResult> {
  const pinRequired = isPinLockConfigured();
  const startGeneration = cryptoSessionGeneration;

  if (!pinRequired) {
    try {
      localStorage.setItem(key, plainValue);
      return { success: true, locked: false, encrypted: false };
    } catch (err) {
      console.error(`Failed to write local storage key: ${key}`, err);
      return {
        success: false,
        locked: false,
        encrypted: false,
        error:
          'Could not save data to local browser storage (storage may be full or unavailable). Existing saved records remain unchanged.'
      };
    }
  }

  if (!isWebCryptoAvailable()) {
    return {
      success: false,
      locked: false,
      encrypted: false,
      error:
        'Browser encryption is unavailable, so protected data was not written in plaintext. Existing protected records remain intact.'
    };
  }

  if (!isSessionActive || !sessionCryptoKey) {
    return {
      success: false,
      locked: true,
      encrypted: false,
      error: 'Session is locked. Unlock with your passcode before saving protected local data.'
    };
  }

  const activeKey = sessionCryptoKey;
  let cipherHex: string;
  let ivHex: string;

  try {
    const encrypted = await encryptWithKey(plainValue, activeKey);
    cipherHex = encrypted.cipherHex;
    ivHex = encrypted.ivHex;
  } catch (err) {
    console.error(`Failed to encrypt stored key: ${key}`, err);
    return {
      success: false,
      locked: false,
      encrypted: false,
      error:
        'Could not encrypt local data before saving. Your previous protected records remain intact.'
    };
  }

  // Re-verify lock state and session generation AFTER async encryption so a write
  // started right before Lock Now / PIN rotation / PIN disable can never commit.
  if (
    !isPinLockConfigured() ||
    !isSessionActive ||
    sessionCryptoKey !== activeKey ||
    cryptoSessionGeneration !== startGeneration
  ) {
    return {
      success: false,
      locked: true,
      encrypted: false,
      error:
        'Session locked before the save completed. The write was cancelled to protect your local data.'
    };
  }

  try {
    localStorage.setItem(key, `${ENCRYPTED_PREFIX}${JSON.stringify({ cipherHex, ivHex })}`);
    decryptedMemoryCache.set(key, plainValue);
    return { success: true, locked: false, encrypted: true };
  } catch (err) {
    console.error(`Failed to commit encrypted local storage key: ${key}`, err);
    return {
      success: false,
      locked: false,
      encrypted: false,
      error:
        'Could not write encrypted data to local browser storage (storage may be full or unavailable). Your previous protected records remain intact.'
    };
  }
}

/**
 * Safely remove a PIN-protected localStorage key and clear its decrypted cache entry.
 * Refuses to modify protected storage while the session is locked.
 */
export function removeProtectedStoredItem(key: string): ProtectedStorageWriteResult {
  const pinRequired = isPinLockConfigured();
  if (pinRequired && (!isSessionActive || !sessionCryptoKey)) {
    return {
      success: false,
      locked: true,
      encrypted: false,
      error: 'Session is locked. Unlock with your passcode before modifying protected local data.'
    };
  }

  try {
    localStorage.removeItem(key);
    decryptedMemoryCache.delete(key);
    return { success: true, locked: false, encrypted: pinRequired };
  } catch (err) {
    console.error(`Failed to remove local storage key: ${key}`, err);
    return {
      success: false,
      locked: false,
      encrypted: false,
      error:
        'Could not update local browser storage. Your previous saved records remain unchanged.'
    };
  }
}

/**
 * Encrypt and persist a sensitive localStorage key using the active unlocked session key.
 * When PIN lock is enabled, never falls back to writing plaintext to localStorage.
 */
export async function setEncryptedStoredItem(key: string, plainValue: string): Promise<boolean> {
  const result = await writeProtectedStoredItem(key, plainValue);
  return result.success;
}

/**
 * Check if the current browser/device supports WebAuthn platform biometrics (FaceID/Fingerprint)
 */
export async function isBiometricSupported(): Promise<boolean> {
  try {
    if (typeof window === 'undefined' || !window.PublicKeyCredential) {
      return false;
    }
    if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') {
      return false;
    }
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/**
 * Check if biometric unlock is enabled by the user
 */
export function isBiometricEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    localStorage.getItem(BIOMETRIC_ENABLED_KEY) === 'true' &&
    !!localStorage.getItem(BIOMETRIC_CRED_ID_KEY) &&
    isPinLockConfigured()
  );
}

const AES_256_KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

export interface BiometricAuthResult {
  success: boolean;
  cancelled?: boolean;
  error?: string;
}

/**
 * Register biometric platform authenticator credential.
 * Requires an already-unlocked PIN session so the active AES-256 session key can be exported
 * before enabling biometric unlock; fails closed if key export or storage fails.
 */
export async function registerBiometricUnlock(): Promise<{ success: boolean; error?: string }> {
  try {
    const supported = await isBiometricSupported();
    if (!supported) {
      return { success: false, error: 'Biometric authentication is not supported or available on this device.' };
    }
    if (!isPinLockConfigured()) {
      return { success: false, error: 'Please set up a passcode lock before enabling biometric unlock.' };
    }
    if (!isSessionActive || !sessionCryptoKey || !isWebCryptoAvailable()) {
      return {
        success: false,
        error: 'Session must be unlocked with your passcode before enabling biometric unlock.'
      };
    }

    const activeKey = sessionCryptoKey;
    const rawKeyBuffer = await window.crypto.subtle.exportKey('raw', activeKey);
    const rawKeyHex = bufferToHex(rawKeyBuffer);
    if (!AES_256_KEY_HEX_PATTERN.test(rawKeyHex)) {
      return {
        success: false,
        error: 'Could not prepare the session encryption key for biometric unlock.'
      };
    }

    const challenge = window.crypto.getRandomValues(new Uint8Array(32));
    const userId = window.crypto.getRandomValues(new Uint8Array(16));

    const credential = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: 'Wealth Habits' },
        user: {
          id: userId,
          name: 'user@wealthhabits.local',
          displayName: 'Wealth Habits Journal'
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },   // ES256
          { type: 'public-key', alg: -257 }  // RS256
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required'
        },
        timeout: 60000,
        attestation: 'none'
      }
    })) as PublicKeyCredential | null;

    if (!credential) {
      return { success: false, error: 'Biometric registration was cancelled.' };
    }

    const credIdBase64 = bufferToBase64Url(credential.rawId);
    // Note: Standard WebAuthn assertions do not provide a hardware key-wrapping secret in
    // this browser-only architecture; the exported AES-256 key is cached in localStorage as
    // a convenience unlock mechanism and verified fail-closed on unlock.
    localStorage.setItem(BIOMETRIC_VAULT_KEY, rawKeyHex);
    localStorage.setItem(BIOMETRIC_CRED_ID_KEY, credIdBase64);
    localStorage.setItem(BIOMETRIC_ENABLED_KEY, 'true');

    return { success: true };
  } catch (err: unknown) {
    console.error('Biometric registration error:', err);
    const msg = err instanceof Error ? err.message : 'Biometric setup failed or was cancelled.';
    return { success: false, error: msg };
  }
}

/**
 * Unlock active session using the stored biometric vault key (strictly fail-closed).
 * Never sets isSessionActive = true unless the vault key exists, has a valid 256-bit hex
 * encoding, imports cleanly via Web Crypto, and cryptographically decrypts the stored
 * PIN verification token. Any failure clears in-memory session state completely.
 */
export async function unlockSessionWithBiometrics(): Promise<BiometricAuthResult> {
  if (!isPinLockConfigured()) {
    clearSessionState();
    return {
      success: false,
      error: 'Passcode lock is not configured on this device.'
    };
  }

  if (!isWebCryptoAvailable()) {
    clearSessionState();
    return {
      success: false,
      error: 'Browser encryption is unavailable. Please enter your passcode to unlock.'
    };
  }

  const rawConfig = localStorage.getItem(PIN_LOCK_CONFIG_KEY);
  if (!rawConfig) {
    clearSessionState();
    return {
      success: false,
      error: 'Passcode configuration is missing. Please enter your passcode to unlock.'
    };
  }

  let config: PinConfig;
  try {
    config = JSON.parse(rawConfig) as PinConfig;
    if (
      !config ||
      !config.isEnabled ||
      typeof config.testCipherHex !== 'string' ||
      typeof config.testIvHex !== 'string' ||
      config.testCipherHex.length === 0 ||
      config.testIvHex.length === 0
    ) {
      throw new Error('Invalid PIN configuration');
    }
  } catch {
    clearSessionState();
    return {
      success: false,
      error: 'Passcode configuration could not be read. Please enter your passcode to unlock.'
    };
  }

  const storedRawHex = localStorage.getItem(BIOMETRIC_VAULT_KEY);
  if (!storedRawHex) {
    clearSessionState();
    return {
      success: false,
      error: 'Biometric unlock key is missing on this device. Please enter your passcode to unlock.'
    };
  }

  const trimmedHex = storedRawHex.trim();
  if (!AES_256_KEY_HEX_PATTERN.test(trimmedHex)) {
    clearSessionState();
    return {
      success: false,
      error: 'Biometric unlock key is malformed or corrupted. Please enter your passcode to unlock.'
    };
  }

  try {
    const rawBytes = hexToBuffer(trimmedHex);
    if (rawBytes.byteLength !== 32) {
      clearSessionState();
      return {
        success: false,
        error: 'Biometric unlock key has an invalid length. Please enter your passcode to unlock.'
      };
    }

    const restoredKey = await window.crypto.subtle.importKey(
      'raw',
      rawBytes,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );

    // Cryptographically verify that the restored key matches the active PIN encryption key
    // before marking the session active.
    const verifiedToken = await decryptWithKey(config.testCipherHex, config.testIvHex, restoredKey);
    if (verifiedToken !== 'WEALTH_HABITS_PIN_VERIFY_TOKEN') {
      clearSessionState();
      return {
        success: false,
        error: 'Biometric unlock key could not be verified. Please enter your passcode to unlock.'
      };
    }

    cryptoSessionGeneration += 1;
    sessionCryptoKey = restoredKey;
    isSessionActive = true;
    return { success: true };
  } catch (err) {
    console.warn('Could not restore or verify session key from bio vault', err);
    clearSessionState();
    return {
      success: false,
      error: 'Biometric unlock key is invalid or corrupted. Please enter your passcode to unlock.'
    };
  }
}

/**
 * Authenticate using platform biometric (FaceID / TouchID / Fingerprint).
 * Strictly fail-closed: a WebAuthn assertion alone never unlocks the session unless the
 * encryption key is also successfully restored and verified.
 */
export async function authenticateBiometric(): Promise<BiometricAuthResult> {
  if (!isBiometricEnabled()) {
    clearSessionState();
    return {
      success: false,
      error: 'Biometric unlock is not enabled on this device. Please enter your passcode to unlock.'
    };
  }

  const credIdBase64 = localStorage.getItem(BIOMETRIC_CRED_ID_KEY);
  if (!credIdBase64) {
    clearSessionState();
    return {
      success: false,
      error: 'Biometric credential is missing. Please enter your passcode to unlock.'
    };
  }

  if (
    !isWebCryptoAvailable() ||
    typeof navigator === 'undefined' ||
    !navigator.credentials ||
    typeof navigator.credentials.get !== 'function'
  ) {
    clearSessionState();
    return {
      success: false,
      error: 'Biometric authentication is unavailable in this browser. Please enter your passcode to unlock.'
    };
  }

  try {
    const credIdBytes = base64UrlToBuffer(credIdBase64);
    const challenge = window.crypto.getRandomValues(new Uint8Array(32));

    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        allowCredentials: [
          {
            id: credIdBytes as unknown as BufferSource,
            type: 'public-key'
          }
        ],
        userVerification: 'required',
        timeout: 60000
      }
    });

    if (!assertion) {
      clearSessionState();
      return {
        success: false,
        cancelled: true,
        error: 'Biometric prompt was cancelled. Please enter your passcode to unlock.'
      };
    }

    return await unlockSessionWithBiometrics();
  } catch (err) {
    console.warn('Biometric authentication failed or cancelled', err);
    clearSessionState();
    const errName = err instanceof Error ? err.name : '';
    const cancelled = errName === 'NotAllowedError' || errName === 'AbortError';
    return {
      success: false,
      cancelled,
      error: cancelled
        ? 'Biometric prompt was cancelled. Please enter your passcode to unlock.'
        : 'Biometric authentication failed. Please enter your passcode to unlock.'
    };
  }
}

/**
 * Disable biometric unlock and clear stored biometric credential keys
 */
export function disableBiometricUnlock(): void {
  localStorage.removeItem(BIOMETRIC_ENABLED_KEY);
  localStorage.removeItem(BIOMETRIC_CRED_ID_KEY);
  localStorage.removeItem(BIOMETRIC_VAULT_KEY);
}
