import type { WebFeature } from '../../feature';
import { AttachmentAdministration } from './AttachmentAdministration';
import { BrowseIssue } from './Card';
import { IssueList } from './List';
import { CreateIssueSlot } from './CreateIssue';
import { IssueSearchSlot } from './Toolbar';
import './style.css';

export default {
  pages: [
    {path: 'browse/:issueKey', element: <BrowseIssue />},
    {path: 'admin/attachments', element: <AttachmentAdministration/>},
  ],
  navigation: [{to: '/admin/attachments', label: 'issues.attachments', icon: 'file', order: 29,
    permission: 'issue.attachments.manage', group: 'issues'}],
  projectPages: [
    {path: 'issues', element: <IssueList />, label: 'issues.list', permission: 'issue.view', primary: true, order: 10, icon: 'list'},
  ],
  searchSlot: <IssueSearchSlot />,
  createSlot: <CreateIssueSlot />,
} satisfies WebFeature;
