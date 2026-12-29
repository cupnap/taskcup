import {Fragment,useId} from 'react';
import {projectFunctionScopes} from '@taskcup/shared';
import {useText,type MessageKey} from '../../i18n';
import {Icon} from '../../ui/icon';
import {isProjectFunction} from '../integrations/project-functions';
import {ProjectFunctionFields,ScopeFields} from '../integrations/ScopeFields';
import {canDecline,type ConsentChoice,type ProjectAccess} from './consent-scopes';
import {scopeLabels,type OAuthScope} from './model';

const projectOptions=[
  ['all','oauth.allProjectAdmin'],['functions','oauth.onlyFunctions'],['none','oauth.noProjectAdmin'],
] as const satisfies readonly (readonly [ProjectAccess,MessageKey])[];

export function ConsentScopes({requested,choice,change}:{requested:OAuthScope[];choice:ConsentChoice;change:(choice:ConsentChoice)=>void}) {
  const {t}=useText();
  const group=useId();
  const {kept,projects}=choice;
  const fixed=requested.filter(scope=>!canDecline(scope));
  const general=requested.filter(scope=>scope==='write'||scope==='system:admin');
  const adminRequested=requested.includes('project:admin');
  const toggle=(scope:OAuthScope,checked:boolean)=>change({...choice,
    kept:checked?[...kept,scope]:kept.filter(item=>item!==scope)});
  const functions=<ProjectFunctionFields offered={adminRequested?projectFunctionScopes:requested.filter(isProjectFunction)}
    selected={kept} toggle={toggle}/>;
  return <div className="oauth-consent-scopes">
    <h2 className="oauth-scopes-heading">{t('oauth.access')}</h2>
    {fixed.length>0&&<ul className="oauth-permissions">{fixed.map(scope=>
      <li key={scope}><Icon name="checkSquare"/>{t(scopeLabels[scope])}</li>)}</ul>}
    {general.length>0&&<ScopeFields className="oauth-scopes" legend={t('oauth.additionalAccess')} offered={general} selected={kept}
      toggle={toggle} label={scope=>t(scopeLabels[scope])}/>}
    {adminRequested&&<fieldset className="oauth-scopes"><legend>{t('integrations.project:admin')}</legend>
      {projectOptions.map(([value,label])=><Fragment key={value}>
        <label className="scope-check"><input type="radio" name={group} checked={projects===value}
          onChange={()=>change({...choice,projects:value})}/>{t(label)}</label>
        {value==='functions'&&projects==='functions'&&functions}
      </Fragment>)}
    </fieldset>}
    {!adminRequested&&requested.some(isProjectFunction)&&functions}
  </div>;
}
