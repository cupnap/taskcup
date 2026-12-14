import {categoryEditSchema, categorySelectionSchema, type Actor, type CategoryOption} from '@taskcup/shared';
import {resourceNotFound, type AccessService, type Transaction} from '../../core';
import {registerIssueExtension} from '../issues';
import {currentCategories, retiringCategory, staleCategory} from './storage';

type IssueRef = {id: string; projectId: string; number: number};

async function setCategory(tx: Transaction, actor: Actor, access: AccessService, issue: IssueRef,
  categoryId: string | null, expected?: string | null) {
  const {client} = tx;
  if (!await access.can(actor, 'categories.view', {projectId: issue.projectId}, client, 'read')) throw resourceNotFound();
  const current = (await currentCategories(client, [issue.id])).get(issue.id);
  if (expected !== undefined && (current?.id ?? null) !== expected) throw staleCategory();
  if (categoryId === (current?.id ?? null)) return;
  if (!categoryId) {
    await client.query('DELETE FROM issue_categories WHERE issue_id=$1', [issue.id]);
    return {before: current!.name, after: null};
  }
  const {rows: [next]} = await client.query<CategoryOption & {retiring: boolean}>(
    'SELECT id,name,color,retiring FROM project_issue_categories WHERE project_id=$1 AND id=$2 FOR SHARE',
    [issue.projectId, categoryId],
  );
  if (!next) throw resourceNotFound();
  if (next.retiring) throw retiringCategory();
  await client.query(
    `INSERT INTO issue_categories(issue_id,project_id,category_id,issue_number) VALUES($1,$2,$3,$4)
     ON CONFLICT(issue_id) DO UPDATE SET category_id=excluded.category_id`, [issue.id, issue.projectId, categoryId, issue.number],
  );
  return {before: current?.name ?? null, after: next.name};
}

registerIssueExtension({
  key: 'category',
  readAction: 'categories.view',
  readExpression: `(SELECT jsonb_build_object('id',c.id,'name',c.name,'color',c.color)
    FROM issue_categories l JOIN project_issue_categories c ON c.id=l.category_id WHERE l.issue_id=i.id)`,
  create: {
    schema: categorySelectionSchema.optional(),
    async save(tx, issue, category, actor, access) {
      if (category) await setCategory(tx, actor, access, issue, category);
    },
  },
  update: {
    schema: categoryEditSchema,
    async save(tx, issue, value, actor, _context, access) {
      if (value && typeof value === 'object') return setCategory(tx, actor, access, issue, value.category, value.original);
      return setCategory(tx, actor, access, issue, value);
    },
  },
  history: {labelKey: 'categories.field', referenceSource: true},
  present: (issues, _actor, client) => currentCategories(client, issues.map(({id}) => id)),
  async listGroups(issues, _actor, client) {
    const categories = await currentCategories(client, issues.map(({id}) => id));
    return new Map([...categories].map(([issueId, {id, name}]) => [issueId, [{id, name}]]));
  },
});
