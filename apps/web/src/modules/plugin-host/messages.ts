import type {Dictionary} from '../../i18n';
const messages={
  unavailable:['Плагин не ответил.','The plugin did not respond.'],
  unavailableRetry:['Загрузить ещё раз','Load again'],
  issueActions:['Действия плагинов','Plugin actions'],
  linkPreview:['Предпросмотр · {name}','Preview · {name}'],
  externalLink:['{label} · {hostname}','{label} · {hostname}'],
  globalPages:['Страницы приложений','App pages'],
  back:['Назад','Back'],
  environmentTitle:['{title} ({environment})','{title} ({environment})'],
  yes:['Да','Yes'],
  no:['Нет','No'],
  emptyTable:['Приложение пока не вернуло строки.','The app has returned no rows yet.'],
  actionDone:['Действие выполнено.','Action completed.'],
  'error.PLUGIN_UI_UNAVAILABLE':['Приложение не смогло обработать запрос.','The app could not handle the request.'],
} satisfies Dictionary;
declare module '../../i18n' {
  interface MessageNamespaces {'plugin-host':typeof messages}
}
export default messages;
