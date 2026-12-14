// PDF text as a reader can reach it: page text, annotations and form values, document
// metadata and outline, scripts, attached files and anything appended after the end marker.
import {pathToFileURL} from 'node:url';
import {Refused} from './limits.mjs';
import {classify,decodeText,printableRuns} from './bytes.mjs';
import {scanStreams,trailingData} from './pdf-streams.mjs';

// Text extraction needs no rendering; these stand in for the browser geometry types pdf.js expects.
class Matrix {
  constructor(values) { [this.a,this.b,this.c,this.d,this.e,this.f] = Array.isArray(values) && values.length===6 ? values : [1,0,0,1,0,0]; }
  multiplySelf() { return this; } preMultiplySelf() { return this; } translateSelf() { return this; }
  scaleSelf() { return this; } invertSelf() { return this; } translate() { return new Matrix(); } scale() { return new Matrix(); }
}
globalThis.DOMMatrix ??= Matrix;
globalThis.ImageData ??= class { constructor(width,height) { this.width = width; this.height = height; } };
globalThis.Path2D ??= class { addPath() {} };

// pdf.js inserts its own spaces where the layout has gaps; items of one line join as drawn,
// so a font change in the middle of a word does not split it.
async function pageText(page,output) {
  const reader = page.streamTextContent().getReader();
  const line = [];
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      for (const item of value.items) {
        if (!('str' in item)) continue;
        line.push(item.str);
        if (item.hasEOL) line.push('\n');
      }
    }
  } finally {
    await reader.cancel();
  }
  return output.section(line.join(''));
}

const strings = (value,depth=0) => {
  if (depth>4 || value==null) return [];
  if (typeof value==='string') return [value];
  if (Array.isArray(value)) return value.flatMap(item=>strings(item,depth+1));
  if (typeof value==='object') return Object.values(value).flatMap(item=>strings(item,depth+1));
  return [];
};
const annotationKeys = ['contentsObj','titleObj','richText','fieldValue','defaultFieldValue','alternativeText','textContent',
  'overlaidText','options','url','unsafeUrl','actions','fieldName'];

async function annotations(document,page,output,attach) {
  for (const annotation of await page.getAnnotations({intent:'display'})) {
    output.section(annotationKeys.flatMap(key=>strings(annotation[key])).join('\n'));
    if (annotation.fileId && annotation.file) {
      const content = await document.getAttachmentContent(annotation.fileId);
      if (content) await attach(content);
    }
  }
}

async function documentText(document,output,attach) {
  const meta = await document.getMetadata().catch(()=>null);
  output.section(strings(meta?.info).join('\n'));
  output.section(strings(meta?.metadata?.getAll?.()).join('\n'));
  const outline = await document.getOutline().catch(()=>null);
  const titles = [];
  const walk = (items,depth=0) => { for (const item of items ?? []) { titles.push(item.title); if (depth<32) walk(item.items,depth+1); } };
  walk(outline);
  output.section(titles.join('\n'));
  output.section(strings(await document.getFieldObjects().catch(()=>null)).join('\n'));
  output.section(strings(await document.getJSActions().catch(()=>null)).join('\n'));
  const attachments = await document.getAttachments().catch(()=>null);
  for (const id of attachments?.keys() ?? []) {
    const content = await document.getAttachmentContent(id);
    if (content) await attach(content);
  }
}

function appended(bytes,output) {
  const tail = trailingData(bytes);
  if (!tail.length) return;
  output.section(classify(tail)==='text' ? decodeText(tail) : printableRuns(tail));
}

export async function pdf(context,buffer,depth) {
  const {budget,output,limits,nested} = context;
  const streams = scanStreams(buffer,budget);
  if (streams.images) output.images = true;
  const {getDocument} = await import(pathToFileURL(limits.pdfjs).href);
  const task = getDocument({data:new Uint8Array(buffer),disableFontFace:true,useSystemFonts:false,
    stopAtErrors:true,verbosity:0});
  const attach = content => nested(Buffer.from(content),depth+1);
  let pages;
  try {
    const document = await task.promise;
    let checked = 0;
    const limit = Math.min(document.numPages,limits.maxPages ?? 500);
    for (let number=1;number<=limit && !output.truncated;number++) {
      const page = await document.getPage(number);
      if (!await pageText(page,output)) break;
      await annotations(document,page,output,attach);
      checked++;
    }
    await documentText(document,output,attach);
    if (checked<document.numPages) pages = {checked,total:document.numPages};
  } catch (error) {
    // A password to open the document: its streams stay encrypted, only the mark tells about it.
    if (error?.name==='PasswordException') output.mark('encrypted');
    else throw error instanceof Refused ? error : new Refused('parseError');
  } finally {
    await task.destroy();
  }
  output.section(streams.text);
  appended(buffer,output);
  return pages;
}
