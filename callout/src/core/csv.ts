/** Reads a CSV file into one record per row. Header names are lower-cased and stripped of punctuation. */
export function readCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/, "");
  const split = /^[^\n"]*\t/.test(source) ? "\t" : ",";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (source[i + 1] === '"') cell += source[++i];
      else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === split) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && source[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((c) => c.trim()));
  if (!head) return [];
  const names = head.map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
  return body.map((r) => Object.fromEntries(names.map((n, i) => [n, (r[i] ?? "").trim()])));
}

/** A cell that starts like a formula is quoted, so a spreadsheet shows it instead of running it. */
export function writeCsv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map((c) => {
    const text = typeof c === "string" && /^[=+\-@\t\r]/.test(c) ? `'${c}` : String(c);
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(",")).join("\r\n") + "\r\n";
}
