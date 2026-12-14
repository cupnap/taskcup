import {cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';

const [api, output] = process.argv.slice(2);
const nodeModules = join(output, 'node_modules');
const apiRequire = createRequire(resolve(api, 'package.json'));
const zipRequire = createRequire(apiRequire.resolve('yauzl'));
const dependencies = {};

mkdirSync(nodeModules, {recursive: true});
// Text-only PDF parsing supplies its own geometry types. The optional native canvas is unused.
for (const [name, require] of [['pdfjs-dist', apiRequire], ['yauzl', apiRequire], ['pend', zipRequire]]) {
  const manifest = realpathSync(require.resolve(`${name}/package.json`));
  cpSync(dirname(manifest), join(nodeModules, name), {
    recursive: true,
    filter: path => !path.endsWith('.mjs.map'),
  });
  dependencies[name] = JSON.parse(readFileSync(manifest, 'utf8')).version;
}

writeFileSync(join(output, 'package.json'), JSON.stringify({name: '@taskcup/extract', private: true, dependencies}));
