import type { WebFeature } from '../../feature';
import { ProjectPage } from '../projects/Detail';
import { Reports } from './Reports';
import './style.css';

export default {
  projectPages: [{
    path: 'reports',
    element: <ProjectPage permission="report.view"><Reports /></ProjectPage>,
    label: 'report.tab', primary: true,
    permission: 'report.view',
    order: 40,
    icon: 'chart',
  }],
} satisfies WebFeature;
