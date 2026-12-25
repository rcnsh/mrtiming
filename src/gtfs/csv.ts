/**
 * Parse a GTFS CSV file into one record per row, keyed by the header row.
 * Handles RFC 4180 quoting, CRLF and a leading BOM. LTA's train feed has no
 * quoted fields today, but GTFS allows them.
 */
export function parseCsv(text: string): Record<string, string>[] {
  const rows = parseRows(text);
  const header = rows.shift(); // trimming its names takes off a BOM
  if (!header) return [];
  const out: Record<string, string>[] = [];
  for (const row of rows) {
    if (row.length === 1 && row[0] === "") continue;
    const rec: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) rec[header[i]!.trim()] = (row[i] ?? "").trim();
    out.push(rec);
  }
  return out;
}

function parseRows(text: string): string[][] {
  // LTA's files have no quotes, and splitting is several times faster.
  if (!text.includes('"')) return text.split(/\r?\n|\r/).map((line) => line.split(","));
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
