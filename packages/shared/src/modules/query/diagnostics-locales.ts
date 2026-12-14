import type {AppLocale} from '../localization/schemas';
import type {TqlReason} from './diagnostics';
import {jaTrZhDiagnostics} from './diagnostics-ja-tr-zh';
import {csNlPlDiagnostics} from './diagnostics-cs-nl-pl';
import {deEsFrItPtDiagnostics} from './diagnostics-de-es-fr-it-pt';

const reasons: readonly TqlReason[] = ['invalidDate', 'unknownField', 'unknownValue', 'value', 'operator', 'timeout'];
const common: Partial<Record<AppLocale, readonly [string, string, string, string, string, string]>> = {
  cs: ['Neplatné datum', 'Neznámé pole {value}', 'Neznámá hodnota {value}', 'Očekává se hodnota', 'Očekává se operátor', 'Časový limit dotazu vypršel. Zužte vyhledávání.'],
  de: ['Ungültiges Datum', 'Unbekanntes Feld {value}', 'Unbekannter Wert {value}', 'Ein Wert wird erwartet', 'Ein Operator wird erwartet', 'Zeitlimit für die Abfrage überschritten. Schränken Sie die Suche ein.'],
  es: ['Fecha no válida', 'Campo desconocido {value}', 'Valor desconocido {value}', 'Se esperaba un valor', 'Se esperaba un operador', 'La consulta ha superado el tiempo de espera. Acota la búsqueda.'],
  fr: ['Date non valide', 'Champ inconnu {value}', 'Valeur inconnue {value}', 'Une valeur est attendue', 'Un opérateur est attendu', 'La requête a dépassé le délai imparti. Affinez la recherche.'],
  it: ['Data non valida', 'Campo sconosciuto {value}', 'Valore sconosciuto {value}', 'È previsto un valore', 'È previsto un operatore', 'Tempo di attesa della query scaduto. Restringi la ricerca.'],
  ja: ['無効な日付です', '不明なフィールド: {value}', '不明な値: {value}', '値を指定してください', '演算子を指定してください', 'クエリがタイムアウトしました。検索条件を絞り込んでください。'],
  nl: ['Ongeldige datum', 'Onbekend veld {value}', 'Onbekende waarde {value}', 'Er wordt een waarde verwacht', 'Er wordt een operator verwacht', 'De query heeft de tijdslimiet bereikt. Beperk de zoekopdracht.'],
  pl: ['Nieprawidłowa data', 'Nieznane pole {value}', 'Nieznana wartość {value}', 'Oczekiwano wartości', 'Oczekiwano operatora', 'Przekroczono limit czasu zapytania. Zawęź wyszukiwanie.'],
  'pt-BR': ['Data inválida', 'Campo desconhecido {value}', 'Valor desconhecido {value}', 'Era esperado um valor', 'Era esperado um operador', 'A consulta excedeu o limite de tempo. Restrinja a pesquisa.'],
  tr: ['Geçersiz tarih', 'Bilinmeyen alan {value}', 'Bilinmeyen değer {value}', 'Bir değer bekleniyor', 'Bir işleç bekleniyor', 'Sorgu zaman aşımına uğradı. Aramayı daraltın.'],
  'zh-CN': ['日期无效', '未知字段 {value}', '未知值 {value}', '应输入一个值', '应输入运算符', '查询超时。请缩小搜索范围。'],
  id: [
    'Tanggal tidak valid', 'Bidang tidak dikenal: {value}', 'Nilai tidak dikenal: {value}',
    'Diperlukan nilai', 'Diperlukan operator', 'Waktu kueri habis. Persempit pencarian.',
  ],
  fa: [
    'تاریخ نامعتبر', 'فیلد ناشناختهٔ «{value}»', 'مقدار ناشناختهٔ «{value}»',
    'یک مقدار لازم است', 'یک عملگر لازم است', 'مهلت پرس‌وجو تمام شد. دامنهٔ جست‌وجو را محدود کنید.',
  ],
};

