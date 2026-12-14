import type {AppLocale} from './schemas';

const english = ['Default board', 'Default workflow'] as const;
const names: Record<AppLocale, readonly [string, string]> = {
  cs: ['Výchozí tabule', 'Výchozí pracovní postup'],
  de: ['Standardboard', 'Standardworkflow'],
  en: english,
  es: ['Tablero predeterminado', 'Flujo de trabajo predeterminado'],
  fr: ['Tableau par défaut', 'Workflow par défaut'],
  it: ['Bacheca predefinita', 'Flusso di lavoro predefinito'],
  ja: ['既定のボード', '既定のワークフロー'],
  nl: ['Standaardbord', 'Standaardworkflow'],
  pl: ['Tablica domyślna', 'Domyślny przepływ pracy'],
  'pt-BR': ['Quadro padrão', 'Fluxo de trabalho padrão'],
  ru: ['Основная доска', 'Основной процесс'],
  tr: ['Varsayılan pano', 'Varsayılan iş akışı'],
  'zh-CN': ['默认看板', '默认工作流'],
  id: [
    'Papan bawaan', 'Alur kerja bawaan',
  ],
  fa: [
    'تابلوی پیش‌فرض', 'گردش کار پیش‌فرض',
  ],
};

export function defaultProjectName(kind: 'board' | 'workflow', locale: AppLocale = 'en') {
  return names[locale][kind === 'board' ? 0 : 1];
}
