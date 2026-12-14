import type {AppLocale} from './schemas';
import {csPlLocalization} from './text-cs-pl';
import {jaTrZhLocalization} from './text-ja-tr-zh';
import {extensionFieldLabel, extensionFieldLabelKeys} from './text-extension-fields';
import {nlLocalization} from './text-nl';
import {planningFieldLabel, planningFieldLabelKeys} from './text-planning-fields';
import {pluginRequestMailText} from './text-plugin-notices';
import {deEsFrItPtLocalization} from './text-de-es-fr-it-pt';
import {searchFieldLabel, searchFieldLabelKeys} from './text-search-fields';
import {siteExportText} from './text-site-export';
import {surfaceNoticeText} from './text-surface-notices';

export const localizationKeys = [
  'fields.attachmentsAdded', 'fields.attachmentsRemoved', 'fields.title', 'fields.description',
  'fields.typeId', 'fields.statusId', 'fields.priorityId', 'fields.assigneeId', 'fields.authorId',
  'fields.parentId', 'fields.labels', 'fields.dueDate', 'fields.resolvedAt', 'fields.resolution',
  'fields.storyPoints', 'fields.fixVersions', 'fields.affectedVersions', 'fields.key', 'fields.projectId',
  'fields.archivedAt', 'fields.deletedAt', 'fields.originalEstimate', 'fields.remainingEstimate',
  'fields.team', 'fields.timeSpent', 'fields.worklogDate', 'fields.createdAt', 'fields.updatedAt', 'fields.number',
  'test', 'testBody', 'removed', 'worklog', 'panel.info', 'panel.note', 'panel.warning', 'panel.success', 'panel.error',
  'notice.automation.failure.subject', 'notice.automation.failure.body',
  'notice.automation.paused.subject', 'notice.automation.paused.body',
  'notice.automation.budget.subject', 'notice.automation.budget.body',
] as const;
type StockSystemFieldLabel = Extract<(typeof localizationKeys)[number], `fields.${string}`>;
export type SystemFieldLabelKey = StockSystemFieldLabel | (typeof searchFieldLabelKeys)[number]
  | (typeof extensionFieldLabelKeys)[number] | (typeof planningFieldLabelKeys)[number];
