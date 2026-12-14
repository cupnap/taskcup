import type { Dictionary } from '../../i18n';

const messages = {
  'action.editor.manage': ['Настраивать текстовые поля и шаблоны чеклистов', 'Configure text fields and checklist templates'],
  textFields: ['Текстовые поля', 'Text fields'],
  textFieldsIntro: [
    'Выберите, как участники проекта пишут и читают описание задачи и комментарии.',
    'Choose how project members write and read issue descriptions and comments.',
  ],
  'field.description': ['Описание задачи', 'Issue description'],
  'field.comment': ['Комментарии', 'Comments'],
  'renderer.rich': ['Визуальный редактор', 'Visual editor'],
  'renderer.richHint': [
    'Заголовки, списки, таблицы, чеклисты, блоки кода, панели, упоминания и картинки. Markdown-сокращения и команды через «/».',
    'Headings, lists, tables, checklists, code blocks, panels, mentions and images. Markdown shortcuts and “/” commands.',
  ],
  'renderer.plain': ['Простой текст', 'Plain text'],
  'renderer.plainHint': [
    'Текст показывается ровно так, как набран: без форматирования, с сохранёнными переносами строк. Удобно для журналов и логов.',
    'Text appears exactly as typed, without formatting and with line breaks kept. Useful for logs and console output.',
  ],
  recommended: ['по умолчанию', 'default'],
  rendererWarning: [
    'При преобразовании сохранённых значений форматирование будет потеряно.',
    'Converting saved values will remove their formatting.',
  ],
  rendererConfirm: ['Подтверждаю переход на простой текст', 'Confirm switch to plain text'],
  readOnly: ['Настройки доступны только для просмотра.', 'These settings are read-only.'],
  templates: ['Шаблоны чеклистов', 'Checklist templates'],
  templatesIntro: [
    'Готовые списки пунктов для повторяющихся проверок. Шаблон вставляется в описание или комментарий задачи как чеклист.',
    'Ready-made item lists for recurring checks. A template is inserted into an issue description or comment as a checklist.',
  ],
  createTemplate: ['Создать шаблон', 'Create template'],
  editTemplate: ['Изменить шаблон', 'Edit template'],
  deleteTemplate: ['Удалить шаблон', 'Delete template'],
  edit: ['Изменить', 'Edit'],
  editNamed: ['Изменить шаблон «{name}»', 'Edit template “{name}”'],
  deleteNamed: ['Удалить шаблон «{name}»', 'Delete template “{name}”'],
  delete: ['Удалить', 'Delete'],
  deletePrompt: [
    'Удалить шаблон «{name}»? Чеклисты, уже вставленные в задачи, не изменятся.',
    'Delete “{name}”? Checklists already added to issues stay unchanged.',
  ],
  templateName: ['Название', 'Name'],
  templateItems: ['Пункты', 'Items'],
  templateItemsHint: ['Каждый пункт — с новой строки. Пустые строки пропускаются.', 'Put each item on its own line. Blank lines are skipped.'],
  itemCount: ['{count} из {max}', '{count} of {max}'],
  itemsCount: [
    '{count, plural, one {# пункт} few {# пункта} many {# пунктов} other {# пункта}}',
    '{count, plural, one {# item} other {# items}}',
  ],
  itemsRequired: ['Добавьте хотя бы один пункт.', 'Add at least one item.'],
  itemsTooMany: ['В шаблоне может быть не больше {max} пунктов.', 'A template can have up to {max} items.'],
  itemTooLong: ['Строка {line} длиннее {max} символов.', 'Line {line} is longer than {max} characters.'],
  nameRequired: ['Укажите название шаблона.', 'Enter a template name.'],
  emptyTemplates: ['Шаблонов пока нет', 'No checklist templates yet'],
  emptyTemplatesHint: [
    'Создайте шаблон для повторяющихся проверок: приёмки релиза, онбординга сотрудника, закрытия спринта.',
    'Create a template for recurring checks such as a release sign-off, employee onboarding or sprint close.',
  ],
  limitHint: [
    'Лимит шаблонов на проект: {max, number} · Лимит пунктов на шаблон: {items, number}.',
    'Template limit per project: {max, number} · Item limit per template: {items, number}.',
  ],
  'error.CHECKLIST_TEMPLATE_NAME_TAKEN': ['Шаблон с таким названием уже есть в проекте.', 'This project already has a template with this name.'],
  'error.EDITOR_CONVERSION_FORBIDDEN': [
    'Для перехода на простой текст нужен доступ ко всем задачам проекта.',
    'Switching to plain text requires access to every issue in the project.',
  ],
  'error.EDITOR_CONVERSION_PENDING': [
    'Дождитесь завершения преобразования значений поля.',
    'Wait for conversion of the field values to finish.',
  ],
  'error.CHECKLIST_TEMPLATE_LIMIT': [
    'В проекте уже 200 шаблонов. Удалите ненужные, чтобы добавить новый.',
    'The project already has 200 templates. Delete unused ones to add another.',
  ],
} satisfies Dictionary;
export default messages;

declare module '../../i18n' {
  interface MessageNamespaces { editor: typeof messages }
}
