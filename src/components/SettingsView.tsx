import React, { useState, useEffect, useRef } from 'react';
import {
  User,
  Trash2,
  Download,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  LogIn,
  LogOut,
  Lock,
  KeyRound,
  BrainCircuit,
  Plus,
  X,
  Bell,
  Fingerprint,
  Clock,
  Sparkles,
  Tag
} from 'lucide-react';
import { CategoryKey, PRIMARY_CATEGORY_KEYS, TRANSACTION_CATEGORIES, TransactionEntity, UserProfile } from '../types';
import {
  MIN_PIN_LENGTH,
  MAX_PIN_LENGTH,
  isValidPinFormat,
  sanitizePinInput,
  isPinLockEnabled,
  enablePinLock,
  changePin,
  disablePinLock,
  lockSession,
  isBiometricSupported,
  isBiometricEnabled,
  registerBiometricUnlock,
  disableBiometricUnlock
} from '../utils/cryptoStorage';
import {
  getLastIndexedDbPinMigrationResult,
  migrateIndexedDbCacheForPinLock
} from '../utils/indexedDbStorage';
import {
  isNotificationSupported,
  getNotificationPermission,
  isReminderEnabled,
  setReminderEnabled,
  getReminderTime,
  setReminderTime,
  requestReminderPermission,
  sendTestReminder
} from '../utils/reminders';
import {
  getLearnedRules,
  learnCategoryRuleSafely,
  removeCategoryRuleSafely,
  resetCategoryRulesToDefaultSafely,
  CategoryRule
} from '../utils/categoryRules';
import {
  getCustomCategories,
  addCustomCategorySafely,
  removeCustomCategory,
  getCategoryDisplay,
  CustomCategory
} from '../utils/customCategories';
import { PWAInstallButton } from './PWAInstallButton';
import {
  auth,
  db,
  isFirebaseConfigured,
  hasCloudStatementTransactions,
  hasCloudFinancialHistory,
  CloudExistenceCheckResult
} from '../utils/firebase';
import type { ClearStatementDataResult, ClearFinancialHistoryResult } from '../App';

export interface DisablePasscodeWorkflowResult {
  success: boolean;
  pinEnabled: boolean;
  bioEnabled: boolean;
  message: string;
}

/**
 * Validate initial PIN creation & confirmation inputs against the shared 4-to-6 numeric digit policy.
 */
export function validatePinSetupInputs(newPin: string, confirmPin: string): string | null {
  if (!isValidPinFormat(newPin)) {
    return `PIN must be ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits`;
  }
  if (!isValidPinFormat(confirmPin)) {
    return `Please confirm with ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits`;
  }
  if (newPin !== confirmPin) {
    return 'PINs do not match';
  }
  return null;
}

/**
 * Validate Change Passcode inputs against the shared 4-to-6 numeric digit policy.
 */
export function validatePinChangeInputs(
  currentPin: string,
  newPin: string,
  confirmPin: string
): string | null {
  if (!isValidPinFormat(currentPin)) {
    return `Current PIN must be ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits`;
  }
  if (!isValidPinFormat(newPin)) {
    return `New PIN must be ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits`;
  }
  if (!isValidPinFormat(confirmPin)) {
    return `Confirm new PIN must be ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits`;
  }
  if (newPin !== confirmPin) {
    return 'New PINs do not match';
  }
  return null;
}

/**
 * Safe Disable Passcode workflow:
 * Calls disablePinLock(), inspects its real result, updates parent PIN state ONLY on success,
 * and keeps local PIN & biometric UI states consistent with actual storage state.
 */
export async function executeDisablePasscodeWorkflow(params: {
  disablePin: () => Promise<{ success: boolean; error?: string }>;
  checkPinEnabled: () => boolean;
  checkBiometricEnabled: () => boolean;
  onSuccessStateCommit: (nextPinEnabled: boolean, nextBioEnabled: boolean) => void;
  onFailureStateSync: (actualPinEnabled: boolean, actualBioEnabled: boolean) => void;
  onPinStatusChange?: (enabled: boolean) => void;
}): Promise<DisablePasscodeWorkflowResult> {
  const {
    disablePin,
    checkPinEnabled,
    checkBiometricEnabled,
    onSuccessStateCommit,
    onFailureStateSync,
    onPinStatusChange
  } = params;

  try {
    const res = await disablePin();
    const actualPinEnabled = checkPinEnabled();
    const actualBioEnabled = checkBiometricEnabled();

    if (res && res.success && !actualPinEnabled) {
      onSuccessStateCommit(false, actualBioEnabled);
      onPinStatusChange?.(false);
      return {
        success: true,
        pinEnabled: false,
        bioEnabled: actualBioEnabled,
        message:
          'Passcode lock and biometric unlock have been disabled. Your locally protected records are decrypted and ready for normal app use.'
      };
    }

    onFailureStateSync(actualPinEnabled, actualBioEnabled);
    return {
      success: false,
      pinEnabled: actualPinEnabled,
      bioEnabled: actualBioEnabled,
      message:
        res?.error ||
        'Could not disable passcode lock. Your passcode protection and encrypted records remain active.'
    };
  } catch {
    const actualPinEnabled = checkPinEnabled();
    const actualBioEnabled = checkBiometricEnabled();
    onFailureStateSync(actualPinEnabled, actualBioEnabled);
    return {
      success: false,
      pinEnabled: actualPinEnabled,
      bioEnabled: actualBioEnabled,
      message:
        'Could not disable passcode lock due to a storage or decryption error. Your passcode protection remains active.'
    };
  }
}

