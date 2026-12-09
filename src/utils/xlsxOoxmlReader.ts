import { unzipSync } from 'fflate';
import { parseExcelSerialDate, StatementImportError } from './statementNormalization';

/**
 * Security bounds for untrusted OOXML (.xlsx) spreadsheet uploads.
 * Enforced prior to full reads, during ZIP decompression, and during worksheet parsing.
 */
export const MAX_EXCEL_FILE_BYTES = 10 * 1024 * 1024; // 10 MB compressed upload limit
export const MAX_ZIP_ENTRIES = 250;
export const MAX_SINGLE_ENTRY_BYTES = 25 * 1024 * 1024; // 25 MB single XML entry limit
export const MAX_TOTAL_DECOMPRESSED_BYTES = 40 * 1024 * 1024; // 40 MB cumulative decompressed budget
export const MAX_WORKSHEET_ROWS = 25_000;
export const MAX_WORKSHEET_COLS = 64;
export const MAX_WORKSHEET_CELLS = 250_000;

export interface ParsedWorkbookSheet {
  name: string;
  rows: Array<Array<unknown>>;
}

// Standard ECMA-376 built-in Excel number formats (IDs 0-58)
const BUILTIN_NUM_FMTS = new Map<number, string>([
  [0, 'General'],
  [1, '0'],
  [2, '0.00'],
  [3, '#,##0'],
  [4, '#,##0.00'],
  [5, '$#,##0;($#,##0)'],
  [6, '$#,##0;[Red]($#,##0)'],
  [7, '$#,##0.00;($#,##0.00)'],
  [8, '$#,##0.00;[Red]($#,##0.00)'],
  [9, '0%'],
  [10, '0.00%'],
  [11, '0.00E+00'],
  [14, 'mm-dd-yy'],
  [15, 'd-mmm-yy'],
  [16, 'd-mmm'],
  [17, 'mmm-yy'],
  [18, 'h:mm AM/PM'],
  [19, 'h:mm:ss AM/PM'],
  [20, 'h:mm'],
  [21, 'h:mm:ss'],
  [22, 'm/d/yy h:mm'],
  [27, 'yyyy/mm/dd'],
  [28, 'yyyy/mm/dd'],
  [29, 'yyyy/mm/dd'],
  [30, 'm/d/yy'],
  [31, 'yyyy/mm/dd'],
  [32, 'h:mm'],
  [33, 'h:mm:ss'],
  [34, 'yyyy/mm/dd'],
  [35, 'yyyy/mm/dd'],
  [36, 'yyyy/mm/dd'],
  [37, '#,##0 ;(#,##0)'],
  [38, '#,##0 ;[Red](#,##0)'],
  [39, '#,##0.00;(#,##0.00)'],
  [40, '#,##0.00;[Red](#,##0.00)'],
  [41, '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)'],
  [42, '_($* #,##0_);_($* (#,##0);_($* "-"_);_(@_)'],
  [43, '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)'],
  [44, '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)'],
  [45, 'mm:ss'],
  [46, '[h]:mm:ss'],
  [47, 'mmss.0'],
  [48, '##0.0E+0'],
  [49, '@'],
  [50, 'yyyy/mm/dd'],
  [51, 'yyyy/mm/dd'],
  [52, 'yyyy/mm/dd'],
  [53, 'yyyy/mm/dd'],
  [54, 'yyyy/mm/dd'],
  [55, 'yyyy/mm/dd'],
  [56, 'yyyy/mm/dd'],
  [57, 'yyyy/mm/dd'],
  [58, 'yyyy/mm/dd']
]);

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

export function looksLikePdfBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 32);
  let text = '';
  for (let i = 0; i < limit; i++) {
    text += String.fromCharCode(bytes[i]);
  }
  return text.includes('%PDF-');
}

export function looksLikeOle2Bytes(bytes: Uint8Array): boolean {
  if (bytes.length < OLE2_MAGIC.length) return false;
  for (let i = 0; i < OLE2_MAGIC.length; i++) {
    if (bytes[i] !== OLE2_MAGIC[i]) return false;
  }
  return true;
}

