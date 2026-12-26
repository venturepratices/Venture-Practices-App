/** A plain phone number or number, like +17045550100 or -3. Safe to leave as is. */
const PLAIN_NUMBER = /^[+-]?[\d\s().-]+$/;

/**
 * One CSV cell. Caller names come from HighLevel contacts, which outsiders can
 * fill in through web forms, and a spreadsheet runs a cell that starts with one
 * of these characters as a formula. A leading ' makes it plain text.
 */
export function csvEscape(value: string): string {
  const isFormula = /^[=@\t\r]/.test(value) || (/^[+-]/.test(value) && !PLAIN_NUMBER.test(value));
  const v = isFormula ? `'${value}` : value;
  if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}
