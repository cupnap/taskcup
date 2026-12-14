import {
  actionRules, createIssueSchema, updateIssueFieldsSchema, updateIssueSchema,
  type Action, type Actor, type IssueHistoryDisplay, type IssueListGroupValue, type IssueSummary,
} from '@taskcup/shared';
import type { ZodType } from 'zod';
import { z } from 'zod';
import { parse, type AccessService, type Transaction } from '../../core';
import type { IssueChange } from './changes';
import type { IssueConnection } from './reader';

type HistoryValue = string | number | null;
type EditContext = {typeChanged: boolean; transition: boolean; lostNodes?: string[]; projectChanged?: boolean;
  coreFields?: ReadonlySet<string>; issueStamp?: {written: boolean}};
type ExtensionUpdate = {before: HistoryValue; after: HistoryValue};
type HistoryContext = {issueId: string; actor: Actor; client: IssueConnection};
type HistoryText = string | null;
type FormattedHistoryValue = HistoryText | {text: HistoryText; fieldName: string};
type ExtensionHistory = {
  labelKey: string;
  referenceSource?: boolean;
  // Optional additional visibility based on the actor, such as a site directory policy.
  visibleTo?(actor: Actor, bindActorId: () => string, project: string): string;
  // Receives every value of a history page at once. Values can predate the current field definition.
  format?(values: readonly unknown[], context: HistoryContext): readonly FormattedHistoryValue[] | Promise<readonly FormattedHistoryValue[]>;
};
type IssueCreationValue<Input> = {id:string;value:Input};

export interface IssueExtension<Input = unknown, Patch = Input> {
  key: string;
  readAction?: Action;
  create?: {
    schema: ZodType<Input>;
    save(tx: Transaction, issue: IssueSummary, fields: Input, actor: Actor, access: AccessService): Promise<void>;
    screenFields?(fields: Input): string[];
    assigneeCandidates?(tx: Transaction, projectId: string, fields: Input): Promise<readonly string[]>;
    batchAssigneeCandidates?(tx: Transaction, projectId: string, values: readonly Input[]): Promise<readonly (readonly string[])[]>;
    saveBatch?(tx: Transaction, projectId: string, fields: readonly IssueCreationValue<Input>[], actor: Actor, access: AccessService): Promise<void>;
    canSkipBatchSave?(tx:Transaction,scope:{projectId:string;typeId:string},values:readonly Input[]):Promise<boolean>;
  };
  update?: {
    schema: ZodType<Patch>;
    action?: Action;
    projectConfiguration?: boolean;
    onTypeChange?: () => Patch;
    onProjectMove?(tx: Transaction, issues: readonly IssueSummary[], actor: Actor, access: AccessService):
      Promise<ReadonlyMap<string,IssueChange[]>>;
    // Recalculate values derived from already authorized issue changes.
    onCoreChange?: (fields: ReadonlySet<string>) => Patch | undefined;
    screenFields?(fields: Patch): string[];
    // Use the same connection to read the old value and save the new one. The issue row is locked.
    // Return undefined for a no-op. Return dates as ISO strings.
    save(tx: Transaction, issue: IssueSummary, fields: Patch, actor: Actor, context: EditContext, access: AccessService): Promise<ExtensionUpdate | IssueChange[] | undefined>;
  };
  history?: ExtensionHistory;
  // Value from the already-visible issue row. SQL NULL omits the extension.
  // A presence expression can defer reading the value until it exists.
  readExpression?: string | {presentWhen: string};
  present?(
    issues: readonly IssueSummary[], actor: Actor, client: IssueConnection, access: AccessService,
  ): Promise<ReadonlyMap<string, unknown>>;
  listGroups?(
    issues: readonly IssueSummary[], actor: Actor, client: IssueConnection, access: AccessService,
  ): Promise<ReadonlyMap<string, readonly IssueListGroupValue[]>>;
}

const extensions = new Map<string, Omit<IssueExtension, 'key'>>();
export const selectedIssueExtensions = Symbol('selectedIssueExtensions');
export type SelectedIssueExtensions = {[selectedIssueExtensions]?: Record<string, unknown>};

export function selectIssueExtensions(only?: ReadonlySet<string>) {
  const fields = [...extensions].flatMap(([key,{readExpression}]) => {
    if (!readExpression || only && !only.has(key)) return [];
    const sql = typeof readExpression === 'string' ? readExpression : readExpression.presentWhen;
    return [`'${key}',${sql}`];
  });
  return `jsonb_build_object(${fields.join(',')}) AS "selectedExtensions"`;
}

