import type {WebFeature} from '../../feature';
import {CrmSettings} from './Settings';
import './style.css';

export default {
  projectPages:[{path:'settings/crm',label:'crm.navigation',permission:'crm.manage',
    settingsNavigation:true,element:<CrmSettings/>,icon:'identityCard',order:78}],
} satisfies WebFeature;
