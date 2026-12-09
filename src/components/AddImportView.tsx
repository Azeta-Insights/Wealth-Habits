import React, { useEffect, useMemo, useState } from 'react';
import {
  PlusCircle,
  FileText,
  UploadCloud,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  Lock,
  Loader2,
  ShieldCheck,
  X
} from 'lucide-react';
import {
  CategoryKey,
  PRIMARY_CATEGORY_KEYS,
  StatementImportStage,
  StatementParseResult,
  TRANSACTION_CATEGORIES,
  TransactionEntity,
  TransactionType,
  UserProfile
} from '../types';
import { parseBatchAlerts, parseSmsText } from '../utils/smsParser';
import { parseStatementCsv } from '../utils/statementParser';
import { parseStatementPdf } from '../utils/pdfStatementParser';
import { parseStatementExcel } from '../utils/excelStatementParser';
import { parseStatementWithAiOcr } from '../utils/aiStatementParser';
import { formatNaira } from '../utils/insightEngine';
import { learnCategoryRule } from '../utils/categoryRules';
import { getCustomCategories, getCategoryDisplay } from '../utils/customCategories';
import { evaluateDuplicateCandidates } from '../utils/duplicateDetection';
import { validateTransactionCategory } from '../utils/firestoreValidation';
import { getStatementStageLabel, isStatementImportError } from '../utils/statementNormalization';

export interface StatementBatchFailure {
  fileName: string;
  error: string;
  stage?: StatementImportStage;
}

export interface StatementReviewOutcome {
  fileName: string;
  bankName: string;
  status: 'saved' | 'skipped';
  transactionCount: number;
}

interface PendingEncryptedPdf {
  id: string;
  file: File;
  error: string;
}

type SingleFileParseOutcome =
  | { status: 'parsed'; result: StatementParseResult }
  | { status: 'password_required'; file: File; message: string }
  | { status: 'error'; fileName: string; message: string; stage?: StatementImportStage };

interface AddImportViewProps {
  onAddManual: (
    amount: number,
    category: CategoryKey,
    type: TransactionType,
    narration: string,
    bankName?: string | null,
    timestamp?: number
  ) => boolean | void;
  onAddBatchTransactions: (transactions: Array<Omit<TransactionEntity, 'id'>>) => void;
  onQueueStatementReviews: (
    results: StatementParseResult[],
    failures: StatementBatchFailure[]
  ) => void;
  onStartNewStatementBatch?: () => void;
  onSkipEncryptedStatement?: (fileName: string) => void;
  onPendingEncryptedCountChange?: (count: number) => void;
  statementReviewOutcomes?: StatementReviewOutcome[];
  existingTransactions?: TransactionEntity[];
  userProfile?: UserProfile | null;
}

const QUICK_AMOUNTS = [1000, 2500, 5000, 10000, 20000, 50000];
const POPULAR_WALLETS = [
  'Cash / Physical Wallet',
  'OPay',
  'Kuda Bank',
  'Moniepoint',
  'Palmpay',
  'GTBank',
  'Access Bank',
  'Zenith Bank',
  'First Bank',
  'UBA',
  'Fidelity Bank',
  'Stanbic IBTC'
];

