import type {AppLocale} from '@taskcup/shared';
import {faIdJaTrZhMessages} from './messages-fa-id-ja-tr-zh';
import {csPlRuMessages} from './messages-cs-pl-ru';
import {english, type ChatMessages} from './messages-english';
import {nlMessages} from './messages-nl';
import {deEsFrItPtMessages} from './messages-de-es-fr-it-pt';

export type {ChatMessages} from './messages-english';

export const chatMessages: Record<AppLocale, ChatMessages> = {
  en: english,
  ru: csPlRuMessages.ru,
  cs: csPlRuMessages.cs,
  de: deEsFrItPtMessages.de,
  es: deEsFrItPtMessages.es,
  fr: deEsFrItPtMessages.fr,
  it: deEsFrItPtMessages.it,
  ja: faIdJaTrZhMessages.ja,
  nl: nlMessages.nl,
  pl: csPlRuMessages.pl,
  'pt-BR': deEsFrItPtMessages['pt-BR'],
  tr: faIdJaTrZhMessages.tr,
  'zh-CN': faIdJaTrZhMessages['zh-CN'],
  id: faIdJaTrZhMessages.id,
  fa: faIdJaTrZhMessages.fa,
};