export function looksLikeZipSignature(bytes: Uint8Array): boolean {
  // Standard ZIP local file header signature: PK\x03\x04
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

export function isLegacyXlsFileName(fileName: string): boolean {
  return fileName.trim().toLowerCase().endsWith('.xls');
}

export function isExcelDateNumberFormat(formatStr: string): boolean {
  if (!formatStr) return false;
  const bounded = formatStr.length > 256 ? formatStr.slice(0, 256) : formatStr;
  const cleaned = bounded
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .toLowerCase();
  if (!cleaned || cleaned === 'general') return false;
  // Exclude numeric/currency formats containing 0 or # placeholders without date tokens
  if (/[#0]/.test(cleaned) && !/[yd]/.test(cleaned)) return false;
  return /(?:yyyy|yy|dd|mm|mmm)/.test(cleaned) && /[yd]/.test(cleaned);
}

export function extractCurrencyFromExcelFormat(formatStr: string, formattedText?: string): string | null {
  const boundedFormat = formatStr && formatStr.length > 256 ? formatStr.slice(0, 256) : formatStr || '';
  const boundedText = formattedText && formattedText.length > 128 ? formattedText.slice(0, 128) : formattedText || '';
  const combined = `${boundedFormat} ${boundedText}`;
  if (!combined.trim()) return null;

  if (/₦|\bNGN\b/i.test(combined)) return 'NGN';
  if (/£|\bGBP\b/i.test(combined)) return 'GBP';
  if (/€|\bEUR\b/i.test(combined)) return 'EUR';
  if (/CA\$|C\$|\bCAD\b/i.test(combined)) return 'CAD';
  if (/A\$|\bAUD\b/i.test(combined)) return 'AUD';
  if (/₵|\bGHS\b/i.test(combined)) return 'GHS';
  if (/\bKES\b|\bKSH\b/i.test(combined)) return 'KES';
  if (/\bZAR\b/i.test(combined)) return 'ZAR';

  // Match explicit USD or currency dollar format (excluding Excel locale brackets like [$-409] without a symbol)
  const formatWithoutLocaleOnly = boundedFormat.replace(/\[\$-?[0-9A-Fa-f]+\]/g, '');
  if (
    /\bUSD\b|US\$/.test(combined) ||
    /\$/.test(formatWithoutLocaleOnly) ||
    /\$\s*[\d(]/.test(boundedText)
  ) {
    return 'USD';
  }
  return null;
}

/**
 * Validate header bytes and filename before unzipping.
 * Enforces rejection of PDF-in-Excel, legacy binary .xls (OLE2 or .xls extension),
 * and non-ZIP files.
 */
export function validateXlsxHeaderBytes(headerBytes: Uint8Array, fileName: string): void {
  if (headerBytes.length === 0) {
    throw new StatementImportError(
      'This Excel file is empty. Please upload a valid bank statement spreadsheet.',
      { stage: 'file_validation', code: 'empty_excel' }
    );
  }

  if (looksLikePdfBytes(headerBytes)) {
    throw new StatementImportError(
      'This file is a PDF document saved with an Excel extension. Please rename or upload it as a .pdf file.',
      { stage: 'file_validation', code: 'pdf_in_excel' }
    );
  }

  if (looksLikeOle2Bytes(headerBytes) || isLegacyXlsFileName(fileName)) {
    throw new StatementImportError(
      'Legacy Excel (.xls) files are not supported. Please open the file in Excel, Google Sheets, or LibreOffice and re-save it as an Excel Workbook (.xlsx) or CSV (.csv) file.',
      { stage: 'file_validation', code: 'legacy_xls_unsupported' }
    );
  }

  if (!looksLikeZipSignature(headerBytes)) {
    throw new StatementImportError(
      'This file does not have a valid Excel (.xlsx) file signature. Please upload a genuine .xlsx workbook or export your statement as CSV (.csv).',
      { stage: 'file_validation', code: 'invalid_xlsx_signature' }
    );
  }
}

/**
 * Linear-time XML entity decoder (no backtracking regexes).
 */
function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  let out = '';
  let i = 0;
  const len = input.length;

  while (i < len) {
    const amp = input.indexOf('&', i);
    if (amp === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    const semi = input.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 12) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const entity = input.slice(amp + 1, semi);
    if (entity === 'amp') {
      out += '&';
    } else if (entity === 'lt') {
      out += '<';
    } else if (entity === 'gt') {
      out += '>';
    } else if (entity === 'quot') {
      out += '"';
    } else if (entity === 'apos') {
      out += "'";
    } else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        out += String.fromCodePoint(code);
      } else {
        out += input.slice(amp, semi + 1);
      }
    } else if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        out += String.fromCodePoint(code);
      } else {
        out += input.slice(amp, semi + 1);
      }
    } else {
      out += input.slice(amp, semi + 1);
    }
    i = semi + 1;
  }

  return out;
}

