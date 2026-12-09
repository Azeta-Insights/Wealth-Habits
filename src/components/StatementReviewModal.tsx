import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  CheckCircle2,
  FileSpreadsheet,
  SkipForward,
  AlertTriangle,
  Check,
  Pencil,
  ShieldAlert
} from 'lucide-react';
import {
  CategoryKey,
  PRIMARY_CATEGORY_KEYS,
  StatementParseResult,
  TRANSACTION_CATEGORIES,
  TransactionEntity,
  TransactionType
} from '../types';
import { learnCategoryRule } from '../utils/categoryRules';
import { getCustomCategories, getCategoryDisplay } from '../utils/customCategories';
import {
  buildTransactionFingerprint,
  evaluateDuplicateCandidates
} from '../utils/duplicateDetection';
import { validateTransactionCategory } from '../utils/firestoreValidation';
import {
  formatStatementAmount,
  isForeignCurrency,
  normalizeCurrencyCode
} from '../utils/statementNormalization';

interface ReviewItemEntry {
  rowId: number;
  tx: Omit<TransactionEntity, 'id'>;
  edited?: boolean;
}

interface RowEditDraft {
  narration: string;
  type: TransactionType;
  amount: string;
  date: string;
}

interface StatementReviewModalProps {
  result: StatementParseResult | null;
  isOpen: boolean;
  existingTransactions?: TransactionEntity[];
  currentIndex?: number;
  totalCount?: number;
  onSkip: () => void;
  onConfirm: (
    transactions: Array<Omit<TransactionEntity, 'id'>>,
    rowIds?: number[]
  ) => void;
}

function toReviewEntries(result: StatementParseResult | null): ReviewItemEntry[] {
  if (!result) return [];
  return result.transactions.map((tx, idx) => ({
    rowId: idx,
    tx: { ...tx }
  }));
}

