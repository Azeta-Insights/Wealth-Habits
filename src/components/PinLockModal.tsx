import React, { useState, useEffect, useRef } from 'react';
import { Lock, ShieldCheck, KeyRound, AlertCircle, Eye, EyeOff, Fingerprint } from 'lucide-react';
import {
  MIN_PIN_LENGTH,
  MAX_PIN_LENGTH,
  isValidPinFormat,
  sanitizePinInput,
  unlockSessionWithPin,
  isBiometricEnabled,
  isBiometricSupported,
  authenticateBiometric
} from '../utils/cryptoStorage';

/**
 * Append a keypad digit to the current lock-screen PIN buffer without auto-submitting.
 * Preserves numeric-only input up to MAX_PIN_LENGTH (6 digits).
 */
export function appendPinDigit(currentPin: string, digit: string): string {
  const cleanCurrent = sanitizePinInput(currentPin);
  const cleanDigit = digit.replace(/[^0-9]/g, '');
  if (!cleanDigit || cleanCurrent.length >= MAX_PIN_LENGTH) {
    return cleanCurrent;
  }
  return (cleanCurrent + cleanDigit).slice(0, MAX_PIN_LENGTH);
}

/**
 * Whether the current lock-screen PIN entry is ready for explicit submission.
 */
export function canSubmitPinEntry(pin: string, isVerifying: boolean): boolean {
  return !isVerifying && isValidPinFormat(pin);
}

interface PinLockModalProps {
  isOpen: boolean;
  onUnlocked: () => void | Promise<void>;
  externalError?: string | null;
}

