import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Search,
  Filter,
  Trash2,
  SlidersHorizontal,
  X,
  ArrowLeftRight,
  ArrowRight,
  Check,
  Pencil
} from 'lucide-react';
import {
  CategoryKey,
  PRIMARY_CATEGORY_KEYS,
  ReflectionType,
  TRANSACTION_CATEGORIES,
  TransactionEntity,
  UserProfile
} from '../types';
import { formatNaira } from '../utils/insightEngine';
import { learnCategoryRule } from '../utils/categoryRules';
import { getCustomCategories, getCategoryDisplay } from '../utils/customCategories';
import {
  hasExplicitTimeOfDay,
  isUtcMidnightTimestamp,
  normalizeAccountIdentifier
} from '../utils/duplicateDetection';
import {
  addDismissedTransferPairIds,
  addDismissedTransferSuggestionIds,
  ConfirmedTransferPairSelection,
  findHistoricalTransferCandidates,
  findReviewableTransferPairs,
  getDismissedTransferPairIds,
  getDismissedTransferSuggestionIds,
  getTransferPairId
} from '../utils/historicalTransferReview';

interface TransactionsViewProps {
  transactions: TransactionEntity[];
  userProfile?: UserProfile | null;
  onToggleReflection: (transaction: TransactionEntity, reflection: ReflectionType) => void;
  onUpdateCategory: (transactionId: number, category: CategoryKey) => void;
  onDeleteTransaction: (transactionId: number) => void;
  onConfirmHistoricalTransfers?: (selectedIds: number[]) => void;
  onConfirmCrossAccountPairs?: (selectedPairs: ConfirmedTransferPairSelection[]) => void;
}

const ITEMS_PER_PAGE = 30;

function formatSourceLabel(source: TransactionEntity['source']): string {
  switch (source) {
    case 'STATEMENT':
      return 'Statement';
    case 'SMS':
      return 'SMS alert';
    case 'MANUAL':
      return 'Manual';
    default:
      return String(source);
  }
}

