import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';

export function ComponentLeadWarning() {
  const {t} = useText();
  return <span className="component-lead-warning">
    <Icon name="warning" />
    <span>{t('components.leadUnassignable')}</span>
  </span>;
}
