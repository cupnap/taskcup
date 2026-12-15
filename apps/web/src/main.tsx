import { createRoot } from 'react-dom/client';
import { BrowserRouter, matchPath, useLocation } from 'react-router-dom';
import { SessionProvider } from './session';
import { AppRoutes } from './routes';
import {SitePresentation} from './modules/admin-settings/presentation';
import {NavigationStateProvider} from './modules/views/navigation-state';
import { features } from './registry';
import {acceptLocalizedNumbers} from './ui/number-input';
import {DemoGate} from './modules/demo/Demo';
import '@fontsource-variable/noto-sans-arabic';
import './style.css';

const setupLocation = new URL(window.location.href);
const setupCode = /^\/setup\/?$/i.test(setupLocation.pathname)
  ? new URLSearchParams(setupLocation.hash.slice(1)).get('code') ?? undefined : undefined;
if (setupCode !== undefined) {
  setupLocation.hash = '';
  window.history.replaceState(window.history.state, '', setupLocation);
}

acceptLocalizedNumbers(document);
function renderSessionError(code: string, retry: () => void) {
  return features.map(feature=>feature.sessionError?.(code,retry)).find(Boolean);
}

function Application() {
  const {pathname} = useLocation();
  const sessionIndependent = features.some(feature => feature.publicPages?.some(
    page => page.sessionIndependent && matchPath(page.path,pathname),
  ));
  return <SessionProvider sessionIndependent={sessionIndependent} renderError={renderSessionError} setupCode={setupCode}>
    <NavigationStateProvider><AppRoutes /></NavigationStateProvider>
  </SessionProvider>;
}

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <BrowserRouter>
      <DemoGate>
        <SitePresentation>
          <Application/>
        </SitePresentation>
      </DemoGate>
    </BrowserRouter>,
  );
