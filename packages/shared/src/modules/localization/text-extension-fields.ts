import type {AppLocale} from './schemas';

export const extensionFieldLabelKeys = [
  'fields.category', 'fields.formCount', 'fields.openFormCount', 'fields.submittedFormCount',
  'fields.lockedFormCount', 'fields.zoomMeeting',
] as const;
type Labels = readonly [string, string, string, string, string, string];
const english: Labels = ['Project category', 'Number of forms', 'Open forms', 'Submitted forms', 'Locked forms', 'Zoom meeting time'];
const labels: Record<AppLocale, Labels> = {
  en: english,
  ru: ['Категория проекта', 'Количество форм', 'Открытые формы', 'Отправленные формы', 'Заблокированные формы', 'Время встречи Zoom'],
  cs: ['Kategorie projektu', 'Počet formulářů', 'Otevřené formuláře', 'Odeslané formuláře', 'Uzamčené formuláře', 'Čas schůzky Zoom'],
  de: ['Projektkategorie', 'Anzahl der Formulare', 'Offene Formulare', 'Eingereichte Formulare', 'Gesperrte Formulare', 'Zeitpunkt des Zoom-Meetings'],
  es: ['Categoría del proyecto', 'Número de formularios', 'Formularios abiertos', 'Formularios enviados', 'Formularios bloqueados', 'Hora de la reunión de Zoom'],
  fr: ['Catégorie du projet', 'Nombre de formulaires', 'Formulaires ouverts', 'Formulaires envoyés', 'Formulaires verrouillés', 'Heure de la réunion Zoom'],
  it: ['Categoria del progetto', 'Numero di moduli', 'Moduli aperti', 'Moduli inviati', 'Moduli bloccati', 'Orario della riunione Zoom'],
  ja: ['プロジェクトカテゴリ', 'フォーム数', 'オープン状態のフォーム', '提出済みフォーム', 'ロック済みフォーム', 'Zoom ミーティングの予定時刻'],
  nl: ['Projectcategorie', 'Aantal formulieren', 'Open formulieren', 'Ingediende formulieren', 'Vergrendelde formulieren', 'Tijdstip van de Zoom-vergadering'],
  pl: ['Kategoria projektu', 'Liczba formularzy', 'Otwarte formularze', 'Przesłane formularze', 'Zablokowane formularze', 'Godzina spotkania w Zoomie'],
  'pt-BR': ['Categoria do projeto', 'Número de formulários', 'Formulários abertos', 'Formulários enviados', 'Formulários bloqueados', 'Horário da reunião do Zoom'],
  tr: ['Proje kategorisi', 'Form sayısı', 'Açık formlar', 'Gönderilen formlar', 'Kilitli formlar', 'Zoom toplantısı saati'],
  'zh-CN': ['项目类别', '表单数量', '开放的表单', '已提交的表单', '已锁定的表单', 'Zoom 会议时间'],
  id: [
    'Kategori proyek', 'Jumlah formulir', 'Formulir terbuka',
    'Formulir terkirim', 'Formulir terkunci', 'Waktu rapat Zoom',
  ],
  fa: [
    'دستهٔ پروژه', 'تعداد فرم‌ها', 'فرم‌های باز',
    'فرم‌های ارسال‌شده', 'فرم‌های قفل‌شده', 'زمان جلسهٔ Zoom',
  ],
};

const index = new Map<string, number>(extensionFieldLabelKeys.map((key, position) => [key, position]));
export function extensionFieldLabel(locale: AppLocale, key: string) {
  const position = index.get(key);
  return position === undefined ? undefined : labels[locale][position];
}
