import { useText } from '../../i18n';
import type { IssueWebExtensions, IssueDetailField } from '../issues/extensions';
import './style.css';

const AuthorEmail: IssueDetailField['Field'] = ({issue}) => {
  const {t} = useText();
  const address = issue.extensions?.mailAuthorEmail;
  if (typeof address !== 'string') return null;
  return <div className="mail-author">
    <span>{t('mail.authorEmail')}</span>
    <span>{address}</span>
  </div>;
};

export default {detailFields: [{id: 'mail.authorEmail', Field: AuthorEmail}]} satisfies IssueWebExtensions;
