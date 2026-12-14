import {idSchema} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input} from '../../ui/components';
import {AgentPicker} from './AgentPicker';

export const agentAssignAction = 'ai-agents.assign';

export function AutomationAgentFields({projectId, config, change}: {
  projectId?: string;
  config: Record<string, string>;
  change: (config: Record<string, string>) => void;
}) {
  const {t} = useText();
  const agentId = config.agentId ?? '';
  const update = (key: string, value: string) => change({...config, [key]: value});
  return <>
    {projectId ? <AgentPicker projectId={projectId} value={agentId} onChange={id => update('agentId', id)}/>
    : <Input label={t('automation.agentId')} hint="automation.agentProjectHelp" required maxLength={36}
      value={agentId} onChange={event => {
        const input = event.currentTarget;
        input.setCustomValidity(!input.value || idSchema.safeParse(input.value).success ? '' : t('automation.agentIdInvalid'));
        update('agentId', input.value);
      }}/>}
    <Field label={t('automation.agentPrompt')} hint="automation.agentPlainText">
      <textarea required maxLength={4000} rows={3} value={config.prompt ?? ''} onChange={event => {
        const input = event.currentTarget;
        input.setCustomValidity(input.value.includes('{{') ? t('automation.agentPlainText') : '');
        update('prompt', input.value);
      }}/>
    </Field>
    <p className="muted">{t('ai-agents.automationResponse')}</p>
  </>;
}
