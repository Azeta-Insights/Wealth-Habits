import { extractWorkbookSheetsFromXlsxBuffer, ParsedWorkbookSheet } from './xlsxOoxmlReader';
import { isStatementImportError } from './statementNormalization';
import type { StatementImportStage } from '../types';

export interface ExcelWorkerRequest {
  id: number;
  buffer: ArrayBuffer;
  fileName: string;
}

export type ExcelWorkerResponse =
  | {
      id: number;
      ok: true;
      sheets: ParsedWorkbookSheet[];
    }
  | {
      id: number;
      ok: false;
      error: {
        message: string;
        stage?: StatementImportStage;
        code?: string;
      };
    };

const workerSelf = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ExcelWorkerRequest>) => void) | null;
  postMessage: (message: ExcelWorkerResponse) => void;
};

workerSelf.onmessage = (event: MessageEvent<ExcelWorkerRequest>) => {
  const { id, buffer, fileName } = event.data;
  try {
    const sheets = extractWorkbookSheetsFromXlsxBuffer(new Uint8Array(buffer), fileName);
    workerSelf.postMessage({ id, ok: true, sheets });
  } catch (err) {
    if (isStatementImportError(err)) {
      workerSelf.postMessage({
        id,
        ok: false,
        error: {
          message: err.message,
          stage: err.stage,
          code: err.code
        }
      });
    } else {
      workerSelf.postMessage({
        id,
        ok: false,
        error: {
          message:
            err instanceof Error
              ? err.message
              : 'This Excel (.xlsx) file could not be opened. Try re-exporting it as .xlsx or .csv from your bank.',
          stage: 'file_validation',
          code: 'corrupt_excel'
        }
      });
    }
  }
};
