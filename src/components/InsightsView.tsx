import React, { useState, useMemo } from 'react';
import {
  Lightbulb,
  ArrowUpRight,
  ArrowDownRight,
  CheckCircle2,
  Plus,
  Compass,
  ArrowRight,
  Download,
  Wallet
} from 'lucide-react';
import { ReflectionType, TransactionEntity, UserProfile, WealthInsight, CategoryKey } from '../types';
import { formatNaira } from '../utils/insightEngine';
import { detectRecurringCharges } from '../utils/subscriptions';
import { getCategoryDisplay } from '../utils/customCategories';
import { MonthlySummaryCardModal } from './MonthlySummaryCardModal';

interface InsightsViewProps {
  insights: WealthInsight[];
  allTransactions: TransactionEntity[];
  userProfile: UserProfile | null;
  onAnswerReflection: (insightId: string, relatedTxId?: number, reflection?: ReflectionType) => void;
  onNavigateToAdd: () => void;
  onNavigateToTransactions: () => void;
}

export const InsightsView: React.FC<InsightsViewProps> = ({
  insights,
  allTransactions,
  userProfile,
  onAnswerReflection,
  onNavigateToAdd,
  onNavigateToTransactions
}) => {
  const [showSummaryCard, setShowSummaryCard] = useState(false);

  // Detect recurring charges and Nigerian bank maintenance fees
  const recurringData = useMemo(() => {
    return detectRecurringCharges(allTransactions);
  }, [allTransactions]);

  const debits = allTransactions.filter(t => t.type === 'DEBIT' && t.category !== 'SELF_TRANSFER');
  const credits = allTransactions.filter(t => t.type === 'CREDIT' && t.category !== 'SELF_TRANSFER');

  const totalSpent = debits.reduce((acc, t) => acc + t.amount, 0);
  const totalInflow = credits.reduce((acc, t) => acc + t.amount, 0);

  const needsCount = allTransactions.filter(t => t.reflection === 'NEED').length;
  const wantsCount = allTransactions.filter(t => t.reflection === 'WANT').length;
  const totalReflected = needsCount + wantsCount;
  const needsPercent = totalReflected > 0 ? Math.round((needsCount / totalReflected) * 100) : 0;
  const wantsPercent = totalReflected > 0 ? Math.round((wantsCount / totalReflected) * 100) : 0;

  // Category breakdown
  const categorySpending = useMemo(() => {
    const map: Partial<Record<CategoryKey, number>> = {};
    for (const d of debits) {
      map[d.category] = (map[d.category] || 0) + d.amount;
    }
    return Object.entries(map)
      .map(([cat, amount]) => ({
        category: cat as CategoryKey,
        amount: amount as number,
        percent: totalSpent > 0 ? Math.round(((amount as number) / totalSpent) * 100) : 0
      }))
      .sort((a, b) => b.amount - a.amount);
  }, [debits, totalSpent]);

  const userFirstName = userProfile ? userProfile.givenName || userProfile.displayName : null;

  return (
    <div className="space-y-6 pb-16 w-full">
      {/* Calm Editorial Header */}
      <section
        aria-labelledby="insights-page-heading"
        className="bg-[#F7F5EF] rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] flex flex-col md:flex-row md:items-end justify-between gap-5"
      >
        <div className="max-w-2xl space-y-1.5">
          <p className="text-xs font-semibold text-[#24372F]/80">
            Wealth Habits <span aria-hidden="true">·</span> Insights
            {userFirstName && (
              <>
                {' '}
                <span aria-hidden="true">·</span> {userFirstName}
              </>
            )}
          </p>
          <h1
            id="insights-page-heading"
            className="font-editorial text-2xl sm:text-3xl font-bold text-[#24372F] tracking-tight text-balance"
          >
            Financial Insights &amp; Patterns
          </h1>
          <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
            Your spending rhythm distilled into calm, clear observations. Understand where your money flows without restrictive rules or judgment.
          </p>
        </div>

        {allTransactions.length > 0 && (
          <button
            type="button"
            onClick={() => setShowSummaryCard(true)}
            className="w-full sm:w-auto min-h-[44px] sm:min-h-[40px] px-4 py-2.5 sm:py-2 rounded-xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-xs font-semibold inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
          >
            <Download className="w-4 h-4 shrink-0" />
            <span>Monthly Summary Card</span>
          </button>
        )}
      </section>

      {/* Unified Financial Behaviour Summary Ribbon */}
      <section
        aria-label="Spending and reflection overview"
        className="bg-white rounded-3xl p-5 sm:p-6 lg:p-8 border border-[#E8EAE4]"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6">
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-medium text-[#292D2A]/70">Total Outflows</p>
            <p className="text-xl xl:text-2xl font-bold text-[#292D2A] tabular-nums tracking-tight leading-tight break-words">
              {formatNaira(totalSpent)}
            </p>
            <p className="text-[11px] text-[#292D2A]/60">Debits excl. internal transfers</p>
          </div>

          <div className="min-w-0 space-y-1 pt-4 border-t border-[#E8EAE4] sm:pt-0 sm:border-t-0 sm:border-l sm:border-[#E8EAE4] sm:pl-6">
            <p className="text-xs font-medium text-[#292D2A]/70">Total Inflows</p>
            <p className="text-xl xl:text-2xl font-bold text-[#24372F] tabular-nums tracking-tight leading-tight break-words">
              {formatNaira(totalInflow)}
            </p>
            <p className="text-[11px] text-[#292D2A]/60">Credits excl. internal transfers</p>
          </div>

          <div className="min-w-0 space-y-1 pt-4 border-t border-[#E8EAE4] sm:pt-5 lg:pt-0 lg:border-t-0 lg:border-l lg:border-[#E8EAE4] lg:pl-6">
            <p className="text-xs font-medium text-[#292D2A]/70">Needs Logged</p>
            <p className="text-xl xl:text-2xl font-bold text-[#24372F] tabular-nums tracking-tight leading-tight">
              {needsCount}{' '}
              <span className="text-xs font-semibold text-[#292D2A]/60">({needsPercent}%)</span>
            </p>
            <p className="text-[11px] text-[#292D2A]/60">Essential spending reflections</p>
          </div>

          <div className="min-w-0 space-y-1 pt-4 border-t border-[#E8EAE4] sm:pt-5 sm:border-l sm:border-[#E8EAE4] sm:pl-6 lg:pt-0 lg:border-t-0 lg:pl-6">
            <p className="text-xs font-medium text-[#292D2A]/70">Wants Logged</p>
            <p className="text-xl xl:text-2xl font-bold text-[#292D2A] tabular-nums tracking-tight leading-tight">
              {wantsCount}{' '}
              <span className="text-xs font-semibold text-[#292D2A]/60">({wantsPercent}%)</span>
            </p>
            <p className="text-[11px] text-[#292D2A]/60">Discretionary spending reflections</p>
          </div>
        </div>
      </section>

      {/* Main Responsive Layout: Primary Patterns Column & Secondary Analysis Column */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">
        {/* Left / Primary Column */}
        <div className="lg:col-span-7 xl:col-span-8 space-y-6">
          <section aria-labelledby="active-reflections-heading" className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
              <div>
                <h2
                  id="active-reflections-heading"
                  className="font-editorial text-lg sm:text-xl font-bold text-[#24372F]"
                >
                  Active Reflections
                </h2>
                <p className="text-xs text-[#292D2A]/65 mt-0.5">
                  Thoughtful observations to evaluate how your spending serves you
                </p>
              </div>
              <span className="text-xs font-medium text-[#292D2A]/65 tabular-nums">
                {insights.length} {insights.length === 1 ? 'observation' : 'observations'}
              </span>
            </div>

            {allTransactions.length === 0 ? (
              <div className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-5">
                <div className="flex items-start gap-3.5">
                  <div className="w-10 h-10 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0">
                    <Lightbulb className="w-5 h-5" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="font-editorial text-lg font-bold text-[#24372F]">
                      Begin Your Financial Reflections
                    </h3>
                    <p className="text-xs sm:text-sm text-[#292D2A]/70 leading-relaxed">
                      Add your real transaction history using any of the options below to uncover spending patterns and reflections.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <button
                    type="button"
                    onClick={onNavigateToAdd}
                    className="p-4 rounded-2xl bg-[#F7F5EF] hover:bg-[#E8EAE4]/70 border border-[#E8EAE4] text-left transition-colors space-y-1.5 group focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                  >
                    <p className="text-xs font-semibold text-[#24372F] flex items-center justify-between gap-2">
                      <span>1. Paste SMS Alert</span>
                      <ArrowRight className="w-3.5 h-3.5 text-[#292D2A]/50 group-hover:text-[#24372F] group-hover:translate-x-0.5 transition-all shrink-0" />
                    </p>
                    <p className="text-xs text-[#292D2A]/70 leading-relaxed">
                      Copy and paste debit or credit alert text directly from your phone.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={onNavigateToAdd}
                    className="p-4 rounded-2xl bg-[#F7F5EF] hover:bg-[#E8EAE4]/70 border border-[#E8EAE4] text-left transition-colors space-y-1.5 group focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                  >
                    <p className="text-xs font-semibold text-[#24372F] flex items-center justify-between gap-2">
                      <span>2. Upload Statement</span>
                      <ArrowRight className="w-3.5 h-3.5 text-[#292D2A]/50 group-hover:text-[#24372F] group-hover:translate-x-0.5 transition-all shrink-0" />
                    </p>
                    <p className="text-xs text-[#292D2A]/70 leading-relaxed">
                      Import PDF e-statements or CSV exports from your Nigerian bank.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={onNavigateToAdd}
                    className="p-4 rounded-2xl bg-[#F7F5EF] hover:bg-[#E8EAE4]/70 border border-[#E8EAE4] text-left transition-colors space-y-1.5 group focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                  >
                    <p className="text-xs font-semibold text-[#24372F] flex items-center justify-between gap-2">
                      <span>3. Log Expense</span>
                      <ArrowRight className="w-3.5 h-3.5 text-[#292D2A]/50 group-hover:text-[#24372F] group-hover:translate-x-0.5 transition-all shrink-0" />
                    </p>
                    <p className="text-xs text-[#292D2A]/70 leading-relaxed">
                      Quickly record cash, POS, generator fuel, or everyday purchases.
                    </p>
                  </button>
                </div>
              </div>
            ) : insights.length === 0 ? (
              <div className="bg-white rounded-3xl p-8 border border-[#E8EAE4] text-center space-y-3">
                <div className="w-11 h-11 rounded-2xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center mx-auto">
                  <Compass className="w-5 h-5" />
                </div>
                <h3 className="font-editorial text-base sm:text-lg font-bold text-[#24372F]">
                  No active reflections right now
                </h3>
                <p className="text-xs sm:text-sm text-[#292D2A]/70 max-w-sm mx-auto leading-relaxed">
                  Paste your latest bank SMS alerts or log recent activity to surface fresh spending patterns.
                </p>
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={onNavigateToAdd}
                    className="min-h-[44px] sm:min-h-[38px] px-5 py-2.5 sm:py-2 rounded-xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
                  >
                    Add Another Transaction
                  </button>
                </div>
              </div>
            ) : (
              <div className="bg-white rounded-3xl border border-[#E8EAE4] divide-y divide-[#E8EAE4] overflow-hidden">
                {insights.map((insight) => {
                  const categoryInfo = insight.category ? getCategoryDisplay(insight.category) : null;
                  const isIncrease = (insight.diffAmount || 0) > 0;

                  return (
                    <article
                      key={insight.id}
                      className="p-5 sm:p-6 hover:bg-[#F7F5EF]/40 transition-colors space-y-3.5"
                    >
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex items-start gap-3.5 min-w-0">
                          <div className="w-10 h-10 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center text-lg shrink-0 mt-0.5">
                            {categoryInfo ? (
                              categoryInfo.emoji
                            ) : (
                              <Lightbulb className="w-4 h-4 text-[#24372F]" />
                            )}
                          </div>
                          <div className="min-w-0 space-y-0.5">
                            <h3 className="font-editorial text-base sm:text-lg font-bold text-[#24372F] leading-snug">
                              {insight.title}
                            </h3>
                            {categoryInfo && (
                              <p className="text-xs text-[#292D2A]/60">
                                {categoryInfo.displayName}
                              </p>
                            )}
                          </div>
                        </div>

                        {insight.percentChange !== undefined && (
                          <span
                            className={`inline-flex items-center gap-0.5 text-xs font-semibold tabular-nums shrink-0 pt-0.5 ${
                              isIncrease ? 'text-[#9A4A2E]' : 'text-[#24372F]'
                            }`}
                          >
                            {isIncrease ? (
                              <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <ArrowDownRight className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span>
                              {isIncrease ? '+' : '-'}
                              {Math.round(insight.percentChange)}%
                            </span>
                          </span>
                        )}
                      </div>

                      <p className="text-xs sm:text-sm text-[#292D2A]/85 leading-relaxed">
                        {insight.message}
                      </p>

                      {/* Reflection Interactive Prompt */}
                      {insight.reflectiveQuestion && (
                        <div className="pt-3.5 border-t border-[#E8EAE4] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <p className="text-xs text-[#292D2A]/75 leading-relaxed">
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
                              className={`min-h-[44px] min-w-[68px] sm:min-h-[36px] px-3.5 py-2 sm:py-1.5 rounded-xl text-xs font-semibold transition-colors inline-flex items-center justify-center gap-1.5 border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                                insight.reflection === 'NEED'
                                  ? 'bg-[#24372F] text-[#F7F5EF] border-[#24372F]'
                                  : 'bg-[#F7F5EF] text-[#292D2A]/80 border-[#E8EAE4] hover:border-[#A9B9A5] hover:text-[#24372F]'
                              }`}
                            >
                              <span>Need</span>
                              {insight.reflection === 'NEED' && (
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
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
                              className={`min-h-[44px] min-w-[68px] sm:min-h-[36px] px-3.5 py-2 sm:py-1.5 rounded-xl text-xs font-semibold transition-colors inline-flex items-center justify-center gap-1.5 border focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                                insight.reflection === 'WANT'
                                  ? 'bg-[#D6BE91] text-[#292D2A] border-[#D6BE91]'
                                  : 'bg-[#F7F5EF] text-[#292D2A]/80 border-[#E8EAE4] hover:border-[#D6BE91] hover:text-[#292D2A]'
                              }`}
                            >
                              <span>Want</span>
                              {insight.reflection === 'WANT' && (
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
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

          {/* Subtle Next-Step Actions */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <button
              type="button"
              onClick={onNavigateToAdd}
              className="flex items-center justify-between gap-3 p-5 rounded-3xl bg-white border border-[#E8EAE4] hover:border-[#A9B9A5] hover:bg-[#F7F5EF]/50 transition-colors text-left group focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0">
                  <Plus className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <p className="font-editorial text-sm font-bold text-[#24372F]">
                    Record Alert or Expense
                  </p>
                  <p className="text-xs text-[#292D2A]/65 truncate">
                    Paste SMS alert, upload statement, or log manually
                  </p>
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-[#292D2A]/45 group-hover:text-[#24372F] group-hover:translate-x-0.5 transition-all shrink-0" />
            </button>

            <button
              type="button"
              onClick={onNavigateToTransactions}
              className="flex items-center justify-between gap-3 p-5 rounded-3xl bg-white border border-[#E8EAE4] hover:border-[#A9B9A5] hover:bg-[#F7F5EF]/50 transition-colors text-left group focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0">
                  <Wallet className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <p className="font-editorial text-sm font-bold text-[#24372F]">
                    Go to Money
                  </p>
                  <p className="text-xs text-[#292D2A]/65 tabular-nums truncate">
                    {allTransactions.length} recorded transaction{allTransactions.length === 1 ? '' : 's'}
                  </p>
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-[#292D2A]/45 group-hover:text-[#24372F] group-hover:translate-x-0.5 transition-all shrink-0" />
            </button>
          </div>
        </div>

        {/* Right / Secondary Analysis Column */}
        <div className="lg:col-span-5 xl:col-span-4 space-y-6">
          {/* Mindful Spending Balance & 50/30/20 Reference Guide */}
          <section
            aria-labelledby="mindfulness-balance-heading"
            className="bg-white rounded-3xl p-6 border border-[#E8EAE4] space-y-5"
          >
            <div className="flex items-baseline justify-between gap-2">
              <h2
                id="mindfulness-balance-heading"
                className="font-editorial text-base sm:text-lg font-bold text-[#24372F]"
              >
                Mindfulness Balance
              </h2>
              <span className="text-xs text-[#292D2A]/60 tabular-nums">
                {totalReflected} reflected
              </span>
            </div>

            {/* Split Bar */}
            <div className="space-y-2.5">
              <div className="h-2.5 w-full rounded-full bg-[#F7F5EF] overflow-hidden flex border border-[#E8EAE4]">
                <div
                  style={{ width: `${needsPercent}%` }}
                  className="bg-[#24372F] h-full transition-all duration-300"
                  title={`Needs: ${needsPercent}%`}
                />
                <div
                  style={{ width: `${wantsPercent}%` }}
                  className="bg-[#D6BE91] h-full transition-all duration-300"
                  title={`Wants: ${wantsPercent}%`}
                />
              </div>

              <div className="flex items-center justify-between text-xs tabular-nums">
                <div className="flex items-center gap-2 text-[#292D2A]">
                  <span className="w-2.5 h-2.5 rounded-sm bg-[#24372F] shrink-0" aria-hidden="true" />
                  <span className="font-medium">Needs ({needsPercent}%)</span>
                </div>
                <div className="flex items-center gap-2 text-[#292D2A]">
                  <span className="w-2.5 h-2.5 rounded-sm bg-[#D6BE91] shrink-0" aria-hidden="true" />
                  <span className="font-medium">Wants ({wantsPercent}%)</span>
                </div>
              </div>
            </div>

            {/* 50/30/20 Reference Guide */}
            <div className="pt-4 border-t border-[#E8EAE4] space-y-3">
              <div className="space-y-0.5">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-xs font-semibold text-[#24372F]">
                    50/30/20 Reference Guide
                  </h3>
                  <span className="text-[11px] text-[#292D2A]/55">Guide</span>
                </div>
                <p className="text-xs text-[#292D2A]/65 leading-relaxed">
                  Suggested balance: 50% Needs, 30% Wants, 20% Savings or buffer.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-4 pt-1">
                <div className="space-y-0.5">
                  <p className="text-[11px] text-[#292D2A]/60">Needs vs 50% guide</p>
                  <p className="text-sm font-bold text-[#24372F] tabular-nums">{needsPercent}%</p>
                  <p
                    className={`text-[11px] font-medium ${
                      needsPercent <= 55 ? 'text-[#24372F]/80' : 'text-[#9A4A2E]'
                    }`}
                  >
                    {needsPercent <= 55 ? 'On target' : 'Elevated'}
                  </p>
                </div>

                <div className="space-y-0.5 pl-4 border-l border-[#E8EAE4]">
                  <p className="text-[11px] text-[#292D2A]/60">Wants vs 30% guide</p>
                  <p className="text-sm font-bold text-[#292D2A] tabular-nums">{wantsPercent}%</p>
                  <p
                    className={`text-[11px] font-medium ${
                      wantsPercent <= 35 ? 'text-[#24372F]/80' : 'text-[#9A4A2E]'
                    }`}
                  >
                    {wantsPercent <= 35 ? 'Mindful' : 'Worth reviewing'}
                  </p>
                </div>
              </div>
            </div>

            <p className="pt-4 border-t border-[#E8EAE4] text-xs text-[#292D2A]/75 leading-relaxed">
              {needsPercent >= 60
                ? 'Your foundation is steady. Essentials are well prioritised while leaving room for intentional comfort.'
                : totalReflected === 0
                  ? 'Reflect on a few recent transactions to build your personal Needs and Wants profile.'
                  : 'Notice which discretionary expenses bring genuine peace versus temporary convenience.'}
            </p>
          </section>

          {/* Top Spending Categories Breakdown */}
          <section
            aria-labelledby="category-flow-heading"
            className="bg-white rounded-3xl p-6 border border-[#E8EAE4] space-y-4"
          >
            <div className="flex items-baseline justify-between gap-2">
              <h2
                id="category-flow-heading"
                className="font-editorial text-base sm:text-lg font-bold text-[#24372F]"
              >
                Category Flow
              </h2>
              <span className="text-xs text-[#292D2A]/60">Top outflows</span>
            </div>

            {categorySpending.length === 0 ? (
              <p className="text-xs text-[#292D2A]/60 py-1">No outflow data logged yet.</p>
            ) : (
              <div className="space-y-3.5">
                {categorySpending.slice(0, 5).map((item, idx) => {
                  const cat = getCategoryDisplay(item.category);
                  return (
                    <div key={item.category} className="space-y-1.5">
                      <div className="flex items-baseline justify-between gap-3 text-xs">
                        <span className="flex items-center gap-2 font-medium text-[#292D2A] min-w-0">
                          <span className="shrink-0">{cat.emoji}</span>
                          <span className="truncate">{cat.displayName}</span>
                        </span>
                        <span className="tabular-nums shrink-0 text-right">
                          <span className="font-semibold text-[#292D2A]">
                            {formatNaira(item.amount)}
                          </span>
                          <span className="text-[11px] text-[#292D2A]/55 ml-1.5">
                            {item.percent}%
                          </span>
                        </span>
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-[#F7F5EF] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            idx === 0 ? 'bg-[#24372F]' : 'bg-[#A9B9A5]'
                          }`}
                          style={{ width: `${item.percent}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Recurring Charges & Bank Maintenance Fees Panel */}
          {(recurringData.bankFees.length > 0 || recurringData.recurringServices.length > 0) && (
            <section
              aria-labelledby="recurring-charges-heading"
              className="bg-white rounded-3xl p-6 border border-[#E8EAE4] space-y-5"
            >
              <div className="flex items-baseline justify-between gap-2">
                <h2
                  id="recurring-charges-heading"
                  className="font-editorial text-base sm:text-lg font-bold text-[#24372F]"
                >
                  Subscriptions &amp; Bank Fees
                </h2>
                <span className="text-xs font-medium text-[#292D2A]/65 tabular-nums shrink-0">
                  ~{formatNaira(recurringData.totalBankFeesMonth + recurringData.totalRecurringServicesMonth)}/mo
                </span>
              </div>

              {/* Nigerian Bank Maintenance Fees */}
              {recurringData.bankFees.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-xs font-semibold text-[#292D2A]/75">
                      Nigerian Bank Fees
                    </h3>
                    <span className="text-[11px] text-[#9A4A2E] font-medium tabular-nums">
                      ~{formatNaira(recurringData.totalBankFeesMonth)}/mo
                    </span>
                  </div>
                  <div className="divide-y divide-[#E8EAE4] border-t border-[#E8EAE4]">
                    {recurringData.bankFees.map((fee) => (
                      <div
                        key={fee.id}
                        className="py-2.5 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-[#292D2A] truncate">{fee.name}</p>
                          <p className="text-[11px] text-[#292D2A]/60 tabular-nums">
                            Charged {fee.count}x <span aria-hidden="true">·</span> Avg{' '}
                            {formatNaira(fee.averageAmount)}
                          </p>
                        </div>
                        <span className="font-semibold text-[#9A4A2E] tabular-nums shrink-0">
                          {formatNaira(fee.totalSpent)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Subscriptions & Recurring Services */}
              {recurringData.recurringServices.length > 0 && (
                <div
                  className={`space-y-2 ${
                    recurringData.bankFees.length > 0 ? 'pt-4 border-t border-[#E8EAE4]' : ''
                  }`}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-xs font-semibold text-[#292D2A]/75">
                      Recurring Subscriptions
                    </h3>
                    <span className="text-[11px] text-[#292D2A]/60 tabular-nums">
                      ~{formatNaira(recurringData.totalRecurringServicesMonth)}/mo
                    </span>
                  </div>
                  <div className="divide-y divide-[#E8EAE4] border-t border-[#E8EAE4]">
                    {recurringData.recurringServices.map((sub) => (
                      <div
                        key={sub.id}
                        className="py-2.5 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-[#292D2A] truncate">{sub.name}</p>
                          <p className="text-[11px] text-[#292D2A]/60 tabular-nums capitalize">
                            {sub.frequency.toLowerCase()} <span aria-hidden="true">·</span>{' '}
                            {sub.count} debit{sub.count === 1 ? '' : 's'}
                          </p>
                        </div>
                        <span className="font-semibold text-[#292D2A] tabular-nums shrink-0">
                          {formatNaira(sub.totalSpent)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Calm Nigerian Context Footnote */}
          <aside className="bg-[#F7F5EF] rounded-3xl p-6 border border-[#E8EAE4] space-y-1.5">
            <h3 className="font-editorial text-sm font-bold text-[#24372F]">
              Calm Nigerian Context
            </h3>
            <p className="text-xs text-[#292D2A]/75 leading-relaxed">
              &ldquo;Black tax&rdquo; and family support are realities of community life in Nigeria. Logging them under Family &amp; Support helps you see your generosity with gratitude rather than stress.
            </p>
          </aside>
        </div>
      </div>

      {/* Monthly Summary Export Modal */}
      <MonthlySummaryCardModal
        isOpen={showSummaryCard}
        onClose={() => setShowSummaryCard(false)}
        transactions={allTransactions}
        userProfile={userProfile}
      />
    </div>
  );
};
