import type { Dictionary } from '../../i18n';

const colors = {
  'color.172b4d': ['Тёмно-синий', 'Dark blue'], 'color.0747a6': ['Синий', 'Blue'], 'color.008da6': ['Бирюзовый', 'Teal'],
  'color.006644': ['Зелёный', 'Green'], 'color.ff991f': ['Оранжевый', 'Orange'], 'color.bf2600': ['Красный', 'Red'],
  'color.403294': ['Фиолетовый', 'Purple'], 'color.97a0af': ['Серый', 'Gray'], 'color.4c9aff': ['Голубой', 'Light blue'],
  'color.00b8d9': ['Светло-бирюзовый', 'Light teal'], 'color.36b37e': ['Светло-зелёный', 'Light green'],
  'color.ffc400': ['Жёлтый', 'Yellow'], 'color.ff5630': ['Светло-красный', 'Light red'], 'color.6554c0': ['Светло-фиолетовый', 'Light purple'],
  'color.ffffff': ['Белый', 'White'], 'color.b3d4ff': ['Бледно-синий', 'Subtle blue'], 'color.b3f5ff': ['Бледно-бирюзовый', 'Subtle teal'],
  'color.abf5d1': ['Бледно-зелёный', 'Subtle green'], 'color.fff0b3': ['Бледно-жёлтый', 'Subtle yellow'],
  'color.ffbdad': ['Бледно-красный', 'Subtle red'], 'color.eae6ff': ['Бледно-фиолетовый', 'Subtle purple'],
  'color.dfe1e6': ['Бледно-серый', 'Subtle gray'],
} as const satisfies Dictionary;

const blocks = {
  'block.paragraph': ['Обычный текст', 'Normal text'],
  'block.heading1': ['Заголовок 1', 'Heading 1'], 'block.heading2': ['Заголовок 2', 'Heading 2'],
  'block.heading3': ['Заголовок 3', 'Heading 3'], 'block.heading4': ['Заголовок 4', 'Heading 4'],
  'block.heading5': ['Заголовок 5', 'Heading 5'], 'block.heading6': ['Заголовок 6', 'Heading 6'],
  'block.bulletList': ['Маркированный список', 'Bulleted list'], 'block.orderedList': ['Нумерованный список', 'Numbered list'],
  'block.taskList': ['Чеклист', 'Action item'], 'block.template': ['Чеклист из шаблона', 'Checklist from template'],
  'block.blockquote': ['Цитата', 'Quote'], 'block.codeBlock': ['Блок кода', 'Code snippet'],
  'block.panelInfo': ['Панель «Информация»', 'Info panel'], 'block.panelNote': ['Панель «Заметка»', 'Note panel'],
  'block.panelWarning': ['Панель «Внимание»', 'Warning panel'], 'block.panelSuccess': ['Панель «Успех»', 'Success panel'],
  'block.panelError': ['Панель «Ошибка»', 'Error panel'], 'block.expand': ['Раскрывающийся блок', 'Expand'],
  'block.rule': ['Разделитель', 'Divider'], 'block.table': ['Таблица', 'Table'], 'block.date': ['Дата', 'Date'],
  'block.status': ['Статус', 'Status'], 'block.emoji': ['Эмодзи', 'Emoji'], 'block.mention': ['Упоминание', 'Mention'],
  'block.media': ['Картинка или файл', 'Image or file'], 'block.wiki': ['Вставить разметку', 'Insert markup'],
  'block.link': ['Ссылка', 'Link'],
  'hint.paragraph': ['Простой абзац', 'Plain paragraph'], 'hint.heading': ['Заголовок раздела', 'Section heading'],
  'hint.bulletList': ['Список с маркерами', 'Simple bulleted list'], 'hint.orderedList': ['Список с номерами', 'List with numbering'],
  'hint.taskList': ['Пункты, которые можно отметить', 'Items you can tick off'],
  'hint.template': ['Готовый набор пунктов проекта', 'A project list of items'], 'hint.blockquote': ['Выделенная цитата', 'Quoted text'],
  'hint.codeBlock': ['Код с подсветкой синтаксиса', 'Code with syntax highlighting'], 'hint.panel': ['Цветная выноска', 'Coloured callout'],
  'hint.expand': ['Сворачиваемый раздел', 'Collapsible section'], 'hint.rule': ['Горизонтальная линия', 'Horizontal line'],
  'hint.table': ['Таблица 3 × 3 со строкой заголовка', '3 × 3 table with a header row'],
  'hint.date': ['Дата в тексте', 'Inline date'], 'hint.status': ['Цветная метка статуса', 'Colour-coded status label'],
  'hint.emoji': ['Выбор эмодзи', 'Pick an emoji'], 'hint.mention': ['Упомянуть участника', 'Mention a teammate'],
  'hint.media': ['Загрузить вложением', 'Upload as an attachment'], 'hint.wiki': ['Вставить Markdown или wiki-разметку Jira', 'Insert Markdown or Jira wiki markup'],
  'hint.link': ['Ссылка на страницу', 'Link to a page'],
} as const satisfies Dictionary;

