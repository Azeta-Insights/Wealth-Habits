import { TransactionEntity } from '../types';
import { CategoryRule, cleanPatternText, getLearnedRules } from './categoryRules';
import {
  CrossAccountTransferPair,
  findCrossAccountTransferPairs
} from './crossAccountTransferPairing';
import { getCustomCategories } from './customCategories';
import { isSelfTransferNarration } from './smsParser';

const DISMISSED_TRANSFER_SUGGESTIONS_KEY = 'wealth_habits_dismissed_transfer_suggestions';
const DISMISSED_TRANSFER_PAIRS_KEY = 'wealth_habits_dismissed_transfer_pairs';

export interface ConfirmedTransferPairSelection {
  debitTransactionId: number;
  creditTransactionId: number;
}

export function getTransferPairId(debitTransactionId: number, creditTransactionId: number): string {
  return `${debitTransactionId}:${creditTransactionId}`;
}

export function getDismissedTransferSuggestionIds(): number[] {
  try {
    const raw = localStorage.getItem(DISMISSED_TRANSFER_SUGGESTIONS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is number => typeof id === 'number' && Number.isFinite(id));
  } catch {
    return [];
  }
}

export function saveDismissedTransferSuggestionIds(ids: number[]): number[] {
  const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'number' && Number.isFinite(id))));
  try {
    localStorage.setItem(DISMISSED_TRANSFER_SUGGESTIONS_KEY, JSON.stringify(uniqueIds));
  } catch (err) {
    console.warn('Failed to save dismissed transfer suggestion IDs', err);
  }
  return uniqueIds;
}

export function addDismissedTransferSuggestionIds(idsToDismiss: number[]): number[] {
  if (idsToDismiss.length === 0) return getDismissedTransferSuggestionIds();
  const existing = getDismissedTransferSuggestionIds();
  return saveDismissedTransferSuggestionIds([...existing, ...idsToDismiss]);
}

