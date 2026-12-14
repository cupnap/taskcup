import type {AppLocale} from './schemas';

const english = 'The query changed. Start the search again.';
const restartMessage: Record<AppLocale, string> = {
  ru: 'Запрос изменился. Начните поиск заново.',
  en: english,
  cs: 'Dotaz se změnil. Spusťte hledání znovu.',
  de: 'Die Abfrage wurde geändert. Starten Sie die Suche erneut.',
  es: 'La consulta ha cambiado. Inicia la búsqueda de nuevo.',
  fr: 'La requête a changé. Relancez la recherche.',
  it: 'La query è cambiata. Avvia di nuovo la ricerca.',
  ja: 'クエリが変更されました。検索をやり直してください。',
  nl: 'De zoekopdracht is gewijzigd. Start de zoekopdracht opnieuw.',
  pl: 'Zapytanie się zmieniło. Rozpocznij wyszukiwanie od nowa.',
  'pt-BR': 'A consulta mudou. Inicie a busca novamente.',
  tr: 'Sorgu değişti. Aramayı yeniden başlatın.',
  'zh-CN': '查询已更改。请重新开始搜索。',
  id: 'Kueri telah berubah. Mulai ulang pencarian.',
  fa: 'پرس‌وجو تغییر کرده است. جست‌وجو را دوباره آغاز کنید.',
};

export function queryCursorRestartMessage(locale: AppLocale = 'en') {
  return restartMessage[locale];
}
