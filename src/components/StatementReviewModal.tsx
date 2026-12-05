import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  CheckCircle2,
  FileSpreadsheet,
  SkipForward,
  AlertTriangle,
  Check
} from 'lucide-react';
import {
  CategoryKey,
  PRIMARY_CATEGORY_KEYS,
  StatementParseResult,
  TRANSACTION_CATEGORIES,
  TransactionEntity
} from '../types';
import { formatNaira } from '../utils/insightEngine';
import { learnCategoryRule } from '../utils/categoryRules';
import { getCustomCategories, getCategoryDisplay } from '../utils/customCategories';
import { evaluateDuplicateCandidates } from '../utils/duplicateDetection';
import { validateTransactionCategory } from '../utils/firestoreValidation';

interface ReviewItemEntry {
  rowId: number;
  tx: Omit<TransactionEntity, 'id'>;
}

interface StatementReviewModalProps {
  result: StatementParseResult | null;
  isOpen: boolean;
  existingTransactions?: TransactionEntity[];
  currentIndex?: number;
  totalCount?: number;
  onSkip: () => void;
  onConfirm: (transactions: Array<Omit<TransactionEntity, 'id'>>) => void;
}

function toReviewEntries(result: StatementParseResult | null): ReviewItemEntry[] {
  if (!result) return [];
  return result.transactions.map((tx, idx) => ({
    rowId: idx,
    tx: { ...tx }
  }));
}

