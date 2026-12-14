import type {AppLocale} from '@taskcup/shared';

const keys: readonly string[] = ['verification.subject', 'verification.body', 'share.subject', 'share.heading'];
type AccountMessages = readonly [string, string, string, string];

const messages: Record<AppLocale, AccountMessages> = {
  en: ['Verify your Taskcup email', 'Enter this code in Taskcup. The code expires after 20 minutes.', 'Work item shared with you: {key}', '{sender} shared a work item'],
  ru: ['Подтверждение почты Taskcup', 'Введите этот код в Taskcup. Код действует 20 минут.', 'Вам отправили задачу {key}', '{sender} поделился задачей'],
  cs: ['Ověřte svůj e-mail v Taskcupu', 'Zadejte tento kód v Taskcupu. Je platný 20 minut.', 'Byla s vámi sdílena úloha {key}', '{sender} sdílel(a) úlohu'],
  de: ['Bestätigen Sie Ihre Taskcup-E-Mail-Adresse', 'Geben Sie diesen Code in Taskcup ein. Er läuft nach 20 Minuten ab.', 'Vorgang {key} wurde mit Ihnen geteilt', '{sender} hat einen Vorgang geteilt'],
  es: ['Verifica tu correo de Taskcup', 'Introduce este código en Taskcup. Caduca en 20 minutos.', 'Se ha compartido contigo la incidencia {key}', '{sender} ha compartido una incidencia'],
  fr: ['Vérifiez votre adresse e-mail Taskcup', 'Saisissez ce code dans Taskcup. Il expire au bout de 20 minutes.', 'Le ticket {key} a été partagé avec vous', '{sender} a partagé un ticket'],
  it: ['Verifica il tuo indirizzo email di Taskcup', 'Inserisci questo codice in Taskcup. Scade dopo 20 minuti.', 'L’attività {key} è stata condivisa con te', '{sender} ha condiviso un’attività'],
  ja: ['Taskcup のメールアドレスを認証してください', 'このコードを Taskcup に入力してください。コードは 20 分後に無効になります。', '課題 {key} が共有されました', '{sender} さんが課題を共有しました'],
  nl: ['Verifieer je e-mailadres voor Taskcup', 'Voer deze code in Taskcup in. De code verloopt na 20 minuten.', 'Werkitem {key} is met je gedeeld', '{sender} heeft een werkitem gedeeld'],
  pl: ['Potwierdź swój adres e-mail w Taskcupie', 'Wpisz ten kod w Taskcupie. Kod wygasa po 20 minutach.', 'Udostępniono Ci zgłoszenie {key}', '{sender} udostępnił(a) zgłoszenie'],
  'pt-BR': ['Verifique seu e-mail do Taskcup', 'Digite este código no Taskcup. Ele expira em 20 minutos.', 'O item {key} foi compartilhado com você', '{sender} compartilhou um item'],
  tr: ['Taskcup e-posta adresinizi doğrulayın', 'Bu kodu Taskcup’a girin. Kodun süresi 20 dakika sonra dolar.', '{key} iş kaydı sizinle paylaşıldı', '{sender} bir iş kaydı paylaştı'],
  'zh-CN': ['验证你的 Taskcup 邮箱', '请在 Taskcup 中输入此验证码。验证码将在 20 分钟后失效。', '有人与你分享了事项 {key}', '{sender} 分享了一个事项'],
  id: [
    'Verifikasi email Taskcup Anda', 'Masukkan kode ini di Taskcup. Kode kedaluwarsa setelah 20 menit.', 'Tugas {key} dibagikan dengan Anda',
    '{sender} membagikan tugas',
  ],
  fa: [
    'تأیید ایمیل Taskcup شما', 'این کد را در Taskcup وارد کنید. اعتبار آن پس از 20 دقیقه پایان می‌یابد.', 'مورد کاری {key} با شما هم‌رسانی شد',
    '{sender} یک مورد کاری را هم‌رسانی کرد',
  ],
};

export function accountMailText(locale: AppLocale, key: string) {
  return messages[locale]?.[keys.indexOf(key)];
}
