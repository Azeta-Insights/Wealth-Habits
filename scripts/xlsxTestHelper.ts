import { zipSync, strToU8 } from 'fflate';

export interface TestXlsxSheetSpec {
  name: string;
  rows: Array<Array<unknown>>;
  /** Optional 0-based column indices whose Date values are serialized as native Excel serial numbers with dd/mm/yyyy format */
  dateCols?: number[];
  /** Optional cell-address -> Excel number format string map (e.g. { C3: '£#,##0.00' }) */
  formats?: Record<string, string>;
  /** Optional custom <dimension ref="..."/> override for boundary testing */
  dimensionRefOverride?: string;
}

export interface TestXlsxOptions {
  date1904?: boolean;
  /** Use inlineStr cells instead of sharedStrings for testing alternate OOXML writers */
  useInlineStrings?: boolean;
  /** Optional extra raw ZIP entries (e.g., to test ZIP entry count limits or path traversal) */
  extraEntries?: Record<string, Uint8Array>;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToLetters(index: number): string {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function dateToExcelSerial(date: Date, date1904: boolean): number {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return (
    (Date.UTC(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
      date.getSeconds()
    ) -
      epoch) /
    86_400_000
  );
}

/**
 * Generates a standards-compliant OOXML (.xlsx) byte buffer using fflate (zero SheetJS dependency)
 * for automated verification scripts.
 */
export function buildTestXlsxBytes(
  sheets: TestXlsxSheetSpec[],
  options: TestXlsxOptions = {}
): Uint8Array {
  const date1904 = Boolean(options.date1904);
  const useInlineStrings = Boolean(options.useInlineStrings);

  // Shared strings table
  const sharedStrings: string[] = [];
  const sharedStringIndex = new Map<string, number>();
  const getSharedStringIdx = (text: string): number => {
    const existing = sharedStringIndex.get(text);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(text);
    sharedStringIndex.set(text, idx);
    return idx;
  };

  // Custom number formats & cellXfs styles
  // Style index 0 = General (numFmtId=0)
  const customFmtIdByCode = new Map<string, number>();
  const styleIdxByCode = new Map<string, number>();
  const cellXfNumFmtIds: number[] = [0];
  let nextCustomNumFmtId = 164;

  const getStyleIdxForFormat = (formatCode: string): number => {
    const existing = styleIdxByCode.get(formatCode);
    if (existing !== undefined) return existing;
    let numFmtId = customFmtIdByCode.get(formatCode);
    if (numFmtId === undefined) {
      numFmtId = nextCustomNumFmtId++;
      customFmtIdByCode.set(formatCode, numFmtId);
    }
    const styleIdx = cellXfNumFmtIds.length;
    cellXfNumFmtIds.push(numFmtId);
    styleIdxByCode.set(formatCode, styleIdx);
    return styleIdx;
  };

  const entries: Record<string, Uint8Array> = {};

  const sheetXmlMeta: Array<{ name: string; id: number; relId: string; path: string }> = [];

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const spec = sheets[sIdx];
    const sheetId = sIdx + 1;
    const relId = `rId${sheetId}`;
    const sheetRelPath = `worksheets/sheet${sheetId}.xml`;
    const dateColSet = new Set(spec.dateCols ?? []);
    const formatMap = spec.formats ?? {};

    let maxRow = 0;
    let maxCol = 0;
    const rowXmlChunks: string[] = [];

    for (let r = 0; r < spec.rows.length; r++) {
      const rowData = spec.rows[r] ?? [];
      const rowNum = r + 1;
      const cellXmlChunks: string[] = [];

      for (let c = 0; c < rowData.length; c++) {
        const val = rowData[c];
        if (val === undefined || val === null || val === '') continue;

        const addr = `${colIndexToLetters(c)}${rowNum}`;
        if (rowNum > maxRow) maxRow = rowNum;
        if (c > maxCol) maxCol = c;

        const explicitFormat = formatMap[addr];

        if (val instanceof Date) {
          const serial = dateToExcelSerial(val, date1904);
          const fmt = explicitFormat ?? (dateColSet.has(c) ? 'dd/mm/yyyy' : 'yyyy-mm-dd');
          const styleIdx = getStyleIdxForFormat(fmt);
          cellXmlChunks.push(`<c r="${addr}" s="${styleIdx}"><v>${serial}</v></c>`);
        } else if (typeof val === 'number') {
          const styleAttr = explicitFormat ? ` s="${getStyleIdxForFormat(explicitFormat)}"` : '';
          cellXmlChunks.push(`<c r="${addr}"${styleAttr}><v>${val}</v></c>`);
        } else if (typeof val === 'boolean') {
          cellXmlChunks.push(`<c r="${addr}" t="b"><v>${val ? 1 : 0}</v></c>`);
        } else {
          const text = String(val);
          if (useInlineStrings) {
            cellXmlChunks.push(
              `<c r="${addr}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`
            );
          } else {
            const ssIdx = getSharedStringIdx(text);
            cellXmlChunks.push(`<c r="${addr}" t="s"><v>${ssIdx}</v></c>`);
          }
        }
      }

      if (cellXmlChunks.length > 0) {
        rowXmlChunks.push(`<row r="${rowNum}">${cellXmlChunks.join('')}</row>`);
      }
    }

    const computedDimension =
      maxRow > 0 ? `A1:${colIndexToLetters(maxCol)}${maxRow}` : 'A1';
    const dimRef = spec.dimensionRefOverride ?? computedDimension;

    const sheetXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<dimension ref="${escapeXml(dimRef)}"/>` +
      `<sheetData>${rowXmlChunks.join('')}</sheetData>` +
      `</worksheet>`;

    entries[`xl/${sheetRelPath}`] = strToU8(sheetXml);
    sheetXmlMeta.push({ name: spec.name, id: sheetId, relId, path: sheetRelPath });
  }

  // [Content_Types].xml
  const contentTypeOverrides = sheetXmlMeta
    .map(
      (s) =>
        `<Override PartName="/xl/${s.path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join('');

  entries['[Content_Types].xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
      (!useInlineStrings
        ? `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`
        : '') +
      contentTypeOverrides +
      `</Types>`
  );

  // _rels/.rels
  entries['_rels/.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `</Relationships>`
  );

  // xl/workbook.xml
  const sheetsTags = sheetXmlMeta
    .map(
      (s) =>
        `<sheet name="${escapeXml(s.name)}" sheetId="${s.id}" r:id="${s.relId}"/>`
    )
    .join('');
  entries['xl/workbook.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<workbookPr date1904="${date1904 ? '1' : '0'}"/>` +
      `<sheets>${sheetsTags}</sheets>` +
      `</workbook>`
  );

  // xl/_rels/workbook.xml.rels
  const sheetRels = sheetXmlMeta
    .map(
      (s) =>
        `<Relationship Id="${s.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${s.path}"/>`
    )
    .join('');
  const stylesRelId = `rId${sheetXmlMeta.length + 1}`;
  const ssRelId = `rId${sheetXmlMeta.length + 2}`;
  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      sheetRels +
      `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      (!useInlineStrings
        ? `<Relationship Id="${ssRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`
        : '') +
      `</Relationships>`
  );

