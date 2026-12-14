import type {AppLocale} from './schemas';

type Copy = readonly [reviewed: string, approved: string, declined: string, pending: string, review: string];
const english: Copy = [
  'Taskcup plugin request reviewed', 'An administrator approved your plugin request.',
  'An administrator declined your plugin request.', 'New Taskcup plugin request',
  'A user requested a plugin. Open Plugins in Taskcup administration to review the request.',
];
const copy: Record<AppLocale, Copy> = {
  en: english,
  ru: ['Решение по запросу плагина Taskcup', 'Администратор одобрил ваш запрос плагина.',
    'Администратор отклонил ваш запрос плагина.', 'Новый запрос на плагин Taskcup',
    'Пользователь запросил плагин. Откройте раздел «Плагины» в администрировании Taskcup, чтобы рассмотреть запрос.'],
  cs: ['Žádost o doplněk Taskcupu byla posouzena', 'Správce schválil vaši žádost o doplněk.', 'Správce zamítl vaši žádost o doplněk.',
    'Nová žádost o doplněk Taskcupu', 'Uživatel požádal o doplněk. Otevřete část Doplňky ve správě Taskcupu a žádost posuďte.'],
  de: ['Taskcup-Plugin-Anfrage geprüft', 'Ein Administrator hat Ihre Plugin-Anfrage genehmigt.',
    'Ein Administrator hat Ihre Plugin-Anfrage abgelehnt.', 'Neue Taskcup-Plugin-Anfrage',
    'Ein Nutzer hat ein Plugin angefragt. Öffnen Sie in der Taskcup-Administration den Bereich „Plugins“, um die Anfrage zu prüfen.'],
  es: ['Se revisó la solicitud de complemento de Taskcup', 'Un administrador aprobó tu solicitud de complemento.',
    'Un administrador rechazó tu solicitud de complemento.', 'Nueva solicitud de complemento de Taskcup',
    'Un usuario solicitó un complemento. Abre Complementos en la administración de Taskcup para revisar la solicitud.'],
  fr: ['Demande de module complémentaire Taskcup examinée', 'Un administrateur a approuvé votre demande de module complémentaire.',
    'Un administrateur a refusé votre demande de module complémentaire.', 'Nouvelle demande de module complémentaire Taskcup',
    'Un utilisateur a demandé un module complémentaire. Ouvrez la section Modules complémentaires dans l’administration de Taskcup pour examiner la demande.'],
  it: ['Richiesta di plugin Taskcup esaminata', 'Un amministratore ha approvato la tua richiesta di plugin.',
    'Un amministratore ha rifiutato la tua richiesta di plugin.', 'Nuova richiesta di plugin Taskcup',
    'Un utente ha richiesto un plugin. Apri la sezione Plugin nell’amministrazione di Taskcup per esaminare la richiesta.'],
  ja: ['Taskcup のプラグインリクエストが審査されました', '管理者がプラグインリクエストを承認しました。',
    '管理者がプラグインリクエストを却下しました。', 'Taskcup の新しいプラグインリクエスト',
    'ユーザーからプラグインのリクエストがありました。Taskcup の管理画面で「プラグイン」を開いて内容を確認してください。'],
  nl: ['Taskcup-plug-inverzoek beoordeeld', 'Een beheerder heeft je plug-inverzoek goedgekeurd.',
    'Een beheerder heeft je plug-inverzoek afgewezen.', 'Nieuw Taskcup-plug-inverzoek',
    'Een gebruiker heeft een plug-in aangevraagd. Open Plug-ins in het Taskcup-beheer om het verzoek te beoordelen.'],
  pl: ['Rozpatrzono prośbę o wtyczkę do Taskcupu', 'Administrator zatwierdził Twoją prośbę o wtyczkę.',
    'Administrator odrzucił Twoją prośbę o wtyczkę.', 'Nowa prośba o wtyczkę do Taskcupu',
    'Użytkownik poprosił o wtyczkę. Otwórz sekcję „Wtyczki” w panelu administracyjnym Taskcupu, aby rozpatrzyć prośbę.'],
  'pt-BR': ['Solicitação de plugin do Taskcup analisada', 'Um administrador aprovou sua solicitação de plugin.',
    'Um administrador recusou sua solicitação de plugin.', 'Nova solicitação de plugin do Taskcup',
    'Um usuário solicitou um plugin. Abra a seção Plugins na administração do Taskcup para analisar a solicitação.'],
  tr: ['Taskcup eklenti isteği incelendi', 'Bir yönetici eklenti isteğinizi onayladı.', 'Bir yönetici eklenti isteğinizi reddetti.',
    'Yeni Taskcup eklenti isteği', 'Bir kullanıcı eklenti isteğinde bulundu. İsteği incelemek için Taskcup yönetiminde Eklentiler bölümünü açın.'],
  'zh-CN': ['Taskcup 插件请求已审核', '管理员已批准你的插件请求。', '管理员已拒绝你的插件请求。',
    '新的 Taskcup 插件请求', '有用户请求安装插件。请打开 Taskcup 管理中的“插件”页面审核请求。'],
  id: [
    'Permintaan pengaya Taskcup ditinjau', 'Administrator menyetujui permintaan pengaya Anda.', 'Administrator menolak permintaan pengaya Anda.',
    'Permintaan pengaya Taskcup baru', 'Seorang pengguna meminta pengaya. Buka Pengaya di administrasi Taskcup untuk meninjau permintaan.',
  ],
  fa: [
    'درخواست افزونهٔ Taskcup بررسی شد', 'مدیر سامانه درخواست افزونهٔ شما را تأیید کرد.', 'مدیر سامانه درخواست افزونهٔ شما را رد کرد.',
    'درخواست تازهٔ افزونهٔ Taskcup', 'یکی از کاربران افزونه‌ای درخواست کرده است. برای بررسی درخواست، بخش «افزونه‌ها» را در مدیریت Taskcup باز کنید.',
  ],
};

export function pluginRequestMailText(language: AppLocale, key: string): string | undefined {
  const [reviewed, approved, declined, pending, review] = copy[language];
  if (key === 'notice.plugins.request.decision.subject') return reviewed;
  if (key === 'notice.plugins.request.decision.body') return `{status, select, approved {${approved}} other {${declined}}}`;
  if (key === 'notice.plugins.request.pending.subject') return pending;
  if (key === 'notice.plugins.request.pending.body') return review;
}
