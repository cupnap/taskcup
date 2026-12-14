import type {Dictionary} from '../../i18n';

const messages={
  title:['Проводник GraphQL','GraphQL explorer'],
  gateway:['Шлюз GraphQL','GraphQL gateway'],
  graph:['Граф связей задач','Work relationships graph'],
  endpoint:['Интерфейс','Endpoint'],
  query:['Запрос','Query'],
  queryHint:['Ctrl или ⌘ + Enter запускает запрос.','Press Ctrl or ⌘ + Enter to run the query.'],
  advanced:['Параметры запроса','Request parameters'],
  variables:['Переменные (JSON)','Variables (JSON)'],
  operation:['Имя операции','Operation name'],
  run:['Выполнить запрос','Run query'],
  running:['Выполняется запрос…','Running query…'],
  result:['Ответ','Response'],
  received:['Ответ получен','Response received'],
  empty:['Выполните запрос, чтобы увидеть ответ.','Run a query to see the response.'],
  schema:['Схема GraphQL','GraphQL schema'],
  'error.variables':['Введите переменные как объект JSON.','Enter variables as a JSON object.'],
  'action.api-graph.read':['Чтение через GraphQL','Read through GraphQL'],
} satisfies Dictionary;
export default messages;

declare module '../../i18n' {
  interface MessageNamespaces {'api-graph':typeof messages}
}
