import React from 'react';
import { ArrowRight, Target } from 'lucide-react';

interface GoalsViewProps {
  onNavigateToMoney: () => void;
}

export const GoalsView: React.FC<GoalsViewProps> = ({ onNavigateToMoney }) => {
  return (
    <div className="space-y-6 pb-16">
      {/* Editorial Introduction Header */}
      <section
        aria-labelledby="goals-intro-heading"
        className="bg-[#F7F5EF] rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-2.5"
      >
        <p className="text-xs font-semibold text-[#24372F]/80">
          Wealth Habits <span aria-hidden="true">·</span> Goals
        </p>
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0 mt-0.5">
            <Target className="w-5 h-5" />
          </div>
          <div className="space-y-1.5 max-w-2xl">
            <h1
              id="goals-intro-heading"
              className="font-editorial text-2xl sm:text-3xl font-bold text-[#24372F] tracking-tight"
            >
              Plan and track personalised financial goals
            </h1>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Personalised goal planning and progress tracking are not implemented in Wealth Habits
              yet. This destination is reserved for defining savings targets and measuring real
              contributions over time.
            </p>
          </div>
        </div>
      </section>

      {/* Honest Preview of Planned Capabilities */}
      <section
        aria-labelledby="goals-capabilities-heading"
        className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-6"
      >
        <div>
          <h2
            id="goals-capabilities-heading"
            className="font-editorial text-xl font-bold text-[#24372F]"
          >
            What Goals will support
          </h2>
          <p className="text-xs sm:text-sm text-[#292D2A]/70 mt-1 max-w-2xl">
            When introduced, goals will be stored explicitly as your own targets rather than
            estimated from past spending.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-5 border-t border-[#E8EAE4]">
          <div className="space-y-1.5">
            <h3 className="text-sm font-semibold text-[#24372F]">01. Personalised targets</h3>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Set milestones for emergency reserves, rent, education, travel, or business capital
              with your own target amounts and timelines.
            </p>
          </div>

          <div className="space-y-1.5 md:border-l md:border-[#E8EAE4] md:pl-6">
            <h3 className="text-sm font-semibold text-[#24372F]">
              02. Progress grounded in transfers
            </h3>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Connect qualifying savings deposits and internal transfers so goal progress reflects
              actual recorded activity.
            </p>
          </div>

          <div className="space-y-1.5 md:border-l md:border-[#E8EAE4] md:pl-6">
            <h3 className="text-sm font-semibold text-[#24372F]">03. Sustainable pacing</h3>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Compare planned monthly contributions with observed cash flow to keep commitments
              realistic without guesswork.
            </p>
          </div>
        </div>

        <div className="pt-5 border-t border-[#E8EAE4] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-xs text-[#292D2A]/70">
            No goals or target balances are tracked yet. You can continue recording transactions
            and internal transfers in Money.
          </p>
          <button
            type="button"
            onClick={onNavigateToMoney}
            className="self-start sm:self-auto text-xs font-semibold text-[#24372F] hover:underline flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <span>Go to Money</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>
    </div>
  );
};
