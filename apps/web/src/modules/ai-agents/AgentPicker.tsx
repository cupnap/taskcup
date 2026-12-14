import {useState} from 'react';
import type {AgentProfile} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Loading, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';

export function AgentPicker({projectId, value, onChange, disabled, initialFocus}: {
  projectId: string; value: string; onChange: (id: string) => void; disabled?: boolean; initialFocus?: boolean;
}) {
  const {t} = useText();
  const [version, setVersion] = useState(0);
  const profiles = usePages<AgentProfile>('/projects/' + projectId + '/agents', version);
  const enabled = profiles.items.filter(agent => agent.enabled);
  const selected = enabled.find(agent => agent.id === value);
  return <div className="agent-picker">
    <Field label={t('ai-agents.agent')}>
      <select name="agentId" value={value} onChange={event => onChange(event.target.value)}
        required disabled={disabled} data-initial-focus={initialFocus || undefined}>
        <option value="">{t('ai-agents.selectAgent')}</option>
        {value && !selected && <option value={value} disabled>{t('ai-agents.selectedUnavailable')}</option>}
        {enabled.map(agent => <option value={agent.id} key={agent.id}>{agent.name}</option>)}
      </select>
    </Field>
    {selected?.instructions && <details className="agent-picker-instructions">
      <summary>{t('ai-agents.instructions')}</summary>
      <p className="agent-public-instructions">{selected.instructions}</p>
    </details>}
    {!profiles.loaded && !profiles.error && <Loading/>}
    <Notice error={profiles.error}/>
    {profiles.error && <button className="btn agent-self-start" type="button" onClick={() => setVersion(n => n + 1)}>
      {t('ai-agents.retry')}
    </button>}
    {profiles.hasMore && <button className="text-btn agent-self-start" type="button" onClick={profiles.more} disabled={profiles.busy}>
      {t('workspace.more')}
    </button>}
    {profiles.loaded && !enabled.length && !profiles.hasMore && <p className="muted">{t('ai-agents.noAgents')}</p>}
  </div>;
}
