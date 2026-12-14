import {
  updateIssueFieldsSchema, workflowResolutionSchema, workflowRuleFields, type Action, type Actor, type WorkflowEdge, type WorkflowScheme,
} from '@taskcup/shared';
import {AccessService, ApiError} from '../../core';
import {issueUpdateRequestSchema, type IssueConnection} from '../issues';
import {validateWorkflowPatterns} from './rule-checks';
import {isCustomRuleField, isWorkflowExtensionField} from './rule-values';

export function workflowEdgeFields(edge: WorkflowEdge) {
  return [
    ...(edge.requiredFields ?? []), ...(edge.screenFields ?? []),
    ...[...(edge.conditions ?? []), ...(edge.validators ?? []), ...(edge.postFunctions ?? [])].flatMap(workflowRuleFields),
  ];
}

const coreKinds: Record<string, string> = {
  title: 'text', description: 'textarea', authorId: 'user', assigneeId: 'user', dueDate: 'date',
  startDate: 'date', environment: 'textarea', epicName: 'text', epicColor: 'text', epicStatus: 'text',
  createdAt: 'datetime', updatedAt: 'datetime', resolvedAt: 'datetime',
  priorityId: 'priority', resolutionId: 'resolution', labels: 'labels', storyPoints: 'number',
  components: 'components', fixVersions: 'versions', affectedVersions: 'versions',
};
const dateKinds = ['date', 'datetime'];
const issueFields = updateIssueFieldsSchema.shape;
const invalidReference = () => new ApiError(400, 'INVALID_INPUT', 'A workflow rule references an unavailable resource');

