import type {AppLocale} from '@taskcup/shared';

type LinkName = readonly [name: string, outward: string, inward: string];
type SetupCopy = {
  roles: readonly [administrator: string, member: string, viewer: string];
  defaultScheme: string;
  typeScheme: string;
  priorityScheme: string;
  visitor: string;
  links: readonly [blocks: LinkName, duplicates: LinkName, relates: LinkName, clones: LinkName];
};

export const stockLinkKeys = ['blocks', 'duplicates', 'relates', 'clones'] as const;

export const setupCopy: Record<AppLocale, SetupCopy> = {
  en: {
    roles: ['Administrator', 'Member', 'Viewer'],
    defaultScheme: 'Default', typeScheme: 'Default work types', priorityScheme: 'Default priorities',
    visitor: 'Anonymous visitor',
    links: [
      ['Blocks', 'blocks', 'is blocked by'],
      ['Duplicates', 'duplicates', 'is duplicated by'],
      ['Relates to', 'relates to', 'relates to'],
      ['Clones', 'clones', 'is cloned by'],
    ],
  },
  es: {
    roles: ['Administrador', 'Miembro', 'Observador'],
    defaultScheme: 'Predeterminado', typeScheme: 'Tipos de incidencia predeterminados', priorityScheme: 'Prioridades predeterminadas',
    visitor: 'Visitante anónimo',
    links: [
      ['Bloquea', 'bloquea', 'bloqueada por'],
      ['Duplica', 'duplica', 'duplicada por'],
      ['Relacionada con', 'relacionada con', 'relacionada con'],
      ['Clona', 'clona', 'clonada por'],
    ],
  },
  de: {
    roles: ['Administrator', 'Mitglied', 'Betrachter'],
    defaultScheme: 'Standard', typeScheme: 'Standard-Vorgangstypen', priorityScheme: 'Standardprioritäten',
    visitor: 'Anonymer Besucher',
    links: [
      ['Blockierung', 'blockiert', 'wird blockiert von'],
      ['Duplikat', 'dupliziert', 'wird dupliziert von'],
      ['Beziehung', 'steht in Beziehung zu', 'steht in Beziehung zu'],
      ['Kopie', 'kopiert', 'wird kopiert von'],
    ],
  },
  ja: {
    roles: ['管理者', 'メンバー', '閲覧者'],
    defaultScheme: '既定', typeScheme: '既定の課題タイプ', priorityScheme: '既定の優先度',
    visitor: '匿名の訪問者',
    links: [
      ['ブロック', 'ブロックする', 'ブロックされる'],
      ['重複', '重複する', '重複元である'],
      ['関連', '関連する', '関連する'],
      ['複製', '複製する', '複製される'],
    ],
  },
  fr: {
    roles: ['Administrateur', 'Membre', 'Lecteur'],
    defaultScheme: 'Par défaut', typeScheme: 'Types de tickets par défaut', priorityScheme: 'Priorités par défaut',
    visitor: 'Visiteur anonyme',
    links: [
      ['Blocage', 'bloque', 'est bloqué par'],
      ['Doublon', 'est un doublon de', 'est dupliqué par'],
      ['Relation', 'est lié à', 'est lié à'],
      ['Clone', 'est un clone de', 'a pour clone'],
    ],
  },
  'pt-BR': {
    roles: ['Administrador', 'Membro', 'Visualizador'],
    defaultScheme: 'Padrão', typeScheme: 'Tipos de item padrão', priorityScheme: 'Prioridades padrão',
    visitor: 'Visitante anônimo',
    links: [
      ['Bloqueio', 'bloqueia', 'está bloqueado por'],
      ['Duplicação', 'duplica', 'é duplicado por'],
      ['Relação', 'relaciona-se com', 'relaciona-se com'],
      ['Clonagem', 'clona', 'é clonado por'],
    ],
  },
  ru: {
    roles: ['Администратор', 'Участник', 'Наблюдатель'],
    defaultScheme: 'По умолчанию', typeScheme: 'Типы задач по умолчанию', priorityScheme: 'Приоритеты по умолчанию',
    visitor: 'Анонимный посетитель',
    links: [
      ['Блокировка', 'Блокирует', 'Блокируется'],
      ['Дублирование', 'Дублирует', 'Дублируется'],
      ['Связь', 'Связана с', 'Связана с'],
      ['Клонирование', 'Клонирует', 'Клонирована задачей'],
    ],
  },
  it: {
    roles: ['Amministratore', 'Membro', 'Visualizzatore'],
    defaultScheme: 'Predefinito', typeScheme: 'Tipi di attività predefiniti', priorityScheme: 'Priorità predefinite',
    visitor: 'Visitatore anonimo',
    links: [
      ['Blocco', 'blocca', 'è bloccata da'],
      ['Duplicazione', 'duplica', 'è duplicata da'],
      ['Collegamento', 'è collegata a', 'è collegata a'],
      ['Clonazione', 'clona', 'è clonata da'],
    ],
  },
  nl: {
    roles: ['Beheerder', 'Lid', 'Lezer'],
    defaultScheme: 'Standaard', typeScheme: 'Standaardtypen werkitems', priorityScheme: 'Standaardprioriteiten',
    visitor: 'Anonieme bezoeker',
    links: [
      ['Blokkering', 'blokkeert', 'wordt geblokkeerd door'],
      ['Duplicaat', 'dupliceert', 'wordt gedupliceerd door'],
      ['Relatie', 'is gerelateerd aan', 'is gerelateerd aan'],
      ['Kloon', 'kloont', 'wordt gekloond door'],
    ],
  },
  pl: {
    roles: ['Administrator', 'Członek', 'Obserwator'],
    defaultScheme: 'Domyślny', typeScheme: 'Domyślne typy zgłoszeń', priorityScheme: 'Domyślne priorytety',
    visitor: 'Anonimowy odwiedzający',
    links: [
      ['Blokada', 'blokuje', 'jest blokowane przez'],
      ['Duplikat', 'duplikuje', 'jest duplikowane przez'],
      ['Powiązanie', 'jest powiązane z', 'jest powiązane z'],
      ['Klon', 'klonuje', 'jest klonowane przez'],
    ],
  },
  tr: {
    roles: ['Yönetici', 'Üye', 'Görüntüleyici'],
    defaultScheme: 'Varsayılan', typeScheme: 'Varsayılan iş türleri', priorityScheme: 'Varsayılan öncelikler',
    visitor: 'Anonim ziyaretçi',
    links: [
      ['Engel', 'engeller', 'engelleyen'],
      ['Yineleme', 'yineler', 'yineleyen'],
      ['İlişki', 'ilişkilidir', 'ilişkilidir'],
      ['Klon', 'klonlar', 'klonlayan'],
    ],
  },
  id: {
    roles: ['Administrator', 'Anggota', 'Pengamat'],
    defaultScheme: 'Bawaan', typeScheme: 'Jenis pekerjaan bawaan', priorityScheme: 'Prioritas bawaan',
    visitor: 'Pengunjung anonim',
    links: [
      ['Pemblokiran', 'memblokir', 'diblokir oleh'],
      ['Duplikasi', 'menduplikasi', 'diduplikasi oleh'],
      ['Keterkaitan', 'berkaitan dengan', 'berkaitan dengan'],
      ['Penyalinan', 'menyalin', 'disalin dari'],
    ],
  },
  'zh-CN': {
    roles: ['管理员', '成员', '查看者'],
    defaultScheme: '默认', typeScheme: '默认事项类型', priorityScheme: '默认优先级',
    visitor: '匿名访客',
    links: [
      ['阻塞', '阻塞', '被阻塞'],
      ['重复', '重复', '被重复'],
      ['关联', '关联', '关联'],
      ['克隆', '克隆', '被克隆'],
    ],
  },
  fa: {
    roles: ['مدیر', 'عضو', 'بیننده'],
    defaultScheme: 'پیش‌فرض', typeScheme: 'نوع‌های پیش‌فرض کار', priorityScheme: 'اولویت‌های پیش‌فرض',
    visitor: 'بازدیدکنندهٔ ناشناس',
    links: [
      ['مسدودسازی', 'مسدود می‌کند', 'مسدود شده به‌وسیلهٔ'],
      ['تکرار', 'تکراریِ', 'مورد تکراری دارد'],
      ['ارتباط', 'مرتبط با', 'مرتبط با'],
      ['رونوشت', 'رونوشتِ', 'رونوشت دارد'],
    ],
  },
  cs: {
    roles: ['Správce', 'Člen', 'Pozorovatel'],
    defaultScheme: 'Výchozí', typeScheme: 'Výchozí typy úkolů', priorityScheme: 'Výchozí priority',
    visitor: 'Anonymní návštěvník',
    links: [
      ['Blokování', 'blokuje', 'blokuje ji úloha'],
      ['Duplikát', 'duplikuje', 'duplikuje ji úloha'],
      ['Souvislost', 'souvisí s', 'souvisí s'],
      ['Klon', 'klonuje', 'je klonována úlohou'],
    ],
  },
};
