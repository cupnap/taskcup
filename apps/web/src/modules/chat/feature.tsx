import type {WebFeature} from '../../feature';
import {ChatAdmin} from './Admin';
import {ChatDeliveryJournal} from './DeliveryJournal';
import {ChatProfile,ChatProfileLink} from './Profile';
import {ChatProject} from './Project';
import './style.css';

export default {
  pages:[
    {path:'admin/chat',element:<ChatAdmin/>},
    {path:'admin/chat/deliveries',element:<ChatDeliveryJournal/>},
    {path:'profile/chat',element:<ChatProfile/>},
  ],
  navigation:[
    {to:'/admin/chat',label:'chat.title',permission:'chat.admin',group:'integrations',icon:'chat',order:46},
  ],
  projectPages:[
    {path:'settings/chat',label:'chat.title',permission:'chat.manage',settingsNavigation:true,element:<ChatProject/>,icon:'bot',order:75},
  ],
  profileSlot:<ChatProfileLink/>,
} satisfies WebFeature;
