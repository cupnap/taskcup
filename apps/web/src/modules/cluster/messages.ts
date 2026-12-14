import type { Dictionary } from '../../i18n';

const messages = {
  title:['Кластер','Cluster'],
  nodes:['Узлы приложения','Application nodes'],
  diagnostics:['Показатели по узлам','Diagnostics by node'],
  jobs:['Фоновые задачи по узлам','Background jobs by node'],
  nodeId:['Идентификатор узла','Node ID'],
  releaseTag:['Версия {version}','Release {version}'],
  development:['разработки','development'],
  started:['Запуск','Started'],
  heartbeat:['Последний сигнал','Last heartbeat'],
  refresh:['Обновить','Refresh'],
  sampled:['Обновлено {at}','Updated {at}'],
  readyCount:['Готовность узлов','Node readiness'],
  fraction:['{ready} из {total}','{ready} of {total}'],
  database:['База данных','Database'],
  databaseVersion:['PostgreSQL {version}','PostgreSQL {version}'],
  writable:['Чтение и запись','Read and write'],
  readOnly:['Только чтение','Read-only'],
  'state.ready':['Готов к работе','Ready'],
  'state.degraded':['Работает с ограничениями','Degraded'],
  'state.draining':['Завершает работу','Draining'],
  'state.stopped':['Остановлен','Stopped'],
  'state.unreachable':['Нет связи','Unreachable'],
  inFlight:['Активные запросы','Active requests'],
  databaseLatency:['Задержка до БД','Database latency'],
  poolWaiting:['Ожидают {count}','{count} waiting'],
  jobCount:['Фоновые задачи ({count})','Background jobs ({count})'],
  leads:['Ведёт','Leads'],
  leader:['Лидер','Leader'],
  standby:['Резерв','Standby'],
  lastKnown:['Последние полученные показатели','Last reported metrics'],
  noDiagnostics:['Показатели ещё не получены.','Waiting for the node to report diagnostics.'],
  remove:['Убрать узел','Remove node'],
  removeTitle:['Убрать узел из списка?','Remove node from the list?'],
  removePrompt:['Из списка исчезнет запись об этом узле. Если узел снова отправит сигнал, он появится в списке.','This removes the node record. It will reappear if the node sends another heartbeat.'],
  removeActive:['Узел снова отправляет сигналы. Обновите список узлов.','The node is sending heartbeats again. Refresh the node list.'],
  removeMissing:['Запись об узле уже убрана. Обновите список узлов.','The node record has already been removed. Refresh the node list.'],
  removed:['Узел убран из списка','Node removed from the list'],
  empty:['Нет данных об узлах','No node data'],
  emptyHint:['Обновите экран после запуска узлов Taskcup.','Refresh after starting the Taskcup nodes.'],
  'action.cluster.view':['Просмотр состояния кластера','View cluster status'],
  'action.cluster.manage':['Управление узлами кластера','Manage cluster nodes'],
} satisfies Dictionary;

export default messages;

declare module '../../i18n' {
  interface MessageNamespaces { cluster: typeof messages }
}
