import type {WebFeature} from '../../feature';
import {ConnectedSites} from './Project';
import './style.css';

export default {
  projectPages:[{
    path:'settings/peer-sites',element:<ConnectedSites/>,label:'peer-sync.title',permission:'peer-sync.manage',
    settingsNavigation:true,icon:'globe',order:77,
  }],
} satisfies WebFeature;
