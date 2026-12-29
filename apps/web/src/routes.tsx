import { Link, Navigate, useRoutes } from 'react-router-dom';
import { afterLogin } from './modules/oauth/login-return';
import { features } from './registry';
import { Shell } from './modules/workspace/Shell';
import { HeaderContextSlot, WorkspaceBreadcrumbs } from './modules/workspace/header-context';
import { ProjectLayout, ProjectPage, ProjectRedirect } from './modules/projects/Detail';
import { useText } from './i18n';

function NotFound() {
  const { t } = useText();
  return (
    <>
      <HeaderContextSlot><WorkspaceBreadcrumbs section="workspace.unknownPage" /></HeaderContextSlot>
      <h1>{t('workspace.unknownPage')}</h1>
      <Link to="/projects">{t('workspace.allProjects')}</Link>
    </>
  );
}
export function AppRoutes() {
  return useRoutes([
    ...features.flatMap((f) => f.publicPages ?? []),
    ...features.flatMap((f) => f.projectRedirects ?? []).map(({ from, to }) => ({
      path: 'projects/:id/' + from,
      element: <ProjectRedirect to={to} />,
    })),
    {
      element: <Shell />,
      children: [
        { index: true, element: <Navigate to={afterLogin()} replace /> },
        {
          path: 'projects/:id',
          element: <ProjectLayout />,
          children: features
            .flatMap((f) => f.projectPages ?? [])
            .map((tab) => ({
              ...(tab.path ? { path: tab.path } : { index: true as const }),
              element: (
                <ProjectPage permission={tab.permission} available={tab.available}>{tab.element}</ProjectPage>
              ),
            })),
        },
        ...features.flatMap((f) => f.pages ?? []),
        { path: '*', element: <NotFound /> },
      ],
    },
  ]);
}
