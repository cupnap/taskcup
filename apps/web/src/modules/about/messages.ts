import type {Dictionary} from '../../i18n';

const messages = {
  title:['О системе','About'],
  version:['Версия','Version'],
  release:['Taskcup {version}','Taskcup {version}'],
  development:['dev','dev'],
  released:['Дата выпуска','Release date'],
  changes:['Что изменилось в этой версии','What changed in this version'],
  system:['Состояние системы','System status'],
  servers:['Серверы','Servers'],
  database:['База данных','Database'],
  databaseUpdated:['Последнее обновление базы','Last database update'],
  'action.about.view':['Просмотр версии Taskcup','View the Taskcup version'],
  'action.about.system':['Просмотр версий и состояния серверов','View server versions and status'],
} satisfies Dictionary;

export default messages;

declare module '../../i18n' {
  interface MessageNamespaces { about: typeof messages }
}
