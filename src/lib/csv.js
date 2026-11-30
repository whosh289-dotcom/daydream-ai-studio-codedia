const NEEDS_QUOTES = /[",\r\n]/;

const escapeCell = (value) => {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Excel-openable CSV with a UTF-8 BOM so multilingual rows load correctly. */
export function rowsToCsv(rows, columns) {
  const names = Array.isArray(columns) && columns.length
    ? columns
    : Array.from(
        new Set(
          (Array.isArray(rows) ? rows : [])
            .flatMap((row) => Object.keys(row || {}).filter((key) => key !== '__row')),
        ),
      );

  const lines = [
    names,
    ...(Array.isArray(rows) ? rows : []).map((row) => names.map((name) => row?.[name] ?? '')),
  ];
  return `\uFEFF${lines.map((line) => line.map(escapeCell).join(',')).join('\r\n')}\r\n`;
}