const coreFields = new Set([
  'title', 'description', 'typeId', 'statusId', 'priorityId', 'assigneeId', 'authorId',
  'parentId', 'labels', 'dueDate', 'resolvedAt', 'comment', 'commentBody', 'attachment', 'link',
]);

export function registerIssueExtension<Input, Patch = Input>(extension: IssueExtension<Input, Patch>) {
  const {key, readAction, create, update, history, readExpression, present, listGroups} = extension;
  if (!/^[a-z][a-zA-Z0-9_-]{0,63}$/.test(key) || extensions.has(key) || ((update || history) && coreFields.has(key)))
    throw new Error('Invalid or duplicate issue extension: ' + key);
  if (update?.action && actionRules[update.action]?.scope !== 'project')
    throw new Error('Issue extension editing requires a project action: ' + key);
  if (readAction && actionRules[readAction]?.scope !== 'project')
    throw new Error('Issue extension reading requires a project action: ' + key);
  const entry: Omit<IssueExtension,'key'> = {
    readAction, readExpression,
    create: create && {
      schema: create.schema,
      save: (tx: Transaction, issue: IssueSummary, fields: unknown, actor: Actor, access: AccessService) =>
        create.save(tx, issue, fields as Input, actor, access),
      screenFields: create.screenFields && ((fields: unknown) => create.screenFields!(fields as Input)),
      assigneeCandidates: create.assigneeCandidates && ((tx: Transaction, projectId: string, fields: unknown) =>
        create.assigneeCandidates!(tx, projectId, fields as Input)),
      batchAssigneeCandidates: create.batchAssigneeCandidates && ((tx: Transaction, projectId: string, values: readonly unknown[]) =>
        create.batchAssigneeCandidates!(tx, projectId, values as readonly Input[])),
      saveBatch: create.saveBatch && ((tx: Transaction, projectId: string, fields: readonly IssueCreationValue<unknown>[], actor:Actor, access:AccessService) =>
        create.saveBatch!(tx, projectId, fields as readonly IssueCreationValue<Input>[], actor, access)),
      canSkipBatchSave: create.canSkipBatchSave && ((tx:Transaction,scope:{projectId:string;typeId:string},values:readonly unknown[]) =>
        create.canSkipBatchSave!(tx,scope,values as readonly Input[])),
    },
    update: update && {
      schema: update.schema,
      action: update.action,
      onTypeChange: update.onTypeChange,
      onProjectMove: update.onProjectMove,
      onCoreChange: update.onCoreChange,
      screenFields: update.screenFields && ((fields: unknown) => update.screenFields!(fields as Patch)),
      save: (tx: Transaction, issue: IssueSummary, fields: unknown, actor: Actor, context: EditContext, access: AccessService) =>
        update.save(tx, issue, fields as Patch, actor, context, access),
    },
    history, present, listGroups,
  };
  extensions.set(key, entry);
  return () => { if (extensions.get(key) === entry) extensions.delete(key); };
}

export function issueRuleFields() {
  const fields = new Map<string, string | undefined>([...coreFields].map(key => [key, undefined]));
  for (const [key, {present, history}] of extensions)
    if (present || history) fields.set(key, history?.labelKey);
  return [...fields].map(([key, label]) => ({key, label}));
}

export async function readRegisteredIssueFields(
  issue: IssueSummary, keys: readonly string[], actor: Actor, client: IssueConnection, access: AccessService,
) {
  const selected = [issue];
  const values = new Map<string, unknown>();
  for (const key of keys) {
    const extension = extensions.get(key);
    if (!extension?.present || (extension.readAction &&
      !await access.can(actor, extension.readAction, {projectId: issue.projectId}, client, 'read'))) continue;
    const data = await extension.present(selected, actor, client, access);
    values.set(key, data.get(issue.id) ?? null);
  }
  return values;
}

export function issueCreateRequestSchema() {
  const shape = Object.fromEntries([...extensions].flatMap(([key, {create}]) => create ? [[key, create.schema]] : []));
  return createIssueSchema.extend({
    assigneeId: createIssueSchema.shape.assigneeId.describe('Omit for automatic assignment. Use null for unassigned.'),
    extensions: z.object(shape).strict().prefault({}),
  });
}

