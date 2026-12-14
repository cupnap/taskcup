import type {Dictionary} from '../../i18n';

const messages = {
  create: ['Добавить задачу строкой', 'Add issue inline'],
  placeholder: ['Название задачи', 'Issue summary'],
  details: ['Все поля', 'All fields'],
  defaultType: ['Тип по умолчанию', 'Default issue type'],
  created: ['Создана задача {key}', 'Created issue {key}'],
  outsideBoard: ['Задача {key} создана и скрыта фильтром доски', 'Issue {key} was created and is hidden by the board filter'],
  group: ['Группировка', 'Group by'],
  flat: ['Без группировки', 'No grouping'],
  epic: ['Эпик', 'Epic'],
  noEpic: ['Без эпика', 'No epic'],
  component: ['Компонент', 'Component'],
  version: ['Версия исправления', 'Fix version'],
  affectedVersion: ['Затронутая версия', 'Affected version'],
  noSprint: ['Без спринта', 'No sprint'],
  noLabels: ['Без меток', 'No labels'],
  noParent: ['Без родителя', 'No parent'],
  noComponent: ['Без компонентов', 'No components'],
  noVersion: ['Без версии исправления', 'No fix version'],
  noAffectedVersion: ['Без затронутой версии', 'No affected version'],
  hierarchy: ['Иерархия', 'Hierarchy'],
  children: ['Дочерние задачи {key}', 'Child issues of {key}'],
  rank: ['Порядок задач', 'Rank order'],
  rankActions: ['Порядок задачи {key}', 'Rank options for {key}'],
  moveEarlier: ['Выше {key}', 'Move {key} up'],
  moveLater: ['Ниже {key}', 'Move {key} down'],
  edit: ['Изменить «{field}» в {key}', 'Edit {field} in {key}'],
  editTitle: ['Название', 'Summary'],
  chooseStatus: ['Выберите статус', 'Choose a status'],
  editUnavailable: ['Это поле нельзя изменить в текущей задаче.', 'This field cannot be edited on this issue.'],
  'error.ISSUE_RANK_STALE': ['Порядок задачи изменился. Повторите перемещение после обновления списка.', 'The issue rank changed. Try moving it again after the list refreshes.'],
  'error.LIST_GROUPING_STALE': ['Группировка изменилась в другой вкладке. Выберите значение снова.', 'The grouping changed in another tab. Select a value again.'],
  openIssue: ['Открыть задачу', 'Open issue'],
} satisfies Dictionary;

declare module '../../i18n' {
  interface MessageNamespaces {'views-list': typeof messages}
}
export default messages;