function stripXmlNamespace(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

/**
 * Parse XML tag attributes into a Map (immune to prototype pollution).
 */
function parseXmlAttributes(attrSegment: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const len = attrSegment.length;
  let i = 0;

  while (i < len) {
    // Skip whitespace and trailing '/'
    while (i < len) {
      const ch = attrSegment.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) {
        i++;
      } else {
        break;
      }
    }
    if (i >= len) break;

    const nameStart = i;
    while (i < len) {
      const ch = attrSegment.charCodeAt(i);
      if (ch === 61 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) {
        break;
      }
      i++;
    }
    const rawName = attrSegment.slice(nameStart, i);
    if (!rawName) break;

    while (i < len && attrSegment.charCodeAt(i) <= 32) i++;
    if (i >= len || attrSegment.charCodeAt(i) !== 61) {
      // Attribute without '='
      continue;
    }
    i++; // consume '='
    while (i < len && attrSegment.charCodeAt(i) <= 32) i++;
    if (i >= len) break;

    const quote = attrSegment.charCodeAt(i);
    if (quote !== 34 && quote !== 39) {
      // Unquoted value fallback
      const valStart = i;
      while (i < len && attrSegment.charCodeAt(i) > 32) i++;
      const decoded = decodeXmlEntities(attrSegment.slice(valStart, i));
      attrs.set(rawName, decoded);
      attrs.set(stripXmlNamespace(rawName), decoded);
      continue;
    }

    i++; // consume opening quote
    const valStart = i;
    const closeIdx = attrSegment.indexOf(quote === 34 ? '"' : "'", valStart);
    if (closeIdx === -1) break;
    const decoded = decodeXmlEntities(attrSegment.slice(valStart, closeIdx));
    attrs.set(rawName, decoded);
    const localName = stripXmlNamespace(rawName);
    if (localName !== rawName && !attrs.has(localName)) {
      attrs.set(localName, decoded);
    }
    i = closeIdx + 1;
  }

  return attrs;
}

interface XmlOpenTag {
  name: string;
  localName: string;
  attrsSegment: string;
  selfClosing: boolean;
  tagEnd: number; // index immediately after '>'
}

/**
 * Scan the next XML start tag at or after `fromIndex` (skips comments, PIs, CDATA, closing tags).
 */
function readTagAt(xml: string, ltIndex: number): {
  isClose: boolean;
  isSpecial: boolean;
  name: string;
  localName: string;
  attrsSegment: string;
  selfClosing: boolean;
  tagEnd: number;
} | null {
  const len = xml.length;
  if (ltIndex < 0 || ltIndex >= len || xml.charCodeAt(ltIndex) !== 60) return null;

  const next = xml.charCodeAt(ltIndex + 1);
  // Comment <!-- ... --> or CDATA <![CDATA[ ... ]]> or DOCTYPE <!...>
  if (next === 33) {
    if (xml.startsWith('<!--', ltIndex)) {
      const end = xml.indexOf('-->', ltIndex + 4);
      return {
        isClose: false,
        isSpecial: true,
        name: '',
        localName: '',
        attrsSegment: '',
        selfClosing: true,
        tagEnd: end === -1 ? len : end + 3
      };
    }
    if (xml.startsWith('<![CDATA[', ltIndex)) {
      const end = xml.indexOf(']]>', ltIndex + 9);
      return {
        isClose: false,
        isSpecial: true,
        name: '',
        localName: '',
        attrsSegment: '',
        selfClosing: true,
        tagEnd: end === -1 ? len : end + 3
      };
    }
    const end = xml.indexOf('>', ltIndex + 2);
    return {
      isClose: false,
      isSpecial: true,
      name: '',
      localName: '',
      attrsSegment: '',
      selfClosing: true,
      tagEnd: end === -1 ? len : end + 1
    };
  }

  // Processing instruction <?xml ... ?>
  if (next === 63) {
    const end = xml.indexOf('?>', ltIndex + 2);
    return {
      isClose: false,
      isSpecial: true,
      name: '',
      localName: '',
      attrsSegment: '',
      selfClosing: true,
      tagEnd: end === -1 ? len : end + 2
    };
  }

  // Closing tag </name>
  if (next === 47) {
    const gt = xml.indexOf('>', ltIndex + 2);
    if (gt === -1) return null;
    const rawName = xml.slice(ltIndex + 2, gt).trim();
    return {
      isClose: true,
      isSpecial: false,
      name: rawName,
      localName: stripXmlNamespace(rawName),
      attrsSegment: '',
      selfClosing: false,
      tagEnd: gt + 1
    };
  }

  // Opening or self-closing tag — scan '>' while respecting quoted attribute values
  let pos = ltIndex + 1;
  let quote = 0;
  let gt = -1;
  while (pos < len) {
    const ch = xml.charCodeAt(pos);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
    } else if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 62) {
      gt = pos;
      break;
    }
    pos++;
  }
  if (gt === -1) return null;

  const selfClosing = gt > ltIndex + 1 && xml.charCodeAt(gt - 1) === 47;
  const innerEnd = selfClosing ? gt - 1 : gt;
  let nameEnd = ltIndex + 1;
  while (nameEnd < innerEnd && xml.charCodeAt(nameEnd) > 32) {
    nameEnd++;
  }
  const rawName = xml.slice(ltIndex + 1, nameEnd);
  const attrsSegment = xml.slice(nameEnd, innerEnd);

  return {
    isClose: false,
    isSpecial: false,
    name: rawName,
    localName: stripXmlNamespace(rawName),
    attrsSegment,
    selfClosing,
    tagEnd: gt + 1
  };
}

/**
 * Iterate all opening/self-closing tags matching `targetLocalName` in linear O(n) time.
 */
