import {
  documentToText, idSchema, richDocumentSchema, workflowResolutionSchema, workflowRuleFields,
  type Actor, type Issue, type IssueTransition, type WorkflowPostFunction,
} from '@taskcup/shared';
import {ApiError, type AccessService} from '../../core';
import {appendAudit} from '../../core/audit';
import type {HeldFields} from '../customfields';
import {writeWorkflowResolution, type IssueChange, type IssueConnection, type TransitionPostFunction} from '../issues';
export {writeWorkflowResolution} from '../issues';
import {isCustomRuleField, isWorkflowExtensionField, readWorkflowRuleValues, workflowExtensionInput} from './rule-values';

type Current = Omit<Issue, 'actions' | 'descriptionDocument'>;

// Discover write locks before taking the permission and workflow row locks.
export async function workflowTransitionWriteLocks(projectId: string, statusId: string | undefined, client: IssueConnection) {
  const {rows: [locks]} = await client.query<{version: number; security: boolean; assignment: boolean; regex: boolean}>(
    `SELECT w.version,locks.* FROM workflow_schemes w CROSS JOIN LATERAL (
       SELECT coalesce(bool_or(e->'postFunctions' @> '[{"kind":"security-level"}]'),false) AS security,
         coalesce(bool_or(e ? 'assignment'
           OR e->'postFunctions' @> '[{"kind":"assign"}]'
           OR e->'postFunctions' @> '[{"field":"assigneeId"}]'),false) AS assignment,
         coalesce(bool_or(e->'validators' @> '[{"kind":"regex"}]'),false) AS regex
       FROM jsonb_array_elements(w.live->'workflows') f CROSS JOIN LATERAL jsonb_array_elements(f->'transitions') e
       WHERE $2::text IS NULL OR e->>'to'=$2
     ) locks WHERE w.project_id=$1`,
    [projectId, statusId ?? null],
  );
  if (!locks) throw new ApiError(404, 'NOT_FOUND', 'Workflow scheme not found');
  return locks;
}

export async function workflowSecurityMutationsInScope(client: IssueConnection, projectIds: readonly string[] | null) {
  const {rows: [result]} = await client.query<{found: boolean}>(
    `SELECT EXISTS (
        SELECT FROM workflow_schemes WHERE ($1::uuid[] IS NULL OR project_id=ANY($1::uuid[]))
          AND live @> '{"workflows":[{"transitions":[{"postFunctions":[{"kind":"security-level"}]}]}]}'
     ) AS found`, [projectIds],
  );
  return result!.found;
}

export async function activeWorkflowResolution(client: IssueConnection, key: string) {
  const query = () => client.query<{id: string}>(
    `SELECT id FROM issue_resolutions WHERE retired_at IS NULL
     AND (id::text=$1 OR legacy_key=$1 OR ($1='default' AND is_default)) FOR SHARE`, [key],
  );
  const {rows: [resolution]} = await query();
  if (resolution) return resolution;
  // A former default might fail its WHERE recheck after waiting on a row lock.
  if (key === 'default') return (await query()).rows[0];
  const result = await client.query(
    `SELECT 1 FROM issue_resolutions r JOIN issue_config_migrations m ON m.source_ids @> ARRAY[r.id]
     WHERE m.state<>'completed' AND (r.id::text=$1 OR r.legacy_key=$1) LIMIT 1`, [key],
  );
  if (result.rowCount) throw new ApiError(409, 'ISSUE_CONFIG_MIGRATING', 'This resolution is being replaced');
  return undefined;
}


function invalidRuleValue(field: string) {
  return new ApiError(422, 'WORKFLOW_POST_FUNCTION_VALUE', 'A post-function value is invalid for its field', {field});
}