function toDateInputValue(timestamp: number): string {
  const dt = new Date(timestamp);
  if (isNaN(dt.getTime())) return '';
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function applyReviewTransactionEdit(
  tx: Omit<TransactionEntity, 'id'>,
  draft: {
    narration: string;
    type: TransactionType;
    amount: number;
    dateStr: string;
  }
): { tx: Omit<TransactionEntity, 'id'> } | { error: string } {
  const cleanedNarration = draft.narration.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!cleanedNarration) {
    return { error: 'Description cannot be empty.' };
  }

  if (!Number.isFinite(draft.amount) || draft.amount <= 0 || draft.amount >= 1_000_000_000_000) {
    return { error: 'Enter a valid amount greater than 0.' };
  }

  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(draft.dateStr.trim());
  if (!dateMatch) {
    return { error: 'Select a valid transaction date.' };
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]) - 1;
  const day = Number(dateMatch[3]);
  const existingDate = new Date(tx.timestamp);
  const preserveHours = !isNaN(existingDate.getTime()) ? existingDate.getHours() : 0;
  const preserveMinutes = !isNaN(existingDate.getTime()) ? existingDate.getMinutes() : 0;
  const preserveSeconds = !isNaN(existingDate.getTime()) ? existingDate.getSeconds() : 0;
  const updatedDate = new Date(year, month, day, preserveHours, preserveMinutes, preserveSeconds, 0);
  if (
    isNaN(updatedDate.getTime()) ||
    updatedDate.getFullYear() !== year ||
    updatedDate.getMonth() !== month ||
    updatedDate.getDate() !== day
  ) {
    return { error: 'Select a valid calendar date.' };
  }

  const roundedAmount = Math.round(Math.abs(draft.amount) * 100) / 100;
  const nextTx: Omit<TransactionEntity, 'id'> = {
    ...tx,
    narration: cleanedNarration,
    type: draft.type,
    amount: roundedAmount,
    timestamp: updatedDate.getTime()
  };

  nextTx.deduplicationHash = buildTransactionFingerprint(nextTx) || tx.deduplicationHash || null;
  return { tx: nextTx };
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
  const [editingRowId, setEditingRowId] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<RowEditDraft | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  // Immediately reset review items when a new statement result arrives to avoid stale data
  if (result !== trackedResult) {
    setTrackedResult(result);
    setItems(isOpen && result ? toReviewEntries(result) : []);
    setEditingRowId(null);
    setEditDraft(null);
    setEditError(null);
  }

  useEffect(() => {
    if (isOpen && result) {
      setItems(toReviewEntries(result));
    } else {
      setItems([]);
    }
    setEditingRowId(null);
    setEditDraft(null);
    setEditError(null);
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

  const statementCurrency = normalizeCurrencyCode(result.currency) || 'NGN';
  const isForeignStatement = isForeignCurrency(statementCurrency);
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

  const handleStartEditRow = (entry: ReviewItemEntry) => {
    setEditingRowId(entry.rowId);
    setEditDraft({
      narration: entry.tx.narration,
      type: entry.tx.type,
      amount: String(entry.tx.amount),
      date: toDateInputValue(entry.tx.timestamp)
    });
    setEditError(null);
  };

  const handleCancelEditRow = () => {
    setEditingRowId(null);
    setEditDraft(null);
    setEditError(null);
  };

  const handleSaveEditRow = (rowId: number) => {
    if (!editDraft) return;
    const entry = items.find((item) => item.rowId === rowId);
    if (!entry) return;

    const numericAmount = Number(editDraft.amount.replace(/,/g, '').trim());
    const outcome = applyReviewTransactionEdit(entry.tx, {
      narration: editDraft.narration,
      type: editDraft.type,
      amount: numericAmount,
      dateStr: editDraft.date
    });

    if ('error' in outcome) {
      setEditError(outcome.error);
      return;
    }

    setItems((prev) =>
      prev.map((item) =>
        item.rowId === rowId ? { ...item, tx: outcome.tx, edited: true } : item
      )
    );
    setEditingRowId(null);
    setEditDraft(null);
    setEditError(null);
  };

  const handleRemoveItem = (rowId: number) => {
    if (editingRowId === rowId) {
      handleCancelEditRow();
    }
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
    if (editingRowId !== null && possibleRowIds.has(editingRowId)) {
      handleCancelEditRow();
    }
    setItems((prev) => prev.filter((entry) => !possibleRowIds.has(entry.rowId)));
  };

  let confirmedCount = 0;
  let possibleCount = 0;
  let isolatedForeignRowCount = 0;
  const saveableTransactions: Array<Omit<TransactionEntity, 'id'>> = [];
  const saveableRowIds: number[] = [];
  const summaryTransactions: Array<Omit<TransactionEntity, 'id'>> = [];

  items.forEach((entry, idx) => {
    const confidence = assessments[idx]?.confidence || 'none';
    const rowCurrency = normalizeCurrencyCode(result.rowCurrencies?.[entry.rowId]);
    const isForeignRow = isForeignStatement || isForeignCurrency(rowCurrency);

    if (isForeignRow) {
      isolatedForeignRowCount++;
      if (isForeignStatement && confidence !== 'confirmed') {
        summaryTransactions.push(entry.tx);
      }
      return;
    }

    if (confidence === 'confirmed') {
      confirmedCount++;
    } else {
      if (confidence === 'possible') possibleCount++;
      saveableTransactions.push(entry.tx);
      saveableRowIds.push(entry.rowId);
      summaryTransactions.push(entry.tx);
    }
  });

  const computedDebits = summaryTransactions
    .filter((t) => t.type === 'DEBIT' && t.category !== 'SELF_TRANSFER')
    .reduce((sum, t) => sum + t.amount, 0);
  const computedCredits = summaryTransactions
    .filter((t) => t.type === 'CREDIT' && t.category !== 'SELF_TRANSFER')
    .reduce((sum, t) => sum + t.amount, 0);

  const canSave = !isForeignStatement && saveableTransactions.length > 0;

  const confirmLabel = isForeignStatement
    ? `NGN Only — Isolated (${statementCurrency})`
    : saveableTransactions.length === 0 && isolatedForeignRowCount > 0
      ? 'NGN Only — Isolated'
      : saveableTransactions.length === 0 && confirmedCount > 0
        ? 'All Already Imported'
        : hasNext
          ? `Save & Next (${saveableTransactions.length})`
          : safeTotal > 1
            ? `Save & Finish (${saveableTransactions.length})`
            : `Save to Journal (${saveableTransactions.length})`;

  const skipLabel =
    isForeignStatement || (saveableTransactions.length === 0 && (confirmedCount > 0 || isolatedForeignRowCount > 0))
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
                {isForeignStatement && (
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEF3C7] text-[#92400E] border border-[#F0D1A1]">
                    {statementCurrency} Isolated
                  </span>
                )}
              </div>
              <p className="text-xs text-[#759A7E] mt-0.5">
                {result.fileName} • {result.bankName}
                {isForeignStatement ? ` • ${statementCurrency}` : ''}
              </p>
              {(typeof result.openingBalance === 'number' || typeof result.closingBalance === 'number') && (
                <p className="text-[11px] text-[#636C62] mt-0.5 tabular-nums">
                  {typeof result.openingBalance === 'number' && (
                    <span>
                      Opening: {formatStatementAmount(result.openingBalance, statementCurrency)}
                    </span>
                  )}
                  {typeof result.openingBalance === 'number' &&
                    typeof result.closingBalance === 'number' &&
                    ' • '}
                  {typeof result.closingBalance === 'number' && (
                    <span>
                      Closing: {formatStatementAmount(result.closingBalance, statementCurrency)}
                    </span>
                  )}
                </p>
              )}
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

        {/* Foreign-Currency Isolation Banner */}
        {isForeignStatement && (
          <div
            role="alert"
            className="mt-4 px-4 py-3 rounded-xl bg-[#FFF7ED] border border-[#F5CBA7] text-xs text-[#9A3412] flex items-start gap-2.5"
          >
            <ShieldAlert className="w-4 h-4 text-[#D97706] shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-bold text-[#7C2D12]">
                Foreign-currency statement ({statementCurrency}) isolated from NGN totals
              </p>
              <p className="leading-relaxed">
                Wealth Habits currently displays and aggregates balances in Naira (NGN) without automatic currency conversion. You can inspect these {statementCurrency} transactions below, but saving is disabled so foreign amounts cannot distort your NGN totals.
              </p>
            </div>
          </div>
        )}

        {/* Summary Pill Bar */}
        <div className="grid grid-cols-3 gap-3 my-4">
          <div className="bg-[#FAF7F2] p-3 rounded-xl border border-[#EFE9DE]">
            <p className="text-[10px] uppercase font-bold text-[#8A9588]">
              {isForeignStatement
                ? 'Isolated for Review'
                : confirmedCount > 0 || isolatedForeignRowCount > 0
                  ? 'Ready to Save (NGN)'
                  : 'Total Extracted'}
            </p>
            <p className="text-sm font-bold text-[#233227] tabular-nums">
              {isForeignStatement
                ? `${items.length} item${items.length === 1 ? '' : 's'}`
                : `${saveableTransactions.length} item${saveableTransactions.length === 1 ? '' : 's'}`}
            </p>
            {!isForeignStatement && confirmedCount > 0 && (
              <p className="text-[10px] text-[#759A7E] mt-0.5">
                {confirmedCount} already imported
              </p>
            )}
            {!isForeignStatement && isolatedForeignRowCount > 0 && (
              <p className="text-[10px] text-[#9A5B13] mt-0.5">
                {isolatedForeignRowCount} foreign-currency row{isolatedForeignRowCount === 1 ? '' : 's'} isolated
              </p>
            )}
          </div>
          <div className="bg-[#FAF7F2] p-3 rounded-xl border border-[#EFE9DE]">
            <p className="text-[10px] uppercase font-bold text-[#8A9588]">
              Total Debits{isForeignStatement ? ` (${statementCurrency})` : ''}
            </p>
            <p className="text-sm font-bold text-[#233227] tabular-nums">
              {formatStatementAmount(computedDebits, statementCurrency)}
            </p>
          </div>
          <div className="bg-[#FAF7F2] p-3 rounded-xl border border-[#EFE9DE]">
            <p className="text-[10px] uppercase font-bold text-[#8A9588]">
              Total Credits{isForeignStatement ? ` (${statementCurrency})` : ''}
            </p>
            <p className="text-sm font-bold text-[#20603D] tabular-nums">
              {formatStatementAmount(computedCredits, statementCurrency)}
            </p>
          </div>
        </div>

        {/* Concise Duplicate Protection Summary Bar (shown only when matches exist) */}
        {!isForeignStatement && (confirmedCount > 0 || possibleCount > 0) && (
          <div className="mb-3 px-3.5 py-2.5 rounded-xl bg-[#FAF7F2] border border-[#E8E2D9] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[#4E564E]">
              {confirmedCount > 0 && (
                <span className="inline-flex items-center gap-1.5 font-medium text-[#526055]">
                  <Check className="w-3.5 h-3.5 text-[#3D5A45] shrink-0" />
                  <span>{confirmedCount} already imported (skipped automatically)</span>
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

        {/* Statement Review Notices (skipped rows, mixed foreign rows, or ambiguous dates/directions) */}
        {result.reviewWarnings && result.reviewWarnings.length > 0 && !isForeignStatement && (
          <div className="mb-3 px-3.5 py-2.5 rounded-xl bg-[#FFFBF4] border border-[#F0D1A1] text-xs text-[#854D0E] space-y-1">
            {result.reviewWarnings.map((warning, wIdx) => (
              <p key={wIdx} className="flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-[#C27803] shrink-0 mt-0.5" />
                <span>{warning}</span>
              </p>
            ))}
          </div>
        )}

        {/* Transactions Table / List */}
        <div className="flex-1 overflow-y-auto space-y-2 pr-1 my-1">
          {items.map((entry, idx) => {
            const { tx, rowId } = entry;
            const assessment = assessments[idx];
            const isConfirmedDuplicate = !isForeignStatement && assessment?.confidence === 'confirmed';
            const isPossibleDuplicate = !isForeignStatement && assessment?.confidence === 'possible';
            const rowCurrency = normalizeCurrencyCode(result.rowCurrencies?.[rowId]);
            const isMixedForeignRow = !isForeignStatement && isForeignCurrency(rowCurrency);
            const effectiveRowCurrency = rowCurrency || statementCurrency;
            const rowFlags = result.flaggedRows?.[rowId] || [];
            const hasRowFlags = rowFlags.length > 0 && !entry.edited;
            const isEditing = editingRowId === rowId && editDraft !== null;
            const cat = getCategoryDisplay(tx.category);
            const dateStr = new Date(tx.timestamp).toLocaleDateString('en-GB', {
              day: 'numeric',
              month: 'short',
              year: 'numeric'
            });

            return (
              <div
                key={rowId}
                className={`p-3 rounded-xl border text-xs transition-colors ${
                  isConfirmedDuplicate || isMixedForeignRow
                    ? 'bg-[#F5F4F0] border-[#E5E2DA] opacity-75'
                    : isPossibleDuplicate || hasRowFlags
                      ? 'bg-[#FFFBF4] border-[#F0D1A1]'
                      : 'bg-[#FAF7F2] border-[#EFE9DE]'
                }`}
              >
                <div className="flex items-center justify-between gap-2.5">
                  <div className="flex items-center space-x-2.5 min-w-0 flex-1">
                    <span className="text-base shrink-0">{cat.emoji}</span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="font-semibold text-[#233227] truncate">{tx.narration}</p>
                        {isMixedForeignRow && rowCurrency && (
                          <span
                            title={`Isolated foreign-currency row (${rowCurrency})`}
                            className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEF3C7] text-[#92400E] shrink-0"
                          >
                            Isolated ({rowCurrency})
                          </span>
                        )}
                        {isConfirmedDuplicate && (
                          <span
                            title={assessment?.reason || 'Already imported'}
                            className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#E6EBE6] text-[#4A5A4E] shrink-0"
                          >
                            Already imported
                          </span>
                        )}
                        {isPossibleDuplicate && !isMixedForeignRow && (
                          <span
                            title={assessment?.reason || 'Possible duplicate'}
                            className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEF3C7] text-[#92400E] shrink-0"
                          >
                            Possible duplicate
                          </span>
                        )}
                        {!isConfirmedDuplicate && !isMixedForeignRow && hasRowFlags && (
                          <span
                            title={rowFlags.join(' • ')}
                            className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEF3C7] text-[#92400E] shrink-0"
                          >
                            Check row
                          </span>
                        )}
                        {entry.edited && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#E4ECE4] text-[#233227] shrink-0">
                            Edited
                          </span>
                        )}
                      </div>
                      <p className="text-[10px] text-[#759A7E] tabular-nums">
                        {dateStr}
                        {tx.transactionRef ? ` • Ref: ${tx.transactionRef}` : ''}
                        {isMixedForeignRow && rowCurrency
                          ? ` • Excluded from NGN totals (${rowCurrency})`
                          : isConfirmedDuplicate && assessment?.reason
                            ? ` • ${assessment.reason}`
                            : isPossibleDuplicate
                              ? ' • Similar entry in history (keep or remove)'
                              : hasRowFlags
                                ? ` • ${rowFlags[0]}`
                                : ''}
                      </p>
                    </div>
                  </div>

                  {/* Category Select */}
                  <select
                    value={tx.category}
                    disabled={isConfirmedDuplicate || isForeignStatement || isMixedForeignRow}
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

                  <div className="text-right shrink-0 tabular-nums">
                    <p
                      className={`font-bold ${
                        isConfirmedDuplicate || isMixedForeignRow
                          ? 'text-[#6B7268] line-through'
                          : tx.type === 'CREDIT'
                            ? 'text-[#20603D]'
                            : 'text-[#233227]'
                      }`}
                    >
                      {tx.type === 'CREDIT' ? '+' : '-'}
                      {formatStatementAmount(tx.amount, effectiveRowCurrency)}
                    </p>
                  </div>

                  {!isConfirmedDuplicate && !isForeignStatement && !isMixedForeignRow ? (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          isEditing ? handleCancelEditRow() : handleStartEditRow(entry)
                        }
                        aria-label={`Edit details for ${tx.narration}`}
                        title="Edit transaction details"
                        className={`p-1 rounded-lg transition-colors ${
                          isEditing
                            ? 'bg-[#233227] text-white'
                            : 'text-[#636C62] hover:text-[#233227] hover:bg-[#EFE9DE]'
                        }`}
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemoveItem(rowId)}
                        aria-label="Remove transaction"
                        title="Remove from import"
                        className="text-[#8A9588] hover:text-[#C53B27] p-1"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <span className="w-5 shrink-0" aria-hidden="true" />
                  )}
                </div>

                {/* Inline Transaction Detail Editor */}
                {isEditing && editDraft && (
                  <div className="mt-3 pt-3 border-t border-[#E8E2D9] space-y-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                      <div className="sm:col-span-5">
                        <label className="block text-[10px] font-semibold text-[#636C62] mb-1">
                          Description
                        </label>
                        <input
                          type="text"
                          value={editDraft.narration}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev ? { ...prev, narration: e.target.value } : prev
                            )
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg border border-[#D5CBBF] bg-white text-xs text-[#233227] focus:outline-none focus:border-[#3D5A45]"
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-[10px] font-semibold text-[#636C62] mb-1">
                          Direction
                        </label>
                        <select
                          value={editDraft.type}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev ? { ...prev, type: e.target.value as TransactionType } : prev
                            )
                          }
                          className="w-full px-2 py-1.5 rounded-lg border border-[#D5CBBF] bg-white text-xs text-[#233227] focus:outline-none focus:border-[#3D5A45]"
                        >
                          <option value="DEBIT">Debit (-)</option>
                          <option value="CREDIT">Credit (+)</option>
                        </select>
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-[10px] font-semibold text-[#636C62] mb-1">
                          Amount ({statementCurrency})
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={editDraft.amount}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev ? { ...prev, amount: e.target.value } : prev
                            )
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg border border-[#D5CBBF] bg-white text-xs text-[#233227] tabular-nums focus:outline-none focus:border-[#3D5A45]"
                        />
                      </div>
                      <div className="sm:col-span-3">
                        <label className="block text-[10px] font-semibold text-[#636C62] mb-1">
                          Date
                        </label>
                        <input
                          type="date"
                          value={editDraft.date}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev ? { ...prev, date: e.target.value } : prev
                            )
                          }
                          className="w-full px-2 py-1.5 rounded-lg border border-[#D5CBBF] bg-white text-xs text-[#233227] tabular-nums focus:outline-none focus:border-[#3D5A45]"
                        />
                      </div>
                    </div>

                    {editError && (
                      <p className="text-[11px] font-medium text-[#C53B27]">{editError}</p>
                    )}

                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={handleCancelEditRow}
                        className="px-3 py-1 rounded-lg border border-[#D5CBBF] bg-white text-[11px] font-medium text-[#636C62] hover:bg-[#FAF7F2]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSaveEditRow(rowId)}
                        className="px-3 py-1 rounded-lg bg-[#3D5A45] hover:bg-[#344D3A] text-white text-[11px] font-semibold"
                      >
                        Apply Changes
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Footer Actions */}
        <div className="pt-4 border-t border-[#E8E2D9] flex items-center justify-between gap-3">
          <p className="text-[11px] text-[#759A7E] hidden sm:block">
            {isForeignStatement
              ? 'Skip to continue reviewing any remaining NGN statements'
              : hasNext
                ? `${safeTotal - safeIndex} more statement${safeTotal - safeIndex > 1 ? 's' : ''} queued after this one`
                : safeTotal > 1
                  ? 'Last statement in this upload'
                  : 'Review and edit categories or details before saving'}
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
              onClick={() => onConfirm(saveableTransactions, saveableRowIds)}
              disabled={!canSave}
              className="px-5 py-2.5 rounded-xl bg-[#3D5A45] hover:bg-[#344D3A] text-white text-xs font-semibold flex items-center space-x-2 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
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
