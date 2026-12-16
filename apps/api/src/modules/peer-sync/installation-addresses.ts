import {issuer} from '../../core/oauth-resources';
import {siteBaseUrl} from '../../core/site-settings';

// Assembled only from the constant pieces below, never from a value.
// eslint-disable-next-line regex-safety/dynamic-regex
const pattern=(source:string,flags='iu')=>new RegExp(source,flags);
// Inside a parameter of another address the same characters come percent-encoded, sometimes more than once.
const encoded=(codes:string)=>'%(?:25)*(?:'+codes+')';
const slash='(?:[\\\\/]|'+encoded('2f|5c')+')',colon='(?::|'+encoded('3a')+')';
const scheme='[a-z][a-z\\d+.-]{0,15}';
const letter='(?:[\\p{L}\\p{N}_]|'+encoded('[46][1-9a-f]|[57][\\da]|3\\d|[89a-f][\\da-f]')+')';
const label=letter+'(?:-*'+letter+')*',dot='(?:[.。．｡]|'+encoded('2e')+')';
// Every name that can be a host; other encoded characters separate names and are stepped over as a whole.
const names=pattern('\\[[\\da-f:.]*:[\\da-f:.]*\\]|'+label+'(?:'+dot+label+')*|%(?:25)*[\\da-f]{2}','giu');
const user='(?:[^\\s\\\\/<>"\'`|]{0,255}@)?$';
const webPrefix=pattern('https?'+colon+slash+'*'+user);
const anyPrefix=pattern('(?:'+scheme+colon+')?'+slash+'{2,}'+user);
// A mailbox, a subdomain written as a pattern and a path segment of another address are not addresses of this installation.
const partOfAnother=pattern('(?:@|'+encoded('40')+'|(?:^|[^.])\\.|[.:][^\\s,;()\\[\\]{}]*'+slash+')$');
const port='(?::\\d{1,5}(?!\\d))?';
const nextAddress='[,;()\\[\\]{}\\\\/]{1,8}'+scheme+':[\\\\/]{2}';
const rest=pattern('^(?:\\.(?=[:/\\\\?#]))?('+port+')((?=[/\\\\?#])(?:(?!'+nextAddress+')[^\\s<>"\'`|])*)?');
const encodedRest=pattern('^((?:'+encoded('3a')+'\\d{1,5}(?!\\d))?)((?='+encoded('2f|5c|3f|23')+')(?:(?!'+nextAddress+')[^\\s<>"\'`|&#])*)?');
const schemeStart=pattern('^'+scheme+colon);
const encodedStart=pattern('^'+encoded('2f|5c|3a|3f|23'));
// Words of another script written right after an address are not a part of its name.
const otherScript=/^[\da-z.-]*[\da-z](?=\.?[^\x00-\x7f])/iu;
const userOfAnother=/^(?::[^\s\\/@]{0,255})?@/u;
const closingMark=/[.,;:!?)\]}*»”’。、，）]+$/u;
const absolute=/^(?:https?:[\\/]*|(?:[a-z][a-z\d+.-]*:)?[\\/]{2,})/iu;
const issuePath=/^\/browse\/[A-Za-z][A-Za-z0-9_]*-[1-9]/u;

// The scheme does not tell two installations apart, while a port of its own does: another service can answer there.
function place(url:URL) {
  return url.hostname.toLowerCase().replace(/\.$/u,'')+':'+(['80','443'].includes(url.port)?'':url.port);
}

function decoded(text:string):string {
  try {
    const next=decodeURIComponent(text);
    return next===text?text:decoded(next);
  } catch {return text;}
}

// One word or an IP address also names other things, so without a scheme it needs more to be taken for an address.
const ordinary=(host:string)=>!host.includes('.') || host.startsWith('[') || /^[\d.]+$/u.test(host);

type Found={start:number;end:number;path:string;encoded:boolean};
export type InstallationAddresses={
  // The path of an absolute address of this installation, and undefined for any other address.
  path:(address:string)=>string|undefined;
  find:(text:string)=>Found[];
  // Text with every address of this installation replaced by what `shown` gives for its path.
  replace:(text:string,shown:(path:string)=>string)=>string;
};

export function installationAddresses(origins:readonly string[]):InstallationAddresses {
  const places=new Set(origins.map(origin=>place(new URL(origin))));
  const hosts=new Set([...places].map(value=>value.slice(0,value.lastIndexOf(':'))));
  const path=(address:string)=>{
    const url=URL.parse(address.replace(absolute,'https://'));
    return url?.hostname && places.has(place(url))?url.pathname+url.search+url.hash:undefined;
  };
  const named=(name:string)=>{
    const host=/^[\da-z.-]+$/iu.test(name)?name.toLowerCase():URL.parse('https://'+name)?.hostname;
    return host!==undefined && hosts.has(host)?host:undefined;
  };

  function at(text:string,name:string,index:number,from:number):Found|undefined {
    const host=named(name);
    const end=index+name.length;
    if (!host || userOfAnother.test(text.slice(end,end+258))) return;
    const before=text.slice(Math.max(from,index-400),index);
    const prefix=(webPrefix.exec(before)??anyPrefix.exec(before))?.[0]??'';
    if (!prefix && partOfAnother.test(before)) return;
    const after=text.slice(end),inner=prefix.includes('%') || encodedStart.test(after.slice(0,64));
    const [,portText='',tailText='']=(inner?encodedRest:rest).exec(after)??[];
    const skipped=inner?0:after.startsWith('.') && (portText || tailText)?1:0;
    const tail=tailText.replace(inner?/$^/u:closingMark,'');
    const plain=(value:string)=>inner?decoded(value):value;
    const target=path('https://'+host+plain(portText)+plain(tail));
    if (target===undefined || ordinary(host) && !portText && !schemeStart.test(prefix) && !issuePath.test(target)) return;
    return {start:index-prefix.length,end:end+skipped+portText.length+tail.length,path:target,encoded:inner};
  }

  const find=(text:string)=>{
    const found:Found[]=[];
    names.lastIndex=0;
    for (let match=names.exec(text);match;match=names.exec(text)) {
      const [name]=match;
      const address=at(text,named(name)?name:otherScript.exec(name)?.[0]??name,match.index,found.at(-1)?.end??0);
      if (!address) continue;
      found.push(address);
      names.lastIndex=address.end;
    }
    return found;
  };
  const replace=(text:string,shown:(path:string)=>string)=>{
    let result='',from=0;
    for (const address of find(text)) {
      const value=shown(address.path);
      result+=text.slice(from,address.start)+(address.encoded?encodeURIComponent(value):value);
      from=address.end;
    }
    return result+text.slice(from);
  };
  return {path,find,replace};
}

// Links copied from the browser carry the configured site address or the address the server was started with.
export const readInstallationAddresses=async(client:Parameters<typeof siteBaseUrl>[0])=>
  installationAddresses([await siteBaseUrl(client),issuer()]);
