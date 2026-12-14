import {matchLocale, type AppLocale} from '@taskcup/shared';
import {chatMessages} from './messages';

export const providerLocale = matchLocale;

export function chatCopy(language: AppLocale | undefined) {
  return chatMessages[language ?? 'en'];
}
