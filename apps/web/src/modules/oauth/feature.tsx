import type {WebFeature} from '../../feature';
import {Applications} from './Applications';
import {Consent} from './Consent';
import {ConnectedApps,OAuthAdmin,OAuthProfileLink} from './Management';
import './style.css';

export default {
  profileSlot:<OAuthProfileLink/>,
  pages:[
    {path:'profile/oauth',element:<ConnectedApps/>},
    {path:'profile/oauth/developer',element:<Applications/>},
    {path:'admin/oauth',element:<OAuthAdmin/>},
  ],
  publicPages:[{path:'/oauth/consent',element:<Consent/>}],
  navigation:[{to:'/admin/oauth',label:'oauth.admin',group:'integrations',icon:'delegatedKey',order:47,permission:'oauth.manage'}],
} satisfies WebFeature;
