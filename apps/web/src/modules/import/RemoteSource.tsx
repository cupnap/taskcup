import {useEffect, useId, useRef, useState} from 'react';
import {
  importConnectionInputSchema, importProviderSchema, importRemoteJobInputSchema,
  type ImportConnection, type ImportProvider, type ImportProviderSourcePage, type ImportRemoteJobInput,
} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';

type ProviderSource = ImportProviderSourcePage['items'][number];
export type RemoteSelection = Pick<ImportRemoteJobInput,'connectionId'|'sourceId'|'destination'>;

const instanceProviders = new Set<ImportProvider>(['bugzilla','mantis','redmine','trac','pivotal','fogbugz']);

export function RemoteImportSource({path, system, disabled, onDisconnect, onSelectionChange, onPreview}: {
  path: string;
  system: boolean;
  disabled: boolean;
  onDisconnect: () => void;
  onSelectionChange: () => void;
  onPreview: (selection: RemoteSelection) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [provider,setProvider] = useState<ImportProvider>('trello');
  const [connection,setConnection] = useState<ImportConnection>();
  const providerField = useRef<HTMLSelectElement>(null);
  const restoreProviderFocus = useRef(false);
  const blocked = disabled || task.busy;

  useEffect(() => {
    if (!restoreProviderFocus.current || connection || blocked) return;
    providerField.current?.focus();
    restoreProviderFocus.current = false;
  },[blocked,connection]);

  if (connection) return <>
    <div className="import-connection-summary">
      <p>{t('import.connectedTo',{provider:t(`import.format.${connection.provider}`)})}</p>
      <button className="text-btn" type="button" disabled={blocked} onClick={() => {
        void task.run(async () => {
          await command<void>(`${path}/connections/${connection.id}`,'DELETE');
          restoreProviderFocus.current = true;
          setConnection(undefined);
          onDisconnect();
        });
      }}>{t('import.disconnect')}</button>
    </div>
    <Notice error={task.error} />
    <RemoteSources path={`${path}/connections/${connection.id}/sources`} system={system} disabled={blocked}
      onSelectionChange={onSelectionChange}
      onPreview={(sourceId,destination) => onPreview({connectionId:connection.id,sourceId,destination})} />
  </>;

  return <form className="import-remote-form" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (blocked) return;
    const fields = new FormData(event.currentTarget);
    const value = (key: string) => {
      const field = fields.get(key);
      return typeof field === 'string' ? field.trim() || undefined : undefined;
    };
    void task.run(async () => {
      const saved = await send<ImportConnection>(`${path}/connections`,'POST',importConnectionInputSchema,{
        provider,baseUrl:value('baseUrl'),account:value('account'),token:value('token'),
      });
      setConnection(saved);
    });
  }}>
    <div className="import-source-fields">
      <Field label={t('import.provider')}>
        <select ref={providerField} value={provider} disabled={blocked} onChange={event => {
          setProvider(importProviderSchema.parse(event.currentTarget.value));
          task.clear();
        }}>
          {importProviderSchema.options.map(option => <option value={option} key={option}>{t(`import.format.${option}`)}</option>)}
        </select>
      </Field>
      <Input key={provider+':url'} label={t('import.baseUrl')} name="baseUrl" type="url" inputMode="url"
        hint={instanceProviders.has(provider) ? undefined : 'import.baseUrlHint'}
        required={instanceProviders.has(provider)} disabled={blocked} />
      {provider === 'trello' && <Input key="trello" label={t('import.trelloApiKey')} name="account" type="password" required disabled={blocked} />}
      {provider === 'trac' && <Input key="trac" label={t('import.tracAccount')} name="account" required disabled={blocked} />}
      <Input key={provider+':token'} label={t(provider === 'trac' ? 'import.tracPassword' : 'import.accessToken')}
        name="token" type="password" required disabled={blocked} />
    </div>
    <Notice error={task.error} />
    <div className="button-row">
      <button type="submit" className="btn primary" disabled={blocked}>{t('import.connect')}</button>
      {task.busy && <Loading />}
    </div>
  </form>;
}

