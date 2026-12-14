import type {WebFeature} from '../../feature';
import {IncidentSettings} from './Settings';
import {ZoomSettingsPanel} from './ZoomSettings';
import './style.css';

export default {
  projectPages:[{
    path:'settings/incidents',label:'incidents.navigation',permission:'incidents.manage',
    settingsNavigation:true,element:<IncidentSettings/>,icon:'warning',order:77,
  },{
    path:'settings/incidents-zoom',label:'incidents.zoom.navigation',permission:'incidents.manage',
    settingsNavigation:true,element:<ZoomSettingsPanel/>,icon:'video',order:78,
  }],
} satisfies WebFeature;
