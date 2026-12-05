import React from 'react';
import {
  Home,
  Wallet,
  Target,
  Landmark,
  Lightbulb,
  Settings,
  Lock
} from 'lucide-react';
import { UserProfile } from '../types';
import { BrandLogo } from './BrandLogo';

export type NavTab =
  | 'home'
  | 'money'
  | 'goals'
  | 'wealth'
  | 'insights'
  | 'add'
  | 'settings';

type PrimaryNavDestination = 'home' | 'money' | 'goals' | 'wealth' | 'insights';

const PRIMARY_DESTINATIONS: Array<{
  id: PrimaryNavDestination;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'money', label: 'Money', icon: Wallet },
  { id: 'goals', label: 'Goals', icon: Target },
  { id: 'wealth', label: 'Wealth', icon: Landmark },
  { id: 'insights', label: 'Insights', icon: Lightbulb }
];

interface NavbarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  userProfile: UserProfile | null;
  onOpenSignIn: () => void;
  isPinEnabled?: boolean;
  onLockNow?: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  activeTab,
  onSelectTab,
  userProfile,
  onOpenSignIn,
  isPinEnabled,
  onLockNow
}) => {
  return (
    <header className="sticky top-0 z-40 bg-[#F7F5EF]/95 backdrop-blur-md border-b border-[#E8EAE4]">
      <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between gap-4 sm:gap-8 h-16">
          {/* Zone 1: Brand Logo (navigates to Home) */}
          <button
            type="button"
            onClick={() => onSelectTab('home')}
            className="cursor-pointer group py-1 text-left shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] rounded-xl"
            aria-label="Go to Home"
          >
            <BrandLogo size="md" showText={true} />
          </button>

          {/* Zone 2: Desktop Primary Five-Destination Navigation */}
          <nav
            className="hidden md:flex items-center gap-1 lg:gap-2"
            aria-label="Main navigation"
          >
            {PRIMARY_DESTINATIONS.map(({ id, label, icon: Icon }) => {
              const isActive = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onSelectTab(id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex items-center gap-1.5 px-3 lg:px-3.5 py-2 border-b-2 text-sm transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] rounded-t-lg ${
                    isActive
                      ? 'border-[#24372F] text-[#24372F] font-semibold'
                      : 'border-transparent text-[#292D2A]/70 hover:text-[#24372F] hover:border-[#A9B9A5]'
                  }`}
                >
                  <Icon
                    className={`w-4 h-4 ${
                      isActive ? 'text-[#24372F]' : 'text-[#292D2A]/50'
                    }`}
                  />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Account, Settings & Lock Utilities */}
          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {isPinEnabled && onLockNow && (
              <button
                type="button"
                onClick={onLockNow}
                title="Lock app now"
                aria-label="Lock app now"
                className="p-2 sm:px-3 sm:py-1.5 rounded-full bg-[#E8EAE4] hover:bg-[#A9B9A5]/40 text-[#24372F] transition-colors border border-[#E8EAE4] flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
              >
                <Lock className="w-4 h-4 text-[#24372F]" />
                <span className="hidden sm:inline">Lock App</span>
              </button>
            )}

            {userProfile ? (
              <button
                type="button"
                onClick={() => onSelectTab('settings')}
                title="Profile & Settings"
                aria-label="Profile and Settings"
                aria-current={activeTab === 'settings' ? 'page' : undefined}
                className={`flex items-center gap-2 px-2.5 sm:px-3 py-1.5 rounded-full transition-colors border text-xs font-medium whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                  activeTab === 'settings'
                    ? 'bg-[#E8EAE4] border-[#24372F]/40 text-[#24372F]'
                    : 'bg-white hover:bg-[#E8EAE4] border-[#E8EAE4] text-[#24372F]'
                }`}
              >
                {userProfile.photoUrl ? (
                  <img
                    src={userProfile.photoUrl}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="w-6 h-6 rounded-full object-cover shrink-0"
                  />
                ) : (
                  <div className="w-6 h-6 rounded-full bg-[#24372F] text-[#F7F5EF] flex items-center justify-center text-[11px] font-bold shrink-0">
                    {(
                      userProfile.displayName?.trim() ||
                      userProfile.email?.trim() ||
                      'U'
                    )
                      .charAt(0)
                      .toUpperCase()}
                  </div>
                )}
                <span className="font-semibold max-w-[100px] sm:max-w-[120px] truncate hidden sm:inline">
                  {userProfile.displayName || userProfile.email || 'Account'}
                </span>
                <Settings className="w-3.5 h-3.5 text-[#292D2A]/60 shrink-0" />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => onSelectTab('settings')}
                  title="Settings"
                  aria-label="Open Settings"
                  aria-current={activeTab === 'settings' ? 'page' : undefined}
                  className={`p-2 rounded-full transition-colors border shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                    activeTab === 'settings'
                      ? 'bg-[#E8EAE4] border-[#24372F]/40 text-[#24372F]'
                      : 'bg-white hover:bg-[#E8EAE4] border-[#E8EAE4] text-[#292D2A]/75 hover:text-[#24372F]'
                  }`}
                >
                  <Settings className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={onOpenSignIn}
                  className="text-xs font-semibold px-4 py-2 rounded-full bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                >
                  Sign In
                </button>
              </>
            )}
          </div>
        </div>

        {/* Mobile Five-Destination Primary Navigation */}
        <nav
          className="grid grid-cols-5 md:hidden border-t border-[#E8EAE4] -mb-px"
          aria-label="Mobile navigation"
        >
          {PRIMARY_DESTINATIONS.map(({ id, label, icon: Icon }) => {
            const isActive = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectTab(id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex flex-col items-center justify-center gap-0.5 py-2 px-1 min-h-[44px] border-b-2 text-[11px] transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                  isActive
                    ? 'border-[#24372F] text-[#24372F] font-semibold'
                    : 'border-transparent text-[#292D2A]/70 hover:text-[#24372F]'
                }`}
              >
                <Icon
                  className={`w-4 h-4 ${
                    isActive ? 'text-[#24372F]' : 'text-[#292D2A]/50'
                  }`}
                />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </header>
  );
};
