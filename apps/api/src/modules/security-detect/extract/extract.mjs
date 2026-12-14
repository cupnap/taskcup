// Document text extraction for DLP. The parent starts this file under the Node permission
// model (no writes, child processes, workers or addons) with memory and time limits.
// Parsers are loaded from the absolute paths the parent passes, inside the readable roots.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import {Budget,Refused} from './limits.mjs';
import {ExtractedText} from './output.mjs';
import {classify,decodeText,printableRuns} from './bytes.mjs';
import {compound} from './compound.mjs';
import {archive} from './archive.mjs';
import {pdf} from './pdf.mjs';

const refuse = () => { throw new Error('Network access is disabled for document extraction'); };
for (const target of [net,tls]) { target.connect = refuse; target.createConnection = refuse; }
net.Socket.prototype.connect = refuse;
for (const target of [http,https]) { target.request = refuse; target.get = refuse; }
dns.lookup = refuse;
dns.resolve = refuse;
globalThis.fetch = refuse;
globalThis.WebSocket = undefined;

const limits = JSON.parse(process.argv[2] ?? '{}');

async function input() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function context(output) {
  const budget = new Budget(limits);
  const self = {budget,output,limits,nested:undefined};
  // A file inside a file is read like the outer one, until the nesting limit; below it the
  // part is reported as unchecked. Nested parse failures leave a gap, not a failed document.
  self.nested = async (bytes,depth) => {
    if (depth>budget.maxDepth) { output.mark('embeddedDocument'); output.section(printableRuns(bytes)); return; }
    const kind = classify(bytes);
    try {
      if (kind==='zip') await archive(self,bytes,depth);
      else if (kind==='pdf') await pdf(self,bytes,depth);
      else if (kind==='text') output.section(decodeText(bytes));
      else if (kind==='cfb') await compound(self,bytes,part=>self.nested(part,depth+1));
      else if (kind==='binary') output.section(printableRuns(bytes));
    } catch (error) {
      if (!(error instanceof Refused) || error.reason==='limitsExceeded') throw error;
      output.mark('embeddedDocument');
      output.section(printableRuns(bytes));
    }
  };
  return self;
}

try {
  const buffer = await input();
  const output = new ExtractedText(limits.maxText ?? 2_000_000);
  const self = context(output);
  const kind = classify(buffer);
  let pages;
  if (kind==='pdf') pages = await pdf(self,buffer,0);
  else if (kind==='zip') await archive(self,buffer,0);
  else if (kind==='cfb') await compound(self,buffer,part=>self.nested(part,1));
  else throw new Refused('unsupportedType');
  process.stdout.write(JSON.stringify({ok:true,text:output.text(),truncated:output.truncated || output.besideCut || !!pages,pages,
    gap:output.gap(),images:output.images || undefined}));
} catch (error) {
  if (!(error instanceof Refused)) process.stderr.write(String(error?.stack ?? error)+'\n');
  process.stdout.write(JSON.stringify({ok:false,reason:error instanceof Refused ? error.reason : 'parseError'}));
}
