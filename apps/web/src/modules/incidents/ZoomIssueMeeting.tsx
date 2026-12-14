import {useId,useRef,useState,type MouseEvent} from 'react';
import {zoomMeetingInputSchema,zoomMeetingSchema,zoomRescheduleInputSchema,type Issue,type ZoomMeeting,type ZoomMeetingDetails} from '@taskcup/shared';
import {command,get,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {CalendarInput,calendarDay,ClockInput,clockValue,instantAt,zonedDateTime} from '../../ui/DateTimeInput';
import {Badge,Input,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {newId} from '../../ui/id';
import {Dialog} from '../chat/common';
import {issueFormText,issuePath} from '../issues/api';
import {ConnectionError} from './ConnectionEditor';

const waiting=new Set<ZoomMeeting['state']>(['queued','cancelling','rescheduling']);
const meetingPolling={interval:2000,until:(data?:ZoomMeetingDetails)=>!data||data.authorization!=='pending'&&
  !data.meetings.some(meeting=>waiting.has(meeting.state)||meeting.recordingPending)};

export function ZoomIssueMeeting({issue}:{issue:Issue}) {
  const {t,date}=useText();
  const task=useTask();
  const path=issuePath(issue.key)+'/incidents/zoom';
  const resource=useResource<ZoomMeetingDetails>(issue.archived?null:path+'?limit=10',meetingPolling);
  const [mode,setMode]=useState<{type:'schedule'}|{type:'cancel'|'reschedule';meeting:ZoomMeeting}>();
  const [extra,setExtra]=useState<{meetings:ZoomMeeting[];nextCursor:string|null}>();
  const button=useRef<HTMLButtonElement>(null);
  const state=resource.data;
  const meetings=[...(state?.meetings??[]),...(extra?.meetings??[])];
  if (!state?.enabled&&!meetings.length) return null;
  const open=(event:MouseEvent<HTMLButtonElement>,action:NonNullable<typeof mode>)=>{
    event.currentTarget.focus();
    setMode(action);
  };
  const close=()=>setMode(undefined);
  const refresh=()=>{
    close();
    setExtra(undefined);
    resource.refresh();
    requestAnimationFrame(()=>button.current?.focus());
  };
  return <section className="incident-zoom-meeting" aria-label={t('incidents.zoom.meeting')}>
    <div className="issue-section-head"><h3>{t('incidents.zoom.meeting')}</h3></div>
    {state?.authorization==='required'&&<button type="button" className="btn issue-small-button" disabled={task.busy} onClick={()=>{
      void task.run(async()=>{
        const reply=await send<{url:string}>(path+'/authorize','POST',zoomMeetingSchema.pick({}).strict(),{});
        window.location.assign(reply.url);
      });
    }}>{t('incidents.zoom.connect')}</button>}
    {state?.authorization==='pending'&&<p role="status">{t('incidents.zoom.connecting')}</p>}
    {meetings.map(meeting=><div key={meeting.id} className="stack incident-zoom-entry" aria-live="polite">
      <div className="incident-zoom-heading">
        <strong>{meeting.topic}</strong><Badge text={t(`incidents.zoom.state.${meeting.state}`)}
          variant={meeting.state==='scheduled'?'live':''}/>
      </div>
      <time dateTime={meeting.startsAt}>{date(meeting.startsAt)}</time>
      {meeting.joinUrl&&<a href={meeting.joinUrl} target="_blank" rel="noopener noreferrer">
        {t('incidents.zoom.join')}
      </a>}
      {meeting.recordingUrl&&<a href={meeting.recordingUrl} target="_blank" rel="noopener noreferrer">{t('incidents.zoom.recording')}</a>}
      {meeting.recordingPending&&<p className="muted" role="status">{t('incidents.zoom.recordingPending')}</p>}
      {meeting.state==='uncertain'&&<p className="muted">{t('incidents.zoom.uncertainHint')}</p>}
      {meeting.state==='failed'&&<p className="muted">{t('incidents.zoom.failedHint')}</p>}
      <div className="button-row">
        {meeting.canReschedule&&<button type="button" className="btn issue-small-button"
          onClick={event=>open(event,{type:'reschedule',meeting})}>{t('incidents.zoom.reschedule')}</button>}
        {meeting.canCancel&&<button type="button" className="btn issue-small-button"
          onClick={event=>open(event,{type:'cancel',meeting})}>{t('incidents.zoom.cancelMeeting')}</button>}
        {meeting.canLoadRecording&&<button type="button" className="btn issue-small-button" disabled={task.busy} onClick={()=>{
          void task.run(async()=>{
            await send(path+'/'+meeting.id+'/recording','POST',zoomMeetingSchema.pick({version:true}),{version:meeting.version});
            refresh();
          });
        }}>{t('incidents.zoom.fetchRecording')}</button>}
      </div>
    </div>)}
    {!meetings.length&&<p className="muted">{t('incidents.zoom.empty')}</p>}
    {resource.error&&<Notice error={resource.error}/>}
    <ConnectionError error={task.error} reload={refresh} conflict="incidents.zoom.stale"/>
    <div className="button-row">
      {state?.canSchedule&&<button ref={button} type="button" className="btn issue-small-button"
        onClick={event=>open(event,{type:'schedule'})}>{t('incidents.zoom.schedule')}</button>}
      {(extra?extra.nextCursor:state?.nextCursor)&&<button type="button" className="btn issue-small-button" disabled={task.busy} onClick={()=>{
        const cursor=extra?extra.nextCursor:state?.nextCursor;
        if (!cursor) return;
        void task.run(async()=>{
          const next=await get<ZoomMeetingDetails>(path+'?limit=10&cursor='+encodeURIComponent(cursor));
          setExtra({meetings:[...(extra?.meetings??[]),...next.meetings],nextCursor:next.nextCursor});
        });
      }}>{t('incidents.zoom.more')}</button>}
    </div>
    {mode?.type==='schedule'&&<ScheduleMeeting path={path} close={close} saved={refresh}/>}
    {mode?.type==='reschedule'&&<ScheduleMeeting path={path} meeting={mode.meeting} close={close} saved={refresh}/>}
    {mode?.type==='cancel'&&<CancelMeeting path={path} meeting={mode.meeting} close={close} saved={refresh}/>}
  </section>;
}

function ScheduleMeeting({path,meeting,close,saved}:{path:string;meeting?:ZoomMeeting;close:()=>void;saved:()=>void}) {
  const {t,locale}=useText();
  const {user}=useSession();
  const task=useTask();
  const formId=useId();
  const [requestId]=useState(newId);
  const [invalid,setInvalid]=useState(false);
  const zone=user?.timeZone??'UTC';
  const [initial]=useState(()=>zonedDateTime(meeting?.startsAt??new Date(Date.now()+3600_000).toISOString(),zone));
  const action=t(meeting?'incidents.zoom.reschedule':'incidents.zoom.schedule');
  return <Dialog title={action} close={close} busy={task.busy}
    footer={<div className="button-row incident-dialog-actions">
      <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
      <button type="submit" className="btn primary" form={formId} disabled={task.busy||task.error==='CONFLICT'}>
        {action}
      </button>
    </div>}>
    <form id={formId} className="stack" onSubmit={event=>{
      event.preventDefault();
      const form=new FormData(event.currentTarget);
      const day=calendarDay(form.get('day'),locale);
      const clock=clockValue(form.get('clock'),locale);
      const startsAt=day&&clock&&instantAt(day,clock,zone);
      setInvalid(!startsAt||Date.parse(startsAt)<=Date.now());
      if (!startsAt||Date.parse(startsAt)<=Date.now()) return;
      void task.run(async()=>{
        if (meeting) await send(path+'/'+meeting.id,'PATCH',zoomRescheduleInputSchema,{version:meeting.version,startsAt});
        else await send(path,'POST',zoomMeetingInputSchema,{
          requestId,topic:issueFormText(form,'topic'),startsAt,duration:Number(form.get('duration')),
        });
        saved();
      });
    }}>
      <fieldset className="incident-fields" disabled={task.busy}>
        {meeting?<p>{meeting.topic}</p>:<Input name="topic" label={t('incidents.zoom.topic')} required maxLength={200} data-initial-focus/>}
        <div className="field-row">
          <CalendarInput name="day" label={t('incidents.zoom.date')} day={initial.day}
            initialFocus={!!meeting}/>
          <ClockInput name="clock" label={t('incidents.zoom.time')} clock={initial.time}/>
        </div>
        <p className="muted">{t('incidents.zoom.timeZone',{zone})}</p>
        {!meeting&&<Input name="duration" label={t('incidents.zoom.duration')} type="number" min={1} max={1440} defaultValue={30} required/>}
      </fieldset>
      {invalid&&<p className="notice error" role="alert">{t('incidents.zoom.invalidTime')}</p>}
      <ConnectionError error={task.error} reload={saved} conflict="incidents.zoom.stale"/>
    </form>
  </Dialog>;
}

function CancelMeeting({path,meeting,close,saved}:{path:string;meeting:ZoomMeeting;close:()=>void;saved:()=>void}) {
  const {t}=useText();
  const task=useTask();
  return <Dialog title={t('incidents.zoom.cancelMeeting')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      void task.run(async()=>{
        await command(path+'/'+meeting.id+'?version='+meeting.version,'DELETE');
        saved();
      });
    }}>
      <p>{t('incidents.zoom.cancelPrompt',{topic:meeting.topic})}</p>
      <ConnectionError error={task.error} reload={saved} conflict="incidents.zoom.stale"/>
      <div className="button-row incident-dialog-actions">
        <button type="button" className="btn" onClick={close} disabled={task.busy} data-initial-focus>{t('workspace.cancel')}</button>
        <button type="submit" className="btn danger" disabled={task.busy||task.error==='CONFLICT'}>{t('incidents.zoom.cancelMeeting')}</button>
      </div>
    </form>
  </Dialog>;
}
