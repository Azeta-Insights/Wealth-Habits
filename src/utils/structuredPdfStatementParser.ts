import { StatementParseResult, TransactionType } from '../types';
import {
  extractIdentifiersFromText,
  isMeaningfulNarration,
  normalizeAccountIdentifier,
  normalizeNarration
} from './duplicateDetection';
import {
  detectCurrencyFromText,
  detectDateColumnPreference,
  extractStatementBalancesFromText,
  finalizeStatementTransactions,
  identifyStatementProvider,
  isNonTransactionStatementRow,
  normalizeStatementDate,
  parseExplicitDirection,
  parseMonetaryAmount,
  preserveStatementNarration,
  pruneOpayDuplicateMirrorCandidates,
  RawNormalizedCandidate
} from './statementNormalization';

export interface PdfTextItemLike {
  str?: string;
  hasEOL?: boolean;
  transform?: number[];
  width?: number;
}

export interface StructuredPdfSpan {
  str: string;
  x: number;
  width: number;
  y: number;
}

export interface StructuredPdfLine {
  pageNum: number;
  y: number;
  text: string;
  spans: StructuredPdfSpan[];
}

export interface StructuredPdfPage {
  pageNum: number;
  lines: StructuredPdfLine[];
  text: string;
}

export interface StructuredPdfDocument {
  pages: StructuredPdfPage[];
  fullText: string;
  pageCount: number;
}

export interface StructuredPdfAdapterAttempt {
  matched: boolean;
  adapterId: string;
  bankName: string;
  currency: string;
  accountIdentifier?: string | null;
  openingBalance?: number;
  closingBalance?: number;
  candidates: RawNormalizedCandidate[];
  candidateRowCount: number;
  unparsedRowCount: number;
  missingTimestampCount: number;
  ambiguousDirectionCount: number;
  balanceSanityFailures: number;
  genericNarrationCount?: number;
  literalTransactionNarrationCount?: number;
  numericOnlyNarrationCount?: number;
  unclassifiedSecondarySectionCount?: number;
  reason?: string;
}

export interface StructuredPdfBankAdapter {
  id: string;
  name: string;
  matches: (doc: StructuredPdfDocument, fileName: string, headerText: string) => boolean;
  parse: (doc: StructuredPdfDocument, fileName: string, headerText: string) => StructuredPdfAdapterAttempt;
}

export type StructuredPdfParseOutcome =
  | {
      accepted: true;
      adapterId: string;
      result: StatementParseResult;
    }
  | {
      accepted: false;
      adapterId?: string;
      reason: string;
    };

const Y_LINE_TOLERANCE = 2.8;

/**
 * Reconstruct positioned lines from pdfjs-dist text items.
 * Buckets items on the same horizontal baseline (within 2.8pt), sorts lines top-to-bottom
 * and spans left-to-right, and gracefully preserves stream order for unpositioned items.
 */
export function extractStructuredPdfPage(items: PdfTextItemLike[], pageNum = 1): StructuredPdfPage {
  const positionedSpans: StructuredPdfSpan[] = [];
  const unpositionedLines: StructuredPdfLine[] = [];
  let unpositionedParts: string[] = [];

  const flushUnpositioned = () => {
    const joined = unpositionedParts.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) {
      unpositionedLines.push({
        pageNum,
        y: -unpositionedLines.length,
        text: joined,
        spans: []
      });
    }
    unpositionedParts = [];
  };

  for (const item of items) {
    const rawStr = typeof item?.str === 'string' ? item.str.replace(/\u0000/g, '') : '';
    const trimmed = rawStr.trim();
    const hasTransform =
      Array.isArray(item?.transform) &&
      typeof item.transform[4] === 'number' &&
      typeof item.transform[5] === 'number' &&
      Number.isFinite(item.transform[4]) &&
      Number.isFinite(item.transform[5]);

    if (hasTransform && item.transform) {
      if (trimmed) {
        positionedSpans.push({
          str: trimmed,
          x: item.transform[4],
          y: item.transform[5],
          width: typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : 0
        });
      }
    } else {
      if (trimmed) {
        unpositionedParts.push(trimmed);
      }
      if (item?.hasEOL) {
        flushUnpositioned();
      }
    }
  }
  flushUnpositioned();

  if (positionedSpans.length === 0) {
    return {
      pageNum,
      lines: unpositionedLines,
      text: unpositionedLines.map((l) => l.text).join('\n')
    };
  }

  // Sort top-to-bottom (higher Y first in PDF coordinates), then left-to-right
  const sorted = [...positionedSpans].sort((a, b) => {
    if (Math.abs(a.y - b.y) > Y_LINE_TOLERANCE) {
      return b.y - a.y;
    }
    return a.x - b.x;
  });

  const rows: Array<{ y: number; spans: StructuredPdfSpan[] }> = [];
  for (const span of sorted) {
    const current = rows[rows.length - 1];
    if (current && Math.abs(span.y - current.y) <= Y_LINE_TOLERANCE) {
      current.spans.push(span);
    } else {
      rows.push({ y: span.y, spans: [span] });
    }
  }

  const lines: StructuredPdfLine[] = rows
    .map((row) => {
      row.spans.sort((a, b) => a.x - b.x);
      const text = row.spans
        .map((s) => s.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      return {
        pageNum,
        y: row.y,
        text,
        spans: row.spans
      };
    })
    .filter((l) => l.text.length > 0);

  if (unpositionedLines.length > 0) {
    lines.push(...unpositionedLines);
  }

  return {
    pageNum,
    lines,
    text: lines.map((l) => l.text).join('\n')
  };
}

/**
 * Build a StructuredPdfDocument from raw plain text (used when tests or pre-extracted
 * text strings are supplied without raw pdfjs item arrays).
 */
export function buildStructuredPdfDocumentFromText(rawText: string): StructuredPdfDocument {
  const sanitized = (rawText || '').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  const pages: StructuredPdfPage[] = [];
  const rawLines = sanitized.split('\n');
  let currentPageNum = 1;
  let currentLines: StructuredPdfLine[] = [];

  const flushPage = () => {
    if (currentLines.length > 0) {
      pages.push({
        pageNum: currentPageNum,
        lines: currentLines,
        text: currentLines.map((l) => l.text).join('\n')
      });
      currentLines = [];
    }
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const pageMarker = /^---\s*Page\s+(\d+)\s*---$/i.exec(trimmed);
    if (pageMarker) {
      flushPage();
      currentPageNum = Number.parseInt(pageMarker[1], 10) || pages.length + 1;
      continue;
    }
    currentLines.push({
      pageNum: currentPageNum,
      y: -currentLines.length,
      text: trimmed.replace(/[ \t]{2,}/g, ' '),
      spans: []
    });
  }
  flushPage();

  const fullText = pages.map((p) => `\n--- Page ${p.pageNum} ---\n${p.text}`).join('\n');
  return {
    pages,
    fullText: fullText || sanitized,
    pageCount: Math.max(1, pages.length)
  };
}

function isStandaloneOpayMirrorLine(line: string): boolean {
  const lower = line.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!lower || lower.length > 420) return false;
  return (
    lower.includes('owealth withdrawal(transaction payment)') ||
    lower.includes('owealth withdrawal (transaction payment)') ||
    lower.includes('auto-save to owealth balance') ||
    lower.includes('auto-save to owealth') ||
    lower.includes('owealth deposit(auto-save)') ||
    lower.includes('owealth deposit (auto-save)')
  );
}

function looksLikeDateAndAmountLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 15) return false;
  const hasDate =
    /\b\d{4}[\/\- ]\d{1,2}[\/\- ]\d{1,2}\b/.test(trimmed) ||
    /\b\d{4}\s+[A-Za-z]{3,9}\s+\d{1,2}\b/.test(trimmed) ||
    /\b\d{1,2}[\/\- ](?:\d{1,2}|[A-Za-z]{3,9})[\/\- ]\d{2,4}\b/.test(trimmed) ||
    /\b[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}\b/.test(trimmed);
  const hasAmount =
    /[+-]?\s*(?:₦|NGN|USD|GBP|EUR|[$£€])?\s*\(?\d{1,3}(?:[,.]\d{3})*(?:[.,]\d{2})\)?/.test(trimmed);
  return hasDate && hasAmount;
}

function isStatementBalanceLine(line: string): boolean {
  return /\b(?:opening|closing|beginning|ending)\s+(?:available\s+)?bal|\bbalance\s+(?:brought|carried)\s+forward|\b(?:b\/f|c\/f)\b/i.test(
    line
  );
}

/**
 * Compact extracted PDF statement text BEFORE applying AI payload size checks.
 * Removes standalone OPay internal OWealth mirror lines and repeated multi-page boilerplate
 * (disclaimers, license footers, repeated headers appearing 3+ times) while strictly
 * preserving every transaction row, balance summary line, page marker, and first header.
 */
export function compactStatementExtractedText(rawText: string): {
  compactedText: string;
  removedLines: number;
} {
  const normalized = (rawText || '').replace(/\u0000/g, '').replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return { compactedText: '', removedLines: 0 };
  }

  const rawLines = normalized.split('\n');
  const step1Lines: string[] = [];
  let removedLines = 0;

  for (const rawLine of rawLines) {
    const cleaned = rawLine.replace(/[ \t]{2,}/g, ' ').trim();
    if (!cleaned) continue;
    if (isStandaloneOpayMirrorLine(cleaned)) {
      removedLines++;
      continue;
    }
    step1Lines.push(cleaned);
  }

  if (step1Lines.length < 20) {
    return {
      compactedText: step1Lines.join('\n'),
      removedLines
    };
  }

  const boilerplateCounts = new Map<string, number>();
  for (const line of step1Lines) {
    if (
      /^---\s*Page\s+\d+\s*---$/i.test(line) ||
      looksLikeDateAndAmountLine(line) ||
      isStatementBalanceLine(line)
    ) {
      continue;
    }
    const key = line.toLowerCase();
    boilerplateCounts.set(key, (boilerplateCounts.get(key) ?? 0) + 1);
  }

  const seenRepeated = new Set<string>();
  const finalLines: string[] = [];
  for (const line of step1Lines) {
    const key = line.toLowerCase();
    const count = boilerplateCounts.get(key) ?? 0;
    if (count >= 3) {
      if (seenRepeated.has(key)) {
        removedLines++;
        continue;
      }
      seenRepeated.add(key);
    }
    finalLines.push(line);
  }

  return {
    compactedText: (finalLines.length > 0 ? finalLines : step1Lines).join('\n'),
    removedLines
  };
}

