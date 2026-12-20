import {codeText,MarkupInventory} from '@taskcup/shared';

// https://www.redmine.org/projects/redmine/wiki/RedmineTextFormattingTextile and https://textile-lang.com list the markup. Text Taskcup
// does not read as markup is written back with its signs escaped, so each sign here must be found in the copy as often as in the source.
// A phrase has no letter outside its signs and no space inside them. The content is only looked at, so phrases inside it are found too.
const phrase=/(?<![\p{L}\p{N}])(\*\*?|__?|\?\?|==|[+\-^~%@])(?!\1)(?=(\S|\S[^\n]{0,1000}?\S)\1(?![\p{L}\p{N}]))/gu;
const picture=/!(?:[<>=]|\([^)\n]*\)|\{[^}\n]*\})*[^\s!()]+(?:\([^)\n]*\))?!/gu;
const signature=/^(h[1-6]|bq|bc|p|pre|table|fn\d+|notextile)((?:[<>=]|\([^)\n]*\)|\{[^}\n]*\}|\[[^\]\n]*\])*)\.{1,2}(?::\S+)?(?=[ \t])/gmu;
const modifier=/(?<=\|)(?:_|[<>=^~]|\\\d+|\/\d+|\([^)\n]*\)|\{[^}\n]*\})+\.(?=[ \t])/gu;
const counted:[string,RegExp][]=[['link',/"[^"\n]+":(?=\S)/gu],['macro',/\{\{[a-z_]+/giu],['wiki-link',/\[\[[^\]\n]+\]\]/gu],['person',/(?<![\p{L}\p{N}])@(?=[\p{L}\p{N}_])/gu],
  ['definition',/^-[ \t].*[ \t]:=/gmu],['rule',/^[ \t]*-{3,}[ \t]*$/gmu],
  ['reference',/\b(?:document|version|attachment|source|export|forum|message|news|project|user|sprint|wiki):"/giu]];
const item=/^([*#]+)[ \t]+(?=\S)/gmu,row=/^\|.*\|[ \t]*$/gmu,tag=/<([a-z][a-z0-9-]*)/giu;
const preformatted=/<pre\b[^>]*>([\s\S]*?)(?:<\/pre>|$)/giu,language=/^\s*<code\b[^>]*class="[^"]*"[^>]*>([\s\S]*?)(?:<\/code>)?\s*$/iu;
// Signs that are markup in one place and text in another. The kinds above tell whether they still work.
const signs=/[*_+\-^~@%!"#|[\](){}.:;=<>?]/gu;
const named:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',nbsp:' '};

const decoded=(text:string)=>text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|nbsp));/giu,(whole,decimal?:string,hex?:string,name?:string)=>{
  if (name) return named[name.toLowerCase()]!;
  const code=decimal?Number(decimal):Number.parseInt(hex!,16);
  return code<=0x10ffff && (code<0xd800 || code>0xdfff)?String.fromCodePoint(code):whole;
});
const letters=(text:string)=>decoded(text).replace(signs,'').replace(/\s/gu,'').length;

export function textileInventory(source:string) {
  const found=new MarkupInventory();
  const text=source.replace(/\r\n?/gu,'\n').replace(preformatted,(_whole,body:string)=>{
    found.add('pre:'+codeText((language.exec(body)?.[1]??body).replace(/^\n/u,'')));
    return '\n\n';
  }).replace(picture,()=>{
    found.picture();
    return ' ';
  });
  for (const [kind,pattern] of counted) found.add(kind,[...text.matchAll(pattern)].length);
  for (const [,sign,content] of text.matchAll(phrase)) found.add('phrase:'+sign,Math.max(1,letters(content!)));
  for (const [,kind,attributes] of text.matchAll(signature)) found.add('block:'+kind+attributes);
  for (const [marker] of text.matchAll(modifier)) found.add('cell:'+marker);
  for (const [,marker] of text.matchAll(item)) found.add('item:'+marker);
  for (const [cells] of text.matchAll(row)) found.add('cell',cells.split('|').length-2);
  for (const [,name] of text.matchAll(tag)) found.add('tag:'+name!.toLowerCase());
  found.write(decoded(text.replace(modifier,'')).replace(signs,'').replace(/\s+/gu,''));
  return found;
}
