import React from 'react';
import { ArrowRight, Landmark } from 'lucide-react';

interface WealthViewProps {
  onNavigateToMoney: () => void;
}

export const WealthView: React.FC<WealthViewProps> = ({ onNavigateToMoney }) => {
  return (
    <div className="space-y-6 pb-16">
      {/* Editorial Introduction Header */}
      <section
        aria-labelledby="wealth-intro-heading"
        className="bg-[#F7F5EF] rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-2.5"
      >
        <p className="text-xs font-semibold text-[#24372F]/80">
          Wealth Habits <span aria-hidden="true">·</span> Wealth
        </p>
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0 mt-0.5">
            <Landmark className="w-5 h-5" />
          </div>
          <div className="space-y-1.5 max-w-2xl">
            <h1
              id="wealth-intro-heading"
              className="font-editorial text-2xl sm:text-3xl font-bold text-[#24372F] tracking-tight"
            >
              A consolidated view of what you own and owe
            </h1>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Account balances, asset valuations, liabilities, and net worth tracking are not
              implemented in Wealth Habits yet. Because the current data model stores cash-flow
              transactions rather than live balances, no net worth figures are displayed here.
            </p>
          </div>
        </div>
      </section>

      {/* Honest Preview of Planned Wealth Architecture */}
      <section
        aria-labelledby="wealth-pillars-heading"
        className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-6"
      >
        <div>
          <h2
            id="wealth-pillars-heading"
            className="font-editorial text-xl font-bold text-[#24372F]"
          >
            What Wealth will bring together
          </h2>
          <p className="text-xs sm:text-sm text-[#292D2A]/70 mt-1 max-w-2xl">
            Future releases will introduce dedicated records for balances, holdings, and
            obligations, separate from your daily transaction ledger.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-5 border-t border-[#E8EAE4]">
          <div className="space-y-1.5">
            <h3 className="text-sm font-semibold text-[#24372F]">01. Savings & cash reserves</h3>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Consolidated balances across bank accounts and savings platforms once balance
              snapshots or connected feeds are supported.
            </p>
          </div>

          <div className="space-y-1.5 md:border-l md:border-[#E8EAE4] md:pl-6">
            <h3 className="text-sm font-semibold text-[#24372F]">
              02. Investments & long-term assets
            </h3>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Structured tracking for money market funds, fixed deposits, equities, and physical
              assets with recorded valuations.
            </p>
          </div>

          <div className="space-y-1.5 pt-4 border-t border-[#E8EAE4]">
            <h3 className="text-sm font-semibold text-[#24372F]">03. Liabilities & obligations</h3>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              Clear visibility into loans, credit balances, and repayments owed so obligations sit
              alongside your assets.
            </p>
          </div>

          <div className="space-y-1.5 pt-4 border-t border-[#E8EAE4] md:border-l md:border-[#E8EAE4] md:pl-6">
            <h3 className="text-sm font-semibold text-[#24372F]">04. Net worth over time</h3>
            <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
              A straightforward calculation of total assets minus total liabilities, kept distinct
              from monthly income and expense cash flow.
            </p>
          </div>
        </div>

        <div className="pt-5 border-t border-[#E8EAE4] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-xs text-[#292D2A]/70">
            All recorded income, expenses, and internal transfers remain available in Money while
            Wealth capabilities are being prepared.
          </p>
          <button
            type="button"
            onClick={onNavigateToMoney}
            className="self-start sm:self-auto text-xs font-semibold text-[#24372F] hover:underline flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <span>Review Money</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>
    </div>
  );
};
