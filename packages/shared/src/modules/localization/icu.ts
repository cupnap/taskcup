import {IntlMessageFormat} from 'intl-messageformat';

export type MessageFields = Record<string, string | number | boolean | Date>;

// Keep template expressions and regex quantifiers literal when passing strings to ICU.
export function packIcuPattern(pattern: string) {
  if (/\{\s*[A-Za-z_]\w*\s*,/.test(pattern)) return pattern;
  return pattern.replace(/\{\{[^{}]+\}\}|\{\d+(?:,\d*)?\}/g, literal => "'" + literal + "'");
}

export function compileIcuMessage(pattern: string, locale: string) {
  return new IntlMessageFormat(pattern, locale, undefined, {ignoreTag: true});
}

const compiledMessages = new Map<string, IntlMessageFormat>();
const maxCompiledMessages = 512;

export function formatIcuMessage(pattern: string, locale: string, fields?: MessageFields): string {
  if (!pattern.includes('{') && !pattern.includes("'")) return pattern;
  const key = locale + '\0' + pattern;
  let compiled = compiledMessages.get(key);
  if (!compiled) {
    compiled = compileIcuMessage(pattern, locale);
    if (compiledMessages.size >= maxCompiledMessages) compiledMessages.delete(compiledMessages.keys().next().value!);
    compiledMessages.set(key, compiled);
  }
  const result = compiled.format(fields);
  return Array.isArray(result) ? result.join('') : String(result);
}
