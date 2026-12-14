import type { Dictionary } from '../../i18n';
import { compositionMessages } from './composition-messages';
import { backlogMessages } from './backlog-messages';
import { boardMessages } from './board-messages';
import { versionMessages } from './version-messages';

import {presentationMessages} from './presentation-messages';
import {cardPresentationMessages} from './card-presentation-messages';

const messages = {
  ...presentationMessages,
  ...boardMessages,
  ...cardPresentationMessages,
  ...compositionMessages,
  ...backlogMessages,
  ...versionMessages,
  tab: ['Доски', 'Boards'],
  board: ['Доска', 'Board'],
  'wallboard.enter': ['На весь экран', 'Full screen'],
  'wallboard.exit': ['Выйти из полноэкранного режима', 'Exit full screen'],
  'wallboard.error': [
    'Не удалось включить или выключить полноэкранный режим. Проверьте настройки браузера.',
    'Could not enter or exit full screen. Check your browser settings.',
  ],
  columnAge: [
    'В колонке: {count, plural, one {# день} few {# дня} many {# дней} other {# дня}}',
    'In column: {count, plural, one {# day} other {# days}}',
  ],
  chooseBoard: ['Выбрать доску', 'Select board'],
  createBoard: ['Создать доску', 'Create board'],
  boardType: ['Тип доски', 'Board type'],
  noBoards: ['В проекте пока нет досок.', 'There are no boards in this project yet.'],
  storyPoints: ['Баллы сложности', 'Story points'],
  rank: ['Порядок на доске', 'Board rank'],
  sprint: ['Спринт', 'Sprint'],
  'error.RANK_RANGE_EXHAUSTED': ['Не удалось сохранить позицию. Обновите доску и повторите перенос.', 'Could not save the position. Refresh the board and try again.'],
} satisfies Dictionary;

declare module '../../i18n' {
  interface MessageNamespaces {
    boards: typeof messages;
  }
}
export default messages;