export function getLocalDateInputValue(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function resolveManualDateTimestamp(
  dateInput: string,
  now: Date = new Date()
): { timestamp: number } | { error: string } {
  const trimmed = dateInput.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    return { error: 'Please select a valid transaction date.' };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const localMidday = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (
    localMidday.getFullYear() !== year ||
    localMidday.getMonth() !== month - 1 ||
    localMidday.getDate() !== day
  ) {
    return { error: 'Please select a valid calendar date.' };
  }

  const todayStr = getLocalDateInputValue(now);
  if (trimmed > todayStr) {
    return { error: 'Future transaction dates are not allowed. Choose today or an earlier date.' };
  }

  if (trimmed === todayStr) {
    return { timestamp: now.getTime() };
  }

  return { timestamp: localMidday.getTime() };
}

const MAX_MANUAL_AMOUNT = 1_000_000_000_000;

export function addQuickAmountToInput(currentInput: string, increment: number): string {
  if (!Number.isFinite(increment) || increment <= 0) {
    return currentInput;
  }

  const cleaned = currentInput.replace(/,/g, '').trim();
  const parsed = cleaned === '' ? 0 : Number(cleaned);
  const base = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;

  const next = base + increment;
  if (!Number.isFinite(next) || next <= 0 || next > MAX_MANUAL_AMOUNT) {
    return base > 0 ? String(base) : '';
  }

  const decimalPart = cleaned.includes('.') ? cleaned.split('.')[1] : '';
  const decimalPlaces = decimalPart ? Math.min(decimalPart.length, 6) : 0;

  if (decimalPlaces > 0) {
    return String(Number(next.toFixed(decimalPlaces)));
  }

  return String(next);
}

export const AddImportView: React.FC<AddImportViewProps> = ({
  onAddManual,
  onAddBatchTransactions,
  onQueueStatementReviews,
  onStartNewStatementBatch,
  onSkipEncryptedStatement,
  onPendingEncryptedCountChange,
  statementReviewOutcomes = [],
  existingTransactions = [],
  userProfile = null
}) => {
  const [activeSubTab, setActiveSubTab] = useState<'paste' | 'manual' | 'statement'>('paste');

  // Manual Form State
  const [amountInput, setAmountInput] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<CategoryKey>('FOOD');
  const [txType, setTxType] = useState<TransactionType>('DEBIT');
  const [selectedWallet, setSelectedWallet] = useState<string>('Cash / Physical Wallet');
  const [narrationInput, setNarrationInput] = useState('');
  const [txDateInput, setTxDateInput] = useState<string>(() => getLocalDateInputValue());
  const [manualDateError, setManualDateError] = useState<string | null>(null);
  const [manualSuccessMsg, setManualSuccessMsg] = useState<string | null>(null);

  // Paste Alert State
  const [pastedText, setPastedText] = useState('');
  const [parsedPreview, setParsedPreview] = useState<Array<Omit<TransactionEntity, 'id'>>>([]);
  const [pasteError, setPasteError] = useState<string | null>(null);

  // Statement File State
  const [dragOver, setDragOver] = useState(false);
  const [isProcessingFile, setIsProcessingFile] = useState(false);
  const [fileProgressText, setFileProgressText] = useState<string | null>(null);
  const [batchParsedFiles, setBatchParsedFiles] = useState<string[]>([]);
  const [batchFailedFiles, setBatchFailedFiles] = useState<StatementBatchFailure[]>([]);
  const [showBatchFeedback, setShowBatchFeedback] = useState(false);

  // Independent Encrypted PDF Queue State (retains per-file password & error state)
  const [pendingEncryptedPdfs, setPendingEncryptedPdfs] = useState<PendingEncryptedPdf[]>([]);
  const [pdfPasswordsById, setPdfPasswordsById] = useState<Record<string, string>>({});

  // Affirmative user consent gate before sending PDF or image files for AI-assisted parsing
  const [pendingAiConsentFiles, setPendingAiConsentFiles] = useState<File[] | null>(null);
  const [aiConsentChecked, setAiConsentChecked] = useState(false);

  useEffect(() => {
    onPendingEncryptedCountChange?.(pendingEncryptedPdfs.length);
  }, [pendingEncryptedPdfs.length, onPendingEncryptedCountChange]);

  const isAiAssistedStatementFile = (file: File): boolean => {
    const lower = file.name.toLowerCase();
    const isPdf = lower.endsWith('.pdf') || file.type === 'application/pdf';
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(lower);
    return isPdf || isImage;
  };

  // Handle Manual Submit
  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanAmt = parseFloat(amountInput.replace(/,/g, ''));
    if (!Number.isFinite(cleanAmt) || cleanAmt <= 0) return;

    const categoryCheck = validateTransactionCategory(selectedCategory);
    if (!categoryCheck.valid) {
      setManualDateError(categoryCheck.error);
      return;
    }

    const resolvedDate = resolveManualDateTimestamp(txDateInput);
    if ('error' in resolvedDate) {
      setManualDateError(resolvedDate.error);
      return;
    }

    setManualDateError(null);
    const saved = onAddManual(
      cleanAmt,
      categoryCheck.value as CategoryKey,
      txType,
      narrationInput.trim(),
      selectedWallet,
      resolvedDate.timestamp
    );
    if (saved === false) {
      return;
    }

    // Auto-learn rule if narration is provided
    if (narrationInput.trim().length >= 3) {
      learnCategoryRule(narrationInput.trim(), categoryCheck.value as CategoryKey);
    }

    const categoryDisplay = getCategoryDisplay(categoryCheck.value);
    setManualSuccessMsg(`Saved ${formatNaira(cleanAmt)} for ${categoryDisplay.displayName}`);
    setAmountInput('');
    setNarrationInput('');
    setTxDateInput(getLocalDateInputValue());
    setTimeout(() => setManualSuccessMsg(null), 3500);
  };

  // Handle Paste & Realtime Parse
  const handlePastedTextChange = (text: string) => {
    setPastedText(text);
    setPasteError(null);
    if (!text.trim()) {
      setParsedPreview([]);
      return;
    }

    const batch = parseBatchAlerts(text, userProfile?.displayName);
    if (batch.length > 0) {
      setParsedPreview(batch);
    } else {
      const single = parseSmsText(text, undefined, undefined, userProfile?.displayName);
      if (single) {
        setParsedPreview([single]);
      } else {
        setParsedPreview([]);
        if (text.trim().length > 25) {
          setPasteError('Could not detect a bank alert format. Make sure amount or debit/credit keywords are included.');
        }
      }
    }
  };

  // Evaluate pasted bank alerts against the existing ledger and within the pasted batch
  const pasteDuplicateAssessments = useMemo(() => {
    if (parsedPreview.length === 0) return [];
    return evaluateDuplicateCandidates(parsedPreview, existingTransactions, {
      flagWithinBatchPossible: true
    });
  }, [parsedPreview, existingTransactions]);

  const confirmedPasteDuplicates = pasteDuplicateAssessments.filter(
    (a) => a.confidence === 'confirmed'
  ).length;
  const possiblePasteDuplicates = pasteDuplicateAssessments.filter(
    (a) => a.confidence === 'possible'
  ).length;
  const saveablePasteItems = parsedPreview.filter(
    (_, idx) => pasteDuplicateAssessments[idx]?.confidence !== 'confirmed'
  );

  const handleRemovePreviewItem = (indexToRemove: number) => {
    setParsedPreview((prev) => prev.filter((_, idx) => idx !== indexToRemove));
  };

  // Handle Confirm Paste Imports (saves only accepted, non-confirmed-duplicate alerts)
  const handleConfirmPasteImport = () => {
    if (saveablePasteItems.length === 0) return;
    onAddBatchTransactions(saveablePasteItems);
    setPastedText('');
    setParsedPreview([]);
    const skippedNote =
      confirmedPasteDuplicates > 0
        ? ` (${confirmedPasteDuplicates} duplicate${confirmedPasteDuplicates > 1 ? 's' : ''} skipped)`
        : '';
    setManualSuccessMsg(
      `Imported ${saveablePasteItems.length} bank alert${saveablePasteItems.length > 1 ? 's' : ''}${skippedNote}!`
    );
    setTimeout(() => setManualSuccessMsg(null), 3500);
  };

  const isPasswordError = (err: unknown): boolean => {
    const errObj = err as { name?: string; message?: string } | null | undefined;
    return Boolean(
      errObj?.name === 'PasswordException' ||
        (errObj?.message && errObj.message.toLowerCase().includes('password'))
    );
  };

  // Parse a single statement file independently without mutating batch UI state
  const parseSingleStatementFile = async (
    file: File,
    password?: string,
    onProgress?: (status: string) => void,
    forceAiOcr = false
  ): Promise<SingleFileParseOutcome> => {
    const fileNameLower = file.name.toLowerCase();
    const isExcel = fileNameLower.endsWith('.xlsx') || fileNameLower.endsWith('.xls');
    const isCsv = fileNameLower.endsWith('.csv') || fileNameLower.endsWith('.txt');
    const isPdf = fileNameLower.endsWith('.pdf') || file.type === 'application/pdf';
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(fileNameLower);

    try {
      // 1. EXCEL SPREADSHEETS (.xlsx supported; legacy .xls routed here for explicit guidance)
      if (isExcel) {
        onProgress?.('Reading Excel statement and columns...');
        const result = await parseStatementExcel(file, userProfile?.displayName);
        if (result.transactions.length === 0) {
          return {
            status: 'error',
            fileName: file.name,
            stage: 'extraction',
            message:
              'No transaction rows could be found in this Excel sheet. Please verify the sheet has Date, Amount, and Narration columns.'
          };
        }
        return { status: 'parsed', result };
      }

      // 2. CSV / TXT STATEMENTS
      if (isCsv && !forceAiOcr) {
        onProgress?.('Parsing CSV statement table...');
        try {
          const text = await file.text();
          const result = parseStatementCsv(text, file.name, userProfile?.displayName);
          if (result.transactions.length === 0) {
            return {
              status: 'error',
              fileName: file.name,
              stage: 'extraction',
              message:
                'No valid transaction rows were found in this CSV statement. Please verify it contains Date, Description, and Debit/Credit or Amount columns.'
            };
          }
          return { status: 'parsed', result };
        } catch (csvErr: unknown) {
          // If an Excel workbook was saved with a .csv extension, retry via the Excel parser
          if (isStatementImportError(csvErr) && csvErr.code === 'binary_in_csv') {
            try {
              const excelCsvResult = await parseStatementExcel(file, userProfile?.displayName);
              if (excelCsvResult.transactions.length > 0) {
                return { status: 'parsed', result: excelCsvResult };
              }
            } catch (excelFallbackErr: unknown) {
              if (
                isStatementImportError(excelFallbackErr) &&
                (excelFallbackErr.code === 'legacy_xls_unsupported' ||
                  excelFallbackErr.code === 'excel_too_large' ||
                  excelFallbackErr.code === 'excessive_worksheet_dimensions' ||
                  excelFallbackErr.code === 'excel_archive_limit')
              ) {
                return {
                  status: 'error',
                  fileName: file.name,
                  stage: excelFallbackErr.stage,
                  message: excelFallbackErr.message
                };
              }
              // Fall through to report the original CSV validation error
            }
          }
          if (isStatementImportError(csvErr)) {
            return {
              status: 'error',
              fileName: file.name,
              stage: csvErr.stage,
              message: csvErr.message
            };
          }
          return {
            status: 'error',
            fileName: file.name,
            stage: 'extraction',
            message: 'Failed to read or parse CSV statement file. Please check that the file is not corrupted.'
          };
        }
      }

      // 3. IMAGE / PHOTO OF BANK STATEMENT OR RECEIPT
      if (isImage || forceAiOcr) {
        onProgress?.('Scanning document with AI OCR engine...');
        const result = await parseStatementWithAiOcr(
          file,
          onProgress,
          password,
          userProfile?.displayName
        );
        if (result.transactions.length === 0) {
          return {
            status: 'error',
            fileName: file.name,
            stage: 'ocr',
            message: 'AI OCR scanned the image, but could not detect readable transaction rows.'
          };
        }
        return { status: 'parsed', result };
      }

      // 4. PDF BANK STATEMENT (parseStatementPdf already delegates to parseStatementWithAiOcr once)
      if (isPdf) {
        onProgress?.('Analyzing PDF statement...');
        const pdfResult = await parseStatementPdf(
          file,
          password,
          (_current, _total, status) => {
            onProgress?.(status);
          },
          userProfile?.displayName
        );

        if (pdfResult.transactions.length === 0) {
          return {
            status: 'error',
            fileName: file.name,
            stage: 'ai_parsing',
            message:
              'Could not detect transaction rows from this PDF statement. Try uploading an Excel (.xlsx) or CSV statement, or pasting bank alerts.'
          };
        }
        return { status: 'parsed', result: pdfResult };
      }

      return {
        status: 'error',
        fileName: file.name,
        stage: 'file_validation',
        message: 'Unsupported file type. Please upload a PDF, Excel (.xlsx), CSV, or photo receipt.'
      };
    } catch (err: unknown) {
      if (isPasswordError(err)) {
        return {
          status: 'password_required',
          file,
          message: password
            ? 'Incorrect password for this PDF statement. Please try again or skip this file.'
            : 'This bank statement PDF is password-protected. Enter your password to unlock it.'
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      const stage: StatementImportStage | undefined = isStatementImportError(err)
        ? err.stage
        : isPdf
          ? 'ai_parsing'
          : isImage
            ? 'ocr'
            : 'extraction';
      console.warn(`Statement processing notice (${file.name}):`, message);
      return {
        status: 'error',
        fileName: file.name,
        stage,
        message:
          message ||
          'Could not parse this statement. You can also paste your bank debit/credit alerts directly in the "Paste SMS Alert" tab.'
      };
    }
  };

  // Process one or multiple uploaded files sequentially and independently
  const processStatementFiles = async (files: File[]) => {
    if (files.length === 0) return;

    onStartNewStatementBatch?.();
    setBatchParsedFiles([]);
    setBatchFailedFiles([]);
    setShowBatchFeedback(false);
    setIsProcessingFile(true);

    const parsedResults: StatementParseResult[] = [];
    const parsedNames: string[] = [];
    const failedList: StatementBatchFailure[] = [];
    const encryptedAdditions: PendingEncryptedPdf[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const prefix =
        files.length > 1 ? `File ${i + 1} of ${files.length} (${file.name})` : file.name;

      setFileProgressText(`${prefix}: Identifying statement format...`);

      const outcome = await parseSingleStatementFile(file, undefined, (status) => {
        setFileProgressText(`${prefix}: ${status}`);
      });

      if (outcome.status === 'parsed') {
        parsedResults.push(outcome.result);
        parsedNames.push(file.name);
      } else if (outcome.status === 'password_required') {
        encryptedAdditions.push({
          id: `${file.name}-${file.size}-${Date.now()}-${i}`,
          file: outcome.file,
          error: outcome.message
        });
      } else {
        failedList.push({
          fileName: outcome.fileName,
          error: outcome.message,
          stage: outcome.stage
        });
      }
    }

    setIsProcessingFile(false);
    setFileProgressText(null);

    if (encryptedAdditions.length > 0) {
      setPendingEncryptedPdfs((prev) => [...prev, ...encryptedAdditions]);
    }

    setBatchParsedFiles(parsedNames);
    setBatchFailedFiles(failedList);
    setShowBatchFeedback(parsedNames.length > 0 || failedList.length > 0);

    if (parsedResults.length > 0 || failedList.length > 0) {
      onQueueStatementReviews(parsedResults, failedList);
    }
  };

  // Gate PDF and image uploads behind explicit user consent; process local-only files immediately
  const handleIncomingStatementFiles = (files: File[]) => {
    if (files.length === 0) return;

    const hasAiFiles = files.some(isAiAssistedStatementFile);
    if (hasAiFiles) {
      setPendingAiConsentFiles(files);
      setAiConsentChecked(false);
      return;
    }

    void processStatementFiles(files);
  };

  const handleConfirmAiConsent = () => {
    if (!pendingAiConsentFiles || !aiConsentChecked) return;
    const filesToProcess = pendingAiConsentFiles;
    setPendingAiConsentFiles(null);
    setAiConsentChecked(false);
    void processStatementFiles(filesToProcess);
  };

  const handleCancelAiConsent = () => {
    setPendingAiConsentFiles(null);
    setAiConsentChecked(false);
  };

  const handleProcessLocalFilesOnlyFromBatch = () => {
    if (!pendingAiConsentFiles) return;
    const localOnlyFiles = pendingAiConsentFiles.filter((file) => !isAiAssistedStatementFile(file));
    setPendingAiConsentFiles(null);
    setAiConsentChecked(false);
    if (localOnlyFiles.length > 0) {
      void processStatementFiles(localOnlyFiles);
    }
  };

  // Unlock a specific encrypted PDF without disturbing other pending files
  const handleUnlockEncryptedPdf = async (e: React.FormEvent, entry: PendingEncryptedPdf) => {
    e.preventDefault();
    const password = (pdfPasswordsById[entry.id] || '').trim();
    if (!password) return;

    setIsProcessingFile(true);
    setFileProgressText(`${entry.file.name}: Unlocking and parsing PDF...`);

    const outcome = await parseSingleStatementFile(entry.file, password, (status) => {
      setFileProgressText(`${entry.file.name}: ${status}`);
    });

    setIsProcessingFile(false);
    setFileProgressText(null);

    if (outcome.status === 'parsed') {
      setPendingEncryptedPdfs((prev) => prev.filter((item) => item.id !== entry.id));
      setPdfPasswordsById((prev) => {
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      setBatchParsedFiles((prev) => [...prev, entry.file.name]);
      setShowBatchFeedback(true);
      onQueueStatementReviews([outcome.result], []);
    } else if (outcome.status === 'password_required') {
      setPendingEncryptedPdfs((prev) =>
        prev.map((item) => (item.id === entry.id ? { ...item, error: outcome.message } : item))
      );
    } else {
      setPendingEncryptedPdfs((prev) => prev.filter((item) => item.id !== entry.id));
      setPdfPasswordsById((prev) => {
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      const failure: StatementBatchFailure = {
        fileName: outcome.fileName,
        error: outcome.message,
        stage: outcome.stage
      };
      setBatchFailedFiles((prev) => [...prev, failure]);
      setShowBatchFeedback(true);
      onQueueStatementReviews([], [failure]);
    }
  };

  // Skip a specific encrypted PDF without affecting other files
  const handleSkipEncryptedPdf = (entry: PendingEncryptedPdf) => {
    setPendingEncryptedPdfs((prev) => prev.filter((item) => item.id !== entry.id));
    setPdfPasswordsById((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    setShowBatchFeedback(true);
    onSkipEncryptedStatement?.(entry.file.name);
  };

  const savedOutcomes = statementReviewOutcomes.filter((o) => o.status === 'saved');
  const skippedOutcomes = statementReviewOutcomes.filter((o) => o.status === 'skipped');
  const hasAnyFeedback =
    showBatchFeedback &&
    (batchParsedFiles.length > 0 ||
      batchFailedFiles.length > 0 ||
      savedOutcomes.length > 0 ||
      skippedOutcomes.length > 0);

  return (
    <div className="space-y-6 pb-16 w-full">
      {/* Calm Editorial Header & Entry-Method Navigation */}
      <section
        aria-labelledby="add-import-page-heading"
        className="bg-[#F7F5EF] rounded-3xl p-6 sm:p-8 border border-[#E8EAE4] space-y-6"
      >
        <div className="max-w-2xl space-y-1.5">
          <p className="text-xs font-semibold text-[#24372F]/80">
            Wealth Habits <span aria-hidden="true">·</span> Add &amp; Import
          </p>
          <h1
            id="add-import-page-heading"
            className="font-editorial text-2xl sm:text-3xl font-bold text-[#24372F] tracking-tight text-balance"
          >
            Add to Your Money
          </h1>
          <p className="text-xs sm:text-sm text-[#292D2A]/75 leading-relaxed">
            Record, import and organise your financial activity.
          </p>
        </div>

        {/* Three Entry Methods */}
        <div
          role="tablist"
          aria-label="Transaction entry methods"
          className="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'paste'}
            onClick={() => setActiveSubTab('paste')}
            className={`min-h-[52px] sm:min-h-[56px] px-4 py-3 rounded-2xl border text-left transition-colors flex items-center gap-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2 ${
              activeSubTab === 'paste'
                ? 'bg-[#24372F] border-[#24372F] text-[#F7F5EF]'
                : 'bg-white border-[#E8EAE4] text-[#292D2A] hover:border-[#A9B9A5]'
            }`}
          >
            <span
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                activeSubTab === 'paste'
                  ? 'bg-[#F7F5EF]/15 text-[#F7F5EF]'
                  : 'bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F]'
              }`}
            >
              <FileText className="w-4 h-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold leading-tight">Paste Alerts</span>
              <span
                className={`block text-[11px] mt-0.5 leading-tight ${
                  activeSubTab === 'paste' ? 'text-[#F7F5EF]/75' : 'text-[#292D2A]/60'
                }`}
              >
                Bank SMS &amp; push notifications
              </span>
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'statement'}
            onClick={() => setActiveSubTab('statement')}
            className={`min-h-[52px] sm:min-h-[56px] px-4 py-3 rounded-2xl border text-left transition-colors flex items-center gap-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2 ${
              activeSubTab === 'statement'
                ? 'bg-[#24372F] border-[#24372F] text-[#F7F5EF]'
                : 'bg-white border-[#E8EAE4] text-[#292D2A] hover:border-[#A9B9A5]'
            }`}
          >
            <span
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                activeSubTab === 'statement'
                  ? 'bg-[#F7F5EF]/15 text-[#F7F5EF]'
                  : 'bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F]'
              }`}
            >
              <UploadCloud className="w-4 h-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold leading-tight">Upload Statements</span>
              <span
                className={`block text-[11px] mt-0.5 leading-tight ${
                  activeSubTab === 'statement' ? 'text-[#F7F5EF]/75' : 'text-[#292D2A]/60'
                }`}
              >
                PDF, Excel, CSV or photo
              </span>
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'manual'}
            onClick={() => setActiveSubTab('manual')}
            className={`min-h-[52px] sm:min-h-[56px] px-4 py-3 rounded-2xl border text-left transition-colors flex items-center gap-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2 ${
              activeSubTab === 'manual'
                ? 'bg-[#24372F] border-[#24372F] text-[#F7F5EF]'
                : 'bg-white border-[#E8EAE4] text-[#292D2A] hover:border-[#A9B9A5]'
            }`}
          >
            <span
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                activeSubTab === 'manual'
                  ? 'bg-[#F7F5EF]/15 text-[#F7F5EF]'
                  : 'bg-[#F7F5EF] border border-[#E8EAE4] text-[#24372F]'
              }`}
            >
              <PlusCircle className="w-4 h-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold leading-tight">Manual Entry</span>
              <span
                className={`block text-[11px] mt-0.5 leading-tight ${
                  activeSubTab === 'manual' ? 'text-[#F7F5EF]/75' : 'text-[#292D2A]/60'
                }`}
              >
                Cash, POS or quick log
              </span>
            </span>
          </button>
        </div>
      </section>

      {/* Restrained Confirmation Notice */}
      {manualSuccessMsg && (
        <div
          role="status"
          className="px-5 py-3.5 rounded-2xl bg-[#F7F5EF] text-[#24372F] text-xs sm:text-sm font-medium flex items-center justify-between gap-3 border border-[#A9B9A5]"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-[#24372F] shrink-0" />
            <span className="tabular-nums">{manualSuccessMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setManualSuccessMsg(null)}
            aria-label="Dismiss confirmation"
            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-xl text-[#292D2A]/60 hover:text-[#24372F] hover:bg-[#E8EAE4]/60 transition-colors shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 1. PASTE ALERTS TAB */}
      {activeSubTab === 'paste' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Alert Input & Guidance */}
          <div className="lg:col-span-7">
            <div className="bg-white rounded-3xl p-5 sm:p-8 border border-[#E8EAE4] space-y-5">
              <div className="space-y-1">
                <h2 className="font-editorial text-xl sm:text-2xl font-bold text-[#24372F]">
                  Paste Nigerian Bank Alerts
                </h2>
                <p className="text-xs sm:text-sm text-[#292D2A]/70 leading-relaxed">
                  Copy and paste any debit SMS, credit alert, or bank push notification. Amounts, banks, dates and categories are detected automatically.
                </p>
              </div>

              {/* Text Area */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="paste-bank-alert-input"
                    className="text-xs font-semibold text-[#24372F]"
                  >
                    Alert text
                  </label>
                  {pastedText && (
                    <button
                      type="button"
                      onClick={() => handlePastedTextChange('')}
                      className="min-h-[36px] sm:min-h-[30px] px-2.5 py-1 rounded-lg text-xs font-medium text-[#292D2A]/70 hover:text-[#24372F] hover:bg-[#F7F5EF] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                    >
                      Clear text
                    </button>
                  )}
                </div>
                <textarea
                  id="paste-bank-alert-input"
                  rows={6}
                  value={pastedText}
                  onChange={(e) => handlePastedTextChange(e.target.value)}
                  placeholder="Paste SMS here (e.g. Acct: 012****789 Amt: NGN 4,500.00 Desc: POS CHICKEN REPUBLIC Date: 20-Sep-2026...)"
                  className="w-full p-4 rounded-2xl border border-[#E8EAE4] bg-[#F7F5EF] text-xs sm:text-sm text-[#292D2A] placeholder-[#292D2A]/45 leading-relaxed focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 focus:border-[#24372F]"
                />
              </div>

              {pasteError && (
                <div
                  role="alert"
                  className="p-3.5 rounded-2xl bg-[#F7F5EF] border border-[#9A4A2E]/40 text-[#9A4A2E] text-xs font-medium flex items-start gap-2.5"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{pasteError}</span>
                </div>
              )}

              {/* Hairline-Separated Instructions */}
              <div className="pt-5 border-t border-[#E8EAE4] space-y-2">
                <h3 className="text-xs font-semibold text-[#24372F]">
                  How to add bank alerts
                </h3>
                <ol className="text-xs text-[#292D2A]/75 space-y-1.5 pl-4 list-decimal leading-relaxed">
                  <li>Copy any debit or credit alert SMS or email notification from your phone.</li>
                  <li>Paste it into the field above. You can paste multiple alerts at once.</li>
                  <li>Review the detected entries and categories on the right before saving.</li>
                </ol>
              </div>
            </div>
          </div>

          {/* Right Column: Live Parsed Alerts Preview */}
          <div className="lg:col-span-5 space-y-4">
            {parsedPreview.length > 0 ? (
              <div className="rounded-3xl bg-white border border-[#E8EAE4] overflow-hidden">
                <div className="p-5 sm:p-6 border-b border-[#E8EAE4] flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <h3 className="font-editorial text-base sm:text-lg font-bold text-[#24372F]">
                      Detected Transactions
                    </h3>
                    <p className="text-xs text-[#292D2A]/65 tabular-nums">
                      {saveablePasteItems.length} ready to save
                      {confirmedPasteDuplicates > 0
                        ? ` · ${confirmedPasteDuplicates} already imported`
                        : ''}
                      {possiblePasteDuplicates > 0
                        ? ` · ${possiblePasteDuplicates} possible duplicate${possiblePasteDuplicates > 1 ? 's' : ''}`
                        : ''}
                    </p>
                  </div>
                  <span
                    className={`text-xs font-semibold shrink-0 pt-0.5 ${
                      saveablePasteItems.length === 0
                        ? 'text-[#292D2A]/60'
                        : possiblePasteDuplicates > 0
                          ? 'text-[#9A4A2E]'
                          : 'text-[#24372F]'
                    }`}
                  >
                    {saveablePasteItems.length === 0
                      ? 'Already saved'
                      : possiblePasteDuplicates > 0
                        ? 'Review matches'
                        : 'Ready'}
                  </span>
                </div>

                <div className="divide-y divide-[#E8EAE4] max-h-[420px] overflow-y-auto">
                  {parsedPreview.map((item, idx) => {
                    const catInfo = getCategoryDisplay(item.category);
                    const customCats = getCustomCategories();
                    const assessment = pasteDuplicateAssessments[idx];
                    const isConfirmed = assessment?.confidence === 'confirmed';
                    const isPossible = assessment?.confidence === 'possible';

                    return (
                      <div
                        key={idx}
                        className={`p-4 sm:px-5 space-y-3 text-xs transition-colors ${
                          isConfirmed
                            ? 'bg-[#F7F5EF]/60 opacity-65'
                            : isPossible
                              ? 'bg-[#F7F5EF]'
                              : 'bg-white'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-start gap-3 min-w-0 flex-1">
                            <div className="w-9 h-9 rounded-xl bg-[#F7F5EF] border border-[#E8EAE4] flex items-center justify-center text-base shrink-0 mt-0.5">
                              {catInfo.emoji}
                            </div>
                            <div className="min-w-0 space-y-0.5">
                              <p className="font-semibold text-[#292D2A] leading-snug break-words">
                                {item.narration}
                              </p>
                              <p className="text-[11px] text-[#292D2A]/65">
                                {item.bankName || 'Bank Alert'}
                                {isConfirmed && (
                                  <>
                                    {' '}
                                    <span aria-hidden="true">·</span>{' '}
                                    <span
                                      title={assessment?.reason || 'Already imported'}
                                      className="font-medium text-[#292D2A]/75"
                                    >
                                      Already imported
                                    </span>
                                  </>
                                )}
                                {isPossible && (
                                  <>
                                    {' '}
                                    <span aria-hidden="true">·</span>{' '}
                                    <span
                                      title={assessment?.reason || 'Possible duplicate'}
                                      className="font-semibold text-[#9A4A2E]"
                                    >
                                      Possible duplicate
                                    </span>
                                  </>
                                )}
                              </p>
                              {isConfirmed && assessment?.reason && (
                                <p className="text-[11px] text-[#292D2A]/55">{assessment.reason}</p>
                              )}
                              {isPossible && (
                                <p className="text-[11px] text-[#9A4A2E]/90">
                                  Keep or remove before saving
                                </p>
                              )}
                            </div>
                          </div>

                          <div className="text-right tabular-nums shrink-0">
                            <p
                              className={`font-bold text-sm ${
                                isConfirmed
                                  ? 'text-[#292D2A]/55 line-through'
                                  : item.type === 'CREDIT'
                                    ? 'text-[#24372F]'
                                    : 'text-[#292D2A]'
                              }`}
                            >
                              {item.type === 'DEBIT' ? '-' : '+'}
                              {formatNaira(item.amount)}
                            </p>
                            <p className="text-[11px] text-[#292D2A]/55">
                              {item.type === 'CREDIT' ? 'Income' : 'Expense'}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2.5 pt-1">
                          {/* Inline Category Changer */}
                          <select
                            value={item.category}
                            disabled={isConfirmed}
                            aria-label={`Category for ${item.narration}`}
                            onChange={(e) => {
                              const newCat = e.target.value as CategoryKey;
                              setParsedPreview((prev) =>
                                prev.map((entry, i) =>
                                  i === idx ? { ...entry, category: newCat } : entry
                                )
                              );
                              if (item.narration && item.narration.trim().length >= 3) {
                                learnCategoryRule(item.narration, newCat);
                              }
                            }}
                            className="flex-1 min-w-0 min-h-[44px] sm:min-h-[36px] text-xs font-medium bg-[#F7F5EF] border border-[#E8EAE4] rounded-xl px-3 py-2 sm:py-1.5 text-[#292D2A] focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 focus:border-[#24372F] disabled:opacity-60"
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
                            {customCats.length > 0 && (
                              <optgroup label="Custom Categories">
                                {customCats.map((c) => (
                                  <option key={c.key} value={c.key}>
                                    {c.emoji} {c.displayName}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>

                          {!isConfirmed && (isPossible || parsedPreview.length > 1) && (
                            <button
                              type="button"
                              onClick={() => handleRemovePreviewItem(idx)}
                              aria-label={`Remove ${item.narration} from import`}
                              title="Remove from import"
                              className="min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] inline-flex items-center justify-center rounded-xl border border-[#E8EAE4] text-[#292D2A]/60 hover:text-[#9A4A2E] hover:bg-[#F7F5EF] transition-colors shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="p-4 sm:p-5 border-t border-[#E8EAE4] bg-[#F7F5EF]/50">
                  <button
                    type="button"
                    onClick={handleConfirmPasteImport}
                    disabled={saveablePasteItems.length === 0}
                    className="w-full min-h-[48px] py-3 px-5 rounded-2xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-sm font-semibold transition-colors inline-flex items-center justify-center gap-2 disabled:opacity-45 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
                  >
                    <span className="tabular-nums">
                      {saveablePasteItems.length === 0
                        ? 'Already in Money'
                        : `Save to Money (${saveablePasteItems.length})`}
                    </span>
                    {saveablePasteItems.length > 0 && <ArrowRight className="w-4 h-4 shrink-0" />}
                  </button>
                </div>
              </div>
            ) : (
              <aside className="bg-[#F7F5EF] rounded-3xl p-6 border border-[#E8EAE4] space-y-3">
                <h3 className="font-editorial text-base sm:text-lg font-bold text-[#24372F]">
                  Automatic Bank Alert Recognition
                </h3>
                <p className="text-xs text-[#292D2A]/75 leading-relaxed">
                  Wealth Habits recognises common transaction formats across Nigerian banks:
                </p>
                <ul className="text-xs text-[#292D2A]/80 space-y-2 pt-1 border-t border-[#E8EAE4] pl-4 list-disc leading-relaxed">
                  <li>Detects Naira (₦) amounts and account balances</li>
                  <li>Recognises POS terminals, transfers and bill payments</li>
                  <li>Suggests categories for Food, Fuel, Airtime, Family Support and more</li>
                  <li>Checks for duplicates against your existing Money ledger</li>
                </ul>
              </aside>
            )}
          </div>
        </div>
      )}

      {/* 2. UPLOAD STATEMENTS TAB (PDF / EXCEL / CSV / IMAGE) */}
      {activeSubTab === 'statement' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Dropzone, Consent, Password Prompts & Summaries */}
          <div className="lg:col-span-7">
            <div className="bg-white rounded-3xl p-5 sm:p-8 border border-[#E8EAE4] space-y-5">
              <div className="space-y-1">
                <h2 className="font-editorial text-xl sm:text-2xl font-bold text-[#24372F]">
                  Upload Bank Statements
                </h2>
                <p className="text-xs sm:text-sm text-[#292D2A]/70 leading-relaxed">
                  CSV and Excel statements are parsed locally in your browser. PDF and image statements use server-assisted Google Gemini extraction only after your consent.
                </p>
              </div>

              {/* Concise Upload & Review Feedback Summary */}
              {hasAnyFeedback && (
                <div className="p-4 sm:p-5 rounded-2xl bg-[#F7F5EF] border border-[#E8EAE4] space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[#24372F]">Statement Import Summary</span>
                    <button
                      type="button"
                      onClick={() => setShowBatchFeedback(false)}
                      aria-label="Dismiss summary"
                      className="min-h-[36px] min-w-[36px] -mr-1.5 inline-flex items-center justify-center rounded-xl text-[#292D2A]/60 hover:text-[#24372F] hover:bg-[#E8EAE4]/60 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  {batchParsedFiles.length > 0 && (
                    <div className="text-[#292D2A]/80 tabular-nums">
                      <span className="font-semibold text-[#24372F]">
                        Parsed ({batchParsedFiles.length}):{' '}
                      </span>
                      <span>{batchParsedFiles.join(', ')}</span>
                    </div>
                  )}

                  {savedOutcomes.length > 0 && (
                    <div className="text-[#24372F] space-y-1 pt-2 border-t border-[#E8EAE4]">
                      <p className="font-semibold flex items-center gap-1.5 tabular-nums">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Saved ({savedOutcomes.length})</span>
                      </p>
                      <ul className="pl-5 list-disc space-y-0.5 text-[#292D2A]/80 tabular-nums">
                        {savedOutcomes.map((item, idx) => (
                          <li key={`saved-${item.fileName}-${idx}`}>
                            {item.fileName} ({item.transactionCount} transaction
                            {item.transactionCount === 1 ? '' : 's'})
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {skippedOutcomes.length > 0 && (
                    <div className="text-[#292D2A]/70 space-y-1 pt-2 border-t border-[#E8EAE4]">
                      <p className="font-semibold tabular-nums">
                        Skipped ({skippedOutcomes.length})
                      </p>
                      <ul className="pl-5 list-disc space-y-0.5">
                        {skippedOutcomes.map((item, idx) => (
                          <li key={`skipped-${item.fileName}-${idx}`}>{item.fileName}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {batchFailedFiles.length > 0 && (
                    <div className="pt-2 border-t border-[#E8EAE4] text-[#9A4A2E] space-y-1.5">
                      <p className="font-semibold flex items-center gap-1.5 tabular-nums">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>Could not process ({batchFailedFiles.length})</span>
                      </p>
                      <ul className="pl-5 list-disc space-y-1">
                        {batchFailedFiles.map((f, idx) => (
                          <li key={`failed-${f.fileName}-${idx}`}>
                            <span className="font-semibold">{f.fileName}</span>
                            {f.stage ? (
                              <span className="font-medium text-[#7C2D12]">
                                {' '}
                                [{getStatementStageLabel(f.stage)}]
                              </span>
                            ) : null}
                            : {f.error}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Independent Password Prompts for Encrypted PDFs */}
              {pendingEncryptedPdfs.length > 0 && (
                <div className="space-y-3">
                  {pendingEncryptedPdfs.map((entry) => (
                    <form
                      key={entry.id}
                      onSubmit={(e) => handleUnlockEncryptedPdf(e, entry)}
                      className="p-5 rounded-2xl bg-[#F7F5EF] border border-[#D6BE91] space-y-3"
                    >
                      <div className="flex items-center gap-2 text-sm font-semibold text-[#24372F]">
                        <Lock className="w-4 h-4 text-[#9A4A2E] shrink-0" />
                        <span className="truncate">Protected Statement PDF: {entry.file.name}</span>
                      </div>
                      <p className="text-xs text-[#9A4A2E] leading-relaxed">{entry.error}</p>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="password"
                          value={pdfPasswordsById[entry.id] || ''}
                          onChange={(e) =>
                            setPdfPasswordsById((prev) => ({
                              ...prev,
                              [entry.id]: e.target.value
                            }))
                          }
                          placeholder="Enter PDF password"
                          aria-label={`Password for ${entry.file.name}`}
                          disabled={isProcessingFile}
                          className="flex-1 min-h-[44px] px-4 py-2.5 rounded-xl border border-[#E8EAE4] text-xs sm:text-sm bg-white text-[#292D2A] focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 focus:border-[#24372F]"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="submit"
                            disabled={isProcessingFile || !(pdfPasswordsById[entry.id] || '').trim()}
                            className="flex-1 sm:flex-none min-h-[44px] px-4 py-2.5 rounded-xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-xs font-semibold transition-colors disabled:opacity-45 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                          >
                            Unlock &amp; Parse
                          </button>
                          <button
                            type="button"
                            disabled={isProcessingFile}
                            onClick={() => handleSkipEncryptedPdf(entry)}
                            className="min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white border border-[#E8EAE4] text-xs font-medium text-[#292D2A]/80 hover:text-[#24372F] hover:bg-[#E8EAE4]/50 transition-colors disabled:opacity-45 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                          >
                            Skip File
                          </button>
                        </div>
                      </div>
                    </form>
                  ))}
                </div>
              )}

              {/* Loading / Progress State */}
              {isProcessingFile && (
                <div className="p-8 rounded-2xl bg-[#F7F5EF] border border-[#E8EAE4] text-center space-y-3">
                  <Loader2 className="w-7 h-7 text-[#24372F] animate-spin mx-auto" />
                  <p className="text-sm font-semibold text-[#24372F]">
                    {fileProgressText || 'Extracting transactions...'}
                  </p>
                  <p className="text-xs text-[#292D2A]/70">
                    Each statement is parsed independently so you can review them one at a time.
                  </p>
                </div>
              )}

              {/* Affirmative Consent Disclosure before PDF / Image AI Processing */}
              {pendingAiConsentFiles && pendingAiConsentFiles.length > 0 && !isProcessingFile && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="ai-statement-consent-title"
                  className="p-5 sm:p-6 rounded-2xl bg-[#F7F5EF] border border-[#24372F] space-y-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <div className="w-9 h-9 rounded-xl bg-white border border-[#E8EAE4] text-[#24372F] flex items-center justify-center shrink-0 mt-0.5">
                        <ShieldCheck className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <h3
                          id="ai-statement-consent-title"
                          className="font-editorial text-base font-bold text-[#24372F]"
                        >
                          Confirm AI-Assisted Statement Processing
                        </h3>
                        <p className="text-xs text-[#292D2A]/75 mt-0.5 leading-relaxed">
                          Before continuing, review how your selected PDF or image file
                          {pendingAiConsentFiles.filter(isAiAssistedStatementFile).length === 1
                            ? ''
                            : 's'}{' '}
                          will be processed.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleCancelAiConsent}
                      aria-label="Cancel AI statement processing"
                      className="min-h-[44px] min-w-[44px] -mr-2 -mt-2 inline-flex items-center justify-center rounded-xl text-[#292D2A]/60 hover:text-[#24372F] hover:bg-white transition-colors shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="rounded-xl bg-white border border-[#E8EAE4] p-4 space-y-2.5 text-xs text-[#292D2A]/80 leading-relaxed">
                    <p>
                      <strong className="text-[#24372F]">Selected for AI extraction:</strong>{' '}
                      {pendingAiConsentFiles
                        .filter(isAiAssistedStatementFile)
                        .map((f) => f.name)
                        .join(', ')}
                    </p>
                    <ul className="list-disc pl-4 space-y-1.5 pt-2 border-t border-[#E8EAE4]">
                      <li>
                        <strong className="text-[#292D2A]">Digital PDFs:</strong> Extracted statement text is sent to the Wealth Habits server and <strong className="text-[#292D2A]">Google Gemini</strong> to extract transactions.
                      </li>
                      <li>
                        <strong className="text-[#292D2A]">Scanned PDFs &amp; images:</strong> The document or image file itself may be sent to the Wealth Habits server and <strong className="text-[#292D2A]">Google Gemini</strong>.
                      </li>
                      <li>
                        <strong className="text-[#292D2A]">Sensitive data notice:</strong> Statement content may contain sensitive personal and financial information.
                      </li>
                      <li>
                        <strong className="text-[#292D2A]">Local alternative:</strong> Cancel and upload a <strong className="text-[#292D2A]">CSV</strong> or <strong className="text-[#292D2A]">Excel (.xlsx)</strong> statement or paste bank alerts to keep parsing in your browser.
                      </li>
                    </ul>
                  </div>

                  <label className="flex items-start gap-3 min-h-[44px] py-1 cursor-pointer select-none text-xs text-[#292D2A] leading-relaxed">
                    <input
                      type="checkbox"
                      checked={aiConsentChecked}
                      onChange={(e) => setAiConsentChecked(e.target.checked)}
                      className="w-4 h-4 mt-0.5 rounded border-[#A9B9A5] text-[#24372F] focus:ring-[#24372F] shrink-0"
                    />
                    <span>
                      I understand and consent to sending the selected PDF/image content to the Wealth Habits server and Google Gemini for transaction extraction.
                    </span>
                  </label>

                  <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={handleConfirmAiConsent}
                      disabled={!aiConsentChecked}
                      className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-xs font-semibold transition-colors disabled:opacity-45 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
                    >
                      Continue with AI Analysis
                    </button>
                    {pendingAiConsentFiles.some((file) => !isAiAssistedStatementFile(file)) && (
                      <button
                        type="button"
                        onClick={handleProcessLocalFilesOnlyFromBatch}
                        className="min-h-[44px] px-4 py-2.5 rounded-xl bg-white border border-[#E8EAE4] text-xs font-semibold text-[#24372F] hover:border-[#A9B9A5] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                      >
                        Parse Local CSV/Excel Only
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleCancelAiConsent}
                      className="min-h-[44px] px-4 py-2.5 rounded-xl bg-white border border-[#E8EAE4] text-xs font-medium text-[#292D2A]/80 hover:text-[#24372F] hover:bg-[#E8EAE4]/50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              {/* Drag and Drop Upload Area */}
              {!isProcessingFile && (
                <div
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      document.getElementById('statement-file-input')?.click();
                    }
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    const droppedFiles = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
                    if (droppedFiles.length > 0) {
                      handleIncomingStatementFiles(droppedFiles);
                    }
                  }}
                  className={`border border-dashed rounded-2xl p-7 sm:p-10 text-center transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                    dragOver
                      ? 'border-[#24372F] bg-[#E8EAE4]/60'
                      : 'border-[#A9B9A5] bg-[#F7F5EF] hover:border-[#24372F] hover:bg-[#E8EAE4]/35'
                  }`}
                  onClick={() => document.getElementById('statement-file-input')?.click()}
                >
                  <input
                    id="statement-file-input"
                    type="file"
                    multiple
                    accept=".pdf,.xlsx,.csv,.txt,.png,.jpg,.jpeg,.webp"
                    className="hidden"
                    onChange={(e) => {
                      const selectedFiles = e.target.files ? Array.from(e.target.files) : [];
                      e.target.value = '';
                      if (selectedFiles.length > 0) {
                        handleIncomingStatementFiles(selectedFiles);
                      }
                    }}
                  />
                  <div className="w-12 h-12 rounded-2xl bg-white border border-[#E8EAE4] text-[#24372F] flex items-center justify-center mx-auto mb-3.5">
                    <UploadCloud className="w-6 h-6" />
                  </div>
                  <p className="text-sm sm:text-base font-semibold text-[#24372F] mb-1">
                    Select or drop one or more bank statements
                  </p>
                  <p className="text-xs text-[#292D2A]/70 mb-4 max-w-md mx-auto leading-relaxed">
                    You can choose multiple files at once. Each statement opens in its own review screen before anything is saved.
                  </p>

                  <div className="pt-4 border-t border-[#E8EAE4] space-y-1.5 text-xs">
                    <p className="font-medium text-[#24372F]">
                      PDF (digital &amp; scanned) <span aria-hidden="true">·</span> Excel (.xlsx){' '}
                      <span aria-hidden="true">·</span> CSV <span aria-hidden="true">·</span> Photo
                    </p>
                    <p className="text-[11px] text-[#292D2A]/60">
                      GTBank <span aria-hidden="true">·</span> Access <span aria-hidden="true">·</span>{' '}
                      Zenith <span aria-hidden="true">·</span> Kuda <span aria-hidden="true">·</span>{' '}
                      First Bank <span aria-hidden="true">·</span> OPay <span aria-hidden="true">·</span>{' '}
                      Stanbic
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Data Processing & Sequential Review Summary */}
          <div className="lg:col-span-5">
            <aside className="bg-white rounded-3xl p-6 border border-[#E8EAE4] space-y-5">
              <div className="space-y-3">
                <div className="flex items-center gap-2.5 text-[#24372F]">
                  <ShieldCheck className="w-5 h-5 shrink-0" />
                  <h3 className="font-editorial text-base sm:text-lg font-bold text-[#24372F]">
                    How Your Statement Data Is Processed
                  </h3>
                </div>
                <div className="space-y-2.5 text-xs text-[#292D2A]/75 leading-relaxed">
                  <p>
                    <strong className="text-[#292D2A]">Local processing:</strong> CSV and Excel statements, pasted bank alerts, and manual transaction entries are processed locally in your browser.
                  </p>
                  <p>
                    <strong className="text-[#292D2A]">AI-assisted processing:</strong> For digital PDFs, extracted statement text is sent to the Wealth Habits server and Google Gemini for transaction extraction. For scanned PDFs and images, the document itself may be sent to the server and Google Gemini. This content may contain sensitive financial information, and you are asked to consent first.
                  </p>
                  <p>
                    <strong className="text-[#292D2A]">Cloud synchronisation:</strong> If you sign in and use Firebase synchronisation, your saved transaction records are synced to Firestore. Raw uploaded statement documents are not included in that transaction sync.
                  </p>
                </div>
              </div>

              <div className="pt-4 border-t border-[#E8EAE4] space-y-1.5">
                <h4 className="text-xs font-semibold text-[#24372F]">
                  Sequential Verification &amp; Deduplication
                </h4>
                <p className="text-xs text-[#292D2A]/70 leading-relaxed">
                  When parsing finishes, an interactive review screen opens for each statement so you can inspect transactions, adjust categories, and exclude duplicates or unwanted rows before saving.
                </p>
              </div>
            </aside>
          </div>
        </div>
      )}

      {/* 3. MANUAL ENTRY TAB */}
      {activeSubTab === 'manual' && (
        <form
          onSubmit={handleManualSubmit}
          className="bg-white rounded-3xl p-5 sm:p-8 border border-[#E8EAE4] max-w-5xl mx-auto space-y-6"
        >
          <div>
            <h2 className="font-editorial text-xl sm:text-2xl font-bold text-[#24372F] mb-1">
              Log Quick Spend or Income
            </h2>
            <p className="text-xs sm:text-sm text-[#292D2A]/70">
              Track cash, POS, generator fuel, or everyday purchases in seconds.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">
            {/* Left Column: Type, Amount, Date, Account/Wallet, and Optional Note */}
            <div className="lg:col-span-6 space-y-5">
              {/* 1. Debit vs Credit toggle */}
              <div
                role="group"
                aria-label="Transaction type"
                className="flex p-1 bg-[#F7F5EF] rounded-2xl border border-[#E8EAE4] gap-1"
              >
                <button
                  type="button"
                  onClick={() => setTxType('DEBIT')}
                  aria-pressed={txType === 'DEBIT'}
                  className={`flex-1 min-h-[44px] py-2.5 px-3 rounded-xl text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                    txType === 'DEBIT'
                      ? 'bg-white text-[#9A4A2E] border border-[#E8EAE4]'
                      : 'text-[#292D2A]/70 hover:text-[#24372F]'
                  }`}
                >
                  Money Out (Debit)
                </button>
                <button
                  type="button"
                  onClick={() => setTxType('CREDIT')}
                  aria-pressed={txType === 'CREDIT'}
                  className={`flex-1 min-h-[44px] py-2.5 px-3 rounded-xl text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                    txType === 'CREDIT'
                      ? 'bg-white text-[#24372F] border border-[#A9B9A5]'
                      : 'text-[#292D2A]/70 hover:text-[#24372F]'
                  }`}
                >
                  Money In (Credit)
                </button>
              </div>

              {/* 2. Amount Input */}
              <div>
                <label
                  htmlFor="manual-transaction-amount"
                  className="block text-xs font-semibold text-[#24372F] mb-1.5"
                >
                  Amount (₦ Naira)
                </label>
                <div className="relative">
                  <span className="absolute left-4 top-1/2 -translate-y-1/2 text-xl font-bold text-[#24372F]">
                    ₦
                  </span>
                  <input
                    id="manual-transaction-amount"
                    type="number"
                    min="0"
                    step="any"
                    required
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    placeholder="5,000"
                    className="w-full min-h-[48px] pl-11 pr-4 py-3.5 rounded-2xl border border-[#E8EAE4] bg-[#F7F5EF] text-xl font-bold text-[#292D2A] tabular-nums focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 focus:border-[#24372F]"
                  />
                </div>

                {/* Quick Amount Chips */}
                <div className="flex flex-wrap gap-2 mt-2.5">
                  {QUICK_AMOUNTS.map((amt) => (
                    <button
                      type="button"
                      key={amt}
                      onClick={() => setAmountInput((prev) => addQuickAmountToInput(prev, amt))}
                      aria-label={`Add ${formatNaira(amt)} to amount`}
                      className="min-h-[44px] sm:min-h-[36px] px-3 py-2 sm:py-1.5 rounded-xl bg-[#F7F5EF] hover:bg-[#E8EAE4]/70 border border-[#E8EAE4] hover:border-[#A9B9A5] text-xs font-semibold text-[#24372F] tabular-nums transition-colors inline-flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F]"
                    >
                      +{formatNaira(amt)}
                    </button>
                  ))}
                </div>
              </div>

              {/* 3. Transaction Date */}
              <div>
                <label
                  htmlFor="manual-transaction-date"
                  className="text-xs font-semibold text-[#24372F] mb-1.5 flex items-center justify-between gap-2"
                >
                  <span>Transaction date</span>
                  <span className="text-[11px] text-[#292D2A]/60 font-normal">
                    Today or earlier
                  </span>
                </label>
                <input
                  id="manual-transaction-date"
                  type="date"
                  required
                  max={getLocalDateInputValue()}
                  value={txDateInput}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setTxDateInput(nextVal);
                    if (!nextVal) {
                      setManualDateError(null);
                      return;
                    }
                    const check = resolveManualDateTimestamp(nextVal);
                    setManualDateError('error' in check ? check.error : null);
                  }}
                  aria-invalid={manualDateError ? 'true' : undefined}
                  aria-describedby={manualDateError ? 'manual-transaction-date-error' : undefined}
                  className={`w-full min-h-[44px] px-4 py-3 rounded-2xl border bg-[#F7F5EF] text-xs sm:text-sm text-[#292D2A] font-medium tabular-nums focus:outline-none focus:ring-2 ${
                    manualDateError
                      ? 'border-[#9A4A2E] focus:ring-[#9A4A2E]/25 focus:border-[#9A4A2E]'
                      : 'border-[#E8EAE4] focus:ring-[#24372F]/25 focus:border-[#24372F]'
                  }`}
                />
                {manualDateError && (
                  <p
                    id="manual-transaction-date-error"
                    role="alert"
                    className="mt-1.5 text-xs font-medium text-[#9A4A2E]"
                  >
                    {manualDateError}
                  </p>
                )}
              </div>

              {/* 4. Account / Wallet Tagging */}
              <div>
                <label
                  htmlFor="manual-transaction-wallet"
                  className="text-xs font-semibold text-[#24372F] mb-1.5 flex items-center justify-between gap-2"
                >
                  <span>Account / Wallet</span>
                  <span className="text-[11px] text-[#292D2A]/60 font-normal">
                    Tag where money moved
                  </span>
                </label>
                <select
                  id="manual-transaction-wallet"
                  value={selectedWallet}
                  onChange={(e) => setSelectedWallet(e.target.value)}
                  className="w-full min-h-[44px] px-4 py-3 rounded-2xl border border-[#E8EAE4] bg-[#F7F5EF] text-xs sm:text-sm text-[#292D2A] font-medium focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 focus:border-[#24372F]"
                >
                  {POPULAR_WALLETS.map((w) => (
                    <option key={w} value={w}>
                      {w}
                    </option>
                  ))}
                </select>
              </div>

              {/* Optional Narration */}
              <div>
                <label
                  htmlFor="manual-transaction-narration"
                  className="block text-xs font-semibold text-[#24372F] mb-1.5"
                >
                  Narration / Note{' '}
                  <span className="text-[#292D2A]/60 font-normal">
                    (Remembers category for future alerts)
                  </span>
                </label>
                <input
                  id="manual-transaction-narration"
                  type="text"
                  value={narrationInput}
                  onChange={(e) => setNarrationInput(e.target.value)}
                  placeholder="e.g. Suya at night, Keke fare, Mama Nkechi POS, Generator fuel"
                  className="w-full min-h-[44px] px-4 py-3 rounded-2xl border border-[#E8EAE4] bg-[#F7F5EF] text-xs sm:text-sm text-[#292D2A] placeholder-[#292D2A]/45 focus:outline-none focus:ring-2 focus:ring-[#24372F]/25 focus:border-[#24372F]"
                />
              </div>
            </div>

            {/* 5. Category Selection Grid (always before Save Transaction) */}
            <div className="lg:col-span-6 space-y-4 pt-5 border-t border-[#E8EAE4] lg:pt-0 lg:border-t-0 lg:border-l lg:border-[#E8EAE4] lg:pl-8">
              <div>
                <h3 className="font-editorial text-base sm:text-lg font-bold text-[#24372F] mb-0.5">
                  Select Category
                </h3>
                <p className="text-xs text-[#292D2A]/65">
                  Choose the matching spending or income category
                </p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3 gap-2.5 lg:max-h-[420px] lg:overflow-y-auto lg:pr-1">
                {PRIMARY_CATEGORY_KEYS.map((key) => {
                  const cat = TRANSACTION_CATEGORIES[key];
                  return (
                    <button
                      type="button"
                      key={key}
                      onClick={() => setSelectedCategory(key as CategoryKey)}
                      aria-pressed={selectedCategory === key}
                      className={`min-h-[48px] p-3 rounded-2xl border text-left flex items-center gap-2.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                        selectedCategory === key
                          ? 'bg-[#24372F] border-[#24372F] text-[#F7F5EF]'
                          : 'bg-[#F7F5EF] border-[#E8EAE4] text-[#292D2A] hover:border-[#A9B9A5]'
                      }`}
                    >
                      <span className="text-xl shrink-0">{cat.emoji}</span>
                      <span className="text-xs font-semibold leading-tight">{cat.displayName}</span>
                    </button>
                  );
                })}

                {getCustomCategories().map((cat) => (
                  <button
                    type="button"
                    key={cat.key}
                    onClick={() => setSelectedCategory(cat.key as CategoryKey)}
                    aria-pressed={selectedCategory === cat.key}
                    className={`min-h-[48px] p-3 rounded-2xl border text-left flex items-center gap-2.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] ${
                      selectedCategory === cat.key
                        ? 'bg-[#24372F] border-[#24372F] text-[#F7F5EF]'
                        : 'bg-[#F7F5EF] border-[#E8EAE4] text-[#292D2A] hover:border-[#A9B9A5]'
                    }`}
                  >
                    <span className="text-xl shrink-0">{cat.emoji}</span>
                    <span className="text-xs font-semibold leading-tight">{cat.displayName}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 6. Final Primary Action */}
          <div className="pt-5 border-t border-[#E8EAE4] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <p className="text-xs text-[#292D2A]/70">
              Selected category:{' '}
              <span className="font-semibold text-[#24372F]">
                {getCategoryDisplay(selectedCategory).emoji}{' '}
                {getCategoryDisplay(selectedCategory).displayName}
              </span>
            </p>
            <button
              type="submit"
              className="w-full sm:w-auto sm:min-w-[220px] min-h-[48px] px-6 py-3 rounded-2xl bg-[#24372F] hover:bg-[#292D2A] text-[#F7F5EF] text-sm font-semibold transition-colors inline-flex items-center justify-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#24372F] focus-visible:ring-offset-2"
            >
              <PlusCircle className="w-4 h-4 shrink-0" />
              <span>Save Transaction</span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
