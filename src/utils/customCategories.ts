import { TRANSACTION_CATEGORIES } from '../types';
import {
  CUSTOM_CATEGORY_PREFIX,
  MAX_CATEGORY_LENGTH
} from './firestoreValidation';

export interface CustomCategory {
  id: string;
  key: string;
  displayName: string;
  emoji: string;
  keywords: string[];
  createdAt: number;
}

export type CustomCategoryValidationResult =
  | { valid: true; displayName: string; key: string }
  | { valid: false; error: string };

export type AddCustomCategoryResult =
  | { success: true; category: CustomCategory }
  | { success: false; error: string };

const CUSTOM_CATEGORIES_STORAGE_KEY = 'wealth_habits_custom_categories';

export function getCustomCategories(): CustomCategory[] {
  try {
    const raw = localStorage.getItem(CUSTOM_CATEGORIES_STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

export function saveCustomCategories(categories: CustomCategory[]): void {
  try {
    localStorage.setItem(CUSTOM_CATEGORIES_STORAGE_KEY, JSON.stringify(categories));
  } catch (err) {
    console.warn('Failed to persist custom categories', err);
  }
}

/**
 * Deterministically build the `CUSTOM_*` category key without truncation.
 * Returns an empty string if the display name contains no alphanumeric characters.
 */
export function buildCustomCategoryKey(displayName: string): string {
  const rawKey = displayName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

  return rawKey.length > 0 ? `${CUSTOM_CATEGORY_PREFIX}${rawKey}` : '';
}

/**
 * Validate a candidate custom category name against:
 * - non-empty trimmed input containing at least one letter or number
 * - generated `CUSTOM_*` key length <= 64 characters (never silently truncated)
 * - no collision with built-in categories or existing custom categories (key or display name)
 */
export function validateCustomCategoryInput(
  displayName: string,
  existingCategories: CustomCategory[] = []
): CustomCategoryValidationResult {
  if (typeof displayName !== 'string') {
    return { valid: false, error: 'Please enter a category name.' };
  }

  const trimmedName = displayName.trim();
  if (trimmedName.length === 0) {
    return { valid: false, error: 'Please enter a category name.' };
  }

  const key = buildCustomCategoryKey(trimmedName);
  if (key.length === 0) {
    return {
      valid: false,
      error: 'Category name must include at least one letter or number.'
    };
  }

  if (key.length > MAX_CATEGORY_LENGTH) {
    return {
      valid: false,
      error: `Category name is too long for sync storage (generated ID is ${key.length} characters; maximum is ${MAX_CATEGORY_LENGTH}). Please use a shorter name.`
    };
  }

  if (Object.prototype.hasOwnProperty.call(TRANSACTION_CATEGORIES, key)) {
    return {
      valid: false,
      error: 'This category conflicts with a built-in category. Please choose a different name.'
    };
  }

  const collidingByKey = existingCategories.find((c) => c.key === key);
  if (collidingByKey) {
    return {
      valid: false,
      error: `A custom category with the same identifier already exists ("${collidingByKey.displayName}"). Please choose a more distinct name.`
    };
  }

  const collidingByName = existingCategories.find(
    (c) => c.displayName.trim().toLowerCase() === trimmedName.toLowerCase()
  );
  if (collidingByName) {
    return {
      valid: false,
      error: `A custom category named "${collidingByName.displayName}" already exists.`
    };
  }

  return {
    valid: true,
    displayName: trimmedName,
    key
  };
}

export function addCustomCategorySafely(
  displayName: string,
  emoji: string = '🏷️',
  keywords: string[] = []
): AddCustomCategoryResult {
  const existing = getCustomCategories();
  const validation = validateCustomCategoryInput(displayName, existing);
  if (!validation.valid) {
    return { success: false, error: validation.error };
  }

  const cleanKeywords = keywords
    .map((k) => k.toLowerCase().trim())
    .filter((k) => k.length > 0);

  // If keyword list is empty, default to displayName as keyword
  if (cleanKeywords.length === 0) {
    cleanKeywords.push(validation.displayName.toLowerCase());
  }

  const newCat: CustomCategory = {
    id: `cat-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    key: validation.key,
    displayName: validation.displayName,
    emoji: emoji.trim() || '🏷️',
    keywords: Array.from(new Set(cleanKeywords)),
    createdAt: Date.now()
  };

  // Preserve all existing valid categories without overwriting
  const updated = [newCat, ...existing];
  saveCustomCategories(updated);
  return { success: true, category: newCat };
}

export function addCustomCategory(
  displayName: string,
  emoji: string = '🏷️',
  keywords: string[] = []
): CustomCategory {
  const result = addCustomCategorySafely(displayName, emoji, keywords);
  if (!result.success) {
    throw new Error(result.error);
  }
  return result.category;
}

export function removeCustomCategory(idOrKey: string): void {
  const existing = getCustomCategories();
  const updated = existing.filter((c) => c.id !== idOrKey && c.key !== idOrKey);
  saveCustomCategories(updated);
}

/**
 * Priority 2 matching: Check user-created custom categories
 */
export function matchCustomCategory(narration: string): string | null {
  if (!narration || !narration.trim()) return null;
  const lower = narration.toLowerCase();
  const customCats = getCustomCategories();

  for (const cat of customCats) {
    for (const kw of cat.keywords) {
      if (kw && lower.includes(kw)) {
        return cat.key;
      }
    }
  }

  return null;
}

/**
 * Resolves emoji and display name for any category key (preset or custom)
 */
export function getCategoryDisplay(key: string): { displayName: string; emoji: string } {
  // Check standard categories
  const std = (TRANSACTION_CATEGORIES as Record<string, { displayName: string; emoji: string }>)[key];
  if (std) {
    return {
      displayName: std.displayName,
      emoji: std.emoji
    };
  }

  // Check custom categories
  const custom = getCustomCategories().find((c) => c.key === key || c.id === key);
  if (custom) {
    return {
      displayName: custom.displayName,
      emoji: custom.emoji
    };
  }

  // Fallback to OTHER
  return {
    displayName: TRANSACTION_CATEGORIES.OTHER?.displayName || 'Uncategorized',
    emoji: TRANSACTION_CATEGORIES.OTHER?.emoji || '📦'
  };
}