// ---------------------------------------------------------------------------
// Shared date, amount, header, boilerplate & balance helpers for PDF adapters
// ---------------------------------------------------------------------------

const MONTH_PATTERN = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*';
const TIME_PATTERN = '\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*(?:AM|PM))?';

// Leading date matcher for bank statement transaction rows (longest/most specific first)
const LEADING_DATE_REGEX = new RegExp(
  `^(?:` +
    `(\\d{4}\\s+${MONTH_PATTERN}\\s+\\d{1,2}(?:\\s+${TIME_PATTERN})?)` + // 2026 Apr 15 14:22:10
    `|(\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}(?:[T\\s]+${TIME_PATTERN})?)` + // 2026-04-15 14:22:10
    `|(\\d{1,2}\\s+${MONTH_PATTERN}\\s+\\d{2,4}(?:\\s+${TIME_PATTERN})?)` + // 15 Apr 2026 14:22:10
    `|(\\d{1,2}[-/]${MONTH_PATTERN}[-/]\\d{2,4}(?:\\s+${TIME_PATTERN})?)` + // 15-Apr-2026
    `|(${MONTH_PATTERN}\\s+\\d{1,2},?\\s+\\d{4}(?:\\s+${TIME_PATTERN})?)` + // Apr 15, 2026 14:22:10
    `|(\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}(?:[\\s,]+${TIME_PATTERN})?)` + // 15/04/2026 14:22:10
    `)(?=\\s|$|\\|)`,
  'i'
);

const STANDALONE_TIME_REGEX = new RegExp(`^(${TIME_PATTERN})(?:\\s+(.*))?$`, 'i');

const CURRENCY_PREFIX_SRC = '(?:₦|NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR|US\\$|CA\\$|C\\$|A\\$|[$£€₵])';
const MONEY_TOKEN_REGEX = new RegExp(
  `^(?:[+-−]\\s*)?(?:${CURRENCY_PREFIX_SRC}\\s*)?(?:[+-−]\\s*)?\\(?\\d{1,3}(?:,\\d{3})*\\.\\d{2}\\)?(?:[-]|(?:\\s*(?:DR|CR)))?$` +
    `|^(?:[+-−]\\s*)?(?:${CURRENCY_PREFIX_SRC}\\s*)?(?:[+-−]\\s*)?\\(?\\d{1,3}(?:\\.\\d{3})*,\\d{2}\\)?$`,
  'i'
);

const PLACEHOLDER_TOKEN_SET = new Set(['--', '-', '---', '—', '–', 'nil', 'n/a']);

function isMoneyLikeToken(token: string): boolean {
  const t = token.trim();
  if (!t || PLACEHOLDER_TOKEN_SET.has(t.toLowerCase())) return false;
  if (MONEY_TOKEN_REGEX.test(t)) return true;
  // Also accept signed/currency-prefixed amounts with 2 decimals and no commas (e.g. -1375.00, ₦-500.50)
  if (new RegExp(`^[+-−]?(?:${CURRENCY_PREFIX_SRC})?[+-−]?\\d+\\.\\d{2}$`, 'i').test(t)) return true;
  return false;
}

function isPageFooterOrBoilerplateLine(line: string, repeatedBoilerplateSet: Set<string>): boolean {
  const lower = line.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!lower) return true;
  if (/^---\s*page\s+\d+\s*---$/.test(lower)) return true;
  if (/^page\s+\d+\s*(?:of\s+\d+)?$/.test(lower)) return true;
  if (/^\d+\s*\/\s*\d+$/.test(lower)) return true;
  if (/^end\s+of\s+statement\b/.test(lower)) return true;
  if (/computer\s+generated\s+statement/.test(lower)) return true;
  if (/licensed\s+by\s+the\s+central\s+bank\s+of\s+nigeria/.test(lower)) return true;
  if (/insured\s+by\s+(?:the\s+)?ndic/.test(lower)) return true;
  if (/^for\s+(?:enquiries|inquiries|complaints|support|customer\s+service)/.test(lower)) return true;
  if (/customerservice@|support@|www\.opay|opayweb\.com|helpdesk@/.test(lower)) return true;
  if (/^disclaimer\s*:/.test(lower)) return true;
  if (/^note\s*:\s*please\s+examine\s+this\s+statement/.test(lower)) return true;
  if (/^summary\s+of\s+transactions\b/.test(lower)) return true;
  if (/^(?:total\s+debits?|total\s+credits?|total\s+outflow|total\s+inflow|credit\s+count|debit\s+count)\b/.test(lower)) {
    return true;
  }
  if (repeatedBoilerplateSet.has(lower)) return true;
  return false;
}

