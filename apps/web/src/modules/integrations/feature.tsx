import type { WebFeature } from '../../feature';
import { Accounts } from './Accounts';
import { Audit } from './Audit';
import { AuditSettings } from './AuditControls';
import { Reference } from './Reference';
import { ProfileTokenLink, TokensPage } from './Tokens';
import './styles.css';

export default {
  profileSlot:<ProfileTokenLink/>,
  pages:[
    {path:'profile/tokens',element:<TokensPage/>},
    {path:'admin/tokens',element:<TokensPage admin/>},
    {path:'admin/service-accounts',element:<Accounts/>},
    {path:'admin/audit',element:<Audit/>},
    {path:'admin/audit/settings',element:<AuditSettings/>},
    {path:'api-reference',element:<Reference/>},
  ],
  navigation:[
    {to:'/admin/service-accounts',label:'integrations.accounts',icon:'bot',order:22,permission:'tokens.accounts',group:'users'},
    {to:'/admin/tokens',label:'integrations.allTokens',icon:'key',order:74,permission:'tokens.admin',group:'security'},
    {to:'/admin/audit',label:'integrations.audit',icon:'audit',order:75,permission:'audit.view',group:'security'},
    {to:'/api-reference',label:'integrations.docs',icon:'book',order:80,group:'integrations'},
  ],
} satisfies WebFeature;
