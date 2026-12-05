/**
 * Shared client-side validation and deterministic normalization helpers
 * aligned with Wealth Habits Firestore schema constraints.
 *
 * Design principles:
 * - Never silently truncate identity fields (`email`, `photoUrl`) or generated `CUSTOM_*` category IDs.
 * - Never silently replace an invalid transaction `category` with `'OTHER'`.
 * - Reject invalid values with clear, user-facing validation errors before persisting.
 * - Apply deterministic normalization to non-identity `bankName` display metadata without
 *   altering transaction IDs or deduplication hashes.
 */

export const MAX_DISPLAY_NAME_LENGTH = 100;
export const MAX_EMAIL_LENGTH = 200;
export const MAX_PHOTO_URL_LENGTH = 1024;
export const MAX_CATEGORY_LENGTH = 64;
export const MAX_BANK_NAME_LENGTH = 100;
export const CUSTOM_CATEGORY_PREFIX = 'CUSTOM_';
export const MAX_CUSTOM_CATEGORY_RAW_KEY_LENGTH =
  MAX_CATEGORY_LENGTH - CUSTOM_CATEGORY_PREFIX.length;

export type FieldValidationResult<T> =
  | { valid: true; value: T }
  | { valid: false; error: string };

export interface ValidatedUserProfileFields {
  displayName: string;
  email: string;
  photoUrl: string;
}

/**
 * Trim `displayName` and enforce the 1..100 character limit without silent truncation.
 */
export function validateDisplayName(displayName: unknown): FieldValidationResult<string> {
  if (typeof displayName !== 'string') {
    return { valid: false, error: 'Please enter your display name.' };
  }
  const trimmed = displayName.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: 'Display name cannot be empty.' };
  }
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    return {
      valid: false,
      error: `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`
    };
  }
  return { valid: true, value: trimmed };
}

/**
 * Validate `email` against the 1..200 character limit without modifying or silently
 * truncating the user's email identity.
 */
export function validateEmailForProfile(email: unknown): FieldValidationResult<string> {
  if (typeof email !== 'string') {
    return { valid: false, error: 'Please provide a valid email address.' };
  }
  const trimmed = email.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: 'Email address cannot be empty.' };
  }
  if (trimmed.length > MAX_EMAIL_LENGTH) {
    return {
      valid: false,
      error: `Email address must be ${MAX_EMAIL_LENGTH} characters or fewer to sync your account profile.`
    };
  }
  return { valid: true, value: trimmed };
}

/**
 * Validate optional `photoUrl`:
 * - Empty/null/undefined resolves to `''`.
 * - Non-empty values must be valid HTTP(S) URLs of at most 1,024 characters.
 * - Never truncates or stores a malformed URL.
 */
export function validatePhotoUrl(photoUrl: unknown): FieldValidationResult<string> {
  if (photoUrl === null || photoUrl === undefined) {
    return { valid: true, value: '' };
  }
  if (typeof photoUrl !== 'string') {
    return { valid: false, error: 'Profile photo URL must be a valid web link.' };
  }
  const trimmed = photoUrl.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: '' };
  }
  if (trimmed.length > MAX_PHOTO_URL_LENGTH) {
    return {
      valid: false,
      error: `Profile photo URL exceeds the ${MAX_PHOTO_URL_LENGTH.toLocaleString()}-character limit.`
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        valid: false,
        error: 'Profile photo URL must use an HTTP or HTTPS web address.'
      };
    }
  } catch {
    return {
      valid: false,
      error: 'Profile photo URL is not a valid web address.'
    };
  }
  return { valid: true, value: trimmed };
}

/**
 * Validate all mutable/persisted user profile string fields together.
 */
export function validateUserProfileFields(input: {
  displayName: unknown;
  email: unknown;
  photoUrl?: unknown;
}): FieldValidationResult<ValidatedUserProfileFields> {
  const nameResult = validateDisplayName(input.displayName);
  if (!nameResult.valid) {
    return nameResult;
  }

  const emailResult = validateEmailForProfile(input.email);
  if (!emailResult.valid) {
    return emailResult;
  }

  const photoResult = validatePhotoUrl(input.photoUrl);
  if (!photoResult.valid) {
    return photoResult;
  }

  return {
    valid: true,
    value: {
      displayName: nameResult.value,
      email: emailResult.value,
      photoUrl: photoResult.value
    }
  };
}

/**
 * Validate transaction `category`:
 * - Must be a non-empty trimmed string of at most 64 characters.
 * - Never silently falls back to `'OTHER'`.
 */
export function validateTransactionCategory(category: unknown): FieldValidationResult<string> {
  if (typeof category !== 'string') {
    return { valid: false, error: 'Transaction category is required.' };
  }
  const trimmed = category.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: 'Transaction category cannot be empty.' };
  }
  if (trimmed.length > MAX_CATEGORY_LENGTH) {
    return {
      valid: false,
      error: `Transaction category must be ${MAX_CATEGORY_LENGTH} characters or fewer.`
    };
  }
  return { valid: true, value: trimmed };
}

/**
 * Deterministic normalization for optional transaction `bankName` display metadata:
 * 1. Trims leading/trailing whitespace and collapses internal whitespace runs to single spaces.
 * 2. Returns `undefined` for null/undefined/empty/whitespace-only inputs so the optional field
 *    is omitted rather than written as an empty string.
 * 3. If the cleaned label still exceeds 100 characters (for example, verbose bank PDF header text),
 *    deterministically caps it to the first 100 characters (trimmed at the right edge) strictly for
 *    the `bankName` metadata field without mutating transaction IDs or deduplication hashes.
 */
export function normalizeBankNameForPersistence(
  bankName: string | null | undefined
): string | undefined {
  if (typeof bankName !== 'string') {
    return undefined;
  }
  const collapsed = bankName.trim().replace(/\s+/g, ' ');
  if (collapsed.length === 0) {
    return undefined;
  }
  if (collapsed.length <= MAX_BANK_NAME_LENGTH) {
    return collapsed;
  }
  const bounded = collapsed.slice(0, MAX_BANK_NAME_LENGTH).trimEnd();
  return bounded.length > 0 ? bounded : undefined;
}
