import {useState} from 'react';
import {
  detectionRuleInputSchema,detectionRuleUpdateSchema,detectionSeveritySchema,type DetectionRule,
} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText,type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Badge,EmptyState,Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {detectionPath,DetectionSettingsLink} from './Alerts';

export const rulesPath = detectionPath+'/rules';
type Draft = {name:string;pattern:string;keywords:string;severity:DetectionRule['severity'];action:DetectionRule['action'];enabled:boolean};
const blank:Draft = {name:'',pattern:'',keywords:'',severity:'high',action:'notify',enabled:true};
const draftOf = (rule:DetectionRule):Draft => ({name:rule.name,pattern:rule.pattern ?? '',keywords:rule.keywords.join('\n'),
  severity:rule.severity,action:rule.action,enabled:rule.enabled});
const inputOf = (draft:Draft) => ({name:draft.name,pattern:draft.pattern.trim() ? draft.pattern : null,
  keywords:draft.keywords.split('\n').map(line=>line.trim()).filter(Boolean),severity:draft.severity,action:draft.action,enabled:draft.enabled});
const ruleErrors:Record<string,MessageKey> = {
  DLP_RULE_UNSAFE:'security-detect.ruleUnsafe',DLP_RULE_INVALID:'security-detect.ruleInvalid',CONFLICT:'security-detect.conflict',
};

function RuleForm({rule,onDone}:{rule?:DetectionRule;onDone:()=>void}) {
  const {t} = useText();
  const [draft,setDraft] = useState(rule ? draftOf(rule) : blank);
  const task = useTask();
  const edit = (change:Partial<Draft>) => { setDraft(current=>({...current,...change})); task.clear(); };
  const known = task.error ? ruleErrors[task.error] : undefined;
  return <form className="panel detect-rule-form" aria-labelledby="detect-rule-form" onSubmit={event=>{
    event.preventDefault();
    void task.run(async()=>{
      if (rule) await send(rulesPath+'/'+rule.id,'PUT',detectionRuleUpdateSchema,{...inputOf(draft),version:rule.version});
      else await send(rulesPath,'POST',detectionRuleInputSchema,inputOf(draft));
      onDone();
    },'workspace.saved');
  }}>
    <h2 id="detect-rule-form">{t(rule ? 'security-detect.editRule' : 'security-detect.newRule')}</h2>
    <div className="detect-rule-fields">
      <Input label={t('security-detect.ruleName')} value={draft.name} maxLength={120} required onChange={event=>edit({name:event.target.value})}/>
      <Input dir="ltr" label={t('security-detect.rulePattern')} value={draft.pattern} maxLength={256} spellCheck={false}
        hint="security-detect.rulePatternHint" onChange={event=>edit({pattern:event.target.value})}/>
      <Field label={t('security-detect.ruleKeywords')} hint="security-detect.ruleKeywordsHint">
        <textarea rows={3} value={draft.keywords} onChange={event=>edit({keywords:event.target.value})}/>
      </Field>
      <Field label={t('security-detect.severity')}><select value={draft.severity}
        onChange={event=>edit({severity:detectionSeveritySchema.parse(event.target.value)})}>
        {detectionSeveritySchema.options.map(value=><option key={value} value={value}>{t(`security-detect.severity.${value}`)}</option>)}
      </select></Field>
      <Field label={t('security-detect.ruleAction')}><select value={draft.action}
        onChange={event=>edit({action:event.target.value==='alert' ? 'alert' : 'notify'})}>
        <option value="notify">{t('security-detect.ruleAction.notify')}</option>
        <option value="alert">{t('security-detect.ruleAction.alert')}</option>
      </select></Field>
      <label className="detect-rule-enabled"><input type="checkbox" checked={draft.enabled}
        onChange={event=>edit({enabled:event.target.checked})}/>{t('security-detect.ruleEnabled')}</label>
    </div>
    {known ? <p className="notice error" role="alert">{t(known)}</p> : <Notice error={task.error} success={task.success}/>}
    <div className="button-row">
      <button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button>
      <button className="text-btn" type="button" onClick={onDone}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}

export function DetectionRules() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('security-detect.view');
  const editable = user?.actions?.includes('security-detect.manage');
  const [version,refresh] = useState(0);
  const [editing,setEditing] = useState<DetectionRule|'new'>();
  const rules = usePages<DetectionRule>(allowed ? rulesPath : null,version);
  const task = useTask();
  const done = () => { setEditing(undefined); refresh(value=>value+1); };
  return <div className="detect-page">
    <Title title={t('security-detect.rules')}><DetectionSettingsLink/></Title>
    {!allowed ? <Notice error="FORBIDDEN"/> : <>
      <p className="muted detect-help">{t('security-detect.rulesHelp')}</p>
      {editable && !editing && <button className="btn primary" type="button" onClick={()=>setEditing('new')}>
        <Icon name="plus"/>{t('security-detect.newRule')}</button>}
      {editing && <RuleForm key={editing==='new' ? 'new' : editing.id+':'+editing.version} rule={editing==='new' ? undefined : editing} onDone={done}/>}
      <Notice error={rules.error ?? task.error}/>
      {!rules.loaded && !rules.error && <Loading/>}
      {rules.loaded && !rules.items.length && <EmptyState icon="shield" title={t('security-detect.noRules')} hint={t('security-detect.noRulesHelp')}/>}
      {rules.items.length>0 && <div className="table-panel detect-table"><table>
        <thead><tr><th scope="col">{t('security-detect.ruleName')}</th><th scope="col">{t('security-detect.ruleMatch')}</th>
          <th scope="col">{t('security-detect.severity')}</th><th scope="col">{t('security-detect.ruleAction')}</th>
          <th scope="col">{t('security-detect.status')}</th>{editable && <th scope="col"><span className="sr-only">{t('security-detect.ruleActions')}</span></th>}</tr></thead>
        <tbody>{rules.items.map(rule=><tr key={rule.id}>
          <td><strong>{rule.name}</strong></td>
          <td data-label={t('security-detect.ruleMatch')}>{rule.pattern ? <code dir="ltr">{rule.pattern}</code> : null}
            {rule.keywords.length>0 && <span className="detect-keywords">{rule.keywords.join(', ')}</span>}</td>
          <td data-label={t('security-detect.severity')}><Badge text={t(`security-detect.severity.${rule.severity}`)}/></td>
          <td data-label={t('security-detect.ruleAction')}>{t(`security-detect.ruleAction.${rule.action}`)}</td>
          <td data-label={t('security-detect.status')}>{t(rule.enabled ? 'security-detect.ruleOn' : 'security-detect.ruleOff')}</td>
          {editable && <td className="detect-row-actions">
            <button className="text-btn" type="button" onClick={()=>setEditing(rule)}>{t('security-detect.editRule')}</button>
            <button className="text-btn danger" type="button" disabled={task.busy} onClick={()=>void task.run(async()=>{
              await command(rulesPath+'/'+rule.id,'DELETE');
              refresh(value=>value+1);
            })}>{t('security-detect.deleteRule')}</button>
          </td>}
        </tr>)}</tbody>
      </table></div>}
      {rules.hasMore && <button className="btn more" onClick={rules.more} disabled={rules.busy}>{t('workspace.more')}</button>}
    </>}
  </div>;
}