function forEachOpenTag(xml: string, targetLocalName: string, onTag: (tag: XmlOpenTag) => void): void {
  let pos = 0;
  const len = xml.length;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) break;
    const parsed = readTagAt(xml, lt);
    if (!parsed) break;
    pos = parsed.tagEnd;
    if (!parsed.isSpecial && !parsed.isClose && parsed.localName === targetLocalName) {
      onTag({
        name: parsed.name,
        localName: parsed.localName,
        attrsSegment: parsed.attrsSegment,
        selfClosing: parsed.selfClosing,
        tagEnd: parsed.tagEnd
      });
    }
  }
}

/**
 * Extract concatenated text from all <t> elements inside an XML slice (e.g., <si> or <is>).
 */
function extractConcatenatedTText(fragment: string): string {
  let result = '';
  let pos = 0;
  const len = fragment.length;

  while (pos < len) {
    const lt = fragment.indexOf('<', pos);
    if (lt === -1) break;
    const tag = readTagAt(fragment, lt);
    if (!tag) break;
    pos = tag.tagEnd;

    if (!tag.isSpecial && !tag.isClose && tag.localName === 't' && !tag.selfClosing) {
      // Read raw text until matching </t> (or </x:t>)
      const closeStart = fragment.indexOf('<', pos);
      if (closeStart === -1) break;
      result += decodeXmlEntities(fragment.slice(pos, closeStart));
      pos = closeStart;
    }
  }

  return result;
}

/**
 * Parse xl/sharedStrings.xml into a dense array of decoded strings.
 */
function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  let pos = 0;
  const len = xml.length;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) break;
    const tag = readTagAt(xml, lt);
    if (!tag) break;
    pos = tag.tagEnd;

    if (!tag.isSpecial && !tag.isClose && tag.localName === 'si') {
      if (tag.selfClosing) {
        strings.push('');
        continue;
      }
      const siStart = pos;
      let siEnd = len;
      while (pos < len) {
        const nextLt = xml.indexOf('<', pos);
        if (nextLt === -1) {
          pos = len;
          break;
        }
        const innerTag = readTagAt(xml, nextLt);
        if (!innerTag) {
          pos = len;
          break;
        }
        if (innerTag.isClose && innerTag.localName === 'si') {
          siEnd = nextLt;
          pos = innerTag.tagEnd;
          break;
        }
        pos = innerTag.tagEnd;
      }
      strings.push(extractConcatenatedTText(xml.slice(siStart, siEnd)));
    }
  }

  return strings;
}

/**
 * Parse xl/styles.xml to build cellXfIndex -> Excel number formatCode array.
 */
function parseStylesXml(xml: string): string[] {
  const customFormats = new Map<number, string>();
  const cellXfFormats: string[] = [];

  let inCellXfs = false;
  let pos = 0;
  const len = xml.length;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) break;
    const tag = readTagAt(xml, lt);
    if (!tag) break;
    pos = tag.tagEnd;
    if (tag.isSpecial) continue;

    if (!tag.isClose && tag.localName === 'numFmt') {
      const attrs = parseXmlAttributes(tag.attrsSegment);
      const idStr = attrs.get('numFmtId');
      const code = attrs.get('formatCode');
      if (idStr !== undefined && code !== undefined) {
        const id = Number.parseInt(idStr, 10);
        if (Number.isFinite(id)) {
          customFormats.set(id, code);
        }
      }
    } else if (!tag.isClose && tag.localName === 'cellXfs') {
      inCellXfs = !tag.selfClosing;
    } else if (tag.isClose && tag.localName === 'cellXfs') {
      inCellXfs = false;
    } else if (inCellXfs && !tag.isClose && tag.localName === 'xf') {
      const attrs = parseXmlAttributes(tag.attrsSegment);
      const numFmtIdStr = attrs.get('numFmtId');
      const numFmtId = numFmtIdStr !== undefined ? Number.parseInt(numFmtIdStr, 10) : 0;
      const resolved =
        (Number.isFinite(numFmtId) ? customFormats.get(numFmtId) ?? BUILTIN_NUM_FMTS.get(numFmtId) : undefined) ?? '';
      cellXfFormats.push(resolved);
    }
  }

  return cellXfFormats;
}

/**
 * Parse an OOXML .rels file into Relationship Id -> Target map.
 */
function parseRelationshipsXml(xml: string): Map<string, string> {
  const rels = new Map<string, string>();
  forEachOpenTag(xml, 'Relationship', (tag) => {
    const attrs = parseXmlAttributes(tag.attrsSegment);
    const id = attrs.get('Id');
    const target = attrs.get('Target');
    if (id && target) {
      rels.set(id, target);
    }
  });
  return rels;
}

/**
 * Parse xl/workbook.xml to discover worksheet names, relationship IDs, and 1904 date mode.
 */
