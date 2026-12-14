import type { Dictionary } from '../../i18n';

export const versionMessages = {
  'error.KANBAN_RELEASE_INITIATOR_REQUIRED': ['Повторите выпуск от имени пользователя, который его запустил. В фильтре используются его права доступа.', 'Ask the user who started the release to retry it. The filter uses their access permissions.'],
  'versions.title': ['Версии', 'Versions'],
  'versions.all': ['Все задачи', 'All issues'],
  'versions.none': ['Без версии', 'No version'],
  'versions.empty': ['Созданные версии появятся здесь.', 'New versions will appear here.'],
  'versions.openReleases': ['Перейти к релизам', 'Go to releases'],
  'versions.create': ['Создать версию', 'Create version'],
  'versions.assign': ['Назначить версию', 'Assign version'],
  'versions.assigned': ['Версии задач обновлены', 'Issue versions updated'],
  'versions.version': ['Версия', 'Version'],
  'versions.choose': ['Выберите версию', 'Choose a version'],
  'versions.name': ['Название', 'Name'],
  'versions.description': ['Описание', 'Description'],
  'versions.date': ['Дата выпуска', 'Release date'],
  'versions.release': ['Выпустить версию', 'Release version'],
  'versions.released': ['Выпущена', 'Released'],
  'versions.releaseHelp': [
    'Доступные задачи из последней колонки получат новую выпущенную версию. Уже выпущенные и архивные версии сохранятся.',
    'Visible issues in the last column will get the new released version. Released and archived versions will be kept.',
  ],
  'versions.shipped': ['Версия выпущена', 'Version released'],
  'versions.progress': ['Готово {done} из {total}', '{done} of {total} complete'],
  'error.KANBAN_NO_RELEASE_ISSUES': ['В последней колонке нет задач, готовых к выпуску.', 'The final column has no issues ready to release.'],
  'error.KANBAN_BOARD_REQUIRED': ['Выпуск с доски доступен для канбан-досок.', 'Releasing from a board is available on Kanban boards.'],
} satisfies Dictionary;
