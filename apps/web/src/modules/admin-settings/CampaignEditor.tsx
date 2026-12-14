import {useId, useRef, useState} from 'react';
import {
  onboardingAssetLimit, onboardingCampaignSchema, onboardingEditSchema, onboardingPublicationSchema,
  type OnboardingAudienceOptions, type OnboardingCampaign, type OnboardingMedia, type OnboardingRecord,
} from '@taskcup/shared';
import {command, get, RequestError, send, upload} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {FilePicker} from '../../ui/FilePicker';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {WelcomeDialog, type WelcomeStep} from './WelcomeDialog';
import {WelcomeStepFields} from './WelcomeEditor';

export const campaignPath = '/admin/settings/onboarding';

type Audience = OnboardingCampaign['audience'];
type DirectoryEntry = {id:string;name:string};
type MediaSlot = 'image' | 'video';
const roles = ['admin','member','viewer'] as const;
const emptyStep: WelcomeStep = {title:'',message:''};
const emptyDraft: OnboardingCampaign = {name:'',audience:{kind:'everyone'},steps:[emptyStep]};
const formats = {image:'image/png,image/jpeg,image/webp',video:'video/mp4,video/webm'} as const;

function draftOf(record: OnboardingRecord | undefined): OnboardingCampaign {
  if (!record) return emptyDraft;
  const {name,audience,steps} = record;
  return {name,audience,steps};
}