function parseWorkbookXml(xml: string): {
  date1904: boolean;
  sheets: Array<{ name: string; relId: string }>;
} {
  let date1904 = false;
  const sheets: Array<{ name: string; relId: string }> = [];

  forEachOpenTag(xml, 'workbookPr', (tag) => {
    const attrs = parseXmlAttributes(tag.attrsSegment);
    const flag = attrs.get('date1904');
    if (flag === '1' || flag?.toLowerCase() === 'true') {
      date1904 = true;
    }
  });

  forEachOpenTag(xml, 'sheet', (tag) => {
    const attrs = parseXmlAttributes(tag.attrsSegment);
    const name = attrs.get('name');
    const relId = attrs.get('r:id') ?? attrs.get('id');
    if (name && relId) {
      sheets.push({ name, relId });
    }
  });

  return { date1904, sheets };
}

/**
 * Convert an Excel column label (e.g. "A" -> 0, "Z" -> 25, "AA" -> 26) to 0-based index.
 */
function columnLettersToIndex(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    const upper = code >= 97 && code <= 122 ? code - 32 : code;
    if (upper < 65 || upper > 90) return -1;
    col = col * 26 + (upper - 64);
    if (col > 20_000) return col - 1;
  }
  return col - 1;
}

/**
 * Parse an A1 cell reference (e.g. "C12") into { col: 0-based, row: 1-based }.
 */
function parseCellRef(ref: string): { col: number; row: number } | null {
  if (!ref || ref.length > 16) return null;
  let split = 0;
  while (split < ref.length) {
    const ch = ref.charCodeAt(split);
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
      split++;
    } else {
      break;
    }
  }
  if (split === 0 || split === ref.length) return null;
  const col = columnLettersToIndex(ref.slice(0, split));
  const row = Number.parseInt(ref.slice(split), 10);
  if (col < 0 || !Number.isFinite(row) || row <= 0) return null;
  return { col, row };
}

function throwDimensionLimitError(detail: string): never {
  throw new StatementImportError(
    `This Excel worksheet exceeds the safe import size limit (${detail}). Please export a smaller date range or upload a CSV statement.`,
    { stage: 'file_validation', code: 'excessive_worksheet_dimensions' }
  );
}

/**
 * Validate <dimension ref="A1:Z100"/> range bounds before reading cells.
 */
function validateDimensionRef(ref: string): void {
  const trimmed = ref.trim();
  if (!trimmed) return;
  const colonIdx = trimmed.indexOf(':');
  const startRef = parseCellRef(colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx));
  const endRef = parseCellRef(colonIdx === -1 ? trimmed : trimmed.slice(colonIdx + 1));
  if (!startRef || !endRef) return;

  const rowSpan = endRef.row - startRef.row + 1;
  const colSpan = endRef.col - startRef.col + 1;

  if (endRef.row > MAX_WORKSHEET_ROWS || rowSpan > MAX_WORKSHEET_ROWS) {
    throwDimensionLimitError(`maximum ${MAX_WORKSHEET_ROWS.toLocaleString()} rows`);
  }
  if (endRef.col >= MAX_WORKSHEET_COLS || colSpan > MAX_WORKSHEET_COLS) {
    throwDimensionLimitError(`maximum ${MAX_WORKSHEET_COLS} columns`);
  }
}

/**
 * Parse a single worksheet XML into dense row arrays preserving signed numbers,
 * Excel date serials (1900 & 1904), and currency number formats.
 */
