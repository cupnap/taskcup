import type {AppLocale} from './schemas';

const keys = [
  "actors.system", "approval.state.pending", "approval.state.approved", "approval.state.declined",
  "approval.state.cancelled", "approval.openIssue", "goals.postUpdate", "plans.embed.issue",
  "plans.embed.start", "plans.embed.end", "approval.required", "goals.newUpdate",
  "goals.updateDigest", "goals.updateReminder", "goals.openUpdate", "plans.embed.open",
] as const;
type Texts<Keys extends readonly string[]> = {readonly [Index in keyof Keys]: string};
type Row = Texts<typeof keys>;

const english: Row = [
  "System", "Pending", "Approved", "Declined",
  "Cancelled", "Open work item", "Post an update", "Work item",
  "Start", "End", "Your approval is required", "New Taskcup status update",
  "Taskcup status update digest", "Taskcup status update reminder", "Open update", "Open plan",
];
const messages: Record<AppLocale, Row> = {
  en: english,
  cs: [
    "Systém", "Čeká na rozhodnutí", "Schváleno", "Odmítnuto",
    "Zrušeno", "Otevřít úlohu", "Zveřejnit aktualizaci", "Úloha",
    "Datum zahájení", "Datum ukončení", "Je vyžadováno vaše schválení", "Nová aktualizace stavu v Taskcupu",
    "Přehled aktualizací stavu v Taskcupu", "Připomenutí aktualizace stavu v Taskcupu", "Otevřít aktualizaci", "Otevřít plán",
  ],
  de: [
    "System", "Ausstehend", "Genehmigt", "Abgelehnt",
    "Abgebrochen", "Vorgang öffnen", "Ein Update veröffentlichen", "Vorgang",
    "Startdatum", "Enddatum", "Ihre Genehmigung ist erforderlich", "Neue Statusaktualisierung in Taskcup",
    "Übersicht der Statusaktualisierungen in Taskcup", "Erinnerung an die Statusaktualisierung in Taskcup", "Aktualisierung öffnen", "Plan öffnen",
  ],
  es: [
    "Sistema", "Pendiente", "Aprobado", "Rechazado",
    "Cancelado", "Abrir incidencia", "Publicar una actualización", "Incidencia",
    "Fecha de inicio", "Fecha final", "Se necesita tu aprobación", "Nueva actualización de estado en Taskcup",
    "Resumen de actualizaciones de estado de Taskcup", "Recordatorio de actualización de estado de Taskcup", "Abrir actualización", "Abrir plan",
  ],
  fr: [
    "Système", "En attente", "Approuvé", "Refusé",
    "Annulé", "Ouvrir le ticket", "Publier une mise à jour", "Ticket",
    "Date de début", "Date de fin", "Votre approbation est requise", "Nouvelle mise à jour d’état dans Taskcup",
    "Récapitulatif des mises à jour d’état de Taskcup", "Rappel de mise à jour d’état dans Taskcup", "Ouvrir la mise à jour", "Ouvrir le plan",
  ],
  it: [
    "Sistema", "In attesa", "Approvato", "Rifiutato",
    "Annullato", "Apri attività", "Pubblica un aggiornamento", "Attività",
    "Data di inizio", "Data di fine", "È richiesta la tua approvazione", "Nuovo aggiornamento di stato in Taskcup",
    "Riepilogo degli aggiornamenti di stato di Taskcup", "Promemoria per l’aggiornamento di stato in Taskcup", "Apri l’aggiornamento", "Apri il piano",
  ],
  ja: [
    "システム", "承認待ち", "承認済み", "却下済み",
    "キャンセル済み", "課題を開く", "更新を投稿する", "課題",
    "開始日", "終了日", "あなたの承認が必要です", "Taskcup の新しいステータス更新",
    "Taskcup のステータス更新の概要", "Taskcup のステータス更新リマインダー", "更新を開く", "プランを開く",
  ],
  nl: [
    "Systeem", "In behandeling", "Goedgekeurd", "Afgewezen",
    "Geannuleerd", "Werkitem openen", "Een update publiceren", "Werkitem",
    "Begindatum", "Einddatum", "Je goedkeuring is vereist", "Nieuwe statusupdate in Taskcup",
    "Overzicht van statusupdates in Taskcup", "Herinnering voor een statusupdate in Taskcup", "Update openen", "Plan openen",
  ],
  pl: [
    "System", "W oczekiwaniu", "Zatwierdzone", "Odrzucone",
    "Odwołane", "Otwórz zgłoszenie", "Opublikuj aktualizację", "Zgłoszenie",
    "Data rozpoczęcia", "Data zakończenia", "Wymagane jest Twoje zatwierdzenie", "Nowa aktualizacja statusu w Taskcupie",
    "Podsumowanie aktualizacji statusu w Taskcupie", "Przypomnienie o aktualizacji statusu w Taskcupie", "Otwórz aktualizację", "Otwórz plan",
  ],
  'pt-BR': [
    "Sistema", "Pendente", "Aprovado", "Recusado",
    "Cancelado", "Abrir item", "Publicar uma atualização", "Item",
    "Data de início", "Data de término", "Sua aprovação é necessária", "Nova atualização de status no Taskcup",
    "Resumo das atualizações de status do Taskcup", "Lembrete de atualização de status no Taskcup", "Abrir atualização", "Abrir plano",
  ],
  tr: [
    "Sistem", "Bekleyen", "Onaylandı", "Reddedildi",
    "İptal edildi", "İş kaydını aç", "Güncelleme yayınla", "İş kaydı",
    "Başlangıç tarihi", "Bitiş tarihi", "Onayınız gerekiyor", "Taskcup’ta yeni durum güncellemesi",
    "Taskcup durum güncellemeleri özeti", "Taskcup durum güncellemesi hatırlatıcısı", "Güncellemeyi aç", "Planı aç",
  ],
  'zh-CN': [
    "系统", "待处理", "已批准", "已拒绝",
    "已取消", "打开事项", "发布更新", "事项",
    "开始日期", "结束日期", "需要你审批", "Taskcup 有新的状态更新",
    "Taskcup 状态更新摘要", "Taskcup 状态更新提醒", "打开更新", "打开计划",
  ],
  ru: [
    "Система", "Ожидает решения", "Одобрено", "Отклонено",
    "Отменено", "Открыть задачу", "Опубликовать обновление", "Задача",
    "Начало", "Окончание", "Требуется ваше согласование", "Новое обновление статуса в Taskcup",
    "Сводка обновлений Taskcup", "Пора обновить статус в Taskcup", "Открыть обновление", "Открыть план",
  ],
  id: [
    'Sistem', 'Menunggu', 'Disetujui',
    'Ditolak', 'Dibatalkan', 'Buka tugas',
    'Kirim pembaruan', 'Tugas', 'Mulai',
    'Selesai', 'Persetujuan Anda diperlukan', 'Pembaruan status Taskcup baru',
    'Ringkasan pembaruan status Taskcup', 'Pengingat pembaruan status Taskcup', 'Buka pembaruan',
    'Buka rencana',
  ],
  fa: [
    'سامانه', 'در انتظار', 'تأییدشده',
    'ردشده', 'لغوشده', 'باز کردن مورد کاری',
    'ارسال گزارش وضعیت', 'مورد کاری', 'آغاز',
    'پایان', 'تأیید شما لازم است', 'گزارش تازهٔ وضعیت Taskcup',
    'خلاصهٔ گزارش‌های وضعیت Taskcup', 'یادآوری گزارش وضعیت Taskcup', 'باز کردن گزارش وضعیت',
    'باز کردن برنامه',
  ],
};

const positions = new Map<string, number>(keys.map((key, index) => [key, index]));

export function surfaceNoticeText(locale: AppLocale, key: string): string | undefined {
  const position = positions.get(key);
  return position === undefined ? undefined : messages[locale][position];
}
