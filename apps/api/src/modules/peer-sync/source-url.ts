import {secretParameter} from './source-url-names';

// Links a source attaches may carry access to what they open: a login, a signed download, a personal token. Such a link would
// hand that access to every reader of the issue.
const maxLayers=5,hidden='…',longestQuery=2000;
// Browsers open `https:host` and `https:\\host` as well as `https://host`.
const address=/(?:https?|ftp|wss?):[\\/]*[^\s\\/]|[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/]|(?<![^\s("'<[])(?:\/\/[^\s/]|(?:[\p{L}\d-]{1,63}\.){1,10}\p{L}{2,24}(?::\d{1,5})?[/?#]\S)/iu;
// What opens an address and the part of it before the path. Two slashes inside a path open one only with a login and a password.
const authorities=/((?:https?|ftp|wss?):[\\/]*|[a-z][a-z0-9+.-]{0,30}:\/\/|[\\/]{2,})([^\s\\/?#]+)/giu;
const parameters=/(?<![^\s?#&;/\\=])([^\s?#&;/\\=]+)=(?=[^\s&;#])/gu;
const jsonNames=/["']([^"'\s]{1,200})["']\s{0,20}:\s{0,20}["']?(?=[^"'\s,}])/gu;
const longestValue=300;

function parsed(text:string) {
  try {return new URL(text);} catch {return undefined;}
}

const entities=new Map(Object.entries({amp:'&',colon:':',sol:'/',bsol:'\\',commat:'@',equals:'=',quest:'?',num:'#',semi:';',percnt:'%',lt:'<',gt:'>',quot:'"',apos:"'"}));
const character=(code:number)=>code<=0x10ffff?String.fromCodePoint(code):'';
const decoded=(text:string)=>text.replace(/(?:%[0-9a-f]{2})+/giu,bytes=>Buffer.from(bytes.replaceAll('%',''),'hex').toString('utf8'))
  .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/giu,(entity,decimal?:string,hex?:string,name?:string)=>
    decimal?character(Number(decimal)):hex?character(Number.parseInt(hex,16)):entities.get(name!.toLowerCase())??entity);

const valueAt=(text:string,start:number)=>()=>/^[^\s&;#"',}]*/u.exec(text.slice(start,start+longestValue))![0];
const named=(text:string)=>[parameters,jsonNames].some(names=>[...text.matchAll(names)].some(match=>
  secretParameter(match[1]!,valueAt(text,match.index+match[0].length))));

// `rest` is what stands between the host and the `@`: in `wiki:8080/page?mail=a@b.example` it belongs to a parameter.
const insideParameter=(rest:string)=>{
  if (rest.length>longestQuery) return false;
  const path=/^[\\/][^?#@]*\?/u.exec(rest)?.[0];
  return path!==undefined && rest.slice(path.length).split(/[&;]/u).every(part=>/^[^=#]+=/u.test(part));
};
// A password with a raw `/`, `?` or `#` ends the part before the path too early: the rest of the login is further on, before an `@`.
const cutLogin=(url:URL|undefined,rest:string)=>url?Boolean(url.port) && !/\.|^localhost$|^\[/u.test(url.hostname) && !insideParameter(rest):true;

function login(word:string) {
  let lastSign=word.lastIndexOf('@');
  while (lastSign>0 && /[/\\]/u.test(word[lastSign-1]!)) lastSign=word.lastIndexOf('@',lastSign-1);
  if (lastSign<=0) return undefined;
  for (const match of word.matchAll(authorities)) {
    if (match.index>lastSign) return undefined;
    const [,opening,authority]=match,url=parsed('https://'+authority!);
    const inside=/^[\\/]/u.test(opening!) && match.index>0 && !/[=("'<,;&?#[\]{}|]/u.test(word[match.index-1]!);
    if (inside?url?.username && url.password:url?.username || url?.password) return 'plain';
    if (!inside && cutLogin(url,word.slice(match.index+match[0].length,lastSign))) return 'cut';
  }
}

const open=(text:string)=>named(text) || text.includes('@') && text.split(/\s+/u).some(word=>login(word));
// A tab, a line break or another control character may split a name; what opens the address skips it.
const exposes=(text:string)=>open(text) || /\p{Cc}/u.test(text) && open(text.replace(/\p{Cc}+/gu,''));

// Whether an address gives whoever has it more than the address itself: a login or a parameter that signs or authorizes, its own
// or of an address inside it. Every layer of encoding is looked through; one still encoded at the limit counts as a secret.
export function carriesSecret(text:string) {
  let layer=parsed(text)?.href??text;
  for (let depth=0;depth<=maxLayers;depth++) {
    if (exposes(layer)) return true;
    const next=decoded(layer);
    if (next===layer) return false;
    layer=next;
  }
  return true;
}

// The address without its login, parameters and fragment: enough to find the link in the source, and safe to show and to log.
export function addressOnly(text:string) {
  const opening=/^[a-z][a-z0-9+.-]{0,30}:/iu.exec(text)?.[0].toLowerCase()??'';
  if (login(text.replace(/\s+/gu,''))==='cut') return opening+'//'+hidden;
  const url=parsed(text);
  if (url?.host) return url.protocol+'//'+url.host+(url.pathname==='/' || carriesSecret(url.pathname)?'':url.pathname);
  const start=text.replace(/[?#].*$/su,'').replace(/([\\/]{2})[^\\/@]*@/u,'$1');
  return carriesSecret(start)?opening+'//'+hidden:start;
}

function fullyDecoded(text:string) {
  for (let depth=0;depth<=maxLayers;depth++) text=decoded(text);
  return text;
}

// A browser skips the tabs and line breaks inside an address.
const joined=(text:string)=>/[\t\r\n]/u.test(text)?text.replace(/[^\p{Zs}\f\v]+/gu,run=>{
  const whole=run.replace(/[\t\r\n]+/gu,'');
  return whole!==run && address.test(whole) && carriesSecret(whole)?whole:run;
}):text;

const closing=new Set(')]"\'>,.;»');
function wordEnd(word:string) {
  let end=word.length;
  while (closing.has(word[end-1]!)) end--;
  return end;
}

// Addresses are looked for word by word, also in a word that is encoded whole. A space inside an address leaves its other
// parameters in the next words.
function replaceAddresses(text:string,replace:(found:string)=>string) {
  const shortened=joined(text).replace(/\S+/gu,word=>{
    const end=wordEnd(word),plain=word.slice(0,end);
    const open=address.test(plain)?plain:fullyDecoded(plain),start=open.search(address);
    if (start<0) return word;
    const found=open.slice(start),short=replace(found);
    return short===found?word:open.slice(0,start)+short+word.slice(end);
  });
  return shortened.replace(/([?#&;][^\s=&;#?]+=)[^\s&;#]+/gu,(parameter,name:string)=>carriesSecret(parameter)?name:parameter);
}

// Text for a report, a file or a log: every address in it is shortened.
export const withoutAddressDetails=(text:string)=>replaceAddresses(text.replace(/^(data|javascript):.*$/isu,'$1:'),addressOnly);

// Text to store: only an address that carries access is shortened.
export const withoutSecrets=(text:string)=>replaceAddresses(text,found=>carriesSecret(found)?addressOnly(found):found);
