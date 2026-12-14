import type {Dictionary} from '../../i18n';

export const collectorMessages={
  collectorTrigger: ['Как открыть форму', 'How to open the form'],
  collectorFloating: ['Плавающая кнопка', 'Floating button'],
  collectorCustom: ['Кнопка вашего сайта', 'Your site’s button'],
  collectorContext: ['Данные об окружении', 'Environment information'],
  collectorContextHint: ['Посетитель увидит список данных и сможет разрешить их отправку.', 'Visitors see the list of data and can consent to sending it.'],
  'collectorContext.pageUrl': ['Адрес страницы без параметров и фрагмента', 'Page URL without query parameters and fragment'],
  'collectorContext.browser': ['Название браузера', 'Browser name'],
  'collectorContext.os': ['Операционная система', 'Operating system'],
  collectorScript: ['Скрипт', 'Script'],
  collectorIframe: ['Встраиваемая форма', 'Inline form'],
  collectorCustomHint: ['Создайте на сайте кнопку с id taskcup-feedback или укажите её ID в примере. Передайте начальные ответы в fieldValues по ID полей.', 'Add a button with ID taskcup-feedback or change the ID in the example. Pass default answers in fieldValues using field IDs.'],
  collectorFieldIds: ['ID полей для предзаполнения', 'Field IDs for default answers'],
} satisfies Dictionary;
