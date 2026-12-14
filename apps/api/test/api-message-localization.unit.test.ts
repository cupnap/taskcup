import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {supportedLocales} from '@taskcup/shared';
import ts from 'typescript';
import {apiMessage} from '../src/core/api-messages';
import german from '../src/core/api-message-locales/de';
import {ApiError} from '../src/core/errors';
import {fieldValidationKeys} from '../src/core/api-message-field-validation';

function template(node: ts.Expression) {
  if (!ts.isObjectLiteralExpression(node)) return node;
  const entry = node.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText() === 'template');
  return entry && ts.isPropertyAssignment(entry) ? entry.initializer : node;
}

function strings(node: ts.Expression, args = new Map<string, ts.Expression>()): string[] {
  node = template(node);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return strings(node.expression, args);
  if (ts.isIdentifier(node)) {
    const value = args.get(node.text);
    return value ? strings(value) : [];
  }
  if (ts.isConditionalExpression(node)) return [...strings(node.whenTrue, args), ...strings(node.whenFalse, args)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return strings(node.left, args).flatMap(left => strings(node.right, args).map(right => left + right));
  return [];
}

function eagerInterpolation(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return eagerInterpolation(node.expression);
  return ts.isTemplateExpression(node) || ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    (ts.isStringLiteralLike(node.left) || ts.isStringLiteralLike(node.right) ||
     eagerInterpolation(node.left) || eagerInterpolation(node.right)) && !strings(node).length;
}

test('API error literals, templates and forwarded helper arguments have catalog keys', () => {
  const src = join(__dirname, '../src');
  const files = readdirSync(src, {recursive: true, withFileTypes: true}).filter(
    file => file.isFile() && file.name.endsWith('.ts') && !file.parentPath.endsWith('/api-message-locales'),
  ).map(file => join(file.parentPath, file.name));
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, types: [], skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const wrappers = new Map<ts.Node, ts.Expression[]>();
  const calls: ts.CallExpression[] = [];
  const missing = new Set<string>();
  const known = new Set([...Object.keys(german), ...fieldValidationKeys]);
  function violation(node: ts.Node, description: string) {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    missing.add(file.fileName.slice(src.length + 1) + ':' + line + ' ' + description);
  }
  function check(values: string[], node: ts.Node) {
    for (const value of values) if (!known.has(value)) violation(node, value);
  }
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isNewExpression(node) && node.expression.getText() === 'ApiError') {
      const argument = node.arguments?.[2];
      if (argument) {
        check(strings(argument), argument);
        for (let host = node.parent; host; host = host.parent) {
          if (!ts.isFunctionDeclaration(host) && !ts.isArrowFunction(host) &&
              !ts.isMethodDeclaration(host) && !ts.isFunctionExpression(host)) continue;
          if (host.parameters.length) wrappers.set(host, [...(wrappers.get(host) ?? []), argument]);
          break;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  for (const path of files) {
    // SCIM returns its own protocol detail before the localized application error path.
    if (!/\/modules\/directory-sync\/scim[^/]*\.ts$/.test(path)) visit(program.getSourceFile(path)!);
  }
  for (const node of calls) {
    if (!node.arguments.some(argument => strings(argument).length || eagerInterpolation(argument))) continue;
    const declaration = checker.getResolvedSignature(node)?.declaration;
    if (!declaration || !wrappers.has(declaration)) continue;
    const args = new Map<string, ts.Expression>();
    declaration.parameters.forEach(({name}, index) => {
      const argument = node.arguments[index];
      if (ts.isIdentifier(name) && argument) args.set(name.text, argument);
    });
    for (const message of wrappers.get(declaration)!) {
      check(strings(message, args), node);
      const argument = ts.isIdentifier(message) ? args.get(message.text) : undefined;
      if (argument && eagerInterpolation(argument))
        violation(node, 'Pass a catalog template and its value separately');
    }
  }
  assert.deepEqual([...missing].sort(), []);
});

test('all built-in API error locales cover the catalog and preserve rendering arguments', () => {
  const source = [...Object.keys(german), ...fieldValidationKeys];
  const argumentsOf = (message: string) => message.match(/\{[a-zA-Z][\w]*\}/g)?.sort() ?? [];
  for (const locale of supportedLocales) {
    const unchanged = [];
    for (const message of source) {
      const localized = apiMessage(message, locale);
      assert.ok(localized.trim(), locale + ' ' + message);
      assert.deepEqual(argumentsOf(localized), argumentsOf(message), locale + ' ' + message);
      assert.doesNotMatch(localized, /[\u0000\u202A-\u202E\u2066-\u2069]/u);
      if (localized === message) unchanged.push(message);
    }
    if (locale === 'en') assert.deepEqual(unchanged, source);
    else assert.deepEqual(unchanged, locale === 'nl' ? ['Conflict'] : [], locale);
  }
});

test('built-in API errors keep the protocol names in their English source', () => {
  const protocolNames = /\b(?:ASCII|CORS|GraphQL|HTTPS|IMAP|JSON|LDAP|SCIM|SMTP|TQL|WebAuthn)\b/g;
  const entries = Object.keys(german).map(source => ({
    source, names: new Set(source.match(protocolNames) ?? []),
  }));
  const mismatches: string[] = [];
  for (const [index, {source, names}] of entries.entries()) {
    const nearbyNames = new Set(entries.slice(Math.max(0, index - 2), index + 3)
      .flatMap(entry => [...entry.names]).filter(name => !names.has(name)));
    for (const locale of supportedLocales) {
      const actual = new Set(apiMessage(source, locale).match(protocolNames) ?? []);
      const missing = [...names].filter(name => !actual.has(name));
      const misplaced = [...actual].filter(name => nearbyNames.has(name));
      if (missing.length || misplaced.length) {
        mismatches.push(`${locale} ${source}: missing [${missing.join(', ')}], misplaced [${misplaced.join(', ')}]`);
      }
    }
  }
  assert.deepEqual(mismatches, []);
});

test('a localized API error keeps machine details and treats a field name as literal data', () => {
  const error = new ApiError(422, 'CUSTOMFIELD_REQUIRED', {
    template: 'Complete the required field: {value}', value: 'Сверка $& {value}',
  }, {field: 'stable-id'});
  assert.equal(error.getStatus(), 422);
  assert.deepEqual(error.withDetails({field: 'stable-id', statusId: 'target'}).localized('ru'), {error: {
    code: 'CUSTOMFIELD_REQUIRED',
    message: 'Заполните обязательное поле «Сверка $& {value}».',
    details: {field: 'stable-id', statusId: 'target'},
  }});
});
