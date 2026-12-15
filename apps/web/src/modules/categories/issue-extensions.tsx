import {useState, type CSSProperties} from 'react';
import {categoryOptionSchema, type CategoryOption, type IssueSummary, type Project} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {useDemoMode} from '../demo/Demo';
import {Editor} from '../issues/Fields';
import {issueFormText, patchIssue, projectPath} from '../issues/api';
import type {IssueWebExtensions} from '../issues/extensions';

export function issueCategory(issue: IssueSummary) {
  const result = categoryOptionSchema.safeParse(issue.extensions?.category);
  return result.success ? result.data : undefined;
}

export function CategoryPill({item}: {item: CategoryOption}) {
  return <span className="category-pill" title={item.name} style={{'--category-color': item.color} as CSSProperties}>
    <span className="category-dot" aria-hidden="true"/><span className="category-label">{item.name}</span>
  </span>;
}

export function useCategoryOptions(projectId: string | null, version = 0) {
  return usePages<CategoryOption>(projectId ? projectPath(projectId) + '/categories/options' : null, version);
}

function CategoryPicker({projectId, initial, inline}: {projectId: string; initial?: CategoryOption; inline?: boolean}) {
  const {t} = useText();
  const demo = useDemoMode();
  const choices = useCategoryOptions(demo ? null : projectId);
  if (demo) return null;
  const label = t('categories.field');
  const select = <select name="category" className={inline ? 'category-inline-select' : undefined}
    defaultValue={initial?.id ?? ''} aria-label={inline ? label : undefined}>
    <option value="">{t('categories.uncategorized')}</option>
    {initial && !choices.items.some(item => item.id === initial.id) && <option value={initial.id}>{initial.name}</option>}
    {choices.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
  </select>;
  return <>
    {inline ? select : <Field label={label}>{select}</Field>}
    {choices.hasMore && <button type="button" className="text-btn" onClick={choices.more} disabled={choices.busy}>{t('categories.more')}</button>}
    <Notice error={choices.error} />
  </>;
}

export function CategoryEditor({issue, editable, saved}: {issue: IssueSummary; editable: boolean; saved: () => void}) {
  const {t} = useText();
  const demo = useDemoMode();
  const current = issueCategory(issue);
  const [initial, setInitial] = useState(current);
  if (demo) return null;
  return <Editor message="categories.field" editable={editable} onOpen={() => setInitial(current)}
    value={current ? <CategoryPill item={current} /> : t('categories.uncategorized')}
    save={async form => {
      await patchIssue(issue.key, {extensions: {category: {
        category: issueFormText(form, 'category') || null, original: initial?.id ?? null,
      }}});
      saved();
    }}>
    <CategoryPicker projectId={issue.projectId} initial={initial} inline />
  </Editor>;
}

function CategoryCell({issue, project, refresh}: {issue: IssueSummary; project?: Project; refresh?: (id: string) => void}) {
  return <CategoryEditor issue={issue} saved={() => refresh?.(issue.id)}
    editable={!!project?.actions.includes('issue.edit') && project.actions.includes('categories.view')} />;
}

export default {
  columns: [{id: 'category', label: 'categories.field', Cell: CategoryCell}],
  createFields: [{
    id: 'category',
    Field: ({project}) => project.actions.includes('categories.view') ? <CategoryPicker projectId={project.id} /> : null,
    read: form => issueFormText(form, 'category') || undefined,
  }],
  editFields: [{
    id: 'category',
    visible: issue => issue.actions.includes('categories.view'),
    Field: ({issue}) => <CategoryPicker projectId={issue.projectId} initial={issueCategory(issue)} />,
    read(form, issue) {
      const original = issueCategory(issue)?.id ?? null;
      const value = issueFormText(form, 'category') || null;
      return {value, ...(value === original ? {} : {patch: {category: value, original}})};
    },
  }],
} satisfies IssueWebExtensions;
