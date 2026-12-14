import {
  cellColors, codeLanguages, documentLimits, highlightColors, mediaLayouts,
  panelTypes, statusColors, tableLayouts, textColors,
  type DocBlock, type DocInline, type DocMark, type DocTaskList, type RichDocument,
} from '../src/modules/document/model';
import { checkDocument } from '../src/modules/document/validate';

type References = {mention?: string; media?: string};

export function randomDocuments(seed = Math.floor(Math.random() * 2 ** 32), refs: References = {}): () => RichDocument {
  let state = seed >>> 0;
  let nextId = 0;
  const random = (length: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * length);
  };
  const pick = <T,>(values: readonly T[]): T => values[random(values.length)]!;
  const repeat = <T,>(max: number, item: () => T): T[] => Array.from({length: 1 + random(max)}, item);
  const word = () => pick(['Пломбы №1743', 'Восточный склад | рампа', 'Á 🚚', 'فارسی 日本語', '*сверка* <акт>', '  акт \t доставки ']);
  const mention = refs.mention ?? '6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34';
  const media = refs.media ?? '0b8f6c1d-2e3a-4f5b-9c7d-8e9f0a1b2c3d';
  const link = (): DocMark => ({type: 'link', attrs: {href: '/browse/SHIP-' + (1 + random(10000)), title: word()}});
  const marks = (): DocMark[] => {
    if (random(6) === 0) return random(2) ? [{type: 'code'}, link()] : [{type: 'code'}];
    const options: DocMark[] = [
      {type: 'strong'}, {type: 'em'}, {type: 'underline'}, {type: 'strike'}, link(),
      {type: 'subsup', attrs: {type: pick(['sub', 'sup'])}},
      {type: 'textColor', attrs: {color: pick(textColors)}},
      {type: 'backgroundColor', attrs: {color: pick(highlightColors)}},
    ];
    return options.filter(() => random(2) === 0);
  };
  const inline = (): DocInline => pick<() => DocInline>([
    () => ({type: 'text', text: word(), marks: marks()}),
    () => ({type: 'text', text: word()}),
    () => ({type: 'hardBreak'}),
    () => ({type: 'mention', attrs: {id: mention}}),
    () => ({type: 'emoji', attrs: {shortName: ':truck:', ...(random(2) && {text: '🚚'})}}),
    () => ({type: 'status', attrs: {text: word().replace(/\s+/g, ' ').trim(), color: pick(statusColors)}}),
    () => ({type: 'date', attrs: {timestamp: String(Date.UTC(2027, random(12), 1 + random(28)))}}),
    () => ({type: 'mediaInline', attrs: {type: 'file', id: media}}),
  ])();
  const paragraph = (): DocBlock => ({type: 'paragraph', ...(random(6) && {content: repeat(7, inline)})});
  const checklist = (levels: number): DocTaskList => {
    const content: DocTaskList['content'] = repeat(3, () => ({
      type: 'taskItem', attrs: {state: pick(['TODO', 'DONE']), localId: 'task-' + nextId++}, content: repeat(4, inline),
    }));
    if (levels > 1) content.push(checklist(levels - 1));
    return {type: 'taskList', content};
  };
  const leaf = (): DocBlock => pick<() => DocBlock>([
    paragraph,
    () => ({type: 'heading', attrs: {level: pick([1, 2, 3, 4, 5, 6])}, content: repeat(5, inline)}),
    () => ({type: 'codeBlock', attrs: {language: pick(codeLanguages)}, content: [{type: 'text', text: 'for x in cargo:\n  print(x)\n' + random(101)}]}),
    () => ({type: 'mediaSingle', attrs: {layout: pick(mediaLayouts), width: 5 + random(96)}, content: [
      {type: 'media', attrs: {type: 'file', id: media, alt: 'Накладная', width: 1 + random(1200), height: 1 + random(1200)}},
    ]}),
    () => ({type: 'rule'}),
    () => checklist(1 + random(5)),
  ])();
  const list = (levels: number): DocBlock => {
    const content = repeat(3, () => ({
      type: 'listItem' as const, content: [paragraph(), ...(levels > 1 && random(2) ? [list(levels - 1)] : [])],
    }));
    return random(2) ? {type: 'bulletList', content} : {type: 'orderedList', attrs: {order: 1 + random(20)}, content};
  };
  const block = (): DocBlock => pick<() => DocBlock>([
    leaf, leaf, paragraph,
    () => list(1 + random(4)),
    () => ({type: 'blockquote', content: [paragraph(), list(1 + random(3))]}),
    () => ({type: 'panel', attrs: {panelType: pick(panelTypes)}, content: repeat(3, paragraph)}),
    () => ({type: 'expand', attrs: {title: word().replace(/\s+/g, ' ').trim()}, content: repeat(3, leaf)}),
    () => ({type: 'table', attrs: {layout: pick(tableLayouts), isNumberColumnEnabled: Boolean(random(2))},
      content: repeat(3, () => ({type: 'tableRow', content: repeat(3, () => ({
        type: pick(['tableHeader', 'tableCell']),
        attrs: {background: pick(cellColors), colwidth: [100 + random(201)]},
        content: [paragraph()],
      }))})),
    }),
  ])();
  return () => {
    const content = repeat(8, block);
    if (random(12) === 0) content.push(checklist(documentLimits.maxDepth - 2));
    const checked = checkDocument({type: 'doc', version: 1, content});
    if (!checked.ok) throw Error('Random document seed ' + seed + ': ' + JSON.stringify(checked.problem));
    return checked.document;
  };
}
