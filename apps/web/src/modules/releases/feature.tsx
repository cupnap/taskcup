import type { WebFeature } from '../../feature';
import { ReleaseDetail } from './ReleaseDetail';
import { ReleaseList } from './ReleaseList';
import './style.css';

export default {
  projectPages: [
    {path: 'releases', label: 'releases.title', icon: 'flag', group: 'development', order: 50, element: <ReleaseList />},
    {path: 'releases/:versionId', element: <ReleaseDetail />},
  ],
} satisfies WebFeature;
