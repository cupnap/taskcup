import type {Dictionary} from '../../i18n';

export const cardPresentationMessages = {
  'presentation.openDetail': ['Открыть панель задачи {key} · {title}', 'Open issue panel for {key} · {title}'],
  'presentation.cover': ['Обложка карточки', 'Card cover'],
  'presentation.noCover': ['Без обложки', 'No cover'],
  'presentation.chooseCover': ['Выберите изображение', 'Choose an image'],
  'presentation.noImages': ['Добавьте изображение во вложения, чтобы выбрать обложку.', 'Attach an image to choose a cover.'],
  'presentation.coverUnavailable': ['Изображение недоступно', 'Image unavailable'],
  'presentation.attachmentTab': ['Вложения', 'Attachments'],
  'presentation.emptyFields': ['Поля для этой панели не выбраны.', 'No fields are configured for this panel.'],
  'presentation.resolution': ['Резолюция', 'Resolution'],
  'presentation.yes': ['Да', 'Yes'],
  'presentation.no': ['Нет', 'No'],
} satisfies Dictionary;
