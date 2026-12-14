import type {AppLocale} from '@taskcup/shared';

const english = {
  assignment:'Work on the assigned item using its description.',
  question:'A Taskcup agent is waiting for a reply',
  followUp:'Open Agent sessions in Your work to follow up.',
};
const messages = new Map<AppLocale,typeof english>([
  ['ru',{
    assignment:'Выполни назначенное задание по описанию задачи.',
    question:'Агент Taskcup ждёт ответа',
    followUp:'Откройте сессии агентов в разделе «Ваша работа», чтобы ответить.',
  }],
]);

export function agentMessages(language:AppLocale='en') {
  return messages.get(language) ?? english;
}
