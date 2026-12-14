// The reference checks serve both the page and the mutation. The mutation
// acquires the same field lock as value, context and workflow writers first.
export const workflowUsesField = (flow: string, id: string) => `(
  EXISTS (SELECT FROM jsonb_array_elements(${flow}->'transitions') edge
    WHERE workflow_edge_uses_field(edge,${id}))
  OR EXISTS (SELECT FROM jsonb_array_elements(${flow}->'approvals') approval
    WHERE approval#>>'{source,fieldId}'=${id} OR approval->'exclude' ? ${id})
)`;

export const workflowApprovalFieldKindChanged = (flow: string, id: string, kind: string) => `EXISTS (
  SELECT FROM jsonb_array_elements(${flow}->'approvals') approval
  WHERE (approval#>>'{source,fieldId}'=${id} AND ${kind} NOT IN ('user','users','group','groups'))
     OR (approval->'exclude' ? ${id} AND ${kind} NOT IN ('user','users'))
)`;

const fieldRulesUse = (field: string) => `(
  ${field}.kind='hidden-switch' OR ${field}.required
  OR nullif(${field}.default_value,'null'::jsonb) IS NOT NULL
  OR EXISTS (SELECT FROM customfield_configuration_rules WHERE field_id=${field}.id)
  OR EXISTS (
    SELECT FROM workflow_schemes w
    CROSS JOIN LATERAL (VALUES (w.live), (w.draft)) revision(definition)
    CROSS JOIN LATERAL jsonb_array_elements(revision.definition->'workflows') flow
    WHERE (${field}.owner_project_id IS NULL OR w.project_id=${field}.owner_project_id)
      AND ${workflowUsesField('flow',field + '.id::text')}
  ))`;
export const fieldIsUnused = (field: string) => `(
  NOT ${fieldRulesUse(field)}
  AND NOT EXISTS (SELECT FROM customfield_contexts WHERE field_id=${field}.id)
  AND NOT EXISTS (SELECT FROM customfield_values WHERE field_id=${field}.id)
  AND NOT EXISTS (SELECT FROM customfield_transfers WHERE field_id=${field}.id AND state<>'completed')
)`;
export const fieldContextCanNarrow = (field: string) => `(
  ${field}.owner_project_id IS NULL AND cardinality(${field}.project_ids)=0
  AND NOT ${fieldRulesUse(field)}
  AND NOT EXISTS (SELECT FROM customfield_transfers WHERE field_id=${field}.id AND state<>'completed')
  AND NOT EXISTS (SELECT FROM customfield_contexts c WHERE c.field_id=${field}.id AND cardinality(c.project_ids)=0)
)`;
