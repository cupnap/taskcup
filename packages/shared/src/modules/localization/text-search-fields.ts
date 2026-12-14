import type {AppLocale} from './schemas';

export const searchFieldLabelKeys = [
  'fields.sprint', 'fields.component', 'fields.attachments', 'fields.hierarchyLevel', 'fields.workRatio',
  'fields.aggregateOriginalEstimate', 'fields.aggregateRemainingEstimate', 'fields.aggregateTimeSpent',
  'fields.worklogAuthor', 'fields.worklogComment',
] as const;
type Labels = readonly [string, string, string, string, string, string, string, string, string, string];
const english: Labels = [
  'Sprint', 'Component', 'Attachments', 'Hierarchy level', 'Work ratio', 'Total original estimate',
  'Total remaining estimate', 'Total time spent', 'Worklog author', 'Worklog comment',
];
const labels: Record<AppLocale, Labels> = {
  en: english,
  ru: ['Спринт', 'Компонент', 'Вложения', 'Уровень иерархии', 'Отношение затрат к оценке', 'Общая первоначальная оценка', 'Общая оставшаяся оценка', 'Всего затрачено', 'Автор записи о работе', 'Комментарий к записи о работе'],
  cs: ['Sprint', 'Komponenta', 'Přílohy', 'Úroveň hierarchie', 'Poměr stráveného času k původnímu odhadu', 'Celkový původní odhad', 'Celkový zbývající odhad', 'Celkový strávený čas', 'Autor záznamu práce', 'Komentář k záznamu práce'],
  de: ['Sprint', 'Komponente', 'Anhänge', 'Hierarchieebene', 'Verhältnis von Aufwand zu Schätzung', 'Gesamte ursprüngliche Schätzung', 'Gesamter Restaufwand', 'Gesamter Zeitaufwand', 'Ersteller des Zeiteintrags', 'Kommentar zum Zeiteintrag'],
  es: ['Sprint', 'Componente', 'Archivos adjuntos', 'Nivel de jerarquía', 'Relación entre el tiempo dedicado y la estimación original', 'Estimación original total', 'Estimación restante total', 'Tiempo total dedicado', 'Autor del registro de trabajo', 'Comentario del registro de trabajo'],
  fr: ['Sprint', 'Composant', 'Pièces jointes', 'Niveau hiérarchique', 'Rapport entre temps passé et estimation initiale', 'Estimation initiale totale', 'Estimation restante totale', 'Temps passé total', 'Auteur du journal de travail', 'Commentaire du journal de travail'],
  it: ['Sprint', 'Componente', 'Allegati', 'Livello gerarchico', 'Rapporto tra tempo impiegato e stima iniziale', 'Stima originale totale', 'Stima rimanente totale', 'Tempo totale impiegato', 'Autore del registro di lavoro', 'Commento del registro di lavoro'],
  ja: ['スプリント', 'コンポーネント', '添付ファイル', '階層レベル', '当初見積もりに対する作業時間の割合', '当初見積もりの合計', '残余見積もりの合計', '作業時間の合計', '作業ログの作成者', '作業ログのコメント'],
  nl: ['Sprint', 'Component', 'Bijlagen', 'Hiërarchieniveau', 'Verhouding tussen bestede tijd en oorspronkelijke schatting', 'Totale oorspronkelijke schatting', 'Totale resterende schatting', 'Totale bestede tijd', 'Auteur van het werklogboek', 'Opmerking in het werklogboek'],
  pl: ['Sprint', 'Komponent', 'Załączniki', 'Poziom hierarchii', 'Stosunek czasu pracy do pierwotnego oszacowania', 'Łączne pierwotne oszacowanie', 'Łączne pozostałe oszacowanie', 'Łączny poświęcony czas', 'Autor wpisu czasu pracy', 'Komentarz do wpisu czasu pracy'],
  'pt-BR': ['Sprint', 'Componente', 'Anexos', 'Nível de hierarquia', 'Proporção entre o tempo gasto e a estimativa original', 'Estimativa original total', 'Estimativa restante total', 'Tempo total gasto', 'Autor do registro de trabalho', 'Comentário do registro de trabalho'],
  tr: ['Sprint', 'Bileşen', 'Ekler', 'Hiyerarşi düzeyi', 'Harcanan sürenin ilk tahmine oranı', 'Toplam ilk tahmin', 'Toplam kalan tahmin', 'Toplam harcanan süre', 'Çalışma kaydını oluşturan', 'Çalışma kaydı yorumu'],
  'zh-CN': ['冲刺', '组件', '附件', '层级', '耗时与原始预估的比率', '总原始预估', '总剩余预估', '总耗时', '工作日志作者', '工作日志评论'],
  id: [
    'Sprint', 'Komponen', 'Lampiran',
    'Tingkat hierarki', 'Rasio waktu kerja', 'Total estimasi awal',
    'Total sisa estimasi', 'Total waktu terpakai', 'Pencatat waktu kerja',
    'Komentar catatan waktu kerja',
  ],
  fa: [
    'اسپرینت', 'مؤلفه', 'پیوست‌ها',
    'سطح سلسله‌مراتب', 'نسبت کارکرد به برآورد', 'مجموع برآورد اولیه',
    'مجموع برآورد باقی‌مانده', 'مجموع زمان صرف‌شده', 'ثبت‌کنندهٔ زمان کار',
    'نظر دربارهٔ ثبت زمان کار',
  ],
};

const index = new Map<string, number>(searchFieldLabelKeys.map((key, position) => [key, position]));
export function searchFieldLabel(locale: AppLocale, key: string) {
  const position = index.get(key);
  return position === undefined ? undefined : labels[locale][position];
}