function issueUpdateExtensionsSchema() {
  const shape = Object.fromEntries([...extensions].flatMap(([key, {update}]) => update ? [[key, update.schema]] : []));
  return z.object(shape).partial().strict();
}

export function issueUpdateRequestSchema() {
  return updateIssueFieldsSchema.extend({extensions: issueUpdateExtensionsSchema().optional()});
}

export function parseIssueCreation(body: unknown) {
  return parse(issueCreateRequestSchema(), body);
}

export function parseIssueUpdate(body: unknown, deferRequiredFields = false) {
  const schema = deferRequiredFields ? updateIssueFieldsSchema : updateIssueSchema;
  const {extensions: input, ...patch} = parse(schema, body);
  if (!input) return {patch, extensions: {}};
  const fields = parse(z.object({extensions: issueUpdateExtensionsSchema()}), {extensions: input});
  return {patch, extensions: fields.extensions};
}

export function submittedIssueExtensionFields(fields: Record<string, unknown>, operation: 'create' | 'update') {
  return Object.entries(fields).flatMap(([key, value]) =>
    value === undefined ? [] : extensions.get(key)?.[operation]?.screenFields?.(value) ?? [key],
  );
}

export async function saveIssueExtensions(tx: Transaction, issue: IssueSummary, fields: Record<string, unknown>, actor: Actor, access: AccessService) {
  for (const [key, value] of Object.entries(fields))
    await extensions.get(key)?.create?.save(tx, issue, value, actor, access);
}

export async function supportsIssueExtensionBatchSave(tx:Transaction,projectId:string,typeId:string,items:Record<string,unknown>[]) {
  const names = new Set(items.flatMap(fields => Object.keys(fields)));
  for (const name of names) {
    const create = extensions.get(name)?.create;
    if (create?.saveBatch) continue;
    const check = create?.canSkipBatchSave;
    if (!check || !await check(tx,{projectId,typeId},items.map(fields => fields[name]))) return false;
  }
  return true;
}

export async function saveIssueExtensionsBatch(tx:Transaction,projectId:string,
  items:readonly {id:string;fields:Record<string,unknown>}[],actor:Actor,access:AccessService) {
  for (const [key,{create}] of extensions) {
    if (!create?.saveBatch) continue;
    const supplied = items.flatMap(({id,fields}) => fields[key] === undefined ? [] : [{id,value:fields[key]}]);
    if (supplied.length) await create.saveBatch(tx,projectId,supplied,actor,access);
  }
}

export async function issueBatchAssigneeCandidates(tx:Transaction,projectId:string,items:readonly Record<string,unknown>[]) {
  const candidates = items.map(() => new Set<string>());
  if (!items.length) return candidates;
  for (const [key,{create}] of extensions) {
    if (!create?.assigneeCandidates) continue;
    if (!create.batchAssigneeCandidates) return null;
    const values = await create.batchAssigneeCandidates(tx,projectId,items.map(fields => fields[key]));
    for (const [index,ids] of values.entries()) for (const id of ids) candidates[index]!.add(id);
  }
  return candidates;
}

export async function issueAssigneeCandidates(tx: Transaction, projectId: string, fields: Record<string, unknown>) {
  const candidates = new Set<string>();
  for (const [key, {create}] of extensions) {
    if (create?.assigneeCandidates)
      for (const id of await create.assigneeCandidates(tx, projectId, fields[key])) candidates.add(id);
  }
  return candidates;
}

export function issueExtensionHistoryFilter(access: AccessService, actor: Actor, values: unknown[], project?: string) {
  let filter = '';
  for (const [field, {readAction, history}] of extensions) {
    if (!history || (!readAction && !history.visibleTo)) continue;
    const fieldParam = values.push(field);
    const predicates: string[] = [];
    if (readAction) {
      const allowed = access.accessibleProjects(actor, readAction, 'read');
      const sql = allowed.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (fieldParam + Number(index)));
      values.push(...allowed.values);
      const visible = `(SELECT id FROM (${sql}) allowed)`;
      predicates.push(`${project ?? "i.project_id"} IN ${visible}`);
      if (history.referenceSource)
        predicates.push(`(h.reference_project_id IS NULL OR h.reference_project_id IN ${visible})`);
    }
    if (history.visibleTo) predicates.push(history.visibleTo(actor, () => '$' + values.push(actor.id), project ?? 'i.project_id'));
    filter += ` AND (split_part(h.field,'.',1)<>$${fieldParam} OR (${predicates.join(' AND ')}))`;
  }
  return filter;
}