export function CampaignEditor({record,justCreated,close,created}: {
  record?: OnboardingRecord;
  justCreated: boolean;
  close: () => void;
  created: (value: OnboardingRecord) => void;
}) {
  const {t,number} = useText();
  const [saved,setSaved] = useState(record);
  const [draft,setDraft] = useState(() => draftOf(record));
  const [added,setAdded] = useState<OnboardingMedia[]>([]);
  const [removed,setRemoved] = useState<string[]>([]);
  const [preview,setPreview] = useState<WelcomeStep[]>();
  const [previewError,setPreviewError] = useState(false);
  const task = useTask();
  const previewButton = useRef<HTMLButtonElement>(null);
  const stepIds = useId();
  const path = saved ? campaignPath+'/'+saved.id : null;
  const mediaPath = path && path+'/assets';
  const library = usePages<OnboardingMedia>(mediaPath);
  const assets = [...library.items,...added.filter(asset => !library.items.some(item => item.id === asset.id))]
    .filter(asset => !removed.includes(asset.id));
  const clean = JSON.stringify(draft) === JSON.stringify(draftOf(saved));

  function updateStep(at: number, next: WelcomeStep) {
    setDraft(previous => ({...previous,steps:previous.steps.map((step,index) => index === at ? next : step)}));
  }
  function store(next: OnboardingRecord) {
    setSaved(next);
    setDraft(draftOf(next));
    setPreviewError(false);
  }
  function save() {
    void task.run(async () => {
      if (!saved || !path) {
        created(await send<OnboardingRecord>(campaignPath,'POST',onboardingCampaignSchema,draft));
        return;
      }
      store(await send<OnboardingRecord>(path,'PUT',onboardingEditSchema,{...draft,revision:saved.revision}));
    },'workspace.saved');
  }
  function publication(published: boolean) {
    if (!saved || !path) return;
    void task.run(async () => {
      const updated = await send<OnboardingRecord>(path+'/publication','PUT',onboardingPublicationSchema,{revision:saved.revision,published});
      setSaved(updated);
    },published ? 'admin-settings.publishedFeedback' : 'admin-settings.campaignDisabled');
  }
  function uploadFile(step: WelcomeStep, index: number, slot: MediaSlot, [file]: File[]) {
    if (!file || !mediaPath || task.busy) return;
    const field = slot === 'image' ? 'imageId' : 'videoId';
    void task.run(async () => {
      if (!file.size || !formats[slot].split(',').includes(file.type))
        throw new RequestError('INVALID_INPUT',400);
      if (file.size > onboardingAssetLimit) throw new RequestError('PAYLOAD_TOO_LARGE',413);
      const asset = await upload<OnboardingMedia>(mediaPath,file);
      setAdded(previous => [...previous,asset]);
      updateStep(index,{...step,[field]:asset.id});
    });
  }

  return <form className="panel site-settings-panel onboarding-editor" onSubmit={event => {
    event.preventDefault();
    if (!task.busy && !clean) save();
  }}>
    <div className="onboarding-panel-heading">
      <div>
        <h2>{saved?.name ?? t('admin-settings.newCampaign')}</h2>
        {saved && <div className="onboarding-record-subtitle"><CampaignStatus record={saved}/></div>}
      </div>
      <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('admin-settings.campaignList')}</button>
    </div>
    <fieldset disabled={task.busy} className="site-settings-fields">
      <Input label={t('admin-settings.campaignName')} value={draft.name} required maxLength={120} autoFocus
        onChange={event => setDraft({...draft,name:event.target.value})}/>
      <AudiencePicker value={draft.audience} onChange={audience => setDraft({...draft,audience})}/>
      {!saved && <p className="muted site-settings-hint">{t('admin-settings.uploadAfterSave')}</p>}
      {draft.steps.map((step,index) => <fieldset className="site-welcome-step" key={index} id={stepIds+'-'+index}>
        <legend>{t('admin-settings.welcomeStep',{number:number(index+1)})}</legend>
        <WelcomeStepFields step={step} change={edited => updateStep(index,edited)}/>
        {mediaPath && <>
          <div className="onboarding-media-grid">
            {(['image','video'] as const).map(slot => <MediaPicker key={slot} slot={slot} index={index} assets={assets}
              value={slot === 'image' ? step.imageId : step.videoId}
              change={asset => updateStep(index,{...step,[slot === 'image' ? 'imageId' : 'videoId']:asset})}/>)}
          </div>
          <details className="onboarding-library onboarding-upload">
            <summary>{t('admin-settings.uploadMedia')}</summary>
            <div className="onboarding-media-grid">
              {(['image','video'] as const).map(slot => <FilePicker key={slot}
                label={t(slot === 'image' ? 'admin-settings.uploadImage' : 'admin-settings.uploadVideo')} accept={formats[slot]}
                hint={slot === 'image' ? 'admin-settings.uploadImageHint' : 'admin-settings.uploadVideoHint'}
                testId={`onboarding-step-${index+1}-${slot}`} onFiles={files => uploadFile(step,index,slot,files)}/>)}
            </div>
          </details>
        </>}
        {draft.steps.length > 1 && <button className="btn" type="button" onClick={() =>
          setDraft({...draft,steps:draft.steps.filter((_,at) => at !== index)})}>
          {t('admin-settings.removeStep',{number:number(index+1)})}
        </button>}
      </fieldset>)}
      <Notice error={library.error}/>
      {mediaPath && !!assets.length && <details className="onboarding-library">
        <summary>{t('admin-settings.assetLibrary')}</summary>
        <ul>
          {assets.map(asset => <li key={asset.id}>
            <span>{asset.name}</span>
            <button type="button" className="btn" disabled={draft.steps.some(step => step.imageId === asset.id || step.videoId === asset.id)}
              aria-label={t('admin-settings.removeAsset',{name:asset.name})}
              onClick={() => void task.run(async () => {
                await command(mediaPath+'/'+asset.id,'DELETE');
                setRemoved(ids => [...ids,asset.id]);
              })}>{t('admin-settings.removeFile')}</button>
          </li>)}
        </ul>
      </details>}
      {library.hasMore && <button type="button" className="btn" disabled={library.busy} onClick={library.more}>
        {t('workspace.more')}
      </button>}
      <div className="site-settings-actions">
        {draft.steps.length < 3 && <button className="btn" type="button" onClick={() => {
          setDraft({...draft,steps:[...draft.steps,emptyStep]});
          requestAnimationFrame(() => document.getElementById(stepIds+'-'+draft.steps.length)?.querySelector('input')?.focus());
        }}>{t('admin-settings.addStep')}</button>}
        <button type="button" className="btn" ref={previewButton} onClick={() => {
          const result = onboardingCampaignSchema.shape.steps.safeParse(draft.steps);
          setPreviewError(!result.success);
          if (result.success) setPreview(result.data);
        }}>{t('admin-settings.preview')}</button>
      </div>
    </fieldset>
    {saved && !clean && <p className="muted site-settings-hint">{t('admin-settings.saveBeforePublish')}</p>}
    <Notice error={previewError ? 'INVALID_INPUT' : task.error} success={task.success ?? (justCreated && clean ? 'workspace.saved' : undefined)}/>
    <div className="site-settings-actions">
      <button type="submit" className="btn primary" disabled={task.busy || clean}>{t('admin-settings.saveDraft')}</button>
      {saved && saved.revision !== saved.publishedRevision && <button type="button" className="btn" disabled={task.busy || !clean}
        onClick={() => publication(true)}>{t('admin-settings.publishCampaign')}</button>}
      {saved && saved.publishedRevision !== null && <button type="button" className="btn" disabled={task.busy}
        onClick={() => publication(false)}>{t('admin-settings.unpublishCampaign')}</button>}
      {task.error === 'CONFLICT' && path && <button type="button" className="btn" disabled={task.busy}
        onClick={() => void task.run(async () => store(await get<OnboardingRecord>(path)))}>{t('admin-settings.outdated')}</button>}
    </div>
    {preview && <WelcomeDialog welcome={{...preview[0]!,steps:preview.slice(1)}} preview
      mediaUrl={mediaPath ? id => '/api'+mediaPath+'/'+id : undefined}
      finish={() => {
        setPreview(undefined);
        requestAnimationFrame(() => previewButton.current?.focus());
      }}/>}
  </form>;
}

