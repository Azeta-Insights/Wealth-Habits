import React, { useMemo } from 'react';
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Plus
} from 'lucide-react';
import {
  ReflectionType,
  TransactionEntity,
  UserProfile,
  WealthInsight
} from '../types';
import { formatNaira } from '../utils/insightEngine';
import { detectRecurringCharges, RecurringChargeItem } from '../utils/subscriptions';
import { getCategoryDisplay } from '../utils/customCategories';
import {
  getCalendarDayKey,
  normalizeAccountIdentifier,
  normalizeProviderName
} from '../utils/duplicateDetection';

export type HomeSectionId =
  | 'monthly-cash-flow'
  | 'financial-activity'
  | 'personalised-insights'
  | 'recurring-activity';

export interface HomeSectionConfig {
  id: HomeSectionId;
  title: string;
  visible: boolean;
  order: number;
}

export const DEFAULT_HOME_SECTIONS: HomeSectionConfig[] = [
  { id: 'monthly-cash-flow', title: 'Monthly Cash Flow', visible: true, order: 1 },
  { id: 'financial-activity', title: 'Financial Activity', visible: true, order: 2 },
  { id: 'personalised-insights', title: 'Personalised Insights', visible: true, order: 3 },
  { id: 'recurring-activity', title: 'Recurring Activity', visible: true, order: 4 }
];

interface HomeViewProps {
  transactions: TransactionEntity[];
  insights: WealthInsight[];
  userProfile: UserProfile | null;
  sections?: HomeSectionConfig[];
  onAnswerReflection: (
    insightId: string,
    relatedTxId?: number,
    reflection?: ReflectionType
  ) => void;
  onNavigateToAdd: () => void;
  onNavigateToTransactions: () => void;
  onNavigateToInsights: () => void;
}

interface ProviderActivityGroup {
  key: string;
  providerLabel: string;
  maskedAccount: string | null;
  transactionCount: number;
  latestTimestamp: number;
}

function formatCalendarDate(timestamp: number): string {
  const dayKey = getCalendarDayKey(timestamp);
  if (dayKey === 'unknown') return 'Unknown date';
  const [y, m, d] = dayKey.split('-').map(Number);
  const safeDate = new Date(Date.UTC(y, m - 1, d));
  return safeDate.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  });
}

function formatMonthPeriodLabel(referenceDate: Date): { monthTitle: string; rangeLabel: string } {
  const monthTitle = referenceDate.toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric'
  });
  const startLabel = new Date(
    referenceDate.getFullYear(),
    referenceDate.getMonth(),
    1
  ).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const endLabel = referenceDate.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
  return {
    monthTitle,
    rangeLabel: `${startLabel} – ${endLabel}`
  };
}

