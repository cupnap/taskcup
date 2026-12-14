import { issueConfigKindSchema } from '@taskcup/shared';
import type { WebFeature } from '../../feature';
import type { IconName } from '../../ui/icon';
import { AdminCatalog } from './Admin';
import { ProjectIssueConfig } from './Project';
import './style.css';

const sections = issueConfigKindSchema.options;
const icons: Readonly<Record<typeof sections[number], IconName>> = {
  types: 'checkSquare', priorities: 'bolt', resolutions: 'bookmark', 'link-types': 'link',
  'type-schemes': 'layers', 'priority-schemes': 'ranking',
};
const path = (kind: typeof sections[number]) => 'admin/issue-config/' + kind;

export default {
  pages: sections.map(kind => ({path: path(kind), element: <AdminCatalog kind={kind} />})),
  navigation: sections.map((kind, index) => ({
    to: '/' + path(kind), label: `issue-config.${kind}`, order: 45 + index,
    icon: icons[kind], permission: 'issue-config.manage', group: 'issues' as const,
  })),
  projectPages: [{
    path: 'settings/issue-config',
    label: 'issue-config.projectTitle',
    icon: 'layers',
    order: 20,
    permission: 'issue-config.project.manage',
    settingsNavigation: true,
    element: <ProjectIssueConfig />,
  }],
} satisfies WebFeature;
