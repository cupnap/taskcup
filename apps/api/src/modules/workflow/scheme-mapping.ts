import type {WorkflowCondition, WorkflowPostFunction, WorkflowScheme, WorkflowValidator} from '@taskcup/shared';
import {approvalFieldIds} from './approval-sources';
import {workflowEdgeFields} from './rule-references';
import {isCustomRuleField} from './rule-values';

type Identity = (id: string) => string;

export const workflowCustomFields = ({workflows}: WorkflowScheme) => new Set(workflows.flatMap(flow =>
  [...flow.transitions.flatMap(workflowEdgeFields), ...(flow.approvals ?? []).flatMap(approvalFieldIds)]).filter(isCustomRuleField));

// Every place of a workflow that names a field.
export function mapWorkflowFields(scheme: WorkflowScheme, field: Identity): WorkflowScheme {
  const condition = (rule: WorkflowCondition): WorkflowCondition =>
    rule.kind === 'field-value' ? {...rule, field: field(rule.field)} : rule;
  function validator(rule: WorkflowValidator): WorkflowValidator {
    if (rule.kind === 'date-compare' && rule.target.kind === 'field')
      return {...rule, field: field(rule.field), target: {...rule.target, field: field(rule.target.field)}};
    return 'field' in rule ? {...rule, field: field(rule.field)} : rule;
  }
  function postFunction(rule: WorkflowPostFunction): WorkflowPostFunction {
    if (rule.kind === 'copy-field') return {...rule, field: field(rule.field), source: field(rule.source)};
    return 'field' in rule && rule.field ? {...rule, field: field(rule.field)} : rule;
  }
  return {...scheme, workflows: scheme.workflows.map(flow => ({...flow,
    transitions: flow.transitions.map(edge => ({...edge,
      ...(edge.requiredFields && {requiredFields: edge.requiredFields.map(field)}),
      ...(edge.screenFields && {screenFields: edge.screenFields.map(field)}),
      ...(edge.conditions && {conditions: edge.conditions.map(condition)}),
      ...(edge.validators && {validators: edge.validators.map(validator)}),
      ...(edge.postFunctions && {postFunctions: edge.postFunctions.map(postFunction)}),
    })),
    ...(flow.approvals && {approvals: flow.approvals.map(step => ({...step,
      ...(step.source?.kind === 'field' && {source: {...step.source, fieldId: field(step.source.fieldId)}}),
      ...(step.exclude && {exclude: step.exclude.map(id => isCustomRuleField(id) ? field(id) : id)}),
    }))}),
  }))};
}

// Every place of a workflow that names a status.
export function mapWorkflowStatuses(scheme: WorkflowScheme, local: Identity): WorkflowScheme {
  function condition(rule: WorkflowCondition): WorkflowCondition {
    if (rule.kind === 'previous-status') return {...rule, statusId: local(rule.statusId)};
    if (rule.kind === 'subtasks-in-status') return {...rule, statusIds: rule.statusIds.map(local)};
    return rule;
  }
  const validator = (rule: WorkflowValidator): WorkflowValidator =>
    rule.kind === 'previous-status' ? {...rule, statusId: local(rule.statusId)} : rule;
  return {
    statuses: scheme.statuses.map(status => ({...status, id: local(status.id)})),
    workflows: scheme.workflows.map(flow => ({
      ...flow, initialStatusId: local(flow.initialStatusId), statusIds: flow.statusIds.map(local),
      transitions: flow.transitions.map(edge => ({
        ...edge, from: edge.from === null ? null : local(edge.from), to: local(edge.to),
        ...(edge.conditions && {conditions: edge.conditions.map(condition)}),
        ...(edge.validators && {validators: edge.validators.map(validator)}),
      })),
      ...(flow.approvals && {approvals: flow.approvals.map(step => ({
        ...step, statusId: local(step.statusId), approvedStatusId: local(step.approvedStatusId), declinedStatusId: local(step.declinedStatusId),
      }))}),
    })),
  };
}
