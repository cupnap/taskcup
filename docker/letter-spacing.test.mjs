import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {test} from 'node:test';
import ts from 'typescript';

test('web styles restrict letter spacing to the tracking-safe interface scripts', async () => {
  const root = new URL('../apps/web/src/', import.meta.url);
  const violations = [];
  for (const file of await readdir(root, {recursive: true})) {
    if (!file.endsWith('.css')) continue;
    const source = await readFile(new URL(file, root), 'utf8');
    for (const match of source.matchAll(/\bletter-spacing\s*:\s*([^;{}]+);/g)) {
      if (!/^(?:normal|0|var\(--tracking-[a-z-]+, normal\))$/.test(match[1].trim())) {
        violations.push(file + ' ' + match[0]);
      }
    }
  }
  assert.deepEqual(violations, []);
});

const quantity = /(?:^|\.)(?:\w*(?:Count|Total|Length)|count|total|length|size|quantity)$/;

function isNumberCondition(node) {
  if (!ts.isBinaryExpression(node)) return false;
  const {left, operatorToken, right} = node;
  return [
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken,
  ].includes(operatorToken.kind) &&
    (ts.isNumericLiteral(right) && right.text === '1' && quantity.test(left.getText()) ||
     ts.isNumericLiteral(left) && left.text === '1' && quantity.test(right.getText()));
}

function textChoice(node) {
  if (ts.isParenthesizedExpression(node)) return textChoice(node.expression);
  if (ts.isStringLiteralLike(node)) return /\p{L}/u.test(node.text);
  if (ts.isCallExpression(node)) return /^(?:t|translate|lookup)$/.test(node.expression.getText());
  if (ts.isTemplateExpression(node)) return /\p{L}/u.test(node.head.text + node.templateSpans.map(span => span.literal.text).join(''));
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return textChoice(node.left) || textChoice(node.right);
  return false;
}

test('server and web render plural forms through ICU messages', async () => {
  const violations = [];
  for (const app of ['api', 'web']) {
    const root = new URL('../apps/' + app + '/src/', import.meta.url);
    for (const file of await readdir(root, {recursive: true})) {
      if (!/\.[jt]sx?$/.test(file) || /\.test\./.test(file) || file.startsWith('i18n/packs/')) continue;
      const source = await readFile(new URL(file, root), 'utf8');
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      function visit(node) {
        if (ts.isPropertyAccessExpression(node) && node.expression.getText() === 'Intl' && node.name.text === 'PluralRules' ||
            ts.isConditionalExpression(node) && isNumberCondition(node.condition) && textChoice(node.whenTrue) && textChoice(node.whenFalse)) {
          violations.push(app + '/' + file + ':' + (ast.getLineAndCharacterOfPosition(node.getStart()).line + 1));
        }
        ts.forEachChild(node, visit);
      }
      visit(ast);
    }
  }
  assert.deepEqual(violations, []);
});

function binaryLocaleChoice(condition) {
  if (ts.isParenthesizedExpression(condition)) return binaryLocaleChoice(condition.expression);
  if (!ts.isBinaryExpression(condition) || ![
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ].includes(condition.operatorToken.kind)) return false;
  const locale = node => ts.isStringLiteralLike(node) && (node.text === 'en' || node.text === 'ru');
  const language = node => /(?:^|\.)(?:language|locale)$/.test(node.getText());
  return locale(condition.left) && language(condition.right) || locale(condition.right) && language(condition.left);
}

test('server locale branches use catalogs for user-facing text and titles', async () => {
  const root = new URL('../apps/api/src/', import.meta.url);
  const violations = [];
  // These two catalog readers resolve their localized entry before applying the fallback.
  const catalogReaders = new Set(['modules/mail/messages.ts', 'modules/mail/template.ts']);
  for (const file of await readdir(root, {recursive: true})) {
    if (!file.endsWith('.ts') || catalogReaders.has(file)) continue;
    const source = await readFile(new URL(file, root), 'utf8');
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (ts.isConditionalExpression(node) && binaryLocaleChoice(node.condition)) {
        violations.push(file + ':' + (ast.getLineAndCharacterOfPosition(node.getStart()).line + 1));
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  assert.deepEqual(violations, []);
});
