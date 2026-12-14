import type {AppLocale} from './schemas';

export const planningFieldLabelKeys = [
  'fields.targetStart', 'fields.targetEnd', 'fields.goals', 'fields.issueCategory',
] as const;
type Labels = readonly [string, string, string, string];
const english: Labels = ['Planned start date', 'Planned end date', 'Goals', 'Category'];
const labels: Record<AppLocale, Labels> = {
  en: english,
  ru: ['Плановое начало', 'Плановое окончание', 'Цели', 'Категория'],
  cs: ['Plánované datum zahájení', 'Plánované datum ukončení', 'Cíle', 'Kategorie'],
  de: ['Geplantes Startdatum', 'Geplantes Enddatum', 'Ziele', 'Kategorie'],
  es: ['Inicio previsto', 'Fin previsto', 'Objetivos', 'Categoría'],
  fr: ['Date de début prévue', 'Date de fin prévue', 'Objectifs', 'Catégorie'],
  it: ['Inizio previsto', 'Fine prevista', 'Obiettivi', 'Categoria'],
  ja: ['開始予定日', '終了予定日', '目標', 'カテゴリ'],
  nl: ['Geplande startdatum', 'Geplande einddatum', 'Doelstellingen', 'Categorie'],
  pl: ['Planowana data rozpoczęcia', 'Planowana data zakończenia', 'Cele', 'Kategoria'],
  'pt-BR': ['Data planejada de início', 'Data planejada de término', 'Objetivos', 'Categoria'],
  tr: ['Planlanan başlangıç tarihi', 'Planlanan bitiş tarihi', 'Hedefler', 'Kategori'],
  'zh-CN': ['计划开始日期', '计划结束日期', '目标', '类别'],
  id: [
    'Tanggal mulai terencana', 'Tanggal selesai terencana', 'Tujuan',
    'Kategori',
  ],
  fa: [
    'تاریخ شروع برنامه‌ریزی‌شده', 'تاریخ پایان برنامه‌ریزی‌شده', 'هدف‌ها',
    'دسته',
  ],
};

const index = new Map<string, number>(planningFieldLabelKeys.map((key, position) => [key, position]));
export function planningFieldLabel(locale: AppLocale, key: string) {
  const position = index.get(key);
  return position === undefined ? undefined : labels[locale][position];
}
