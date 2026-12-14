import type {AppLocale} from './schemas';

const keys = [
  "title", "partial", "empty", "continued",
] as const;
type Texts<Keys extends readonly string[]> = {readonly [Index in keyof Keys]: string};
type Row = Texts<typeof keys>;
type Copy = {[Key in (typeof keys)[number]]: string};

const english: Row = [
  "Issue export", "Data policy excluded some issues.", "There are no issues. Change the search criteria and export again.", "Continued",
];
const messages: Record<AppLocale, Row> = {
  cs: [
    "Export úloh", "Zásady pro nakládání s daty vyloučily některé úlohy.", "Nejsou k dispozici žádné úlohy. Upravte kritéria vyhledávání a export zopakujte.", "Pokračování",
  ],
  de: [
    "Vorgangsexport", "Die Datenrichtlinie hat einige Vorgänge ausgeschlossen.", "Es gibt keine Vorgänge. Ändern Sie die Suchkriterien und exportieren Sie erneut.", "Fortsetzung",
  ],
  en: english,
  es: [
    "Exportación de incidencias", "La política de datos ha excluido algunas incidencias.", "No hay incidencias. Cambia los criterios de búsqueda y vuelve a exportar.", "Continuación",
  ],
  fr: [
    "Exportation des tickets", "La politique de données a exclu certains tickets.", "Aucun ticket. Modifiez les critères de recherche et relancez l’export.", "Suite",
  ],
  it: [
    "Esportazione delle attività", "I criteri di gestione dei dati hanno escluso alcune attività.", "Non ci sono attività. Modifica i criteri di ricerca ed esporta di nuovo.", "Continuazione",
  ],
  ja: [
    "課題のエクスポート", "データポリシーにより一部の課題が除外されました。", "課題がありません。検索条件を変更して再度エクスポートしてください。", "続き",
  ],
  nl: [
    "Export van werkitems", "Het gegevensbeleid heeft enkele werkitems uitgesloten.", "Er zijn geen werkitems. Pas de zoekcriteria aan en exporteer opnieuw.", "Vervolg",
  ],
  pl: [
    "Eksport zgłoszeń", "Zgodnie z zasadami dotyczącymi danych pominięto część zgłoszeń.", "Brak zgłoszeń. Zmień kryteria wyszukiwania i ponów eksport.", "Ciąg dalszy",
  ],
  'pt-BR': [
    "Exportação de itens", "A política de dados excluiu alguns itens.", "Não há itens. Altere os critérios de pesquisa e exporte novamente.", "Continuação",
  ],
  ru: [
    "Экспорт задач", "Правила доступа исключили часть задач.", "Нет задач. Измените условия поиска и повторите экспорт.", "Продолжение",
  ],
  tr: [
    "İş kayıtlarını dışa aktarma", "Veri politikası bazı iş kayıtlarını hariç tuttu.", "İş kaydı bulunamadı. Arama ölçütlerini değiştirip tekrar dışa aktarın.", "Devamı",
  ],
  'zh-CN': [
    "导出事项", "数据策略排除了部分事项。", "没有事项。请更改搜索条件后重新导出。", "续",
  ],
  id: [
    'Ekspor tugas', 'Kebijakan data mengecualikan beberapa tugas.', 'Tidak ada tugas. Ubah kriteria pencarian dan ekspor lagi.',
    'Lanjutan',
  ],
  fa: [
    'برون‌بری کارها', 'خط‌مشی داده‌ها بعضی از کارها را کنار گذاشت.', 'کاری یافت نشد. معیارهای جست‌وجو را تغییر دهید و دوباره برون‌بری کنید.',
    'ادامه',
  ],
};

export function issueExportText(locale: AppLocale): Copy {
  const row = messages[locale];
  return Object.fromEntries(keys.map((key, index) => [key, row[index]])) as Copy;
}
