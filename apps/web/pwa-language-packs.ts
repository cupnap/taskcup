import {readdir, readFile} from 'node:fs/promises';
import ts from 'typescript';
import type {Plugin} from 'vite';

const directory = new URL('./src/i18n/packs/', import.meta.url);
const namespaces = {
  'virtual:taskcup-offline-messages': /^pwa[.]/,
  'virtual:taskcup-push-messages': /^notifications[.](?:change[.]|push[.]newNotification$)/,
} as const;

function selectMessages(
  source: string,
  prefix: RegExp,
  readValue: (node: ts.Expression) => ts.Expression | undefined,
  namespace = '',
): Record<string, string> {
  const document = ts.createSourceFile('language-pack.ts', source, ts.ScriptTarget.Latest);
  const messages: Record<string, string> = {};
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && (ts.isStringLiteral(node.name) || ts.isIdentifier(node.name))) {
      const key = namespace + node.name.text;
      const value = readValue(node.initializer);
      if (prefix.test(key) && value && ts.isStringLiteral(value)) messages[key] = value.text;
    }
    ts.forEachChild(node, visit);
  }
  visit(document);
  return messages;
}

export function selectPackMessages(source: string, prefix: RegExp): Record<string, string> {
  return selectMessages(source, prefix, value => value);
}

const baseNamespaces = {
  'virtual:taskcup-offline-messages': 'pwa',
  'virtual:taskcup-push-messages': 'notifications',
} as const;

export async function standaloneLanguagePacks(name: keyof typeof namespaces) {
  // Include only the messages used by the standalone offline and worker builds.
  const files = (await readdir(directory)).filter(filename => filename.endsWith('.ts')).sort();
  const packs = await Promise.all(files.map(async filename => [
    filename.slice(0, -3),
    selectPackMessages(await readFile(new URL(filename, directory), 'utf8'), namespaces[name]),
  ] as const));
  const namespace = baseNamespaces[name];
  const source = await readFile(new URL('./src/modules/' + namespace + '/messages.ts', import.meta.url), 'utf8');
  const base = (index: 0 | 1) => selectMessages(source, namespaces[name],
    value => ts.isArrayLiteralExpression(value) ? value.elements[index] : undefined, namespace + '.');
  return {en: base(1), ru: base(0), ...Object.fromEntries(packs)};
}

export function pwaLanguagePacks(): Plugin {
  return {
    name: 'taskcup-pwa-language-packs',
    resolveId(id) {
      if (Object.hasOwn(namespaces, id)) return '\0' + id;
    },
    async load(id) {
      const name = id.slice(1) as keyof typeof namespaces;
      if (id[0] !== '\0' || !Object.hasOwn(namespaces, name)) return;
      return 'export default ' + JSON.stringify(await standaloneLanguagePacks(name));
    },
  };
}
