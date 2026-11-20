/**
 * Tiny CSV writer with a stable column order (confidence-study R2.4).
 *
 * The study's CSV is the source of truth (design.md): the author recomputes
 * correlations from it independently, so the column order must be fixed and the
 * header emitted first. Fields are escaped per RFC 4180: any field containing a
 * comma, double-quote, CR or LF is wrapped in double-quotes, and embedded
 * double-quotes are doubled.
 *
 * Node script only (studies/); imports nothing from the app or src/core.
 */

/** A CSV row keyed by column name; values are stringified before escaping. */
export type CsvRow = Readonly<Record<string, string | number | boolean>>;

/** Escape a single field for RFC 4180 output. */
function escapeField(value: string | number | boolean): string {
  const s = String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Join one record's fields in `header` order into a CSV line. */
function formatLine(header: readonly string[], get: (col: string) => string | number | boolean): string {
  return header.map((col) => escapeField(get(col))).join(",");
}

/**
 * Produce CSV text: the header line first, then one line per row, columns in
 * `header` order (R2.4). Missing keys in a row become empty fields, so every
 * line has the same column count. Lines are separated by `\n`, with a trailing
 * newline. The header column order is taken verbatim from `header` and is the
 * stable contract for the file.
 */
export function toCsv(header: readonly string[], rows: readonly CsvRow[]): string {
  if (header.length === 0) throw new RangeError("CSV needs at least one column");
  const lines: string[] = [];
  lines.push(formatLine(header, (col) => col)); // header row: names verbatim
  for (const row of rows) {
    lines.push(
      formatLine(header, (col) => (Object.prototype.hasOwnProperty.call(row, col) ? row[col]! : "")),
    );
  }
  return lines.join("\n") + "\n";
}
