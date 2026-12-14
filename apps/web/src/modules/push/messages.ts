import type {Dictionary} from '../../i18n';

const messages = {
  adminTitle: ['Доставка push-уведомлений', 'Push delivery'],
  'action.push.admin': ['Управлять настройками доставки push-уведомлений', 'Manage push delivery settings'],
  ttl: ['Срок хранения у провайдера, часы', 'Provider retention, in hours'],
  ttlHint: ['По истечении этого времени провайдер может удалить недоставленное уведомление.', 'The provider can discard an undelivered notification after this time.'],
  maxAge: ['Предельный возраст события, часы', 'Maximum event age, in hours'],
  maxAgeHint: ['Должен быть не меньше срока хранения. Более старые события остаются в ленте уведомлений.', 'Must be at least as long as provider retention. Older events remain in the notification feed.'],
  hosts: ['Дополнительные хосты провайдеров', 'Additional provider hosts'],
  hostsHint: ['По одному полному доменному имени на строку. Chrome, Firefox, Safari и Edge поддерживаются по умолчанию.', 'Enter one fully qualified domain name per line. Chrome, Firefox, Safari and Edge are supported by default.'],
  invalid: ['Укажите допустимые домены и сроки от одной минуты до семи дней. Предельный возраст не может быть меньше срока хранения.', 'Enter valid hostnames and durations between one minute and seven days. Maximum age must be at least as long as provider retention.'],
} as const satisfies Dictionary;

declare module '../../i18n' {
  interface MessageNamespaces {push:typeof messages}
}
export default messages;
