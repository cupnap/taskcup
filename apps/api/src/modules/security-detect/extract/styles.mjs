// Text hidden through styles, as Word and LibreOffice resolve it. Word: w:vanish in a character or
// paragraph style, its basedOn chain, the default paragraph style and the document defaults.
// ODF: text:display in a named or automatic style, its parent chain and the default paragraph style.
// Styles live in their own part, which a package may store before or after the text that uses them,
// and only the part the package names as its styles counts: any other part may carry a decoy.
import {OpenElements,attributes,localName,off,tokens} from './xml-tokens.mjs';

const maxChain = 256;
export const wordStyle = id => 'w:'+id;
export const wordDefaults = 'w:#defaults';
export const wordDefaultParagraph = 'w:#paragraph';
export const odfStyle = (family,name) => 'o:'+family+':'+name;
export const odfDefault = family => 'o:#'+family;
const defaultStyleParts = ['word/styles.xml','styles.xml'];

const display = value => value==='none' ? true : value==='true' ? false : undefined;
const stylesRoot = (root,dialect) => dialect==='word' ? root==='styles' : dialect==='odf' && (root==='document-styles' || root==='document');

export class StyleSheet {
  #parts = new Map();
  #preferred = defaultStyleParts;
  #merged;

  // Reads the style definitions of one part. Named styles serve the whole package; automatic ODF
  // styles serve only their own part and come back as its local styles.
  learn(xml,part,dialect) {
    const local = new Map();
    if (!/<(?:[^\s<>/:!?]+:)?(?:style|default-style|rPrDefault)\b/.test(xml)) return local;
    const common = new Map();
    const open = new OpenElements(element=>element);
    let root;
    let automatic = 0;
    let current;
    const define = (map,key,value) => { if (!map.has(key)) map.set(key,value); return map.get(key); };
    for (const [,,,closing,name,rest] of tokens(xml)) {
      if (name===undefined) continue;
      const element = localName(name);
      if (closing) {
        for (const left of open.close(element)) {
          if (left==='automatic-styles') automatic--;
          if (left==='style' || left==='default-style' || left==='rPrDefault') current = undefined;
        }
        continue;
      }
      root ??= element;
      const found = rest.includes('=') ? attributes(rest) : new Map();
      const parent = open.at(-1);
      if (element==='style' && found.has('styleId')) {
        current = define(common,wordStyle(found.get('styleId')),{});
        if (found.get('type')==='paragraph' && found.has('default') && !off.has(found.get('default')))
          define(common,wordDefaultParagraph,{parent:wordStyle(found.get('styleId'))});
      } else if (element==='style' && found.has('name') && ['text','paragraph'].includes(found.get('family'))) {
        const family = found.get('family');
        current = define(automatic ? local : common,odfStyle(family,found.get('name')),
          found.has('parent-style-name') ? {parent:odfStyle(family,found.get('parent-style-name'))} : {});
      } else if (element==='default-style' && ['text','paragraph'].includes(found.get('family'))) {
        current = define(common,odfDefault(found.get('family')),{});
      } else if (element==='rPrDefault') {
        current = define(common,wordDefaults,{});
      } else if (element==='basedOn' && parent==='style' && current) {
        current.parent ??= wordStyle(found.get('val'));
      } else if (element==='vanish' && parent==='rPr' && ['style','rPrDefault'].includes(open.at(-2)) && current) {
        current.hidden ??= !off.has(found.get('val') ?? '');
      } else if (element==='text-properties' && ['style','default-style'].includes(parent) && current && found.has('display')) {
        current.hidden ??= display(found.get('display'));
      }
      if (rest.endsWith('/')) {
        if (['style','default-style','rPrDefault'].includes(element)) current = undefined;
      } else {
        open.push(element);
        if (element==='automatic-styles') automatic++;
      }
    }
    if (common.size && stylesRoot(root,dialect) && !this.#parts.has(part)) {
      this.#parts.set(part,common);
      this.#merged = undefined;
    }
    return local;
  }

  // The style parts the package relationships name; Word and LibreOffice read no other.
  prefer(parts) {
    this.#preferred = parts;
    this.#merged = undefined;
  }

  get preferred() { return this.#preferred; }

  #styles() {
    if (this.#merged) return this.#merged;
    const merged = new Map();
    for (const part of this.#preferred)
      for (const [key,style] of this.#parts.get(part) ?? []) if (!merged.has(key)) merged.set(key,style);
    return this.#merged = merged;
  }

  // true or false when a style in the chain decides, undefined when none does.
  decide(key,local) {
    const styles = this.#styles();
    const seen = new Set();
    for (;key && !seen.has(key) && seen.size<maxChain;) {
      seen.add(key);
      const style = local?.get(key) ?? styles.get(key);
      if (!style) return undefined;
      if (style.hidden!==undefined) return style.hidden;
      key = style.parent;
    }
    return undefined;
  }
}

// Package relationships (OPC): the main document and the styles part it uses.
const relationshipsName = /^(.*?)_rels\/([^/]*)\.rels$/;

function resolvePart(base,target) {
  const parts = (target.startsWith('/') ? target.slice(1) : base+target).split('/');
  const resolved = [];
  for (const part of parts) {
    if (part==='..') resolved.pop();
    else if (part && part!=='.') resolved.push(part);
  }
  return resolved.join('/');
}

export class Relationships {
  #bySource = new Map();

  read(name,xml) {
    const match = relationshipsName.exec(name);
    if (!match) return false;
    const [,directory,file] = match;
    const targets = [];
    for (const [,,,closing,element,rest] of tokens(xml)) {
      if (closing || element===undefined || localName(element)!=='Relationship') continue;
      const found = attributes(rest);
      if (found.get('TargetMode')==='External' || !found.get('Target')) continue;
      targets.push({type:found.get('Type') ?? '',target:resolvePart(directory,found.get('Target'))});
    }
    if (!this.#bySource.has(directory+file)) this.#bySource.set(directory+file,targets);
    return true;
  }

  // undefined until the package names its main document and that document's relationships are read.
  styleParts() {
    const main = this.#bySource.get('')?.find(rel=>rel.type.endsWith('/officeDocument'))?.target;
    return main && this.#bySource.get(main)?.filter(rel=>rel.type.endsWith('/styles')).map(rel=>rel.target);
  }
}
