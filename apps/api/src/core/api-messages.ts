import type {AppLocale} from '@taskcup/shared';
import {fieldValidationMessage} from './api-message-field-validation';
import id from './api-message-locales/id';
import fa from './api-message-locales/fa';
import cs from './api-message-locales/cs';
import de from './api-message-locales/de';
import es from './api-message-locales/es';
import fr from './api-message-locales/fr';
import it from './api-message-locales/it';
import ja from './api-message-locales/ja';
import nl from './api-message-locales/nl';
import pl from './api-message-locales/pl';
import ptBR from './api-message-locales/pt-BR';
import ru from './api-message-locales/ru';
import tr from './api-message-locales/tr';
import zhCN from './api-message-locales/zh-CN';

const messages: Record<Exclude<AppLocale, 'en'>, Readonly<Record<string, string>>> = {
  es, de, ja, fr, 'pt-BR': ptBR, ru, it, nl, pl, tr, id, 'zh-CN': zhCN, fa, cs,
};

export function apiMessage(source: string, locale: AppLocale | undefined) {
  if (!locale || locale === 'en') return source;
  const catalog = messages[locale];
  return Object.hasOwn(catalog, source) ? catalog[source]! : fieldValidationMessage(source, locale) ?? source;
}
