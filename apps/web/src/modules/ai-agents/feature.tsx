import type {WebFeature} from '../../feature';
import {agentSessionsPage} from './paths';
import {AgentWork} from './Sessions';
import {ProjectStudio} from './Studio';
import './style.css';

const workPath = agentSessionsPage.slice(1);

export default {
  pages: [
    {path: workPath, element: <AgentWork/>},
    {path: workPath + '/:agentSessionId', element: <AgentWork/>},
  ],
  navigation: [{to: agentSessionsPage, label: 'ai-agents.sessions', icon: 'bot', order: 14}],
  projectPages: [
    {path: 'settings/agents', label: 'ai-agents.projectTitle', permission: 'ai-agents.browse', icon: 'sparkles',
      settingsNavigation: true, order: 78, element: <ProjectStudio/>},
  ],
} satisfies WebFeature;
