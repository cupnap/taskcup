import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {test} from 'node:test';
import {physicalCoordinate} from './logical-direction-exceptions.mjs';
import {cssDirections, inlineDirections} from './logical-directions.mjs';

test('physical directions are detected in CSS declarations and JSX styles', () => {
  const css = '.left { /* right:0; */ padding-left:8px; text-align:right; margin:0 6px 0 2px } .rtl { inset-inline-end:0; text-align:start; padding: 9px var(--side) max(9px, env(safe-area-inset-bottom)) }';
  assert.deepEqual(cssDirections(css).map(item => item.property), ['padding-left', 'text-align', 'margin']);
  const jsx = 'const route = {left:20}; const offset = {marginRight:8, textAlign:"left", insetInlineStart:0}; const el = <div style={offset} />;';
  assert.deepEqual(inlineDirections('fixture.tsx', jsx).map(item => item.property), ['margin-right', 'text-align']);
});

test('web styles use logical inline directions', async () => {
  const root = new URL('../apps/web/src/', import.meta.url);
  const violations = [];
  for (const file of (await readdir(root, {recursive: true})).sort()) {
    if (!/\.(?:css|tsx?)$/.test(file) || /\.test\./.test(file)) continue;
    const source = await readFile(new URL(file, root), 'utf8');
    const findings = file.endsWith('.css') ? cssDirections(source) : inlineDirections(file, source);
    for (const {at, property} of findings) {
      if (physicalCoordinate(file, source, at)) continue;
      const line = source.slice(0, at).split('\n').length;
      violations.push(file + ':' + line + ' ' + property);
    }
  }
  assert.deepEqual(violations, []);
});
