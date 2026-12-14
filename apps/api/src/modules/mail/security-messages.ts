import type {AppLocale} from '@taskcup/shared';
import {jaTrZhSecurity} from './security-ja-tr-zh';
import {csNlPlSecurity} from './security-cs-nl-pl';
import {deEsFrItPtSecurity} from './security-de-es-fr-it-pt';

const keys = [
  'invitation.subject', 'invitation.body', 'password-reset.subject', 'password-reset.body',
  'token-verification.subject', 'token-verification.body', 'sso-grace.subject', 'sso-grace.body',
  'sso-claimed.subject', 'sso-claimed.body', 'sso-released.subject', 'sso-released.body',
  'new-device.subject', 'password-changed.subject', 'token-created.subject', 'factor-changed.subject',
  'oauth-refresh-reuse.subject', 'oauth-code-reuse.subject', 'factor-reset.subject', 'factor-reset.body',
  'security-settings.body', 'oauth-reuse.body',
] as const;
type Texts<Keys extends readonly string[]> = {readonly [Index in keyof Keys]: string};
const messages: Record<AppLocale, Texts<typeof keys>> = {
  en: [
    'You’re invited to Taskcup',
    'Open the link within seven days to set a password and sign in.',
    'Reset your Taskcup password',
    'Open the link within an hour. If you did not request a reset, ignore this email.',
    'Verify your Taskcup identity',
    'Enter this code in your open Taskcup session. It expires after 10 minutes.',
    'Taskcup domain verification needs attention',
    'The DNS TXT record for {domain} is missing. Restore it before {date} UTC to keep control of the domain.',
    'Your Taskcup account is managed by your organization',
    'Your organization verified ownership of {domain} and now manages your Taskcup account.',
    'Your Taskcup account is no longer managed',
    'Your organization has released accounts in the {domain} domain.',
    'New device signed in to Taskcup',
    'Your Taskcup password was changed',
    'A Taskcup API token was created',
    'A Taskcup sign-in method was changed',
    'Taskcup revoked application access after refresh token reuse',
    'Taskcup revoked application access after authorization code reuse',
    'Your Taskcup two-step verification was reset',
    'An administrator reset your two-step verification. Set it up again at your next sign-in or in your security settings.',
    'If this was not you, open your account’s security settings.',
    'Taskcup detected reuse of an application credential and revoked the issued tokens. Review your connected applications in your profile.',
  ],
  ru: [
    'Приглашение в Taskcup',
    'Откройте ссылку в течение семи дней, чтобы создать пароль и войти.',
    'Сброс пароля Taskcup',
    'Перейдите по ссылке в течение часа. Если вы не запрашивали сброс, проигнорируйте письмо.',
    'Подтвердите личность в Taskcup',
    'Введите этот код в открытой сессии Taskcup. Код действует 10 минут.',
    'Требуется подтверждение домена Taskcup',
    'Для домена {domain} не найдена запись DNS TXT. Восстановите её до {date} UTC, чтобы сохранить управление доменом.',
    'Ваша учётная запись Taskcup под управлением организации',
    'Организация подтвердила владение доменом {domain} и теперь управляет вашей учётной записью Taskcup.',
    'Ваша учётная запись Taskcup освобождена от управления организацией',
    'Организация прекратила управление учётными записями домена {domain}.',
    'Вход в Taskcup с нового устройства',
    'Пароль Taskcup изменён',
    'Создан токен API Taskcup',
    'Изменён способ входа в Taskcup',
    'Доступ приложения отозван из-за повторного использования токена',
    'Доступ приложения отозван из-за повторного использования кода',
    'Двухэтапная проверка Taskcup сброшена',
    'Администратор сбросил вашу двухэтапную проверку. Настройте её заново при следующем входе или в настройках безопасности.',
    'Если вы этого не делали, откройте настройки безопасности учётной записи.',
    'Taskcup обнаружил повторное использование учётных данных приложения и отозвал выданные токены. Проверьте доступы приложений в профиле.',
  ],
  ...jaTrZhSecurity, ...csNlPlSecurity, ...deEsFrItPtSecurity,
  id: [
    'Anda diundang ke Taskcup', 'Buka tautan dalam tujuh hari untuk membuat kata sandi dan login.', 'Atur ulang kata sandi Taskcup Anda',
    'Buka tautan dalam satu jam. Abaikan email ini jika Anda tidak meminta pengaturan ulang.', 'Verifikasi identitas Taskcup Anda', 'Masukkan kode ini di sesi Taskcup yang sedang terbuka. Kode kedaluwarsa setelah 10 menit.',
    'Verifikasi domain Taskcup perlu diperiksa', 'Catatan TXT DNS untuk {domain} tidak ditemukan. Pulihkan sebelum {date} UTC agar kendali atas domain tetap terjaga.', 'Akun Taskcup Anda dikelola oleh organisasi Anda',
    'Organisasi Anda sudah memverifikasi kepemilikan {domain} dan kini mengelola akun Taskcup Anda.', 'Akun Taskcup Anda tidak lagi dikelola organisasi', 'Organisasi Anda telah berhenti mengelola akun dalam domain {domain}.',
    'Perangkat baru login ke Taskcup', 'Kata sandi Taskcup Anda diubah', 'Token API Taskcup dibuat',
    'Metode login Taskcup diubah', 'Taskcup mencabut akses aplikasi karena token penyegaran digunakan kembali', 'Taskcup mencabut akses aplikasi karena kode otorisasi digunakan kembali',
    'Verifikasi dua langkah Taskcup Anda diatur ulang', 'Administrator mengatur ulang verifikasi dua langkah Anda. Siapkan kembali saat login berikutnya atau di pengaturan keamanan.', 'Jika Anda tidak melakukan tindakan ini, buka pengaturan keamanan akun Anda.',
    'Taskcup mendeteksi penggunaan ulang kredensial aplikasi dan mencabut token yang diterbitkan. Tinjau aplikasi tertaut di profil Anda.',
  ],
  fa: [
    'دعوت به Taskcup', 'برای تعیین گذرواژه و ورود، پیوند را ظرف هفت روز باز کنید.', 'بازنشانی گذرواژهٔ Taskcup',
    'پیوند را ظرف یک ساعت باز کنید. اگر درخواست بازنشانی نداده‌اید، این ایمیل را نادیده بگیرید.', 'تأیید هویت در Taskcup', 'این کد را در نشست باز Taskcup وارد کنید. اعتبار آن پس از 10 دقیقه پایان می‌یابد.',
    'تأیید دامنهٔ Taskcup نیاز به بررسی دارد', 'رکورد TXT در DNS برای {domain} پیدا نشد. برای حفظ کنترل دامنه، آن را پیش از {date} به وقت UTC بازیابی کنید.', 'سازمان شما حساب Taskcup شما را مدیریت می‌کند',
    'سازمان شما مالکیت {domain} را تأیید کرده و اکنون حساب Taskcup شما را مدیریت می‌کند.', 'حساب Taskcup شما دیگر تحت مدیریت سازمان نیست', 'سازمان شما مدیریت حساب‌های دامنهٔ {domain} را متوقف کرده است.',
    'ورود به Taskcup از دستگاهی تازه', 'گذرواژهٔ Taskcup شما تغییر کرد', 'توکن API در Taskcup ایجاد شد',
    'روش ورود به Taskcup تغییر کرد', 'Taskcup پس از استفادهٔ دوباره از توکن نوسازی، دسترسی برنامه را لغو کرد', 'Taskcup پس از استفادهٔ دوباره از کد مجوز، دسترسی برنامه را لغو کرد',
    'تأیید دومرحله‌ای شما در Taskcup بازنشانی شد', 'مدیر سامانه تأیید دومرحله‌ای شما را بازنشانی کرد. در ورود بعدی یا در تنظیمات امنیتی، دوباره آن را راه‌اندازی کنید.', 'اگر شما این کار را انجام نداده‌اید، تنظیمات امنیتی حساب خود را باز کنید.',
    'Taskcup استفادهٔ دوباره از اطلاعات احراز هویت برنامه را تشخیص داد و توکن‌های صادرشده را لغو کرد. برنامه‌های متصل را در نمایهٔ خود بررسی کنید.',
  ],
};
const commonBodies: Readonly<Record<string, typeof keys[number]>> = {
  'new-device.body': 'security-settings.body',
  'password-changed.body': 'security-settings.body',
  'token-created.body': 'security-settings.body',
  'factor-changed.body': 'security-settings.body',
  'oauth-refresh-reuse.body': 'oauth-reuse.body',
  'oauth-code-reuse.body': 'oauth-reuse.body',
};
const positions = new Map<string, number>(keys.map((key, index) => [key, index]));

export function securityMailText(locale: AppLocale, key: string) {
  if (!key.startsWith('security.')) return;
  const suffix = key.slice('security.'.length);
  return messages[locale][positions.get(commonBodies[suffix] ?? suffix) ?? -1];
}
