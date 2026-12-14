import {useState} from 'react';
import {Link, useOutletContext, useSearchParams} from 'react-router-dom';
import {idSchema, viewsActivityKindSchema, type Page, type ViewsActivityEntry, type Project} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Avatar, Field, Loading, Notice} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {personLabel} from '../../ui/identity';
import {usePages, useResource} from '../../ui/hooks';
import {issuePage, useIssueMembers} from '../issues/api';
import './activity.css';

const issueActivityEvents = new Set([
  'issue.created', 'issue.updated', 'issue.deleted', 'issue.commented', 'issue.comment.deleted',
  'issue-ops.bulk.created', 'issue-ops.bulk.archived', 'issue-ops.archived', 'issue-ops.restored',
  'issue-ops.moved', 'permissions.changed',
]);

export function useActivityRefresh(projectId?: string, onChange?: () => void) {
  const [version, setVersion] = useState(0);
  const refresh = () => {
    setVersion(value => value + 1);
    onChange?.();
  };
  useProjectEvents(projectId, event => {
    if (issueActivityEvents.has(event.type)) refresh();
  }, refresh);
  return version;
}

function ActivityEntries({items, error, loaded, filtered, personLink}: {
  items: readonly ViewsActivityEntry[];
  error?: string;
  loaded: boolean;
  filtered?: boolean;
  personLink?: (id: string) => string;
}) {
  const {t, date} = useText();
  if (error) return <Notice error={error} />;
  if (!loaded) return <Loading />;
  if (!items.length) return <p className="muted" role="status">
    {t(filtered ? 'views.activity.emptyFiltered' : 'views.activity.empty')}
  </p>;
  return <ol className="project-activity-items">
    {items.map(item => <li key={item.id}>
      <Avatar name={item.person.name} />
      <div className="project-activity-event">
        <div className="project-activity-detail">
          {personLink ?
            <Link to={personLink(item.person.id)} preventScrollReset
              title={t('views.activity.personFeed', {name: item.person.name})}>
              {t(`views.activity.action.${item.kind}`, {person: item.person.name})}
            </Link> : <span>{t(`views.activity.action.${item.kind}`, {person: item.person.name})}</span>}
          <time dateTime={item.createdAt}><Icon name="clock" />{date(item.createdAt)}</time>
        </div>
        <Link to={issuePage(item.key) + (item.commentId ? '#comment-' + encodeURIComponent(item.commentId) : '')}>
          <code>{item.key}</code> {item.title}
        </Link>
      </div>
    </li>)}
  </ol>;
}

export function ActivityPreview({path, fullFeed, filters}: {path: string; fullFeed: string; filters: URLSearchParams}) {
  const {t} = useText();
  const query = new URLSearchParams(filters);
  query.set('limit', '6');
  const result = useResource<Page<ViewsActivityEntry>>(path + '?' + query);
  return <section className="panel project-activity">
    <div className="project-activity-heading">
      <h2>{t('views.activity.recent')}</h2>
      <Link className="text-btn" to={fullFeed}>{t('views.activity.showAll')}</Link>
    </div>
    <ActivityEntries items={result.data?.items ?? []} loaded={!!result.data} error={result.error} filtered={!!filters.size} />
  </section>;
}

export function ActivityFeed({path, project, personFilter, version = 0}: {
  path: string;
  project?: Project;
  personFilter?: {value: string; set: (id: string) => void; link: (id: string) => string};
  version?: number;
}) {
  const {t} = useText();
  const [kind, setKind] = useState('');
  const personId = personFilter?.value ?? '';
  const roster = useIssueMembers(project?.actions.includes('project.members.view') ? project.id : undefined);
  const options = new URLSearchParams();
  if (kind) options.set('kind', kind);
  if (personId) options.set('personId', personId);
  const result = usePages<ViewsActivityEntry>(options.size ? path + '?' + options : path, version);
  return (
    <section className="panel project-activity">
      <div className="project-activity-heading">
        <h2>{t('views.activity')}</h2>
      </div>
      <div className="project-activity-filters">
        <Field label={t('views.activity.kind')}>
          <select value={kind} onChange={event => setKind(event.currentTarget.value)}>
            <option value="">{t('views.activity.allKinds')}</option>
            {viewsActivityKindSchema.options.map(key =>
              <option value={key} key={key}>{t(`views.activity.filter.${key}`)}</option>)}
          </select>
        </Field>
        {personFilter && (roster.items.length > 0 || personId) && <div>
          <Field label={t('projects.user')}>
            <select value={personId} onChange={event => personFilter.set(event.currentTarget.value)}>
              <option value="">{t('views.activity.allPeople')}</option>
              {personId && !roster.items.some(person => person.userId === personId) && <option value={personId}>
                {t('views.activity.selectedPerson')}
              </option>}
              {roster.items.map(person => <option key={person.userId} value={person.userId}>{personLabel(person, t)}</option>)}
            </select>
          </Field>
          {roster.hasMore && <button type="button" className="text-btn" disabled={roster.busy} onClick={roster.more}>
            {t('projects.moreUsers')}
          </button>}
        </div>}
      </div>
      <ActivityEntries {...result} filtered={!!(kind || personId)} personLink={personFilter?.link} />
      {result.hasMore && <button className="btn more" type="button" onClick={result.more} disabled={result.busy}>
        {t('workspace.more')}
      </button>}
    </section>
  );
}

export function ProjectActivity() {
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const version = useActivityRefresh(project.id);
  const [search, setSearch] = useSearchParams();
  function withPerson(id: string) {
    const next = new URLSearchParams(search);
    if (id) next.set('person', id);
    else next.delete('person');
    return next;
  }
  const personFilter = {
    value: idSchema.safeParse(search.get('person')).data ?? '',
    set: (id: string) => setSearch(withPerson(id), {preventScrollReset: true}),
    link: (id: string) => '?' + withPerson(id),
  };
  return <ActivityFeed key={project.id} path={base + '/views/activity'} project={project}
    personFilter={personFilter} version={version} />;
}