  // xl/styles.xml
  const numFmtTags = Array.from(customFmtIdByCode.entries())
    .map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`)
    .join('');
  const numFmtsBlock =
    customFmtIdByCode.size > 0
      ? `<numFmts count="${customFmtIdByCode.size}">${numFmtTags}</numFmts>`
      : '';
  const xfTags = cellXfNumFmtIds.map((id) => `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0"/>`).join('');
  entries['xl/styles.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      numFmtsBlock +
      `<cellXfs count="${cellXfNumFmtIds.length}">${xfTags}</cellXfs>` +
      `</styleSheet>`
  );

  // xl/sharedStrings.xml
  if (!useInlineStrings) {
    const siTags = sharedStrings
      .map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`)
      .join('');
    entries['xl/sharedStrings.xml'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
        siTags +
        `</sst>`
    );
  }

  if (options.extraEntries) {
    for (const [path, data] of Object.entries(options.extraEntries)) {
      entries[path] = data;
    }
  }

  return zipSync(entries);
}

export function buildTestXlsxFile(
  fileName: string,
  sheets: TestXlsxSheetSpec[],
  options: TestXlsxOptions = {}
): File {
  const bytes = buildTestXlsxBytes(sheets, options);
  const copy = bytes.slice().buffer;
  return new File([copy], fileName, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
}

/**
 * Generates minimal OLE2 Compound File Binary bytes (legacy Excel .xls signature).
 */
export function buildLegacyOle2XlsFile(fileName = 'legacy_statement.xls'): File {
  const bytes = new Uint8Array(64);
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  return new File([bytes.buffer], fileName, {
    type: 'application/vnd.ms-excel'
  });
}
