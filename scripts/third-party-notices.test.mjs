import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {dependencyNotices} from './third-party-notices.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'taskcup-notices-'));
  t.after(() => rmSync(root, {force:true, recursive:true}));
  function write(directory, manifest, files = {}) {
    const path = join(root, directory);
    mkdirSync(path, {recursive:true});
    writeFileSync(join(path, 'package.json'), JSON.stringify(manifest));
    for (const [file, content] of Object.entries(files)) {
      const location = join(path, file);
      mkdirSync(dirname(location), {recursive:true});
      writeFileSync(location, content);
    }
  }
  return {root, write};
}

test('includes installed direct and transitive dependencies with their original notices', t => {
  const {root, write} = fixture(t);
  write('.', {dependencies:{font:'1', pdf:'1'}, devDependencies:{tool:'1'}, optionalDependencies:{otherPlatform:'1'}});
  write('node_modules/pdf', {name:'pdf', version:'1.0.0', license:'Apache-2.0', dependencies:{xml:'1'}}, {
    LICENSE:'Apache license text', NOTICE:'PDF copyright and notices',
    'standard_fonts/LICENSE_FONT':'Copyright and terms for a nested font',
  });
  write('node_modules/font', {name:'font', version:'1.0.0', license:'OFL-1.1'}, {OFL:'Font copyright and license'});
  write('node_modules/xml', {name:'xml', version:'1.0.0', license:'BSD-2-Clause OR MIT'}, {LICENSE:'XML copyright and license'});
  write('node_modules/tool', {name:'tool', version:'1.0.0', license:'Proprietary'});
  const output = dependencyNotices(root);
  for (const content of ['PDF copyright and notices', 'Font copyright and license', 'XML copyright and license',
    'Copyright and terms for a nested font']) {
    assert.ok(output.includes(content), content);
  }
  assert.doesNotMatch(output, /otherPlatform|tool 1/);
  assert.ok(output.indexOf('font 1.0.0') < output.indexOf('pdf 1.0.0'));
});

test('preserves the independent copyright notices carried by font metrics', t => {
  const {root, write} = fixture(t);
  write('.', {dependencies:{pdf:'1'}});
  write('node_modules/pdf', {name:'pdf', version:'1.0.0', license:'MIT'}, {
    LICENSE:'MIT license text',
    'data/Font.afm':'StartFontMetrics 4.1\nComment Copyright Example Font Authors\nNotice Example Font trademark\nCharWidth 80\n',
  });
  const notices = dependencyNotices(root);
  assert.match(notices, /Comment Copyright Example Font Authors/);
  assert.match(notices, /Notice Example Font trademark/);
  assert.doesNotMatch(notices, /CharWidth/);
});

test('preserves a package README license section without bundling unrelated instructions', t => {
  const {root, write} = fixture(t);
  write('.', {dependencies:{package:'1'}});
  write('node_modules/package', {name:'package', version:'1.0.0', license:'MIT', repository:'https://example.test/source'}, {
    'README.md':'# Package\n\n## Installation\n\nInstall unrelated tools.\n\n## Licensing\n\nSee the package license.\n\n' +
      '### Bundled assets\n\nThe logos retain their licenses.\n\n## Usage\n\nFollow unrelated instructions.\n',
  });
  const notices = dependencyNotices(root);
  assert.match(notices, /See the package license/);
  assert.match(notices, /The logos retain their licenses/);
  assert.doesNotMatch(notices, /unrelated/);
});

test('identifies an undeclared MIT license only when the complete permission terms match', t => {
  const {root, write} = fixture(t);
  const license = readFileSync(new URL('../examples/LICENSE', import.meta.url), 'utf8');
  write('.', {dependencies:{package:'1'}});
  const manifest = {name:'package', version:'1.0.0'};
  write('node_modules/package', manifest, {LICENSE:license});
  assert.match(dependencyNotices(root), /package 1\.0\.0\nLicense: MIT/);
  write('node_modules/package', manifest, {LICENSE:license + '\nCommercial use is prohibited.\n'});
  assert.throws(() => dependencyNotices(root), /package 1\.0\.0.*license/i);
});

test('the office fixtures retain the license of the DejaVu font embedded in their PDFs', () => {
  const directory = new URL('../apps/api/test/fixtures/office-files/', import.meta.url);
  const fixture = readFileSync(new URL('plain.pdf', directory));
  assert.ok(fixture.includes(Buffer.from('+DejaVuSerif')));
  const license = readFileSync(new URL('DEJAVU-LICENSE.txt', directory), 'utf8');
  assert.match(license, /Copyright \(c\) 2003 by Bitstream, Inc\./);
  assert.match(license, /The above copyright and trademark notices and this permission notice/);
});

for (const [label, license, files, pattern] of [
  ['missing declaration', undefined, {}, /package 1\.0\.0.*license/i],
  ['missing text', 'MIT', {}, /package 1\.0\.0.*license text/i],
  ['empty text', 'MIT', {LICENSE:'\n'}, /package 1\.0\.0.*license text/i],
  ['incompatible declaration', 'GPL-2.0-only OR SEE-LICENSE', {LICENSE:'text'}, /package 1\.0\.0.*incompatible/i],
  ['incompatible cumulative terms', 'MIT AND (GPL-2.0-only OR Unlicense-unknown)', {LICENSE:'text'}, /package 1\.0\.0.*incompatible/i],
  ['unreviewed custom terms', 'SEE LICENSE IN license.md', {'license.md':'custom terms'}, /package 1\.0\.0.*incompatible/i],
  ['malformed terms', 'MIT OR )', {LICENSE:'text'}, /package 1\.0\.0.*incompatible/i],
]) {
  test(`fails when a distributed dependency has ${label}`, t => {
    const {root, write} = fixture(t);
    write('.', {dependencies:{package:'1'}});
    write('node_modules/package', {name:'package', version:'1.0.0', license}, files);
    assert.throws(() => dependencyNotices(root), pattern);
  });
}
