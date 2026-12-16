import {uploadId} from './upload-id';

// The Linear editor stores a dropped file as a Markdown image or link to uploads.linear.app. Such a file is
// not an Attachment entity; the address needs a Linear login, so the file moves with the text that embeds it.
// https://linear.app/developers/file-storage-authentication
export type LinearUpload={id:string;reference:string;url:string;name:string};

const address=/https?:\/\/[^\s()<>"'\[\]]+/giu;
const labelled=/!?\[([^\]\n]{0,255})\]\(\s*<?(https?:\/\/[^\s()<>"'\[\]]+)>?/giu;

export function uploadReference(url:string) {
  try {
    const parsed=new URL(url);
    return parsed.origin+parsed.pathname;
  } catch {return undefined;}
}

function fileName(label:string|undefined,reference:string) {
  const clean=(value:string)=>Array.from(value.replace(/[\0-\x1f\x7f/\\]/gu,'_').trim()).slice(0,255).join('');
  const segment=reference.slice(reference.lastIndexOf('/')+1);
  let decoded=segment;
  try {decoded=decodeURIComponent(segment);} catch { /* A malformed escape keeps the raw segment. */ }
  return clean(label??'') || clean(decoded) || 'attachment';
}

export function linearUploads(markdown:string|null|undefined,isUpload:(url:string)=>boolean):LinearUpload[] {
  const found=new Map<string,LinearUpload>();
  const add=(url:string,label?:string)=>{
    const reference=isUpload(url)?uploadReference(url):undefined;
    if (!reference || found.has(reference)) return;
    found.set(reference,{id:uploadId(reference),reference,url,name:fileName(label,reference)});
  };
  for (const [,label,url] of (markdown??'').matchAll(labelled)) add(url!,label);
  for (const [url] of (markdown??'').matchAll(address)) add(url);
  return [...found.values()];
}

export function replaceUploads(markdown:string,isUpload:(url:string)=>boolean,replace:(reference:string,url:string)=>string) {
  return markdown.replace(address,url=>{
    const reference=isUpload(url)?uploadReference(url):undefined;
    return reference?replace(reference,url):url;
  });
}
