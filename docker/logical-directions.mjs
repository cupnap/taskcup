import ts from 'typescript';

const physicalProperty = /^(?:left|right|(?:margin|padding|border|scroll-margin|scroll-padding)-(?:left|right)(?:-(?:width|style|color))?|border-(?:top|bottom)-(?:left|right)-radius)$/;
const physicalValue = /^(?:left|right)\b/i;

function shorthandPositions(name, value) {
  let depth = 0;
  const tokens = value.trim().replace(/[()\s]/g, character => {
    if (character === '(') depth++;
    if (character === ')') depth--;
    return depth > 0 && /\s/.test(character) ? '\u0000' : character;
  }).split(/\s+/);
  if (name === 'border-radius') {
    const [startStart, startEnd = startStart, endEnd = startStart, endStart = startEnd] = tokens;
    return startStart !== startEnd || endEnd !== endStart;
  }
  return tokens.length === 4 && tokens[1] !== tokens[3];
}

function physical(name, value) {
  if (physicalProperty.test(name)) return true;
  if (/^(?:text-align(?:-last)?|float|clear)$/.test(name)) return physicalValue.test(value);
  if (/^(?:margin|padding|inset|scroll-margin|scroll-padding)$/.test(name)) return shorthandPositions(name, value);
  return name === 'border-radius' && value.split('/').some(radii => shorthandPositions(name, radii));
}

export function cssDirections(source) {
  const clean = source.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, match => match.replace(/[^\n]/g, ' '));
  return [...clean.matchAll(/([;{])\s*([a-z-]+)\s*:\s*([^;{}]+)(?=[;}])/gi)]
    .filter(([, , name, value]) => physical(name.toLowerCase(), value.trim().replace(/\s*!important$/i, '')))
    .map(match => ({at: match.index + match[0].indexOf(match[2]), property: match[2]}));
}

export function inlineDirections(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const styles = new Map();
  const violations = new Map();
  function findVariables(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      styles.set(node.name.text, node.initializer);
      if (node.type?.getText(ast).endsWith('CSSProperties')) inspectStyles(node.initializer);
    }
    ts.forEachChild(node, findVariables);
  }
  function inspectStyles(node) {
    if (ts.isObjectLiteralExpression(node)) {
      for (const entry of node.properties) {
        if (ts.isSpreadAssignment(entry)) {
          inspectStyles(entry.expression);
          continue;
        }
        if (!ts.isPropertyAssignment(entry) && !ts.isShorthandPropertyAssignment(entry)) continue;
        const property = entry.name.getText(ast).replace(/^['"]|['"]$/g, '').replace(/[A-Z]/g, str => '-' + str.toLowerCase());
        const value = ts.isPropertyAssignment(entry) && ts.isStringLiteralLike(entry.initializer) ? entry.initializer.text : '';
        if (physical(property, value)) {
          const at = entry.name.getStart(ast);
          violations.set(at, {at, property});
        }
      }
    } else if (ts.isIdentifier(node)) {
      const initializer = styles.get(node.text);
      if (initializer && ts.isObjectLiteralExpression(initializer)) inspectStyles(initializer);
    } else if (ts.isConditionalExpression(node)) {
      inspectStyles(node.whenTrue);
      inspectStyles(node.whenFalse);
    } else if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
      inspectStyles(node.expression);
    }
  }
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(ast) === 'style' &&
        node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      inspectStyles(node.initializer.expression);
    }
    if ((ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) && node.type.getText(ast).endsWith('CSSProperties')) {
      inspectStyles(node.expression);
    }
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'Object.assign' &&
        node.arguments[0]?.getText(ast).endsWith('.style')) {
      node.arguments.slice(1).forEach(inspectStyles);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) && node.left.expression.getText(ast).endsWith('.style')) {
      const at = node.left.name.getStart(ast);
      const property = node.left.name.text.replace(/[A-Z]/g, str => '-' + str.toLowerCase());
      if (physical(property, ts.isStringLiteralLike(node.right) ? node.right.text : '')) violations.set(at, {at, property});
    }
    ts.forEachChild(node, visit);
  }
  findVariables(ast);
  visit(ast);
  return [...violations.values()].sort((a, b) => a.at - b.at);
}
