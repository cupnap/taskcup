import { useEffect, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { Project } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { projectNavigation, sidebarMenus } from '../../navigation';
import { features } from '../../registry';
import { useSession } from '../../session';
import { Icon } from '../../ui/icon';
import {useDemoMode} from '../demo/Demo';
import {demoProjectPageVisible,demoWorkspacePaths} from '../demo/navigation';
import { projectPageAvailable } from '../projects/project-configuration';
import { useKeyboardCommand, useKeyboardCommands, useKeyboardPreferences } from './commands';
import { CommandPalette, ShortcutHelp, type KeyboardDialog } from './Dialogs';

type Destination = {to: string; label: MessageKey; keys?: string};

const shortcuts: Record<string, string> = {
  '/dashboards':'g d',
  '/projects':'g p',
  '/boards':'g a',
  '/search':'g i',
};

function NavigationCommand({to, label, keys}: Destination) {
  const {t} = useText();
  const navigate = useNavigate();
  useKeyboardCommand({id:'navigate:' + to, label:t(label), group:'navigation', keys, run: () => {void navigate(to);}});
  return null;
}

function WorkspaceNavigation({project}: {project?: Project}) {
  const {user} = useSession();
  const demo = useDemoMode();
  const menus = sidebarMenus(features, user?.actions, project?.readActions ?? project?.actions);
  const items = [...menus.workspace, ...menus.administration.flatMap(({items}) => items)];
  const entries: Destination[] = items.filter(({to}) => demo ? demoWorkspacePaths.has(to) : to !== '/boards' || user?.actions?.includes('board.read'))
    .map(({to, label}) => ({to, label:to === '/search' ? 'keyboard.openIssueSearch' : label, keys:shortcuts[to]}));
  if (!demo && user && !user.anonymous) entries.push({to:'/profile', label:'keyboard.settings', keys:'g u'});
  if (project) {
    const available = features.flatMap(feature => feature.projectPages ?? []).filter(page => demoProjectPageVisible(page.path,demo) && projectPageAvailable(project,page.path));
    const pages = projectNavigation(available,user?.actions,project);
    const base = '/projects/' + encodeURIComponent(project.id);
    for (const page of [...pages.tabs, ...pages.settings]) {
      if (page.label) entries.push({to:page.path ? base + '/' + page.path : base, label:page.label});
    }
  }
  return <>{entries.map(entry => <NavigationCommand key={entry.to} {...entry} />)}</>;
}

export function WorkspaceCommands({project, children}: {
  project?: Project;
  children: (controls: {launch: ReactNode; openHelp: () => void; enabled: boolean}) => ReactNode;
}) {
  const {t} = useText();
  const {pathname} = useLocation();
  const [dialog, show] = useState<{mode: KeyboardDialog; pathname: string}>();
  useEffect(() => {
    show(current => current?.pathname === pathname ? current : undefined);
  }, [pathname]);
  const open = (mode: KeyboardDialog) => show({mode, pathname});
  const done = () => show(undefined);
  const commands = useKeyboardCommands();
  const {preferences} = useKeyboardPreferences();
  const canOperate = commands.some(entry => entry.group === 'issue' && !entry.hideInPalette);
  const canSearchAdmin = commands.some(entry => entry.id.startsWith('navigate:/admin/'));
  useKeyboardCommand({id:'show-palette', label:t('keyboard.palette'), keys:'Mod+k', group:'global',
    hideInPalette:true, run: () => open('palette')});
  useKeyboardCommand({id:'show-shortcuts', label:t('keyboard.help'), keys:'?', group:'global', run: () => open('help')});
  useKeyboardCommand(canOperate ? {id:'show-operations', label:t('keyboard.operations'), keys:'.',
    group:'global', run: () => open('operations')} : undefined);
  useKeyboardCommand(canSearchAdmin ? {id:'show-admin-search', label:t('keyboard.adminSearch'), keys:'g g',
    group:'navigation', run: () => open('adminSearch')} : undefined);

  const launch = <button className="icon-btn keyboard-launch" type="button" aria-label={t('keyboard.palette')}
    title={t('keyboard.palette')} aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K"
    onClick={event => {
      event.currentTarget.focus({preventScroll:true});
      open('palette');
    }}>
    <Icon name="bolt" />
  </button>;

  return <>
    <WorkspaceNavigation project={project} />
    {children({launch, openHelp: () => open('help'), enabled: preferences.enabled})}
    {dialog?.pathname === pathname && (dialog.mode === 'help' ? <ShortcutHelp done={done} />
      : <CommandPalette key={dialog.mode} mode={dialog.mode} done={done} />)}
  </>;
}