export function workflowPostFunctions(
  rules: readonly WorkflowPostFunction[] | undefined,
  issue: Current, destination: IssueTransition, actor: Actor, access: AccessService, held: HeldFields,
): TransitionPostFunction | undefined {
  if (!rules?.length) return;
  return async ({tx, writeFields, readIssue, applySecurityLevel}) => {
    const {client} = tx;
    const changes: IssueChange[] = [];
    const scope = {projectId: issue.projectId, issueId: issue.id, actorId: actor.id};
    const eventNames = new Set<string>();
    const webhookTargets = new Set<string>();
    let sharedScheme: boolean | undefined;
    async function shared() {
      if (sharedScheme === undefined) {
        const {rows: [scheme]} = await client.query<{shared: boolean}>(
          'SELECT shared_scheme_id IS NOT NULL AS shared FROM workflow_schemes WHERE project_id=$1', [issue.projectId],
        );
        sharedScheme = scheme?.shared ?? false;
      }
      return sharedScheme;
    }
    async function securityLevel(levelId: string | null) {
      if (levelId === null || !await shared()) return levelId;
      const {rows: [level]} = await client.query<{id: string}>(
        'SELECT id FROM permission_levels WHERE project_id=$1 AND scheme_level_id=$2 AND NOT retiring FOR SHARE',
        [issue.projectId, levelId],
      );
      if (!level) throw new ApiError(409, 'WORKFLOW_STALE', 'The workflow security level is unavailable');
      return level.id;
    }
    async function read(field: string) {
      const current = await readIssue();
      const values = await readWorkflowRuleValues(client, current, [field], actor, access);
      if (!values.has(field)) throw invalidRuleValue(field);
      return values.get(field);
    }
    async function write(field: string, value: unknown) {
      if (field === 'resolutionId') {
        const key = workflowResolutionSchema.nullable().safeParse(value);
        if (!key.success) throw invalidRuleValue(field);
        const reopening = (issue.status.category === 'done' || !!issue.resolvedAt) && destination.category !== 'done';
        if (key.data !== null && reopening)
          throw new ApiError(409, 'WORKFLOW_RESOLUTION_CONFLICT', 'The workflow clears the resolution when reopening');
        const resolution = key.data === null ? null : await activeWorkflowResolution(client, key.data);
        if (key.data !== null && !resolution)
          throw new ApiError(409, 'WORKFLOW_STALE', 'The workflow resolution is unavailable');
        const changed = await writeWorkflowResolution(client, issue.id, resolution?.id ?? null);
        if (changed) changes.push(changed);
      } else if (isCustomRuleField(field)) {
        await writeFields({extensions: {customFields: {[field]: value}}});
      } else if (isWorkflowExtensionField(field)) {
        await writeFields({extensions: {[field]: workflowExtensionInput(field, value)}});
      } else if (field === 'description') {
        await writeFields({description: value ?? '', descriptionVersion: (await readIssue()).descriptionVersion});
      } else {
        await writeFields({[field]: field === 'labels' && value === null ? [] : value});
      }
    }
    async function assignee(rule: Extract<WorkflowPostFunction, {kind: 'assign'}>) {
      switch (rule.source) {
        case 'current': return actor.id;
        case 'author': return issue.authorId;
        case 'lead': return (await client.query<{lead_id: string | null}>(
          'SELECT lead_id FROM projects WHERE id=$1', [issue.projectId],
        )).rows[0]?.lead_id ?? null;
        case 'clear': return null;
        case 'field': {
          if (!rule.field) throw invalidRuleValue('assigneeId');
          const value = idSchema.nullable().safeParse(await read(rule.field));
          if (!value.success) throw invalidRuleValue('assigneeId');
          return value.data;
        }
      }
    }
    // A rule neither writes into a field that waits for an administrator nor takes anything out of it, nor out of one whose value
    // is unknown, unless an earlier rule of the transition has filled it.
    async function heldField(rule: WorkflowPostFunction) {
      const waiting = workflowRuleFields(rule).flatMap(id => held.get(id) ?? []);
      const closed = waiting.find(field => field.hidden || field.unconfirmed);
      if (closed) return closed;
      const source = waiting.find(({id}) => rule.kind === 'copy-field' ? id === rule.source : rule.kind === 'assign');
      return source && !(await readWorkflowRuleValues(client, await readIssue(), [source.id], actor, access)).has(source.id) ? source : undefined;
    }
    for (const rule of rules) {
      const skipped = await heldField(rule);
      if (skipped) {
        await appendAudit(client, undefined, {action: 'workflow.rule.skip', actorId: actor.id, via: 'system', credentialId: null, ip: null, userAgent: 'other',
          objectId: issue.id, objectName: skipped.name, projectId: issue.projectId, details: {method: 'INTERNAL', route: 'workflow/rules/' + rule.kind}});
        continue;
      }
      switch (rule.kind) {
        case 'set-field': await write(rule.field, rule.value); break;
        case 'copy-field': {
          const value = await read(rule.source);
          const document = rule.field === 'title' || isWorkflowExtensionField(rule.field)
            ? richDocumentSchema.safeParse(value) : undefined;
          await write(rule.field, document?.success ? documentToText(document.data) : value);
          break;
        }
        case 'clear-field': await write(rule.field, null); break;
        case 'assign': await write('assigneeId', await assignee(rule)); break;
        case 'security-level':
          if (!issue.type.subtask) await applySecurityLevel(await securityLevel(rule.levelId));
          break;
        case 'event': eventNames.add(rule.name); break;
        case 'webhook': webhookTargets.add(rule.subscriptionId); break;
      }
    }
    if (eventNames.size) tx.publish({
      type: 'workflow.transition.event',
      payload: {...scope, names: [...eventNames]},
    });
    if (webhookTargets.size) {
      const targetScope = await shared() ? 'system' : 'project';
      for (const subscriptionId of webhookTargets) tx.publish({
        type: 'workflow.transition.webhook',
        payload: {...scope, subscriptionId, scope: targetScope},
      });
    }
    return changes;
  };
}
