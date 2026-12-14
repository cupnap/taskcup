import {randomUUID} from 'node:crypto';
import {taskcupPipeline, taskcupNumber,checkDocument, documentReferences, documentTextLength, documentToText, offsetDateTimeCheck, pluginText, isCustomTextField, parseMarkup, urlCheck,
  type RichDocument, type CustomFieldDefinition, customFieldChoices, idSchema, isVersionCustomField, issueVersionIdsSchema, type Actor, type CustomFieldKind, type CustomFieldOption} from '@taskcup/shared';
import type {MessageTemplate} from '../../core/errors';
import {selectablePerson} from '../../core/selectable-people';
import {z} from 'zod';
import {AccessService, ApiError, documentInputError} from '../../core';
import type {IssueConnection} from '../issues';
import {replacementVersionDefaults, validateVersionIds} from '../releases';
import {pluginFieldMatches} from './plugin-expressions';

export function invalid(message: string | MessageTemplate): never {
  throw new ApiError(400, 'INVALID_INPUT', message);
}
const safeString = z.string().regex(/^[^\0\p{Cs}]*$/u);
const single = safeString
  .trim()
  .max(255)
  .regex(/^[^\r\n]*$/);
const preciseDate = z
  .string()
  .date()
  .refine((s) => !s.startsWith('0000'));
const timestamp = taskcupPipeline(z
  .string()
  .check(offsetDateTimeCheck)
  .refine((s) => preciseDate.safeParse(s.slice(0, 10)).success && Number.isFinite(Date.parse(s)))
  .transform((s) => new Date(s).toISOString()))
  .refine((s) => preciseDate.safeParse(s.slice(0, 10)).success);
const unique = z
  .array(single.min(1))
  .max(100)
  .refine((values) => new Set(values).size === values.length);
