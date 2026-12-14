import type {AppLocale} from '@taskcup/shared';

const english = ['ID', 'Name', 'Email', 'Status', 'Last sign-in', 'Last active', 'Taskcup access',
  'System administrator', 'Service account', 'Groups'] as const;
type Headers<Keys extends readonly string[]> = {readonly [K in keyof Keys]: string};

export const userExportLabels = {
  en: english,
  ru: ['ID', 'Имя', 'Электронная почта', 'Статус', 'Последний вход', 'Последняя активность', 'Доступ к Taskcup', 'Системный администратор', 'Сервисная учётная запись', 'Группы'],
  cs: ['ID', 'Jméno', 'E-mail', 'Stav', 'Poslední přihlášení', 'Poslední aktivita', 'Přístup k Taskcupu', 'Správce systému', 'Účet služby', 'Skupiny'],
  de: ['ID', 'Name', 'E-Mail', 'Status', 'Letzte Anmeldung', 'Letzte Aktivität', 'Taskcup-Zugriff', 'Systemadministrator', 'Dienstkonto', 'Gruppen'],
  es: ['ID', 'Nombre', 'Correo electrónico', 'Estado', 'Último inicio de sesión', 'Última actividad', 'Acceso a Taskcup', 'Administrador del sistema', 'Cuenta de servicio', 'Grupos'],
  fr: ['ID', 'Nom', 'E-mail', 'État', 'Dernière connexion', 'Dernière activité', 'Accès à Taskcup', 'Administrateur système', 'Compte de service', 'Groupes'],
  it: ['ID', 'Nome', 'Email', 'Stato', 'Ultimo accesso', 'Ultima attività', 'Accesso a Taskcup', 'Amministratore di sistema', 'Account di servizio', 'Gruppi'],
  ja: ['ID', '名前', 'メールアドレス', 'ステータス', '最終ログイン', '最終アクティビティ', 'Taskcup へのアクセス', 'システム管理者', 'サービスアカウント', 'グループ'],
  nl: ['ID', 'Naam', 'E-mailadres', 'Status', 'Laatste aanmelding', 'Laatste activiteit', 'Toegang tot Taskcup', 'Systeembeheerder', 'Serviceaccount', 'Groepen'],
  pl: ['Identyfikator', 'Nazwa', 'E-mail', 'Status', 'Ostatnie logowanie', 'Ostatnia aktywność', 'Dostęp do Taskcupu', 'Administrator systemu', 'Konto serwisowe', 'Grupy'],
  'pt-BR': ['ID', 'Nome', 'E-mail', 'Status', 'Último login', 'Última atividade', 'Acesso ao Taskcup', 'Administrador do sistema', 'Conta de serviço', 'Grupos'],
  tr: ['Kimlik', 'Ad', 'E-posta', 'Durum', 'Son oturum açma', 'Son etkinlik', 'Taskcup erişimi', 'Sistem yöneticisi', 'Hizmet hesabı', 'Gruplar'],
  'zh-CN': ['ID', '姓名', '电子邮件', '状态', '上次登录', '上次活动', 'Taskcup 访问权限', '系统管理员', '服务帐号', '组'],
  id: [
    'ID', 'Nama', 'Email',
    'Status', 'Login terakhir', 'Aktivitas terakhir',
    'Akses Taskcup', 'Administrator sistem', 'Akun layanan',
    'Grup',
  ],
  fa: [
    'شناسه', 'نام', 'ایمیل',
    'وضعیت', 'آخرین ورود', 'آخرین فعالیت',
    'دسترسی به Taskcup', 'مدیر سامانه', 'حساب سرویس',
    'گروه‌ها',
  ],
} satisfies Record<AppLocale, Headers<typeof english>>;