export const HomeView: React.FC<HomeViewProps> = ({
  transactions,
  insights,
  userProfile,
  sections = DEFAULT_HOME_SECTIONS,
  onAnswerReflection,
  onNavigateToAdd,
  onNavigateToTransactions,
  onNavigateToInsights
}) => {
  const now = useMemo(() => new Date(), []);
  const { monthTitle, rangeLabel } = useMemo(() => formatMonthPeriodLabel(now), [now]);

  // A. Current calendar month cash flow (excluding SELF_TRANSFER)
  const monthlyCashFlow = useMemo(() => {
    const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const currentMonthTxs = transactions.filter((tx) =>
      getCalendarDayKey(tx.timestamp).startsWith(monthPrefix)
    );

    let income = 0;
    let expenses = 0;
    let incomeCount = 0;
    let expenseCount = 0;
    let excludedSelfTransferCount = 0;

    for (const tx of currentMonthTxs) {
      if (tx.category === 'SELF_TRANSFER') {
        excludedSelfTransferCount++;
        continue;
      }
      if (tx.type === 'CREDIT') {
        income += tx.amount;
        incomeCount++;
      } else if (tx.type === 'DEBIT') {
        expenses += tx.amount;
        expenseCount++;
      }
    }

    const net = income - expenses;
    const maxMagnitude = Math.max(income, expenses, 1);
    const incomeBarPct = income > 0 ? Math.max(4, Math.round((income / maxMagnitude) * 100)) : 0;
    const expenseBarPct =
      expenses > 0 ? Math.max(4, Math.round((expenses / maxMagnitude) * 100)) : 0;

    return {
      income,
      expenses,
      net,
      incomeCount,
      expenseCount,
      excludedSelfTransferCount,
      incomeBarPct,
      expenseBarPct
    };
  }, [transactions, now]);

  // B. Financial Activity grouped by recognised provider + masked account identifier
  const financialActivityGroups = useMemo<ProviderActivityGroup[]>(() => {
    const groups = new Map<
      string,
      {
        providerLabelCounts: Map<string, number>;
        maskedAccount: string | null;
        transactionCount: number;
        latestTimestamp: number;
      }
    >();

    for (const tx of transactions) {
      const canonicalProvider = normalizeProviderName(tx.bankName);
      const rawBankLabel = tx.bankName?.trim() || '';
      const displayBankLabel =
        canonicalProvider && rawBankLabel
          ? rawBankLabel
          : rawBankLabel || 'Unspecified Provider';
      const acctSuffix = normalizeAccountIdentifier(tx.accountIdentifier);
      const maskedAccount = acctSuffix ? `•••• ${acctSuffix}` : null;
      const groupKey = `${canonicalProvider || 'unspecified'}::${acctSuffix || 'none'}`;

      const existing = groups.get(groupKey);
      if (existing) {
        existing.transactionCount += 1;
        if (tx.timestamp > existing.latestTimestamp) {
          existing.latestTimestamp = tx.timestamp;
        }
        existing.providerLabelCounts.set(
          displayBankLabel,
          (existing.providerLabelCounts.get(displayBankLabel) || 0) + 1
        );
      } else {
        const labelCounts = new Map<string, number>();
        labelCounts.set(displayBankLabel, 1);
        groups.set(groupKey, {
          providerLabelCounts: labelCounts,
          maskedAccount,
          transactionCount: 1,
          latestTimestamp: tx.timestamp
        });
      }
    }

    return Array.from(groups.entries())
      .map(([key, data]) => {
        let bestLabel = 'Unspecified Provider';
        let bestCount = -1;
        for (const [label, count] of data.providerLabelCounts.entries()) {
          if (count > bestCount) {
            bestCount = count;
            bestLabel = label;
          }
        }
        return {
          key,
          providerLabel: bestLabel,
          maskedAccount: data.maskedAccount,
          transactionCount: data.transactionCount,
          latestTimestamp: data.latestTimestamp
        };
      })
      .sort((a, b) => b.latestTimestamp - a.latestTimestamp);
  }, [transactions]);

  // C. Personalised Insights (max 3 relevant insights from generateInsights)
  const topInsights = useMemo(() => {
    if (!insights || insights.length === 0) return [];
    const prioritized = [...insights].sort((a, b) => {
      const aUnreflected = a.reflectiveQuestion && !a.reflection ? 0 : 1;
      const bUnreflected = b.reflectiveQuestion && !b.reflection ? 0 : 1;
      if (aUnreflected !== bUnreflected) return aUnreflected - bUnreflected;

      const aIsWelcome = a.type === 'WELCOME_GUIDE' ? 1 : 0;
      const bIsWelcome = b.type === 'WELCOME_GUIDE' ? 1 : 0;
      return aIsWelcome - bIsWelcome;
    });
    return prioritized.slice(0, 3);
  }, [insights]);

  // D. Historical Recurring Activity & Bank Charges
  const recurringSummary = useMemo(() => {
    const detected = detectRecurringCharges(transactions);
    const items: RecurringChargeItem[] = [
      ...detected.recurringServices,
      ...detected.bankFees
    ].sort((a, b) => b.totalSpent - a.totalSpent);

    const combinedMonthlyEstimate =
      detected.totalRecurringServicesMonth + detected.totalBankFeesMonth;

    return {
      items: items.slice(0, 3),
      totalCount: items.length,
      totalRecurringServicesMonth: detected.totalRecurringServicesMonth,
      totalBankFeesMonth: detected.totalBankFeesMonth,
      combinedMonthlyEstimate
    };
  }, [transactions]);

  const orderedVisibleSections = useMemo(() => {
    return [...sections]
      .filter((s) => s.visible)
      .sort((a, b) => a.order - b.order);
  }, [sections]);

  const displayName = userProfile?.givenName || userProfile?.displayName || null;

  const renderSection = (section: HomeSectionConfig) => {
    switch (section.id) {
      case 'monthly-cash-flow': {
        const netLabel =
          monthlyCashFlow.net > 0
            ? 'Net surplus'
            : monthlyCashFlow.net < 0
              ? 'Net deficit'
              : 'Balanced';

        return (
          <section
            key={section.id}
            aria-labelledby="home-section-cashflow"
            className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-6"
          >
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
              <div>
                <h2
                  id="home-section-cashflow"
                  className="font-editorial text-xl sm:text-2xl font-bold text-[#24372F]"
                >
                  {section.title}
                </h2>
                <p className="text-xs sm:text-sm text-[#292D2A]/70 mt-1">
                  Calendar month: <span className="font-semibold text-[#292D2A]">{monthTitle}</span>{' '}
                  <span aria-hidden="true">·</span> {rangeLabel}
                  {monthlyCashFlow.excludedSelfTransferCount > 0 && (
                    <>
                      {' '}
                      <span aria-hidden="true">·</span>{' '}
                      <span>
                        {monthlyCashFlow.excludedSelfTransferCount} internal transfer
                        {monthlyCashFlow.excludedSelfTransferCount === 1 ? '' : 's'} excluded
                      </span>
                    </>
                  )}
                </p>
              </div>

              <button
                type="button"
                onClick={onNavigateToTransactions}
                className="self-start sm:self-auto text-xs font-semibold text-[#24372F] hover:underline flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <span>Open ledger</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Three-column headline figures */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 pt-5 border-t border-[#E8EAE4]">
              <div className="space-y-1">
                <p className="text-xs font-medium text-[#292D2A]/70">Monthly Income</p>
                <p className="text-2xl sm:text-3xl font-bold text-[#24372F] tabular-nums tracking-tight">
                  {formatNaira(monthlyCashFlow.income)}
                </p>
                <p className="text-xs text-[#292D2A]/60 tabular-nums">
                  {monthlyCashFlow.incomeCount} inflow
                  {monthlyCashFlow.incomeCount === 1 ? '' : 's'}
                </p>
              </div>

              <div className="space-y-1 sm:border-l sm:border-[#E8EAE4] sm:pl-6">
                <p className="text-xs font-medium text-[#292D2A]/70">Monthly Expenses</p>
                <p className="text-2xl sm:text-3xl font-bold text-[#292D2A] tabular-nums tracking-tight">
                  {formatNaira(monthlyCashFlow.expenses)}
                </p>
                <p className="text-xs text-[#292D2A]/60 tabular-nums">
                  {monthlyCashFlow.expenseCount} expense
                  {monthlyCashFlow.expenseCount === 1 ? '' : 's'}
                </p>
              </div>

              <div className="space-y-1 sm:border-l sm:border-[#E8EAE4] sm:pl-6">
                <p className="text-xs font-medium text-[#292D2A]/70">Net Cash Flow</p>
                <p
                  className={`text-2xl sm:text-3xl font-bold tabular-nums tracking-tight ${
                    monthlyCashFlow.net < 0 ? 'text-[#9A4A2E]' : 'text-[#24372F]'
                  }`}
                >
                  {monthlyCashFlow.net > 0 ? '+' : monthlyCashFlow.net < 0 ? '-' : ''}
                  {formatNaira(Math.abs(monthlyCashFlow.net))}
                </p>
                <p className="text-xs text-[#292D2A]/60">{netLabel} this month</p>
              </div>
            </div>

            {/* Readable Cash Flow Proportion Visual */}
            <div className="pt-5 border-t border-[#E8EAE4] space-y-3">
              {monthlyCashFlow.income === 0 && monthlyCashFlow.expenses === 0 ? (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-1">
                  <p className="text-xs sm:text-sm text-[#292D2A]/70">
                    No non-transfer income or expenses recorded in {monthTitle} yet.
                  </p>
                  <button
                    type="button"
                    onClick={onNavigateToAdd}
                    className="self-start sm:self-auto px-4 py-2 rounded-xl bg-[#F7F5EF] hover:bg-[#E8EAE4] border border-[#E8EAE4] text-xs font-semibold text-[#24372F] transition-colors whitespace-nowrap shrink-0"
                  >
                    Record or import transactions
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between text-xs text-[#292D2A]/75">
                    <span>Income vs. Expenses comparison ({monthTitle})</span>
                    {monthlyCashFlow.income > 0 && (
                      <span className="tabular-nums font-medium text-[#24372F]">
                        {Math.round((monthlyCashFlow.expenses / monthlyCashFlow.income) * 100)}% of
                        monthly income spent
                      </span>
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center gap-3">
                      <span className="w-16 text-xs font-medium text-[#292D2A]/70 shrink-0">
                        Income
                      </span>
                      <div className="flex-1 h-2.5 rounded-full bg-[#F7F5EF] overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[#24372F]"
                          style={{ width: `${monthlyCashFlow.incomeBarPct}%` }}
                        />
                      </div>
                      <span className="w-24 text-right text-xs font-semibold text-[#24372F] tabular-nums shrink-0">
                        {formatNaira(monthlyCashFlow.income)}
                      </span>
                    </div>

                    <div className="flex items-center gap-3">
                      <span className="w-16 text-xs font-medium text-[#292D2A]/70 shrink-0">
                        Expenses
                      </span>
                      <div className="flex-1 h-2.5 rounded-full bg-[#F7F5EF] overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[#D6BE91]"
                          style={{ width: `${monthlyCashFlow.expenseBarPct}%` }}
                        />
                      </div>
                      <span className="w-24 text-right text-xs font-semibold text-[#292D2A] tabular-nums shrink-0">
                        {formatNaira(monthlyCashFlow.expenses)}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>
        );
      }

      case 'financial-activity': {
        return (
          <section
            key={section.id}
            aria-labelledby="home-section-activity"
            className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
              <div>
                <h2
                  id="home-section-activity"
                  className="font-editorial text-xl font-bold text-[#24372F]"
                >
                  {section.title}
                </h2>
                <p className="text-xs sm:text-sm text-[#292D2A]/70 mt-1">
                  Providers and masked account references seen in your recorded transactions.
                  Account balances are not tracked here.
                </p>
              </div>
              {financialActivityGroups.length > 0 && (
                <span className="text-xs text-[#292D2A]/65 tabular-nums shrink-0">
                  {financialActivityGroups.length} source
                  {financialActivityGroups.length === 1 ? '' : 's'}
                </span>
              )}
            </div>

            {financialActivityGroups.length === 0 ? (
              <div className="pt-4 border-t border-[#E8EAE4] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs sm:text-sm text-[#292D2A]/70">
                  Import a bank statement, paste SMS alerts, or log an entry to see activity by
                  financial provider.
                </p>
                <button
                  type="button"
                  onClick={onNavigateToAdd}
                  className="self-start sm:self-auto px-4 py-2 rounded-xl bg-[#F7F5EF] hover:bg-[#E8EAE4] border border-[#E8EAE4] text-xs font-semibold text-[#24372F] transition-colors whitespace-nowrap shrink-0"
                >
                  Import or log activity
                </button>
              </div>
            ) : (
              <div className="divide-y divide-[#E8EAE4] border-t border-[#E8EAE4]">
                {financialActivityGroups.slice(0, 6).map((group) => (
                  <div
                    key={group.key}
                    className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 sm:gap-4"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#292D2A] truncate">
                        {group.providerLabel}
                        {group.maskedAccount && (
                          <span className="font-normal text-[#292D2A]/65 ml-2 tabular-nums">
                            {group.maskedAccount}
                          </span>
                        )}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 text-xs text-[#292D2A]/70 tabular-nums shrink-0">
                      <span className="font-medium text-[#24372F]">
                        {group.transactionCount} transaction
                        {group.transactionCount === 1 ? '' : 's'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Latest {formatCalendarDate(group.latestTimestamp)}</span>
                    </div>
                  </div>
                ))}

                {financialActivityGroups.length > 6 && (
                  <div className="pt-3.5 flex justify-end">
                    <button
                      type="button"
                      onClick={onNavigateToTransactions}
                      className="text-xs font-semibold text-[#24372F] hover:underline flex items-center gap-1"
                    >
                      <span>See all {financialActivityGroups.length} providers in Transactions</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        );
      }

      case 'personalised-insights': {
        return (
          <section
            key={section.id}
            aria-labelledby="home-section-insights"
            className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
              <div>
                <h2
                  id="home-section-insights"
                  className="font-editorial text-xl font-bold text-[#24372F]"
                >
                  {section.title}
                </h2>
                <p className="text-xs sm:text-sm text-[#292D2A]/70 mt-1">
                  Up to three relevant reflections from your recent activity.
                </p>
              </div>
              <button
                type="button"
                onClick={onNavigateToInsights}
                className="self-start sm:self-auto text-xs font-semibold text-[#24372F] hover:underline flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <span>All insights</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {topInsights.length === 0 ? (
              <div className="pt-4 border-t border-[#E8EAE4] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs sm:text-sm text-[#292D2A]/70">
                  Add transactions to surface spending rhythm notes and Need/Want reflections.
                </p>
                <button
                  type="button"
                  onClick={onNavigateToAdd}
                  className="self-start sm:self-auto px-4 py-2 rounded-xl bg-[#F7F5EF] hover:bg-[#E8EAE4] border border-[#E8EAE4] text-xs font-semibold text-[#24372F] transition-colors whitespace-nowrap shrink-0"
                >
                  Add transaction
                </button>
              </div>
            ) : (
              <div className="divide-y divide-[#E8EAE4] border-t border-[#E8EAE4]">
                {topInsights.map((insight) => {
                  const categoryInfo = insight.category
                    ? getCategoryDisplay(insight.category)
                    : null;

                  return (
                    <article key={insight.id} className="py-5 first:pt-5 last:pb-1 space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-0.5 min-w-0">
                          <h3 className="font-editorial text-base sm:text-lg font-bold text-[#24372F]">
                            {insight.title}
                          </h3>
                          {categoryInfo && (
                            <p className="text-xs text-[#292D2A]/65">{categoryInfo.displayName}</p>
                          )}
                        </div>

                        {insight.percentChange !== undefined && (
                          <span
                            className={`inline-flex items-center gap-0.5 text-xs font-semibold tabular-nums shrink-0 ${
                              (insight.diffAmount || 0) > 0
                                ? 'text-[#9A4A2E]'
                                : 'text-[#24372F]'
                            }`}
                          >
                            {(insight.diffAmount || 0) > 0 ? (
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            ) : (
                              <ArrowDownRight className="w-3.5 h-3.5" />
                            )}
                            {Math.round(insight.percentChange)}%
                          </span>
                        )}
                      </div>

                      <p className="text-xs sm:text-sm text-[#292D2A]/85 leading-relaxed">
                        {insight.message}
                      </p>

                      {insight.reflectiveQuestion && (
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-1">
                          <p className="text-xs text-[#292D2A]/70">
                            {insight.reflectiveQuestion}
                          </p>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                onAnswerReflection(
                                  insight.id,
                                  insight.relatedTransactionId,
                                  insight.reflection === 'NEED' ? undefined : 'NEED'
                                )
                              }
                              className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-colors flex items-center gap-1.5 border ${
                                insight.reflection === 'NEED'
                                  ? 'bg-[#24372F] text-[#F7F5EF] border-[#24372F]'
                                  : 'bg-[#F7F5EF] text-[#292D2A] border-[#E8EAE4] hover:border-[#A9B9A5]'
                              }`}
                            >
                              <span>Need</span>
                              {insight.reflection === 'NEED' && (
                                <CheckCircle2 className="w-3.5 h-3.5" />
                              )}
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                onAnswerReflection(
                                  insight.id,
                                  insight.relatedTransactionId,
                                  insight.reflection === 'WANT' ? undefined : 'WANT'
                                )
                              }
                              className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-colors flex items-center gap-1.5 border ${
                                insight.reflection === 'WANT'
                                  ? 'bg-[#D6BE91] text-[#292D2A] border-[#D6BE91]'
                                  : 'bg-[#F7F5EF] text-[#292D2A] border-[#E8EAE4] hover:border-[#D6BE91]'
                              }`}
                            >
                              <span>Want</span>
                              {insight.reflection === 'WANT' && (
                                <CheckCircle2 className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        );
      }

      case 'recurring-activity': {
        return (
          <section
            key={section.id}
            aria-labelledby="home-section-recurring"
            className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
              <div>
                <h2
                  id="home-section-recurring"
                  className="font-editorial text-xl font-bold text-[#24372F]"
                >
                  {section.title}
                </h2>
                <p className="text-xs sm:text-sm text-[#292D2A]/70 mt-1">
                  Historical patterns detected from past debits — not confirmed upcoming payment
                  dates.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 self-start sm:self-auto shrink-0">
                {recurringSummary.combinedMonthlyEstimate > 0 && (
                  <span className="text-xs font-semibold text-[#24372F] tabular-nums whitespace-nowrap">
                    ~{formatNaira(recurringSummary.combinedMonthlyEstimate)}/mo observed
                  </span>
                )}
                <button
                  type="button"
                  onClick={onNavigateToInsights}
                  className="text-xs font-semibold text-[#24372F] hover:underline flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <span>View all</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {recurringSummary.items.length === 0 ? (
              <div className="pt-4 border-t border-[#E8EAE4]">
                <p className="text-xs sm:text-sm text-[#292D2A]/70">
                  No recurring subscription patterns or Nigerian bank charges detected yet in your
                  recorded history.
                </p>
              </div>
            ) : (
              <div className="space-y-4 pt-4 border-t border-[#E8EAE4]">
                {/* Observed 30-day split summary */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pb-4 border-b border-[#E8EAE4]">
                  <div>
                    <p className="text-xs text-[#292D2A]/70">Detected recurring debits (30d)</p>
                    <p className="text-lg font-bold text-[#24372F] tabular-nums mt-0.5">
                      {formatNaira(recurringSummary.totalRecurringServicesMonth)}
                    </p>
                  </div>
                  <div className="sm:border-l sm:border-[#E8EAE4] sm:pl-4">
                    <p className="text-xs text-[#292D2A]/70">Detected bank charges (30d)</p>
                    <p className="text-lg font-bold text-[#292D2A] tabular-nums mt-0.5">
                      {formatNaira(recurringSummary.totalBankFeesMonth)}
                    </p>
                  </div>
                </div>

                <div className="divide-y divide-[#E8EAE4]">
                  {recurringSummary.items.map((item) => (
                    <div
                      key={item.id}
                      className="py-3 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 sm:gap-4"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[#292D2A] truncate">
                          {item.name}
                        </p>
                        <p className="text-xs text-[#292D2A]/65 tabular-nums">
                          {item.isBankFee ? 'Bank charge pattern' : 'Recurring debit pattern'}
                          <span aria-hidden="true"> · </span>
                          {item.frequency.toLowerCase()}
                          <span aria-hidden="true"> · </span>
                          {item.count}x
                          <span aria-hidden="true"> · </span>
                          Last seen {formatCalendarDate(item.lastChargedTimestamp)}
                        </p>
                      </div>

                      <div className="text-left sm:text-right shrink-0 tabular-nums">
                        <p className="text-sm font-bold text-[#292D2A]">
                          {formatNaira(item.averageAmount)}{' '}
                          <span className="text-xs font-normal text-[#292D2A]/65">avg</span>
                        </p>
                        <p className="text-xs text-[#292D2A]/60">
                          {formatNaira(item.totalSpent)} total
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        );
      }

      default:
        return null;
    }
  };

  return (
    <div className="space-y-6 pb-16">
      {/* Calm Editorial Welcome Header */}
      <div className="bg-[#F7F5EF] rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] flex flex-col md:flex-row md:items-center justify-between gap-5">
        <div className="max-w-2xl space-y-1.5">
          <p className="text-xs font-semibold text-[#24372F]/80">
            Wealth Habits <span aria-hidden="true">·</span> {monthTitle}
          </p>
          <h1 className="font-editorial text-2xl sm:text-3xl font-bold text-[#24372F] tracking-tight">
            Welcome back{displayName ? `, ${displayName}` : ''}
          </h1>
          <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
            A clear snapshot of this month&apos;s cash flow, observed account activity, and recent
            spending patterns.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={onNavigateToAdd}
            className="px-4 py-2.5 rounded-xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>Add / Import</span>
          </button>
          <button
            type="button"
            onClick={onNavigateToTransactions}
            className="px-4 py-2.5 rounded-xl bg-white hover:bg-[#E8EAE4]/60 text-[#24372F] border border-[#A9B9A5]/60 text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap"
          >
            Transactions
          </button>
        </div>
      </div>

      {/* Declaratively Ordered Home Sections */}
      <div className="space-y-6">
        {orderedVisibleSections.map((section) => renderSection(section))}
      </div>
    </div>
  );
};
