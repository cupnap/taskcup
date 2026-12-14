import type { Dictionary } from '../../i18n';
const messages = {
  navigation: ['Обзор интеграций', 'Integrations overview'],
  title: ['Интеграции', 'Integrations'],
  lead: [
    'Состояние подключений Taskcup к внешним системам. Ошибки считаются за последние 24 часа.',
    'How Taskcup is connected to other systems. Failures cover the last 24 hours.',
  ],
  since: ['Ошибки с {date}', 'Failures since {date}'],
  'state.configured': ['Настроено', 'Configured'],
  'state.failing': ['Ошибки за сутки: {count}', 'Failures in 24 hours: {count}'],
  'state.unconfigured': ['Не настроено', 'Not configured'],
  open: ['Открыть раздел', 'Open section'],
  configure: ['Настроить', 'Set up'],
  errors: ['Ошибки за сутки', 'Failures in 24 hours'],
  'tokens.title': ['API-токены и сервисные учётки', 'API tokens and service accounts'],
  'tokens.tokens': ['Действующие токены', 'Active tokens'],
  'tokens.accounts': ['Сервисные учётки', 'Service accounts'],
  'tokens.empty': [
    'Создайте сервисную учётку и выпустите для неё токен, чтобы внешние системы работали с API.',
    'Create a service account and issue a token so other systems can use the API.',
  ],
  'webhooks.title': ['Вебхуки', 'Webhooks'],
  'webhooks.webhooks': ['Вебхуки системы', 'System webhooks'],
  'webhooks.empty': [
    'Добавьте вебхук, чтобы отправлять события задач во внешние сервисы.',
    'Add a webhook to send issue events to other services.',
  ],
  'mail.title': ['Почта', 'Mail'],
  'mail.outgoing': ['Исходящая почта', 'Outgoing mail'],
  'mail.outgoingOn': ['Настроена', 'Configured'],
  'mail.outgoingOff': ['Не настроена', 'Not configured'],
  'mail.handlers': ['Обработчики входящей почты', 'Incoming mail handlers'],
  'mail.empty': [
    'Укажите SMTP-сервер, чтобы участники получали уведомления по почте.',
    'Set up an SMTP server so people receive notifications by email.',
  ],
  'git.title': ['Git', 'Git'],
  'git.connections': ['Подключения', 'Connections'],
  'git.repositories': ['Репозитории, связанные с проектами', 'Repositories linked to projects'],
  'git.empty': [
    'Подключите GitLab, Bitbucket или GitHub, чтобы видеть коммиты и запросы на слияние в задачах.',
    'Connect GitLab, Bitbucket or GitHub to see commits and merge requests on issues.',
  ],
  'plugins.title': ['Плагины', 'Plugins'],
  'plugins.installed': ['Установлено', 'Installed'],
  'plugins.enabled': ['Включено', 'Enabled'],
  'plugins.empty': [
    'Установите плагин, чтобы добавить в задачи и проекты новые панели и действия.',
    'Install a plugin to add panels and actions to issues and projects.',
  ],
  'chat.title': ['Slack и Microsoft Teams', 'Slack and Microsoft Teams'],
  'chat.apps': ['Подключённые приложения', 'Connected apps'],
  'chat.channels': ['Каналы проектов', 'Project channels'],
  'chat.empty': [
    'Подключите приложение Slack или бота Microsoft Teams, чтобы получать уведомления и работать с задачами в чатах.',
    'Connect a Slack app or a Microsoft Teams bot to receive notifications and work with issues in chats.',
  ],
  'mcp.title': ['MCP-сервер', 'MCP server'],
  'mcp.groups': ['Включённые группы инструментов', 'Enabled tool groups'],
  'mcp.sessions': ['Активные сеансы клиентов', 'Active client sessions'],
  'mcp.empty': [
    'Включите группы инструментов, чтобы ИИ-клиенты могли работать с задачами по протоколу MCP.',
    'Enable tool groups so AI clients can work with issues over MCP.',
  ],
  development: ['Разработка', 'Development'],
  developmentLead: [
    'Репозитории Git, связанные с проектом. Коммиты, ветки и запросы на слияние с ключом задачи появляются в её карточке.',
    'Git repositories linked to this project. Commits, branches and merge requests that mention an issue key appear on the issue.',
  ],
  repository: ['Репозиторий', 'Repository'],
  connection: ['Подключение', 'Connection'],
  noRepositories: ['С проектом не связан ни один репозиторий', 'No repositories are linked to this project'],
  linkRepositories: [
    'Свяжите репозиторий с проектом в разделе «Git» администрирования.',
    'Link a repository to this project in Git administration.',
  ],
  askRepositories: [
    'Попросите администратора Taskcup связать репозиторий с проектом.',
    'Ask a Taskcup administrator to link a repository to this project.',
  ],
  openGit: ['Перейти к настройке Git', 'Open Git settings'],
  projectPlugins: ['Плагины проекта', 'Project plugins'],
  pluginsLead: [
    'Включённые плагины, которые действуют в этом проекте: установленные для всей системы и только для проекта.',
    'Enabled plugins that apply to this project, installed system-wide or for this project only.',
  ],
  plugin: ['Плагин', 'Plugin'],
  version: ['Версия', 'Version'],
  scope: ['Где действует', 'Applies to'],
  'scope.site': ['Вся система', 'Whole system'],
  'scope.project': ['Этот проект', 'This project'],
  modules: ['Модули', 'Modules'],
  noPlugins: ['В проекте не действует ни один плагин', 'No plugins apply to this project'],
  installPlugins: [
    'Установите плагин для проекта в разделе «Плагины» администрирования.',
    'Install a plugin for this project in plugin administration.',
  ],
  askPlugins: [
    'Попросите администратора проекта установить нужный плагин.',
    'Ask a project administrator to install the plugin you need.',
  ],
  openPlugins: ['Перейти к плагинам', 'Open plugins'],
} satisfies Dictionary;
declare module '../../i18n' {
  interface MessageNamespaces {
    'integrations-overview': typeof messages;
  }
}
export default messages;
