import type {DetectionKind} from '../security-detect/schemas';
import type {AppLocale} from './schemas';

const keys = ['subject', 'action', 'massExport', 'massDelete', 'suspiciousLogin', 'permissionChange', 'dlp', 'controlsWeakened'] as const satisfies readonly ('subject' | 'action' | DetectionKind)[];
type Key = (typeof keys)[number];
type Texts<Keys extends readonly string[]> = {readonly [Index in keyof Keys]: string};
type Row = Texts<typeof keys>;
const english = ["Taskcup security alert", "Open investigation", "Bulk export", "Bulk deletion", "Suspicious sign-in", "Permission change", "Sensitive content", "Security controls weakened"] as const;
const messages: Record<AppLocale, Row> = {
  ru: ["Оповещение безопасности Taskcup", "Открыть расследование", "Массовый экспорт", "Массовое удаление", "Подозрительный вход", "Изменение прав", "Конфиденциальные данные", "Ослаблен контроль безопасности"],
  en: english,
  cs: ["Bezpečnostní upozornění z Taskcupu", "Otevřít vyšetřování", "Hromadný export", "Hromadné odstranění", "Podezřelé přihlášení", "Změna oprávnění", "Citlivý obsah", "Bezpečnostní opatření byla oslabena"],
  de: ["Taskcup-Sicherheitswarnung", "Untersuchung öffnen", "Massenexport", "Massenlöschung", "Verdächtige Anmeldung", "Berechtigungsänderung", "Sensible Inhalte", "Sicherheitsmaßnahmen geschwächt"],
  es: ["Alerta de seguridad de Taskcup", "Abrir investigación", "Exportación masiva", "Eliminación masiva", "Inicio de sesión sospechoso", "Cambio de permisos", "Contenido sensible", "Los controles de seguridad se han debilitado"],
  fr: ["Alerte de sécurité Taskcup", "Ouvrir l’enquête", "Export de masse", "Suppression en masse", "Connexion suspecte", "Modification des autorisations", "Contenu sensible", "Mesures de sécurité affaiblies"],
  it: ["Avviso di sicurezza di Taskcup", "Apri l’indagine", "Esportazione di massa", "Eliminazione di massa", "Accesso sospetto", "Modifica dell'autorizzazione", "Contenuto sensibile", "Controlli di sicurezza indeboliti"],
  ja: ["Taskcup セキュリティ警告", "調査を開く", "一括エクスポート", "一括削除", "疑わしいサインイン", "権限の変更", "取り扱いに注意が必要なコンテンツ", "セキュリティ対策の弱体化"],
  nl: ["Taskcup-beveiligingsmelding", "Onderzoek openen", "Massa-export", "Massale verwijdering", "Verdachte aanmelding", "Wijziging van toegangsrechten", "Gevoelige inhoud", "Beveiligingsmaatregelen verzwakt"],
  pl: ["Alert bezpieczeństwa Taskcupu", "Otwórz dochodzenie", "Eksport masowy", "Masowe usuwanie", "Podejrzane logowanie", "Zmiana uprawnień", "Treści wrażliwe", "Osłabienie zabezpieczeń"],
  'pt-BR': ["Alerta de segurança do Taskcup", "Abrir investigação", "Exportação em massa", "Exclusão em massa", "Login suspeito", "Alteração de permissões", "Conteúdo sensível", "Controles de segurança enfraquecidos"],
  tr: ["Taskcup güvenlik uyarısı", "İncelemeyi aç", "Toplu dışa aktarma", "Toplu silme", "Şüpheli giriş", "Yetki değişikliği", "Hassas içerik", "Güvenlik denetimleri zayıflatıldı"],
  'zh-CN': ["Taskcup 安全警报", "打开调查", "批量导出", "批量删除", "可疑登录", "权限变更", "敏感内容", "安全控制措施已削弱"],
  id: [
    'Peringatan keamanan Taskcup', 'Buka penyelidikan', 'Ekspor massal',
    'Penghapusan massal', 'Login mencurigakan', 'Perubahan izin',
    'Konten sensitif', 'Kontrol keamanan diperlemah',
  ],
  fa: [
    'هشدار امنیتی Taskcup', 'باز کردن بررسی', 'برون‌بری گروهی',
    'حذف گروهی', 'ورود مشکوک', 'تغییر مجوز',
    'محتوای حساس', 'کنترل‌های امنیتی تضعیف شدند',
  ],
};

const positions = new Map<Key, number>(keys.map((key, index) => [key, index]));

export function securityAlertText(locale: AppLocale, key: Key): string {
  return messages[locale][positions.get(key)!]!;
}
