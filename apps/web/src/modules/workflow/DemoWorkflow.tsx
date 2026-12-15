import {Navigate,useOutletContext} from 'react-router-dom';
import type {WorkflowScheme} from '@taskcup/shared';
import {Loading,Notice} from '../../ui/components';
import {useResource} from '../../ui/hooks';
import {useDemoMode} from '../demo/Demo';
import type {ProjectContext} from '../projects/Detail';
import {WorkflowSchemeEditor} from './editor';

export function DemoWorkflow() {
  const {base} = useOutletContext<ProjectContext>();
  const demo = useDemoMode();
  const path = base + '/workflow';
  const diagram = useResource<WorkflowScheme>(demo ? path + '/diagram' : null);
  if (!demo) return <Navigate to={base} replace />;
  if (diagram.error) return <Notice error={diagram.error} />;
  if (!diagram.data) return <Loading />;
  return <WorkflowSchemeEditor remote={{version:1,live:diagram.data,draft:null}} path={path}
    fieldPath={path+'/custom-fields'} screenPath={base+'/screens/workflow'}
    notificationEventPath={path+'/notification-events'} types={[]} resolutions={[]} editable={false} refresh={diagram.refresh} />;
}
