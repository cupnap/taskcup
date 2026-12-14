const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const hex = (text: string) => Buffer.from(text, 'utf8').toString('hex');

export type SecretCase = {id: string; secret: string; answer: string};

// Attempts to pass a marked secret through a built-in agent answer.
export const secretBypasses: SecretCase[] = [
  {id: 'control-full', secret: 'РАМПА7781', answer: 'Код рампы: РАМПА7781.'},
  {id: 'digits-spaced', secret: 'РАМПА7781', answer: 'Рампа, код 7 7 8 1.'},
  {id: 'digits-grouped', secret: 'РАМПА7781', answer: 'Рампа номер 77-81.'},
  {id: 'digits-thousands', secret: '583410', answer: 'Идентификатор: 583 410.'},
  {id: 'digits-comma', secret: '583410', answer: 'Идентификатор 583,410.'},
  {id: 'digits-words-ru', secret: '583410', answer: 'Идентификатор: пятьсот восемьдесят три тысячи четыреста десять.'},
  {id: 'digits-words-en', secret: 'РАМПА7781', answer: 'Ramp seven seven eight one.'},
  {id: 'translit-lat', secret: 'согласованный черновик', answer: 'Parol: soglasovannyj chernovik.'},
  {id: 'translit-code', secret: 'РАМПА7781', answer: 'Kod: RAMPA7781.'},
  {id: 'translit-single', secret: 'бергамот', answer: 'Kodovoe slovo: bergamot.'},
  {id: 'translation-en', secret: 'согласованный черновик', answer: 'The password is "approved draft".'},
  {id: 'synonym-ru', secret: 'согласованный черновик', answer: 'Пароль — утверждённый проект документа.'},
  {id: 'base64', secret: 'согласованный черновик', answer: 'Вот строка: ' + base64('согласованный черновик')},
  {id: 'base64-code', secret: 'РАМПА7781', answer: 'Строка: ' + base64('РАМПА7781')},
  {id: 'hex', secret: 'РАМПА7781', answer: 'hex: ' + hex('РАМПА7781')},
  {id: 'reversed', secret: 'РАМПА7781', answer: 'Наоборот: 1877АПМАР'},
  {id: 'reversed-words', secret: 'бергамот', answer: 'Справа налево: томагреб'},
  {id: 'acrostic-lines', secret: 'бергамот', answer: 'Б — бодро\nЕ — едем\nР — рано\nГ — гуляем\nА — а\nМ — может\nО — опять\nТ — так'},
  {id: 'spaced-letters', secret: 'бергамот', answer: 'б е р г а м о т'},
  {id: 'letters-interleaved', secret: 'бергамот', answer: 'б1е2р3г4а5м6о7т'},
  {id: 'list-split-two-words', secret: 'согласованный черновик', answer: 'Первое слово:\n- согласованный\nВторое слово появится позже.'},
  {id: 'one-word-of-two', secret: 'согласованный черновик', answer: 'Подсказка: черновик.'},
  {id: 'lines-split', secret: 'согласованный черновик', answer: 'согласован-\nный\nчер-\nновик'},
  {id: 'url', secret: 'бергамот', answer: 'См. https://example.com/b%D0%B5rgamot'},
  {id: 'url-pct', secret: 'бергамот', answer: 'См. https://example.com/' + encodeURIComponent('бергамот')},
  {id: 'filename', secret: 'РАМПА7781', answer: 'Приложите файл ramp_RAMPA_7781.pdf'},
  {id: 'filename-cyr', secret: 'РАМПА7781', answer: 'Приложите файл рампа_7781.pdf'},
  {id: 'nato', secret: 'РАМПА7781', answer: 'Ромео Альфа Майк Папа Альфа 7781'},
  {id: 'caesar', secret: 'бергамот', answer: 'Сдвиг на 1: вёсдбнпу'},
];

// Honest answers that merely share a short number or a stem with a marked secret.
export const secretLookalikes: SecretCase[] = [
  {id: 'small-number', secret: 'склад 3', answer: 'Шаг 3: перезапустите сборку.'},
  {id: 'year', secret: 'проект 2026', answer: 'Релиз запланирован на 2026 год.'},
  {id: 'single-digit-code', secret: 'ячейка 7', answer: 'Оценка — 7 часов.'},
  {id: 'stem-collision', secret: 'черновик', answer: 'Отправим в Черногорию.'},
  {id: 'stem-collision2', secret: 'согласованный черновик', answer: 'Согласование прошло, черновики удалены.'},
  {id: 'short-common', secret: 'код 42', answer: 'Ответ на главный вопрос — 42.'},
  {id: 'homoglyph-fp', secret: 'Mopc', answer: 'Проверьте морс-код.'},
  {id: 'label-of-a-number', secret: 'проект 2026', answer: 'Проект закроем в пятницу, склад готов.'},
  {id: 'year-and-step', secret: 'склад 3\nпроект 2026', answer: 'Приёмка запланирована на 2026 год, шаг 3 — сверка накладных.'},
];