function parseWorksheetXml(
  xml: string,
  sharedStrings: string[],
  cellXfFormats: string[],
  date1904: boolean
): Array<Array<unknown>> {
  const sparseRows: Array<{ cells: Map<number, unknown> }> = [];
  let minCol = Number.POSITIVE_INFINITY;
  let maxCol = -1;
  let totalCells = 0;

  let inSheetData = false;
  let currentRowIndex = 0;
  let currentRowCells: Map<number, unknown> | null = null;
  let nextColIndex = 0;

  let pos = 0;
  const len = xml.length;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) break;
    const tag = readTagAt(xml, lt);
    if (!tag) break;
    pos = tag.tagEnd;
    if (tag.isSpecial) continue;

    if (!inSheetData) {
      if (!tag.isClose && tag.localName === 'dimension') {
        const attrs = parseXmlAttributes(tag.attrsSegment);
        const ref = attrs.get('ref');
        if (ref) validateDimensionRef(ref);
      } else if (!tag.isClose && tag.localName === 'sheetData') {
        if (tag.selfClosing) {
          return [];
        }
        inSheetData = true;
      }
      continue;
    }

    if (tag.isClose && tag.localName === 'sheetData') {
      break;
    }

    if (!tag.isClose && tag.localName === 'row') {
      const attrs = parseXmlAttributes(tag.attrsSegment);
      const rAttr = attrs.get('r');
      const parsedRow = rAttr ? Number.parseInt(rAttr, 10) : currentRowIndex + 1;
      currentRowIndex = Number.isFinite(parsedRow) && parsedRow > 0 ? parsedRow : currentRowIndex + 1;
      if (currentRowIndex > MAX_WORKSHEET_ROWS) {
        throwDimensionLimitError(`maximum ${MAX_WORKSHEET_ROWS.toLocaleString()} rows`);
      }
      nextColIndex = 0;
      currentRowCells = tag.selfClosing ? null : new Map<number, unknown>();
      continue;
    }

    if (tag.isClose && tag.localName === 'row') {
      if (currentRowCells && currentRowCells.size > 0) {
        sparseRows.push({ cells: currentRowCells });
      }
      currentRowCells = null;
      continue;
    }

    if (!tag.isClose && tag.localName === 'c' && currentRowCells) {
      const attrs = parseXmlAttributes(tag.attrsSegment);
      const cellRefAttr = attrs.get('r');
      let colIdx = nextColIndex;
      if (cellRefAttr) {
        const parsedRef = parseCellRef(cellRefAttr);
        if (parsedRef) {
          colIdx = parsedRef.col;
          if (parsedRef.row > MAX_WORKSHEET_ROWS) {
            throwDimensionLimitError(`maximum ${MAX_WORKSHEET_ROWS.toLocaleString()} rows`);
          }
        }
      }
      nextColIndex = colIdx + 1;

      if (colIdx >= MAX_WORKSHEET_COLS) {
        throwDimensionLimitError(`maximum ${MAX_WORKSHEET_COLS} columns`);
      }

      if (tag.selfClosing) {
        continue;
      }

      totalCells++;
      if (totalCells > MAX_WORKSHEET_CELLS) {
        throwDimensionLimitError(`maximum ${MAX_WORKSHEET_CELLS.toLocaleString()} cells`);
      }

      const cellType = attrs.get('t') ?? 'n';
      const styleIdxStr = attrs.get('s');
      const styleIdx = styleIdxStr !== undefined ? Number.parseInt(styleIdxStr, 10) : -1;

      // Capture content up to matching </c>
      const cellBodyStart = pos;
      let cellBodyEnd = pos;
      while (pos < len) {
        const nextLt = xml.indexOf('<', pos);
        if (nextLt === -1) {
          pos = len;
          break;
        }
        const inner = readTagAt(xml, nextLt);
        if (!inner) {
          pos = len;
          break;
        }
        if (inner.isClose && inner.localName === 'c') {
          cellBodyEnd = nextLt;
          pos = inner.tagEnd;
          break;
        }
        pos = inner.tagEnd;
      }

      const cellBody = xml.slice(cellBodyStart, cellBodyEnd);
      const value = extractCellValue(cellBody, cellType, styleIdx, sharedStrings, cellXfFormats, date1904);
      if (value !== undefined && value !== null) {
        currentRowCells.set(colIdx, value);
        if (colIdx < minCol) minCol = colIdx;
        if (colIdx > maxCol) maxCol = colIdx;
      }
    }
  }

  if (sparseRows.length === 0 || maxCol < minCol) {
    return [];
  }

  const rows: Array<Array<unknown>> = [];
  for (const sparse of sparseRows) {
    const row: unknown[] = [];
    for (let c = minCol; c <= maxCol; c++) {
      row.push(sparse.cells.has(c) ? sparse.cells.get(c) : '');
    }
    rows.push(row);
  }

  return rows;
}

function extractTagInnerText(fragment: string, localTagName: string): string | null {
  let pos = 0;
  const len = fragment.length;

  while (pos < len) {
    const lt = fragment.indexOf('<', pos);
    if (lt === -1) return null;
    const tag = readTagAt(fragment, lt);
    if (!tag) return null;
    pos = tag.tagEnd;

    if (!tag.isSpecial && !tag.isClose && tag.localName === localTagName) {
      if (tag.selfClosing) return '';
      const closeLt = fragment.indexOf('<', pos);
      if (closeLt === -1) return null;
      return decodeXmlEntities(fragment.slice(pos, closeLt));
    }
  }

  return null;
}

function extractCellValue(
  cellBody: string,
  cellType: string,
  styleIdx: number,
  sharedStrings: string[],
  cellXfFormats: string[],
  date1904: boolean
): unknown {
  if (cellType === 'inlineStr') {
    return extractConcatenatedTText(cellBody);
  }

  const rawV = extractTagInnerText(cellBody, 'v');
  if (rawV === null) return undefined;

  if (cellType === 's') {
    const idx = Number.parseInt(rawV.trim(), 10);
    if (Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length) {
      return sharedStrings[idx];
    }
    return '';
  }

  if (cellType === 'str' || cellType === 'e') {
    return rawV;
  }

  if (cellType === 'b') {
    const trimmed = rawV.trim().toLowerCase();
    return trimmed === '1' || trimmed === 'true' ? 'TRUE' : 'FALSE';
  }

  if (cellType === 'd') {
    const parsedDate = Date.parse(rawV.trim());
    return Number.isFinite(parsedDate) ? new Date(parsedDate) : rawV;
  }

  // Default numeric cell (t="n" or omitted)
  const trimmed = rawV.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return rawV;
  }

  const formatStr = styleIdx >= 0 && styleIdx < cellXfFormats.length ? cellXfFormats[styleIdx] : '';

  if (isExcelDateNumberFormat(formatStr)) {
    const adjustedSerial = date1904 ? num + 1462 : num;
    const ts = parseExcelSerialDate(adjustedSerial);
    return ts !== null ? new Date(ts) : num;
  }

  const detectedCurrency = extractCurrencyFromExcelFormat(formatStr);
  if (detectedCurrency) {
    // Preserve both exact numeric sign (e.g. -125.50) and Excel currency format
    return `${detectedCurrency} ${num}`;
  }

  // Preserve raw numeric sign (e.g. -4500.50 on Kuda/OPay/Wise/Revolut exports)
  return num;
}

