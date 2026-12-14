import { z } from 'zod';
import type { Actor, IssueStatus, IssueSummary, IssueType } from '@taskcup/shared';
import type { Transaction } from '../../src/core';
import type { IssueConnection } from '../../src/modules/issues';

// A separate feature owns workflow rules and its own storage.
export const receivingWorkflow = {
  async initialStatus(project: {id: string}, type: IssueType, client: IssueConnection) {
    const category = type.epic ? 'todo' : 'in_progress';
    const {rows: [status]} = await client.query<{id: string}>(
      'SELECT id FROM issue_statuses WHERE project_id=$1 AND category=$2', [project.id, category],
    );
    return status!.id;
  },
  availableStatuses(_issue: IssueSummary, candidates: readonly IssueStatus[]) {
    return candidates.filter((status) => status.category === 'done');
  },
  authorize() {},
};

export const receivingField = {
  key: 'receiving',
  create: {
    schema: z.object({reference: z.string().trim().min(1).max(80).regex(/^[^\0]*$/)}).strict().optional(),
    async save(tx: Transaction, issue: IssueSummary, value?: {reference: string}) {
      if (value) await tx.client.query(
        'INSERT INTO receiving_refs(issue_id,reference) VALUES($1,$2)', [issue.id, value.reference],
      );
    },
  },
  async present(issues: readonly IssueSummary[], _actor: Actor, client: IssueConnection) {
    const {rows} = await client.query<{issue_id: string; reference: string}>(
      'SELECT issue_id,reference FROM receiving_refs WHERE issue_id=ANY($1::uuid[])',
      [issues.map(({id}) => id)],
    );
    return new Map(rows.map(({issue_id, reference}) => [issue_id, {reference}]));
  },
};

const pointsSchema = z.number().int().min(0).max(100);

export const receivingPoints = {
  key: 'points',
  create: {
    schema: pointsSchema.optional(),
    async save(tx: Transaction, issue: IssueSummary, points?: number) {
      if (points !== undefined) await tx.client.query(
        'INSERT INTO receiving_points(issue_id, points) VALUES($1,$2)', [issue.id, points],
      );
    },
  },
  update: {
    schema: pointsSchema.nullable(),
    action: 'issue.delete' as const,
    async save(tx: Transaction, issue: IssueSummary, points: number | null) {
      const {rows: [previous]} = await tx.client.query<{points: number | null}>(
        'SELECT points FROM receiving_points WHERE issue_id=$1', [issue.id],
      );
      const before = previous?.points ?? null;
      if (before === points) return;
      await tx.client.query(
        `INSERT INTO receiving_points(issue_id, points) VALUES($1,$2)
         ON CONFLICT (issue_id) DO UPDATE SET points=excluded.points`,
        [issue.id, points],
      );
      return {before, after: points};
    },
  },
  history: {
    labelKey: 'receiving.field.points',
    format(values: readonly unknown[]) {
      return values.map((value) => typeof value === 'number' ? value + ' SP' : null);
    },
  },
  async present(issues: readonly IssueSummary[], _actor: Actor, client: IssueConnection) {
    const {rows} = await client.query<{issue_id: string; points: number | null}>(
      'SELECT issue_id,points FROM receiving_points WHERE issue_id=ANY($1::uuid[])',
      [issues.map(({id}) => id)],
    );
    return new Map(rows.map(({issue_id, points}) => [issue_id, points]));
  },
};
