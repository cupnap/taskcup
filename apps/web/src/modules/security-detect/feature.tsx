import type {WebFeature} from '../../feature';
import {AlertDetail,Alerts,detectionPath} from './Alerts';
import {Retroscans,retroscansPath} from './Retroscans';
import {DetectionRules,rulesPath} from './Rules';
import {DetectionSettingsPage} from './Settings';
import './style.css';

export default {
  pages:[
    {path:detectionPath.slice(1),element:<Alerts/>},
    {path:detectionPath.slice(1)+'/alerts/:alertId',element:<AlertDetail/>},
    {path:detectionPath.slice(1)+'/settings',element:<DetectionSettingsPage/>},
    {path:rulesPath.slice(1),element:<DetectionRules/>},
    {path:retroscansPath.slice(1),element:<Retroscans/>},
  ],
  navigation:[
    {to:detectionPath,label:'security-detect.alerts',icon:'warning',order:76,permission:'security-detect.view',group:'security'},
    {to:rulesPath,label:'security-detect.rules',icon:'flag',order:77,permission:'security-detect.view',group:'security'},
    {to:retroscansPath,label:'security-detect.retroscans',icon:'search',order:78,permission:'security-detect.view',group:'security'},
  ],
} satisfies WebFeature;
