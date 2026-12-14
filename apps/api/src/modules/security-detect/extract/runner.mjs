// Runs extract.mjs for one document in its own process under the Node permission model:
// it may read only the parser code and the packages it loads.
import {realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runIsolated} from './isolate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = join(here,'../../../../package.json');
const require = createRequire(manifest);
const script = join(here,'extract.mjs');
const yauzl = realpathSync(require.resolve('yauzl'));
const pdfjs = realpathSync(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
const pend = realpathSync(createRequire(yauzl).resolve('pend'));
const readable = [here,manifest,dirname(dirname(dirname(pdfjs))),dirname(dirname(yauzl)),dirname(pend)];

export function documentRunner({memoryMb,residentMb,timeoutMs,limits={}}) {
  const parsers = JSON.stringify({...limits,yauzl,pdfjs});
  const args = ['--max-old-space-size='+memoryMb,'--disallow-code-generation-from-strings',
    '--permission',...readable.map(path=>'--allow-fs-read='+path),script,parsers];
  return input => runIsolated({args,input,timeoutMs,rssLimitBytes:residentMb*1024*1024});
}