interface SettingsViewProps {
  userProfile: UserProfile | null;
  transactions: TransactionEntity[];
  reflectionCount?: number;
  hydratedRules?: CategoryRule[];
  hydrationRevision?: number;
  onOpenSignIn: () => void;
  onSignOut: () => void;
  onDeleteStatementData: () => Promise<ClearStatementDataResult> | ClearStatementDataResult;
  onDeleteAllData: () => Promise<ClearFinancialHistoryResult> | ClearFinancialHistoryResult;
  onSessionLocked?: () => void;
  onPinStatusChange?: (enabled: boolean) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  userProfile,
  transactions,
  reflectionCount = 0,
  hydratedRules,
  hydrationRevision = 0,
  onOpenSignIn,
  onSignOut,
  onDeleteStatementData,
  onDeleteAllData,
  onSessionLocked,
  onPinStatusChange
}) => {
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [isClearingFinancialHistory, setIsClearingFinancialHistory] = useState(false);
  const [cloudFinancialHistoryCheck, setCloudFinancialHistoryCheck] =
    useState<CloudExistenceCheckResult | null>(null);
  const [financialHistoryResult, setFinancialHistoryResult] = useState<ClearFinancialHistoryResult | null>(null);
  const [confirmClearStatements, setConfirmClearStatements] = useState(false);
  const [isClearingStatements, setIsClearingStatements] = useState(false);
  const [cloudStatementsCheck, setCloudStatementsCheck] =
    useState<CloudExistenceCheckResult | null>(null);
  const [statementClearResult, setStatementClearResult] = useState<ClearStatementDataResult | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Security / PIN Lock state
  const [pinEnabled, setPinEnabled] = useState(false);
  const [showPinSetup, setShowPinSetup] = useState(false);
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [isSavingPin, setIsSavingPin] = useState(false);

  // Dedicated Change Passcode state
  const [showChangePin, setShowChangePin] = useState(false);
  const [currentPinInput, setCurrentPinInput] = useState('');
  const [changeNewPin, setChangeNewPin] = useState('');
  const [changeConfirmPin, setChangeConfirmPin] = useState('');
  const [changePinError, setChangePinError] = useState<string | null>(null);
  const [isChangingPin, setIsChangingPin] = useState(false);

  // Dedicated Disable Passcode confirmation state
  const [confirmDisablePin, setConfirmDisablePin] = useState(false);
  const [isDisablingPin, setIsDisablingPin] = useState(false);
  const isDisablingPinRef = useRef(false);
  const [disablePinFeedback, setDisablePinFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Biometric state
  const [bioSupported, setBioSupported] = useState(false);
  const [bioEnabled, setBioEnabled] = useState(false);
  const [isSettingUpBio, setIsSettingUpBio] = useState(false);

  // Evening Check-in Reminder state
  const [remindersActive, setRemindersActive] = useState(false);
  const [reminderTime, setReminderTimeState] = useState('20:00');
  const [notificationPermission, setNotificationPermission] = useState<string>('default');
  const [isSendingTest, setIsSendingTest] = useState(false);

  // Category Rules state
  const [rules, setRules] = useState<CategoryRule[]>(() =>
    hydratedRules && hydratedRules.length > 0 ? hydratedRules : getLearnedRules()
  );
  const [showAddRule, setShowAddRule] = useState(false);
  const [newRuleKeyword, setNewRuleKeyword] = useState('');
  const [newRuleCategory, setNewRuleCategory] = useState<CategoryKey>('FOOD');

  // Custom Categories state
  const [customCategories, setCustomCategories] = useState<CustomCategory[]>([]);
  const [showAddCustomCat, setShowAddCustomCat] = useState(false);
  const [customCatName, setCustomCatName] = useState('');
  const [customCatEmoji, setCustomCatEmoji] = useState('🏷️');
  const [customCatKeywords, setCustomCatKeywords] = useState('');
  const [customCatError, setCustomCatError] = useState<string | null>(null);

  useEffect(() => {
    setPinEnabled(isPinLockEnabled());
    setRules(hydratedRules && hydratedRules.length > 0 ? hydratedRules : getLearnedRules());
    setCustomCategories(getCustomCategories());

    // Check biometrics
    isBiometricSupported().then((supported) => {
      setBioSupported(supported);
      setBioEnabled(isBiometricEnabled());
    });

    // Check reminders
    setRemindersActive(isReminderEnabled());
    setReminderTimeState(getReminderTime());
    setNotificationPermission(getNotificationPermission());
  }, []);

  // Re-sync learned rules immediately after encrypted local-data hydration completes
  useEffect(() => {
    if (hydratedRules !== undefined) {
      setRules(hydratedRules);
    } else {
      setRules(getLearnedRules());
    }
  }, [hydratedRules, hydrationRevision]);

  const localStatementCount = transactions.filter((t) => t.source === 'STATEMENT').length;
  const isCloudSyncActive = Boolean(auth?.currentUser && isFirebaseConfigured && db);
  const cloudSyncUid = auth?.currentUser?.uid || null;

  useEffect(() => {
    let active = true;
    if (!isCloudSyncActive || !cloudSyncUid || localStatementCount > 0) {
      setCloudStatementsCheck(null);
      return;
    }

    hasCloudStatementTransactions(cloudSyncUid)
      .then((result) => {
        if (active && auth?.currentUser?.uid === cloudSyncUid) {
          setCloudStatementsCheck(result);
        }
      })
      .catch(() => {
        if (active && auth?.currentUser?.uid === cloudSyncUid) {
          setCloudStatementsCheck({
            status: 'error',
            exists: false,
            error: 'Could not check synced cloud statement records right now.'
          });
        }
      });

    return () => {
      active = false;
    };
  }, [isCloudSyncActive, cloudSyncUid, localStatementCount]);

  const hasCloudOnlyStatements = cloudStatementsCheck?.status === 'found';
  const cloudStatementsCheckFailed = cloudStatementsCheck?.status === 'error';

  const canClearStatements =
    localStatementCount > 0 ||
    hasCloudOnlyStatements ||
    cloudStatementsCheckFailed ||
    statementClearResult?.status === 'partial';

  const handleConfirmClearStatements = async () => {
    if (isClearingStatements) return;
    setIsClearingStatements(true);
    setStatementClearResult(null);
    try {
      const result = await onDeleteStatementData();
      setStatementClearResult(result);
      if (result.status === 'success' || result.status === 'noop') {
        setConfirmClearStatements(false);
        setCloudStatementsCheck({ status: 'empty', exists: false });
      }
    } catch {
      setStatementClearResult({
        status: 'error',
        localDeletedCount: 0,
        cloudDeletedCount: 0,
        cloudMatchedCount: 0,
        cloudFailedCount: 0,
        cloudSyncActive: isCloudSyncActive,
        message: 'Could not complete statement deletion. Your local records were kept—please retry.'
      });
    } finally {
      setIsClearingStatements(false);
    }
  };

  useEffect(() => {
    let active = true;
    if (!isCloudSyncActive || !cloudSyncUid || transactions.length > 0 || reflectionCount > 0) {
      setCloudFinancialHistoryCheck(null);
      return;
    }

    hasCloudFinancialHistory(cloudSyncUid)
      .then((result) => {
        if (active && auth?.currentUser?.uid === cloudSyncUid) {
          setCloudFinancialHistoryCheck(result);
        }
      })
      .catch(() => {
        if (active && auth?.currentUser?.uid === cloudSyncUid) {
          setCloudFinancialHistoryCheck({
            status: 'error',
            exists: false,
            error: 'Could not check synced cloud financial history right now.'
          });
        }
      });

    return () => {
      active = false;
    };
  }, [isCloudSyncActive, cloudSyncUid, transactions.length, reflectionCount]);

  const hasCloudOnlyFinancialHistory = cloudFinancialHistoryCheck?.status === 'found';
  const cloudFinancialHistoryCheckFailed = cloudFinancialHistoryCheck?.status === 'error';

  const canClearFinancialHistory =
    transactions.length > 0 ||
    reflectionCount > 0 ||
    hasCloudOnlyFinancialHistory ||
    cloudFinancialHistoryCheckFailed ||
    financialHistoryResult?.status === 'partial';

  const handleConfirmClearFinancialHistory = async () => {
    if (isClearingFinancialHistory) return;
    setIsClearingFinancialHistory(true);
    setFinancialHistoryResult(null);
    try {
      const result = await onDeleteAllData();
      setFinancialHistoryResult(result);
      if (result.status === 'success' || result.status === 'noop') {
        setConfirmClearAll(false);
        setCloudFinancialHistoryCheck({ status: 'empty', exists: false });
        setCloudStatementsCheck({ status: 'empty', exists: false });
      }
    } catch {
      setFinancialHistoryResult({
        status: 'error',
        localDeletedTransactionsCount: 0,
        localDeletedReflectionsCount: 0,
        cloudDeletedTransactionsCount: 0,
        cloudDeletedReflectionsCount: 0,
        cloudFailedTransactionsCount: 0,
        cloudFailedReflectionsCount: 0,
        cloudSyncActive: isCloudSyncActive,
        message: 'Could not complete clearing financial history. Your local records were kept—please retry.'
      });
    } finally {
      setIsClearingFinancialHistory(false);
    }
  };

  const showNotification = (msg: string) => {
    setActionNotice(msg);
    setTimeout(() => setActionNotice(null), 3500);
  };

  // Toggle Biometrics
  const handleToggleBiometrics = async () => {
    if (bioEnabled) {
      disableBiometricUnlock();
      setBioEnabled(false);
      showNotification('Biometric unlock disabled');
    } else {
      setIsSettingUpBio(true);
      const res = await registerBiometricUnlock();
      setIsSettingUpBio(false);
      if (res.success) {
        setBioEnabled(true);
        showNotification('Fingerprint / FaceID unlock activated!');
      } else {
        showNotification(res.error || 'Failed to enable biometrics');
      }
    }
  };

  // Toggle Evening Reminders
  const handleToggleReminders = async () => {
    if (remindersActive) {
      setReminderEnabled(false);
      setRemindersActive(false);
      showNotification('Evening reminders turned off');
    } else {
      const granted = await requestReminderPermission();
      setNotificationPermission(getNotificationPermission());
      if (granted) {
        setRemindersActive(true);
        showNotification('Daily evening check-in reminders activated 🌱');
      } else {
        showNotification('Notification permission was not granted by your browser');
      }
    }
  };

  // Change Reminder Time
  const handleTimeChange = (newTime: string) => {
    setReminderTimeState(newTime);
    setReminderTime(newTime);
    showNotification(`Daily check-in time set to ${newTime}`);
  };

  // Send Test Reminder
  const handleSendTestReminder = async () => {
    setIsSendingTest(true);
    const res = await sendTestReminder();
    setIsSendingTest(false);
    if (res.success) {
      showNotification('Test notification sent! Check your device notifications.');
    } else {
      setNotificationPermission(getNotificationPermission());
      showNotification(res.error || 'Could not send test notification');
    }
  };

  // Handle Export CSV
  const handleExportCsv = () => {
    if (transactions.length === 0) return;
    const header = 'Date,Category,Type,Amount,Narration,Bank,Source,Reflection\n';
    const rows = transactions
      .map((t) => {
        const d = new Date(t.timestamp).toISOString();
        const safeNarr = (t.narration || '').replace(/"/g, '""');
        return `"${d}","${t.category}","${t.type}","${t.amount}","${safeNarr}","${t.bankName || ''}","${t.source}","${t.reflection || ''}"`;
      })
      .join('\n');

    const blob = new Blob([header + rows], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wealth_habits_export_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showNotification('Transactions exported to CSV.');
  };

  // Handle PIN Enable
  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingPin) return;
    setPinError(null);

    const validationError = validatePinSetupInputs(newPin, confirmPin);
    if (validationError) {
      setPinError(validationError);
      return;
    }

    setIsSavingPin(true);
    try {
      const enabled = await enablePinLock(newPin);
      if (!enabled) {
        setPinError('Failed to set up passcode lock');
        return;
      }
      const idbMigration =
        getLastIndexedDbPinMigrationResult() ?? (await migrateIndexedDbCacheForPinLock());
      setPinEnabled(true);
      onPinStatusChange?.(true);
      setShowPinSetup(false);
      setNewPin('');
      setConfirmPin('');
      if (!idbMigration.secure) {
        const warningMsg =
          idbMigration.error ||
          'Passcode lock is active for encrypted local storage, but the existing offline IndexedDB cache could not be cleared. That cache is not yet secure — please retry.';
        setDisablePinFeedback({ type: 'error', message: warningMsg });
        showNotification('Passcode lock enabled, but offline cache cleanup failed');
      } else {
        setDisablePinFeedback(null);
        showNotification('Passcode lock activated!');
      }
    } catch {
      setPinError('Failed to set up passcode lock');
    } finally {
      setIsSavingPin(false);
    }
  };

  // Reset dedicated Change Passcode form without altering encryption state
  const resetChangePinForm = () => {
    setShowChangePin(false);
    setCurrentPinInput('');
    setChangeNewPin('');
    setChangeConfirmPin('');
    setChangePinError(null);
    setIsChangingPin(false);
  };

  // Handle Change Passcode via changePin()
  const handleChangePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isChangingPin) return;
    setChangePinError(null);

    const validationError = validatePinChangeInputs(currentPinInput, changeNewPin, changeConfirmPin);
    if (validationError) {
      setChangePinError(validationError);
      return;
    }

    setIsChangingPin(true);
    try {
      const result = await changePin(currentPinInput, changeNewPin);
      if (result.success) {
        const stillEnabled = isPinLockEnabled();
        setPinEnabled(stillEnabled);
        onPinStatusChange?.(stillEnabled);
        setBioEnabled(isBiometricEnabled());
        resetChangePinForm();
        showNotification('Passcode updated successfully!');
      } else {
        const stillEnabled = isPinLockEnabled();
        setPinEnabled(stillEnabled);
        onPinStatusChange?.(stillEnabled);
        setChangePinError(result.error || 'Failed to update passcode');
      }
    } catch {
      const stillEnabled = isPinLockEnabled();
      setPinEnabled(stillEnabled);
      onPinStatusChange?.(stillEnabled);
      setChangePinError('Failed to update passcode');
    } finally {
      setIsChangingPin(false);
    }
  };

  // Open or toggle Disable Passcode confirmation without invoking disablePinLock
  const handleToggleDisablePinConfirm = () => {
    if (isDisablingPinRef.current) return;
    if (showChangePin) {
      resetChangePinForm();
    }
    setDisablePinFeedback(null);
    setConfirmDisablePin((prev) => !prev);
  };

  // Cancel Disable Passcode confirmation without altering encryption or biometric state
  const handleCancelDisablePin = () => {
    if (isDisablingPinRef.current) return;
    setConfirmDisablePin(false);
  };

  // Confirmed PIN Disable via disablePinLock()
  const handleConfirmDisablePin = async () => {
    if (isDisablingPinRef.current) return;
    isDisablingPinRef.current = true;
    setIsDisablingPin(true);
    setDisablePinFeedback(null);

    try {
      const outcome = await executeDisablePasscodeWorkflow({
        disablePin: () => disablePinLock(),
        checkPinEnabled: () => isPinLockEnabled(),
        checkBiometricEnabled: () => isBiometricEnabled(),
        onSuccessStateCommit: (nextPinEnabled, nextBioEnabled) => {
          setPinEnabled(nextPinEnabled);
          setBioEnabled(nextBioEnabled);
          resetChangePinForm();
          setConfirmDisablePin(false);
        },
        onFailureStateSync: (actualPinEnabled, actualBioEnabled) => {
          setPinEnabled(actualPinEnabled);
          setBioEnabled(actualBioEnabled);
        },
        onPinStatusChange
      });

      setDisablePinFeedback({
        type: outcome.success ? 'success' : 'error',
        message: outcome.message
      });
      showNotification(
        outcome.success
          ? 'Passcode lock and biometric unlock disabled'
          : outcome.message
      );
    } finally {
      isDisablingPinRef.current = false;
      setIsDisablingPin(false);
    }
  };

  // Handle Lock Now
  const handleLockNow = () => {
    lockSession();
    if (onSessionLocked) onSessionLocked();
  };

  // Handle Add Category Rule
  const handleAddCustomRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedKeyword = newRuleKeyword.trim();
    if (!trimmedKeyword) return;
    const { rules: updatedRules, writeResult } = await learnCategoryRuleSafely(
      trimmedKeyword,
      newRuleCategory
    );
    if (!writeResult.success) {
      showNotification(
        writeResult.error ||
          'Could not save learned category rule. Your existing rules remain unchanged.'
      );
      return;
    }
    setRules(updatedRules);
    setNewRuleKeyword('');
    setShowAddRule(false);
    showNotification(
      `Learned rule: "${trimmedKeyword}" → ${TRANSACTION_CATEGORIES[newRuleCategory]?.displayName || newRuleCategory}`
    );
  };

  // Handle Delete Rule
  const handleDeleteRule = async (keyword: string) => {
    const { rules: updatedRules, writeResult } = await removeCategoryRuleSafely(keyword);
    if (!writeResult.success) {
      showNotification(
        writeResult.error ||
          'Could not update learned category rules. Your existing rules remain unchanged.'
      );
      return;
    }
    setRules(updatedRules);
    showNotification(`Rule "${keyword}" removed`);
  };

  // Reset Rules
  const handleResetRules = async () => {
    const { rules: updatedRules, writeResult } = await resetCategoryRulesToDefaultSafely();
    if (!writeResult.success) {
      showNotification(
        writeResult.error ||
          'Could not reset learned category rules. Your existing rules remain unchanged.'
      );
      return;
    }
    setRules(updatedRules);
    showNotification('Reset category rules to default');
  };

  // Handle Add Custom Category
  const handleAddCustomCategory = (e: React.FormEvent) => {
    e.preventDefault();
    setCustomCatError(null);
    const keywords = customCatKeywords
      .split(',')
      .map((k) => k.trim())
      .filter((k) => k.length > 0);

    const result = addCustomCategorySafely(customCatName, customCatEmoji, keywords);
    if (!result.success) {
      setCustomCatError(result.error);
      return;
    }

    setCustomCategories(getCustomCategories());
    setCustomCatName('');
    setCustomCatEmoji('🏷️');
    setCustomCatKeywords('');
    setCustomCatError(null);
    setShowAddCustomCat(false);
    showNotification(`Created custom category: ${result.category.emoji} ${result.category.displayName}`);
  };

  // Handle Delete Custom Category
  const handleDeleteCustomCategory = (idOrKey: string) => {
    removeCustomCategory(idOrKey);
    setCustomCategories(getCustomCategories());
    showNotification('Custom category removed');
  };

  return (
    <div className="space-y-6 pb-16 animate-fadeIn w-full">
      {actionNotice && (
        <div className="p-4 rounded-2xl bg-[#EAF5EC] border border-[#BFE3C7] text-[#20603D] text-xs font-semibold flex items-center space-x-2 animate-fadeIn shadow-sm max-w-2xl mx-auto">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{actionNotice}</span>
        </div>
      )}

      {/* Responsive 2-Column Grid on Desktop */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        {/* Left Column: Account, Install & Banks */}
        <div className="space-y-6">
          {/* 1. Profile Card with Modern Emerald Styling */}
          <div className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E2EBDC] shadow-sm space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center space-x-4">
                {userProfile?.photoUrl ? (
                  <img
                    src={userProfile.photoUrl}
                    alt=""
                    className="w-14 h-14 rounded-2xl object-cover ring-2 ring-[#059669]/30 shadow-sm"
                  />
                ) : (
                  <div
                    className="w-14 h-14 rounded-2xl text-white flex items-center justify-center text-xl font-bold font-editorial shadow-md shadow-[#059669]/20"
                    style={{
                      background: 'linear-gradient(135deg, #15803D 0%, #059669 60%, #047857 100%)'
                    }}
                  >
                    {userProfile?.displayName?.trim() ? (
                      userProfile.displayName.trim().charAt(0).toUpperCase()
                    ) : userProfile?.email?.trim() ? (
                      userProfile.email.trim().charAt(0).toUpperCase()
                    ) : (
                      <User className="w-6 h-6" />
                    )}
                  </div>
                )}
                <div>
                  <h3 className="font-editorial text-lg sm:text-xl font-bold text-[#143D22]">
                    {userProfile?.displayName || userProfile?.email || 'Guest User'}
                  </h3>
                  <p className="text-xs text-[#4A6352]">
                    {userProfile?.email || 'Local session active'}
                  </p>
                  {auth?.currentUser && (
                    <div className="flex items-center gap-1.5 mt-1">
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#D1FAE5] text-[#065F46] border border-[#A7F3D0]/60">
                        {auth.currentUser.isAnonymous
                          ? 'Guest Mode'
                          : auth.currentUser.providerData && auth.currentUser.providerData.length > 0 && auth.currentUser.providerData[0]?.providerId === 'google.com'
                          ? 'Google Account'
                          : 'Email Account'}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center space-x-2">
                <PWAInstallButton variant="outline" />
                {userProfile ? (
                  <>
                    <button
                      onClick={onOpenSignIn}
                      className="px-3.5 py-2 rounded-xl border border-[#CCE3D1] text-xs font-bold text-[#143D22] hover:bg-[#F0FDF4] transition active:scale-95"
                    >
                      Account Details
                    </button>
                    <button
                      onClick={onSignOut}
                      className="px-3.5 py-2 rounded-xl border border-[#FDE68A] text-xs font-bold text-[#D97706] hover:bg-[#FFFBEB] flex items-center space-x-1 transition active:scale-95"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span>Sign Out</span>
                    </button>
                  </>
                ) : (
                  <button
                    onClick={onOpenSignIn}
                    className="px-4 py-2 rounded-xl text-white text-xs font-bold flex items-center space-x-1.5 shadow-md shadow-[#059669]/20 transition active:scale-95"
                    style={{
                      background: 'linear-gradient(135deg, #15803D 0%, #059669 100%)'
                    }}
                  >
                    <LogIn className="w-3.5 h-3.5" />
                    <span>Sign In</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* 2. Passcode Security Lock */}
          <div className="bg-white rounded-3xl p-6 border border-[#E8E2D9] shadow-sm space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center space-x-2.5">
                <KeyRound className="w-5 h-5 text-[#3D5A45]" />
                <div>
                  <h4 className="font-editorial text-base font-bold text-[#233227]">
                    Passcode Security Lock
                  </h4>
                  <p className="text-xs text-[#636C62]">
                    Protect your transactions and financial history with a 4-to-6 digit passcode on this device.
                  </p>
                </div>
              </div>

              <span
                className={`px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider shrink-0 ${
                  pinEnabled ? 'bg-[#E4ECE4] text-[#20603D]' : 'bg-[#FAF7F2] text-[#8A9588] border border-[#E8E2D9]'
                }`}
              >
                {pinEnabled ? 'Protected' : 'Off'}
              </span>
            </div>

            {/* PIN Controls */}
            {!pinEnabled ? (
              <div>
                {!showPinSetup ? (
                  <button
                    onClick={() => {
                      setDisablePinFeedback(null);
                      setShowPinSetup(true);
                    }}
                    className="px-4 py-2.5 rounded-xl bg-[#3D5A45] hover:bg-[#344D3A] text-white text-xs font-semibold flex items-center space-x-2 shadow-sm transition"
                  >
                    <Lock className="w-4 h-4" />
                    <span>Enable Passcode Lock</span>
                  </button>
                ) : (
                  <form onSubmit={handleSavePin} className="p-4 rounded-2xl bg-[#FAF7F2] border border-[#E2D9CA] space-y-3 animate-fadeIn">
                    <h5 className="text-xs font-bold text-[#233227]">
                      Set a {MIN_PIN_LENGTH}-to-{MAX_PIN_LENGTH} Digit Passcode
                    </h5>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="password"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        minLength={MIN_PIN_LENGTH}
                        maxLength={MAX_PIN_LENGTH}
                        autoComplete="new-password"
                        required
                        disabled={isSavingPin}
                        placeholder="Enter Passcode (4–6 digits)"
                        value={newPin}
                        onChange={(e) => {
                          setNewPin(sanitizePinInput(e.target.value));
                          if (pinError) setPinError(null);
                        }}
                        className="px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45] disabled:opacity-60"
                      />
                      <input
                        type="password"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        minLength={MIN_PIN_LENGTH}
                        maxLength={MAX_PIN_LENGTH}
                        autoComplete="new-password"
                        required
                        disabled={isSavingPin}
                        placeholder="Confirm Passcode"
                        value={confirmPin}
                        onChange={(e) => {
                          setConfirmPin(sanitizePinInput(e.target.value));
                          if (pinError) setPinError(null);
                        }}
                        className="px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45] disabled:opacity-60"
                      />
                    </div>

                    {pinError && (
                      <p role="alert" className="text-[11px] text-[#C53B27] font-semibold flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>{pinError}</span>
                      </p>
                    )}

                    <div className="flex gap-2 pt-1">
                      <button
                        type="submit"
                        disabled={isSavingPin || !isValidPinFormat(newPin) || !isValidPinFormat(confirmPin)}
                        className="px-4 py-2 rounded-xl bg-[#3D5A45] text-white text-xs font-semibold hover:bg-[#344D3A] disabled:opacity-55 disabled:cursor-not-allowed"
                      >
                        {isSavingPin ? 'Activating...' : 'Activate Passcode'}
                      </button>
                      <button
                        type="button"
                        disabled={isSavingPin}
                        onClick={() => {
                          setShowPinSetup(false);
                          setNewPin('');
                          setConfirmPin('');
                          setPinError(null);
                        }}
                        className="px-3 py-2 rounded-xl border border-[#D5CBBF] text-xs text-[#636C62] hover:bg-white disabled:opacity-55"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </div>
            ) : (
              <div className="space-y-3 pt-1">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={isDisablingPin}
                    onClick={handleLockNow}
                    className="px-3.5 py-2 rounded-xl bg-[#233227] hover:bg-[#1B241D] text-white text-xs font-semibold flex items-center space-x-1.5 shadow-sm transition disabled:opacity-55 disabled:cursor-not-allowed"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Lock App Now</span>
                  </button>
                  <button
                    type="button"
                    disabled={isDisablingPin}
                    onClick={() => {
                      setConfirmDisablePin(false);
                      setDisablePinFeedback(null);
                      if (showChangePin) {
                        resetChangePinForm();
                      } else {
                        setChangePinError(null);
                        setShowChangePin(true);
                      }
                    }}
                    className="px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs font-semibold text-[#233227] hover:bg-[#FAF7F2] transition disabled:opacity-55 disabled:cursor-not-allowed"
                  >
                    Change Passcode
                  </button>
                  <button
                    type="button"
                    disabled={isDisablingPin}
                    aria-expanded={confirmDisablePin}
                    onClick={handleToggleDisablePinConfirm}
                    className="px-3.5 py-2 rounded-xl border border-[#9A4A2E]/40 bg-[#F7F5EF] text-xs font-semibold text-[#9A4A2E] hover:bg-[#9A4A2E]/10 transition disabled:opacity-55 disabled:cursor-not-allowed"
                  >
                    {isDisablingPin ? 'Disabling...' : 'Disable Passcode'}
                  </button>
                </div>

                {confirmDisablePin && (
                  <div
                    role="region"
                    aria-label="Confirm Disable Passcode"
                    className="p-4 rounded-2xl bg-[#F7F5EF] border border-[#9A4A2E]/35 space-y-3 animate-fadeIn text-[#24372F]"
                  >
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-4 h-4 text-[#9A4A2E] shrink-0 mt-0.5" />
                      <div className="space-y-1">
                        <p className="text-xs font-bold text-[#9A4A2E]">
                          Confirm Disable Passcode
                        </p>
                        <p className="text-[11px] text-[#24372F]/85 leading-relaxed">
                          Device passcode protection will be removed and your locally protected records will be decrypted for normal app use on this device.
                        </p>
                      </div>
                    </div>

                    <ul className="list-disc pl-5 space-y-1 text-[11px] text-[#24372F]/80 leading-relaxed bg-white p-3 rounded-xl border border-[#E8EAE4]">
                      <li>
                        Biometric unlock (Fingerprint / FaceID) will also be disabled{bioEnabled ? ' and removed from this device' : ''}.
                      </li>
                      <li>
                        Your transactions, reflections, profile, rules, and cloud sync settings will remain intact.
                      </li>
                    </ul>

                    <div className="flex flex-wrap gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={isDisablingPin}
                        onClick={handleConfirmDisablePin}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-[#9A4A2E] hover:bg-[#7F3B24] text-[#F7F5EF] text-xs font-semibold transition disabled:opacity-55 disabled:cursor-not-allowed"
                      >
                        {isDisablingPin ? 'Disabling Passcode...' : 'Yes, Disable Passcode'}
                      </button>
                      <button
                        type="button"
                        disabled={isDisablingPin}
                        onClick={handleCancelDisablePin}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-white border border-[#E8EAE4] hover:border-[#A9B9A5] text-xs font-semibold text-[#24372F] transition disabled:opacity-55 disabled:cursor-not-allowed"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {showChangePin && (
                  <form
                    onSubmit={handleChangePin}
                    className="p-4 rounded-2xl bg-[#FAF7F2] border border-[#E2D9CA] space-y-3 animate-fadeIn"
                  >
                    <h5 className="text-xs font-bold text-[#233227]">Change Passcode</h5>
                    <div className="space-y-2">
                      <div>
                        <label htmlFor="change-pin-current" className="block text-[11px] font-semibold text-[#636C62] mb-1">
                          Current Passcode
                        </label>
                        <input
                          id="change-pin-current"
                          type="password"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          minLength={MIN_PIN_LENGTH}
                          maxLength={MAX_PIN_LENGTH}
                          autoComplete="current-password"
                          required
                          disabled={isChangingPin}
                          placeholder="Enter current passcode"
                          value={currentPinInput}
                          onChange={(e) => {
                            setCurrentPinInput(sanitizePinInput(e.target.value));
                            if (changePinError) setChangePinError(null);
                          }}
                          className="w-full px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45] disabled:opacity-60"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div>
                          <label htmlFor="change-pin-new" className="block text-[11px] font-semibold text-[#636C62] mb-1">
                            New Passcode ({MIN_PIN_LENGTH}–{MAX_PIN_LENGTH} digits)
                          </label>
                          <input
                            id="change-pin-new"
                            type="password"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            minLength={MIN_PIN_LENGTH}
                            maxLength={MAX_PIN_LENGTH}
                            autoComplete="new-password"
                            required
                            disabled={isChangingPin}
                            placeholder="Enter new passcode"
                            value={changeNewPin}
                            onChange={(e) => {
                              setChangeNewPin(sanitizePinInput(e.target.value));
                              if (changePinError) setChangePinError(null);
                            }}
                            className="w-full px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45] disabled:opacity-60"
                          />
                        </div>
                        <div>
                          <label htmlFor="change-pin-confirm" className="block text-[11px] font-semibold text-[#636C62] mb-1">
                            Confirm New Passcode
                          </label>
                          <input
                            id="change-pin-confirm"
                            type="password"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            minLength={MIN_PIN_LENGTH}
                            maxLength={MAX_PIN_LENGTH}
                            autoComplete="new-password"
                            required
                            disabled={isChangingPin}
                            placeholder="Re-enter new passcode"
                            value={changeConfirmPin}
                            onChange={(e) => {
                              setChangeConfirmPin(sanitizePinInput(e.target.value));
                              if (changePinError) setChangePinError(null);
                            }}
                            className="w-full px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45] disabled:opacity-60"
                          />
                        </div>
                      </div>
                    </div>

                    {changePinError && (
                      <p role="alert" className="text-[11px] text-[#C53B27] font-semibold flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{changePinError}</span>
                      </p>
                    )}

                    <div className="flex gap-2 pt-1">
                      <button
                        type="submit"
                        disabled={
                          isChangingPin ||
                          !isValidPinFormat(currentPinInput) ||
                          !isValidPinFormat(changeNewPin) ||
                          !isValidPinFormat(changeConfirmPin)
                        }
                        className="px-4 py-2 rounded-xl bg-[#3D5A45] text-white text-xs font-semibold hover:bg-[#344D3A] disabled:opacity-55 disabled:cursor-not-allowed"
                      >
                        {isChangingPin ? 'Updating...' : 'Update Passcode'}
                      </button>
                      <button
                        type="button"
                        disabled={isChangingPin}
                        onClick={resetChangePinForm}
                        className="px-3 py-2 rounded-xl border border-[#D5CBBF] text-xs text-[#636C62] hover:bg-white disabled:opacity-60"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}

            {/* Biometric Toggle when Passcode is Active & Device Supports it */}
            {pinEnabled && bioSupported && (
              <div className="p-3.5 rounded-2xl bg-[#F4F8F5] border border-[#CDE5D4] flex items-center justify-between gap-3">
                <div className="flex items-center space-x-2.5">
                  <div className="w-8 h-8 rounded-xl bg-[#3D5A45] text-white flex items-center justify-center shrink-0 shadow-xs">
                    <Fingerprint className="w-4 h-4" />
                  </div>
                  <div>
                    <p className="text-xs font-bold text-[#143D22]">Fingerprint / FaceID Unlock</p>
                    <p className="text-[11px] text-[#4A6352]">
                      Convenience unlock on this device (caches session key in browser storage; use passcode only on shared devices).
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleToggleBiometrics}
                  disabled={isSettingUpBio || isDisablingPin}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold transition active:scale-95 cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed ${
                    bioEnabled
                      ? 'bg-[#E4ECE4] text-[#143D22] border border-[#B3D6BD] hover:bg-[#D4E8DC]'
                      : 'bg-[#3D5A45] text-white hover:bg-[#344D3A] shadow-xs'
                  }`}
                >
                  {isSettingUpBio ? 'Verifying...' : bioEnabled ? 'Enabled' : 'Enable'}
                </button>
              </div>
            )}

            {disablePinFeedback && (
              <div
                role={disablePinFeedback.type === 'success' ? 'status' : 'alert'}
                className={`p-3.5 rounded-2xl border text-[11px] flex items-start justify-between gap-2 animate-fadeIn ${
                  disablePinFeedback.type === 'success'
                    ? 'bg-[#F7F5EF] border-[#A9B9A5] text-[#24372F]'
                    : 'bg-[#F7F5EF] border-[#9A4A2E]/45 text-[#9A4A2E]'
                }`}
              >
                <div className="flex items-start gap-2">
                  {disablePinFeedback.type === 'success' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#24372F]" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#9A4A2E]" />
                  )}
                  <p className="leading-relaxed font-medium">{disablePinFeedback.message}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setDisablePinFeedback(null)}
                  aria-label="Dismiss passcode notice"
                  className="p-0.5 opacity-70 hover:opacity-100 shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className="flex items-start gap-2 text-[11px] text-[#636C62] bg-[#FAF7F2] p-3 rounded-2xl border border-[#EFE9DE]">
              <ShieldCheck className="w-4 h-4 text-[#3D5A45] shrink-0 mt-0.5" />
              <span>
                When enabled, your protected local data stays encrypted on this device. Moving this tab to the background (such as switching tabs or minimising the browser) or reopening the app locks your session automatically. If the window stays visible beside other apps, use Lock Now to lock immediately.
              </span>
            </div>
          </div>

          {/* 3. Daily Cash & POS Check-in Card */}
          <div className="bg-white rounded-3xl p-6 border border-[#E8E2D9] shadow-sm space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center space-x-2.5">
                <div className="w-9 h-9 rounded-2xl bg-[#FAF7F2] text-[#3D5A45] border border-[#E8E2D9] flex items-center justify-center">
                  <Bell className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="font-editorial text-base font-bold text-[#233227]">
                    Daily Cash & POS Check-in
                  </h4>
                  <p className="text-xs text-[#636C62]">
                    Gentle evening prompt so unbanked cash, keke, or street POS spends don't slip away.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleToggleReminders}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                  remindersActive ? 'bg-[#3D5A45]' : 'bg-[#E2D9CA]'
                }`}
                aria-label="Toggle evening check-in reminder"
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                    remindersActive ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {/* Time & Test Button when Active */}
            {remindersActive ? (
              <div className="space-y-3 pt-1">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-2xl bg-[#FAF7F2] border border-[#E8E2D9]">
                  <div className="flex items-center space-x-2">
                    <Clock className="w-4 h-4 text-[#3D5A45]" />
                    <span className="text-xs font-semibold text-[#233227]">Check-in Time</span>
                  </div>
                  <div className="flex items-center space-x-2">
                    <input
                      type="time"
                      value={reminderTime}
                      onChange={(e) => handleTimeChange(e.target.value)}
                      className="px-3 py-1.5 rounded-xl border border-[#D5CBBF] text-xs font-bold text-[#233227] bg-white focus:outline-none focus:ring-2 focus:ring-[#3D5A45]"
                    />
                    <span className="text-[11px] text-[#636C62] font-medium">Daily</span>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleSendTestReminder}
                    disabled={isSendingTest}
                    className="px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs font-semibold text-[#233227] hover:bg-[#FAF7F2] transition flex items-center space-x-1.5 active:scale-95 cursor-pointer"
                  >
                    <Bell className="w-3.5 h-3.5 text-[#3D5A45]" />
                    <span>{isSendingTest ? 'Sending...' : 'Send Test Reminder'}</span>
                  </button>

                  <span className="text-[11px] text-[#20603D] font-medium flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Active at {reminderTime}</span>
                  </span>
                </div>
              </div>
            ) : (
              <div className="pt-1">
                <p className="text-xs text-[#636C62] leading-relaxed">
                  Most Nigerian daily spends happen on the go via cash, bus conductor, or roadside POS. Turn on reminders to review your evening rhythm in seconds.
                </p>
              </div>
            )}

            {notificationPermission === 'denied' && (
              <div className="p-3 rounded-2xl bg-[#FEF3EB] border border-[#FCD8BD] text-[#B25E1A] text-xs space-y-1">
                <div className="flex items-center gap-1.5 font-bold">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>Browser notifications are blocked</span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  To enable gentle evening prompts, tap the lock or site settings icon in your browser address bar and switch Notifications to <strong>Allow</strong>.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Rules and Data Controls */}
        <div className="space-y-6">

          {/* 5. Smart Merchant Memory */}
          <div className="bg-white rounded-3xl p-6 border border-[#E8E2D9] shadow-sm space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center space-x-2.5">
                <BrainCircuit className="w-5 h-5 text-[#3D5A45]" />
                <div>
                  <h4 className="font-editorial text-base font-bold text-[#233227]">
                    Smart Merchant Memory
                  </h4>
                  <p className="text-xs text-[#636C62]">
                    Whenever you choose a category or write a note, Wealth Habits remembers that merchant pattern for all your future bank alerts.
                  </p>
                </div>
              </div>

              <button
                onClick={() => setShowAddRule(!showAddRule)}
                className="px-3 py-1.5 rounded-xl border border-[#3D5A45] text-[#3D5A45] text-xs font-semibold hover:bg-[#E4ECE4] transition flex items-center space-x-1 shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Rule</span>
              </button>
            </div>

            {/* Add Rule Form */}
            {showAddRule && (
              <form onSubmit={handleAddCustomRule} className="p-4 rounded-2xl bg-[#FAF7F2] border border-[#E2D9CA] space-y-3 animate-fadeIn">
                <h5 className="text-xs font-bold text-[#233227]">New Merchant Categorization Rule</h5>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    required
                    placeholder="Merchant keyword (e.g. Mama Nkechi, TOTAL)"
                    value={newRuleKeyword}
                    onChange={(e) => setNewRuleKeyword(e.target.value)}
                    className="px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45]"
                  />
                  <select
                    value={newRuleCategory}
                    onChange={(e) => setNewRuleCategory(e.target.value as CategoryKey)}
                    className="px-3.5 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none"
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
                </div>
                <div className="flex gap-2">
                  <button
                    type="submit"
                    className="px-4 py-2 rounded-xl bg-[#3D5A45] text-white text-xs font-semibold hover:bg-[#344D3A]"
                  >
                    Save Rule
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddRule(false)}
                    className="px-3 py-2 rounded-xl border border-[#D5CBBF] text-xs text-[#636C62] hover:bg-white"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {/* Rules List */}
            <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
              {rules.length === 0 ? (
                <p className="text-xs text-[#8A9588] italic py-2 text-center">No category rules learned yet.</p>
              ) : (
                rules.map((rule) => {
                  const cat = getCategoryDisplay(rule.category);
                  return (
                    <div
                      key={rule.id}
                      className="flex items-center justify-between p-2.5 rounded-xl bg-[#FAF7F2] border border-[#EFE9DE] text-xs"
                    >
                      <div className="flex items-center space-x-2">
                        <span className="font-bold text-[#233227]">{rule.merchantPattern}</span>
                        <span className="text-[#8A9588]">&rarr;</span>
                        <span className="inline-flex items-center gap-1 font-semibold text-[#3D5A45]">
                          <span>{cat.emoji}</span>
                          <span>{cat.displayName}</span>
                        </span>
                      </div>

                      <button
                        onClick={() => handleDeleteRule(rule.id)}
                        className="text-[#8A9588] hover:text-[#C53B27] p-1 transition"
                        title="Remove rule"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="flex justify-end pt-1">
              <button
                onClick={handleResetRules}
                className="text-[11px] text-[#636C62] hover:text-[#233227] underline"
              >
                Reset to default Nigerian rules
              </button>
            </div>
          </div>

          {/* 6. Custom Spending Categories */}
          <div className="bg-white rounded-3xl p-6 border border-[#E8E2D9] shadow-sm space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center space-x-2.5">
                <Tag className="w-5 h-5 text-[#3D5A45]" />
                <div>
                  <h4 className="font-editorial text-base font-bold text-[#233227]">
                    Custom Spending Categories
                  </h4>
                  <p className="text-xs text-[#636C62]">
                    Create non-limiting categories tailored to your financial habits (e.g. Ajo contribution, Church building, Crypto).
                  </p>
                </div>
              </div>

              <button
                onClick={() => {
                  setShowAddCustomCat(!showAddCustomCat);
                  setCustomCatError(null);
                }}
                className="px-3 py-1.5 rounded-xl border border-[#3D5A45] text-[#3D5A45] text-xs font-semibold hover:bg-[#E4ECE4] transition flex items-center space-x-1 shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Category</span>
              </button>
            </div>

            {/* Add Custom Category Form */}
            {showAddCustomCat && (
              <form onSubmit={handleAddCustomCategory} className="p-4 rounded-2xl bg-[#FAF7F2] border border-[#E2D9CA] space-y-3 animate-fadeIn">
                <h5 className="text-xs font-bold text-[#233227]">Create Custom Category</h5>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    type="text"
                    required
                    placeholder="Category Name (e.g. Ajo / Esusu)"
                    value={customCatName}
                    onChange={(e) => {
                      setCustomCatName(e.target.value);
                      if (customCatError) setCustomCatError(null);
                    }}
                    className="px-3 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none focus:ring-2 focus:ring-[#3D5A45]"
                  />
                  <input
                    type="text"
                    placeholder="Emoji (e.g. 🪙 or 🤝)"
                    value={customCatEmoji}
                    onChange={(e) => setCustomCatEmoji(e.target.value)}
                    className="px-3 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none"
                  />
                  <input
                    type="text"
                    placeholder="Keywords (comma separated)"
                    value={customCatKeywords}
                    onChange={(e) => setCustomCatKeywords(e.target.value)}
                    className="px-3 py-2 rounded-xl border border-[#D5CBBF] text-xs bg-white text-[#233227] focus:outline-none"
                  />
                </div>
                {customCatError && (
                  <p className="text-xs font-medium text-[#B91C1C]" role="alert">
                    {customCatError}
                  </p>
                )}
                <div className="flex gap-2">
                  <button
                    type="submit"
                    className="px-4 py-2 rounded-xl bg-[#3D5A45] text-white text-xs font-semibold hover:bg-[#344D3A]"
                  >
                    Save Category
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddCustomCat(false);
                      setCustomCatError(null);
                    }}
                    className="px-3 py-2 rounded-xl border border-[#D5CBBF] text-xs text-[#636C62] hover:bg-white"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {/* Custom Categories List */}
            <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
              {customCategories.length === 0 ? (
                <p className="text-xs text-[#8A9588] italic py-2 text-center">
                  No custom categories yet. Tap &quot;New Category&quot; to define your own.
                </p>
              ) : (
                customCategories.map((c) => (
                  <div
                    key={c.id}
                    className="flex items-center justify-between p-2.5 rounded-xl bg-[#FAF7F2] border border-[#EFE9DE] text-xs"
                  >
                    <div className="flex items-center space-x-2">
                      <span className="text-base">{c.emoji}</span>
                      <span className="font-bold text-[#233227]">{c.displayName}</span>
                      {c.keywords.length > 0 && (
                        <span className="text-[10px] text-[#759A7E] font-medium hidden sm:inline">
                          ({c.keywords.slice(0, 3).join(', ')}{c.keywords.length > 3 ? '...' : ''})
                        </span>
                      )}
                    </div>
                    <button
                      onClick={() => handleDeleteCustomCategory(c.id)}
                      className="text-[#8A9588] hover:text-[#C53B27] p-1 transition"
                      title="Delete category"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* 6. Export & Backup */}
          <div className="bg-white rounded-3xl p-6 border border-[#E8E2D9] shadow-sm space-y-3">
            <div className="flex items-center space-x-2.5">
              <Download className="w-5 h-5 text-[#3D5A45]" />
              <h4 className="font-editorial text-base font-bold text-[#233227]">
                Data Export & Backup
              </h4>
            </div>
            <p className="text-xs text-[#636C62]">
              Download a complete CSV backup of all your categorized transactions and reflections.
            </p>
            <button
              onClick={handleExportCsv}
              disabled={transactions.length === 0}
              className="px-4 py-2.5 rounded-xl bg-[#FAF7F2] hover:bg-[#EFE9DE] border border-[#D5CBBF] text-xs font-semibold text-[#233227] flex items-center space-x-2 disabled:opacity-50 transition"
            >
              <Download className="w-4 h-4 text-[#3D5A45]" />
              <span>Export All Transactions ({transactions.length}) as CSV</span>
            </button>
          </div>

          {/* 7. Data Reset & Maintenance */}
          <div className="bg-white rounded-3xl p-6 border border-[#E8E2D9] shadow-sm space-y-4">
            <h4 className="font-editorial text-base font-bold text-[#233227]">
              Data Controls & Reset
            </h4>

            <div className="space-y-3 text-xs">
              <div className="space-y-3 pt-1">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-semibold text-[#233227]">Clear Statement Transactions</p>
                    <p className="text-[11px] text-[#8A9588]">
                      Remove records imported from uploaded statements only
                      {localStatementCount > 0
                        ? ` (${localStatementCount} loaded on this device)`
                        : hasCloudOnlyStatements
                          ? ' (older records detected in synced cloud storage)'
                          : cloudStatementsCheckFailed
                            ? ' (could not verify synced cloud records)'
                            : ' (none loaded on this device)'}
                    </p>
                    {cloudStatementsCheckFailed && cloudStatementsCheck?.error && (
                      <p className="text-[11px] text-[#B25E1A] mt-0.5" role="status">
                        {cloudStatementsCheck.error}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={!canClearStatements || isClearingStatements}
                    onClick={() => {
                      setStatementClearResult(null);
                      setConfirmClearStatements((prev) => !prev);
                    }}
                    className="px-3 py-1.5 rounded-xl border border-[#D5CBBF] hover:bg-[#FEF3EB] text-[#B25E1A] font-semibold transition shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {isClearingStatements ? 'Clearing...' : 'Clear Statements'}
                  </button>
                </div>

                {confirmClearStatements && (
                  <div
                    role="region"
                    aria-label="Confirm Clear Statement Transactions"
                    className="p-3.5 rounded-2xl bg-[#FEF3EB] border border-[#FCD8BD] space-y-2.5 animate-fadeIn"
                  >
                    <div className="flex items-start gap-2 text-[#B25E1A]">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div className="space-y-1.5 text-[11px] leading-relaxed">
                        <p className="font-bold text-xs">
                          {localStatementCount > 0
                            ? `${localStatementCount} locally loaded statement transaction${localStatementCount === 1 ? '' : 's'} will be removed.`
                            : 'Synced statement transactions will be removed.'}
                        </p>
                        <p>
                          Manual entries and SMS alert transactions will remain untouched.
                        </p>
                        {isCloudSyncActive ? (
                          <p>
                            Because you are signed in, statement transactions in synced cloud storage will also be permanently deleted, including any older statement records not currently loaded on this device.
                          </p>
                        ) : (
                          <p>
                            You are signed out. This deletion applies to this device only.
                          </p>
                        )}
                        <p className="font-semibold">
                          This action cannot be undone.
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={isClearingStatements}
                        onClick={handleConfirmClearStatements}
                        className="px-3 py-1.5 rounded-lg bg-[#C53B27] hover:bg-[#A6301F] text-white text-xs font-semibold transition disabled:opacity-55 disabled:cursor-not-allowed"
                      >
                        {isClearingStatements ? 'Deleting Statement Records...' : 'Yes, Clear Statement Transactions'}
                      </button>
                      <button
                        type="button"
                        disabled={isClearingStatements}
                        onClick={() => setConfirmClearStatements(false)}
                        className="px-3 py-1.5 rounded-lg bg-white border border-[#D5CBBF] text-xs font-semibold text-[#233227] hover:bg-[#FAF7F2] transition disabled:opacity-55"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {statementClearResult && (
                  <div
                    role={statementClearResult.status === 'success' || statementClearResult.status === 'noop' ? 'status' : 'alert'}
                    className={`p-3 rounded-2xl border text-[11px] space-y-1.5 ${
                      statementClearResult.status === 'success' || statementClearResult.status === 'noop'
                        ? 'bg-[#EAF5EC] border-[#BFE3C7] text-[#20603D]'
                        : 'bg-[#FEF3EB] border-[#FCD8BD] text-[#B25E1A]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-1.5">
                        {statementClearResult.status === 'success' || statementClearResult.status === 'noop' ? (
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        )}
                        <div className="space-y-1">
                          <p className="font-semibold leading-relaxed">
                            {statementClearResult.status === 'partial'
                              ? 'Partial Cloud Deletion — Action Required'
                              : statementClearResult.status === 'error'
                                ? 'Could Not Clear Statement Transactions'
                                : 'Statement Cleanup Complete'}
                          </p>
                          <p className="leading-relaxed">{statementClearResult.message}</p>
                          <p className="font-medium tabular-nums">
                            Local removed: {statementClearResult.localDeletedCount}
                            {statementClearResult.cloudSyncActive
                              ? ` · Cloud removed: ${statementClearResult.cloudDeletedCount}${
                                  statementClearResult.cloudFailedCount > 0
                                    ? ` · Cloud remaining: ${statementClearResult.cloudFailedCount}`
                                    : ''
                                }`
                              : ''}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setStatementClearResult(null)}
                        aria-label="Dismiss statement deletion notice"
                        className="p-0.5 opacity-70 hover:opacity-100 shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="pt-3 border-t border-[#E8EAE4] space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-semibold text-[#24372F]">Clear Financial History</p>
                    <p className="text-[11px] text-[#292D2A]/65 tabular-nums">
                      Delete all transactions and Need/Want reflections without removing your account or settings
                      {transactions.length > 0 || reflectionCount > 0
                        ? ` (${transactions.length} transaction${transactions.length === 1 ? '' : 's'} · ${reflectionCount} reflection${reflectionCount === 1 ? '' : 's'} loaded)`
                        : hasCloudOnlyFinancialHistory
                          ? ' (synced cloud records detected)'
                          : cloudFinancialHistoryCheckFailed
                            ? ' (could not verify synced cloud records)'
                            : ' (none loaded on this device)'}
                    </p>
                    {cloudFinancialHistoryCheckFailed && cloudFinancialHistoryCheck?.error && (
                      <p className="text-[11px] text-[#B25E1A] mt-0.5" role="status">
                        {cloudFinancialHistoryCheck.error}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={!canClearFinancialHistory || isClearingFinancialHistory}
                    onClick={() => {
                      setFinancialHistoryResult(null);
                      setConfirmClearAll((prev) => !prev);
                    }}
                    className="min-h-[38px] px-3 py-1.5 rounded-xl border border-[#9A4A2E]/40 bg-[#F7F5EF] hover:bg-[#9A4A2E]/10 text-[#9A4A2E] text-xs font-semibold flex items-center gap-1.5 transition shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                    <span>{isClearingFinancialHistory ? 'Clearing...' : 'Clear Financial History'}</span>
                  </button>
                </div>

                {confirmClearAll && (
                  <div
                    role="region"
                    aria-label="Confirm Clear Financial History"
                    className="p-4 rounded-2xl bg-[#F7F5EF] border border-[#9A4A2E]/35 space-y-3.5 animate-fadeIn text-[#292D2A]"
                  >
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-4 h-4 text-[#9A4A2E] shrink-0 mt-0.5" />
                      <div className="space-y-1">
                        <p className="text-xs font-bold text-[#9A4A2E]">
                          Confirm Clear Financial History
                        </p>
                        <p className="text-[11px] text-[#292D2A]/75 leading-relaxed">
                          This permanently removes your financial activity records. This action cannot be undone.
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px] leading-relaxed">
                      <div className="p-3 rounded-xl bg-white border border-[#E8EAE4] space-y-1.5">
                        <p className="font-semibold text-[#9A4A2E]">What will be deleted</p>
                        <ul className="list-disc pl-4 space-y-1 text-[#292D2A]/80 tabular-nums">
                          <li>
                            {transactions.length} locally stored transaction{transactions.length === 1 ? '' : 's'} (including offline cache)
                          </li>
                          <li>
                            {reflectionCount} locally stored Need/Want reflection{reflectionCount === 1 ? '' : 's'}
                          </li>
                          {isCloudSyncActive && (
                            <li>
                              All corresponding synced cloud transactions and reflections, including any older records not currently loaded on this device
                            </li>
                          )}
                        </ul>
                      </div>

                      <div className="p-3 rounded-xl bg-white border border-[#E8EAE4] space-y-1.5">
                        <p className="font-semibold text-[#24372F]">What will remain</p>
                        <ul className="list-disc pl-4 space-y-1 text-[#292D2A]/80">
                          <li>Your account, sign-in session and profile</li>
                          <li>PIN passcode and biometric protection</li>
                          <li>Learned category rules and custom categories</li>
                          <li>Daily reminder and app preferences</li>
                        </ul>
                      </div>
                    </div>

                    <div className="px-3 py-2.5 rounded-xl bg-white border border-[#D6BE91]/60 text-[11px] text-[#292D2A]/85 leading-relaxed">
                      <span className="font-semibold text-[#24372F]">Deletion scope: </span>
                      {isCloudSyncActive
                        ? 'This device and your synced cloud financial history. Your account remains active and signed in.'
                        : 'This device only. Because you are signed out, any synced cloud financial records in an account will not be deleted.'}
                    </div>

                    <div className="flex flex-wrap gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={isClearingFinancialHistory}
                        onClick={handleConfirmClearFinancialHistory}
                        className="min-h-[40px] px-4 py-2 rounded-xl bg-[#9A4A2E] hover:bg-[#7F3B24] text-[#F7F5EF] text-xs font-semibold transition disabled:opacity-55 disabled:cursor-not-allowed"
                      >
                        {isClearingFinancialHistory ? 'Clearing Financial History...' : 'Yes, Clear Financial History'}
                      </button>
                      <button
                        type="button"
                        disabled={isClearingFinancialHistory}
                        onClick={() => setConfirmClearAll(false)}
                        className="min-h-[40px] px-4 py-2 rounded-xl bg-white border border-[#E8EAE4] hover:border-[#A9B9A5] text-xs font-semibold text-[#24372F] transition disabled:opacity-55"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {financialHistoryResult && (
                  <div
                    role={
                      financialHistoryResult.status === 'success' || financialHistoryResult.status === 'noop'
                        ? 'status'
                        : 'alert'
                    }
                    className={`p-3.5 rounded-2xl border text-[11px] space-y-1.5 ${
                      financialHistoryResult.status === 'success' || financialHistoryResult.status === 'noop'
                        ? 'bg-[#F7F5EF] border-[#A9B9A5] text-[#24372F]'
                        : 'bg-[#F7F5EF] border-[#9A4A2E]/45 text-[#9A4A2E]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2">
                        {financialHistoryResult.status === 'success' || financialHistoryResult.status === 'noop' ? (
                          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#24372F]" />
                        ) : (
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#9A4A2E]" />
                        )}
                        <div className="space-y-1">
                          <p className="font-semibold text-xs leading-relaxed">
                            {financialHistoryResult.status === 'partial'
                              ? 'Partial Deletion — Retry Recommended'
                              : financialHistoryResult.status === 'error'
                                ? 'Could Not Clear Financial History'
                                : 'Financial History Cleared'}
                          </p>
                          <p className="text-[#292D2A]/85 leading-relaxed">{financialHistoryResult.message}</p>
                          <p className="font-medium text-[#24372F] tabular-nums">
                            Local removed: {financialHistoryResult.localDeletedTransactionsCount} transaction
                            {financialHistoryResult.localDeletedTransactionsCount === 1 ? '' : 's'} ·{' '}
                            {financialHistoryResult.localDeletedReflectionsCount} reflection
                            {financialHistoryResult.localDeletedReflectionsCount === 1 ? '' : 's'}
                            {financialHistoryResult.cloudSyncActive && (
                              <>
                                {' '}
                                | Cloud removed: {financialHistoryResult.cloudDeletedTransactionsCount} transaction
                                {financialHistoryResult.cloudDeletedTransactionsCount === 1 ? '' : 's'} ·{' '}
                                {financialHistoryResult.cloudDeletedReflectionsCount} reflection
                                {financialHistoryResult.cloudDeletedReflectionsCount === 1 ? '' : 's'}
                                {(financialHistoryResult.cloudFailedTransactionsCount > 0 ||
                                  financialHistoryResult.cloudFailedReflectionsCount > 0) &&
                                  ` · Remaining in cloud: ${
                                    financialHistoryResult.cloudFailedTransactionsCount +
                                    financialHistoryResult.cloudFailedReflectionsCount
                                  }`}
                              </>
                            )}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setFinancialHistoryResult(null)}
                        aria-label="Dismiss financial history deletion summary"
                        className="p-1 rounded-lg text-[#292D2A]/60 hover:text-[#24372F] shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
