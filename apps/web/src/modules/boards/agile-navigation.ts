import {useNavigate} from 'react-router-dom';
import {useText} from '../../i18n';
import {useKeyboardCommand} from '../keyboard/commands';

export function useAgileNavigation(backlog?: string, board?: string, reports?: string) {
  const {t} = useText();
  const navigate = useNavigate();
  const command = (id: string, keys: string, label: 'backlogView' | 'boardView' | 'reports', to?: string) => to ? {
    id, keys, label: t(`keyboard.catalog.${label}`), group: 'navigation' as const, run: () => {void navigate(to);},
  } : undefined;
  useKeyboardCommand(command('agile-backlog', '1', 'backlogView', backlog));
  useKeyboardCommand(command('agile-board', '2', 'boardView', board));
  useKeyboardCommand(command('agile-reports', '3', 'reports', reports));
}
