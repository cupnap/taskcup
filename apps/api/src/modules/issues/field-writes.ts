import { type Actor, type IssuePatch, type IssueType, type Screen } from '@taskcup/shared';
import { ApiError, type AccessService, type Transaction } from '../../core';
import { assertIssueConfigNotMigrating } from '../../core/issue-configuration';
import { selectablePerson } from '../../core/selectable-people';
import { requireSiteFeature } from '../../core/site-settings';
import { lockEditorRenderer, readEditorRenderer } from '../editor';
import { issueScreenJoins } from '../screens';
import { addIssueWatchers, type IssueChange } from './changes';
import { syncChecklist } from './checklist-sync';
import { historyText, prepareText, sameText } from './documents';
import { parseIssueUpdate, updateIssueExtensions } from './extensions';
import type { IssueHierarchy } from './hierarchy';
import { issueMentionRecipients } from './mention-people';
import type { IssueReader, FoundIssue } from './reader';
import { submittedScreenFields } from './screen-validation';
import type { TransitionPostFunction } from './transition';

const columns = {
  title: 'title', description: 'description', typeId: 'type_id', priorityId: 'priority_id',
  assigneeId: 'assignee_id', parentId: 'parent_id', labels: 'labels', dueDate: 'due_date',
} as const;
export const issueFields = Object.keys(columns) as (keyof typeof columns)[];

export function mergeTransitionChanges(changes: IssueChange[]) {
  const byField = new Map<string, IssueChange>();
  for (const change of changes) {
    const previous = byField.get(change.field);
    byField.set(change.field, previous ? {...change, before: previous.before} : change);
  }
  return [...byField.values()].filter(({before, after}) => JSON.stringify(before) !== JSON.stringify(after));
}

export class IssueFieldWrites {
  constructor(
    private readonly access: AccessService,
    private readonly reader: IssueReader,
    private readonly hierarchy: IssueHierarchy,
  ) {}

  private async assignableActor(tx: Transaction, projectId: string, id: string): Promise<Actor | null> {
    const {rows: [user]} = await tx.client.query<{sysadmin: boolean}>(
      `SELECT sysadmin FROM users WHERE id=$1 AND ${selectablePerson('users')}`, [id]);
    if (!user) return null;
    const recipient = {id, sysadmin: user.sysadmin, sessionId: ''};
    return await this.access.can(recipient, 'issue.assignable', {projectId}, tx.client) ? recipient : null;
  }

  async activeAssignee(tx: Transaction, projectId: string, id?: string | null): Promise<Actor | null> {
    if (!id) return null;
    const assignee = await this.assignableActor(tx, projectId, id);
    if (!assignee) throw new ApiError(404, 'NOT_FOUND', 'Active assignee not found in project');
    return assignee;
  }

  async checkAssigneeVisibility(tx: Transaction, assignee: Actor | null, projectId: string, issueId: string) {
    if (assignee && !(await this.access.can(assignee, 'issue.view', {projectId, issueId}, tx.client)))
      throw new ApiError(404, 'NOT_FOUND', 'Active assignee not found in project');
  }

  async automaticAssignee(tx: Transaction, projectId: string, issueId: string, candidates: Iterable<string>) {
    const {client} = tx;
    const scope = {projectId, issueId};
    let attempted = false;
    for (const id of candidates) {
      const assignee = await this.assignableActor(tx, projectId, id);
      if (!assignee) continue;
      // The assignee itself can grant visibility under an issue security rule.
      await client.query('UPDATE issues SET assignee_id=$2 WHERE id=$1', [issueId, id]);
      attempted = true;
      if (await this.access.can(assignee, 'issue.view', scope, client)) return id;
    }
    if (attempted) await client.query('UPDATE issues SET assignee_id=NULL WHERE id=$1', [issueId]);
    return null;
  }

  async projectType(tx: Transaction, projectId: string, requested?: string,
    creation?: {useTemplate: boolean}) {
    const template = creation?.useTemplate;
    const {rows: [type]} = await tx.client.query<IssueType & {createScreen?: Screen | null; template?: string | null}>(
      `SELECT t.id,t.name,t.position,t.epic,t.subtask,t.hierarchy_level AS "hierarchyLevel",
         t.catalogue_id AS "catalogueId",t.is_default AS "isDefault"
         ${creation ? ',to_jsonb(sc_create) AS "createScreen"' : ''}
         ${template ? ',description_template.description AS template' : ''}
       FROM issue_types t
       ${creation ? issueScreenJoins('t.project_id', 't.id') : ''}
       ${template ? `LEFT JOIN issue_ops_description_templates description_template
         ON description_template.project_id=t.project_id AND description_template.type_id=t.id` : ''}
       WHERE t.project_id=$1 AND t.available AND
         (CASE WHEN $2::uuid IS NULL THEN t.is_default ELSE t.id=$2 OR t.catalogue_id=$2 END)`,
      [projectId, requested ?? null],
    );
    if (!type) {
      if (requested) await assertIssueConfigNotMigrating(tx.client, projectId, 'typeId', requested);
      throw new ApiError(404, 'NOT_FOUND', 'Issue type not found');
    }
    return type;
  }