function RemoteSources({path, system, disabled, onSelectionChange, onPreview}: {
  path: string;
  system: boolean;
  disabled: boolean;
  onSelectionChange: () => void;
  onPreview: (sourceId: string, destination?: RemoteSelection['destination']) => void;
}) {
  const {t} = useText();
  const group = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const nextFocus = useRef<number | undefined>(undefined);
  const [parents,setParents] = useState<ProviderSource[]>([]);
  const [selected,setSelected] = useState<ProviderSource>();
  const [version,reload] = useState(0);
  const [destinationKey,setDestinationKey] = useState('');
  const [destinationName,setDestinationName] = useState('');
  const Heading = system ? 'h3' : 'h4';
  const parent = parents.at(-1);
  const routes = usePages<ProviderSource>(parent ? `${path}?${new URLSearchParams({parent:parent.id})}` : path,version);
  const destination = importRemoteJobInputSchema.shape.destination.safeParse(system ? {
    key:destinationKey.trim().toUpperCase(), name:destinationName.trim() || undefined,
  } : undefined);

  useEffect(() => {
    heading.current?.focus();
  },[parent]);
  useEffect(() => {
    const index = nextFocus.current;
    if (index === undefined || routes.busy || routes.items.length <= index) return;
    list.current?.children.item(index)?.querySelector<HTMLElement>('button, input')?.focus();
    nextFocus.current = undefined;
  },[routes.busy,routes.items.length]);

  function navigate(next: ProviderSource[]) {
    nextFocus.current = undefined;
    setParents(next);
    setSelected(undefined);
    onSelectionChange();
    reload(value => value+1);
  }

  return <div className="import-remote-form">
    <div className="import-source-navigation">
      <Heading ref={heading} id={group} tabIndex={-1}>{parent?.name ?? t('import.chooseSource')}</Heading>
      {parent && <button className="text-btn" type="button" disabled={disabled}
        onClick={() => navigate(parents.slice(0,-1))}>{t('import.upSources')}</button>}
    </div>
    <div role="group" aria-labelledby={group}>
      {routes.loaded && routes.items.length === 0 && <p className="import-empty">{t('import.noSources')}</p>}
      {routes.items.length > 0 && <ul ref={list} className="import-source-list">
        {routes.items.map(item => <li key={item.id}>
          {item.selectable ? <label className="import-checkbox">
            <input type="radio" name={group} checked={selected?.id === item.id} disabled={disabled}
              onChange={() => {
                setSelected(item);
                onSelectionChange();
              }} />
            <span>{item.name}</span>
          </label> : <button type="button" className="text-btn" disabled={disabled} onClick={() => navigate([...parents,item])}>
            {item.name}
          </button>}
        </li>)}
      </ul>}
    </div>
    {routes.busy && <Loading />}
    <Notice error={routes.error} />
    {(routes.hasMore || routes.error) && <div className="button-row">
      {routes.hasMore && <button type="button" className="btn" disabled={disabled || routes.busy || !!routes.error}
        onClick={() => {
          nextFocus.current = routes.items.length;
          routes.more();
        }}>{t('import.moreSources')}</button>}
      {routes.error && <button className="btn" type="button" disabled={disabled} onClick={() => reload(value => value+1)}>
        {t('import.refresh')}
      </button>}
    </div>}
    {system && <div className="import-source-fields">
      <Input label={t('import.destinationKey')} value={destinationKey} maxLength={255} disabled={disabled}
        onChange={event => {
          setDestinationKey(event.currentTarget.value);
          onSelectionChange();
        }} />
      <Input label={t('import.destinationName')} hint="import.destinationNameHint" value={destinationName} maxLength={120}
        disabled={disabled} onChange={event => {
          setDestinationName(event.currentTarget.value);
          onSelectionChange();
        }} />
    </div>}
    <div className="button-row">
      <button className="btn primary" type="button" disabled={!selected || !destination.success || disabled} onClick={() => {
        if (selected && destination.success) onPreview(selected.id,destination.data);
      }}>{t('import.validate')}</button>
    </div>
  </div>;
}