function buildRepeatedBoilerplateSet(doc: StructuredPdfDocument): Set<string> {
  if (doc.pages.length < 2) return new Set();
  const counts = new Map<string, number>();
  for (const page of doc.pages) {
    const seenOnPage = new Set<string>();
    for (const line of page.lines) {
      const key = line.text.toLowerCase().replace(/\s+/g, ' ').trim();
      if (!key || seenOnPage.has(key)) continue;
      if (LEADING_DATE_REGEX.test(line.text) || isStatementBalanceLine(line.text)) continue;
      seenOnPage.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const repeated = new Set<string>();
  const minPages = doc.pages.length >= 3 ? 3 : 2;
  for (const [key, count] of counts.entries()) {
    if (count >= minPages) {
      repeated.add(key);
    }
  }
  return repeated;
}

function isOwealthSectionHeading(line: string): boolean {
  const cleaned = (line || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || LEADING_DATE_REGEX.test(cleaned)) return false;
  if (isMoneyLikeToken(cleaned)) return false;
  // Never confuse an actual OWealth Interest transaction row with a section header
  if (/\bowealth\s+interest\b/i.test(cleaned) && looksLikeDateAndAmountLine(cleaned)) return false;
  return (
    /^owealth(?:\s+(?:account|wallet|savings?|statement|summary|transaction(?:\s+history|s)?|history|activity|details?|balance|ledger))?(?:\s*[:\-].*)?$/i.test(
      cleaned
    ) ||
    /\bowealth\s+(?:account\s+statement|statement|transaction\s+history|transactions|account\s+summary|summary|activity|ledger|details?)\b/i.test(
      cleaned
    )
  );
}

interface SpanPhrase {
  text: string;
  x: number;
  xEnd: number;
}

/**
 * Group horizontally adjacent spans on the same PDF line into phrases
 * (e.g. ["Opening", "Balance"] -> "Opening Balance") so split-span summary cards match accurately.
 */
function clusterLineSpansIntoPhrases(spans: StructuredPdfSpan[], maxGap = 14): SpanPhrase[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.x - b.x);
  const phrases: SpanPhrase[] = [];

  for (const span of sorted) {
    const spanWidth = span.width > 0 ? span.width : Math.max(span.str.length * 4.5, 6);
    const spanEnd = span.x + spanWidth;
    const prev = phrases[phrases.length - 1];
    if (prev && span.x - prev.xEnd <= maxGap) {
      prev.text = `${prev.text} ${span.str}`.replace(/\s+/g, ' ').trim();
      prev.xEnd = Math.max(prev.xEnd, spanEnd);
    } else {
      phrases.push({ text: span.str.trim(), x: span.x, xEnd: spanEnd });
    }
  }
  return phrases;
}

/**
 * Extract Opening and Closing balances from:
 * 1. Side-by-side summary cards with positioned spans (including split-span labels & 2- or 3-line cards)
 * 2. Horizontal same-line header formats ("Opening Balance: ₦150,000.00")
 * 3. Standalone vertical 2-line pairs ("Opening Balance" on line i, "₦150,000.00" on line i+1)
 *
 * Also tracks Wallet vs OWealth summary blocks on OPay statements: when an OWealth Auto-Save
 * account reports Wallet Opening=0 & Closing=0 alongside a non-zero OWealth summary block,
 * uses the explicit OWealth summary balances so true account balances are preserved.
 */
function extractBalancesWithStackedSupport(
  doc: StructuredPdfDocument,
  isOpay = false
): {
  openingBalance?: number;
  closingBalance?: number;
} {
  type BalancePair = { openingBalance?: number; closingBalance?: number };
  const primary: BalancePair = {};
  const owealth: BalancePair = {};
  let inOwealthSection = false;

  const allLineObjs = doc.pages.flatMap((p) => p.lines);

  const assignBalance = (
    target: BalancePair,
    kind: 'opening' | 'closing',
    value: number | undefined
  ) => {
    if (value === undefined || !Number.isFinite(value) || value < 0) return;
    if (kind === 'opening' && target.openingBalance === undefined) {
      target.openingBalance = value;
    } else if (kind === 'closing' && target.closingBalance === undefined) {
      target.closingBalance = value;
    }
  };

  for (let i = 0; i < allLineObjs.length; i++) {
    const lineObj = allLineObjs[i];
    const line = lineObj.text.trim();
    if (!line) continue;

    if (isOwealthSectionHeading(line)) {
      inOwealthSection = true;
    }

    const target = inOwealthSection ? owealth : primary;
    if (target.openingBalance !== undefined && target.closingBalance !== undefined) {
      continue;
    }

    // 1. Positioned side-by-side stacked summary cards (checked FIRST so flat regex cannot preempt X-alignment)
    if (
      lineObj.spans.length >= 2 &&
      /\b(?:opening|closing|beginning|ending)\s+(?:available\s+)?bal/i.test(line)
    ) {
      const labelPhrases = clusterLineSpansIntoPhrases(lineObj.spans, 14);
      const candidateValueLines: StructuredPdfLine[] = [];
      for (let offset = 1; offset <= 2; offset++) {
        const candLine = allLineObjs[i + offset];
        if (!candLine || candLine.pageNum !== lineObj.pageNum) break;
        const hasMoneySpan = clusterLineSpansIntoPhrases(candLine.spans, 12).some((p) => {
          const parsed = parseMonetaryAmount(p.text);
          return Boolean(parsed && parsed.value >= 0);
        });
        if (hasMoneySpan) {
          candidateValueLines.push(candLine);
          break;
        }
      }

      const valLineObj = candidateValueLines[0];
      if (valLineObj && valLineObj.spans.length >= 1) {
        const valPhrases = clusterLineSpansIntoPhrases(valLineObj.spans, 12);
        const findNearestValue = (targetX: number): number | undefined => {
          let bestDist = Number.POSITIVE_INFINITY;
          let bestVal: number | undefined;
          for (const vp of valPhrases) {
            if (
              /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(vp.text) ||
              /\d{1,4}[\/\-]\d{1,2}[\/\-]\d{1,4}/.test(vp.text)
            ) {
              continue;
            }
            const parsed = parseMonetaryAmount(vp.text);
            if (!parsed || parsed.value < 0) continue;
            const dist = Math.abs(vp.x - targetX);
            if (dist < bestDist && dist <= 90) {
              bestDist = dist;
              bestVal = parsed.value;
            }
          }
          return bestVal;
        };

        for (const phrase of labelPhrases) {
          const lowerLbl = phrase.text.toLowerCase();
          if (/(?:opening|beginning|starting)\s+bal/.test(lowerLbl)) {
            assignBalance(target, 'opening', findNearestValue(phrase.x));
          }
          if (/(?:closing|ending)(?:\s+available)?\s+bal/.test(lowerLbl)) {
            assignBalance(target, 'closing', findNearestValue(phrase.x));
          }
        }
      }
    }

    // 2. Horizontal same-line extraction on this line
    if (target.openingBalance === undefined || target.closingBalance === undefined) {
      const sameLine = extractStatementBalancesFromText(line);
      assignBalance(target, 'opening', sameLine.openingBalance);
      assignBalance(target, 'closing', sameLine.closingBalance);
    }

    // 3. Standalone 2-line vertical pair ("Opening Balance" on line i, "NGN 245,320.75" on line i+1)
    const nextLineObj = allLineObjs[i + 1];
    const nextLine = (nextLineObj?.text || '').trim();
    if (
      nextLine &&
      nextLineObj?.pageNum === lineObj.pageNum &&
      !/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(nextLine) &&
      !/\d{1,4}[\/\-]\d{1,2}[\/\-]\d{1,4}/.test(nextLine)
    ) {
      if (target.openingBalance === undefined && /^(?:opening|beginning|starting)\s+bal(?:ance)?\s*[:=\-]?$/i.test(line)) {
        const parsed = parseMonetaryAmount(nextLine);
        if (parsed && parsed.value >= 0) {
          assignBalance(target, 'opening', parsed.value);
        }
      }
      if (
        target.closingBalance === undefined &&
        /^(?:closing|ending)(?:\s+available)?\s+bal(?:ance)?\s*[:=\-]?$/i.test(line)
      ) {
        const parsed = parseMonetaryAmount(nextLine);
        if (parsed && parsed.value >= 0) {
          assignBalance(target, 'closing', parsed.value);
        }
      }
    }
  }

  let openingBalance = primary.openingBalance;
  let closingBalance = primary.closingBalance;

  // Fallback to flat-text extraction only for still-missing fields
  if (openingBalance === undefined || closingBalance === undefined) {
    const direct = extractStatementBalancesFromText(doc.fullText);
    if (openingBalance === undefined) openingBalance = direct.openingBalance;
    if (closingBalance === undefined) closingBalance = direct.closingBalance;
  }

  // OPay Auto-Save OWealth accounts: Wallet summary legitimately prints Opening=0 & Closing=0
  // while the real account balance lives in the OWealth summary block.
  const hasNonZeroOwealthSummary =
    (owealth.openingBalance !== undefined && owealth.openingBalance > 0) ||
    (owealth.closingBalance !== undefined && owealth.closingBalance > 0);
  if (
    isOpay &&
    hasNonZeroOwealthSummary &&
    (openingBalance === undefined || openingBalance === 0) &&
    (closingBalance === undefined || closingBalance === 0)
  ) {
    openingBalance = owealth.openingBalance ?? openingBalance;
    closingBalance = owealth.closingBalance ?? closingBalance;
  }

  return { openingBalance, closingBalance };
}

function extractHeaderAccountIdentifier(headerText: string, fileName: string): string | null {
  const fromHeader = extractIdentifiersFromText(headerText).accountIdentifier;
  if (fromHeader) return fromHeader;

  const walletMatch =
    /(?:wallet\s*(?:account|id|no\.?|number)?|account\s*(?:no\.?|number)|phone\s*(?:no\.?|number))\s*[:#\-]?\s*([*\dxX]{6,16})/i.exec(
      headerText
    );
  if (walletMatch?.[1]) {
    const norm = normalizeAccountIdentifier(walletMatch[1]);
    if (norm) return norm;
  }

  // OPay official PDF filenames often look like: "FULL NAME_7041515847_20261018221322.pdf"
  const fileAcctMatch = /_(\d{10})_\d{8,14}\.pdf$/i.exec(fileName);
  if (fileAcctMatch?.[1]) {
    const norm = normalizeAccountIdentifier(fileAcctMatch[1]);
    if (norm) return norm;
  }

  return null;
}

type ColumnRole =
  | 'date'
  | 'valueDate'
  | 'description'
  | 'debit'
  | 'credit'
  | 'amount'
  | 'type'
  | 'balance'
  | 'channel'
  | 'reference';

interface HeaderColumnAnchor {
  role: ColumnRole;
  xStart: number;
  xCenter: number;
  label: string;
}

interface DetectedPdfTableHeader {
  pageNum: number;
  lineIndexOnPage: number;
  endLineIndexOnPage: number;
  rawText: string;
  headerLineKeys: Set<string>;
  isPipeDelimited: boolean;
  pipeColumns: ColumnRole[];
  hasSeparateDebitCredit: boolean;
  hasSignedAmountColumn: boolean;
  hasBalanceColumn: boolean;
  hasValueDateColumn: boolean;
  hasChannelColumn: boolean;
  hasReferenceColumn: boolean;
  anchors: HeaderColumnAnchor[];
}

function classifyHeaderLabel(labelRaw: string): ColumnRole | null {
  const col = labelRaw.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!col) return null;

  if (/\bbalance\b/.test(col) || col === 'bal' || /^bal\s*\(/.test(col) || col.includes('balance after')) {
    return 'balance';
  }
  if (col.includes('value date') || col === 'val date' || col === 'val. date') {
    return 'valueDate';
  }
  if (
    col.includes('trans. time') ||
    col.includes('trans time') ||
    col.includes('transaction date') ||
    col.includes('trans date') ||
    col.includes('trans. date') ||
    col.includes('posting date') ||
    col.includes('txn date') ||
    col === 'date' ||
    col === 'date/time' ||
    col === 'datetime' ||
    col === 'timestamp' ||
    col === 'time'
  ) {
    return 'date';
  }
  if (
    /^(?:debit\s*\/\s*credit|credit\s*\/\s*debit|dr\s*\/\s*cr|cr\s*\/\s*dr)(?:\s*\([^)]*\))?$/.test(col)
  ) {
    return 'amount';
  }
  if (
    !col.includes('credit') &&
    (/\bdebit\b/.test(col) ||
      /\bdebits\b/.test(col) ||
      col === 'dr' ||
      /^dr\s*\(/.test(col) ||
      col.includes('withdrawal') ||
      col.includes('money out') ||
      col.includes('paid out') ||
      col.includes('outflow'))
  ) {
    return 'debit';
  }
  if (
    !col.includes('debit') &&
    (/\bcredit\b/.test(col) ||
      /\bcredits\b/.test(col) ||
      col === 'cr' ||
      /^cr\s*\(/.test(col) ||
      col.includes('deposit') ||
      col.includes('money in') ||
      col.includes('paid in') ||
      col.includes('inflow') ||
      col.includes('lodgement') ||
      col.includes('lodgment'))
  ) {
    return 'credit';
  }
  if (
    col === 'amount' ||
    /^amount\s*\([^)]*\)$/.test(col) ||
    col.includes('txn amount') ||
    col.includes('transaction amount')
  ) {
    return 'amount';
  }
  if (col === 'type' || col === 'txn type' || col === 'dr/cr' || col === 'direction') {
    return 'type';
  }
  if (col === 'channel' || col === 'channels' || col === 'medium') {
    return 'channel';
  }
  if (
    col.includes('reference') ||
    col.includes('ref.') ||
    col === 'ref' ||
    col.includes('order no') ||
    col.includes('transaction id') ||
    col.includes('txn id') ||
    col.includes('session id')
  ) {
    return 'reference';
  }
  if (
    col.includes('description') ||
    col.includes('narration') ||
    col.includes('particulars') ||
    col.includes('remarks') ||
    col.includes('details') ||
    col === 'memo'
  ) {
    return 'description';
  }
  return null;
}

function isLikelyTableHeaderText(text: string): boolean {
  const lower = text.toLowerCase();
  const hasDate = /\b(?:trans\.?\s*time|trans\.?\s*date|transaction\s+date|posting\s+date|txn\s+date|date)\b/.test(
    lower
  );
  const hasDesc = /\b(?:description|narration|particulars|remarks|details|memo)\b/.test(lower);
  const hasAmt = /\b(?:debit|credit|withdrawal|deposit|money\s+out|money\s+in|outflow|inflow|amount)\b/.test(
    lower
  );
  return hasDate && hasDesc && hasAmt;
}

function buildHeaderAnchorsFromSpans(spans: StructuredPdfSpan[]): HeaderColumnAnchor[] {
  if (spans.length < 3) return [];

  // Group spans that share roughly the same column X band (supports both single-line and 2-line wrapped headers!)
  const sortedByX = [...spans].sort((a, b) => a.x - b.x || b.y - a.y);
  const clusters: Array<{ spans: StructuredPdfSpan[]; xStart: number; xEnd: number }> = [];

  for (const span of sortedByX) {
    const spanEnd = span.x + (span.width || span.str.length * 4.5);
    const prev = clusters[clusters.length - 1];
    if (!prev) {
      clusters.push({ spans: [span], xStart: span.x, xEnd: spanEnd });
      continue;
    }

    const sameHorizontalBand =
      Math.abs(span.x - prev.xStart) <= 22 ||
      (span.x >= prev.xStart - 10 && span.x <= prev.xEnd + 14);

    if (sameHorizontalBand) {
      const hasDifferentY = prev.spans.some((s) => Math.abs(s.y - span.y) > Y_LINE_TOLERANCE);
      const prevLabel = [...prev.spans]
        .sort((a, b) => b.y - a.y || a.x - b.x)
        .map((s) => s.str)
        .join(' ');
      const combinedLabel = [...prev.spans, span]
        .sort((a, b) => b.y - a.y || a.x - b.x)
        .map((s) => s.str)
        .join(' ');
      const prevRole = classifyHeaderLabel(prevLabel);
      const spanRole = classifyHeaderLabel(span.str);
      const combinedRole = classifyHeaderLabel(combinedLabel);

      if (
        hasDifferentY ||
        (combinedRole !== null && (prevRole === null || spanRole === null || combinedRole === prevRole)) ||
        (prevRole === null && spanRole === null)
      ) {
        prev.spans.push(span);
        prev.xStart = Math.min(prev.xStart, span.x);
        prev.xEnd = Math.max(prev.xEnd, spanEnd);
        continue;
      }
    }

    clusters.push({ spans: [span], xStart: span.x, xEnd: spanEnd });
  }

  const anchors: HeaderColumnAnchor[] = [];
  const seenRoles = new Set<ColumnRole>();
  for (const cluster of clusters) {
    const label = [...cluster.spans]
      .sort((a, b) => b.y - a.y || a.x - b.x)
      .map((s) => s.str)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const role = classifyHeaderLabel(label);
    if (role && !seenRoles.has(role)) {
      seenRoles.add(role);
      anchors.push({
        role,
        xStart: cluster.xStart,
        xCenter: (cluster.xStart + cluster.xEnd) / 2,
        label
      });
    }
  }

  return anchors;
}

function buildDetectedTableHeader(
  pageNum: number,
  startIdx: number,
  endIdx: number,
  lines: StructuredPdfLine[]
): DetectedPdfTableHeader {
  const combinedText = lines.map((l) => l.text).join(' ').replace(/\s+/g, ' ').trim();
  const headerLineKeys = new Set(lines.map((l) => l.text.toLowerCase().replace(/\s+/g, ' ').trim()));
  const isPipeDelimited =
    lines.length === 1 && combinedText.includes('|') && combinedText.split('|').length >= 4;

  const pipeColumns: ColumnRole[] = [];
  if (isPipeDelimited) {
    for (const cell of combinedText.split('|')) {
      const role = classifyHeaderLabel(cell);
      if (role) pipeColumns.push(role);
    }
  }

  const combinedSpans = lines.flatMap((l) => l.spans);
  const anchors = !isPipeDelimited ? buildHeaderAnchorsFromSpans(combinedSpans) : [];

  const lower = combinedText.toLowerCase();
  const hasCombinedDebitCredit = /\b(?:debit\s*\/\s*credit|credit\s*\/\s*debit)\b/.test(lower);
  const hasSeparateDebitCredit =
    !hasCombinedDebitCredit &&
    ((/\bdebit\b/.test(lower) && /\bcredit\b/.test(lower)) ||
      (/\bwithdrawal/.test(lower) && /\bdeposit/.test(lower)) ||
      (/\bmoney\s+out\b/.test(lower) && /\bmoney\s+in\b/.test(lower)) ||
      (/\boutflow\b/.test(lower) && /\binflow\b/.test(lower)));
  const hasSignedAmountColumn =
    hasCombinedDebitCredit || (!hasSeparateDebitCredit && /\bamount\b/.test(lower));
  const hasBalanceColumn = /\bbalance\b|\bbal\b/.test(lower);
  const hasValueDateColumn = /\bvalue\s+date\b|\bval\.?\s*date\b/.test(lower);
  const hasChannelColumn = /\bchannel\b/.test(lower);
  const hasReferenceColumn = /\breference\b|\bref\.?\b|\border\s+no\b|\btransaction\s+id\b/.test(lower);

  return {
    pageNum,
    lineIndexOnPage: startIdx,
    endLineIndexOnPage: endIdx,
    rawText: combinedText,
    headerLineKeys,
    isPipeDelimited,
    pipeColumns,
    hasSeparateDebitCredit,
    hasSignedAmountColumn,
    hasBalanceColumn,
    hasValueDateColumn,
    hasChannelColumn,
    hasReferenceColumn,
    anchors
  };
}

function detectPdfTableHeaderOnPageAt(
  page: StructuredPdfPage,
  lIdx: number
): DetectedPdfTableHeader | null {
  const line = page.lines[lIdx];
  if (!line) return null;

  if (isLikelyTableHeaderText(line.text)) {
    return buildDetectedTableHeader(page.pageNum, lIdx, lIdx, [line]);
  }

  // Check 2-line wrapped table headers (common on A4 portrait OPay & Nigerian bank PDFs)
  const nextLine = page.lines[lIdx + 1];
  if (
    nextLine &&
    !LEADING_DATE_REGEX.test(line.text) &&
    !LEADING_DATE_REGEX.test(nextLine.text) &&
    !isMoneyLikeToken(nextLine.text)
  ) {
    const verticalGap =
      line.spans.length > 0 && nextLine.spans.length > 0 ? Math.abs(line.y - nextLine.y) : 12;
    if (verticalGap <= 22) {
      const combined = `${line.text} ${nextLine.text}`.replace(/\s+/g, ' ').trim();
      if (
        isLikelyTableHeaderText(combined) &&
        !isLikelyTableHeaderText(nextLine.text) &&
        /\b(?:description|narration|particulars|debit|credit|balance|trans|date|channel|reference)\b/i.test(
          line.text
        )
      ) {
        return buildDetectedTableHeader(page.pageNum, lIdx, lIdx + 1, [line, nextLine]);
      }
    }
  }

  return null;
}

function detectPdfTableHeader(doc: StructuredPdfDocument): DetectedPdfTableHeader | null {
  for (let pIdx = 0; pIdx < Math.min(doc.pages.length, 3); pIdx++) {
    const page = doc.pages[pIdx];
    for (let lIdx = 0; lIdx < page.lines.length; lIdx++) {
      const detected = detectPdfTableHeaderOnPageAt(page, lIdx);
      if (detected) return detected;
    }
  }
  return null;
}

function areTableHeadersLayoutCompatible(
  base: DetectedPdfTableHeader,
  next: DetectedPdfTableHeader
): boolean {
  if (base.isPipeDelimited !== next.isPipeDelimited) return false;
  if (base.hasSeparateDebitCredit !== next.hasSeparateDebitCredit) return false;
  if (base.hasBalanceColumn !== next.hasBalanceColumn) return false;
  if (base.hasValueDateColumn !== next.hasValueDateColumn) return false;

  if (base.isPipeDelimited) {
    if (base.pipeColumns.length !== next.pipeColumns.length) return false;
    return base.pipeColumns.every((role, i) => role === next.pipeColumns[i]);
  }

  if (base.anchors.length >= 3 && next.anchors.length >= 3) {
    if (base.anchors.length !== next.anchors.length) return false;
    for (let i = 0; i < base.anchors.length; i++) {
      if (base.anchors[i].role !== next.anchors[i].role) return false;
      if (Math.abs(base.anchors[i].xStart - next.anchors[i].xStart) > 28) return false;
    }
  }

  return true;
}

function isPostTableSectionSummaryLine(text: string): boolean {
  if (LEADING_DATE_REGEX.test(text)) return false;
  return (
    /^(?:closing\s+balance|ending\s+balance|opening\s+balance|beginning\s+balance|statement\s+summary|account\s+summary|total\s+debits?|total\s+credits?|wallet\s+account|savings\s+account|account\s+statement|transaction\s+history)\b/i.test(
      text
    )
  );
}

type StatementSectionKind = 'primary' | 'owealth' | 'secondary';

interface GroupedLogicalRow {
  pageNum: number;
  primaryLine: StructuredPdfLine;
  continuationLines: StructuredPdfLine[];
  leadingDateRaw: string;
  sectionIndex: number;
  sectionKind: StatementSectionKind;
  sectionHeader: DetectedPdfTableHeader;
}

/**
 * Group table body lines into logical transaction records, merging wrapped narrations
 * and multi-line cells cleanly while detecting section boundaries (such as OPay's
 * secondary OWealth account table) and re-anchoring column geometry whenever a new table starts.
 */
function groupLogicalStatementRows(
  doc: StructuredPdfDocument,
  header: DetectedPdfTableHeader,
  repeatedBoilerplateSet: Set<string>
): GroupedLogicalRow[] {
  const rows: GroupedLogicalRow[] = [];
  let activeRow: GroupedLogicalRow | null = null;
  let reachedTable = false;
  let currentSectionIndex = 0;
  let currentSectionKind: StatementSectionKind = 'primary';
  let currentHeader: DetectedPdfTableHeader = header;
  let sawPostTableSummaryBlock = false;

  for (const page of doc.pages) {
    for (let lIdx = 0; lIdx < page.lines.length; lIdx++) {
      const line = page.lines[lIdx];
      const text = line.text.trim();
      if (!text) continue;

      if (!reachedTable) {
        if (page.pageNum === header.pageNum && lIdx === header.endLineIndexOnPage) {
          reachedTable = true;
        }
        continue;
      }

      const lowerKey = text.toLowerCase().replace(/\s+/g, ' ').trim();

      // Detect explicit OWealth sub-account section start (must NOT bleed into primary Wallet table)
      if (rows.length > 0 && isOwealthSectionHeading(text)) {
        if (currentSectionKind !== 'owealth') {
          currentSectionIndex++;
          currentSectionKind = 'owealth';
        }
        activeRow = null;
        sawPostTableSummaryBlock = true;
        continue;
      }

      // Detect repeated page header OR a brand-new section table header (1-line or 2-line)
      const detectedHeader = detectPdfTableHeaderOnPageAt(page, lIdx);
      if (detectedHeader) {
        const layoutChanged = !areTableHeadersLayoutCompatible(currentHeader, detectedHeader);
        if (rows.length > 0 && (sawPostTableSummaryBlock || layoutChanged)) {
          if (currentSectionKind === 'primary') {
            currentSectionIndex++;
            currentSectionKind = 'secondary';
          }
          currentHeader = detectedHeader;
          sawPostTableSummaryBlock = false;
        }
        activeRow = null;
        lIdx = detectedHeader.endLineIndexOnPage;
        continue;
      }

      // Skip single-line remnants of the active wrapped table header
      const activeHeaderKey = currentHeader.rawText.toLowerCase().replace(/\s+/g, ' ').trim();
      if (lowerKey === activeHeaderKey || currentHeader.headerLineKeys.has(lowerKey)) {
        continue;
      }

      // Skip page footers, disclaimers, and repeated page-level boilerplate
      if (isPageFooterOrBoilerplateLine(text, repeatedBoilerplateSet)) {
        continue;
      }

      // Stop active continuation and mark summary boundary when an inter-section summary/balance card appears
      if (isPostTableSectionSummaryLine(text)) {
        activeRow = null;
        if (rows.length > 0) {
          sawPostTableSummaryBlock = true;
        }
        continue;
      }

      const dateMatch = LEADING_DATE_REGEX.exec(text);
      if (dateMatch) {
        const leadingDateRaw = dateMatch[0].trim();
        activeRow = {
          pageNum: page.pageNum,
          primaryLine: line,
          continuationLines: [],
          leadingDateRaw,
          sectionIndex: currentSectionIndex,
          sectionKind: currentSectionKind,
          sectionHeader: currentHeader
        };
        rows.push(activeRow);
      } else if (activeRow) {
        // Guard against stray page header metadata at the very top of a new page before repeated header
        if (
          line.pageNum !== activeRow.primaryLine.pageNum &&
          /^(?:account\s+(?:name|number|type|statement)|statement\s+period|period\s*:|currency\s*:|wallet\s+account|opay\s+digital)/i.test(
            text
          )
        ) {
          continue;
        }
        activeRow.continuationLines.push(line);
      }
    }
  }

  return rows;
}

interface ParsedRowIntermediate {
  rawDateStr: string;
  narration: string;
  amount: number | null;
  type: TransactionType | null;
  runningBalance: number | null;
  transactionRef?: string;
  sessionId?: string;
  currency?: string | null;
  isMirrorOrSummary: boolean;
  balanceSanityFailed: boolean;
  /** True when direction still needs running-balance delta resolution */
  needsBalanceDirection: boolean;
  rawRowText: string;
}

function resolveSpanRole(span: StructuredPdfSpan, anchors: HeaderColumnAnchor[]): ColumnRole {
  const sorted = [...anchors].sort((a, b) => a.xStart - b.xStart);
  const spanCenter = span.x + (span.width > 0 ? span.width / 2 : 0);

  // Use midpoint boundaries between adjacent header anchors for left-aligned columns,
  // and nearest-center for right-aligned numeric columns (debit/credit/amount/balance).
  let bestIdx = 0;
  for (let i = 0; i < sorted.length; i++) {
    const col = sorted[i];
    const nextCol = sorted[i + 1];
    const isNumericCol =
      col.role === 'debit' || col.role === 'credit' || col.role === 'amount' || col.role === 'balance';
    const nextIsNumeric =
      nextCol &&
      (nextCol.role === 'debit' ||
        nextCol.role === 'credit' ||
        nextCol.role === 'amount' ||
        nextCol.role === 'balance');

    if (!nextCol) {
      bestIdx = i;
      break;
    }

    const boundary =
      isNumericCol || nextIsNumeric
        ? (col.xCenter + nextCol.xCenter) / 2
        : nextCol.xStart - 6;

    const probeX = isNumericCol || nextIsNumeric ? spanCenter : span.x;
    if (probeX < boundary) {
      bestIdx = i;
      break;
    }
    bestIdx = i + 1;
  }

  return sorted[Math.min(bestIdx, sorted.length - 1)].role;
}

const KNOWN_CHANNELS = new Set([
  'mobile',
  'web',
  'pos',
  'atm',
  'e-channel',
  'echannel',
  'app',
  'ussd',
  'system',
  'api',
  'nip',
  'card',
  'branch',
  'bank',
  'transfer',
  'online',
  'mobile app',
  'web portal',
  'wallet',
  'owealth',
  'qr',
  'merchant'
]);

function stripTrailingChannelAndRef(tokens: string[]): {
  remaining: string[];
  transactionRef?: string;
} {
  const work = [...tokens];
  let transactionRef: string | undefined;

  // Pop trailing transaction reference token (typically alphanumeric/numeric ID >= 8 chars, no decimal money pattern)
  if (work.length >= 2) {
    const last = work[work.length - 1];
    if (
      !isMoneyLikeToken(last) &&
      !PLACEHOLDER_TOKEN_SET.has(last.toLowerCase()) &&
      /^[A-Za-z0-9/_-]{8,64}$/.test(last) &&
      /\d{4,}/.test(last) &&
      !KNOWN_CHANNELS.has(last.toLowerCase())
    ) {
      transactionRef = work.pop();
    }
  }

  // Pop trailing channel word(s) like "E-Channel", "Mobile", "POS", "Mobile App"
  if (work.length >= 2) {
    const lastTwo = `${work[work.length - 2]} ${work[work.length - 1]}`.toLowerCase();
    const lastOne = work[work.length - 1].toLowerCase();
    if (KNOWN_CHANNELS.has(lastTwo)) {
      work.pop();
      work.pop();
    } else if (KNOWN_CHANNELS.has(lastOne)) {
      work.pop();
    }
  }

  return { remaining: work, transactionRef };
}

function parsePipeDelimitedRow(
  row: GroupedLogicalRow,
  header: DetectedPdfTableHeader
): ParsedRowIntermediate {
  const primaryCells = row.primaryLine.text.split('|').map((c) => c.trim());
  const contTexts = row.continuationLines.map((l) => l.text.trim()).filter(Boolean);

  // Merge wrapped continuation lines intelligently
  let extraTime = '';
  const extraNarrParts: string[] = [];
  let extraRef = '';

  for (const cont of contTexts) {
    if (cont.includes('|')) {
      const cCells = cont.split('|').map((c) => c.trim());
      for (let i = 0; i < Math.min(cCells.length, primaryCells.length); i++) {
        if (cCells[i]) {
          primaryCells[i] = `${primaryCells[i]} ${cCells[i]}`.trim();
        }
      }
      continue;
    }
    const timeMatch = STANDALONE_TIME_REGEX.exec(cont);
    if (timeMatch && !/\d{1,2}:\d{2}/.test(primaryCells[0] || '')) {
      extraTime = timeMatch[1];
      if (timeMatch[2]) extraNarrParts.push(timeMatch[2].trim());
    } else if (/^[A-Za-z0-9]{6,32}$/.test(cont) && /\d{4,}/.test(cont) && !/\s/.test(cont)) {
      extraRef += cont;
    } else {
      extraNarrParts.push(cont);
    }
  }

  const colIdx = (role: ColumnRole) => header.pipeColumns.indexOf(role);
  const dateIdx = colIdx('date') !== -1 ? colIdx('date') : 0;
  const descIdx = colIdx('description');
  const debitIdx = colIdx('debit');
  const creditIdx = colIdx('credit');
  const amtIdx = colIdx('amount');
  const typeIdx = colIdx('type');
  const balIdx = colIdx('balance');
  const refIdx = colIdx('reference');

  const rawDateStr = extraTime ? `${primaryCells[dateIdx] || ''} ${extraTime}`.trim() : (primaryCells[dateIdx] || '');
  const baseNarr = descIdx !== -1 ? primaryCells[descIdx] || '' : '';
  const narration = [baseNarr, ...extraNarrParts].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

  const rawRowText = [row.primaryLine.text, ...contTexts].join(' ');
  const isMirrorOrSummary = isNonTransactionStatementRow(narration, rawRowText);

  const runningBalanceCell = balIdx !== -1 ? primaryCells[balIdx] : undefined;
  const parsedBalance = runningBalanceCell ? parseMonetaryAmount(runningBalanceCell) : null;
  const runningBalance = parsedBalance ? parsedBalance.value : null;

  let amount: number | null = null;
  let type: TransactionType | null = null;
  let currency: string | null = null;
  let needsBalanceDirection = false;

  if (debitIdx !== -1 || creditIdx !== -1) {
    const debitParsed = debitIdx !== -1 ? parseMonetaryAmount(primaryCells[debitIdx]) : null;
    const creditParsed = creditIdx !== -1 ? parseMonetaryAmount(primaryCells[creditIdx]) : null;
    if (creditParsed && creditParsed.value > 0 && (!debitParsed || debitParsed.value === 0)) {
      amount = creditParsed.value;
      type = 'CREDIT';
      currency = creditParsed.currency;
    } else if (debitParsed && debitParsed.value > 0 && (!creditParsed || creditParsed.value === 0)) {
      amount = debitParsed.value;
      type = 'DEBIT';
      currency = debitParsed.currency;
    }
  } else if (amtIdx !== -1) {
    const amtParsed = parseMonetaryAmount(primaryCells[amtIdx]);
    if (amtParsed && amtParsed.value > 0) {
      amount = amtParsed.value;
      currency = amtParsed.currency;
      const explicitFromType = typeIdx !== -1 ? parseExplicitDirection(primaryCells[typeIdx]) : null;
      type = explicitFromType ?? amtParsed.explicitType;
      if (!type) {
        needsBalanceDirection = true;
      }
    }
  }

  let transactionRef = refIdx !== -1 && primaryCells[refIdx] ? primaryCells[refIdx].trim() : undefined;
  if (extraRef && transactionRef && !transactionRef.includes(extraRef)) {
    transactionRef = `${transactionRef}${extraRef}`;
  }
  const inlineIds = extractIdentifiersFromText(narration);

  return {
    rawDateStr,
    narration,
    amount,
    type,
    runningBalance,
    transactionRef: transactionRef || inlineIds.transactionRef || undefined,
    sessionId: inlineIds.sessionId || undefined,
    currency,
    isMirrorOrSummary,
    balanceSanityFailed: header.hasBalanceColumn && amount !== null && runningBalance === null && balIdx !== -1 && Boolean(runningBalanceCell && runningBalanceCell.trim()),
    needsBalanceDirection,
    rawRowText
  };
}

function parsePositionedSpansRow(
  row: GroupedLogicalRow,
  header: DetectedPdfTableHeader
): ParsedRowIntermediate {
  const buckets = new Map<ColumnRole, string[]>();
  const pushToBucket = (role: ColumnRole, text: string) => {
    const arr = buckets.get(role) ?? [];
    arr.push(text);
    buckets.set(role, arr);
  };

  const allLines = [row.primaryLine, ...row.continuationLines];
  for (const line of allLines) {
    for (const span of line.spans) {
      const role = resolveSpanRole(span, header.anchors);
      pushToBucket(role, span.str);
    }
  }

  const getBucketText = (role: ColumnRole) => (buckets.get(role) ?? []).join(' ').replace(/\s+/g, ' ').trim();

  const rawDateStr = getBucketText('date') || row.leadingDateRaw;
  const narration = getBucketText('description');
  const rawRowText = allLines.map((l) => l.text).join(' ');
  const isMirrorOrSummary = isNonTransactionStatementRow(narration, rawRowText);

  const balText = getBucketText('balance');
  const parsedBal = balText ? parseMonetaryAmount(balText) : null;
  const runningBalance = parsedBal ? parsedBal.value : null;

  let amount: number | null = null;
  let type: TransactionType | null = null;
  let currency: string | null = null;
  let needsBalanceDirection = false;

  if (header.hasSeparateDebitCredit) {
    const debitParsed = parseMonetaryAmount(getBucketText('debit'));
    const creditParsed = parseMonetaryAmount(getBucketText('credit'));
    if (creditParsed && creditParsed.value > 0 && (!debitParsed || debitParsed.value === 0)) {
      amount = creditParsed.value;
      type = 'CREDIT';
      currency = creditParsed.currency;
    } else if (debitParsed && debitParsed.value > 0 && (!creditParsed || creditParsed.value === 0)) {
      amount = debitParsed.value;
      type = 'DEBIT';
      currency = debitParsed.currency;
    }
  } else {
    const amtText = getBucketText('amount');
    const amtParsed = parseMonetaryAmount(amtText);
    if (amtParsed && amtParsed.value > 0) {
      amount = amtParsed.value;
      currency = amtParsed.currency;
      const typeColDir = parseExplicitDirection(getBucketText('type'));
      type = typeColDir ?? amtParsed.explicitType;
      if (!type) {
        needsBalanceDirection = true;
      }
    }
  }

  const refRaw = (buckets.get('reference') ?? []).join('').replace(/\s+/g, '').trim();
  const inlineIds = extractIdentifiersFromText(narration);

  return {
    rawDateStr,
    narration,
    amount,
    type,
    runningBalance,
    transactionRef: refRaw || inlineIds.transactionRef || undefined,
    sessionId: inlineIds.sessionId || undefined,
    currency,
    isMirrorOrSummary,
    balanceSanityFailed: header.hasBalanceColumn && amount !== null && runningBalance === null,
    needsBalanceDirection,
    rawRowText
  };
}

function parseSpaceSeparatedRow(
  row: GroupedLogicalRow,
  header: DetectedPdfTableHeader
): ParsedRowIntermediate {
  const primaryText = row.primaryLine.text.trim();
  const contTexts = row.continuationLines.map((l) => l.text.trim()).filter(Boolean);
  const rawRowText = [primaryText, ...contTexts].join(' ');

  let rawDateStr = row.leadingDateRaw;
  let rest = primaryText.slice(row.leadingDateRaw.length).trim();

  // Optional Value Date immediately following Trans. Time
  if (header.hasValueDateColumn) {
    const valDateMatch = LEADING_DATE_REGEX.exec(rest);
    if (valDateMatch) {
      rest = rest.slice(valDateMatch[0].length).trim();
    }
  }

  // Merge wrapped continuation lines (handling wrapped time like "14:22:10" and wrapped narration/ref)
  const extraNarrParts: string[] = [];
  let extraRef: string | undefined;
  let extraMoneyLine: string | undefined;

  for (const cont of contTexts) {
    const timeMatch = STANDALONE_TIME_REGEX.exec(cont);
    if (timeMatch && !/\d{1,2}:\d{2}/.test(rawDateStr)) {
      rawDateStr = `${rawDateStr} ${timeMatch[1]}`.trim();
      if (timeMatch[2]) extraNarrParts.push(timeMatch[2].trim());
      continue;
    }
    // Check if the monetary columns sat on a wrapped continuation line
    const contTokens = cont.split(/\s+/);
    const moneyCountInCont = contTokens.filter((tok) => isMoneyLikeToken(tok)).length;
    if (moneyCountInCont >= 1 && !extraMoneyLine && !rest.split(/\s+/).some((tok) => isMoneyLikeToken(tok))) {
      extraMoneyLine = cont;
      continue;
    }
    if (/^[A-Za-z0-9]{8,40}$/.test(cont) && /\d{4,}/.test(cont) && !/\s/.test(cont)) {
      extraRef = extraRef ? `${extraRef}${cont}` : cont;
    } else {
      extraNarrParts.push(cont);
    }
  }

  const combinedTail = extraMoneyLine ? `${rest} ${extraMoneyLine}`.trim() : rest;
  const rawTokens = combinedTail.split(/\s+/).filter(Boolean);
  const { remaining, transactionRef: poppedRef } = stripTrailingChannelAndRef(rawTokens);

  let amount: number | null = null;
  let type: TransactionType | null = null;
  let runningBalance: number | null = null;
  let currency: string | null = null;
  let needsBalanceDirection = false;
  let balanceSanityFailed = false;
  let narrationEndIdx = remaining.length;

  // Locate trailing monetary / placeholder tokens from right to left
  // Pattern 1: Balance + (Debit/Credit placeholders or single Amount)
  if (header.hasBalanceColumn && remaining.length >= 2) {
    const lastIdx = remaining.length - 1;
    const lastTok = remaining[lastIdx];

    if (isMoneyLikeToken(lastTok)) {
      const balParsed = parseMonetaryAmount(lastTok);
      if (balParsed) {
        runningBalance = balParsed.value;
        narrationEndIdx = lastIdx;

        // Check for optional DR/CR token right before balance or right after amount
        let cursor = lastIdx - 1;
        let explicitTypeToken: TransactionType | null = null;
        if (cursor >= 0 && /^(?:DR|CR|DEBIT|CREDIT)$/i.test(remaining[cursor])) {
          explicitTypeToken = parseExplicitDirection(remaining[cursor]);
          cursor--;
        }

        if (header.hasSeparateDebitCredit && cursor >= 1) {
          const creditCand = remaining[cursor];
          const debitCand = remaining[cursor - 1];
          const creditIsPlaceholder = PLACEHOLDER_TOKEN_SET.has(creditCand.toLowerCase());
          const debitIsPlaceholder = PLACEHOLDER_TOKEN_SET.has(debitCand.toLowerCase());
          const creditIsMoney = isMoneyLikeToken(creditCand);
          const debitIsMoney = isMoneyLikeToken(debitCand);

          if (debitIsMoney && creditIsPlaceholder) {
            const p = parseMonetaryAmount(debitCand);
            if (p && p.value > 0) {
              amount = p.value;
              type = 'DEBIT';
              currency = p.currency;
              narrationEndIdx = cursor - 1;
            }
          } else if (debitIsPlaceholder && creditIsMoney) {
            const p = parseMonetaryAmount(creditCand);
            if (p && p.value > 0) {
              amount = p.value;
              type = 'CREDIT';
              currency = p.currency;
              narrationEndIdx = cursor - 1;
            }
          } else if (debitIsMoney && creditIsMoney) {
            const d = parseMonetaryAmount(debitCand);
            const c = parseMonetaryAmount(creditCand);
            if (d && d.value > 0 && (!c || c.value === 0)) {
              amount = d.value;
              type = 'DEBIT';
              currency = d.currency;
              narrationEndIdx = cursor - 1;
            } else if (c && c.value > 0 && (!d || d.value === 0)) {
              amount = c.value;
              type = 'CREDIT';
              currency = c.currency;
              narrationEndIdx = cursor - 1;
            }
          } else if (creditIsMoney && !debitIsMoney && !debitIsPlaceholder) {
            // Single visible monetary column (blank empty Debit or Credit cell with no spans)
            const p = parseMonetaryAmount(creditCand);
            if (p && p.value > 0) {
              amount = p.value;
              currency = p.currency;
              type = explicitTypeToken ?? p.explicitType;
              if (!type) needsBalanceDirection = true;
              narrationEndIdx = cursor;
            }
          }
        } else if (cursor >= 0 && isMoneyLikeToken(remaining[cursor])) {
          const amtParsed = parseMonetaryAmount(remaining[cursor]);
          if (amtParsed && amtParsed.value > 0) {
            amount = amtParsed.value;
            currency = amtParsed.currency;
            type = explicitTypeToken ?? amtParsed.explicitType;
            if (!type) needsBalanceDirection = true;
            narrationEndIdx = cursor;
          }
        }
      }
    } else {
      balanceSanityFailed = true;
    }
  } else if (!header.hasBalanceColumn && remaining.length >= 1) {
    // No balance column: parse trailing debit/credit or signed amount directly
    let cursor = remaining.length - 1;
    let explicitTypeToken: TransactionType | null = null;
    if (cursor >= 0 && /^(?:DR|CR|DEBIT|CREDIT)$/i.test(remaining[cursor])) {
      explicitTypeToken = parseExplicitDirection(remaining[cursor]);
      cursor--;
    }
    if (header.hasSeparateDebitCredit && cursor >= 1) {
      const creditCand = remaining[cursor];
      const debitCand = remaining[cursor - 1];
      if (isMoneyLikeToken(debitCand) && PLACEHOLDER_TOKEN_SET.has(creditCand.toLowerCase())) {
        const p = parseMonetaryAmount(debitCand);
        if (p && p.value > 0) {
          amount = p.value;
          type = 'DEBIT';
          currency = p.currency;
          narrationEndIdx = cursor - 1;
        }
      } else if (PLACEHOLDER_TOKEN_SET.has(debitCand.toLowerCase()) && isMoneyLikeToken(creditCand)) {
        const p = parseMonetaryAmount(creditCand);
        if (p && p.value > 0) {
          amount = p.value;
          type = 'CREDIT';
          currency = p.currency;
          narrationEndIdx = cursor - 1;
        }
      }
    } else if (cursor >= 0 && isMoneyLikeToken(remaining[cursor])) {
      const p = parseMonetaryAmount(remaining[cursor]);
      if (p && p.value > 0) {
        amount = p.value;
        currency = p.currency;
        type = explicitTypeToken ?? p.explicitType;
        if (!type) needsBalanceDirection = true;
        narrationEndIdx = cursor;
      }
    }
  }

  // Strip stray trailing currency prefix left before the parsed amount (e.g. "NGN" or "₦")
  while (
    narrationEndIdx > 0 &&
    /^(?:NGN|USD|GBP|EUR|CAD|AUD|GHS|KES|ZAR|₦|\$|£|€)$/i.test(remaining[narrationEndIdx - 1])
  ) {
    narrationEndIdx--;
  }

  const primaryNarration = remaining.slice(0, narrationEndIdx).join(' ').trim();
  const narration = [primaryNarration, ...extraNarrParts].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const isMirrorOrSummary = isNonTransactionStatementRow(narration, rawRowText);

  const inlineIds = extractIdentifiersFromText(narration);
  let transactionRef = poppedRef || extraRef || inlineIds.transactionRef || undefined;
  if (poppedRef && extraRef && !poppedRef.includes(extraRef)) {
    transactionRef = `${poppedRef}${extraRef}`;
  }

  return {
    rawDateStr,
    narration,
    amount,
    type,
    runningBalance,
    transactionRef,
    sessionId: inlineIds.sessionId || undefined,
    currency,
    isMirrorOrSummary,
    balanceSanityFailed: balanceSanityFailed || (header.hasBalanceColumn && amount !== null && runningBalance === null),
    needsBalanceDirection,
    rawRowText
  };
}

/**
 * Resolve any rows whose direction is blank-column unsigned by inspecting running balance
 * transitions across the statement (auto-detecting chronological vs reverse-chronological order).
 */
function resolveDirectionsFromRunningBalances(
  rows: ParsedRowIntermediate[],
  openingBalance?: number
): void {
  const needsAny = rows.some((r) => r.needsBalanceDirection && r.amount !== null);
  if (!needsAny) return;

  // Detect ascending (chronological: prevBal +/- curAmt = curBal) vs descending (newest-first: nextBal +/- curAmt = curBal)
  let ascMatches = 0;
  let descMatches = 0;
  const tol = 0.03;

  for (let i = 0; i < rows.length; i++) {
    const cur = rows[i];
    if (cur.amount === null || cur.runningBalance === null) continue;

    const prevBal = i > 0 ? rows[i - 1].runningBalance : openingBalance ?? null;
    if (prevBal !== null) {
      if (
        Math.abs(prevBal - cur.amount - cur.runningBalance) <= tol ||
        Math.abs(prevBal + cur.amount - cur.runningBalance) <= tol
      ) {
        ascMatches++;
      }
    }

    const nextBal = i + 1 < rows.length ? rows[i + 1].runningBalance : openingBalance ?? null;
    if (nextBal !== null) {
      if (
        Math.abs(nextBal - cur.amount - cur.runningBalance) <= tol ||
        Math.abs(nextBal + cur.amount - cur.runningBalance) <= tol
      ) {
        descMatches++;
      }
    }
  }

  const isDescending = descMatches > ascMatches;

  for (let i = 0; i < rows.length; i++) {
    const cur = rows[i];
    if (!cur.needsBalanceDirection || cur.amount === null || cur.runningBalance === null) continue;

    const referenceBal = isDescending
      ? i + 1 < rows.length
        ? rows[i + 1].runningBalance
        : openingBalance ?? null
      : i > 0
        ? rows[i - 1].runningBalance
        : openingBalance ?? null;

    if (referenceBal === null) continue;

    const matchesDebit = Math.abs(referenceBal - cur.amount - cur.runningBalance) <= tol;
    const matchesCredit = Math.abs(referenceBal + cur.amount - cur.runningBalance) <= tol;

    if (matchesDebit && !matchesCredit) {
      cur.type = 'DEBIT';
      cur.needsBalanceDirection = false;
    } else if (matchesCredit && !matchesDebit) {
      cur.type = 'CREDIT';
      cur.needsBalanceDirection = false;
    }
  }
}

function isOwealthInterestRow(narration: string, type: TransactionType | null): boolean {
  if (type !== 'CREDIT') return false;
  const lower = (narration || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return /\b(?:owealth\s+)?interest\b/.test(lower) || /\bdaily\s+yield\b/.test(lower);
}

function isPurelyNumericNarration(narration: string): boolean {
  const cleaned = (narration || '').trim();
  if (!cleaned) return true;
  return /^[₦$£€₵+\-−,\.\s\d]+$/.test(cleaned);
}

function getLocalDayKey(timestamp: number | null): string | null {
  if (timestamp === null || !Number.isFinite(timestamp)) return null;
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function executeTableAdapter(
  adapterId: string,
  doc: StructuredPdfDocument,
  fileName: string,
  headerText: string,
  forcedBankName?: string
): StructuredPdfAdapterAttempt {
  const bankName = forcedBankName || identifyStatementProvider(fileName, headerText);
  const isOpay = adapterId === 'opay' || bankName.toLowerCase() === 'opay';
  const currency = detectCurrencyFromText(headerText);
  const header = detectPdfTableHeader(doc);

  if (!header) {
    return {
      matched: false,
      adapterId,
      bankName,
      currency,
      candidates: [],
      candidateRowCount: 0,
      unparsedRowCount: 0,
      missingTimestampCount: 0,
      ambiguousDirectionCount: 0,
      balanceSanityFailures: 0,
      reason: 'no_structured_table_header'
    };
  }

  const repeatedBoilerplate = buildRepeatedBoilerplateSet(doc);
  const groupedRows = groupLogicalStatementRows(doc, header, repeatedBoilerplate);
  if (groupedRows.length === 0) {
    return {
      matched: false,
      adapterId,
      bankName,
      currency,
      candidates: [],
      candidateRowCount: 0,
      unparsedRowCount: 0,
      missingTimestampCount: 0,
      ambiguousDirectionCount: 0,
      balanceSanityFailures: 0,
      reason: 'no_dated_transaction_rows'
    };
  }

  const balances = extractBalancesWithStackedSupport(doc, isOpay);
  let openingBalance = balances.openingBalance;
  let closingBalance = balances.closingBalance;
  const accountIdentifier = extractHeaderAccountIdentifier(headerText, fileName);

  // Evaluate positioned-span usability per section header so Section 2 uses its own geometry
  const positionedSpansUsableBySection = new Map<number, boolean>();
  const rowsBySection = new Map<number, GroupedLogicalRow[]>();
  for (const row of groupedRows) {
    const arr = rowsBySection.get(row.sectionIndex) ?? [];
    arr.push(row);
    rowsBySection.set(row.sectionIndex, arr);
  }
  for (const [secIdx, secRows] of rowsBySection.entries()) {
    const secHeader = secRows[0].sectionHeader;
    const usable =
      !secHeader.isPipeDelimited &&
      secHeader.anchors.length >= 4 &&
      secRows.slice(0, 5).some((r) => r.primaryLine.spans.length >= 4);
    positionedSpansUsableBySection.set(secIdx, usable);
  }

  interface SectionedIntermediate extends ParsedRowIntermediate {
    sectionIndex: number;
    sectionKind: StatementSectionKind;
    sectionHeader: DetectedPdfTableHeader;
  }

  const intermediates: SectionedIntermediate[] = groupedRows.map((row) => {
    const secHeader = row.sectionHeader;
    const hasUsablePositionedSpans = positionedSpansUsableBySection.get(row.sectionIndex) ?? false;

    let parsed: ParsedRowIntermediate;
    if (secHeader.isPipeDelimited && row.primaryLine.text.includes('|')) {
      parsed = parsePipeDelimitedRow(row, secHeader);
    } else if (hasUsablePositionedSpans && row.primaryLine.spans.length >= 3) {
      const spanParsed = parsePositionedSpansRow(row, secHeader);
      parsed =
        spanParsed.amount !== null || spanParsed.isMirrorOrSummary
          ? spanParsed
          : parseSpaceSeparatedRow(row, secHeader);
    } else {
      parsed = parseSpaceSeparatedRow(row, secHeader);
    }

    return {
      ...parsed,
      sectionIndex: row.sectionIndex,
      sectionKind: row.sectionKind,
      sectionHeader: secHeader
    };
  });

  // Capture Opening / Closing balances from B/F or C/F table rows in primary section if not already in header
  for (const row of intermediates) {
    if (row.sectionKind !== 'primary') continue;
    const lowerNarr = row.narration.toLowerCase();
    if (
      openingBalance === undefined &&
      row.runningBalance !== null &&
      /(?:opening\s+bal|balance\s+brought\s+forward|\bb\/f\b|beginning\s+bal)/.test(lowerNarr)
    ) {
      openingBalance = row.runningBalance;
    }
    if (
      closingBalance === undefined &&
      row.runningBalance !== null &&
      /(?:closing\s+bal|balance\s+carried\s+forward|\bc\/f\b|ending\s+bal)/.test(lowerNarr)
    ) {
      closingBalance = row.runningBalance;
    }
  }

  // Resolve unsigned directions independently per section so running balances never bleed across tables
  const intermediatesBySection = new Map<number, SectionedIntermediate[]>();
  for (const row of intermediates) {
    const arr = intermediatesBySection.get(row.sectionIndex) ?? [];
    arr.push(row);
    intermediatesBySection.set(row.sectionIndex, arr);
  }
  for (const [secIdx, secRows] of intermediatesBySection.entries()) {
    resolveDirectionsFromRunningBalances(secRows, secIdx === 0 ? openingBalance : undefined);
  }

  const datePreference = detectDateColumnPreference(intermediates.map((r) => r.rawDateStr));

  // Build primary signature index for classifying unlabeled OPay secondary sections (e.g. image-only OWealth banner)
  const primaryDayAmountDirKeys = new Set<string>();
  const primaryInterestKeys = new Set<string>();
  for (const row of intermediates) {
    if (row.sectionKind !== 'primary' || row.isMirrorOrSummary || !row.amount || !row.type) continue;
    const ts = normalizeStatementDate(row.rawDateStr, datePreference);
    const dayKey = getLocalDayKey(ts);
    const kobo = Math.round(row.amount * 100);
    if (dayKey) {
      primaryDayAmountDirKeys.add(`${dayKey}|${row.type}|${kobo}`);
      if (isOwealthInterestRow(row.narration, row.type)) {
        primaryInterestKeys.add(`${dayKey}|${kobo}`);
      }
    }
  }

  // Classify each secondary section (sectionIndex > 0)
  const classifiedSecondaryKind = new Map<number, 'owealth' | 'unclassified'>();
  let unclassifiedSecondarySectionCount = 0;

  for (const [secIdx, secRows] of intermediatesBySection.entries()) {
    if (secIdx === 0) continue;
    if (secRows[0].sectionKind === 'owealth') {
      classifiedSecondaryKind.set(secIdx, 'owealth');
      continue;
    }

    if (isOpay) {
      let validCount = 0;
      let mirrorLikeCount = 0;
      for (const r of secRows) {
        if (r.isMirrorOrSummary) {
          mirrorLikeCount++;
          validCount++;
          continue;
        }
        if (r.amount === null || !r.type) continue;
        validCount++;
        const norm = normalizeNarration(r.narration);
        const ts = normalizeStatementDate(r.rawDateStr, datePreference);
        const dayKey = getLocalDayKey(ts);
        const kobo = Math.round(r.amount * 100);
        const matchesPrimary = dayKey !== null && primaryDayAmountDirKeys.has(`${dayKey}|${r.type}|${kobo}`);
        const isGenericOrOwealth = !isMeaningfulNarration(norm) || /\bowealth\b/i.test(r.narration);
        if (matchesPrimary || isGenericOrOwealth) {
          mirrorLikeCount++;
        }
      }

      if (validCount > 0 && mirrorLikeCount / validCount >= 0.5) {
        classifiedSecondaryKind.set(secIdx, 'owealth');
      } else {
        classifiedSecondaryKind.set(secIdx, 'unclassified');
        unclassifiedSecondarySectionCount++;
      }
    } else {
      classifiedSecondaryKind.set(secIdx, 'unclassified');
      unclassifiedSecondarySectionCount++;
    }
  }

  const rawCandidates: RawNormalizedCandidate[] = [];
  let candidateRowCount = 0;
  let unparsedRowCount = 0;
  let missingTimestampCount = 0;
  let ambiguousDirectionCount = 0;
  let balanceSanityFailures = 0;

  for (const row of intermediates) {
    if (row.isMirrorOrSummary) {
      continue;
    }

    // OPay OWealth sub-ledger section: exclude Wallet-mirroring rows while preserving unique OWealth Interest credits
    if (row.sectionIndex > 0 && classifiedSecondaryKind.get(row.sectionIndex) === 'owealth') {
      if (!isOwealthInterestRow(row.narration, row.type)) {
        continue;
      }
      const interestTs = normalizeStatementDate(row.rawDateStr, datePreference);
      const interestDay = getLocalDayKey(interestTs);
      const interestKobo = row.amount !== null ? Math.round(row.amount * 100) : 0;
      if (interestDay && interestKobo > 0 && primaryInterestKeys.has(`${interestDay}|${interestKobo}`)) {
        continue;
      }
      if (interestDay && interestKobo > 0) {
        primaryInterestKeys.add(`${interestDay}|${interestKobo}`);
      }
    }

    candidateRowCount++;

    if (row.balanceSanityFailed) {
      balanceSanityFailures++;
    }

    if (row.amount === null || row.amount <= 0) {
      unparsedRowCount++;
      continue;
    }

    const ts = normalizeStatementDate(row.rawDateStr, datePreference);
    if (ts === null) {
      missingTimestampCount++;
    }

    if (!row.type || row.needsBalanceDirection) {
      ambiguousDirectionCount++;
      continue;
    }

    const cleanedNarration = preserveStatementNarration(row.narration);
    if (!cleanedNarration) {
      unparsedRowCount++;
      continue;
    }

    rawCandidates.push({
      amount: row.amount,
      type: row.type,
      narration: cleanedNarration,
      timestamp: ts,
      bankName,
      transactionRef: row.transactionRef,
      sessionId: row.sessionId,
      accountIdentifier,
      currency: row.currency
    });
  }

  // Defense-in-depth 1-to-1 OPay mirror pruning (catches any unlabeled inline generic "Transaction" mirrors)
  const { candidates } = isOpay
    ? pruneOpayDuplicateMirrorCandidates(rawCandidates, bankName)
    : { candidates: rawCandidates };

  let genericNarrationCount = 0;
  let literalTransactionNarrationCount = 0;
  let numericOnlyNarrationCount = 0;

  for (const cand of candidates) {
    const norm = normalizeNarration(cand.narration);
    if (!isMeaningfulNarration(norm)) {
      genericNarrationCount++;
    }
    if (norm === 'transaction') {
      literalTransactionNarrationCount++;
    }
    if (isPurelyNumericNarration(cand.narration)) {
      numericOnlyNarrationCount++;
    }
  }

  return {
    matched: true,
    adapterId,
    bankName,
    currency,
    accountIdentifier,
    openingBalance,
    closingBalance,
    candidates,
    candidateRowCount,
    unparsedRowCount,
    missingTimestampCount,
    ambiguousDirectionCount,
    balanceSanityFailures,
    genericNarrationCount,
    literalTransactionNarrationCount,
    numericOnlyNarrationCount,
    unclassifiedSecondarySectionCount
  };
}

// ---------------------------------------------------------------------------
// Registered Bank Adapters (extensible architecture — OPay first, then generic tabular)
// ---------------------------------------------------------------------------

export const opayStructuredPdfAdapter: StructuredPdfBankAdapter = {
  id: 'opay',
  name: 'OPay Structured PDF Adapter',
  matches: (doc, fileName, headerText) => {
    const provider = identifyStatementProvider(fileName, headerText);
    if (provider === 'OPay') return true;
    const sample = `${headerText}\n${doc.fullText.slice(0, 2500)}`.toLowerCase();
    return (
      sample.includes('opay digital') ||
      sample.includes('owealth') ||
      (sample.includes('trans. time') && sample.includes('balance after') && sample.includes('channel'))
    );
  },
  parse: (doc, fileName, headerText) =>
    executeTableAdapter('opay', doc, fileName, headerText, 'OPay')
};

export const genericTabularPdfAdapter: StructuredPdfBankAdapter = {
  id: 'generic_tabular',
  name: 'Generic Tabular Bank PDF Adapter',
  matches: (doc) => detectPdfTableHeader(doc) !== null,
  parse: (doc, fileName, headerText) =>
    executeTableAdapter('generic_tabular', doc, fileName, headerText)
};

export const STRUCTURED_PDF_ADAPTERS: StructuredPdfBankAdapter[] = [
  opayStructuredPdfAdapter,
  genericTabularPdfAdapter
];

/**
 * Evaluate strict structural confidence & transaction integrity before accepting
 * deterministic local PDF extraction. Any ambiguity or partial parse fails closed
 * so the caller automatically falls back to Gemini rather than silently dropping rows.
 */
export function evaluateStructuredPdfConfidence(attempt: StructuredPdfAdapterAttempt): {
  confident: boolean;
  reason: string;
} {
  if (!attempt.matched) {
    return { confident: false, reason: attempt.reason || 'adapter_not_matched' };
  }
  if (attempt.candidates.length === 0) {
    return { confident: false, reason: 'no_valid_transactions_extracted' };
  }
  if (attempt.unparsedRowCount > 0) {
    return {
      confident: false,
      reason: `unparsed_rows_detected:${attempt.unparsedRowCount}/${attempt.candidateRowCount}`
    };
  }
  if (attempt.missingTimestampCount > 0) {
    return {
      confident: false,
      reason: `unparseable_dates_detected:${attempt.missingTimestampCount}`
    };
  }
  if (attempt.ambiguousDirectionCount > 0) {
    return {
      confident: false,
      reason: `ambiguous_direction_detected:${attempt.ambiguousDirectionCount}`
    };
  }
  if (attempt.balanceSanityFailures > 0) {
    return {
      confident: false,
      reason: `balance_column_sanity_failed:${attempt.balanceSanityFailures}`
    };
  }
  if ((attempt.unclassifiedSecondarySectionCount ?? 0) > 0) {
    return {
      confident: false,
      reason: `unclassified_secondary_section_detected:${attempt.unclassifiedSecondarySectionCount}`
    };
  }
  if ((attempt.numericOnlyNarrationCount ?? 0) > 0) {
    return {
      confident: false,
      reason: `numeric_only_narration_detected:${attempt.numericOnlyNarrationCount}`
    };
  }
  if ((attempt.literalTransactionNarrationCount ?? 0) >= 3) {
    return {
      confident: false,
      reason: `excessive_literal_transaction_rows:${attempt.literalTransactionNarrationCount}`
    };
  }
  if (
    attempt.candidates.length >= 8 &&
    (attempt.genericNarrationCount ?? 0) / attempt.candidates.length > 0.4
  ) {
    return {
      confident: false,
      reason: `excessive_generic_narrations:${attempt.genericNarrationCount}/${attempt.candidates.length}`
    };
  }
  return { confident: true, reason: 'high_confidence' };
}

/**
 * Attempt deterministic local extraction of a selectable-text bank statement PDF.
 * Delegates accepted results to the shared `finalizeStatementTransactions` normalization layer.
 */
export function tryParseStructuredPdfStatement(
  doc: StructuredPdfDocument,
  fileName: string,
  userName?: string | null
): StructuredPdfParseOutcome {
  if (!doc || doc.pages.length === 0 || !doc.fullText.trim()) {
    return { accepted: false, reason: 'empty_pdf_document' };
  }

  const headerText = doc.pages[0].lines
    .slice(0, 25)
    .map((l) => l.text)
    .join('\n')
    .slice(0, 2500);

  let lastReason = 'no_matching_adapter';
  let lastAdapterId: string | undefined;

  for (const adapter of STRUCTURED_PDF_ADAPTERS) {
    if (!adapter.matches(doc, fileName, headerText)) {
      continue;
    }

    const attempt = adapter.parse(doc, fileName, headerText);
    const gate = evaluateStructuredPdfConfidence(attempt);
    lastAdapterId = adapter.id;

    if (gate.confident) {
      const finalized = finalizeStatementTransactions({
        bankName: attempt.bankName,
        fileName,
        candidates: attempt.candidates,
        userName,
        statementAccountIdentifier: attempt.accountIdentifier,
        openingBalance: attempt.openingBalance,
        closingBalance: attempt.closingBalance,
        currency: attempt.currency,
        skippedRowCount: 0
      });

      if (finalized.transactions.length > 0) {
        return {
          accepted: true,
          adapterId: adapter.id,
          result: {
            ...finalized,
            extractionMethod: 'local_structured_pdf'
          }
        };
      }
      lastReason = 'finalization_produced_zero_transactions';
    } else {
      lastReason = gate.reason;
    }
  }

  return {
    accepted: false,
    adapterId: lastAdapterId,
    reason: lastReason
  };
}