export async function prepareIssueExtensionUpdates(
  tx: Transaction, access: AccessService, issue: IssueSummary, fields: Record<string, unknown>, actor: Actor,
  context: EditContext, screenFields: ReadonlySet<string>,
) {
  const writes: Array<{field: string; update: NonNullable<IssueExtension['update']>; value: unknown}> = [];
  for (const [field, {update}] of extensions) {
    if (!update) continue;
    const supplied = Object.hasOwn(fields, field);
    const typeChange=context.typeChanged && update.onTypeChange;
    const refresh=!supplied && !typeChange && context.coreFields ? update.onCoreChange?.(context.coreFields) : undefined;
    if (!supplied && !typeChange && refresh===undefined) continue;
    const value = supplied ? fields[field] : typeChange ? typeChange() : refresh;
    const submitted = supplied ? update.screenFields?.(value) : undefined;
    if (refresh === undefined && (!submitted?.length || !submitted.every((id) => screenFields.has(id))))
      await access.requireProject(actor, update.action ?? (context.projectChanged ? 'issue.create' : 'issue.edit'),
        issue.projectId, tx.client, context.projectChanged ? undefined : issue.id);
    writes.push({field, update, value});
  }
  return async (target = issue) => {
    const changes: IssueChange[] = [];
    for (const {field, update, value} of writes) {
      const change = await update.save(tx, target, value, actor, context, access);
      if (Array.isArray(change)) changes.push(...change);
      else if (change) changes.push({field, ...change});
    }
    return changes;
  };
}

export async function updateIssueExtensions(
  tx: Transaction, access: AccessService, issue: IssueSummary, fields: Record<string, unknown>, actor: Actor,
  context: EditContext, screenFields: ReadonlySet<string>,
) {
  return (await prepareIssueExtensionUpdates(tx, access, issue, fields, actor, context, screenFields))();
}

export async function moveIssueExtensions(
  tx: Transaction, access: AccessService, issues: readonly IssueSummary[], actor: Actor,
) {
  const changes = new Map<string,IssueChange[]>();
  if (!issues.length) return changes;
  const projectId = issues[0]!.projectId;
  const authorized = new Set<Action>();
  const append = (id: string, additions: IssueChange[]) => {
    if (!additions.length) return;
    const previous = changes.get(id);
    if (previous) previous.push(...additions);
    else changes.set(id,additions);
  };
  for (const [field,{update}] of extensions) {
    if (!update?.onTypeChange) continue;
    const action = update.action ?? 'issue.create';
    if (!authorized.has(action)) {
      await access.requireProject(actor,action,projectId,tx.client);
      authorized.add(action);
    }
    if (update.onProjectMove) {
      for (const [id,additions] of await update.onProjectMove(tx,issues,actor,access)) append(id,additions);
      continue;
    }
    for (const issue of issues) {
      const change = await update.save(tx,issue,update.onTypeChange(),actor,
        {projectChanged:true,typeChanged:true,transition:false},access);
      if (change) append(issue.id,Array.isArray(change) ? change : [{field,...change}]);
    }
  }
  return changes;
}

const rawText = (value: unknown): HistoryText =>
  value == null ? null : typeof value === 'string' ? value : JSON.stringify(value);

async function formatValues(format: NonNullable<ExtensionHistory['format']>, values: readonly unknown[], context: HistoryContext) {
  const attempt = async (batch: readonly unknown[]) => {
    const texts = await format(batch, context);
    if (texts.length !== batch.length) throw new Error('History formatter returned a different number of values');
    return texts;
  };
  try {
    return await attempt(values);
  } catch {
    const texts: FormattedHistoryValue[] = [];
    for (const value of values) {
      try {
        texts.push((await attempt([value]))[0] ?? null);
      } catch {
        texts.push(rawText(value));
      }
    }
    return texts;
  }
}

