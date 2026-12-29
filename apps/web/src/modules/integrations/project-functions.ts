import {projectFunctionScopes} from '@taskcup/shared';
import {useText} from '../../i18n';

type ProjectFunctionScope=typeof projectFunctionScopes[number];

export const isProjectFunction=(scope:string):scope is ProjectFunctionScope=>
  (projectFunctionScopes as readonly string[]).includes(scope);

// project:admin already includes every feature, so a request never repeats them.
export function withoutIncludedFunctions<Scope extends string>(scopes:readonly Scope[]):Scope[] {
  const admin=(scopes as readonly string[]).includes('project:admin');
  return scopes.filter(scope=>!admin||!isProjectFunction(scope));
}

export function useScopeSummary() {
  const {t,locale}=useText();
  return <Scope extends string>(scopes:readonly Scope[],label:(scope:Scope)=>string) => {
    const functions=projectFunctionScopes.filter(name=>(scopes as readonly string[]).includes(name)).map(name=>t(`integrations.${name}`));
    const list=new Intl.ListFormat(locale,{type:'unit',style:'short'}).format(functions);
    return [
      ...scopes.filter(scope=>!isProjectFunction(scope)).map(label),
      ...functions.length?[t('integrations.projectFunctionsList',{list})]:[],
    ];
  };
}
