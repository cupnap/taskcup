import type {Dictionary} from '../../i18n';

const messages = {
  title: ['Категории', 'Categories'],
  field: ['Категория', 'Category'],
  categoryName: ['Название категории', 'Category name'],
  intro: ['Настройте цветные категории для задач проекта.', 'Manage colored categories for work in this project.'],
  create: ['Создать категорию', 'Create category'],
  edit: ['Изменить категорию «{name}»', 'Edit category “{name}”'],
  search: ['Поиск категорий', 'Search categories'],
  empty: ['Категорий пока нет', 'No categories yet'],
  emptyEdit: ['Создайте категорию, чтобы её можно было выбрать в задаче.', 'Create a category to make it available to work items.'],
  emptyRead: ['Категории появятся после настройки администратором проекта.', 'Categories will appear when a project administrator adds them.'],
  noMatches: ['Категории не найдены', 'No categories match'],
  noMatchesHint: ['Попробуйте другое название.', 'Try a different name.'],
  color: ['Цвет', 'Color'],
  palette: ['Цветовая палитра', 'Color palette'],
  issueCount: ['Задачи', 'Issues'],
  issueCountLink: ['Задачи категории «{name}»: {count}', 'Issues in category “{name}”: {count}'],
  actions: ['Действия', 'Actions'],
  uncategorized: ['Без категории', 'Uncategorized'],
  any: ['Все категории', 'All categories'],
  group: ['Группировать по категории', 'Group by category'],
  manage: ['Настроить категории', 'Manage categories'],
  remove: ['Удалить категорию «{name}»', 'Remove category “{name}”'],
  removeAction: ['Удалить категорию', 'Remove category'],
  removeHelp: ['Связанные задачи останутся в проекте. Поле «Категория» очистится по мере обработки.', 'Linked issues stay in the project. Their Category field clears as the removal progresses.'],
  retiring: ['Удаляется', 'Removing'],
  cleared: ['Категория удалена', 'Category removed'],
  removalFailed: ['Удаление приостановилось. Можно повторить с места остановки.', 'Removal paused. Retry to resume from the last completed batch.'],
  remaining: ['Осталось видимых задач: {count}', 'Visible issues remaining: {count}'],
  retry: ['Возобновить удаление', 'Resume removal'],
  dismiss: ['Скрыть сообщение', 'Dismiss message'],
  more: ['Загрузить ещё категории', 'Load more categories'],
  'action.categories.view': ['Просмотр категорий', 'View categories'],
  'action.categories.manage': ['Управление категориями', 'Manage categories'],
  'error.CATEGORY_NAME_TAKEN': ['Категория с таким названием уже есть.', 'This project already has a category with that name.'],
  'error.CATEGORY_RETIRING': ['Категория удаляется. Выберите другую.', 'This category is being removed. Choose another.'],
  'error.CATEGORY_TRANSFER_BUSY': ['Дождитесь завершения текущего удаления.', 'Wait for the current removal to finish.'],
  'error.CATEGORY_TRANSFER_NOT_FAILED': ['Возобновить можно только приостановленное удаление.', 'Only a paused removal can be resumed.'],
  'error.CATEGORY_STALE': ['Категория изменилась. Обновите страницу и попробуйте снова.', 'The category changed. Refresh the page and try again.'],
} satisfies Dictionary;
export default messages;
declare module '../../i18n' {
  interface MessageNamespaces {
    categories: typeof messages;
  }
}
