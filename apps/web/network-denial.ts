import type {IncomingHttpHeaders} from 'node:http';
import {localeDirection, matchLocale, type AppLocale} from '../../packages/shared/src/modules/localization/locale-tags.js';

export function isDocumentRequest(headers:IncomingHttpHeaders) {
  const destination=headers['sec-fetch-dest'];
  if (destination) return destination==='document'||destination==='iframe';
  return headers.accept?.split(',').some(media=>media.split(';')[0]?.trim()==='text/html')??false;
}

const copy = {
  en: ['Access from this network is blocked', 'Connect to an allowed network or contact your Taskcup administrator.', 'Try again'],
  es: ['El acceso desde esta red está bloqueado', 'Conéctate a una red permitida o contacta con tu administrador de Taskcup.', 'Volver a intentar'],
  de: ['Der Zugriff über dieses Netzwerk ist gesperrt', 'Verbinden Sie sich mit einem zugelassenen Netzwerk oder wenden Sie sich an Ihre Taskcup-Administration.', 'Erneut versuchen'],
  ja: ['このネットワークからはアクセスできません', '許可されたネットワークに接続するか、Taskcup の管理者にお問い合わせください。', '再試行'],
  fr: ['L’accès depuis ce réseau est bloqué', 'Connectez-vous à un réseau autorisé ou contactez votre administrateur Taskcup.', 'Réessayer'],
  'pt-BR': ['O acesso desta rede está bloqueado', 'Conecte-se a uma rede permitida ou fale com o administrador do Taskcup.', 'Tentar novamente'],
  ru: ['Доступ из этой сети закрыт', 'Подключитесь к разрешённой сети или обратитесь к администратору Taskcup.', 'Попробовать снова'],
  it: ['L’accesso da questa rete è bloccato', 'Collegati a una rete autorizzata o contatta l’amministratore di Taskcup.', 'Riprova'],
  nl: ['Toegang vanaf dit netwerk is geblokkeerd', 'Maak verbinding met een toegestaan netwerk of neem contact op met je Taskcup-beheerder.', 'Opnieuw proberen'],
  pl: ['Dostęp z tej sieci jest zablokowany', 'Połącz się z dozwoloną siecią lub skontaktuj się z administratorem Taskcup.', 'Spróbuj ponownie'],
  tr: ['Bu ağdan erişim engellendi', 'İzin verilen bir ağa bağlanın veya Taskcup yöneticinize başvurun.', 'Tekrar dene'],
  id: ['Akses dari jaringan ini diblokir', 'Sambungkan ke jaringan yang diizinkan atau hubungi administrator Taskcup Anda.', 'Coba lagi'],
  'zh-CN': ['此网络的访问已被阻止', '请连接到允许的网络，或联系 Taskcup 管理员。', '重试'],
  fa: ['دسترسی از این شبکه مسدود است', 'به یک شبکهٔ مجاز وصل شوید یا با مدیر Taskcup تماس بگیرید.', 'تلاش دوباره'],
  cs: ['Přístup z této sítě je zablokován', 'Připojte se k povolené síti nebo kontaktujte správce Taskcup.', 'Zkusit znovu'],
} satisfies Record<AppLocale, readonly [string, string, string]>;

function preferredLanguage(header: string | undefined): AppLocale {
  let selected: AppLocale = 'en';
  let best = 0;
  for (const item of (header ?? '').split(',')) {
    const match = /^\s*([\w-]+)\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(item);
    const locale = matchLocale(match?.[1]);
    const weight = Number(match?.[2] ?? 1);
    if (locale && weight > best) {
      selected = locale;
      best = weight;
    }
  }
  return selected;
}

export function deniedDocument(languageHeader:string|undefined) {
  const language=preferredLanguage(languageHeader);
  const [heading, help, retry] = copy[language];
  return `<!doctype html><html lang="${language}" dir="${localeDirection(language)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading} · Taskcup</title>
<style>
:root{color-scheme:light dark;--bg:#f7f8fa;--surface:#fff;--text:#182029;--muted:#5c6876;--border:#dbe0e6;--accent:#145b49;--ink:#fff;--ring:#1c8066}
@media(prefers-color-scheme:dark){:root{--bg:#15191d;--surface:#1c2227;--text:#edf1f3;--muted:#adb8bf;--border:#384149;--accent:#84d6b4;--ink:#112d23;--ring:#91dbb9}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}
header{padding:14px clamp(20px,4vw,48px);background:var(--surface);border-bottom:1px solid var(--border);font-weight:700}
main{max-width:34rem;margin:clamp(48px,14vh,144px) auto 0;padding:0 24px}small{font-weight:650;color:var(--muted)}
h1{font-size:clamp(25px,3vw,32px);line-height:1.2;margin:8px 0 12px}p{color:var(--muted);margin:0 0 24px}
a{display:inline-block;color:var(--ink);background:var(--accent);text-decoration:none;border-radius:5px;padding:9px 15px;font-weight:600;font-size:14px}
a:focus-visible{outline:3px solid var(--ring);outline-offset:3px}
</style></head><body><header>Taskcup</header><main><small>403</small><h1>${heading}</h1><p>${help}</p>
<a href="">${retry}</a></main></body></html>`;
}
