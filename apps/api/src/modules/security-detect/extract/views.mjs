// The views of one document: as a reader sees it, as before tracked changes, everything it holds, and as
// Word shows it. Text carries bits saying what it is; a view leaves out the kinds it does not show.
// Word and LibreOffice disagree on one case of hidden styles; WORD marks text hidden the way Word shows it.
export const HIDDEN = 1;
export const DELETED = 2;
export const INSERTED = 4;
export const WORD = 8;
const views = [
  {name:'visible',skip:HIDDEN|DELETED},
  {name:'original',skip:HIDDEN|INSERTED},
  {name:'full',skip:0},
  {name:'shown',skip:WORD|DELETED},
];
const FULL = 2;

const blank = code => code===0x20 || code===0x09;
function withoutTrailingBlanks(line) {
  let end = line.length;
  while (end && blank(line.charCodeAt(end-1))) end--;
  return line.slice(0,end);
}
// Blanks before a line break and empty lines are layout; blanks at the very end may join the text that follows.
const tidy = text => text.split('\n').map((line,index,lines)=>index+1<lines.length ? withoutTrailingBlanks(line) : line)
  .filter((line,index,lines)=>line || lines.length===1).join('\n');

export class ViewTexts {
  #texts = [];
  // Which views show each text, a bit for each.
  #shown = [];
  #lasts = views.map(()=>undefined);
  // After a paragraph whose mark is hidden, Word shows the next paragraph on the same line.
  joined = false;

  // With `around`, views after the first hold only what differs from it and that much text on both sides.
  constructor(around) { this.around = around; }

  push(text,bits) { this.#add(text,view=>!(bits & view.skip)); }

  block(bits) {
    const join = this.joined;
    this.joined = false;
    this.#add('\n',(view,index)=>!(bits & view.skip) && (!join || index===FULL) && this.#lasts[index]!==undefined && this.#lasts[index]!=='\n');
  }

  #add(text,shows) {
    let shown = 0;
    views.forEach((view,index)=>{
      if (!shows(view,index)) return;
      shown |= 1<<index;
      this.#lasts[index] = text;
    });
    if (!shown) return;
    this.#texts.push(text);
    this.#shown.push(shown);
  }

  texts() {
    return views.map((view,index)=>{
      const whole = this.#texts.filter((text,at)=>this.#shown[at]>>index & 1).join('');
      return tidy(this.around===undefined || !index ? whole : this.#differing(index).map(({start,end})=>whole.slice(start,end)).join('\n'));
    });
  }

  // Where a view differs from the first one, with the text around; places that meet are one.
  #differing(index) {
    const places = [];
    let at = 0;
    this.#shown.forEach((shown,text)=>{
      const start = Math.max(0,at-this.around);
      const own = shown>>index & 1;
      if (own) at += this.#texts[text].length;
      if (own===(shown & 1)) return;
      const end = at+this.around;
      const last = places.at(-1);
      if (last && start<=last.end) last.end = end; else places.push({start,end});
    });
    return places;
  }
}

// Named views of the main text and the floating one; a view equal to one already listed is left out.
export function namedViews(main,aside) {
  const floating = aside?.texts();
  const seen = new Set();
  return Object.fromEntries(main.texts().map((text,index)=>{
    const whole = [text,floating?.[index]].filter(Boolean).join('\n');
    const fresh = index===0 || !seen.has(whole) && /\S/.test(whole);
    seen.add(whole);
    return [views[index].name,fresh ? whole : undefined];
  }));
}

// `cut` says that text past the limit was left out, even when the views that were read are short.
export function sections(output,texts) {
  for (const {name} of views) output.section(texts[name]);
  if (texts.cut) output.truncated = true;
}
