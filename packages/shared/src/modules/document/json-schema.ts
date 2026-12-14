import {
  cellColors, codeLanguages, documentLimits, documentVersion, highlightColors, mediaLayouts, panelTypes, statusColors, tableLayouts,
  documentTextColors,
} from './model';
import { documentPalette } from './palette';

type Json = Record<string, unknown>;

const uuid = {type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'};
const localId = {type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$'};
const list = (items: Json, minItems?: number) => ({type: 'array', items, ...(minItems ? {minItems} : {})});
const attrs = (properties: Json, required: string[] = []) => ({
  type: 'object', additionalProperties: false, properties, ...(required.length ? {required} : {}),
});
const node = (type: string, fields: Json = {}, required: string[] = []) => ({
  type: 'object', additionalProperties: false, required: ['type', ...required], properties: {type: {const: type}, ...fields},
});

function componentsFor(rootName: string, prefix: string, withPalette: boolean) {
  const ref = (name: string) => ({$ref: '#/components/schemas/' + prefix + name});
  const choice = (names: readonly string[]) => names.length === 1 ? ref(names[0]!) : {oneOf: names.map(ref)};
  const paletteAttr = withPalette ? {palette: {type: 'string', const: documentPalette}} : {};
  const name = (type: string) => 'Document' + type[0]!.toUpperCase() + type.slice(1);

  const inline = ['text', 'hardBreak', 'mention', 'emoji', 'date', 'status', 'mediaInline'].map(name);
  const nested = ['paragraph', 'bulletList', 'orderedList', 'taskList', 'codeBlock', 'mediaSingle'].map(name);
  const rich = [...nested, ...['heading', 'blockquote', 'rule', 'panel'].map(name)];
  const color = (palette: readonly string[]) => attrs({color: {type: 'string', enum: [...palette]}}, ['color']);
  const inlineContent = {content: list(choice(inline))};

  const marks: Record<string, Json> = {
    DocumentMark: {oneOf: [
      node('strong'), node('em'), node('underline'), node('strike'), node('code'),
      node('subsup', {attrs: attrs({type: {enum: ['sub', 'sup']}}, ['type'])}, ['attrs']),
      node('link', {attrs: attrs({
        href: {type: 'string', maxLength: documentLimits.maxHref, description: 'http, https, mailto, an in-app path or #anchor'},
        title: {type: 'string', maxLength: 512},
      }, ['href'])}, ['attrs']),
      node('textColor', {attrs: color(documentTextColors)}, ['attrs']),
      node('backgroundColor', {attrs: color(highlightColors)}, ['attrs']),
    ], description: 'At most one mark of each type on a text node. A code mark combines only with link.'},
  };

  const inlines: Record<string, Json> = {
    DocumentText: node('text', {text: {type: 'string', minLength: 1}, marks: list(ref('DocumentMark'))}, ['text']),
    DocumentHardBreak: node('hardBreak'),
    DocumentMention: node('mention', {attrs: attrs({id: uuid, kind: {type: 'string', enum: ['team'], description: 'Present for a team mention; a person mention omits it'}, text: {type: 'string', maxLength: 300, description: 'Ignored; names are resolved for each reader'}}, ['id'])}, ['attrs']),
    DocumentEmoji: node('emoji', {attrs: attrs({
      shortName: {type: 'string', pattern: '^:[a-z0-9_+-]{1,64}:$'}, text: {type: 'string', maxLength: 32},
    }, ['shortName'])}, ['attrs']),
    DocumentDate: node('date', {attrs: attrs({timestamp: {type: 'string', pattern: '^-?\\d{1,15}$', description: 'Milliseconds since the epoch, UTC'}}, ['timestamp'])}, ['attrs']),
    DocumentStatus: node('status', {attrs: attrs({
      text: {type: 'string', minLength: 1, maxLength: 64}, color: {type: 'string', enum: [...statusColors]}, ...paletteAttr,
    }, ['text', 'color'])}, ['attrs']),
    DocumentMediaInline: node('mediaInline', {attrs: attrs({type: {const: 'file'}, id: uuid}, ['type', 'id'])}, ['attrs']),
  };

  const listItem = node('listItem', {content: list(choice(nested), 1)}, ['content']);
  const taskItem = node('taskItem', {attrs: attrs({localId, state: {enum: ['TODO', 'DONE']}}, ['localId', 'state']), ...inlineContent}, ['attrs']);
  const cell = (type: string) => node(type, {
    attrs: attrs({
      colspan: {type: 'integer', minimum: 1, maximum: 50}, rowspan: {type: 'integer', minimum: 1, maximum: 1000},
      background: {type: 'string', enum: [...cellColors]}, colwidth: {...list({type: 'integer', minimum: 1, maximum: 5000}), maxItems: 50},
    }),
    content: list(choice([...rich, name('expand')]), 1),
  }, ['content']);
  const media = node('media', {attrs: attrs({
    type: {const: 'file'}, id: uuid, alt: {type: 'string', maxLength: 255},
    width: {type: 'integer', minimum: 1, maximum: 20000}, height: {type: 'integer', minimum: 1, maximum: 20000},
  }, ['type', 'id'])}, ['attrs']);

  const blocks: Record<string, Json> = {
    DocumentParagraph: node('paragraph', inlineContent),
    DocumentHeading: node('heading', {attrs: attrs({level: {type: 'integer', minimum: 1, maximum: 6}}, ['level']), ...inlineContent}, ['attrs']),
    DocumentBulletList: node('bulletList', {content: list(listItem, 1)}, ['content']),
    DocumentOrderedList: node('orderedList', {attrs: attrs({order: {type: 'integer', minimum: 1, maximum: 99999}}), content: list(listItem, 1)}, ['content']),
    DocumentTaskList: node('taskList', {
      attrs: attrs({localId}), content: list({oneOf: [taskItem, ref('DocumentTaskList')]}, 1),
    }, ['content']),
    DocumentBlockquote: node('blockquote', {content: list(choice([...nested, name('heading')]), 1)}, ['content']),
    DocumentCodeBlock: node('codeBlock', {
      attrs: attrs({language: {type: 'string', enum: [...codeLanguages]}}),
      content: list(node('text', {text: {type: 'string', minLength: 1}}, ['text'])),
    }),
    DocumentRule: node('rule'),
    DocumentPanel: node('panel', {
      attrs: attrs({panelType: {type: 'string', enum: [...panelTypes]}, ...paletteAttr}, ['panelType']),
      content: list(choice([...nested, ...['heading', 'blockquote', 'rule'].map(name)]), 1),
    }, ['attrs', 'content']),
    DocumentExpand: node('expand', {
      attrs: attrs({title: {type: 'string', maxLength: 255}}), content: list(choice([...rich, name('table')]), 1),
    }, ['content']),
    DocumentTable: node('table', {
      attrs: attrs({isNumberColumnEnabled: {type: 'boolean'}, layout: {type: 'string', enum: [...tableLayouts]}}),
      content: list(node('tableRow', {content: list({oneOf: [cell('tableCell'), cell('tableHeader')]}, 1)}, ['content']), 1),
    }, ['content']),
    DocumentMediaSingle: node('mediaSingle', {
      attrs: attrs({layout: {type: 'string', enum: [...mediaLayouts]}, width: {type: 'number', minimum: 5, maximum: 100}}),
      content: {type: 'array', items: media, minItems: 1, maxItems: 1},
    }, ['content']),
  };

  const components: Record<string, Json> = {
    [rootName]: {
      type: 'object', additionalProperties: false, required: ['type', 'version', 'content'],
      description: 'Taskcup rich text document, version 1 (Atlassian Document Format semantics). '
        + `Up to ${documentLimits.maxNodes} nodes, ${documentLimits.maxDepth} levels and ${documentLimits.maxText} characters of text; `
        + 'a table is never nested in a table and an expand never in an expand.',
      properties: {
        type: {const: 'doc'}, version: {const: documentVersion},
        content: list(choice([...rich, name('expand'), name('table')])),
      },
    },
    ...Object.fromEntries(Object.entries({...blocks, ...inlines, ...marks}).map(([name, schema]) => [prefix + name, schema] as const)),
  };
  return components;
}

export const richDocumentComponents = componentsFor('RichDocument', '', true);
export const adfDocumentComponents = componentsFor('AdfDocument', 'Adf', false);