export const PinLockModal: React.FC<PinLockModalProps> = ({ isOpen, onUnlocked, externalError }) => {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [showDigits, setShowDigits] = useState(false);
  const [hasBiometric, setHasBiometric] = useState(false);
  const hasAutoPromptedRef = useRef(false);

  useEffect(() => {
    let isMounted = true;
    if (isOpen) {
      if (isBiometricEnabled()) {
        isBiometricSupported().then((supported) => {
          if (isMounted && supported) {
            setHasBiometric(true);
            // Prompt biometric once on modal appearance
            if (!hasAutoPromptedRef.current) {
              hasAutoPromptedRef.current = true;
              triggerBiometric(true);
            }
          }
        });
      } else {
        setHasBiometric(false);
      }
    } else {
      hasAutoPromptedRef.current = false;
      setPin('');
      setError(null);
      setIsVerifying(false);
    }
    return () => {
      isMounted = false;
    };
  }, [isOpen]);

  const triggerBiometric = async (isAutoPrompt = false) => {
    if (isVerifying) return;
    setIsVerifying(true);
    setError(null);
    try {
      const result = await authenticateBiometric();
      if (result.success) {
        setPin('');
        await onUnlocked();
      } else if (!(result.cancelled && isAutoPrompt)) {
        setError(
          result.error || 'Biometric unlock failed. Please enter your passcode to unlock.'
        );
      }
    } catch {
      if (!isAutoPrompt) {
        setError('Biometric unlock failed. Please enter your passcode to unlock.');
      }
    } finally {
      setIsVerifying(false);
    }
  };

  if (!isOpen) return null;

  const handleDigitClick = (digit: string) => {
    if (isVerifying) return;
    const nextPin = appendPinDigit(pin, digit);
    if (nextPin !== pin) {
      setPin(nextPin);
      setError(null);
    }
  };

  const handleDelete = () => {
    if (isVerifying) return;
    setPin((prev) => prev.slice(0, -1));
    setError(null);
  };

  const handleClear = () => {
    if (isVerifying) return;
    setPin('');
    setError(null);
  };

  const attemptUnlock = async (pinToTest: string) => {
    if (isVerifying) return;
    const cleanedPin = sanitizePinInput(pinToTest);
    if (!isValidPinFormat(cleanedPin)) {
      setError(`Enter your ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} digit passcode to unlock.`);
      return;
    }

    setIsVerifying(true);
    setError(null);

    try {
      const result = await unlockSessionWithPin(cleanedPin);
      if (result.success) {
        setPin('');
        await onUnlocked();
      } else {
        setError(result.error || 'Incorrect PIN. Please try again.');
        setPin('');
      }
    } catch {
      setError('Failed to verify PIN. Please try again.');
      setPin('');
    } finally {
      setIsVerifying(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    attemptUnlock(pin);
  };

  const isSubmitEnabled = canSubmitPinEntry(pin, isVerifying);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#1B241D]/80 backdrop-blur-md animate-fadeIn">
      <div className="bg-[#FDFBF7] rounded-3xl max-w-sm w-full p-6 sm:p-8 shadow-2xl border border-[#D5CBBF] text-center space-y-6">
        {/* Icon & Title */}
        <div className="space-y-2">
          <div className="w-14 h-14 rounded-2xl bg-[#3D5A45] text-white flex items-center justify-center mx-auto shadow-md">
            <Lock className="w-7 h-7" />
          </div>
          <h2 className="font-editorial text-2xl font-bold text-[#233227]">
            Wealth Habits Locked
          </h2>
          <p className="text-xs text-[#636C62]">
            Enter your {MIN_PIN_LENGTH}-to-{MAX_PIN_LENGTH} digit passcode, then tap Unlock.
          </p>
        </div>

        {/* PIN Dots Indicator */}
        <div className="flex justify-center items-center gap-3 py-2" aria-hidden="true">
          {Array.from({ length: MAX_PIN_LENGTH }, (_, idx) => {
            const hasVal = idx < pin.length;
            return (
              <div
                key={idx}
                className={`w-3.5 h-3.5 rounded-full transition-all duration-200 ${
                  hasVal
                    ? 'bg-[#3D5A45] scale-110 shadow-sm'
                    : 'bg-[#E2D9CA] border border-[#C5BCAD]'
                }`}
              />
            );
          })}
        </div>

        {/* Numeric Passcode Input & Explicit Unlock Submission */}
        <form onSubmit={handleFormSubmit} className="space-y-3">
          <div className="relative max-w-[240px] mx-auto">
            <input
              type={showDigits ? 'text' : 'password'}
              inputMode="numeric"
              pattern="[0-9]*"
              minLength={MIN_PIN_LENGTH}
              maxLength={MAX_PIN_LENGTH}
              autoComplete="current-password"
              aria-label="Passcode"
              value={pin}
              disabled={isVerifying}
              onChange={(e) => {
                const val = sanitizePinInput(e.target.value);
                setPin(val);
                if (error) setError(null);
              }}
              placeholder="••••••"
              autoFocus
              className="w-full text-center tracking-widest text-lg font-bold py-2 pr-9 pl-3 rounded-xl border border-[#D5CBBF] bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45] disabled:opacity-60"
            />
            <button
              type="button"
              disabled={isVerifying}
              aria-label={showDigits ? 'Hide passcode digits' : 'Show passcode digits'}
              onClick={() => setShowDigits(!showDigits)}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-[#8A9588] hover:text-[#233227] disabled:opacity-50"
            >
              {showDigits ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>

          <button
            type="submit"
            disabled={!isSubmitEnabled}
            className="w-full max-w-[240px] mx-auto py-2.5 px-4 rounded-2xl bg-[#3D5A45] hover:bg-[#324B39] text-white text-xs font-semibold flex items-center justify-center gap-2 shadow-sm transition active:scale-98 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <KeyRound className="w-4 h-4 text-[#C1DEC9]" />
            <span>{isVerifying ? 'Verifying Passcode...' : 'Unlock'}</span>
          </button>

          {(error || externalError) && (
            <div
              role="alert"
              className="p-2.5 rounded-xl bg-[#FEF3EB] border border-[#FCD8BD] text-[#B25E1A] text-xs font-semibold flex items-center justify-center gap-1.5 animate-shake"
            >
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{error || externalError}</span>
            </div>
          )}
        </form>

        {/* Biometric 1-Tap Unlock Button */}
        {hasBiometric && (
          <div className="pt-0">
            <button
              type="button"
              onClick={() => triggerBiometric(false)}
              disabled={isVerifying}
              className="w-full max-w-[240px] mx-auto py-2.5 px-4 rounded-2xl bg-white hover:bg-[#EFE9DE] border border-[#3D5A45]/35 text-[#233227] text-xs font-semibold flex items-center justify-center gap-2 shadow-xs transition active:scale-98 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Fingerprint className="w-4 h-4 text-[#3D5A45]" />
              <span>Unlock with Fingerprint / FaceID</span>
            </button>
          </div>
        )}

        {/* Numeric Keypad for fast tap */}
        <div className="grid grid-cols-3 gap-2 max-w-[240px] mx-auto pt-1">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
            <button
              key={digit}
              type="button"
              disabled={isVerifying || pin.length >= MAX_PIN_LENGTH}
              onClick={() => handleDigitClick(digit)}
              className="w-16 h-12 rounded-2xl bg-white border border-[#E2D9CA] text-base font-bold text-[#233227] shadow-sm hover:bg-[#EFE9DE] active:scale-95 transition-all disabled:opacity-55 disabled:cursor-not-allowed"
            >
              {digit}
            </button>
          ))}
          <button
            type="button"
            disabled={isVerifying || pin.length === 0}
            onClick={handleClear}
            className="w-16 h-12 rounded-2xl bg-[#FAF7F2] border border-[#E2D9CA] text-xs font-semibold text-[#636C62] hover:bg-[#EFE9DE] active:scale-95 transition-all disabled:opacity-55 disabled:cursor-not-allowed"
          >
            Clear
          </button>
          <button
            type="button"
            disabled={isVerifying || pin.length >= MAX_PIN_LENGTH}
            onClick={() => handleDigitClick('0')}
            className="w-16 h-12 rounded-2xl bg-white border border-[#E2D9CA] text-base font-bold text-[#233227] shadow-sm hover:bg-[#EFE9DE] active:scale-95 transition-all disabled:opacity-55 disabled:cursor-not-allowed"
          >
            0
          </button>
          <button
            type="button"
            disabled={isVerifying || pin.length === 0}
            onClick={handleDelete}
            aria-label="Delete last digit"
            className="w-16 h-12 rounded-2xl bg-[#FAF7F2] border border-[#E2D9CA] text-xs font-semibold text-[#636C62] hover:bg-[#EFE9DE] active:scale-95 transition-all disabled:opacity-55 disabled:cursor-not-allowed"
          >
            ⌫
          </button>
        </div>

        <div className="flex items-center justify-center gap-1.5 text-[11px] text-[#759A7E] font-medium pt-2">
          <ShieldCheck className="w-3.5 h-3.5 text-[#3D5A45]" />
          <span>Protected and stored on this device only</span>
        </div>
      </div>
    </div>
  );
};
