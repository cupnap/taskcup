import { NavLink } from 'react-router-dom';
import type { Action } from '@taskcup/shared';
import type { WebFeature } from '../../feature';
import { useText, type MessageKey } from '../../i18n';
import { useSession } from '../../session';
import { Notice, Title } from '../../ui/components';
import { adminPath } from './display';
import { Alerts, Jobs, Logging, Profile } from './Diagnostics';
import { Exports } from './Exports';
import { Health } from './Health';
import { PublicStatus } from './PublicStatus';
import './style.css';

const sections = [
  {route:'', tab:'observability.overview', title:'observability.title', permission:'observability.view', Page:Health},
  {route:'/alerts', tab:'observability.alerts', title:'observability.alertsTitle', permission:'observability.view', Page:Alerts},
  {route:'/jobs', tab:'observability.jobs', title:'observability.jobs', permission:'observability.view', Page:Jobs},
  {route:'/logging', tab:'observability.logging', title:'observability.logging', permission:'observability.view', Page:Logging},
  {route:'/profile', tab:'observability.profile', title:'observability.profile', permission:'observability.support', Page:Profile},
  {route:'/exports', tab:'observability.exports', title:'observability.exportsTitle', permission:'observability.export', Page:Exports},
] as const satisfies readonly {route:string; tab:MessageKey; title:MessageKey; permission:Action; Page:()=>React.JSX.Element}[];

function Administration({section:{title,permission,Page}}: {section:typeof sections[number]}) {
  const {t} = useText();
  const {user} = useSession();
  const actions = user?.actions ?? [];
  return <div className="obs-admin">
    <Title title={t(title)}/>
    {actions.includes(permission) ? <>
      <nav className="obs-tabs" aria-label={t('observability.navigation')}>
        {sections.filter(item=>actions.includes(item.permission)).map(item=><NavLink key={item.route}
          end to={adminPath + item.route}>{t(item.tab)}</NavLink>)}
      </nav>
      <Page/>
    </> : <Notice error="FORBIDDEN"/>}
  </div>;
}

export default {
  pages:sections.map(section=>({path:adminPath.slice(1) + section.route,element:<Administration key={section.route} section={section}/>})),
  publicPages:[{path:'/status',element:<PublicStatus/>,sessionIndependent:true}],
  navigation:[{to:adminPath,label:'observability.title',icon:'chart',order:65,group:'system',permission:'observability.view'}],
} satisfies WebFeature;