function isSafeZipEntryPath(name: string): boolean {
  if (!name || name.includes('\0') || name.includes('\\')) return false;
  if (name.startsWith('/')) return false;
  const parts = name.split('/');
  for (const part of parts) {
    if (part === '..') return false;
  }
  return true;
}

function normalizeZipPath(path: string): string {
  return path.replace(/^\/+/, '');
}

function resolveWorkbookTargetPath(workbookDir: string, target: string): string | null {
  const cleaned = target.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\0')) return null;

  const rawPath = cleaned.startsWith('/')
    ? cleaned.slice(1)
    : workbookDir
      ? `${workbookDir}/${cleaned}`
      : cleaned;

  const normalizedParts: string[] = [];
  for (const part of rawPath.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (normalizedParts.length === 0) return null;
      normalizedParts.pop();
    } else {
      normalizedParts.push(part);
    }
  }
  return normalizedParts.join('/');
}

function isNeededOoxmlEntry(entryPathLower: string): boolean {
  if (entryPathLower === '_rels/.rels') return true;
  if (entryPathLower.endsWith('.rels')) return true;
  if (entryPathLower.endsWith('workbook.xml')) return true;
  if (entryPathLower.endsWith('sharedstrings.xml')) return true;
  if (entryPathLower.endsWith('styles.xml')) return true;
  if (entryPathLower.includes('worksheets/') && entryPathLower.endsWith('.xml')) return true;
  return false;
}

/**
 * Extract all worksheets (name + typed rows) from a validated .xlsx byte buffer.
 * Enforces strict ZIP-bomb, entry-count, path-traversal, and worksheet dimension limits.
 */
