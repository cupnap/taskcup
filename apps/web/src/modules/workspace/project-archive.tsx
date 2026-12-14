import { createContext, useContext, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useText } from '../../i18n';
import { Icon } from '../../ui/icon';
import './project-archive.css';

export const ShellReadOnly = createContext(false);
export const ArchiveIssuePath = createContext<((path: string | undefined) => void) | undefined>(undefined);

export function useReportIssueArchive(archived: boolean) {
  const reportPath = useContext(ArchiveIssuePath);
  const {pathname} = useLocation();
  useEffect(() => {
    if (!archived || !reportPath) return;
    reportPath(pathname);
    return () => reportPath(undefined);
  }, [archived, pathname, reportPath]);
}

export function ProjectArchiveBanner() {
  const {t} = useText();
  return (
    <div className="project-archive-banner" role="status">
      <Icon name="lock" />
      <div>
        <strong>{t('projects.archiveBanner')}</strong>
        <p>{t('projects.archiveReadOnly')}</p>
      </div>
    </div>
  );
}
