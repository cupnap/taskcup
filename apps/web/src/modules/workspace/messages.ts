import type { Dictionary } from '../../i18n';
const messages = {
  accountActionsFor: [
    'Действия с пользователем — {name}',
    'Actions for {name}',
  ],
  chooseRoleFor: ['Изменить роль — {name}', 'Change role for {name}'],
  brand: ['Taskcup', 'Taskcup'],
  workspace: ['Рабочее пространство', 'Workspace'],
  breadcrumbs: ['Хлебные крошки', 'Breadcrumbs'],
  navigation: ['Навигация', 'Navigation'],
  skip: ['Перейти к содержимому', 'Skip to content'],
  menu: ['Меню', 'Menu'],
  close: ['Закрыть', 'Close'],
  openMenu: ['Открыть меню', 'Open menu'],
  mainNav: ['Основное меню', 'Main navigation'],
  profile: ['Профиль', 'Profile'],
  thirdPartyNotices: ['Лицензии сторонних компонентов', 'Third-party notices'],
  logout: ['Выйти', 'Sign out'],
  yourProjects: ['Мои проекты', 'My projects'],
  allProjects: ['Все проекты', 'All projects'],
  projects: ['Проекты', 'Projects'],
  users: ['Пользователи', 'Users'],
  admin: ['Администрирование', 'Administration'],
  'group.users': ['Пользователи', 'Users'],
  'group.security': ['Безопасность', 'Security'],
  'group.issues': ['Задачи', 'Issues'],
  'group.projects': ['Проекты', 'Projects'],
  'group.integrations': ['Интеграции', 'Integrations'],
  'group.system': ['Система', 'System'],
  loading: ['Загрузка…', 'Loading…'],
  retry: ['Повторить', 'Retry'],
  cancel: ['Отмена', 'Cancel'],
  chooseFile: ['Выбрать файл','Choose file'],
  calendar: ['Календарь', 'Calendar'],
  openCalendar: ['Открыть календарь', 'Open calendar'],
  previousMonth: ['Предыдущий месяц', 'Previous month'],
  nextMonth: ['Следующий месяц', 'Next month'],
  clearDate: ['Очистить дату', 'Clear date'],
  clearTime: ['Очистить время', 'Clear time'],
  'dateFormat.date': ['ДД.ММ.ГГГГ', 'MM/DD/YYYY'],
  'dateFormat.datetime': ['ДД.ММ.ГГГГ ЧЧ:ММ', 'MM/DD/YYYY hh:mm AM/PM'],
  'dateFormat.time': ['ЧЧ:ММ', 'hh:mm AM/PM'],
  dateInvalid: ['Используйте формат {format}.', 'Use the format {format}.'],
  dateRequired: ['Заполните это поле.', 'Fill in this field.'],
  dateRange: ['Значение выходит за допустимые границы.', 'The value is outside the allowed range.'],
  clearFile: ['Убрать файл','Clear file'],
  dropFile: ['или перетащите файл сюда','or drop a file here'],
  save: ['Сохранить изменения', 'Save changes'],
  saved: ['Изменения сохранены', 'Changes saved'],
  more: ['Показать ещё', 'Show more'],
  name: ['Имя', 'Name'],
  inactive: ['Деактивирован', 'Inactive'],
  inactivePerson: ['{name} (деактивирован)', '{name} (inactive)'],
  email: ['Email', 'Email'],
  password: ['Пароль', 'Password'],
  unknownPage: ['Страница не найдена', 'Page not found'],
  brandHome: ['{name} — на главную', '{name} home'],
  'error.UNKNOWN': [
    'Не удалось выполнить запрос. Попробуйте ещё раз.',
    'The request failed. Please try again.',
  ],
  'error.NETWORK': [
    'Нет связи с сервером. Проверьте подключение.',
    'Cannot reach the server. Check your connection.',
  ],
  hideSidebar: ['Скрыть боковое меню', 'Hide sidebar'],
  showSidebar: ['Показать боковое меню', 'Show sidebar'],
  sidebarShortcut: ['{action} ({keys})', '{action} ({keys})'],
  resizeSidebar: ['Изменить ширину бокового меню', 'Resize sidebar'],
  'error.INVALID_INPUT': [
    'Проверьте введённые значения.',
    'Check the values you entered.',
  ],
  'error.UNAUTHENTICATED': ['Войдите в учётную запись.', 'Please sign in.'],
  'error.FORBIDDEN': [
    'У вас недостаточно прав.',
    'You do not have permission.',
  ],
  'error.NOT_FOUND': [
    'Запись не найдена или недоступна.',
    'This record is missing or unavailable.',
  ],
  'error.CONFLICT': [
    'Такая запись уже существует или была изменена.',
    'This record already exists or has changed.',
  ],
  'error.CSRF_REJECTED': [
    'Обновите страницу и повторите запрос.',
    'Refresh the page and try again.',
  ],
  'error.RATE_LIMITED': [
    'Слишком много попыток. Попробуйте позже.',
    'Too many attempts. Try again later.',
  ],
  'error.PAYLOAD_TOO_LARGE': [
    'Объём запроса слишком велик. Сократите ввод.',
    'The request is too large. Shorten the input.',
  ],
  'error.UNSUPPORTED_MEDIA_TYPE': [
    'Сервер не поддерживает этот формат запроса.',
    'The server does not support this request format.',
  ],
  'error.REQUEST_REJECTED': [
    'Сервер отклонил запрос.',
    'The server rejected the request.',
  ],
  'error.OUTBOUND_ADDRESS': [
    'Адрес недоступен или запрещён политикой исходящих запросов.',
    'The address is unavailable or blocked by the outbound request policy.',
  ],
  'error.SERVICE_UNAVAILABLE': [
    'Сервис временно недоступен. Попробуйте ещё раз.',
    'The service is temporarily unavailable. Please try again.',
  ],
  'error.INTERNAL_ERROR': [
    'Серверу не удалось обработать запрос.',
    'The server could not process the request.',
  ],
} satisfies Dictionary;
export default messages;

declare module '../../i18n' {
  interface MessageNamespaces {
    workspace: typeof messages;
  }
}