const toolbar = {
  toolbar: ['Форматирование', 'Formatting'], textStyle: ['Стиль текста', 'Text styles'],
  bold: ['Жирный', 'Bold'], italic: ['Курсив', 'Italic'], underline: ['Подчёркнутый', 'Underline'],
  strike: ['Зачёркнутый', 'Strikethrough'], code: ['Код', 'Code'], subscript: ['Подстрочный', 'Subscript'],
  superscript: ['Надстрочный', 'Superscript'], clearFormatting: ['Очистить форматирование', 'Clear formatting'],
  moreFormatting: ['Другое форматирование', 'More formatting'], textColor: ['Цвет текста', 'Text color'],
  highlight: ['Выделение', 'Highlight'], removeColor: ['Без цвета', 'No color'], insert: ['Вставить', 'Insert'],
  more: ['Ещё', 'More'], undo: ['Отменить', 'Undo'], redo: ['Повторить', 'Redo'],
  emptyMenu: ['Ничего не найдено', 'Nothing found'], slashHint: ['Введите / для вставки блоков', 'Type / to insert elements'],
  placeholder: ['Введите текст, / для вставки, @ для упоминания', 'Type /, or @ to mention someone'],
  commentPlaceholder: ['Добавьте комментарий…', 'Add a comment…'],
  blocksList: ['Элементы для вставки', 'Elements to insert'], emojiList: ['Эмодзи', 'Emoji'],
  shortcut: ['{label} ({keys})', '{label} ({keys})'],
} as const satisfies Dictionary;

const contextual = {
  table: ['Таблица', 'Table'], rowBefore: ['Строка выше', 'Insert row above'], rowAfter: ['Строка ниже', 'Insert row below'],
  columnBefore: ['Столбец слева', 'Insert column left'], columnAfter: ['Столбец справа', 'Insert column right'],
  deleteRow: ['Удалить строку', 'Delete row'], deleteColumn: ['Удалить столбец', 'Delete column'],
  mergeCells: ['Объединить ячейки', 'Merge cells'], splitCell: ['Разбить ячейку', 'Split cell'],
  headerRow: ['Строка заголовка', 'Header row'], headerColumn: ['Столбец заголовка', 'Header column'],
  cellColor: ['Цвет ячейки', 'Cell background'], deleteTable: ['Удалить таблицу', 'Delete table'],
  panelType: ['Тип панели', 'Panel type'], removePanel: ['Убрать панель', 'Remove panel'],
  language: ['Язык', 'Language'], removeBlock: ['Удалить блок', 'Remove block'],
  mediaWidth: ['Ширина', 'Width'], mediaRemove: ['Удалить из текста', 'Remove from text'],
  resizeMedia: ['Изменить ширину картинки', 'Resize image'], mediaWidthValue: ['{value} %', '{value}%'], mediaWidthLabel: ['Ширина {value} %', 'Width {value}%'],
  expandTitle: ['Заголовок блока', 'Expand title'], expandPlaceholder: ['Нажмите, чтобы добавить заголовок', 'Give this expand a title…'],
  expandToggle: ['Свернуть или развернуть', 'Collapse or expand'], removeExpand: ['Убрать раскрывающийся блок', 'Remove expand'],
  'lang.plaintext': ['Обычный текст', 'Plain text'],
} as const satisfies Dictionary;

const dialogs = {
  linkUrl: ['Адрес ссылки', 'Paste or type a link'], linkText: ['Текст для отображения', 'Text to display'],
  linkApply: ['Вставить', 'Insert'], linkRemove: ['Убрать ссылку', 'Remove link'], linkOpen: ['Открыть ссылку', 'Open link'],
  linkInvalid: ['Укажите адрес, начинающийся с http://, https:// или mailto:', 'Enter an address starting with http://, https:// or mailto:'],
  statusText: ['Текст статуса', 'Status text'], statusColor: ['Цвет статуса', 'Status color'], statusApply: ['Готово', 'Done'],
  statusDefault: ['Статус', 'Status'], statusRemove: ['Удалить статус', 'Remove status'],
  'status.neutral': ['Серый', 'Neutral'], 'status.purple': ['Фиолетовый', 'Purple'], 'status.blue': ['Синий', 'Blue'],
  'status.red': ['Красный', 'Red'], 'status.yellow': ['Жёлтый', 'Yellow'], 'status.green': ['Зелёный', 'Green'],
  dateValue: ['Дата', 'Date'], dateApply: ['Готово', 'Done'], dateRemove: ['Удалить дату', 'Remove date'],
  emojiSearch: ['Поиск эмодзи', 'Search emoji'], emojiEmpty: ['Эмодзи не найдены', 'No emoji found'],
  wikiTitle: ['Вставить разметку', 'Insert markup'], wikiLabel: ['Markdown или wiki-разметка Jira', 'Markdown or Jira wiki markup'],
  wikiHint: ['Вставится в текущую позицию курсора.', 'The fragment will be inserted at the cursor.'],
  markupInvalid: ['Разметка превышает ограничения документа.', 'The markup exceeds the document limits.'],
  markupBlocked: ['Этот фрагмент не помещается в текущий блок. Выберите другое место для вставки.', 'This fragment does not fit in the current block. Choose another position.'],
  wikiApply: ['Вставить', 'Insert'], templatesTitle: ['Чеклист из шаблона', 'Checklist from template'],
  templatesEmpty: ['В проекте ещё нет шаблонов чеклистов. Их добавляют в настройках проекта.', 'This project has no checklist templates yet. Add them in project settings.'],
  templateItems: [
    '{count, plural, one {# пункт} few {# пункта} many {# пунктов} other {# пункта}}',
    '{count, plural, one {# item} other {# items}}',
  ],
  close: ['Закрыть', 'Close'], cancel: ['Отмена', 'Cancel'],
} as const satisfies Dictionary;

