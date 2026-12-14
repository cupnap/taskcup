import {localeDirection, formatIcuMessage, localizationText, type AppLocale, type RegionalFormats} from '@taskcup/shared';
import {accountMailText} from './account-messages';
import {securityMailText} from './security-messages';
import {incomingMailText} from './incoming-messages';

const commonKeys: readonly string[] = [
  'digest', 'openIssue', 'openBoard', 'openRelease', 'preferences', 'readMore', 'openComment', 'reply', 'summary',
];
type Common = readonly [string, string, string, string, string, string, string, string, string];
const english: Common = ["Taskcup daily digest", "Open issue", "Open board", "Open release", "Notification settings", "Read more", "Open comment", "Reply to this email to add a comment to the issue.", "Work item updates"];
const common: Record<AppLocale, Common> = {
  en: english,
  ru: ["Дайджест Taskcup за день", "Открыть задачу", "Открыть доску", "Открыть релиз", "Настройки уведомлений", "Читать дальше", "Открыть комментарий", "Ответьте на это письмо, чтобы добавить комментарий к задаче.", "Обновления по задачам"],
  cs: ['Denní přehled Taskcupu', 'Otevřít úlohu', 'Otevřít tabuli', 'Otevřít verzi', 'Nastavení oznámení', 'Číst dále', 'Otevřít komentář', 'Odpovědí na tento e-mail přidáte komentář k úloze.', "Aktualizace úloh"],
  de: ['Taskcup-Tagesübersicht', 'Vorgang öffnen', 'Board öffnen', 'Release öffnen', 'Benachrichtigungseinstellungen', 'Weiterlesen', 'Kommentar öffnen', 'Antworten Sie auf diese E-Mail, um dem Vorgang einen Kommentar hinzuzufügen.', "Vorgangsaktualisierungen"],
  es: ['Resumen diario de Taskcup', 'Abrir incidencia', 'Abrir tablero', 'Abrir lanzamiento', 'Configuración de notificaciones', 'Leer más', 'Abrir comentario', 'Responde a este correo para añadir un comentario a la incidencia.', "Actualizaciones de incidencias"],
  fr: ['Récapitulatif quotidien de Taskcup', 'Ouvrir le ticket', 'Ouvrir le tableau', 'Ouvrir la publication', 'Paramètres de notification', 'Lire la suite', 'Ouvrir le commentaire', 'Répondez à cet e-mail pour ajouter un commentaire au ticket.', "Mises à jour des tickets"],
  it: ['Riepilogo giornaliero di Taskcup', 'Apri attività', 'Apri bacheca', 'Apri pubblicazione', 'Impostazioni delle notifiche', 'Continua a leggere', 'Apri commento', 'Rispondi a questa email per aggiungere un commento all’attività.', "Aggiornamenti delle attività"],
  ja: ['Taskcup の日次ダイジェスト', '課題を開く', 'ボードを開く', 'リリースを開く', '通知設定', '続きを読む', 'コメントを開く', 'このメールに返信すると課題にコメントが追加されます。', "課題の更新"],
  nl: ['Dagoverzicht van Taskcup', 'Werkitem openen', 'Bord openen', 'Release openen', 'Meldingsinstellingen', 'Meer lezen', 'Opmerking openen', 'Beantwoord deze e-mail om een opmerking aan het werkitem toe te voegen.', "Werkitemupdates"],
  pl: ['Dzienne podsumowanie Taskcupu', 'Otwórz zgłoszenie', 'Otwórz tablicę', 'Otwórz wydanie', 'Ustawienia powiadomień', 'Czytaj dalej', 'Otwórz komentarz', 'Odpowiedz na tę wiadomość, aby dodać komentarz do zgłoszenia.', "Aktualizacje zgłoszeń"],
  'pt-BR': ['Resumo diário do Taskcup', 'Abrir item', 'Abrir quadro', 'Abrir lançamento', 'Configurações de notificações', 'Ler mais', 'Abrir comentário', 'Responda a este e-mail para adicionar um comentário ao item.', "Atualizações de itens"],
  tr: ['Taskcup günlük özeti', 'İş kaydını aç', 'Panoyu aç', 'Sürümü aç', 'Bildirim ayarları', 'Devamını oku', 'Yorumu aç', 'İş kaydına yorum eklemek için bu e-postayı yanıtlayın.', "İş kaydı güncellemeleri"],
  'zh-CN': ['Taskcup 每日摘要', '打开事项', '打开看板', '打开发布版本', '通知设置', '阅读更多', '打开评论', '回复此邮件即可为事项添加评论。', "事项更新"],
  id: [
    'Ringkasan harian Taskcup', 'Buka tugas', 'Buka papan',
    'Buka rilis', 'Pengaturan notifikasi', 'Baca selengkapnya',
    'Buka komentar', 'Balas email ini untuk menambahkan komentar pada tugas.', 'Pembaruan tugas',
  ],
  fa: [
    'خلاصهٔ روزانهٔ Taskcup', 'باز کردن کار', 'باز کردن تابلو',
    'باز کردن انتشار', 'تنظیمات اعلان‌ها', 'خواندن ادامه',
    'باز کردن نظر', 'برای افزودن نظر به کار، به این ایمیل پاسخ دهید.', 'به‌روزرسانی موارد کاری',
  ],
};

export type MailLanguage = {
  language: AppLocale;
  overlay?: Record<string, string> | null;
  regionalFormats?: RegionalFormats;
};
type MailArguments = Record<string, string | number>;

function builtInText(language: AppLocale, key: string) {
  return common[language][commonKeys.indexOf(key)] ?? accountMailText(language, key) ?? securityMailText(language, key) ??
    incomingMailText(language, key) ?? localizationText(language, key);
}

export function mailTranslator({language, overlay}: MailLanguage) {
  return (key: string, fallback = key, fields: MailArguments = {}) => {
    const pattern = overlay?.['mail.template.' + key];
    if (pattern) {
      try { return formatIcuMessage(pattern, language, fields); }
      catch { /* Fall back when a pack expects unavailable arguments. */ }
    }
    const stock = builtInText(language, key) ?? builtInText('en', key) ?? fallback;
    if (/\{\s*\w+\s*,/.test(stock)) return formatIcuMessage(stock, language, fields);
    return stock.replace(/\{(\w+)\}/g, (token, field: string) => Object.hasOwn(fields, field) ? String(fields[field]) : token);
  };
}

const entities: Record<string, string> = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
export const escapeMailHtml = (value: string) => value.replace(/[&<>"']/g, char => entities[char]!);
export const mailSubject = (value: string) => value.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
export function mailHtmlRoot(language: AppLocale) {
  return '<!doctype html><html lang="' + language + '"' + (localeDirection(language) === 'rtl' ? ' dir="rtl"' : '') + '>';
}