export function getDismissedTransferPairIds(): string[] {
  try {
    const raw = localStorage.getItem(DISMISSED_TRANSFER_PAIRS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveDismissedTransferPairIds(pairIds: string[]): string[] {
  const uniqueIds = Array.from(
    new Set(pairIds.filter((id) => typeof id === 'string' && id.trim().length > 0))
  );
  try {
    localStorage.setItem(DISMISSED_TRANSFER_PAIRS_KEY, JSON.stringify(uniqueIds));
  } catch (err) {
    console.warn('Failed to save dismissed transfer pair IDs', err);
  }
  return uniqueIds;
}

export function addDismissedTransferPairIds(pairIdsToDismiss: string[]): string[] {
  if (pairIdsToDismiss.length === 0) return getDismissedTransferPairIds();
  const existing = getDismissedTransferPairIds();
  return saveDismissedTransferPairIds([...existing, ...pairIdsToDismiss]);
}

function matchUserLearnedRule(narration: string): CategoryRule | null {
  if (!narration || !narration.trim()) return null;
  const lower = narration.toLowerCase();
  const cleaned = cleanPatternText(narration);
  const userRules = getLearnedRules().filter(
    (rule) =>
      Boolean(rule.merchantPattern) &&
      (!rule.id.startsWith('default-') || rule.usageCount > 1)
  );

  const sorted = [...userRules].sort(
    (a, b) => b.merchantPattern.length - a.merchantPattern.length
  );

  for (const rule of sorted) {
    if (
      lower.includes(rule.merchantPattern) ||
      (cleaned && cleaned.includes(rule.merchantPattern))
    ) {
      return rule;
    }
  }

  return null;
}

function isProtectedFromAutoTransferReclassification(
  tx: TransactionEntity,
  customKeys: Set<string>
): boolean {
  if (tx.source === 'MANUAL') return true;
  if (tx.category.startsWith('CUSTOM_') || customKeys.has(tx.category)) return true;

  const matchedUserRule = matchUserLearnedRule(tx.narration);
  if (matchedUserRule && matchedUserRule.category !== 'SELF_TRANSFER') {
    return true;
  }

  return false;
}

export function findReviewableTransferPairs(
  transactions: TransactionEntity[],
  userDisplayName?: string | null,
  dismissedPairIds: string[] = getDismissedTransferPairIds()
): CrossAccountTransferPair[] {
  if (!transactions || transactions.length < 2) return [];

  const dismissedSet = new Set(dismissedPairIds);
  const pairs = findCrossAccountTransferPairs(transactions, userDisplayName);
  return pairs.filter(
    (pair) =>
      !dismissedSet.has(getTransferPairId(pair.debitTransactionId, pair.creditTransactionId))
  );
}

export function findHistoricalTransferCandidates(
  transactions: TransactionEntity[],
  userDisplayName?: string | null,
  dismissedIds: number[] = getDismissedTransferSuggestionIds(),
  excludedTransactionIds: number[] = []
): TransactionEntity[] {
  if (!transactions || transactions.length === 0) return [];

  const dismissedSet = new Set(dismissedIds);
  const excludedSet = new Set(excludedTransactionIds);
  const customKeys = new Set(
    getCustomCategories().flatMap((cat) => [cat.key, cat.id])
  );

  return transactions.filter((tx) => {
    if (tx.category === 'SELF_TRANSFER') return false;
    if (dismissedSet.has(tx.id)) return false;
    if (excludedSet.has(tx.id)) return false;
    if (isProtectedFromAutoTransferReclassification(tx, customKeys)) return false;

    return isSelfTransferNarration(tx.narration, userDisplayName);
  });
}

export function applyHistoricalSelfTransferUpdates(
  transactions: TransactionEntity[],
  selectedIds: number[]
): { updatedTransactions: TransactionEntity[]; changedTransactions: TransactionEntity[] } {
  const selectedSet = new Set(selectedIds);
  const changedTransactions: TransactionEntity[] = [];

  const updatedTransactions = transactions.map((tx) => {
    if (!selectedSet.has(tx.id) || tx.category === 'SELF_TRANSFER') {
      return tx;
    }
    const updated: TransactionEntity = {
      ...tx,
      category: 'SELF_TRANSFER'
    };
    changedTransactions.push(updated);
    return updated;
  });

  return { updatedTransactions, changedTransactions };
}

export function applyCrossAccountPairSelfTransferUpdates(
  transactions: TransactionEntity[],
  selectedPairs: ConfirmedTransferPairSelection[],
  userDisplayName?: string | null
): {
  updatedTransactions: TransactionEntity[];
  changedTransactions: TransactionEntity[];
  appliedPairIds: string[];
  skippedPairIds: string[];
} {
  if (!transactions || transactions.length === 0 || !selectedPairs || selectedPairs.length === 0) {
    return {
      updatedTransactions: transactions,
      changedTransactions: [],
      appliedPairIds: [],
      skippedPairIds: []
    };
  }

  // Re-validate each selected pair against the current transaction state before applying updates
  const currentlyValidPairs = findCrossAccountTransferPairs(transactions, userDisplayName);
  const validPairMap = new Map<string, CrossAccountTransferPair>();
  for (const pair of currentlyValidPairs) {
    validPairMap.set(getTransferPairId(pair.debitTransactionId, pair.creditTransactionId), pair);
  }

  const txMap = new Map<number, TransactionEntity>();
  for (const tx of transactions) {
    txMap.set(tx.id, tx);
  }

  const customKeys = new Set(
    getCustomCategories().flatMap((cat) => [cat.key, cat.id])
  );

  const idsToUpdate = new Set<number>();
  const claimedIds = new Set<number>();
  const appliedPairIds: string[] = [];
  const skippedPairIds: string[] = [];

  for (const selection of selectedPairs) {
    const pairId = getTransferPairId(selection.debitTransactionId, selection.creditTransactionId);
    const validPair = validPairMap.get(pairId);
    if (!validPair) {
      skippedPairIds.push(pairId);
      continue;
    }

    const debitTx = txMap.get(selection.debitTransactionId);
    const creditTx = txMap.get(selection.creditTransactionId);

    if (
      !debitTx ||
      !creditTx ||
      debitTx.type !== 'DEBIT' ||
      creditTx.type !== 'CREDIT' ||
      claimedIds.has(debitTx.id) ||
      claimedIds.has(creditTx.id) ||
      isProtectedFromAutoTransferReclassification(debitTx, customKeys) ||
      isProtectedFromAutoTransferReclassification(creditTx, customKeys) ||
      (debitTx.category === 'SELF_TRANSFER' && creditTx.category === 'SELF_TRANSFER')
    ) {
      skippedPairIds.push(pairId);
      continue;
    }

    claimedIds.add(debitTx.id);
    claimedIds.add(creditTx.id);
    if (debitTx.category !== 'SELF_TRANSFER') {
      idsToUpdate.add(debitTx.id);
    }
    if (creditTx.category !== 'SELF_TRANSFER') {
      idsToUpdate.add(creditTx.id);
    }
    appliedPairIds.push(pairId);
  }

  if (idsToUpdate.size === 0) {
    return {
      updatedTransactions: transactions,
      changedTransactions: [],
      appliedPairIds,
      skippedPairIds
    };
  }

  const changedTransactions: TransactionEntity[] = [];
  const updatedTransactions = transactions.map((tx) => {
    if (!idsToUpdate.has(tx.id) || tx.category === 'SELF_TRANSFER') {
      return tx;
    }
    const updated: TransactionEntity = {
      ...tx,
      category: 'SELF_TRANSFER'
    };
    changedTransactions.push(updated);
    return updated;
  });

  return {
    updatedTransactions,
    changedTransactions,
    appliedPairIds,
    skippedPairIds
  };
}