export async function formatIssueExtensionHistory(
  changes: readonly IssueChange[], context: HistoryContext,
): Promise<(IssueHistoryDisplay | undefined)[]> {
  const groups = new Map<ExtensionHistory, number[]>();
  for (const [index, {field}] of changes.entries()) {
    const history = extensions.get(field.split('.')[0]!)?.history;
    if (history) groups.set(history, [...(groups.get(history) ?? []), index]);
  }
  const displays: (IssueHistoryDisplay | undefined)[] = changes.map(() => undefined);
  for (const [{labelKey, format}, indexes] of groups) {
    const texts = format && await formatValues(
      format, indexes.flatMap((index) => [changes[index]!.before, changes[index]!.after]), context,
    );
    indexes.forEach((index, position) => {
      if (!texts) {
        displays[index] = {labelKey};
        return;
      }
      const before = texts[position * 2] ?? null;
      const after = texts[position * 2 + 1] ?? null;
      const fieldName = (after && typeof after === 'object' ? after.fieldName : null)
        ?? (before && typeof before === 'object' ? before.fieldName : null);
      displays[index] = {
        labelKey,
        ...(fieldName && {fieldName}),
        beforeText: before && typeof before === 'object' ? before.text : before,
        afterText: after && typeof after === 'object' ? after.text : after,
      };
    });
  }
  return displays;
}

export async function presentIssueExtensions<T extends IssueSummary>(
  issues: T[], actor: Actor, client: IssueConnection, access: AccessService, poolReads = false,
  only?: ReadonlySet<string>, projectedRows?: ReadonlyMap<string, Record<string, unknown>>,
) {
  if (!issues.length || !extensions.size) return issues;
  type Field = {key: string; data: ReadonlyMap<string, unknown>; allowed?: Set<string>};
  const readers = [...extensions].filter(([key, extension]) => (extension.present || extension.readExpression) && (!only || only.has(key)));
  const read = async ([key, {present, readAction, readExpression}]: typeof readers[number]): Promise<Field | undefined> => {
    const projection = readExpression ? projectedRows : undefined;
    const presence = typeof readExpression === 'object';
    const pending = projection ? issues.filter(issue => !projection.has(issue.id) ||
      presence && projection.get(issue.id)?.[key] === true) : issues;
    const fetched = pending.length && present ? await present(pending, actor, client, access) : undefined;
    const projected = projection && !presence ? new Map(issues.flatMap(issue => {
      const value = projection.get(issue.id)?.[key];
      return value === undefined || value === null ? [] : [[issue.id, value] as const];
    })) : undefined;
    const data = projected?.size ? new Map([...(fetched ?? []), ...projected]) : fetched;
    if (!data?.size) return;
    const allowed = readAction ? new Set<string>() : undefined;
    if (allowed && readAction) {
      const projectIds = new Set(issues.filter(issue => data.has(issue.id)).map(issue => issue.projectId));
      for (const projectId of projectIds)
        if (await access.can(actor, readAction, {projectId}, client, 'read')) allowed.add(projectId);
    }
    return {key,data,allowed};
  };
  const fields: Field[] = [];
  // Pool-backed HTTP readers bound each wave so one response cannot queue all
  // extension reads ahead of other requests. Transactional readers stay serial.
  const width = poolReads ? 4 : 1;
  for (let index = 0; index < readers.length; index += width) {
    const batch = poolReads
      ? await Promise.all(readers.slice(index,index+width).map(read))
      : [await read(readers[index]!)];
    fields.push(...batch.filter(field => field !== undefined));
  }
  return issues.map((issue) => {
    const values = fields.flatMap(({key, data, allowed}) =>
      data.has(issue.id) && (!allowed || allowed.has(issue.projectId)) ? [[key, data.get(issue.id)]] : [],
    );
    return values.length ? {...issue, extensions: Object.fromEntries(values)} : issue;
  });
}

export async function presentIssueListGroups(
  key: string, issues: readonly IssueSummary[], actor: Actor, client: IssueConnection, access: AccessService,
) {
  const extension = extensions.get(key);
  if (!extension?.listGroups) return new Map<string, readonly IssueListGroupValue[]>();
  let visible = issues;
  if (extension.readAction) {
    const allowed = new Set<string>();
    const projectIds = new Set(issues.map(issue => issue.projectId));
    for (const projectId of projectIds)
      if (await access.can(actor, extension.readAction, {projectId}, client, 'read')) allowed.add(projectId);
    if (allowed.size < projectIds.size) visible = issues.filter(issue => allowed.has(issue.projectId));
  }
  if (!visible.length) return new Map<string, readonly IssueListGroupValue[]>();
  return extension.listGroups(visible, actor, client, access);
}
