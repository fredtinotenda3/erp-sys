// A small RFC 4180 CSV reader for data import: quoted fields (with "" escapes and embedded commas
// and newlines), CRLF or LF line ends, a leading UTF-8 BOM, comma or semicolon separators (detected
// from the header row, for spreadsheet exports in locales that use a decimal comma). Blank lines are
// skipped. Pure: no I/O, so it is unit-testable.

export interface ParsedCsv {
  headers: string[];
  /** Data rows (header excluded), each with its 1-based line number in the file for error messages. */
  rows: { line: number; values: string[] }[];
}

export class CsvError extends Error {}

export function parseCsv(text: string, opts: { maxRows?: number } = {}): ParsedCsv {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const records: { line: number; values: string[] }[] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  let line = 1;
  let rowLine = 1;
  let fieldStarted = false;
  const endField = () => {
    row.push(field);
    field = "";
    fieldStarted = false;
  };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0]!.trim() === "")) records.push({ line: rowLine, values: row });
    row = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else {
        if (c === "\n") line++;
        field += c;
      }
      continue;
    }
    if (c === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (c === sep) endField();
    else if (c === "\r" && src[i + 1] === "\n") continue;
    else if (c === "\n" || c === "\r") {
      endRow();
      line++;
      rowLine = line;
      if (opts.maxRows && records.length > opts.maxRows + 1) throw new CsvError(`The file has more than ${opts.maxRows} rows; split it into smaller files`);
    } else {
      field += c;
      fieldStarted = true;
    }
  }
  if (inQuotes) throw new CsvError(`Line ${rowLine}: a quoted value is never closed`);
  if (field !== "" || row.length) endRow();
  if (records.length === 0) throw new CsvError("The file is empty");
  const headers = records[0]!.values.map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  if (opts.maxRows && records.length - 1 > opts.maxRows) throw new CsvError(`The file has more than ${opts.maxRows} rows; split it into smaller files`);
  return { headers, rows: records.slice(1) };
}