export const systemFieldLabelKeys = [
  ...localizationKeys.filter((key): key is StockSystemFieldLabel => key.startsWith('fields.')),
  ...searchFieldLabelKeys,
  ...extensionFieldLabelKeys,
  ...planningFieldLabelKeys,
];
export const systemFieldAlias: Readonly<Record<string, SystemFieldLabelKey>> = {
  issue: 'fields.key', key: 'fields.key', summary: 'fields.title', type: 'fields.typeId', status: 'fields.statusId',
  priority: 'fields.priorityId', assignee: 'fields.assigneeId', author: 'fields.authorId', reporter: 'fields.authorId',
  project: 'fields.projectId', parent: 'fields.parentId', fixVersion: 'fields.fixVersions', affectedVersion: 'fields.affectedVersions',
  created: 'fields.createdAt', updated: 'fields.updatedAt', resolved: 'fields.resolvedAt',
  affectsVersion: 'fields.affectedVersions', affectsVersions: 'fields.affectedVersions',
  timeOriginalEstimate: 'fields.originalEstimate', timeEstimate: 'fields.remainingEstimate',
  'Target start': 'fields.targetStart', 'Target end': 'fields.targetEnd',
};
type Texts<Keys extends readonly string[]> = {readonly [Index in keyof Keys]: string};
type Localization = Texts<typeof localizationKeys>;
const english: Localization = [
  'Attachments added', 'Attachments removed', 'Summary', 'Description', 'Type', 'Status', 'Priority',
  'Assignee', 'Reporter', 'Parent work item', 'Labels', 'Due date', 'Resolved at', 'Resolution',
  'Story points', 'Fix versions', 'Affects versions', 'Work item key', 'Project', 'Archived at', 'Deleted at',
  'Original estimate', 'Remaining estimate', 'Team', 'Time spent', 'Started at', 'Created at', 'Updated at', 'Work item number',
  'Taskcup test email', 'Taskcup sent this message through the configured SMTP server.', 'Removed', 'Work logged',
  'Info', 'Note', 'Warning', 'Success', 'Error',
  'Taskcup automation failed', 'A rule you own could not complete. Review the automation audit log.',
  'Taskcup automation paused', 'A rule you own was paused because your project access changed.',
  'Taskcup automation usage', 'Automation has used {threshold}% of the monthly allowance.',
];
const russian: Localization = [
  'Добавлены вложения', 'Удалены вложения', 'Название', 'Описание', 'Тип', 'Статус', 'Приоритет',
  'Исполнитель', 'Автор', 'Родительская задача', 'Метки', 'Срок', 'Дата решения', 'Резолюция',
  'Стори-пойнты', 'Исправлено в версиях', 'Затронутые версии', 'Ключ задачи', 'Проект', 'Дата архивации', 'Дата удаления',
  'Первоначальная оценка', 'Оставшаяся оценка', 'Команда', 'Затрачено', 'Начало работы', 'Дата создания', 'Дата обновления', 'Номер задачи',
  'Проверка почты Taskcup', 'Taskcup отправил это письмо через настроенный SMTP-сервер.', 'Удалено', 'Записано время',
  'Информация', 'Заметка', 'Внимание', 'Успех', 'Ошибка',
  'Ошибка автоматизации Taskcup', 'Ваше правило не завершило работу. Подробности доступны в журнале автоматизации.',
  'Правило автоматизации приостановлено', 'Ваше правило приостановлено из-за изменения доступа к проекту.',
  'Расход шагов автоматизации Taskcup', 'Использовано {threshold}% месячного лимита шагов автоматизации.',
];
const messages: Record<AppLocale, Localization> = {
  ru: russian, en: english,
  ...jaTrZhLocalization, ...nlLocalization, ...csPlLocalization, ...deEsFrItPtLocalization,
  id: [
    'Lampiran ditambahkan', 'Lampiran dihapus', 'Ringkasan',
    'Deskripsi', 'Jenis', 'Status',
    'Prioritas', 'Penanggung jawab', 'Pelapor',
    'Tugas induk', 'Label', 'Tenggat',
    'Waktu penyelesaian', 'Hasil penyelesaian', 'Poin story',
    'Versi perbaikan', 'Versi terdampak', 'Kunci tugas',
    'Proyek', 'Waktu pengarsipan', 'Waktu penghapusan',
    'Estimasi awal', 'Sisa estimasi', 'Tim',
    'Waktu terpakai', 'Waktu mulai', 'Waktu pembuatan',
    'Waktu pembaruan', 'Nomor tugas', 'Email uji Taskcup',
    'Taskcup mengirim pesan ini melalui server SMTP yang telah dikonfigurasi.', 'Dihapus', 'Waktu kerja dicatat',
    'Informasi', 'Catatan', 'Peringatan',
    'Berhasil', 'Kesalahan', 'Otomatisasi Taskcup gagal',
    'Aturan milik Anda tidak dapat diselesaikan. Periksa log audit otomatisasi.', 'Otomatisasi Taskcup dijeda', 'Aturan milik Anda dijeda karena akses Anda ke proyek berubah.',
    'Pemakaian otomatisasi Taskcup', 'Otomatisasi telah menggunakan {threshold}% dari kuota bulanan.',
  ],
  fa: [
    'پیوست‌ها اضافه شدند', 'پیوست‌ها حذف شدند', 'خلاصه',
    'توضیحات', 'نوع', 'وضعیت',
    'اولویت', 'مسئول', 'گزارش‌دهنده',
    'مورد کاری والد', 'برچسب‌ها', 'موعد انجام',
    'زمان رسیدگی', 'نتیجهٔ رسیدگی', 'امتیاز استوری',
    'نسخه‌های اصلاح', 'نسخه‌های تحت تأثیر', 'کلید مورد کاری',
    'پروژه', 'زمان بایگانی', 'زمان حذف',
    'برآورد اولیه', 'برآورد باقی‌مانده', 'تیم',
    'زمان صرف‌شده', 'زمان آغاز', 'زمان ایجاد',
    'زمان به‌روزرسانی', 'شمارهٔ مورد کاری', 'ایمیل آزمایشی Taskcup',
    'Taskcup این پیام را از طریق سرور SMTP تنظیم‌شده فرستاد.', 'برداشته‌شده', 'زمان کار ثبت شد',
    'اطلاعات', 'یادداشت', 'هشدار',
    'موفق', 'خطا', 'خودکارسازی Taskcup ناموفق بود',
    'اجرای یکی از قواعد شما کامل نشد. گزارش ممیزی خودکارسازی را بررسی کنید.', 'خودکارسازی Taskcup متوقف شد', 'یکی از قواعد شما به دلیل تغییر دسترسی‌تان به پروژه متوقف شد.',
    'مصرف خودکارسازی Taskcup', 'خودکارسازی {threshold}٪ از سهمیهٔ ماهانه را مصرف کرده است.',
  ],
};
const index = new Map<string, number>(localizationKeys.map((key, position) => [key, position]));

export function localizationText(locale: AppLocale, key: string): string | undefined {
  const position = index.get(key);
  return position === undefined
    ? searchFieldLabel(locale, key) ?? extensionFieldLabel(locale, key) ?? planningFieldLabel(locale, key)
      ?? siteExportText(locale, key) ?? pluginRequestMailText(locale, key) ?? surfaceNoticeText(locale, key)
    : messages[locale][position];
}
