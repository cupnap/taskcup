import {createIssueEvent, type CreateRequest} from './create-request';
import {useKeyboardCommand,useKeyboardPreferences} from '../keyboard/commands';
import { useContext, useEffect, useRef, useState } from 'react';
import { useLocation, useMatch, useNavigate } from 'react-router-dom';
import { idSchema, issueHierarchyLevel, type Project } from '@taskcup/shared';
import {offlineDraft} from '../../pwa/storage';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Loading, Notice } from '../../ui/components';
import { SnapshotReads, useResource } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { projectPath, useIssueOptions, useIssueProjects } from './api';
import { IssueDialog, More } from './common';
import { ShellReadOnly } from '../workspace/project-archive';
import { CreateIssueFields, type CachedCreationFields, type CreateDraft } from './Toolbar';



export function CreateIssueSlot() {
  const {t} = useText();
  const {preferences} = useKeyboardPreferences();
  const {projectVersion,user} = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const archived = useContext(ShellReadOnly);
  const routeProject = idSchema.safeParse(useMatch('/projects/:id/*')?.params.id);
  const projectId = routeProject.success ? routeProject.data : undefined;
  const projects = useIssueProjects(projectVersion);
  const current = useResource<Project>(projectId ? projectPath(projectId) : null);
  const allowed = projects.items.filter((project) => project.actions.includes('issue.create'));
  if (
    current.data?.actions.includes('issue.create') &&
    !allowed.some(({id}) => id === current.data?.id)
  ) allowed.unshift(current.data);
  const canCreate = !archived && (allowed.length > 0 || projects.hasMore);
  const [request, setRequest] = useState<CreateRequest>();
  const open = () => {
    if (canCreate) setRequest({projectId: allowed.find(({id}) => id === projectId)?.id});
  };
  useKeyboardCommand(canCreate ? {id:'create-issue', label:t('issues.createIssue'), keys:'c', group:'global', run:open} : undefined);
  useEffect(() => {
    if (!user || user.anonymous || archived) return;
    const query = new URLSearchParams(location.search);
    const id = query.get('offlineDraft');
    if (id === null) return;
    const saved = offlineDraft(user.id,id);
    if (saved) setRequest({offlineDraft:saved});
    query.delete('offlineDraft');
    void navigate({pathname:location.pathname,search:query.toString(),hash:location.hash},{replace:true});
  }, [archived,location.hash,location.pathname,location.search,navigate,user]);

  useEffect(() => {
    if (archived) {
      setRequest(undefined);
      return;
    }
    function create(event: Event) {
      if (event instanceof CustomEvent) setRequest(event.detail as CreateRequest);
    }
    window.addEventListener(createIssueEvent, create);
    return () => window.removeEventListener(createIssueEvent, create);
  }, [archived]);
  return (
    <>
      {canCreate && (
        <button
          type="button"
          className="btn primary issue-create-trigger"
          onClick={open}
          aria-label={t('issues.createIssue')}
          aria-keyshortcuts={preferences.enabled ? 'C' : undefined}
        >
          <Icon name="plus" /><span>{t('issues.create')}</span>
        </button>
      )}
      {request && !archived && (
        <CreateIssueDialog
          request={request}
          projects={allowed}
          hasMore={projects.hasMore}
          busy={projects.busy}
          more={projects.more}
          close={() => setRequest(undefined)}
        />
      )}
    </>
  );
}

export function CreateIssueDialog({request, projects, hasMore, busy, more, close, cached}: {
  request: CreateRequest;
  projects: Project[];
  hasMore: boolean;
  busy: boolean;
  more: () => void;
  close: () => void;
  cached?: ReadonlyMap<string,CachedCreationFields>;
}) {
  const {t} = useText();
  const [picked, setPicked] = useState<string | undefined>();
  const [draft, setDraft] = useState<CreateDraft>({title:request.offlineDraft?.title ?? request.title ?? '',type:request.type});
  const [hiddenKey, setHiddenKey] = useState<string>();
  const [queued, setQueued] = useState(false);
  const confirmation = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (hiddenKey || queued) confirmation.current?.focus(); }, [hiddenKey,queued]);
  const id = picked ?? request.projectId ?? projects[0]?.id ?? '';
  const projectResult = useResource<Project>(id && !projects.some((row) => row.id === id) ? projectPath(id) : null);
  const project = projects.find((row) => row.id === id) ?? projectResult.data;
  const cachedFields = cached?.get(id);
  const options = useIssueOptions(cached ? undefined : project?.id);
  const settings = cachedFields?.options ?? options.data;
  return (
    <IssueDialog className="issue-create-dialog" title={t(request.linked ? 'issue-ops.linked' : request.parent && issueHierarchyLevel(request.parent.type) === 0 ? 'issues.createSubtask' : 'issues.createIssue')} close={close}>
      {hiddenKey || queued ? (
        <div className="stack">
          <p ref={confirmation} role="status" tabIndex={-1} className="notice success">
            {hiddenKey ? t('issues.createdHidden', {key:hiddenKey}) : t('pwa.queueConfirmation')}
          </p>
          <div className="issue-actions issue-actions-end">
            <button type="button" className="btn" onClick={close}>{t('issues.close')}</button>
          </div>
        </div>
      ) : (
        <div className="issue-create-body">
          <Field label={t('issues.field.project')}>
            <select value={id} disabled={!!request.parent || !!request.submit} onChange={(event) => setPicked(event.target.value)}>
              <option value="">{t('issues.chooseProject')}</option>
              {project && !projects.some((row) => row.id === id) && <option value={project.id}>{project.name}</option>}
              {projects.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select>
          </Field>
          {hasMore && <More busy={busy} more={more} />}
          <Notice error={projectResult.error ?? options.error ?? (project && !project.actions.includes('issue.create') ? 'FORBIDDEN' : undefined)} />
          {id && !settings && !options.error && !projectResult.error && <Loading />}
          {project?.actions.includes('issue.create') && settings && (
            <SnapshotReads.Provider value={cachedFields?.reads ?? null}>
              <CreateIssueFields key={project.id} project={project} options={settings} request={request}
                draft={draft} setDraft={setDraft} close={close} createdHidden={setHiddenKey} createdQueued={()=>setQueued(true)}
                cached={cachedFields} />
            </SnapshotReads.Provider>
          )}
        </div>
      )}
    </IssueDialog>
  );
}