export const TransactionsView: React.FC<TransactionsViewProps> = ({
  transactions,
  userProfile = null,
  onToggleReflection,
  onUpdateCategory,
  onDeleteTransaction,
  onConfirmHistoricalTransfers,
  onConfirmCrossAccountPairs
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [selectedReflection, setSelectedReflection] = useState<string>('ALL');
  const [selectedBank, setSelectedBank] = useState<string>('ALL');
  const [selectedType, setSelectedType] = useState<'ALL' | 'DEBIT' | 'CREDIT'>('ALL');
  const [minAmount, setMinAmount] = useState<string>('');
  const [maxAmount, setMaxAmount] = useState<string>('');
  const [sortBy, setSortBy] = useState<'newest' | 'oldest' | 'highest' | 'lowest'>('newest');
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [editingCategoryId, setEditingCategoryId] = useState<number | null>(null);
  const categoryEditorRef = useRef<HTMLSpanElement | null>(null);
  const categorySelectRef = useRef<HTMLSelectElement | null>(null);
  const categoryButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const restoreCategoryFocusIdRef = useRef<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(ITEMS_PER_PAGE);
  const [dismissedTransferIds, setDismissedTransferIds] = useState<number[]>(() =>
    getDismissedTransferSuggestionIds()
  );
  const [dismissedPairIds, setDismissedPairIds] = useState<string[]>(() =>
    getDismissedTransferPairIds()
  );
  const [isTransferReviewOpen, setIsTransferReviewOpen] = useState(false);
  const [selectedTransferIds, setSelectedTransferIds] = useState<Set<number>>(new Set());
  const [selectedPairIds, setSelectedPairIds] = useState<Set<string>>(new Set());
  const [sessionPairedTxIds, setSessionPairedTxIds] = useState<Set<number>>(new Set());
  const [transactionToDelete, setTransactionToDelete] = useState<TransactionEntity | null>(null);
  const cancelDeleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const deleteConfirmedRef = useRef(false);

  useEffect(() => {
    if (editingCategoryId === null) {
      if (restoreCategoryFocusIdRef.current !== null) {
        const idToFocus = restoreCategoryFocusIdRef.current;
        restoreCategoryFocusIdRef.current = null;
        categoryButtonRefs.current.get(idToFocus)?.focus();
      }
      return;
    }

    categorySelectRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !transactionToDelete) {
        event.preventDefault();
        restoreCategoryFocusIdRef.current = editingCategoryId;
        setEditingCategoryId(null);
      }
    };

    const handlePointerDownOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (categoryEditorRef.current && target && !categoryEditorRef.current.contains(target)) {
        restoreCategoryFocusIdRef.current = null;
        setEditingCategoryId(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handlePointerDownOutside);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handlePointerDownOutside);
    };
  }, [editingCategoryId, transactionToDelete]);

  const handleCancelCategoryEdit = (txId: number) => {
    restoreCategoryFocusIdRef.current = txId;
    setEditingCategoryId(null);
  };

  useEffect(() => {
    if (!transactionToDelete) {
      deleteConfirmedRef.current = false;
      return;
    }

    cancelDeleteButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setTransactionToDelete(null);
        deleteTriggerRef.current?.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [transactionToDelete]);

  const handleRequestDelete = (
    tx: TransactionEntity,
    triggerEl: HTMLButtonElement | null
  ) => {
    deleteConfirmedRef.current = false;
    deleteTriggerRef.current = triggerEl;
    setTransactionToDelete(tx);
  };

  const handleCancelDelete = () => {
    setTransactionToDelete(null);
    deleteTriggerRef.current?.focus();
  };

  const handleConfirmDelete = () => {
    if (!transactionToDelete || deleteConfirmedRef.current) return;
    deleteConfirmedRef.current = true;
    const targetId = transactionToDelete.id;
    setTransactionToDelete(null);
    onDeleteTransaction(targetId);
  };

  const suggestedPairs = useMemo(() => {
    return findReviewableTransferPairs(
      transactions,
      userProfile?.displayName,
      dismissedPairIds
    );
  }, [transactions, userProfile?.displayName, dismissedPairIds]);

  const excludedIndividualIds = useMemo(() => {
    const ids = new Set<number>(sessionPairedTxIds);
    suggestedPairs.forEach((pair) => {
      ids.add(pair.debitTransactionId);
      ids.add(pair.creditTransactionId);
    });
    return Array.from(ids);
  }, [suggestedPairs, sessionPairedTxIds]);

  const suggestedTransfers = useMemo(() => {
    return findHistoricalTransferCandidates(
      transactions,
      userProfile?.displayName,
      dismissedTransferIds,
      excludedIndividualIds
    );
  }, [transactions, userProfile?.displayName, dismissedTransferIds, excludedIndividualIds]);

  const totalReviewSuggestionCount = suggestedPairs.length + suggestedTransfers.length;
  const totalSelectedCount = selectedPairIds.size + selectedTransferIds.size;

  const formatExactNaira = (amount: number): string => {
    if (Math.round(amount * 100) % 100 === 0) {
      return formatNaira(amount);
    }
    return `₦${amount.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })}`;
  };

  const formatLegDateTime = (timestamp: number): string => {
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return 'Unknown date';
    if (hasExplicitTimeOfDay(timestamp)) {
      return d.toLocaleString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });
    }
    return d.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: isUtcMidnightTimestamp(timestamp) ? 'UTC' : undefined
    });
  };

  const formatAccountLabel = (tx: TransactionEntity, fallback: string): string => {
    const provider = tx.bankName?.trim() || fallback;
    const acctSuffix = normalizeAccountIdentifier(tx.accountIdentifier);
    return acctSuffix ? `${provider} (••${acctSuffix})` : provider;
  };

  const handleOpenTransferReview = () => {
    const pairedIds = new Set<number>();
    suggestedPairs.forEach((pair) => {
      pairedIds.add(pair.debitTransactionId);
      pairedIds.add(pair.creditTransactionId);
    });
    setSessionPairedTxIds(pairedIds);
    setSelectedTransferIds(new Set());
    setSelectedPairIds(new Set());
    setIsTransferReviewOpen(true);
  };

  const handleCloseTransferReview = () => {
    setIsTransferReviewOpen(false);
    setSelectedTransferIds(new Set());
    setSelectedPairIds(new Set());
    setSessionPairedTxIds(new Set());
  };

  const handleToggleTransferSelection = (txId: number) => {
    setSelectedTransferIds((prev) => {
      const next = new Set(prev);
      if (next.has(txId)) {
        next.delete(txId);
      } else {
        next.add(txId);
      }
      return next;
    });
  };

  const handleTogglePairSelection = (pairId: string) => {
    setSelectedPairIds((prev) => {
      const next = new Set(prev);
      if (next.has(pairId)) {
        next.delete(pairId);
      } else {
        next.add(pairId);
      }
      return next;
    });
  };

  const handleDismissPairs = (pairIdsToDismiss: string[]) => {
    if (pairIdsToDismiss.length === 0) return;
    const updatedDismissed = addDismissedTransferPairIds(pairIdsToDismiss);
    setDismissedPairIds(updatedDismissed);
    setSelectedPairIds((prev) => {
      const next = new Set(prev);
      pairIdsToDismiss.forEach((id) => next.delete(id));
      return next;
    });

    const remainingPairs = suggestedPairs.filter(
      (pair) =>
        !pairIdsToDismiss.includes(
          getTransferPairId(pair.debitTransactionId, pair.creditTransactionId)
        )
    );
    if (remainingPairs.length === 0 && suggestedTransfers.length === 0) {
      handleCloseTransferReview();
    }
  };

  const handleDismissSuggestions = (idsToDismiss: number[]) => {
    if (idsToDismiss.length === 0) return;
    const updatedDismissed = addDismissedTransferSuggestionIds(idsToDismiss);
    setDismissedTransferIds(updatedDismissed);
    setSelectedTransferIds((prev) => {
      const next = new Set(prev);
      idsToDismiss.forEach((id) => next.delete(id));
      return next;
    });
    if (
      suggestedPairs.length === 0 &&
      suggestedTransfers.every((tx) => idsToDismiss.includes(tx.id))
    ) {
      handleCloseTransferReview();
    }
  };

  const handleDismissAllSuggestions = () => {
    const allPairIds = suggestedPairs.map((pair) =>
      getTransferPairId(pair.debitTransactionId, pair.creditTransactionId)
    );
    const allIndividualIds = suggestedTransfers.map((tx) => tx.id);

    if (allPairIds.length > 0) {
      setDismissedPairIds(addDismissedTransferPairIds(allPairIds));
    }
    if (allIndividualIds.length > 0) {
      setDismissedTransferIds(addDismissedTransferSuggestionIds(allIndividualIds));
    }
    handleCloseTransferReview();
  };

  const handleConfirmSelectedTransfers = () => {
    const pairSelections: ConfirmedTransferPairSelection[] = suggestedPairs
      .filter((pair) =>
        selectedPairIds.has(getTransferPairId(pair.debitTransactionId, pair.creditTransactionId))
      )
      .map((pair) => ({
        debitTransactionId: pair.debitTransactionId,
        creditTransactionId: pair.creditTransactionId
      }));
    const individualIds = Array.from(selectedTransferIds);

    if (pairSelections.length === 0 && individualIds.length === 0) return;

    if (pairSelections.length > 0 && onConfirmCrossAccountPairs) {
      onConfirmCrossAccountPairs(pairSelections);
    }
    if (individualIds.length > 0 && onConfirmHistoricalTransfers) {
      onConfirmHistoricalTransfers(individualIds);
    }

    handleCloseTransferReview();
  };

  // Extract unique banks present in the transaction list
  const availableBanks = useMemo(() => {
    const banks = new Set<string>();
    transactions.forEach((t) => {
      if (t.bankName) banks.add(t.bankName);
    });
    return Array.from(banks).sort();
  }, [transactions]);

  // Comprehensive multi-criteria filtering
  const filteredTransactions = useMemo(() => {
    return transactions.filter((t) => {
      // 1. Keyword search (narration, bank, amount)
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase().trim();
        const matchesNarration = t.narration.toLowerCase().includes(query);
        const matchesBank = t.bankName ? t.bankName.toLowerCase().includes(query) : false;
        const matchesAmt = t.amount.toString().includes(query);
        if (!matchesNarration && !matchesBank && !matchesAmt) {
          return false;
        }
      }

      // 2. Category
      if (selectedCategory !== 'ALL' && t.category !== selectedCategory) {
        return false;
      }

      // 3. Reflection
      if (selectedReflection === 'NEED' && t.reflection !== 'NEED') return false;
      if (selectedReflection === 'WANT' && t.reflection !== 'WANT') return false;
      if (selectedReflection === 'UNREFLECTED' && t.reflection) return false;

      // 4. Bank
      if (selectedBank !== 'ALL' && t.bankName !== selectedBank) {
        return false;
      }

      // 5. Debit / Credit
      if (selectedType !== 'ALL' && t.type !== selectedType) {
        return false;
      }

      // 6. Min Amount
      if (minAmount && !isNaN(Number(minAmount)) && t.amount < Number(minAmount)) {
        return false;
      }

      // 7. Max Amount
      if (maxAmount && !isNaN(Number(maxAmount)) && t.amount > Number(maxAmount)) {
        return false;
      }

      return true;
    });
  }, [
    transactions,
    searchQuery,
    selectedCategory,
    selectedReflection,
    selectedBank,
    selectedType,
    minAmount,
    maxAmount
  ]);

  // Sorting
  const sortedTransactions = useMemo(() => {
    const list = [...filteredTransactions];
    switch (sortBy) {
      case 'newest':
        return list.sort((a, b) => b.timestamp - a.timestamp);
      case 'oldest':
        return list.sort((a, b) => a.timestamp - b.timestamp);
      case 'highest':
        return list.sort((a, b) => b.amount - a.amount);
      case 'lowest':
        return list.sort((a, b) => a.amount - b.amount);
      default:
        return list;
    }
  }, [filteredTransactions, sortBy]);

  // Paginated display subset for high-performance rendering
  const paginatedTransactions = useMemo(() => {
    return sortedTransactions.slice(0, visibleCount);
  }, [sortedTransactions, visibleCount]);

  const hasMore = visibleCount < sortedTransactions.length;

  const totalInflow = filteredTransactions
    .filter((t) => t.type === 'CREDIT' && t.category !== 'SELF_TRANSFER')
    .reduce((sum, t) => sum + t.amount, 0);
  const totalOutflow = filteredTransactions
    .filter((t) => t.type === 'DEBIT' && t.category !== 'SELF_TRANSFER')
    .reduce((sum, t) => sum + t.amount, 0);
  const netDiff = totalInflow - totalOutflow;
  const categorizedCount = filteredTransactions.filter((t) => t.category !== 'OTHER').length;
  const categorizedPct =
    filteredTransactions.length > 0
      ? Math.round((categorizedCount / filteredTransactions.length) * 100)
      : 100;

  const activeFilterCount =
    (selectedCategory !== 'ALL' ? 1 : 0) +
    (selectedReflection !== 'ALL' ? 1 : 0) +
    (selectedBank !== 'ALL' ? 1 : 0) +
    (selectedType !== 'ALL' ? 1 : 0) +
    (minAmount ? 1 : 0) +
    (maxAmount ? 1 : 0) +
    (searchQuery ? 1 : 0);

  const handleResetFilters = () => {
    setSearchQuery('');
    setSelectedCategory('ALL');
    setSelectedReflection('ALL');
    setSelectedBank('ALL');
    setSelectedType('ALL');
    setMinAmount('');
    setMaxAmount('');
    setSortBy('newest');
    setVisibleCount(ITEMS_PER_PAGE);
  };

  const customCategories = useMemo(() => getCustomCategories(), [transactions]);

  return (
    <div className="space-y-6 pb-16 w-full">
      {/* Calm Editorial Header */}
      <section
        aria-labelledby="money-page-heading"
        className="bg-[#F7F5EF] rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] flex flex-col sm:flex-row sm:items-end justify-between gap-4"
      >
        <div className="max-w-2xl space-y-1.5">
          <p className="text-xs font-semibold text-[#24372F]/80">
            Wealth Habits <span aria-hidden="true">·</span> Money
          </p>
          <h1
            id="money-page-heading"
            className="font-editorial text-2xl sm:text-3xl font-bold text-[#24372F] tracking-tight"
          >
            Money &amp; Transaction Ledger
          </h1>
          <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
            Review inflows, expenses, and internal transfers across your recorded accounts.
          </p>
        </div>
        <p className="text-xs text-[#292D2A]/70 tabular-nums shrink-0">
          {filteredTransactions.length} of {transactions.length} record
          {transactions.length === 1 ? '' : 's'}
        </p>
      </section>

      {/* Unified Financial Summary Ribbon */}
      <section
        aria-label="Filtered financial summary"
        className="bg-white rounded-3xl p-5 sm:p-6 lg:p-8 border border-[#E8EAE4]"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6">
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-medium text-[#292D2A]/70">Total Income</p>
            <p className="text-xl xl:text-2xl font-bold text-[#24372F] tabular-nums tracking-tight leading-tight break-words">
              {formatNaira(totalInflow)}
            </p>
            <p className="text-[11px] text-[#292D2A]/60">Credits excl. internal transfers</p>
          </div>

          <div className="min-w-0 space-y-1 pt-4 border-t border-[#E8EAE4] sm:pt-0 sm:border-t-0 sm:border-l sm:border-[#E8EAE4] sm:pl-6">
            <p className="text-xs font-medium text-[#292D2A]/70">Total Expenses</p>
            <p className="text-xl xl:text-2xl font-bold text-[#292D2A] tabular-nums tracking-tight leading-tight break-words">
              {formatNaira(totalOutflow)}
            </p>
            <p className="text-[11px] text-[#292D2A]/60">Debits excl. internal transfers</p>
          </div>

          <div className="min-w-0 space-y-1 pt-4 border-t border-[#E8EAE4] sm:pt-5 lg:pt-0 lg:border-t-0 lg:border-l lg:border-[#E8EAE4] lg:pl-6">
            <p className="text-xs font-medium text-[#292D2A]/70">Net Flow</p>
            <p
              className={`text-xl xl:text-2xl font-bold tabular-nums tracking-tight leading-tight break-words ${
                netDiff >= 0 ? 'text-[#24372F]' : 'text-[#9A4A2E]'
              }`}
            >
              {netDiff > 0 ? '+' : netDiff < 0 ? '-' : ''}
              {formatNaira(Math.abs(netDiff))}
            </p>
            <p className="text-[11px] text-[#292D2A]/60">
              {netDiff > 0 ? 'Net surplus' : netDiff < 0 ? 'Net deficit' : 'Balanced'}
            </p>
          </div>

          <div className="min-w-0 space-y-1 pt-4 border-t border-[#E8EAE4] sm:pt-5 sm:border-l sm:border-[#E8EAE4] sm:pl-6 lg:pt-0 lg:border-t-0 lg:pl-6">
            <p className="text-xs font-medium text-[#292D2A]/70">Categorised</p>
            <p className="text-xl xl:text-2xl font-bold text-[#24372F] tabular-nums tracking-tight leading-tight break-words">
              {categorizedPct}%
            </p>
            <p className="text-[11px] text-[#292D2A]/60 tabular-nums">
              {categorizedCount} of {filteredTransactions.length} classified
            </p>
          </div>
        </div>
      </section>

      {/* Discreet Historical & Cross-Account Internal Transfer Review Banner */}
      {totalReviewSuggestionCount > 0 &&
        (onConfirmHistoricalTransfers || onConfirmCrossAccountPairs) && (
          <div className="bg-white rounded-2xl px-5 py-4 border border-[#A9B9A5]/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0">
                <ArrowLeftRight className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-semibold text-[#24372F]">
                  {suggestedPairs.length > 0 && suggestedTransfers.length > 0
                    ? `${suggestedPairs.length} matched transfer pair${suggestedPairs.length === 1 ? '' : 's'} and ${suggestedTransfers.length} individual transfer${suggestedTransfers.length === 1 ? '' : 's'} to review`
                    : suggestedPairs.length > 0
                      ? `${suggestedPairs.length} cross-account transfer pair${suggestedPairs.length === 1 ? '' : 's'} detected`
                      : `${suggestedTransfers.length} past transaction${suggestedTransfers.length === 1 ? '' : 's'} may be internal transfers`}
                </p>
                <p className="text-xs text-[#292D2A]/70 mt-0.5">
                  Review and confirm before excluding them from income and spending totals.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleOpenTransferReview}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2.5 sm:py-2 rounded-xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-xs font-semibold transition-colors flex items-center justify-center gap-2 sm:whitespace-nowrap shrink-0 tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
            >
              <span>Review Suggested Internal Transfers</span>
              <span className="px-1.5 py-0.5 rounded-md bg-[#F7F5EF]/15 text-[#F7F5EF] text-[11px] font-bold">
                {totalReviewSuggestionCount}
              </span>
            </button>
          </div>
        )}

      {/* Search and Filters Panel */}
      <section
        aria-label="Search and filter transactions"
        className="bg-white rounded-3xl p-5 sm:p-6 border border-[#E8EAE4] space-y-4"
      >
        {/* Search Bar, Filter Toggle & Sort */}
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-[#292D2A]/45 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search description, bank, or amount..."
              aria-label="Search transactions"
              className="w-full pl-10 pr-9 py-2.5 rounded-xl border border-[#E8EAE4] bg-[#F7F5EF] text-xs sm:text-sm text-[#292D2A] placeholder-[#292D2A]/45 focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 focus:border-[#24372F]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-3 top-1/2 -translate-y-1/2 text-[#292D2A]/50 hover:text-[#24372F] p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowAdvancedFilters(!showAdvancedFilters)}
            className={`px-3.5 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-colors border whitespace-nowrap shrink-0 ${
              showAdvancedFilters || activeFilterCount > 0
                ? 'bg-[#24372F] text-[#F7F5EF] border-[#24372F]'
                : 'bg-[#F7F5EF] border-[#E8EAE4] text-[#24372F] hover:bg-[#E8EAE4]'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}</span>
          </button>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            aria-label="Sort transactions"
            className="px-3 py-2.5 rounded-xl border border-[#E8EAE4] bg-[#F7F5EF] text-xs font-semibold text-[#24372F] focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 shrink-0"
          >
            <option value="newest">Newest First</option>
            <option value="oldest">Oldest First</option>
            <option value="highest">Highest Amount</option>
            <option value="lowest">Lowest Amount</option>
          </select>
        </div>

        {/* Collapsible Advanced Filters Tray */}
        {showAdvancedFilters && (
          <div className="pt-4 pb-1 border-t border-[#E8EAE4] grid grid-cols-1 sm:grid-cols-3 gap-3.5 text-xs">
            <div>
              <label className="block text-[11px] font-semibold text-[#292D2A]/70 mb-1.5">
                Bank / Provider
              </label>
              <select
                value={selectedBank}
                onChange={(e) => setSelectedBank(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-[#E8EAE4] bg-[#F7F5EF] text-[#292D2A] text-xs font-medium focus:outline-none focus:border-[#24372F]"
              >
                <option value="ALL">All Banks &amp; Apps</option>
                {availableBanks.map((bank) => (
                  <option key={bank} value={bank}>
                    {bank}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#292D2A]/70 mb-1.5">
                Direction
              </label>
              <select
                value={selectedType}
                onChange={(e) => setSelectedType(e.target.value as typeof selectedType)}
                className="w-full px-3 py-2 rounded-xl border border-[#E8EAE4] bg-[#F7F5EF] text-[#292D2A] text-xs font-medium focus:outline-none focus:border-[#24372F]"
              >
                <option value="ALL">All (Income &amp; Expenses)</option>
                <option value="DEBIT">Expenses Only (-)</option>
                <option value="CREDIT">Income Only (+)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#292D2A]/70 mb-1.5">
                Amount Range (₦)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  placeholder="Min"
                  value={minAmount}
                  onChange={(e) => setMinAmount(e.target.value)}
                  className="w-1/2 px-2.5 py-2 rounded-xl border border-[#E8EAE4] bg-[#F7F5EF] text-xs text-[#292D2A] tabular-nums focus:outline-none focus:border-[#24372F]"
                />
                <span className="text-[#292D2A]/45">–</span>
                <input
                  type="number"
                  placeholder="Max"
                  value={maxAmount}
                  onChange={(e) => setMaxAmount(e.target.value)}
                  className="w-1/2 px-2.5 py-2 rounded-xl border border-[#E8EAE4] bg-[#F7F5EF] text-xs text-[#292D2A] tabular-nums focus:outline-none focus:border-[#24372F]"
                />
              </div>
            </div>

            {activeFilterCount > 0 && (
              <div className="sm:col-span-3 flex justify-end pt-1">
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="text-xs font-semibold text-[#9A4A2E] hover:underline"
                >
                  Reset all filters
                </button>
              </div>
            )}
          </div>
        )}

        {/* Category Filter Strip */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs">
          <button
            type="button"
            onClick={() => setSelectedCategory('ALL')}
            className={`px-3 py-1.5 rounded-xl font-medium whitespace-nowrap transition-colors border shrink-0 ${
              selectedCategory === 'ALL'
                ? 'bg-[#24372F] text-[#F7F5EF] border-[#24372F]'
                : 'bg-[#F7F5EF] text-[#292D2A]/75 border-[#E8EAE4] hover:bg-[#E8EAE4] hover:text-[#24372F]'
            }`}
          >
            All Categories
          </button>

          {PRIMARY_CATEGORY_KEYS.map((key) => {
            const cat = TRANSACTION_CATEGORIES[key];
            return (
              <button
                type="button"
                key={key}
                onClick={() => setSelectedCategory(key)}
                className={`px-3 py-1.5 rounded-xl font-medium whitespace-nowrap flex items-center gap-1.5 transition-colors border shrink-0 ${
                  selectedCategory === key
                    ? 'bg-[#24372F] text-[#F7F5EF] border-[#24372F]'
                    : 'bg-[#F7F5EF] text-[#292D2A]/75 border-[#E8EAE4] hover:bg-[#E8EAE4] hover:text-[#24372F]'
                }`}
              >
                <span>{cat.emoji}</span>
                <span>{cat.displayName}</span>
              </button>
            );
          })}

          {customCategories.map((cat) => (
            <button
              type="button"
              key={cat.key}
              onClick={() => setSelectedCategory(cat.key)}
              className={`px-3 py-1.5 rounded-xl font-medium whitespace-nowrap flex items-center gap-1.5 transition-colors border shrink-0 ${
                selectedCategory === cat.key
                  ? 'bg-[#24372F] text-[#F7F5EF] border-[#24372F]'
                  : 'bg-[#F7F5EF] text-[#292D2A]/75 border-[#E8EAE4] hover:bg-[#E8EAE4] hover:text-[#24372F]'
              }`}
            >
              <span>{cat.emoji}</span>
              <span>{cat.displayName}</span>
            </button>
          ))}
        </div>

        {/* Reflection Filter Row */}
        <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-[#E8EAE4] text-xs">
          <span className="text-xs font-medium text-[#292D2A]/65 mr-1">Reflection:</span>

          <button
            type="button"
            onClick={() => setSelectedReflection('ALL')}
            className={`px-3 py-1 rounded-xl font-medium transition-colors tabular-nums ${
              selectedReflection === 'ALL'
                ? 'bg-[#E8EAE4] text-[#24372F] font-semibold'
                : 'text-[#292D2A]/70 hover:bg-[#F7F5EF]'
            }`}
          >
            All ({transactions.length})
          </button>

          <button
            type="button"
            onClick={() => setSelectedReflection('NEED')}
            className={`px-3 py-1 rounded-xl font-medium transition-colors tabular-nums ${
              selectedReflection === 'NEED'
                ? 'bg-[#24372F] text-[#F7F5EF] font-semibold'
                : 'text-[#292D2A]/70 hover:bg-[#F7F5EF]'
            }`}
          >
            Needs ({transactions.filter((t) => t.reflection === 'NEED').length})
          </button>

          <button
            type="button"
            onClick={() => setSelectedReflection('WANT')}
            className={`px-3 py-1 rounded-xl font-medium transition-colors tabular-nums ${
              selectedReflection === 'WANT'
                ? 'bg-[#D6BE91] text-[#292D2A] font-semibold'
                : 'text-[#292D2A]/70 hover:bg-[#F7F5EF]'
            }`}
          >
            Wants ({transactions.filter((t) => t.reflection === 'WANT').length})
          </button>

          <button
            type="button"
            onClick={() => setSelectedReflection('UNREFLECTED')}
            className={`px-3 py-1 rounded-xl font-medium transition-colors tabular-nums ${
              selectedReflection === 'UNREFLECTED'
                ? 'bg-[#E8EAE4] text-[#24372F] font-semibold'
                : 'text-[#292D2A]/70 hover:bg-[#F7F5EF]'
            }`}
          >
            Unreflected ({transactions.filter((t) => !t.reflection).length})
          </button>

          <span className="text-xs text-[#292D2A]/60 sm:ml-auto tabular-nums">
            Showing {paginatedTransactions.length} of {sortedTransactions.length}
          </span>
        </div>
      </section>

      {/* Transaction Ledger */}
      {sortedTransactions.length === 0 ? (
        <div className="bg-white rounded-3xl p-10 border border-[#E8EAE4] text-center space-y-3">
          <div className="w-11 h-11 rounded-2xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F]/70 flex items-center justify-center mx-auto">
            <Filter className="w-5 h-5" />
          </div>
          <h2 className="font-editorial text-lg font-bold text-[#24372F]">
            No Transactions Found
          </h2>
          <p className="text-xs sm:text-sm text-[#292D2A]/70 max-w-sm mx-auto">
            {activeFilterCount > 0
              ? 'Try adjusting your search keywords or active filter criteria.'
              : 'No transactions recorded yet. Use the + button to paste a bank alert, import a statement, or log an entry.'}
          </p>
          {activeFilterCount > 0 && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="mt-1 min-h-[44px] sm:min-h-[38px] px-5 py-2.5 sm:py-2 rounded-xl bg-[#24372F] text-[#F7F5EF] text-xs font-semibold hover:bg-[#292D2A] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
            >
              Clear All Filters
            </button>
          )}
        </div>
      ) : (
        <section
          aria-label="Transaction ledger"
          className="bg-white rounded-3xl border border-[#E8EAE4] divide-y divide-[#E8EAE4] overflow-hidden"
        >
          {paginatedTransactions.map((tx) => {
            const categoryInfo = getCategoryDisplay(tx.category);
            const dateStr = formatLegDateTime(tx.timestamp);
            const acctSuffix = normalizeAccountIdentifier(tx.accountIdentifier);
            const providerLabel = tx.bankName
              ? acctSuffix
                ? `${tx.bankName} (••${acctSuffix})`
                : tx.bankName
              : acctSuffix
                ? `Account ••${acctSuffix}`
                : null;
            const isSelfTransfer = tx.category === 'SELF_TRANSFER';
            const directionLabel = isSelfTransfer
              ? 'Internal transfer'
              : tx.type === 'CREDIT'
                ? 'Income'
                : 'Expense';

            return (
              <div
                key={tx.id}
                className="p-4 sm:px-6 sm:py-4 hover:bg-[#F7F5EF]/50 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3.5"
              >
                {/* Left: Category Icon, Description & Metadata */}
                <div className="flex items-start gap-3.5 min-w-0 flex-1">
                  <div className="w-10 h-10 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center text-lg shrink-0 mt-0.5">
                    {categoryInfo.emoji}
                  </div>

                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="font-semibold text-sm text-[#292D2A] leading-snug break-words sm:truncate">
                      {tx.narration}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#292D2A]/65 tabular-nums">
                      <span>{dateStr}</span>

                      {providerLabel && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-[#292D2A]/80">{providerLabel}</span>
                        </>
                      )}

                      <span aria-hidden="true">·</span>
                      <span>{formatSourceLabel(tx.source)}</span>

                      <span aria-hidden="true">·</span>
                      {editingCategoryId === tx.id ? (
                        <span
                          ref={categoryEditorRef}
                          className="inline-flex flex-wrap items-center gap-2"
                        >
                          <select
                            ref={categorySelectRef}
                            value={tx.category}
                            aria-label={`Change category for ${tx.narration}`}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                handleCancelCategoryEdit(tx.id);
                              }
                            }}
                            onChange={(e) => {
                              const newCat = e.target.value as CategoryKey;
                              onUpdateCategory(tx.id, newCat);
                              if (tx.narration && tx.narration.trim().length >= 3) {
                                learnCategoryRule(tx.narration, newCat);
                              }
                              restoreCategoryFocusIdRef.current = tx.id;
                              setEditingCategoryId(null);
                            }}
                            className="min-h-[44px] sm:min-h-[34px] max-w-full text-xs font-semibold bg-[#F7F5EF] border border-[#24372F] rounded-lg px-2.5 py-2 sm:px-2 sm:py-1 text-[#24372F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]/35"
                          >
                            <optgroup label="Standard Categories">
                              {PRIMARY_CATEGORY_KEYS.map((key) => {
                                const cat = TRANSACTION_CATEGORIES[key];
                                return (
                                  <option key={key} value={key}>
                                    {cat.emoji} {cat.displayName}
                                  </option>
                                );
                              })}
                            </optgroup>
                            {customCategories.length > 0 && (
                              <optgroup label="Custom Categories">
                                {customCategories.map((cat) => (
                                  <option key={cat.key} value={cat.key}>
                                    {cat.emoji} {cat.displayName}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>

                          <button
                            type="button"
                            onClick={() => handleCancelCategoryEdit(tx.id)}
                            aria-label={`Cancel editing category for ${tx.narration}`}
                            className="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-0 px-3.5 py-2 sm:px-2.5 sm:py-1 rounded-lg bg-[#F7F5EF] hover:bg-[#E8EAE4] border border-[#E8EAE4] text-xs font-medium text-[#292D2A]/80 hover:text-[#24372F] transition-colors inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          ref={(el) => {
                            if (el) {
                              categoryButtonRefs.current.set(tx.id, el);
                            } else {
                              categoryButtonRefs.current.delete(tx.id);
                            }
                          }}
                          type="button"
                          onClick={() => setEditingCategoryId(tx.id)}
                          title="Edit category"
                          className="inline-flex items-center gap-1.5 min-h-[44px] sm:min-h-[32px] px-2 -mx-2 -my-1.5 sm:my-0 rounded-lg text-[#24372F] font-medium hover:underline hover:bg-[#F7F5EF] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                        >
                          <span>{categoryInfo.displayName}</span>
                          <Pencil className="w-3 h-3 text-[#24372F]/60 shrink-0" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Right: Amount, Direction Label, Need/Want & Delete */}
                <div className="flex flex-wrap items-center justify-between sm:justify-end gap-3 sm:gap-4 pt-3 sm:pt-0 border-t sm:border-t-0 border-[#E8EAE4] shrink-0">
                  <div className="text-left sm:text-right tabular-nums">
                    <p
                      className={`text-sm sm:text-base font-bold ${
                        isSelfTransfer
                          ? 'text-[#292D2A]/75'
                          : tx.type === 'CREDIT'
                            ? 'text-[#24372F]'
                            : 'text-[#292D2A]'
                      }`}
                    >
                      {tx.type === 'CREDIT' ? '+' : '-'}
                      {formatNaira(tx.amount)}
                    </p>
                    <p className="text-[11px] text-[#292D2A]/60">{directionLabel}</p>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => onToggleReflection(tx, 'NEED')}
                        title="Mark as Need"
                        className={`min-h-[44px] min-w-[56px] sm:min-h-[36px] sm:min-w-0 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-xl text-xs font-semibold transition-colors border inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                          tx.reflection === 'NEED'
                            ? 'bg-[#24372F] text-[#F7F5EF] border-[#24372F]'
                            : 'bg-[#F7F5EF] text-[#292D2A]/75 border-[#E8EAE4] hover:border-[#A9B9A5] hover:text-[#24372F]'
                        }`}
                      >
                        Need
                      </button>

                      <button
                        type="button"
                        onClick={() => onToggleReflection(tx, 'WANT')}
                        title="Mark as Want"
                        className={`min-h-[44px] min-w-[56px] sm:min-h-[36px] sm:min-w-0 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-xl text-xs font-semibold transition-colors border inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                          tx.reflection === 'WANT'
                            ? 'bg-[#D6BE91] text-[#292D2A] border-[#D6BE91]'
                            : 'bg-[#F7F5EF] text-[#292D2A]/75 border-[#E8EAE4] hover:border-[#D6BE91] hover:text-[#292D2A]'
                        }`}
                      >
                        Want
                      </button>
                    </div>

                    <div className="pl-3 border-l border-[#E8EAE4] shrink-0">
                      <button
                        type="button"
                        onClick={(e) => handleRequestDelete(tx, e.currentTarget)}
                        title="Delete transaction"
                        aria-label={`Delete transaction: ${tx.narration}`}
                        className="min-h-[44px] min-w-[44px] sm:min-h-[38px] sm:min-w-[38px] inline-flex items-center justify-center p-2.5 sm:p-2 rounded-xl text-[#292D2A]/55 hover:text-[#9A4A2E] hover:bg-[#F7F5EF] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* Load More Pagination Button */}
      {hasMore && (
        <div className="pt-2 text-center">
          <button
            type="button"
            onClick={() => setVisibleCount((prev) => prev + ITEMS_PER_PAGE)}
            className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-6 py-2.5 rounded-xl bg-white border border-[#E8EAE4] text-xs font-semibold text-[#24372F] hover:bg-[#E8EAE4]/60 transition-colors tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
          >
            Load More Transactions ({sortedTransactions.length - visibleCount} remaining)
          </button>
        </div>
      )}

      {/* User-Confirmed Historical Internal Transfer & Cross-Account Pair Review Modal */}
      {isTransferReviewOpen && totalReviewSuggestionCount > 0 && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="historical-transfer-review-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-[#292D2A]/40 backdrop-blur-sm"
        >
          <div className="bg-white rounded-3xl max-w-4xl w-full p-4 sm:p-7 border border-[#E8EAE4] max-h-[88vh] flex flex-col">
            <div className="flex items-start justify-between gap-3 pb-4 border-b border-[#E8EAE4]">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0">
                  <ArrowLeftRight className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3
                    id="historical-transfer-review-title"
                    className="font-editorial text-lg sm:text-xl font-bold text-[#24372F]"
                  >
                    Review Suggested Internal Transfers
                  </h3>
                  <p className="text-xs text-[#292D2A]/70 mt-0.5">
                    Confirm matched account pairs or individual transfers to mark them as Internal / Self Transfer. Both records stay visible in your ledger.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleCloseTransferReview}
                aria-label="Close review modal"
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2.5 -mr-1.5 -mt-1.5 rounded-xl text-[#292D2A]/60 hover:bg-[#F7F5EF] hover:text-[#24372F] transition-colors shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 py-2 sm:py-2.5 text-xs border-b border-[#E8EAE4]">
              <span className="font-semibold text-[#24372F] tabular-nums">
                {totalSelectedCount} of {totalReviewSuggestionCount} selected
              </span>
              <div className="flex items-center gap-1.5 sm:gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const allSelected =
                      selectedPairIds.size === suggestedPairs.length &&
                      selectedTransferIds.size === suggestedTransfers.length;
                    if (allSelected) {
                      setSelectedPairIds(new Set());
                      setSelectedTransferIds(new Set());
                    } else {
                      setSelectedPairIds(
                        new Set(
                          suggestedPairs.map((pair) =>
                            getTransferPairId(pair.debitTransactionId, pair.creditTransactionId)
                          )
                        )
                      );
                      setSelectedTransferIds(new Set(suggestedTransfers.map((tx) => tx.id)));
                    }
                  }}
                  className="min-h-[44px] sm:min-h-[34px] px-2.5 py-2 sm:py-1 rounded-lg font-semibold text-[#24372F] hover:bg-[#F7F5EF] hover:underline transition-colors inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                >
                  {selectedPairIds.size === suggestedPairs.length &&
                  selectedTransferIds.size === suggestedTransfers.length
                    ? 'Clear selection'
                    : 'Select all'}
                </button>
                <button
                  type="button"
                  onClick={handleDismissAllSuggestions}
                  className="min-h-[44px] sm:min-h-[34px] px-2.5 py-2 sm:py-1 rounded-lg font-semibold text-[#292D2A]/70 hover:text-[#24372F] hover:bg-[#F7F5EF] hover:underline transition-colors inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                >
                  Dismiss all
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto space-y-4 py-3 pr-1">
              {/* Section 1: Cross-Account Transfer Pairs */}
              {suggestedPairs.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-semibold text-[#24372F]">
                      Matched Cross-Account Transfer Pairs ({suggestedPairs.length})
                    </h4>
                    <span className="text-[11px] text-[#292D2A]/65">
                      Selecting a pair updates both legs together
                    </span>
                  </div>

                  {suggestedPairs.map((pair) => {
                    const pairId = getTransferPairId(
                      pair.debitTransactionId,
                      pair.creditTransactionId
                    );
                    const isSelected = selectedPairIds.has(pairId);
                    const selfTransferCat = TRANSACTION_CATEGORIES.SELF_TRANSFER;
                    const debitExistingCat = getCategoryDisplay(pair.debitCategory);
                    const creditExistingCat = getCategoryDisplay(pair.creditCategory);
                    const sendingLabel = formatAccountLabel(
                      pair.debitTransaction,
                      'Sending account'
                    );
                    const receivingLabel = formatAccountLabel(
                      pair.creditTransaction,
                      'Receiving account'
                    );

                    return (
                      <div
                        key={pairId}
                        className={`p-3.5 sm:p-4 rounded-2xl border transition-colors space-y-3 ${
                          isSelected
                            ? 'bg-[#E8EAE4]/55 border-[#24372F]'
                            : 'bg-[#F7F5EF] border-[#E8EAE4]'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                          <label className="flex items-center gap-3 min-w-0 flex-1 min-h-[44px] sm:min-h-[36px] py-1 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => handleTogglePairSelection(pairId)}
                              aria-label={`Select transfer pair ${sendingLabel} to ${receivingLabel}`}
                              className="w-4 h-4 rounded border-[#A9B9A5] text-[#24372F] focus:ring-[#24372F] shrink-0"
                            />
                            <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                              <span className="text-xs sm:text-sm font-bold text-[#292D2A]">
                                {sendingLabel}
                              </span>
                              <ArrowRight className="w-3.5 h-3.5 text-[#24372F] shrink-0" />
                              <span className="text-xs sm:text-sm font-bold text-[#292D2A]">
                                {receivingLabel}
                              </span>
                              <span className="text-[11px] font-medium text-[#24372F]/75">
                                <span aria-hidden="true">· </span>
                                {pair.confidence === 'high' ? 'High confidence' : 'Suggested pair'}
                              </span>
                            </div>
                          </label>

                          <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                            <span className="text-sm font-bold text-[#24372F] tabular-nums">
                              {formatExactNaira(pair.debitTransaction.amount)}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleDismissPairs([pairId])}
                              className="min-h-[44px] min-w-[44px] sm:min-h-[34px] px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-xl border border-[#E8EAE4] bg-white text-xs sm:text-[11px] font-medium text-[#292D2A]/80 hover:text-[#24372F] hover:bg-[#E8EAE4]/60 transition-colors inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                            >
                              Dismiss
                            </button>
                          </div>
                        </div>

                        {/* Two-leg comparison (stacks vertically on narrow screens) */}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                          {/* Sending / Debit Leg */}
                          <div className="bg-white rounded-xl p-3 border border-[#E8EAE4] space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold text-[#9A4A2E]">
                                Sending · Debit
                              </span>
                              <span className="text-xs font-bold text-[#292D2A] tabular-nums">
                                -{formatExactNaira(pair.debitTransaction.amount)}
                              </span>
                            </div>
                            <p className="text-xs font-semibold text-[#292D2A]">
                              {sendingLabel}
                            </p>
                            <p className="text-[11px] text-[#292D2A]/65 tabular-nums">
                              {formatLegDateTime(pair.debitTransaction.timestamp)}
                            </p>
                            <p className="text-xs text-[#292D2A]/85 break-words">
                              {pair.debitTransaction.narration}
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] pt-1">
                              {pair.debitCategory === 'SELF_TRANSFER' ? (
                                <span className="px-2 py-0.5 rounded-lg bg-[#E8EAE4] text-[#24372F] font-semibold">
                                  {selfTransferCat.emoji} Already {selfTransferCat.displayName}
                                </span>
                              ) : (
                                <>
                                  <span className="px-2 py-0.5 rounded-lg bg-[#F7F5EF] border border-[#E8EAE4] text-[#292D2A]/80 font-medium">
                                    {debitExistingCat.emoji} {debitExistingCat.displayName}
                                  </span>
                                  <ArrowRight className="w-3 h-3 text-[#24372F]/60 shrink-0" />
                                  <span className="px-2 py-0.5 rounded-lg bg-[#E8EAE4] text-[#24372F] font-semibold">
                                    {selfTransferCat.emoji} {selfTransferCat.displayName}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>

                          {/* Receiving / Credit Leg */}
                          <div className="bg-white rounded-xl p-3 border border-[#E8EAE4] space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold text-[#24372F]">
                                Receiving · Credit
                              </span>
                              <span className="text-xs font-bold text-[#24372F] tabular-nums">
                                +{formatExactNaira(pair.creditTransaction.amount)}
                              </span>
                            </div>
                            <p className="text-xs font-semibold text-[#292D2A]">
                              {receivingLabel}
                            </p>
                            <p className="text-[11px] text-[#292D2A]/65 tabular-nums">
                              {formatLegDateTime(pair.creditTransaction.timestamp)}
                            </p>
                            <p className="text-xs text-[#292D2A]/85 break-words">
                              {pair.creditTransaction.narration}
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] pt-1">
                              {pair.creditCategory === 'SELF_TRANSFER' ? (
                                <span className="px-2 py-0.5 rounded-lg bg-[#E8EAE4] text-[#24372F] font-semibold">
                                  {selfTransferCat.emoji} Already {selfTransferCat.displayName}
                                </span>
                              ) : (
                                <>
                                  <span className="px-2 py-0.5 rounded-lg bg-[#F7F5EF] border border-[#E8EAE4] text-[#292D2A]/80 font-medium">
                                    {creditExistingCat.emoji} {creditExistingCat.displayName}
                                  </span>
                                  <ArrowRight className="w-3 h-3 text-[#24372F]/60 shrink-0" />
                                  <span className="px-2 py-0.5 rounded-lg bg-[#E8EAE4] text-[#24372F] font-semibold">
                                    {selfTransferCat.emoji} {selfTransferCat.displayName}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <p className="text-[11px] text-[#292D2A]/80 bg-white rounded-lg px-3 py-2 border border-[#E8EAE4]">
                          <span className="font-semibold text-[#24372F]">Why suggested: </span>
                          {pair.reason}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Section 2: Individual Historical Internal Transfer Suggestions */}
              {suggestedTransfers.length > 0 && (
                <div className="space-y-2.5">
                  {suggestedPairs.length > 0 && (
                    <h4 className="text-xs font-semibold text-[#24372F] pt-1">
                      Individual Transfer Suggestions ({suggestedTransfers.length})
                    </h4>
                  )}

                  {suggestedTransfers.map((tx) => {
                    const isSelected = selectedTransferIds.has(tx.id);
                    const existingCategory = getCategoryDisplay(tx.category);
                    const suggestedCategory = TRANSACTION_CATEGORIES.SELF_TRANSFER;
                    const dateLabel = formatLegDateTime(tx.timestamp);

                    return (
                      <div
                        key={tx.id}
                        className={`p-3.5 rounded-2xl border transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                          isSelected
                            ? 'bg-[#E8EAE4]/55 border-[#24372F]'
                            : 'bg-[#F7F5EF] border-[#E8EAE4]'
                        }`}
                      >
                        <label className="flex items-start gap-3 min-w-0 flex-1 min-h-[44px] py-0.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => handleToggleTransferSelection(tx.id)}
                            className="w-4 h-4 mt-0.5 rounded border-[#A9B9A5] text-[#24372F] focus:ring-[#24372F] shrink-0"
                          />
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs sm:text-sm font-semibold text-[#292D2A] break-words">
                                {tx.narration}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#292D2A]/65 tabular-nums">
                              <span>{dateLabel}</span>
                              <span aria-hidden="true">·</span>
                              <span>{tx.bankName || 'Bank / Account'}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] pt-0.5">
                              <span className="px-2 py-0.5 rounded-lg bg-white border border-[#E8EAE4] text-[#292D2A]/80 font-medium">
                                {existingCategory.emoji} {existingCategory.displayName}
                              </span>
                              <ArrowRight className="w-3 h-3 text-[#24372F]/60 shrink-0" />
                              <span className="px-2 py-0.5 rounded-lg bg-[#E8EAE4] text-[#24372F] font-semibold">
                                {suggestedCategory.emoji} {suggestedCategory.displayName}
                              </span>
                            </div>
                          </div>
                        </label>

                        <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-[#E8EAE4]/80">
                          <span
                            className={`text-sm font-bold tabular-nums ${
                              tx.type === 'CREDIT' ? 'text-[#24372F]' : 'text-[#292D2A]'
                            }`}
                          >
                            {tx.type === 'CREDIT' ? '+' : '-'}
                            {formatExactNaira(tx.amount)}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleDismissSuggestions([tx.id])}
                            className="min-h-[44px] min-w-[44px] sm:min-h-[34px] px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-xl border border-[#E8EAE4] bg-white text-xs sm:text-[11px] font-medium text-[#292D2A]/80 hover:text-[#24372F] hover:bg-[#E8EAE4]/60 transition-colors inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="pt-4 border-t border-[#E8EAE4] flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5">
              <button
                type="button"
                onClick={handleCloseTransferReview}
                className="w-full sm:w-auto min-h-[44px] px-4 py-2.5 rounded-xl border border-[#E8EAE4] text-sm sm:text-xs font-semibold text-[#292D2A]/80 hover:bg-[#F7F5EF] hover:text-[#24372F] transition-colors inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={totalSelectedCount === 0}
                onClick={handleConfirmSelectedTransfers}
                className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 rounded-xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-sm sm:text-xs font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
              >
                <Check className="w-4 h-4" />
                <span>Confirm Reclassification ({totalSelectedCount})</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Transaction Deletion Confirmation Dialog */}
      {transactionToDelete && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="delete-transaction-title"
          aria-describedby="delete-transaction-description"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              handleCancelDelete();
            }
          }}
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-[#292D2A]/40 backdrop-blur-sm"
        >
          <div className="bg-white rounded-3xl max-w-md w-full p-5 sm:p-6 border border-[#E8EAE4] space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <h3
                  id="delete-transaction-title"
                  className="font-editorial text-lg sm:text-xl font-bold text-[#24372F]"
                >
                  Delete this transaction?
                </h3>
                <p
                  id="delete-transaction-description"
                  className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed"
                >
                  This will remove the selected record from your ledger. You can review the details
                  below before confirming.
                </p>
              </div>
              <button
                type="button"
                onClick={handleCancelDelete}
                aria-label="Close delete confirmation"
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2.5 -mr-1.5 -mt-1.5 rounded-xl text-[#292D2A]/55 hover:text-[#24372F] hover:bg-[#F7F5EF] transition-colors shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-[#F7F5EF] rounded-2xl p-4 border border-[#E8EAE4] space-y-1.5">
              <p className="text-sm font-semibold text-[#292D2A] break-words">
                {transactionToDelete.narration}
              </p>
              <div className="flex items-baseline justify-between gap-3 pt-1">
                <span className="text-xs text-[#292D2A]/65 tabular-nums">
                  {formatLegDateTime(transactionToDelete.timestamp)}
                  {transactionToDelete.bankName ? ` · ${transactionToDelete.bankName}` : ''}
                </span>
                <span
                  className={`text-sm sm:text-base font-bold tabular-nums shrink-0 ${
                    transactionToDelete.type === 'CREDIT'
                      ? 'text-[#24372F]'
                      : 'text-[#292D2A]'
                  }`}
                >
                  {transactionToDelete.type === 'CREDIT' ? '+' : '-'}
                  {formatExactNaira(transactionToDelete.amount)}
                </span>
              </div>
            </div>

            <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5 pt-1">
              <button
                ref={cancelDeleteButtonRef}
                type="button"
                onClick={handleCancelDelete}
                className="w-full sm:w-auto min-h-[44px] px-4 py-2.5 rounded-xl bg-white hover:bg-[#F7F5EF] border border-[#E8EAE4] text-sm sm:text-xs font-semibold text-[#292D2A] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 rounded-xl bg-[#9A4A2E] hover:bg-[#823C24] text-[#F7F5EF] text-sm sm:text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#9A4A2E] focus-visible:ring-offset-2"
              >
                Delete transaction
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