const syntaxReasons: readonly TqlReason[] = ['expected', 'field', 'trailing', 'integer', 'number', 'unknownFunction', 'busy'];
const syntax: Partial<Record<AppLocale, readonly [string, string, string, string, string, string, string]>> = {
  cs: ['Očekává se {value}', 'Očekává se název pole', 'Neočekávaný prvek', 'Očekává se celé číslo', 'Očekává se konečné číslo', 'Neznámá funkce nebo neplatné argumenty', 'Probíhá příliš mnoho souběžných vyhledávání. Zkuste to za chvíli.'],
  de: ['{value} wird erwartet', 'Ein Feldname wird erwartet', 'Unerwartetes Token', 'Eine Ganzzahl wird erwartet', 'Eine endliche Zahl wird erwartet', 'Unbekannte Funktion oder ungültige Argumente', 'Zu viele gleichzeitige Suchanfragen. Versuchen Sie es gleich erneut.'],
  es: ['Se esperaba {value}', 'Se esperaba un nombre de campo', 'Elemento inesperado', 'Se esperaba un número entero', 'Se esperaba un número finito', 'Función desconocida o argumentos no válidos', 'Hay demasiadas búsquedas simultáneas. Inténtalo de nuevo en unos instantes.'],
  fr: ['Élément attendu : {value}', 'Un nom de champ est attendu', 'Élément inattendu', 'Un nombre entier est attendu', 'Un nombre fini est attendu', 'Fonction inconnue ou arguments non valides', 'Trop de recherches simultanées. Réessayez dans quelques instants.'],
  it: ['Atteso: {value}', 'È previsto un nome di campo', 'Elemento imprevisto', 'È previsto un numero intero', 'È previsto un numero finito', 'Funzione sconosciuta o argomenti non validi', 'Troppe ricerche simultanee. Riprova tra poco.'],
  ja: ['{value} が必要です', 'フィールド名を指定してください', '予期しないトークンです', '整数を指定してください', '有限の数値を指定してください', '不明な関数または無効な引数です', '同時検索が多すぎます。しばらくしてからもう一度お試しください。'],
  nl: ['{value} verwacht', 'Er wordt een veldnaam verwacht', 'Onverwacht element', 'Er wordt een geheel getal verwacht', 'Er wordt een eindig getal verwacht', 'Onbekende functie of ongeldige argumenten', 'Te veel gelijktijdige zoekopdrachten. Probeer het zo opnieuw.'],
  pl: ['Oczekiwano: {value}', 'Oczekiwano nazwy pola', 'Nieoczekiwany element', 'Oczekiwano liczby całkowitej', 'Oczekiwano liczby skończonej', 'Nieznana funkcja lub nieprawidłowe argumenty', 'Zbyt wiele równoczesnych wyszukiwań. Spróbuj ponownie za chwilę.'],
  'pt-BR': ['Era esperado: {value}', 'Era esperado um nome de campo', 'Elemento inesperado', 'Era esperado um número inteiro', 'Era esperado um número finito', 'Função desconhecida ou argumentos inválidos', 'Muitas buscas simultâneas. Tente novamente em instantes.'],
  tr: ['Beklenen: {value}', 'Bir alan adı bekleniyor', 'Beklenmeyen öğe', 'Bir tam sayı bekleniyor', 'Sonlu bir sayı bekleniyor', 'Bilinmeyen işlev veya geçersiz argümanlar', 'Çok fazla eşzamanlı arama var. Biraz sonra tekrar deneyin.'],
  'zh-CN': ['应输入 {value}', '应输入字段名', '意外的标记', '应输入整数', '应输入有限数值', '未知函数或参数无效', '同时进行的搜索过多，请稍后重试。'],
  id: [
    'Diperlukan {value}', 'Diperlukan nama bidang', 'Unsur kueri tidak terduga',
    'Diperlukan bilangan bulat', 'Diperlukan bilangan berhingga', 'Fungsi tidak dikenal atau argumennya tidak valid',
    'Terlalu banyak pencarian serentak. Coba lagi sebentar lagi.',
  ],
  fa: [
    '«{value}» لازم است', 'نام فیلد لازم است', 'جزء پیش‌بینی‌نشده در پرس‌وجو',
    'عدد صحیح لازم است', 'عدد متناهی لازم است', 'تابع ناشناخته است یا آرگومان‌ها معتبر نیستند',
    'تعداد جست‌وجوهای هم‌زمان بیش از حد است. کمی بعد دوباره تلاش کنید.',
  ],
};