const userId = taskcupPipeline(idSchema.transform((s) => s.toLowerCase()));
const references = z.array(userId).max(100).refine((v) => new Set(v).size === v.length);
const schemas = {
  text: single,
  textarea: safeString.max(20000),
  number: taskcupNumber().finite(),
  date: preciseDate,
  datetime: timestamp,
  select: single.min(1),
  multiselect: unique,
  labels: unique,
  version: userId,
  versions: issueVersionIdsSchema,
  user: userId,
  users: references,
  group: userId,
  groups: references,
  project: userId,
  radio: single.min(1),
  checkboxes: unique,
  cascade: z.array(single.min(1)).min(1).max(2),
  readonly: single,
  'hidden-switch': z.boolean(),
  url: safeString
    .trim()
    .max(2048)
    .check(urlCheck)
    .regex(/^https?:\/\//i),
};
export type FieldValue = string | string[] | number | boolean | RichDocument | null;

type Field = Pick<CustomFieldDefinition, 'kind' | 'options' | 'renderer' | 'pluginType'>;

export const isRichFieldValue = (value: unknown): value is RichDocument =>
  value != null && typeof value === 'object' && !Array.isArray(value);

function checkPluginValue(field:Field,value:FieldValue,actor:Actor) {
  const constraints=field.pluginType?.validation;
  if (value===null || !constraints) return value;
  const {min,max,maxLength,expression}=constraints;
  if (typeof value==='number' && (min!==undefined && value<min || max!==undefined && value>max))
    invalid('The value is outside the range allowed by the app field type');
  if (maxLength!==undefined) {
    const length=typeof value==='string' ? Array.from(value).length : isRichFieldValue(value) ? documentTextLength(value) : 0;
    if (length>maxLength) invalid('The value exceeds the length allowed by the app field type');
  }
  if (expression) {
    const scalar=isRichFieldValue(value)?documentToText(value):value;
    if (Array.isArray(scalar) || !pluginFieldMatches(expression,scalar))
      throw new ApiError(400,'PLUGIN_FIELD_INVALID',pluginText(expression.message, actor.language));
  }
  return value;
}

function isUnformattedDocument(document: RichDocument) {
  return document.content.every((block) => block.type === 'paragraph' && (block.content ?? [])
    .every((item) => item.type === 'hardBreak' || (item.type === 'text' && !item.marks?.length)));
}

export function richSearchText(input: string) {
  const parsed = parseMarkup(input);
  if (parsed.ok && !isUnformattedDocument(parsed.document)) return documentToText(parsed.document);
}

function customTextValue(field: Field, input: unknown, importString: boolean, keepLiteral: boolean): FieldValue {
  let literal: string | undefined;
  if (typeof input === 'string') {
    const result = (field.kind === 'text' ? single : schemas.textarea).safeParse(input);
    if (!result.success) invalid({template: 'Invalid value for custom field of type {value}', value: field.kind});
    literal = result.data;
    if (field.renderer === 'plain' || !importString) return literal;
  } else if (field.renderer === 'plain') invalid('Enter a string for a plain text field');
  const checked = literal === undefined ? checkDocument(input) : parseMarkup(literal);
  if (!checked.ok) throw documentInputError(checked.problem);
  const {document} = checked;
  const {mediaIds, mentionIds} = documentReferences(document);
  if (mediaIds.length || mentionIds.length) invalid('Custom fields do not accept issue attachment or person references');
  const text = documentToText(document);
  if (field.kind === 'text' && (documentTextLength(document) > 255 || text.includes('\n')))
    invalid('Single-line text fields allow one line of up to 255 characters');
  if (!text) return null;
  // Keep old scalar clients' representation for ordinary text. Values with
  // any actual markup are stored as documents and indexed by their projection.
  const comparable = (value: string) => value.trim().replace(/\r\n?/g, '\n').replace(/\n+/g, '\n');
  return keepLiteral && literal !== undefined && isUnformattedDocument(document) && comparable(literal) === comparable(text) ? literal : document;
}

export function normalizedOptions(kind: CustomFieldKind, inputs: (string | CustomFieldOption)[], previous: CustomFieldOption[] = []) {
  const options = inputs.map((option) => typeof option === 'string' ?
    previous.find((old) => old.name === option && !old.parentId) ?? {id: randomUUID(), name: option} : option);
  const choices = customFieldChoices.some((item) => item === kind);
  if ((!choices && options.length) || new Set(options.map(({id}) => id)).size !== options.length ||
      new Set(options.map(({name, parentId}) => JSON.stringify([parentId, name]))).size !== options.length)
    invalid('Selection fields require distinct options');
  const parents = new Set(options.filter((option) => !option.parentId).map((option) => option.id));
  for (const {name, parentId} of options) {
    if (/[\p{Cs}\r\n]/u.test(name)) invalid('Invalid option name');
    if (parentId && (kind !== 'cascade' || !parents.has(parentId))) invalid('Choose an existing top-level option as parent');
  }
  return options;
}

export async function validatedValue(
  field: Field & {defaultValue?: unknown},
  input: unknown,
  projectId: string | null,
  client: IssueConnection,
  access: AccessService,
  actor: Actor,
  skipUnavailableDefault = false,
  previous?: unknown,
  importString = !skipUnavailableDefault,
): Promise<FieldValue> {
  if (
    input == null ||
    (typeof input === 'string' && !input.trim()) ||
    (Array.isArray(input) && !input.length && ['labels', 'users', 'multiselect', 'checkboxes', 'cascade', 'groups', 'versions'].includes(field.kind))
  )
    return null;
  if (isCustomTextField(field.kind)) {
    const value=skipUnavailableDefault && field.renderer==='plain' && isRichFieldValue(input)
      ? documentToText(input)
      : customTextValue(field,input,importString,!isRichFieldValue(previous));
    return checkPluginValue(field,value,actor);
  }
  const result = schemas[field.kind].safeParse(input);
  if (!result.success) invalid({template: 'Invalid value for custom field of type {value}', value: field.kind});
  const value = result.data;
  checkPluginValue(field,value,actor);
  if (customFieldChoices.some((kind) => kind === field.kind)) {
    const prior = [previous].flat();
    function optionId(input: string | number | boolean, parentId?: string) {
      const candidates = field.options.filter((option) => option.parentId === parentId);
      const option = candidates.find((candidate) => candidate.id === input)
        ?? candidates.find((candidate) => candidate.name === input);
      if (!option || (option.disabled && !prior.includes(option.id)) ||
          (parentId && field.options.find((candidate) => candidate.id === parentId)?.disabled && !prior.includes(option.id)))
        invalid('Choose an enabled field option');
      return option.id;
    }
    if (!Array.isArray(value)) return optionId(value);
    if (field.kind === 'cascade') {
      const parent = optionId(value[0]!);
      return value.length === 1 ? [parent] : [parent, optionId(value[1]!, parent)];
    }
    const ids = value.map((item) => optionId(item));
    if (new Set(ids).size !== ids.length) invalid('Choose each option once');
    return ids;
  }
  if (isVersionCustomField(field.kind)) {
    const versionProject = projectId ?? invalid('Select a project before configuring a version default');
    const ids = Array.isArray(value) ? value : [String(value)];
    const existing = previous == null ? [] : [previous].flat().map(String);
    try {
      await validateVersionIds(client, versionProject, ids, existing);
    } catch (error) {
      if (!skipUnavailableDefault || !(error instanceof ApiError)) throw error;
      if (error.getStatus() === 404) return null;
      if (error.getStatus() !== 409) throw error;
      const replacements = await replacementVersionDefaults(client, versionProject, ids);
      await validateVersionIds(client, versionProject, replacements, existing);
      return Array.isArray(value) && replacements.length ? replacements : replacements[0] ?? null;
    }
  }
  if (field.kind === 'group' || field.kind === 'groups') {
    const ids = Array.isArray(value) ? value : [value];
    const allowed = skipUnavailableDefault ||
      ids.every(id => [previous, field.defaultValue].flat().includes(id)) ||
      (projectId !== null && await access.can(actor, 'permissions.manage', {projectId}, client, 'read')) ||
      await access.can(actor, 'permissions.admin', {}, client, 'read');
    if (!allowed) throw new ApiError(404, 'NOT_FOUND', 'Group not found');
    if ((await client.query('SELECT id FROM permission_groups WHERE id=ANY($1::uuid[])', [ids])).rowCount !== ids.length) {
      if (skipUnavailableDefault) return null;
      throw new ApiError(404, 'NOT_FOUND', 'Group not found');
    }
  }
  if (field.kind === 'project') {
    if (!(await access.can(actor, 'project.view', {projectId: String(value)}, client, 'read'))) {
      if (skipUnavailableDefault) return null;
      throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    }
  }
  if (field.kind === 'user' || field.kind === 'users') {
    const ids = Array.isArray(value) ? value : [value];
    const {rows} = await client.query<{id: string; sysadmin: boolean}>(
      `SELECT id,sysadmin FROM users WHERE id=ANY($1::uuid[]) AND ${selectablePerson('users')}`,
      [ids],
    );
    if (rows.length !== ids.length) {
      if (skipUnavailableDefault) return null;
      throw new ApiError(404, 'NOT_FOUND', 'Active user not found');
    }
    if (projectId) {
      for (const user of rows)
        if (!(await access.can({...actor, ...user}, 'issue.view', {projectId}, client))) {
          if (skipUnavailableDefault) return null;
          invalid('Select a user with access to the project');
        }
    }
  }
  return value;
}
