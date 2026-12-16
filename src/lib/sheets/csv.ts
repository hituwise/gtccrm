/**
 * RFC-4180 CSV reader used for Google Sheets' CSV export.
 *
 * The contacts importer has its own line-based parser
 * (`@/lib/contacts/parse-contact-csv`) because it also handles
 * delimiter sniffing for uploaded files. Google's export is always
 * comma-separated and *can* contain quoted newlines (a multi-line cell
 * is common in lead sheets), which a line-based parser would split
 * incorrectly — hence this small dedicated reader.
 */

/** Parse CSV text into a matrix of cells. Never throws. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  // Strip a UTF-8 BOM so the first header doesn't become "\uFEFFName".
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }

    if (char === ',') {
      row.push(field);
      field = '';
      continue;
    }

    if (char === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }

    if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }

    field += char;
  }

  // Flush the last field/row unless the file ended on a line break.
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}