const remainingReasons = [
  'tooLong', 'tokens', 'escape', 'character', 'closingQuote', 'list', 'conditions', 'historyLimit', 'listLimit',
  'depth', 'sortLimit', 'fieldConfiguration', 'dateArguments', 'dateFunction', 'dateUnit', 'noHistory', 'historyValue',
  'changedStatus', 'historyFunction', 'sprintUnavailable', 'string', 'fullText', 'textOperator', 'setFunction',
  'setFunctionOperator', 'functionAtMostOneUser', 'fieldFunction', 'fieldOperator', 'labelsOperator',
  'unindexedPropertySort', 'unindexedPropertyText', 'unsortable', 'exportLimit',
] as const satisfies readonly TqlReason[];
type Texts<Keys extends readonly string[]> = {readonly [Index in keyof Keys]: string};
const remaining: Partial<Record<AppLocale, Texts<typeof remainingReasons>>> = {
  ...jaTrZhDiagnostics, ...csNlPlDiagnostics, ...deEsFrItPtDiagnostics,
  id: [
    'Kueri terlalu panjang', 'Terlalu banyak unsur dalam kueri', 'Urutan escape tidak dikenal',
    'Karakter tidak valid', 'Diperlukan tanda kutip penutup', 'Diperlukan daftar atau fungsi',
    'Terlalu banyak kondisi', 'Terlalu banyak kondisi WAS atau CHANGED', 'Terlalu banyak nilai dalam IN',
    'Tingkat bersarang kueri terlalu dalam', 'Terlalu banyak bidang pengurutan', 'Definisi bidang {value} tidak valid',
    'Jumlah argumen fungsi tanggal tidak valid', 'Diperlukan fungsi tanggal', 'Offset tanggal tidak valid',
    'Bidang ini tidak memiliki riwayat perubahan', 'Diperlukan nilai untuk riwayat', 'FROM dan TO tersedia untuk riwayat status',
    'Fungsi riwayat tidak didukung', 'Pencarian sprint saat ini tidak tersedia', 'Diperlukan teks',
    'Operator teks lengkap memerlukan bidang teks dan nilai teks', 'Gunakan operator ~ untuk pencarian teks', 'Gunakan fungsi ini tanpa argumen dalam IN atau NOT IN',
    'Gunakan {value} dengan IN atau NOT IN', '{value} menerima paling banyak satu pengguna', 'Fungsi tidak didukung untuk bidang ini',
    'Operator tidak didukung untuk bidang ini', 'Operator tidak didukung untuk label', 'Pengurutan menurut properti tugas memerlukan indeks untuk jalur properti itu',
    'Pencarian teks lengkap pada properti tugas memerlukan indeks untuk jalur properti itu', 'Bidang ini tidak dapat diurutkan', 'Batas ekspor adalah {value} baris. Persempit pencarian.',
  ],
  fa: [
    'پرس‌وجو بیش از حد طولانی است', 'تعداد اجزای پرس‌وجو بیش از حد است', 'توالی گریز ناشناخته است',
    'نویسهٔ نامعتبر', 'علامت نقل‌قول پایانی لازم است', 'فهرست یا تابع لازم است',
    'تعداد شرط‌ها بیش از حد است', 'تعداد شرط‌های WAS یا CHANGED بیش از حد است', 'تعداد مقادیر IN بیش از حد است',
    'تودرتویی پرس‌وجو بیش از حد است', 'تعداد فیلدهای مرتب‌سازی بیش از حد است', 'تعریف فیلد «{value}» نامعتبر است',
    'تعداد آرگومان‌های تابع تاریخ نامعتبر است', 'تابع تاریخ لازم است', 'جابه‌جایی تاریخ نامعتبر است',
    'این فیلد تاریخچهٔ تغییرات ندارد', 'مقداری برای تاریخچه لازم است', 'FROM و TO برای تاریخچهٔ وضعیت در دسترس‌اند',
    'از این تابع تاریخچه پشتیبانی نمی‌شود', 'یافتن اسپرینت در حال حاضر امکان‌پذیر نیست', 'رشتهٔ متنی لازم است',
    'عملگرهای جست‌وجوی تمام‌متن به فیلد متنی و رشتهٔ متنی نیاز دارند', 'برای جست‌وجوی متنی از عملگر ~ استفاده کنید', 'این تابع را بدون آرگومان در IN یا NOT IN به کار ببرید',
    '«{value}» را با IN یا NOT IN به کار ببرید', '«{value}» حداکثر یک کاربر می‌پذیرد', 'این فیلد از این تابع پشتیبانی نمی‌کند',
    'این فیلد از این عملگر پشتیبانی نمی‌کند', 'برچسب‌ها از این عملگر پشتیبانی نمی‌کنند', 'مرتب‌سازی بر اساس ویژگی کار به نمایه‌ای برای مسیر آن ویژگی نیاز دارد',
    'جست‌وجوی تمام‌متن در ویژگی کار به نمایه‌ای برای مسیر آن ویژگی نیاز دارد', 'مرتب‌سازی بر اساس این فیلد امکان‌پذیر نیست', 'حد برون‌بری {value} ردیف است. دامنهٔ جست‌وجو را محدود کنید.',
  ],
};
const remainingIndex = new Map<TqlReason, number>(remainingReasons.map((reason, index) => [reason, index]));

export function commonDiagnostic(reason: TqlReason, locale: AppLocale) {
  return common[locale]?.[reasons.indexOf(reason)] ?? syntax[locale]?.[syntaxReasons.indexOf(reason)] ??
    remaining[locale]?.[remainingIndex.get(reason) ?? -1];
}