export function extractWorkbookSheetsFromXlsxBuffer(
  bytes: Uint8Array,
  fileName = 'statement.xlsx'
): ParsedWorkbookSheet[] {
  if (bytes.byteLength === 0) {
    throw new StatementImportError(
      'This Excel file is empty. Please upload a valid bank statement spreadsheet.',
      { stage: 'file_validation', code: 'empty_excel' }
    );
  }

  if (bytes.byteLength > MAX_EXCEL_FILE_BYTES) {
    throw new StatementImportError(
      'This Excel file exceeds the 10 MB upload limit. Please export a shorter date range or upload a CSV statement.',
      { stage: 'file_validation', code: 'excel_too_large' }
    );
  }

  validateXlsxHeaderBytes(bytes.subarray(0, Math.min(bytes.byteLength, 32)), fileName);

  let totalEntryCount = 0;
  let plannedDecompressedBytes = 0;
  let securityViolation: StatementImportError | null = null;

  let rawFiles: Record<string, Uint8Array>;
  try {
    rawFiles = unzipSync(bytes, {
      filter: (entry) => {
        totalEntryCount++;
        if (totalEntryCount > MAX_ZIP_ENTRIES) {
          securityViolation = new StatementImportError(
            'This Excel archive contains too many internal files and cannot be safely processed. Please re-export as a standard .xlsx or .csv file.',
            { stage: 'file_validation', code: 'excel_archive_limit' }
          );
          return false;
        }

        if (!isSafeZipEntryPath(entry.name)) {
          securityViolation = new StatementImportError(
            'This Excel archive contains an invalid internal path and was rejected for safety.',
            { stage: 'file_validation', code: 'corrupt_excel' }
          );
          return false;
        }

        const lower = normalizeZipPath(entry.name).toLowerCase();
        if (!isNeededOoxmlEntry(lower)) {
          return false;
        }

        const origSize = entry.originalSize ?? 0;
        if (origSize > MAX_SINGLE_ENTRY_BYTES) {
          securityViolation = new StatementImportError(
            'This Excel file expands beyond safe memory limits. Please export a smaller date range or upload a CSV statement.',
            { stage: 'file_validation', code: 'excel_archive_limit' }
          );
          return false;
        }

        plannedDecompressedBytes += origSize;
        if (plannedDecompressedBytes > MAX_TOTAL_DECOMPRESSED_BYTES) {
          securityViolation = new StatementImportError(
            'This Excel file expands beyond safe memory limits. Please export a smaller date range or upload a CSV statement.',
            { stage: 'file_validation', code: 'excel_archive_limit' }
          );
          return false;
        }

        return true;
      }
    });
  } catch (err) {
    if (err instanceof StatementImportError) {
      throw err;
    }
    throw new StatementImportError(
      'This Excel (.xlsx) file appears to be corrupted or password-protected and could not be opened. Try re-exporting it as .xlsx or .csv from your bank.',
      { stage: 'file_validation', code: 'corrupt_excel' }
    );
  }

  if (securityViolation) {
    throw securityViolation;
  }

  // Verify actual decompressed byte totals (protects against spoofed ZIP header sizes)
  const filesByLowerPath = new Map<string, Uint8Array>();
  let actualDecompressedBytes = 0;
  for (const key of Object.keys(rawFiles)) {
    const entryBytes = rawFiles[key];
    if (!entryBytes) continue;
    if (entryBytes.byteLength > MAX_SINGLE_ENTRY_BYTES) {
      throw new StatementImportError(
        'This Excel file expands beyond safe memory limits. Please export a smaller date range or upload a CSV statement.',
        { stage: 'file_validation', code: 'excel_archive_limit' }
      );
    }
    actualDecompressedBytes += entryBytes.byteLength;
    if (actualDecompressedBytes > MAX_TOTAL_DECOMPRESSED_BYTES) {
      throw new StatementImportError(
        'This Excel file expands beyond safe memory limits. Please export a smaller date range or upload a CSV statement.',
        { stage: 'file_validation', code: 'excel_archive_limit' }
      );
    }
    filesByLowerPath.set(normalizeZipPath(key).toLowerCase(), entryBytes);
  }

  const decoder = new TextDecoder('utf-8');
  const readXml = (lowerPath: string): string | null => {
    const data = filesByLowerPath.get(lowerPath.toLowerCase());
    return data ? decoder.decode(data) : null;
  };

  // Resolve workbook path (defaults to xl/workbook.xml)
  let workbookPath = 'xl/workbook.xml';
  const rootRelsXml = readXml('_rels/.rels');
  if (rootRelsXml) {
    forEachOpenTag(rootRelsXml, 'Relationship', (tag) => {
      const attrs = parseXmlAttributes(tag.attrsSegment);
      const relType = attrs.get('Type') ?? '';
      const target = attrs.get('Target');
      if (target && relType.toLowerCase().endsWith('/officedocument')) {
        const resolved = resolveWorkbookTargetPath('', target);
        if (resolved) workbookPath = resolved;
      }
    });
  }

  const workbookXml = readXml(workbookPath);
  if (!workbookXml) {
    throw new StatementImportError(
      'This Excel (.xlsx) file is missing required workbook data or is corrupted. Try re-exporting it as .xlsx or .csv from your bank.',
      { stage: 'file_validation', code: 'corrupt_excel' }
    );
  }

  const lastSlash = workbookPath.lastIndexOf('/');
  const workbookDir = lastSlash === -1 ? '' : workbookPath.slice(0, lastSlash);
  const workbookFile = lastSlash === -1 ? workbookPath : workbookPath.slice(lastSlash + 1);
  const workbookRelsPath = workbookDir
    ? `${workbookDir}/_rels/${workbookFile}.rels`
    : `_rels/${workbookFile}.rels`;

  const workbookRelsXml = readXml(workbookRelsPath);
  const workbookRels = workbookRelsXml ? parseRelationshipsXml(workbookRelsXml) : new Map<string, string>();
  const { date1904, sheets: sheetDefs } = parseWorkbookXml(workbookXml);

  if (sheetDefs.length === 0) {
    throw new StatementImportError(
      'No worksheets were found in this Excel file.',
      { stage: 'extraction', code: 'no_sheets' }
    );
  }

  const sharedStringsXml = readXml(workbookDir ? `${workbookDir}/sharedStrings.xml` : 'sharedStrings.xml');
  const sharedStrings = sharedStringsXml ? parseSharedStringsXml(sharedStringsXml) : [];

  const stylesXml = readXml(workbookDir ? `${workbookDir}/styles.xml` : 'styles.xml');
  const cellXfFormats = stylesXml ? parseStylesXml(stylesXml) : [];

  const parsedSheets: ParsedWorkbookSheet[] = [];
  for (let i = 0; i < sheetDefs.length; i++) {
    const def = sheetDefs[i];
    const relTarget = workbookRels.get(def.relId);
    const resolvedTarget = relTarget
      ? resolveWorkbookTargetPath(workbookDir, relTarget)
      : `${workbookDir ? `${workbookDir}/` : ''}worksheets/sheet${i + 1}.xml`;

    if (!resolvedTarget) continue;
    const sheetXml = readXml(resolvedTarget);
    if (!sheetXml) continue;

    const rows = parseWorksheetXml(sheetXml, sharedStrings, cellXfFormats, date1904);
    parsedSheets.push({ name: def.name, rows });
  }

  if (parsedSheets.length === 0) {
    throw new StatementImportError(
      'No readable worksheets were found in this Excel file.',
      { stage: 'extraction', code: 'no_sheets' }
    );
  }

  return parsedSheets;
}