export async function validateWorkflowRuleReferences(
  client: IssueConnection, scheme: WorkflowScheme, projectId: string | null, shared = false,
) {
  const edges = scheme.workflows.flatMap(workflow => workflow.transitions);
  validateWorkflowPatterns(client, edges);
  const fields = [...new Set(edges.flatMap(workflowEdgeFields).filter(isCustomRuleField))];
  const definitions = new Map<string, string>();
  if (fields.length) {
    const {rows} = await client.query<{id: string; kind: string}>(
      'SELECT id,kind FROM customfield_definitions WHERE id=ANY($1::uuid[])', [fields],
    );
    for (const {id, kind} of rows) definitions.set(id, kind);
  }
  const kindOf = (field: string) => definitions.get(field) ?? coreKinds[field];
  const posts = edges.flatMap(edge => edge.postFunctions ?? []);
  for (const rule of edges.flatMap(edge => edge.validators ?? [])) {
    if (rule.kind === 'regex' && !['text', 'textarea'].includes(kindOf(rule.field) ?? ''))
      throw invalidReference();
    if (rule.kind === 'date-compare' && (!dateKinds.includes(kindOf(rule.field) ?? '') ||
      (rule.target.kind === 'field' && !dateKinds.includes(kindOf(rule.target.field) ?? ''))))
      throw invalidReference();
    if (rule.kind === 'user-permission' && kindOf(rule.field) !== 'user') throw invalidReference();
  }
  const copyKind = (field: string) => {
    const kind = kindOf(field);
    return kind === 'textarea' || kind === 'readonly' ? 'text' : kind;
  };
  const extensionFields = posts.some(rule => rule.kind === 'set-field' && isWorkflowExtensionField(rule.field))
    ? issueUpdateRequestSchema().shape.extensions.unwrap().shape : undefined;
  for (const rule of posts) {
    if (rule.kind === 'assign' && rule.source === 'field' && kindOf(rule.field!) !== 'user') throw invalidReference();
    if (rule.kind === 'copy-field' && (!copyKind(rule.source) || copyKind(rule.source) !== copyKind(rule.field) ||
      ['readonly', 'hidden-switch'].includes(kindOf(rule.field) ?? '')))
      throw new ApiError(400, 'WORKFLOW_INCOMPATIBLE_COPY', 'Workflow copy fields must have compatible types');
    if (rule.kind === 'clear-field' && ['title', 'priorityId'].includes(rule.field)) throw invalidReference();
    if (rule.kind === 'set-field' && !isCustomRuleField(rule.field)) {
      const schema = rule.field === 'resolutionId' ? workflowResolutionSchema.nullable()
        : isWorkflowExtensionField(rule.field) ? extensionFields?.[rule.field]
          : issueFields[rule.field as keyof typeof issueFields];
      if (!schema?.safeParse(rule.value).success) throw new ApiError(400, 'INVALID_INPUT', 'Invalid workflow field value');
      if (rule.field === 'resolutionId' && rule.value !== null && !(await client.query(
        `SELECT id FROM issue_resolutions WHERE retired_at IS NULL
           AND (id::text=$1 OR legacy_key=$1 OR ($1='default' AND is_default))`, [rule.value],
      )).rowCount) throw invalidReference();
    }
  }

  const levels = workflowSecurityLevelIds(scheme);
  if (levels.length) {
    const matched = projectId ? await client.query(
      `SELECT id FROM permission_levels WHERE ${shared ? 'scheme_level_id' : 'id'}=ANY($1::uuid[])
        AND project_id=$2 AND NOT retiring`, [levels, projectId],
    ) : await client.query('SELECT id FROM issue_security_scheme_levels WHERE id=ANY($1::uuid[])', [levels]);
    if (matched.rowCount !== levels.length) throw invalidReference();
  }
  const webhooks = [...new Set(posts.flatMap(rule => rule.kind === 'webhook' ? [rule.subscriptionId] : []))];
  if (webhooks.length && (await client.query(
    `SELECT id FROM webhook_subscriptions WHERE id=ANY($1::uuid[])
      AND project_id IS NOT DISTINCT FROM $2::uuid AND deleted_at IS NULL
      AND oauth_grant_id IS NULL AND plugin_installation_id IS NULL`, [webhooks, shared ? null : projectId],
  )).rowCount !== webhooks.length) throw invalidReference();

  const principals = [
    ...edges.flatMap(edge => (edge.conditions ?? []).flatMap(rule => rule.kind === 'principal' ? [rule.principal] : [])),
    ...[...scheme.statuses, ...edges].flatMap(item => (item.properties?.permissions ?? []).flatMap(restriction => restriction.allow)),
  ];
  const groups = [...new Set(principals.flatMap(p => p.kind === 'group' ? [p.id] : []))];
  const roles = [...new Set(principals.flatMap(p => p.kind === 'role' ? [p.id] : []))];
  const users = [...new Set(principals.flatMap(p => p.kind === 'user' ? [p.id] : []))];
  if (groups.length && (await client.query('SELECT id FROM permission_groups WHERE id=ANY($1::uuid[])', [groups])).rowCount !== groups.length)
    throw invalidReference();
  if (roles.length && (await client.query('SELECT id FROM permission_roles WHERE id=ANY($1::text[])', [roles])).rowCount !== roles.length)
    throw invalidReference();
  if (users.length && (await client.query('SELECT id FROM users WHERE id=ANY($1::uuid[])', [users])).rowCount !== users.length)
    throw invalidReference();
}

export function workflowSecurityLevelIds(scheme: WorkflowScheme) {
  return [...new Set(scheme.workflows.flatMap(flow => flow.transitions.flatMap(edge =>
    (edge.postFunctions ?? []).flatMap(rule => rule.kind === 'security-level' && rule.levelId ? [rule.levelId] : []))))];
}

export async function requireWorkflowRuleConfigurationGrants(
  access: AccessService, actor: Actor, projectId: string, client: IssueConnection, scheme: WorkflowScheme,
) {
  const kinds = new Set(scheme.workflows.flatMap(flow => flow.transitions.flatMap(edge => (edge.postFunctions ?? []).map(rule => rule.kind))));
  const grants: Action[] = [];
  if (kinds.has('webhook')) grants.push('webhook.project.manage');
  if (kinds.has('security-level')) grants.push('permissions.security');
  for (const action of grants) await access.requireProject(actor, action, projectId, client);
}
