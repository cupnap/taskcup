import type {Dictionary} from '../../i18n';
import {activityMessages} from './activity-messages';
import {scheduleMessages} from './schedule-messages';

const messages = {
  ...activityMessages,
  ...scheduleMessages,
  work: ['Ваша работа', 'Your work'],
  assigned: ['Назначено мне', 'Assigned to me'],
  worked: ['Моё участие', 'Worked on'],
  viewed: ['Просмотренные задачи', 'Viewed work items'],
  starred: ['Избранное', 'Starred'],
  recent: ['Недавние', 'Recent'],
  recentPlaces: ['Недавние разделы', 'Recently visited'],
  recentIssues: ['Недавние задачи', 'Recent work items'],
  lastViewed: ['Последний просмотр', 'Last viewed'],
  boards: ['Доски', 'Boards'],
  emptyAssigned: ['У вас нет незавершённых назначенных задач.', 'You have no open assigned work items.'],
  emptyWorked: ['Здесь появятся задачи, которые вы создали, изменили или прокомментировали.', 'Work items you create, edit or comment on will appear here.'],
  emptyViewed: ['Откройте задачу, чтобы она появилась в списке просмотренных.', 'Open a work item to add it to this list.'],
  emptyStarred: ['Отметьте звёздочкой проект, доску, фильтр или дашборд, чтобы вернуться к нему отсюда.', 'Star a project, board, filter or dashboard to find it here.'],
  emptyRecent: ['Откройте проект, доску, фильтр или дашборд, чтобы он появился в недавних.', 'Open a project, board, filter or dashboard to add it to your recent list.'],
  emptyBoards: ['Здесь появятся доски, к которым у вас есть доступ.', 'Boards you can access will appear here.'],
  star: ['Добавить в избранное', 'Add to starred'],
  unstar: ['Убрать из избранного', 'Remove from starred'],
  customizeSidebar: ['Настроить боковое меню', 'Customize sidebar'],
  sectionUp: ['Переместить раздел «{name}» вверх', 'Move {name} up'],
  sectionDown: ['Переместить раздел «{name}» вниз', 'Move {name} down'],
  project: ['Проект', 'Project'],
  board: ['Доска', 'Board'],
  dashboard: ['Дашборд', 'Dashboard'],
  filter: ['Фильтр', 'Filter'],
  plan: ['План', 'Plan'],
  'action.views.personal.read': ['Просматривать личную навигацию', 'View personal navigation'],
  'action.views.personal.write': ['Настраивать личную навигацию', 'Manage personal navigation'],
} satisfies Dictionary;

export default messages;
declare module '../../i18n' {
  interface MessageNamespaces {views: typeof messages}
}