  async writeIssueFields(tx: Transaction, actor: Actor, issue: FoundIssue, patch: IssuePatch, stamp = false) {
    const {client} = tx;
    const {id, projectId} = issue;
    if (patch.priorityId && !(await client.query(
      'SELECT 1 FROM project_issue_priorities WHERE id=$1 AND project_id=$2', [patch.priorityId, projectId],
    )).rowCount) {
      await assertIssueConfigNotMigrating(client, projectId, 'priorityId', patch.priorityId);
      throw new ApiError(404, 'NOT_FOUND', 'Issue priority not found');
    }

    if (patch.description !== undefined) await lockEditorRenderer(client, projectId, 'description');
    const description = patch.description === undefined ? undefined : await prepareText(client, patch.description, {
      renderer: await readEditorRenderer(client, projectId, 'description'), issueId: id, previous: issue.stored,
      people: ids => issueMentionRecipients(this.access,client,actor,{issueId:id,projectId},ids),
    });
    const changes: IssueChange[] = [];
    const values: unknown[] = [id];
    const assignments: string[] = [];
    for (const field of issueFields) {
      if (field === 'description') {
        if (!description || sameText(description, issue.stored)) continue;
        assignments.push(`description=$${values.push(description.text)}`, `description_doc=$${values.push(description.doc && JSON.stringify(description.doc))}::jsonb`,
          `description_plain=$${values.push(Boolean(description.plain))}`, 'description_version=description_version+1');
        changes.push({field, ...historyText(issue.stored, description)});
        await syncChecklist(tx, id, description.doc);
        continue;
      }
      const value = patch[field];
      if (value === undefined || JSON.stringify(value) === JSON.stringify(issue[field])) continue;
      assignments.push(`${columns[field]}=$${values.push(value)}`);
      changes.push({field, before: issue[field], after: value});
    }
    const stamped = stamp && assignments.length > 0;
    if (stamped) assignments.push('updated_at=clock_timestamp()');
    if (assignments.length)
      await client.query(`UPDATE issues SET ${assignments.join(',')} WHERE id=$1`, values);
    return {changes, description, stamped};
  }

  async runPostFunctions(
    tx: Transaction, actor: Actor, issue: FoundIssue, after: TransitionPostFunction,
  ) {
    const changes: IssueChange[] = [];
    const lostNodes: string[] = [];
    let wroteDescription = false;
    let mentionIds: string[] | undefined;
    let assigneeSet = false;
    let securityLevelSet = false;
    const readIssue = () => this.reader.find(actor, {id: issue.id}, tx.client);
    const effects = await after({
      tx,
      readIssue,
      writeFields: async body => {
        const {patch, extensions} = parseIssueUpdate(body);
        const current = await readIssue();
        const {projectId} = current;
        if (patch.assigneeId === null && current.assigneeId !== null) await requireSiteFeature(tx.client, 'unassigned');
        if (patch.assigneeId !== undefined) {
          await this.activeAssignee(tx, projectId, patch.assigneeId);
          assigneeSet = true;
        }
        const result = await this.writeIssueFields(tx, actor, current, patch);
        changes.push(...result.changes);
        if (result.description && result.changes.some(change => change.field === 'description')) {
          wroteDescription = true;
          // Rich-text mentions are derived from the final, merged history entry.
          mentionIds = result.description.plain ? [] : undefined;
          lostNodes.push(...result.description.lostNodes ?? []);
        }
        changes.push(...await updateIssueExtensions(tx, this.access, current, extensions, actor, {
          typeChanged: false, transition: true, lostNodes,
        }, new Set(submittedScreenFields('update', patch, extensions))));
      },
      applySecurityLevel: async levelId => {
        const current = await readIssue();
        await this.hierarchy.validateSecurityLevel(tx.client, actor, current, levelId);
        await this.hierarchy.setSecurityLevel(tx, actor, current, levelId);
        securityLevelSet = true;
      },
    });
    if (effects) changes.push(...effects);
    if (assigneeSet || securityLevelSet) {
      const current = await readIssue();
      const assignee = await this.activeAssignee(tx, current.projectId, current.assigneeId);
      await this.checkAssigneeVisibility(tx, assignee, current.projectId, current.id);
      if (assigneeSet && assignee) await addIssueWatchers(tx.client, current.id, [assignee.id]);
    }
    return {changes, mentionIds, wroteDescription, lostNodes, assigneeSet, securityLevelSet};
  }
}
