import type {AppLocale, NotificationKind} from '@taskcup/shared';

const kinds = [
  'created', 'assigned', 'statusChanged', 'commented', 'updated', 'mentioned',
  'sprintStarted', 'sprintCompleted', 'versionReleased', 'versionApprovalRequested',
  'resolved', 'closed', 'reopened', 'deleted', 'moved', 'commentEdited', 'commentDeleted',
  'worklogCreated', 'worklogUpdated', 'worklogDeleted', 'customEvent',
] as const satisfies readonly NotificationKind[];
type Texts<Keys extends readonly string[]> = {readonly [Index in keyof Keys]: string};
type NotificationMessages = Texts<typeof kinds>;
const english: NotificationMessages = ["Issue created", "Assignment changed", "Status changed", "Comment added", "Fields updated", "Mentioned", "Sprint started", "Sprint completed", "Version released", "Release approval requested", "Issue resolved", "Issue closed", "Issue reopened", "Issue deleted", "Issue moved", "Comment edited", "Comment deleted", "Work logged", "Worklog updated", "Worklog deleted", "Custom event"];

const messages: Record<AppLocale, NotificationMessages> = {
  en: english,
  ru: ["Задача создана",
    "Изменился исполнитель", "Изменился статус", "Добавлен комментарий", "Изменены поля", "Упоминание", "Спринт начался", "Спринт завершился", "Версия выпущена", "Запрошено согласование релиза", "Задача решена", "Задача закрыта", "Задача переоткрыта", "Задача удалена", "Задача перенесена", "Комментарий изменён", "Комментарий удалён", "Записано время", "Запись о работе изменена", "Запись о работе удалена", "Пользовательское событие"],
  cs: ['Úloha vytvořena',
    'Řešitel změněn', 'Stav změněn', 'Komentář přidán', 'Pole aktualizována', 'Zmínka', 'Sprint zahájen', 'Sprint dokončen', 'Verze vydána', 'Vyžádáno schválení verze', "Úloha vyřešena", "Úloha uzavřena", "Úloha znovu otevřena", "Úloha odstraněna", "Úloha přesunuta", "Komentář upraven", "Komentář odstraněn", "Práce zaznamenána", "Záznam práce upraven", "Záznam práce byl smazán", "Vlastní událost"],
  de: ['Vorgang erstellt',
    'Zuständigkeit geändert', 'Status geändert', 'Kommentar hinzugefügt', 'Felder aktualisiert', 'Sie wurden erwähnt', 'Sprint gestartet', 'Sprint abgeschlossen', 'Version veröffentlicht', 'Release-Freigabe angefordert', "Vorgang gelöst", "Vorgang geschlossen", "Vorgang wieder geöffnet", "Vorgang gelöscht", "Vorgang verschoben", "Kommentar bearbeitet", "Kommentar gelöscht", "Zeit erfasst", "Zeiteintrag aktualisiert", "Zeiteintrag gelöscht", "Benutzerdefiniertes Ereignis"],
  es: ['Incidencia creada',
    'Asignación cambiada', 'Estado cambiado', 'Comentario añadido', 'Campos actualizados', 'Se te ha mencionado', 'Sprint iniciado', 'Sprint completado', 'Versión publicada', 'Se ha solicitado la aprobación del lanzamiento', "Incidencia resuelta", "Incidencia cerrada", "Incidencia reabierta", "Incidencia eliminada", "Incidencia movida", "Comentario editado", "Comentario eliminado", "Trabajo registrado", "Registro de trabajo actualizado", "Registro de trabajo eliminado", "Evento personalizado"],
  fr: ['Ticket créé',
    'Attribution modifiée', 'État modifié', 'Commentaire ajouté', 'Champs mis à jour', 'Mention', 'Sprint commencé', 'Sprint terminé', 'Version publiée', 'Approbation de la publication demandée', "Ticket résolu", "Ticket fermé", "Ticket rouvert", "Ticket supprimé", "Ticket déplacé", "Commentaire modifié", "Commentaire supprimé", "Temps de travail enregistré", "Saisie de temps modifiée", "Saisie de temps supprimée", "Événement personnalisé"],
  it: ['Attività creata',
    'Assegnazione modificata', 'Stato modificato', 'Commento aggiunto', 'Campi aggiornati', 'Sei stato menzionato', 'Sprint avviato', 'Sprint completato', 'Versione rilasciata', 'Richiesta di approvazione della pubblicazione', "Attività risolta", "Attività chiusa", "Attività riaperta", "Attività eliminata", "Attività spostata", "Commento modificato", "Commento eliminato", "Lavoro registrato", "Registrazione del lavoro aggiornata", "Registrazione del lavoro eliminata", "Evento personalizzato"],
  ja: ['課題を作成しました',
    '担当者が変更されました', 'ステータスが変更されました', 'コメントが追加されました', 'フィールドが更新されました', 'メンションされました', 'スプリントが開始されました', 'スプリントが完了しました', 'バージョンがリリースされました', 'リリースの承認がリクエストされました', "課題が解決されました", "課題がクローズされました", "課題が再開されました", "課題が削除されました", "課題が移動されました", "コメントが編集されました", "コメントが削除されました", "作業時間が記録されました", "作業ログが更新されました", "作業ログが削除されました", "カスタムイベント"],
  nl: ['Werkitem aangemaakt',
    'Toewijzing gewijzigd', 'Status gewijzigd', 'Opmerking toegevoegd', 'Velden bijgewerkt', 'Vermelding', 'Sprint gestart', 'Sprint voltooid', 'Versie uitgebracht', 'Goedkeuring voor release gevraagd', "Werkitem opgelost", "Werkitem gesloten", "Werkitem heropend", "Werkitem verwijderd", "Werkitem verplaatst", "Opmerking bewerkt", "Opmerking verwijderd", "Werk geregistreerd", "Werklog bijgewerkt", "Werklog verwijderd", "Aangepaste gebeurtenis"],
  pl: ['Utworzono zgłoszenie',
    'Zmieniono przypisanie', 'Zmieniono status', 'Dodano komentarz', 'Zaktualizowano pola', 'Wzmianka', 'Sprint rozpoczęty', 'Sprint ukończony', 'Wydano wersję', 'Poproszono o zatwierdzenie wydania', "Rozwiązano zgłoszenie", "Zamknięto zgłoszenie", "Ponownie otwarto zgłoszenie", "Usunięto zgłoszenie", "Przeniesiono zgłoszenie", "Komentarz zmieniony", "Komentarz został usunięty", "Zarejestrowano czas pracy", "Zaktualizowano wpis czasu pracy", "Usunięto wpis czasu pracy", "Zdarzenie niestandardowe"],
  'pt-BR': ['Item criado',
    'Atribuição alterada', 'Status alterado', 'Comentário adicionado', 'Campos atualizados', 'Menção', 'Sprint iniciada', 'Sprint concluída', 'Versão lançada', 'Aprovação do lançamento solicitada', "Item resolvido", "Item encerrado", "Item reaberto", "Item excluído", "Item movido", "Comentário editado", "Comentário excluído", "Trabalho registrado", "Registro de trabalho atualizado", "Registro de trabalho excluído", "Evento personalizado"],
  tr: ['İş kaydı oluşturuldu',
    'Atanan kişi değiştirildi', 'Durum değiştirildi', 'Yorum eklendi', 'Alanlar güncellendi', 'Bahsedildi', 'Sprint başladı', 'Sprint tamamlandı', 'Sürüm yayımlandı', 'Sürüm onayı istendi', "İş kaydı çözüldü", "İş kaydı kapatıldı", "İş kaydı yeniden açıldı", "İş kaydı silindi", "İş kaydı taşındı", "Yorum düzenlendi", "Yorum silindi", "Çalışma süresi kaydedildi", "Çalışma kaydı güncellendi", "Çalışma kaydı silindi", "Özel olay"],
  'zh-CN': ['事项已创建',
    '经办人已更改', '状态已更改', '评论已添加', '字段已更新', '你被提及', '冲刺已开始', '冲刺已完成', '版本已发布', '已请求批准发布', "事项已解决", "事项已关闭", "事项已重新打开", "事项已删除", "事项已移动", "评论已编辑", "评论已删除", "已记录工时", "工作日志已更新", "工作日志已删除", "自定义事件"],
  id: [
    'Tugas dibuat', 'Penanggung jawab berubah', 'Status berubah',
    'Komentar ditambahkan', 'Bidang diperbarui', 'Anda disebut',
    'Sprint dimulai', 'Sprint selesai', 'Versi dirilis',
    'Persetujuan rilis diminta', 'Tugas diselesaikan', 'Tugas ditutup',
    'Tugas dibuka kembali', 'Tugas dihapus', 'Tugas dipindahkan',
    'Komentar diedit', 'Komentar dihapus', 'Waktu kerja dicatat',
    'Catatan waktu kerja diperbarui', 'Catatan waktu kerja dihapus', 'Peristiwa khusus',
  ],
  fa: [
    'کار ایجاد شد', 'مسئول تغییر کرد', 'وضعیت تغییر کرد',
    'نظر اضافه شد', 'فیلدها به‌روز شدند', 'از شما نام برده شد',
    'اسپرینت آغاز شد', 'اسپرینت پایان یافت', 'نسخه منتشر شد',
    'تأیید انتشار درخواست شد', 'به کار رسیدگی شد', 'کار بسته شد',
    'کار دوباره باز شد', 'کار حذف شد', 'کار منتقل شد',
    'نظر ویرایش شد', 'نظر حذف شد', 'زمان کار ثبت شد',
    'ثبت زمان کار به‌روز شد', 'ثبت زمان کار حذف شد', 'رویداد سفارشی',
  ],
};

export function notificationMailLabel(locale: AppLocale, kind: NotificationKind, fallback: string = kind) {
  return messages[locale][kinds.indexOf(kind)] ?? fallback;
}
