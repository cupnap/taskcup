import type {Dictionary} from '../../i18n';

const messages={
  describeRule:['Правило из текста','Rule from text'],
  rulePrompt:['Что должно делать правило?','What should the rule do?'],
  draftRule:['Подготовить черновик','Draft rule'],
  reviewRule:['Проверить в редакторе','Review in editor'],
  ruleReady:['Подготовлено правило «{name}».','Rule “{name}” is ready.'],
  disabledOnSave:['Проверьте событие и шаги. Новое правило сохранится выключенным.','Review the trigger and steps. The new rule will be saved disabled.'],
  saveDisabled:['Сохранить выключенным','Save disabled'],
  editEvents:['Изменить события','Change events'],
  projectInsights:['Сводка проекта с ИИ','AI project summary'],
  snapshotAt:['Снимок на {date}','Snapshot as of {date}'],
  insightsPrompt:['Вопрос о задачах проекта (необязательно)','Question about the project’s work items (optional)'],
  insightsExample:['Например, сгруппируй задачи по статусам','For example, group work items by status'],
  generateInsights:['Сформировать сводку','Generate summary'],
  noChartData:['Нет видимых задач для графика.','There are no visible work items to chart.'],
  dashboardPrompt:['График из текста','Chart from text'],
  dashboardProject:['Проект для графика','Project for the chart'],
  dashboardNoProjects:['Нет проектов с доступными задачами.','There are no projects with visible work items.'],
  dashboardRequest:['Что показать на графике?','What should the chart show?'],
  draftChart:['Подготовить график','Draft chart'],
  reviewChart:['Проверить настройки графика','Review chart settings'],
  specToBacklog:['Задачи из спецификации','Work items from specification'],
  specification:['Текст спецификации','Specification text'],
  sourceSpec:['Исходная спецификация','Source specification'],
  draftBacklog:['Предложить задачи','Suggest work items'],
  reviewBacklog:['Проверьте предложенные задачи','Review suggested work items'],
  reviewBacklogHint:['Отметьте задачи для создания и при необходимости отредактируйте текст.','Select the work items to create and edit the drafts as needed.'],
  parentEpic:['Эпик «{title}»','Epic “{title}”'],
  epic:['Эпик','Epic'],
  story:['История','Story'],
  workTitle:['Заголовок','Title'],
  workDescription:['Описание','Description'],
  confirmBacklog:['Создать выбранные задачи ({count})','Create selected work items ({count})'],
  backlogCreated:['Задачи добавлены в бэклог ({count})','Work items added to backlog ({count})'],
  itemLabel:['{kind} · {title}','{kind} · {title}'],
  createdLabel:['{key} · {title}','{key} · {title}'],
  done:['Готово','Done'],
  'error.AI_BACKLOG_TYPES':['В проекте нет подходящих типов задач для эпиков или историй.','The project is missing a compatible work item type for epics or stories.'],
  'action.ai-drafts.apply':['Создание задач из черновика ИИ','Create work items from an AI draft'],
} as const satisfies Dictionary;

declare module '../../i18n' {
  interface MessageNamespaces {'ai-drafts':typeof messages}
}
export default messages;
