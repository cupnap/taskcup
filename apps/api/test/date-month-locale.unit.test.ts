import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRegionalFormatters, supportedLocales, type AppLocale} from '@taskcup/shared';

// Month names from ICU 78's Gregorian pattern formatter in UTC, using the
// 17th of each month in 2026. A missing stand-alone entry shares the format entry.
const monthForms: Record<AppLocale, readonly [
  short: string, long: string, standaloneShort?: string, standaloneLong?: string,
]> = {
  ru: [
    "янв.|февр.|мар.|апр.|мая|июн.|июл.|авг.|сент.|окт.|нояб.|дек.",
    "января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря",
    "янв.|февр.|март|апр.|май|июнь|июль|авг.|сент.|окт.|нояб.|дек.",
    "январь|февраль|март|апрель|май|июнь|июль|август|сентябрь|октябрь|ноябрь|декабрь",
  ],
  en: [
    "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec",
    "January|February|March|April|May|June|July|August|September|October|November|December",
  ],
  cs: [
    "led|úno|bře|dub|kvě|čvn|čvc|srp|zář|říj|lis|pro",
    "ledna|února|března|dubna|května|června|července|srpna|září|října|listopadu|prosince",
    undefined,
    "leden|únor|březen|duben|květen|červen|červenec|srpen|září|říjen|listopad|prosinec",
  ],
  de: [
    "Jan.|Feb.|März|Apr.|Mai|Juni|Juli|Aug.|Sept.|Okt.|Nov.|Dez.",
    "Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember",
    "Jan|Feb|Mär|Apr|Mai|Jun|Jul|Aug|Sep|Okt|Nov|Dez",
  ],
  es: [
    "ene|feb|mar|abr|may|jun|jul|ago|sept|oct|nov|dic",
    "enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre",
  ],
  fr: [
    "janv.|févr.|mars|avr.|mai|juin|juil.|août|sept.|oct.|nov.|déc.",
    "janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre",
  ],
  it: [
    "gen|feb|mar|apr|mag|giu|lug|ago|set|ott|nov|dic",
    "gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre",
  ],
  ja: [
    "1月|2月|3月|4月|5月|6月|7月|8月|9月|10月|11月|12月",
    "1月|2月|3月|4月|5月|6月|7月|8月|9月|10月|11月|12月",
  ],
  nl: [
    "jan|feb|mrt|apr|mei|jun|jul|aug|sep|okt|nov|dec",
    "januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december",
  ],
  pl: [
    "sty|lut|mar|kwi|maj|cze|lip|sie|wrz|paź|lis|gru",
    "stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|października|listopada|grudnia",
    undefined,
    "styczeń|luty|marzec|kwiecień|maj|czerwiec|lipiec|sierpień|wrzesień|październik|listopad|grudzień",
  ],
  "pt-BR": [
    "jan.|fev.|mar.|abr.|mai.|jun.|jul.|ago.|set.|out.|nov.|dez.",
    "janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro",
  ],
  tr: [
    "Oca|Şub|Mar|Nis|May|Haz|Tem|Ağu|Eyl|Eki|Kas|Ara",
    "Ocak|Şubat|Mart|Nisan|Mayıs|Haziran|Temmuz|Ağustos|Eylül|Ekim|Kasım|Aralık",
  ],
  id: [
    "Jan|Feb|Mar|Apr|Mei|Jun|Jul|Agu|Sep|Okt|Nov|Des",
    "Januari|Februari|Maret|April|Mei|Juni|Juli|Agustus|September|Oktober|November|Desember",
  ],
  fa: [
    "ژانویه|فوریه|مارس|آوریل|مه|ژوئن|ژوئیه|اوت|سپتامبر|اکتبر|نوامبر|دسامبر",
    "ژانویه|فوریه|مارس|آوریل|مه|ژوئن|ژوئیه|اوت|سپتامبر|اکتبر|نوامبر|دسامبر",
  ],
  "zh-CN": [
    "1月|2月|3月|4月|5月|6月|7月|8月|9月|10月|11月|12月",
    "一月|二月|三月|四月|五月|六月|七月|八月|九月|十月|十一月|十二月",
  ],
};

function formatPattern(locale: AppLocale, datePattern: string) {
  return createRegionalFormatters(locale, 'UTC', {
    dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 'locale', datePattern,
  }).dateOnly;
}

for (const locale of supportedLocales) {
  test('named month patterns preserve ICU month names in ' + locale, () => {
    const [short, long, standaloneShort = short, standaloneLong = long] = monthForms[locale];
    const patterns = [['MMM', short], ['MMMM', long], ['LLL', standaloneShort], ['LLLL', standaloneLong]] as const;
    for (const [pattern, expected] of patterns) {
      const format = formatPattern(locale, 'd | ' + pattern + ' | yyyy');
      const actual = Array.from({length: 12}, (_, month) =>
        format(new Date(Date.UTC(2026, month, 17, 12))).split(' | ')[1]);
      assert.deepEqual(actual, expected.split('|'), locale + ' ' + pattern);
    }
  });
}

test('Japanese named months retain 月 when used alone while numeric patterns remain numeric', () => {
  const date = '2026-01-02T12:00:00Z';
  for (const pattern of ['MMM', 'MMMM', 'LLL', 'LLLL']) {
    assert.equal(formatPattern('ja', pattern)(date), '1月', pattern);
  }
  assert.equal(formatPattern('ja', 'd M MM L LL yyyy')(date), '2 1 01 1 01 2026');
});
