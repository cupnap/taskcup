// Neutralize formulas before quoting the value using RFC 4180 rules.
export function csvCell(value: string) {
  const text = /^[\s\p{Default_Ignorable_Code_Point}\p{Cc}]*[=+@＝＋＠－|｜-]|^[\t\r\n]/u.test(value) ? "'" + value : value;
  return /[",|\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}