export const StatementReviewModal: React.FC<StatementReviewModalProps> = ({
  result,
  isOpen,
  existingTransactions = [],
  currentIndex = 1,
  totalCount = 1,
  onSkip,
  onConfirm
}) => {
  const [trackedResult, setTrackedResult] = useState<StatementParseResult | null>(result);
  const [items, setItems] = useState<ReviewItemEntry[]>(() =>
    isOpen && result ? toReviewEntries(result) : []
  );

  // Immediately reset review items when a new statement result arrives to avoid stale data
  if (result !== trackedResult) {
    setTrackedResult(result);
    setItems(isOpen && result ? toReviewEntries(result) : []);
  }

  useEffect(() => {
    if (isOpen && result) {
      setItems(toReviewEntries(result));
    } else {
      setItems([]);
    }
  }, [isOpen, result]);

  // Evaluate duplicates live against the current ledger (including earlier statements saved in this session)
  const assessments = useMemo(() => {
    if (!isOpen || items.length === 0) return [];
    return evaluateDuplicateCandidates(
      items.map((entry) => entry.tx),
      existingTransactions
    );
  }, [isOpen, items, existingTransactions]);

  if (!isOpen || !result) return null;

  const customCategories = getCustomCategories();
  const safeTotal = Math.max(totalCount, 1);
  const safeIndex = Math.min(Math.max(currentIndex, 1), safeTotal);
  const hasNext = safeIndex < safeTotal;

  const handleUpdateCategory = (rowId: number, newCategory: CategoryKey) => {
    const categoryCheck = validateTransactionCategory(newCategory);
    if (!categoryCheck.valid) return;

    const validatedCategory = categoryCheck.value as CategoryKey;
    const target = items.find((entry) => entry.rowId === rowId)?.tx;
    if (target?.narration && target.narration.trim().length >= 3) {
      learnCategoryRule(target.narration, validatedCategory);
    }

    setItems((prev) =>
      prev.map((entry) =>
        entry.rowId === rowId ? { ...entry, tx: { ...entry.tx, category: validatedCategory } } : entry
      )
    );
  };

  const handleRemoveItem = (rowId: number) => {
    setItems((prev) => prev.filter((entry) => entry.rowId !== rowId));
  };

  const handleRemoveAllPossibleDuplicates = () => {
    const possibleRowIds = new Set<number>();
    items.forEach((entry, idx) => {
      if (assessments[idx]?.confidence === 'possible') {
        possibleRowIds.add(entry.rowId);
      }
    });
    if (possibleRowIds.size === 0) return;
    setItems((prev) => prev.filter((entry) => !possibleRowIds.has(entry.rowId)));
  };

  let confirmedCount = 0;
  let possibleCount = 0;
  const saveableTransactions: Array<Omit<TransactionEntity, 'id'>> = [];

  items.forEach((entry, idx) => {
    const confidence = assessments[idx]?.confidence || 'none';
    if (confidence === 'confirmed') {
      confirmedCount++;
    } else {
      if (confidence === 'possible') possibleCount++;
      saveableTransactions.push(entry.tx);
    }
  });

  const computedDebits = saveableTransactions
    .filter((t) => t.type === 'DEBIT' && t.category !== 'SELF_TRANSFER')
    .reduce((sum, t) => sum + t.amount, 0);
  const computedCredits = saveableTransactions
    .filter((t) => t.type === 'CREDIT' && t.category !== 'SELF_TRANSFER')
    .reduce((sum, t) => sum + t.amount, 0);

  const confirmLabel =
    saveableTransactions.length === 0 && confirmedCount > 0
      ? 'All Already Imported'
      : hasNext
        ? `Save & Next (${saveableTransactions.length})`
        : safeTotal > 1
          ? `Save & Finish (${saveableTransactions.length})`
          : `Save to Journal (${saveableTransactions.length})`;

  const skipLabel =
    saveableTransactions.length === 0 && confirmedCount > 0
      ? hasNext
        ? 'Next Statement'
        : 'Done'
      : 'Skip Statement';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm animate-fadeIn">
      <div className="bg-white rounded-3xl max-w-4xl w-full p-6 sm:p-8 shadow-xl border border-[#E8E2D9] max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-start justify-between pb-4 border-b border-[#E8E2D9]">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-2xl bg-[#E4ECE4] text-[#3D5A45] flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-editorial text-xl font-bold text-[#233227]">
                  Review Statement Expenses
                </h3>
                <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#E4ECE4] text-[#233227] border border-[#CCE3D1]">
                  Statement {safeIndex} of {safeTotal}
                </span>
              </div>
              <p className="text-xs text-[#759A7E] mt-0.5">
                {result.fileName} • {result.bankName}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onSkip}
            aria-label="Skip statement"
            title="Skip this statement"
            className="p-2 rounded-full text-[#6B7268] hover:bg-[#F4F7F4] transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Summary Pill Bar */}
        <div className="grid grid-cols-3 gap-3 my-4">
          <div className="bg-[#FAF7F2] p-3 rounded-xl border border-[#EFE9DE]">
            <p className="text-[10px] uppercase font-bold text-[#8A9588]">
              {confirmedCount > 0 ? 'Ready to Save' : 'Total Extracted'}
            </p>
            <p className="text-sm font-bold text-[#233227]">
              {saveableTransactions.length} item{saveableTransactions.length === 1 ? '' : 's'}
            </p>
            {confirmedCount > 0 && (
              <p className="text-[10px] text-[#759A7E] mt-0.5">
                {confirmedCount} already imported
              </p>
            )}
          </div>
          <div className="bg-[#FAF7F2] p-3 rounded-xl border border-[#EFE9DE]">
            <p className="text-[10px] uppercase font-bold text-[#8A9588]">Total Debits</p>
            <p className="text-sm font-bold text-[#233227]">{formatNaira(computedDebits)}</p>
          </div>
          <div className="bg-[#FAF7F2] p-3 rounded-xl border border-[#EFE9DE]">
            <p className="text-[10px] uppercase font-bold text-[#8A9588]">Total Credits</p>
            <p className="text-sm font-bold text-[#20603D]">{formatNaira(computedCredits)}</p>
          </div>
        </div>

        {/* Concise Duplicate Protection Summary Bar (shown only when matches exist) */}
        {(confirmedCount > 0 || possibleCount > 0) && (
          <div className="mb-3 px-3.5 py-2.5 rounded-xl bg-[#FAF7F2] border border-[#E8E2D9] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[#4E564E]">
              {confirmedCount > 0 && (
                <span className="inline-flex items-center gap-1.5 font-medium text-[#526055]">
                  <Check className="w-3.5 h-3.5 text-[#3D5A45] shrink-0" />
                  <span>
                    {confirmedCount} already imported (skipped automatically)
                  </span>
                </span>
              )}
              {possibleCount > 0 && (
                <span className="inline-flex items-center gap-1.5 font-medium text-[#9A5B13]">
                  <AlertTriangle className="w-3.5 h-3.5 text-[#C27803] shrink-0" />
                  <span>
                    {possibleCount} possible duplicate{possibleCount === 1 ? '' : 's'} to review
                  </span>
                </span>
              )}
            </div>

            {possibleCount > 0 && (
              <button
                type="button"
                onClick={handleRemoveAllPossibleDuplicates}
                className="text-[11px] font-semibold text-[#9A5B13] hover:text-[#784209] underline underline-offset-2"
              >
                Remove possible duplicates
              </button>
            )}
          </div>
        )}

        {/* Transactions Table / List */}
        <div className="flex-1 overflow-y-auto space-y-2 pr-1 my-1">
          {items.map((entry, idx) => {
            const { tx, rowId } = entry;
            const assessment = assessments[idx];
            const isConfirmedDuplicate = assessment?.confidence === 'confirmed';
            const isPossibleDuplicate = assessment?.confidence === 'possible';
            const cat = getCategoryDisplay(tx.category);
            const dateStr = new Date(tx.timestamp).toLocaleDateString('en-GB', {
              day: 'numeric',
              month: 'short'
            });

            return (
              <div
                key={rowId}
                className={`flex items-center justify-between p-3 rounded-xl border text-xs gap-3 transition-colors ${
                  isConfirmedDuplicate
                    ? 'bg-[#F5F4F0] border-[#E5E2DA] opacity-65'
                    : isPossibleDuplicate
                      ? 'bg-[#FFFBF4] border-[#F0D1A1]'
                      : 'bg-[#FAF7F2] border-[#EFE9DE]'
                }`}
              >
                <div className="flex items-center space-x-2.5 min-w-0 flex-1">
                  <span className="text-base shrink-0">{cat.emoji}</span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="font-semibold text-[#233227] truncate">{tx.narration}</p>
                      {isConfirmedDuplicate && (
                        <span
                          title={assessment?.reason || 'Already imported'}
                          className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#E6EBE6] text-[#4A5A4E] shrink-0"
                        >
                          Already imported
                        </span>
                      )}
                      {isPossibleDuplicate && (
                        <span
                          title={assessment?.reason || 'Possible duplicate'}
                          className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEF3C7] text-[#92400E] shrink-0"
                        >
                          Possible duplicate
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] text-[#759A7E]">
                      {dateStr}
                      {isConfirmedDuplicate && assessment?.reason
                        ? ` • ${assessment.reason}`
                        : isPossibleDuplicate
                          ? ' • Similar entry in history (keep or remove)'
                          : ''}
                    </p>
                  </div>
                </div>

                {/* Category Select */}
                <select
                  value={tx.category}
                  disabled={isConfirmedDuplicate}
                  onChange={(e) => handleUpdateCategory(rowId, e.target.value as CategoryKey)}
                  className="text-[11px] font-medium bg-white border border-[#D5CBBF] rounded-lg px-2 py-1 text-[#233227] focus:outline-none disabled:opacity-60"
                >
                  <optgroup label="Standard Categories">
                    {PRIMARY_CATEGORY_KEYS.map((k) => {
                      const c = TRANSACTION_CATEGORIES[k];
                      return (
                        <option key={k} value={k}>
                          {c.emoji} {c.displayName}
                        </option>
                      );
                    })}
                  </optgroup>
                  {customCategories.length > 0 && (
                    <optgroup label="Custom Categories">
                      {customCategories.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.emoji} {c.displayName}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>

                <div className="text-right shrink-0">
                  <p
                    className={`font-bold ${
                      isConfirmedDuplicate
                        ? 'text-[#6B7268] line-through'
                        : tx.type === 'CREDIT'
                          ? 'text-[#20603D]'
                          : 'text-[#233227]'
                    }`}
                  >
                    {tx.type === 'CREDIT' ? '+' : '-'}
                    {formatNaira(tx.amount)}
                  </p>
                </div>

                {!isConfirmedDuplicate ? (
                  <button
                    type="button"
                    onClick={() => handleRemoveItem(rowId)}
                    aria-label="Remove transaction"
                    title="Remove from import"
                    className="text-[#8A9588] hover:text-[#C53B27] p-1"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <span className="w-5 shrink-0" aria-hidden="true" />
                )}
              </div>
            );
          })}
        </div>

        {/* Footer Actions */}
        <div className="pt-4 border-t border-[#E8E2D9] flex items-center justify-between gap-3">
          <p className="text-[11px] text-[#759A7E] hidden sm:block">
            {hasNext
              ? `${safeTotal - safeIndex} more statement${safeTotal - safeIndex > 1 ? 's' : ''} queued after this one`
              : safeTotal > 1
                ? 'Last statement in this upload'
                : 'Review before saving to your journal'}
          </p>

          <div className="flex justify-end space-x-3 ml-auto">
            <button
              type="button"
              onClick={onSkip}
              className="px-4 py-2.5 rounded-xl border border-[#D5CBBF] text-xs font-semibold text-[#636C62] hover:bg-[#FAF7F2] flex items-center space-x-1.5"
            >
              <SkipForward className="w-3.5 h-3.5" />
              <span>{skipLabel}</span>
            </button>
            <button
              type="button"
              onClick={() => onConfirm(saveableTransactions)}
              disabled={saveableTransactions.length === 0}
              className="px-5 py-2.5 rounded-xl bg-[#3D5A45] hover:bg-[#344D3A] text-white text-xs font-semibold flex items-center space-x-2 shadow-sm disabled:opacity-50"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{confirmLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
