import {type Issue, type ClassificationResult} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useResource} from '../../ui/hooks';
import type {IssueWebExtensions} from '../issues/extensions';

function ClassificationLabel({issue}:{issue:Issue}) {
  const {t}=useText();
  const {data}=useResource<ClassificationResult>('/projects/'+issue.projectId+'/classification');
  return data?.classification ? <p>{t('policies.classification')} <strong>{t(`policies.level.${data.classification}`)}</strong></p> : null;
}
export default {detailFields:[{id:'classification',Field:ClassificationLabel}]} satisfies IssueWebExtensions;