function MediaPicker({slot,index,assets,value,change}: {
  slot: MediaSlot;
  index: number;
  assets: OnboardingMedia[];
  value?: string;
  change: (asset?: string) => void;
}) {
  const {t,number} = useText();
  const choices = assets.filter(asset => asset.contentType.startsWith(slot+'/'));
  const image = slot === 'image';
  return <Field label={t(image ? 'admin-settings.stepImage' : 'admin-settings.stepVideo',{number:number(index+1)})}>
      <select value={value ?? ''} onChange={event => change(event.target.value || undefined)}>
        <option value="">{t('admin-settings.noMedia')}</option>
        {value && !choices.some(asset => asset.id === value) && <option value={value}>{t('workspace.loading')}</option>}
        {choices.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
      </select>
  </Field>;
}

function AudiencePicker({value,onChange}: {value: Audience; onChange: (audience: Audience) => void}) {
  const {t} = useText();
  const path = campaignPath+'/audiences';
  const directory = useResource<OnboardingAudienceOptions>(value.kind === 'everyone' ? null : path);
  const [moreGroups,setMoreGroups] = useState<OnboardingAudienceOptions['groups']>();
  const task = useTask();
  const allGroups = [...(directory.data?.groups.items ?? []),...(moreGroups?.items ?? [])];
  const cursor = moreGroups ? moreGroups.nextCursor : directory.data?.groups.nextCursor;
  const items = value.kind === 'group' ? allGroups : directory.data?.roles ?? [];
  const missing = value.kind !== 'everyone' && directory.data && (value.kind !== 'group' || !cursor)
    ? value.ids.filter(id => !items.some(item => item.id === id)) : [];

  function label({id,name}: DirectoryEntry) {
    const role = roles.find(role => role === id);
    return value.kind === 'role' && role ? t(`projects.role.${role}`) : name;
  }
  return <>
    <Field label={t('admin-settings.campaignAudience')} hint={value.kind === 'role' ? 'admin-settings.audienceHint' : undefined}>
      <select value={value.kind} onChange={event => {
        const kind = event.target.value;
        if (kind === 'everyone') onChange({kind});
        if (kind === 'role' || kind === 'group') onChange({kind,ids:[]});
      }}>
        <option value="everyone">{t('admin-settings.audienceEveryone')}</option>
        <option value="group">{t('admin-settings.audienceGroups')}</option>
        <option value="role">{t('admin-settings.audienceRoles')}</option>
      </select>
    </Field>
    {value.kind !== 'everyone' && <fieldset className="site-welcome-step onboarding-audience">
      <legend>{t(value.kind === 'group' ? 'admin-settings.audienceGroups' : 'admin-settings.audienceRoles')}</legend>
      {directory.error ? <>
        <Notice error={directory.error}/>
        <button type="button" className="btn" onClick={directory.refresh}>{t('workspace.retry')}</button>
      </> : !directory.data ? <Loading/> : !items.length ? <p className="muted">{t('admin-settings.audiencesEmpty')}</p> : null}
      <div className="onboarding-audience-options">
        {items.map(item => <label key={item.id} className="site-settings-check">
          <input type="checkbox" checked={value.ids.includes(item.id)} disabled={!value.ids.includes(item.id) && value.ids.length >= 30}
            onChange={event => onChange({...value,ids:event.target.checked ? [...value.ids,item.id] : value.ids.filter(id => id !== item.id)})}/>
          <span>{label(item)}</span>
        </label>)}
        {missing.map(id => <label key={id} className="site-settings-check">
          <input type="checkbox" checked onChange={() => onChange({...value,ids:value.ids.filter(value => value !== id)})}/>
          <span>{t('admin-settings.unavailableAudience')}</span>
        </label>)}
      </div>
      <Notice {...task}/>
      {value.kind === 'group' && cursor && <button type="button" className="btn" disabled={task.busy}
        onClick={() => void task.run(async () => {
          const {groups} = await get<OnboardingAudienceOptions>(path+'?'+new URLSearchParams({cursor}));
          setMoreGroups({items:[...(moreGroups?.items ?? []),...groups.items],nextCursor:groups.nextCursor});
        })}>{t('workspace.more')}</button>}
    </fieldset>}
  </>;
}

export function CampaignStatus({record}: {record: OnboardingRecord}) {
  const {t} = useText();
  const published = record.publishedRevision !== null;
  return <>
    <span className="onboarding-status" data-published={published || undefined}>
      {t(published ? 'admin-settings.campaignPublished' : 'admin-settings.campaignDraft')}
    </span>
    {published && record.revision !== record.publishedRevision &&
      <span className="muted">{t('admin-settings.draftPending')}</span>}
  </>;
}
