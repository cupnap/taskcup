import {useRef,useState} from 'react';
import {Link,useLocation,useParams,useSearchParams} from 'react-router-dom';
import {
  detectionKindSchema,detectionSeveritySchema,detectionStatusSchema,detectionUpdateSchema,
  type DetectionAlert,type DetectionDetail,type DetectionRule,type Page,type User,
} from '@taskcup/shared';
import {get,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge,EmptyState,Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {useActionLabel} from '../permissions/controls';

export const detectionPath = '/admin/security-detect';
const filterKeys = ['kind','status','severity','actorId'] as const;
const filterChoices = [
  ['kind',detectionKindSchema.options],['status',detectionStatusSchema.options],['severity',detectionSeveritySchema.options],
] as const;

function DetectionBadge(props: {type:'status';value:DetectionAlert['status']} | {type:'severity';value:DetectionAlert['severity']}) {
  const {t} = useText();
  const {value} = props;
  const variant = value==='critical' ? 'blocked' : value==='high' || value==='investigating' ? 'pending' : value==='resolved' ? 'live' : '';
  const label = props.type==='status' ? t(`security-detect.status.${props.value}`) : t(`security-detect.severity.${props.value}`);
  return <Badge variant={variant} text={label}/>;
}

function UnknownActor({id,people}:{id:string|null;people:ReadonlyMap<string,string>}) {
  const {t} = useText();
  const name = id && people.get(id);
  return name || (id ? <abbr title={id}>{id}</abbr> : t('security-detect.unknownActor'));
}

export function DetectionSettingsLink() {
  const {t} = useText();
  const {user} = useSession();
  return user?.actions?.includes('security-detect.manage') ? <Link className="btn" to={detectionPath+'/settings'}>
    <Icon name="settings"/>{t('security-detect.settings')}
  </Link> : null;
}

export function Alerts() {
  const {t,date,lookup} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('security-detect.view');
  const [query,setQuery] = useSearchParams();
  const [draft,setDraft] = useState(query);
  const [version,refresh] = useState(0);
  const search = new URLSearchParams();
  for (const key of filterKeys) {
    const value = query.get(key);
    if (value) search.set(key,value);
  }
  const suffix = search.size ? '?'+search : '';
  const data = usePages<DetectionAlert>(allowed ? detectionPath+'/alerts'+suffix : null,version);
  const users = usePages<User>(allowed ? '/users' : null);
  const people = new Map(users.items.map(person=>[person.id,person.name]));
  function editFilter(key:string,value:string) {
    setDraft(current=>{
      const filters = new URLSearchParams(current);
      filters.set(key,value);
      return filters;
    });
  }
  return <div className="detect-page">
    <Title title={t('security-detect.alerts')}><DetectionSettingsLink/></Title>
    {!allowed ? <Notice error="FORBIDDEN"/> : <>
      <form className="panel detect-filters" onSubmit={event=>{
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const next = new URLSearchParams();
        for (const key of filterKeys) {
          const value = form.get(key);
          if (typeof value==='string' && value.trim()) next.set(key,value.trim());
        }
        setQuery(next,{replace:true});
        if (next.toString()===search.toString()) refresh(value=>value+1);
      }} onReset={event=>{
        event.preventDefault();
        setDraft(new URLSearchParams());
        setQuery('',{replace:true});
      }}>
        {filterChoices.map(([key,options])=><Field key={key} label={t(`security-detect.${key}`)}>
          <select name={key} value={draft.get(key) ?? ''} onChange={event=>editFilter(key,event.target.value)}>
          <option value="">{t('integrations.any')}</option>
          {options.map(value=><option key={value} value={value}>{lookup(`security-detect.${key}.${value}`)}</option>)}
        </select></Field>)}
        <Input label={t('security-detect.actor')} name="actorId" autoComplete="off" list="detection-actors"
          value={draft.get('actorId') ?? ''} onChange={event=>editFilter('actorId',event.target.value)}
          placeholder={t('integrations.any')}/>
        <datalist id="detection-actors">
          {users.items.map(person=><option key={person.id} value={person.id} label={person.name}/>)}
        </datalist>
        <div className="button-row">
          <button className="btn primary">{t('integrations.apply')}</button>
          <button className="text-btn" type="reset">{t('integrations.reset')}</button>
        </div>
      </form>
      <Notice error={data.error}/>
      {!data.loaded && !data.error && <Loading/>}
      {data.loaded && data.items.length===0 && <EmptyState icon="shield" title={t('security-detect.emptyTitle')}
        hint={t(suffix ? 'security-detect.emptyFiltered' : 'security-detect.emptyHelp')}/>}
      {data.items.length>0 && <div className="table-panel detect-table"><table>
        <thead><tr><th scope="col">{t('security-detect.kind')}</th><th scope="col">{t('security-detect.severity')}</th>
          <th scope="col">{t('security-detect.status')}</th><th scope="col">{t('security-detect.actor')}</th>
          <th scope="col">{t('security-detect.createdAt')}</th></tr></thead>
        <tbody>{data.items.map(alert=><tr key={alert.id}>
          <td><Link className="detect-alert-link" to={detectionPath+'/alerts/'+alert.id} state={{search:suffix}}>
            {t(`security-detect.kind.${alert.kind}`)}
          </Link></td>
          <td data-label={t('security-detect.severity')}><DetectionBadge type="severity" value={alert.severity}/></td>
          <td data-label={t('security-detect.status')}><DetectionBadge type="status" value={alert.status}/></td>
          <td data-label={t('security-detect.actor')}><UnknownActor id={alert.actorId} people={people}/></td>
          <td data-label={t('security-detect.createdAt')}><time dateTime={alert.createdAt}>{date(alert.createdAt)}</time></td>
        </tr>)}</tbody>
      </table></div>}
      {data.hasMore && <button className="btn more" onClick={data.more} disabled={data.busy}>{t('workspace.more')}</button>}
    </>}
  </div>;
}

function Investigation({alert,changed}:{alert:DetectionAlert;changed:()=>void}) {
  const {t} = useText();
  const [draft,setDraft] = useState({status:alert.status,version:alert.version});
  const status = draft.version===alert.version ? draft.status : alert.status;
  const select = useRef<HTMLSelectElement>(null);
  const task = useTask();
  return <form className="panel detect-investigation" onSubmit={event=>{
    event.preventDefault();
    if (task.busy || status===alert.status) return;
    void task.run(async()=>{
      await send(detectionPath+'/alerts/'+alert.id,'PATCH',detectionUpdateSchema,{version:alert.version,status});
      changed();
      select.current?.focus();
    },'workspace.saved');
  }}>
    <h2>{t('security-detect.investigation')}</h2>
    <Field label={t('security-detect.selectStatus')}><select ref={select} value={status} onChange={event=>{
      setDraft({status:detectionStatusSchema.parse(event.target.value),version:alert.version});
      task.clear();
    }}>
      {detectionStatusSchema.options.map(value=><option key={value} value={value}>{t(`security-detect.status.${value}`)}</option>)}
    </select></Field>
    {task.error==='CONFLICT' ? <p className="notice error" role="alert">{t('security-detect.conflict')}</p> :
      <Notice error={task.error} success={task.success}/>}
    <div className="button-row">
      <button className="btn primary" disabled={task.busy || status===alert.status || task.error==='CONFLICT'}>{t('workspace.save')}</button>
      {task.error==='CONFLICT' && <button className="btn" type="button" onClick={()=>{
        changed();
        task.clear();
        select.current?.focus();
      }}>{t('integrations.auditReload')}</button>}
    </div>
  </form>;
}

function InvestigationTimeline({data,people}: {data:DetectionDetail;people:ReadonlyMap<string,string>}) {
  const {t,date} = useText();
  const task = useTask();
  const [next,setNext] = useState(data.timelineNextCursor);
  const [timeline,setTimeline] = useState(data.timeline);
  return <section className="panel" aria-labelledby="detect-timeline">
    <h2 id="detect-timeline">{t('security-detect.timeline')}</h2>
    <ol className="detect-timeline" aria-labelledby="detect-timeline">{timeline.map(entry=><li key={entry.id}>
      <strong>{entry.version===1 ? t('security-detect.detected') : t(`security-detect.status.${entry.status}`)}</strong>
      <time dateTime={entry.at}>{date(entry.at)}</time>
      {entry.actorId && <small><UnknownActor id={entry.actorId} people={people}/></small>}
    </li>)}</ol>
    <Notice error={task.error}/>
    {next && <button className="text-btn" type="button" disabled={task.busy} onClick={()=>void task.run(async()=>{
      const params = new URLSearchParams({cursor:next});
      const result = await get<Page<DetectionDetail['timeline'][number]>>(detectionPath+'/alerts/'+data.alert.id+'/timeline?'+params);
      setTimeline(current=>[...current,...result.items]);
      setNext(result.nextCursor);
    })}>{t('workspace.more')}</button>}
  </section>;
}

function AuditActivity({data}:{data:DetectionDetail}) {
  const {t,date} = useText();
  const actionName = useActionLabel();
  const task = useTask();
  const [next,setNext] = useState(data.auditNextCursor);
  const [entries,setEntries] = useState(data.auditActivity);
  return <section className="panel" aria-labelledby="detect-audit">
    <h2 id="detect-audit">{t('security-detect.auditActivity')}</h2>
    <ol className="detect-timeline" aria-labelledby="detect-audit">{entries.map(event=><li key={event.id}>
      <strong>{actionName(event.action)}</strong>
      <time dateTime={event.at}>{date(event.at)}</time>
      <small>{t(`integrations.${event.outcome}`)}</small>
    </li>)}</ol>
    <Notice error={task.error}/>
    {next && <button className="text-btn" type="button" disabled={task.busy} onClick={()=>void task.run(async()=>{
      const params = new URLSearchParams({cursor:next,limit:'50'});
      const result = await get<Page<DetectionDetail['auditActivity'][number]>>(detectionPath+'/alerts/'+data.alert.id+'/audit?'+params);
      setEntries(current=>[...current,...result.items]);
      setNext(result.nextCursor);
    })}>{t('security-detect.moreAudit')}</button>}
  </section>;
}

export function AlertDetail() {
  const {t,date,number} = useText();
  const {user} = useSession();
  const {alertId} = useParams();
  const state = useLocation().state as {search?:string}|null;
  const allowed = user?.actions?.includes('security-detect.view');
  const editable = user?.actions?.includes('security-detect.manage');
  const item = useResource<DetectionDetail>(allowed && alertId ? detectionPath+'/alerts/'+encodeURIComponent(alertId) : null);
  const users = usePages<User>(allowed ? '/users' : null);
  const people = new Map(users.items.map(person=>[person.id,person.name]));
  const rules = usePages<DetectionRule>(allowed && item.data?.alert.evidence.ruleIds?.length ? detectionPath+'/rules' : null);
  const ruleNames = new Map(rules.items.map(rule=>[rule.id,rule.name]));
  const data = item.data;
  const alert = data?.alert;
  return <div className="detect-page">
    <div className="detect-back"><Link to={detectionPath+(state?.search ?? '')}>{t('security-detect.back')}</Link></div>
    <Title title={alert ? t(`security-detect.kind.${alert.kind}`) : t('security-detect.investigation')}><DetectionSettingsLink/></Title>
    <Notice error={allowed ? item.error : 'FORBIDDEN'}/>
    {!data && allowed && !item.error && <Loading/>}
    {data && alert && <>
      <div className="detect-detail-grid">
        <section className="panel" aria-labelledby="detect-summary">
          <h2 id="detect-summary">{t('security-detect.summary')}</h2>
          <dl className="detect-facts">
            <dt>{t('security-detect.severity')}</dt><dd><DetectionBadge type="severity" value={alert.severity}/></dd>
            <dt>{t('security-detect.status')}</dt><dd><DetectionBadge type="status" value={alert.status}/></dd>
            <dt>{t('security-detect.actor')}</dt><dd><UnknownActor id={alert.actorId} people={people}/></dd>
            <dt>{t('security-detect.createdAt')}</dt><dd><time dateTime={alert.createdAt}>{date(alert.createdAt)}</time></dd>
            {alert.targetId && <><dt>{t('security-detect.target')}</dt><dd><UnknownActor id={alert.targetId} people={people}/></dd></>}
            {alert.kind==='suspiciousLogin' && !alert.targetId && alert.evidence.factors?.includes('manySources') && <>
              <dt>{t('security-detect.target')}</dt><dd>{t('security-detect.unknownTarget')}</dd>
            </>}
            {alert.kind==='dlp' ? <>
              <dt>{t('security-detect.issue')}</dt><dd>{alert.issueKey ?
                <Link to={issuePage(alert.issueKey)+(alert.commentId ? '#comment-'+alert.commentId : '')}>{alert.issueKey}</Link> :
                alert.contentAccess==='visible' ? t('security-detect.undisclosedIssue') : t(`security-detect.contentAccess.${alert.contentAccess}`)}</dd>
              <dt>{t('security-detect.findings')}</dt><dd>{number(alert.evidence.count)}</dd>
              {alert.evidence.classifications.length>0 && <>
                <dt>{t('security-detect.classifications')}</dt><dd className="detect-types">
                  {alert.evidence.classifications.map(kind=><Badge key={kind} text={t(`security-detect.classification.${kind}`)}/>)}
                </dd>
              </>}
              {!!alert.evidence.ruleIds?.length && <>
                <dt>{t('security-detect.matchedRules')}</dt><dd className="detect-types">
                  {alert.evidence.ruleIds.map(id=><Badge key={id} text={ruleNames.get(id) ?? t('security-detect.deletedRule')}/>)}
                </dd>
              </>}
              {(alert.evidence.unscanned || alert.evidence.pages) && <>
                <dt>{t('security-detect.unscanned')}</dt><dd className="detect-types">
                  {alert.evidence.pages && <Badge variant="pending" text={t('security-detect.unscanned.pages',alert.evidence.pages)}/>}
                  {alert.evidence.unscanned && (!alert.evidence.pages || alert.evidence.unscanned!=='tooLarge') &&
                    <Badge variant="pending" text={t(`security-detect.unscanned.${alert.evidence.unscanned}`)}/>}
                </dd>
              </>}
            </> : <><dt>{t('security-detect.count')}</dt><dd>{number(alert.evidence.count)}</dd></>}
            {!!alert.evidence.factors?.length && <>
              <dt>{t('security-detect.factors')}</dt><dd className="detect-types">
                {alert.evidence.factors.map(factor=><Badge key={factor} text={t(`security-detect.factor.${factor}`)}/>)}
              </dd>
            </>}
          </dl>
        </section>
        {editable && <Investigation key={alert.id} alert={alert} changed={item.refresh}/>}
        <InvestigationTimeline key={alert.id+':'+alert.version} data={data} people={people}/>
        <section className="panel" aria-labelledby="detect-recommendations">
          <h2 id="detect-recommendations">{t('security-detect.recommendations')}</h2>
          <ul className="detect-recommendations">{data.recommendations.map(item=><li key={item}>{t(`security-detect.recommendation.${item}`)}</li>)}</ul>
        </section>
        {!!data.activity.length && <section className="panel" aria-labelledby="detect-activity">
          <h2 id="detect-activity">{t('security-detect.activity')}</h2>
          <ol className="detect-timeline" aria-labelledby="detect-activity">{data.activity.map((event,index)=><li key={index}>
            <strong>{t('security-detect.activityCount',{kind:t(`security-detect.kind.${event.kind}`),count:number(event.count)})}</strong>
            <time dateTime={event.at}>{date(event.at)}</time>
          </li>)}</ol>
        </section>}
        {!!data.auditActivity.length && <AuditActivity key={'audit:'+alert.id+':'+alert.version} data={data}/>}
        {!!data.relatedAlerts.length && <section className="panel" aria-labelledby="detect-related">
          <h2 id="detect-related">{t('security-detect.relatedAlerts')}</h2>
          <ul className="detect-timeline" aria-labelledby="detect-related">{data.relatedAlerts.map(event=><li key={event.id}>
            <Link to={detectionPath+'/alerts/'+event.id} state={{search:state?.search}}>{t(`security-detect.kind.${event.kind}`)}</Link>
            <time dateTime={event.createdAt}>{date(event.createdAt)}</time>
            <small><DetectionBadge type="severity" value={event.severity}/>{' '}<DetectionBadge type="status" value={event.status}/></small>
          </li>)}</ul>
        </section>}
      </div>
    </>}
  </div>;
}
