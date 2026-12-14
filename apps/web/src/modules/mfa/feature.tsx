import type {WebFeature} from '../../feature';
import {AccountSecurity, AccountSecurityLink} from './AccountSecurity';
import {SecurityPolicyPage} from './SecurityPolicy';
import './style.css';

export default {
  pages:[
    {path:'profile/security', element:<AccountSecurity />},
    {path:'admin/security', element:<SecurityPolicyPage />},
  ],
  navigation:[
    {to:'/admin/security', label:'mfa.policy', order:21, icon:'shield', permission:'mfa.policy.manage', group:'security'},
  ],
  profileSlot:<AccountSecurityLink />,
} satisfies WebFeature;
