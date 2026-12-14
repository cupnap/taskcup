import {useEffect, useId, useRef, useState, type ReactNode} from 'react';
import {documentReferences, documentToText, richDocumentSchema, type Issue, type IssueScreens, type Screen, type screenCoreFields} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import './issue-ui.css';

export const screenFieldLabels = {
  title: 'issues.field.title', description: 'issues.field.description', typeId: 'issues.field.type',
  statusId: 'issues.field.status', priorityId: 'issues.field.priority', assigneeId: 'issues.field.assignee',
  authorId: 'issues.field.author', parentId: 'issues.field.parent', labels: 'issues.field.labels',
  dueDate: 'issues.field.dueDate', securityLevelId: 'permissions.level', resolutionId: 'workflow.resolution',
  createdAt: 'issues.field.createdAt', updatedAt: 'issues.field.updatedAt', resolvedAt: 'issues.field.resolvedAt',
  components: 'components.field', fixVersions: 'releases.fixVersions', affectedVersions: 'releases.affectedVersions',
  storyPoints: 'boards.storyPoints', creator: 'issue-extras.creator', startDate: 'issue-extras.startDate',
  targetDates: 'plans.targetDates',
  environment: 'issue-extras.environment', epicName: 'issue-extras.epicName', epicColor: 'issue-extras.epicColor',
  epicStatus: 'issue-extras.epicStatus', goals: 'goals.title', category: 'categories.field',
} as const satisfies Record<typeof screenCoreFields[number], MessageKey>;

export function fieldOnScreen(screen: Screen | null, field: string) {
  return !screen || screen.tabs.some(tab => tab.fields.includes(field));
}

export function issueEditorAccess(issue: Issue | undefined, screens: IssueScreens | undefined) {
  if (!issue || !screens || issue.archived || issue.archivedAt) return {canAssign: false, showEdit: false};
  const edit = screens.edit;
  const canAssign = issue.actions.includes('issue.assign') && fieldOnScreen(edit, 'assigneeId');
  const canSetSecurity = !!edit && !issue.type.subtask && issue.actions.includes('permissions.security') && fieldOnScreen(edit, 'securityLevelId');
  return {canAssign, showEdit: issue.actions.includes('issue.edit') || canAssign || canSetSecurity};
}

export function screenHasValue(value: unknown) {
  if (value == null) return false;
  if (typeof value === 'string') return !!value.trim();
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object' && 'type' in value && value.type === 'doc') {
    const parsed = richDocumentSchema.safeParse(value);
    if (!parsed.success) return false;
    const {mentionIds, mediaIds, tasks} = documentReferences(parsed.data);
    return Boolean(mentionIds.length || mediaIds.length || tasks.length || documentToText(parsed.data).trim());
  }
  return true;
}

export type ScreenControl = {tabId: string; element: HTMLElement};

export function ScreenTabs<T extends {id: string; name: string}>({tabs, panel, keepMounted, focusControl}: {
  tabs: readonly T[];
  panel: (tab: T) => ReactNode;
  keepMounted?: boolean;
  focusControl?: ScreenControl;
}) {
  const {t, direction} = useText();
  const base = useId();
  const [selected, setSelected] = useState<string>();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const invalid = useRef<HTMLElement | undefined>(undefined);
  const active = tabs.find(tab => tab.id === selected) ?? tabs[0];
  useEffect(() => {
    const control = invalid.current;
    if (control && !control.closest('[hidden]')) {
      invalid.current = undefined;
      control.focus();
    }
  }, [active?.id]);
  useEffect(() => {
    if (!focusControl?.element.isConnected) return;
    if (!focusControl.element.closest('[hidden]')) focusControl.element.focus();
    else {
      invalid.current = focusControl.element;
      setSelected(focusControl.tabId);
    }
  }, [focusControl]);
  if (!active) return null;
  if (tabs.length === 1) return <>{panel(active)}</>;
  return <div className="screen-tabs">
    <div className="screen-tab-strip" role="tablist" aria-label={t('screens.formSections')}>
      {tabs.map((tab, index) => <button key={tab.id} id={base + '-' + tab.id} type="button" role="tab"
        className="screen-tab-button" ref={element => {if (element) buttons.current.set(tab.id, element); else buttons.current.delete(tab.id);}}
        tabIndex={tab === active ? 0 : -1} aria-selected={tab === active}
        aria-controls={keepMounted ? base + '-panel-' + tab.id : base + '-panel'}
        onClick={() => setSelected(tab.id)} onKeyDown={event => {
          const forward = direction === 'rtl' ? -1 : 1;
          const offset = event.key === 'ArrowRight' ? forward : event.key === 'ArrowLeft' ? -forward : 0;
          const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)
            : offset ? tabs[(index + offset + tabs.length) % tabs.length] : undefined;
          if (!next) return;
          event.preventDefault();
          setSelected(next.id);
          buttons.current.get(next.id)?.focus();
        }}>{tab.name}</button>)}
    </div>
    {keepMounted ? tabs.map(tab => <div key={tab.id} id={base + '-panel-' + tab.id} role="tabpanel" aria-labelledby={base + '-' + tab.id}
      className="screen-tab-panel" hidden={tab !== active}
      onInvalidCapture={event => {
        if (tab === active || !(event.target instanceof HTMLElement)) return;
        event.preventDefault();
        if (invalid.current) return;
        invalid.current = event.target;
        setSelected(tab.id);
      }}>{panel(tab)}</div>) : <div id={base + '-panel'} role="tabpanel" aria-labelledby={base + '-' + active.id}
      className="screen-tab-panel">{panel(active)}</div>}
  </div>;
}

export function hasScreenFieldLabel(id: string): id is keyof typeof screenFieldLabels {
  return Object.hasOwn(screenFieldLabels, id);
}