const media = {
  loading: ['Загрузка редактора…', 'Loading editor…'],
  retrySettings: ['Повторить загрузку редактора', 'Retry loading editor'],
  uploading: ['Загрузка «{name}»…', 'Uploading “{name}”…'],
  uploadFailed: ['Не удалось загрузить «{name}».', 'Could not upload “{name}”.'],
  uploadUnavailable: ['Файлы можно вставить после создания задачи.', 'You can add files once the issue is created.'],
  uploadForbidden: ['У вас нет права добавлять вложения в эту задачу.', 'You don’t have permission to add attachments to this issue.'],
  mediaUnavailable: ['Вложение недоступно', 'Attachment unavailable'], openFile: ['Открыть файл «{name}»', 'Open file “{name}”'],
  copyCode: ['Копировать', 'Copy'], copied: ['Скопировано', 'Copied'], codeOf: ['Код: {language}', 'Code: {language}'],
  tableRegion: ['Таблица, прокручивается по горизонтали', 'Table, scrolls horizontally'],
  checklistItem: ['Отметить пункт «{text}»', 'Mark “{text}” as done'], checklistEmpty: ['пустой пункт', 'empty item'],
  checklistFailed: ['Не удалось изменить пункт чеклиста.', 'Could not update the checklist item.'],
  expandUntitled: ['Подробнее', 'Click to expand'],
} as const satisfies Dictionary;

const drafts = {
  draftFound: ['Есть несохранённый черновик от {time}.', 'You have an unsaved draft from {time}.'],
  draftRestore: ['Восстановить', 'Restore'], draftDiscard: ['Отбросить', 'Discard'],
  draftSaved: ['Черновик сохранён на этом устройстве', 'Draft saved on this device'],
  discardTitle: ['Отменить изменения?', 'Discard changes?'],
  discardText: ['Несохранённый текст будет удалён.', 'Your unsaved text will be lost.'],
  discardConfirm: ['Отменить изменения', 'Discard'], discardKeep: ['Продолжить редактирование', 'Keep editing'],
  invalid: ['Документ не удалось сохранить: проверьте форматирование.', 'The document could not be saved: check its formatting.'],
  limitBytes: ['Текст слишком большой для сохранения: {size} КБ из {limit} КБ. Сократите его или вынесите часть в комментарий.',
    'The text is too large to save: {size} KB of {limit} KB. Shorten it or move part of it to a comment.'],
  limitText: ['Слишком много текста: {size} из {limit} символов. Сократите текст, чтобы сохранить.',
    'Too much text: {size} of {limit} characters. Shorten the text to save it.'],
  limitTable: ['Таблица слишком большая: не больше {columns} столбцов и {cells} ячеек с учётом объединённых. Уменьшите таблицу, чтобы сохранить.',
    'The table is too large: up to {columns} columns and {cells} cells including merged ones. Make it smaller to save.'],
  limitNodes: ['Слишком много элементов форматирования. Упростите текст, чтобы сохранить.', 'Too many formatted elements. Simplify the text to save it.'],
  limitDepth: ['Слишком глубокая вложенность списков и блоков. Уменьшите вложенность, чтобы сохранить.', 'Lists and blocks are nested too deeply. Reduce the nesting to save.'],
} as const satisfies Dictionary;

const messages = {
  ...Object.fromEntries(Object.entries({...colors, ...blocks, ...toolbar, ...contextual, ...dialogs, ...media, ...drafts})
    .map(([key, value]) => ['editor.' + key, value])),
} as unknown as Prefixed<typeof colors & typeof blocks & typeof toolbar & typeof contextual & typeof dialogs & typeof media & typeof drafts>;

type Prefixed<T> = {[K in keyof T as `editor.${K & string}`]: T[K]};
export default messages;
