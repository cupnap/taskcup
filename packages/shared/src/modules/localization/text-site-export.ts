import type {AppLocale} from './schemas';

const keys = [
  'notice.site-export.backup-failed.subject', 'notice.site-export.backup-failed.body',
  'notice.site-export.import-completed.subject', 'notice.site-export.import-completed.body',
  'site-export.project.importedValue',
] as const;
type Text = readonly [string, string, string, string, string];

const english: Text = [
  'Taskcup backup failed', 'Review the backup history in system administration for details.',
  'Taskcup project transfer completed', 'Review the result in the transfer section of the project settings.', 'Imported',
];
const messages: Record<AppLocale, Text> = {
  en: english,
  ru: ['Сбой резервного копирования Taskcup', 'Подробности доступны в истории резервных копий в разделе администрирования.',
    'Перенос проекта Taskcup завершён', 'Результат доступен в разделе переноса проекта в его настройках.', 'Импортирована'],
  cs: ['Zálohování Taskcupu se nezdařilo', 'Podrobnosti najdete v historii záloh ve správě systému.',
    'Přenos projektu v Taskcupu byl dokončen', 'Výsledek najdete v části Přenos v nastavení projektu.', 'Importováno'],
  de: ['Taskcup-Backup fehlgeschlagen', 'Details finden Sie im Backup-Verlauf in der Systemadministration.',
    'Taskcup-Projektübertragung abgeschlossen', 'Prüfen Sie das Ergebnis im Bereich „Übertragung“ der Projekteinstellungen.', 'Importiert'],
  es: ['Falló la copia de seguridad de Taskcup', 'Consulta el historial de copias de seguridad en la administración del sistema.',
    'Se completó la transferencia del proyecto de Taskcup', 'Consulta el resultado en la sección de transferencia de la configuración del proyecto.', 'Importada'],
  fr: ['Échec de la sauvegarde de Taskcup', 'Consultez l’historique des sauvegardes dans l’administration du système.',
    'Transfert du projet Taskcup terminé', 'Consultez le résultat dans la section Transfert des paramètres du projet.', 'Importé'],
  it: ['Backup di Taskcup non riuscito', 'Per i dettagli, consulta la cronologia dei backup nell’amministrazione di sistema.',
    'Trasferimento del progetto Taskcup completato', 'Consulta il risultato nella sezione Trasferimento delle impostazioni del progetto.', 'Importata'],
  ja: ['Taskcup のバックアップに失敗しました', '詳細については、システム管理のバックアップ履歴を確認してください。',
    'Taskcup のプロジェクトの転送が完了しました', 'プロジェクト設定の移行セクションで結果を確認してください。', 'インポート済み'],
  nl: ['Back-up van Taskcup mislukt', 'Raadpleeg voor meer informatie de back-upgeschiedenis in het systeembeheer.',
    'Overdracht van het Taskcup-project voltooid', 'Bekijk het resultaat in het onderdeel Overdracht van de projectinstellingen.', 'Geïmporteerd'],
  pl: ['Nie udało się utworzyć kopii zapasowej Taskcupu', 'Szczegóły znajdziesz w historii kopii zapasowych w panelu administracji systemem.',
    'Zakończono przenoszenie projektu Taskcupu', 'Wynik znajdziesz w sekcji przenoszenia w ustawieniach projektu.', 'Zaimportowano'],
  'pt-BR': ['Falha no backup do Taskcup', 'Consulte o histórico de backups na administração do sistema para ver os detalhes.',
    'Transferência do projeto do Taskcup concluída', 'Confira o resultado na seção de transferência das configurações do projeto.', 'Importada'],
  tr: ['Taskcup yedeklemesi başarısız oldu', 'Ayrıntılar için sistem yönetimindeki yedekleme geçmişine bakın.',
    'Taskcup projesinin aktarımı tamamlandı', 'Proje ayarlarındaki aktarım bölümünden sonucu inceleyin.', 'İçe aktarıldı'],
  'zh-CN': ['Taskcup 备份失败', '请查看系统管理中的备份历史记录以了解详情。',
    'Taskcup 项目迁移已完成', '请在项目设置的迁移部分查看结果。', '已导入'],
  id: [
    'Pencadangan Taskcup gagal', 'Lihat riwayat pencadangan di administrasi sistem untuk mengetahui detailnya.', 'Pemindahan proyek Taskcup selesai',
    'Periksa hasilnya di bagian pemindahan pada pengaturan proyek.', 'Diimpor',
  ],
  fa: [
    'پشتیبان‌گیری Taskcup ناموفق بود', 'جزئیات را در تاریخچهٔ پشتیبان‌گیری در مدیریت سامانه ببینید.', 'انتقال پروژهٔ Taskcup کامل شد',
    'نتیجه را در بخش انتقال در تنظیمات پروژه بررسی کنید.', 'واردشده',
  ],
};

const positions = new Map<string, number>(keys.map((key, index) => [key, index]));

export function siteExportText(locale: AppLocale, key: string) {
  const index = positions.get(key);
  return index === undefined ? undefined : messages[locale][index];
}
