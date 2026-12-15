import type {AppLocale} from '@taskcup/shared';

export const demoInstallUrl = 'https://cupnap.github.io/taskcup/#install';
export const demoFeedbackUrl = 'https://github.com/cupnap/taskcup/issues/4';

type DemoCopy = {
  language: string;
  title: string;
  description: string;
  enter: string;
  starting: string;
  busy: string;
  startError: string;
  banner: string;
  install: string;
  feedback: string;
  dismiss: string;
};

export const demoCopy: Record<AppLocale, DemoCopy> = {
  en: {
    language: 'Language', title: 'Try Taskcup',
    description: 'Open your own sample project and take a sprint for a spin. No account needed.',
    enter: 'Open demo', starting: 'Preparing your project…',
    busy: 'The demo is busy. Please try again in a few minutes.',
    startError: 'The demo couldn’t start. Please try again.',
    banner: 'Live demo · Data will be deleted', install: 'Install Taskcup',
    feedback: 'Something awkward on mobile? Tell us', dismiss: 'Dismiss demo notice',
  },
  es: {
    language: 'Idioma', title: 'Prueba Taskcup',
    description: 'Abre tu propio proyecto de ejemplo y explora un sprint en marcha. Entra sin registrarte.',
    enter: 'Abrir la demo', starting: 'Estamos preparando tu proyecto…',
    busy: 'La demo está llena. Vuelve a intentarlo en unos minutos.',
    startError: 'No se pudo abrir la demo. Vuelve a intentarlo.',
    banner: 'Demo en vivo · Los datos se borrarán', install: 'Instalar Taskcup',
    feedback: '¿Algo incómodo en el móvil? Cuéntanoslo', dismiss: 'Cerrar el aviso de la demo',
  },
  de: {
    language: 'Sprache', title: 'Taskcup ausprobieren',
    description: 'Öffne dein eigenes Beispielprojekt und entdecke einen laufenden Sprint. Einfach ohne Anmeldung.',
    enter: 'Demo öffnen', starting: 'Dein Projekt wird vorbereitet…',
    busy: 'Die Demo ist gerade ausgelastet. Versuch es in ein paar Minuten wieder.',
    startError: 'Die Demo konnte nicht starten. Versuch es noch einmal.',
    banner: 'Live-Demo · Daten werden gelöscht', install: 'Taskcup installieren',
    feedback: 'Hakt etwas am Handy? Sag es uns', dismiss: 'Demo-Hinweis schließen',
  },
  ja: {
    language: '言語', title: 'Taskcup を試す',
    description: '自分専用のサンプルプロジェクトで、進行中のスプリントを体験できます。登録は不要です。',
    enter: 'デモを開く', starting: 'プロジェクトを準備しています…',
    busy: 'ただいまデモが混み合っています。数分後にお試しください。',
    startError: 'デモを開始できませんでした。もう一度お試しください。',
    banner: 'ライブデモ · データは後で消去されます', install: 'Taskcup をインストール',
    feedback: 'スマホで使いづらい点を教えてください', dismiss: 'デモのお知らせを閉じる',
  },
  fr: {
    language: 'Langue', title: 'Essayez Taskcup',
    description: 'Ouvrez votre propre projet d’exemple et explorez un sprint en cours. Aucune inscription nécessaire.',
    enter: 'Ouvrir la démo', starting: 'Préparation de votre projet…',
    busy: 'La démo est très sollicitée. Réessayez dans quelques minutes.',
    startError: 'Impossible de lancer la démo. Veuillez réessayer.',
    banner: 'Démo en direct · Les données seront effacées', install: 'Installer Taskcup',
    feedback: 'Un souci sur mobile ? Dites-le-nous', dismiss: 'Masquer le bandeau de la démo',
  },
  'pt-BR': {
    language: 'Idioma', title: 'Experimente o Taskcup',
    description: 'Abra seu próprio projeto de exemplo e explore um sprint em andamento. Não precisa se cadastrar.',
    enter: 'Abrir a demonstração', starting: 'Preparando seu projeto…',
    busy: 'A demonstração está lotada. Tente novamente em alguns minutos.',
    startError: 'Não foi possível iniciar a demonstração. Tente de novo.',
    banner: 'Demonstração ao vivo · Os dados serão apagados', install: 'Instalar o Taskcup',
    feedback: 'Foi difícil usar no celular? Conte para nós', dismiss: 'Fechar o aviso da demonstração',
  },
  ru: {
    language: 'Язык', title: 'Попробуйте Taskcup',
    description: 'Откройте свой проект с примерами задач и посмотрите, как идёт спринт. Регистрация не нужна.',
    enter: 'Открыть демо', starting: 'Готовим ваш проект…',
    busy: 'Сейчас демо занято. Попробуйте через несколько минут.',
    startError: 'Не удалось открыть демо. Попробуйте ещё раз.',
    banner: 'Демо · Данные удалятся', install: 'Установить Taskcup',
    feedback: 'Неудобно на телефоне? Расскажите нам', dismiss: 'Закрыть уведомление о демо',
  },
  it: {
    language: 'Lingua', title: 'Prova Taskcup',
    description: 'Apri il tuo progetto di esempio e dai un’occhiata a uno sprint in corso. Non serve registrarsi.',
    enter: 'Apri la demo', starting: 'Stiamo preparando il tuo progetto…',
    busy: 'La demo è al completo. Riprova tra qualche minuto.',
    startError: 'Non è stato possibile avviare la demo. Riprova.',
    banner: 'Demo dal vivo · I dati verranno cancellati', install: 'Installa Taskcup',
    feedback: 'Qualcosa è scomodo sul telefono? Segnalacelo', dismiss: 'Chiudi l’avviso della demo',
  },
  nl: {
    language: 'Taal', title: 'Probeer Taskcup',
    description: 'Open je eigen voorbeeldproject en bekijk een lopende sprint. Je hoeft je niet te registreren.',
    enter: 'Demo openen', starting: 'Je project wordt klaargezet…',
    busy: 'De demo is vol. Probeer het over een paar minuten nog eens.',
    startError: 'De demo kon niet starten. Probeer het opnieuw.',
    banner: 'Live demo · Gegevens worden gewist', install: 'Taskcup installeren',
    feedback: 'Iets onhandig op je telefoon? Laat het weten', dismiss: 'Demomelding sluiten',
  },
  pl: {
    language: 'Język', title: 'Wypróbuj Taskcup',
    description: 'Otwórz własny projekt przykładowy i zobacz sprint w toku. Rejestracja nie jest potrzebna.',
    enter: 'Otwórz demo', starting: 'Przygotowujemy Twój projekt…',
    busy: 'Demo jest teraz zajęte. Spróbuj ponownie za kilka minut.',
    startError: 'Nie udało się uruchomić demo. Spróbuj ponownie.',
    banner: 'Demo na żywo · Dane zostaną usunięte', install: 'Zainstaluj Taskcup',
    feedback: 'Coś utrudnia pracę na telefonie? Daj nam znać', dismiss: 'Zamknij komunikat o demo',
  },
  tr: {
    language: 'Dil', title: 'Taskcup’ı dene',
    description: 'Kendi örnek projeni aç ve devam eden bir sprinti keşfet. Kayıt olman gerekmez.',
    enter: 'Demoyu aç', starting: 'Projen hazırlanıyor…',
    busy: 'Demo şu anda dolu. Birkaç dakika sonra tekrar dene.',
    startError: 'Demo başlatılamadı. Tekrar dene.',
    banner: 'Canlı demo · Veriler silinecek', install: 'Taskcup’ı kur',
    feedback: 'Telefonda zorlandığın bir yer mi var? Bize yaz', dismiss: 'Demo bildirimini kapat',
  },
  id: {
    language: 'Bahasa', title: 'Coba Taskcup',
    description: 'Buka proyek contoh milikmu dan jelajahi sprint yang sedang berjalan. Kamu tidak perlu mendaftar.',
    enter: 'Buka demo', starting: 'Menyiapkan proyekmu…',
    busy: 'Demo sedang penuh. Coba lagi dalam beberapa menit.',
    startError: 'Demo belum bisa dibuka. Coba lagi.',
    banner: 'Demo langsung · Data akan dihapus', install: 'Pasang Taskcup',
    feedback: 'Ada yang sulit digunakan di ponsel? Beri tahu kami', dismiss: 'Tutup pemberitahuan demo',
  },
  'zh-CN': {
    language: '语言', title: '试用 Taskcup',
    description: '打开专属示例项目，看看正在进行的冲刺。无需注册。',
    enter: '打开演示', starting: '正在准备你的项目…',
    busy: '演示当前已满，请几分钟后再试。',
    startError: '无法启动演示，请重试。',
    banner: '在线演示 · 数据将被清除', install: '安装 Taskcup',
    feedback: '手机上用着不顺手？告诉我们', dismiss: '关闭演示提示',
  },
  fa: {
    language: 'زبان', title: 'دموی Taskcup',
    description: 'پروژهٔ نمونهٔ خودتان را باز کنید و یک اسپرینت در حال اجرا را ببینید. نیازی به ثبت‌نام نیست.',
    enter: 'باز کردن دمو', starting: 'داریم پروژه‌تان را آماده می‌کنیم…',
    busy: 'ظرفیت دمو فعلاً پر است. چند دقیقهٔ دیگر دوباره امتحان کنید.',
    startError: 'دمو باز نشد. دوباره امتحان کنید.',
    banner: 'دموی زنده · داده‌ها پاک می‌شوند', install: 'نصب Taskcup',
    feedback: 'کار با گوشی سخت است؟ به ما بگویید', dismiss: 'بستن پیام دمو',
  },
  cs: {
    language: 'Jazyk', title: 'Vyzkoušejte Taskcup',
    description: 'Otevřete si vlastní ukázkový projekt a prohlédněte si probíhající sprint. Registrace není potřeba.',
    enter: 'Otevřít demo', starting: 'Připravujeme váš projekt…',
    busy: 'Demo je právě plné. Zkuste to za pár minut znovu.',
    startError: 'Demo se nepodařilo spustit. Zkuste to znovu.',
    banner: 'Živé demo · Data se smažou', install: 'Nainstalovat Taskcup',
    feedback: 'Je něco na telefonu nepohodlné? Dejte nám vědět', dismiss: 'Zavřít upozornění na demo',
  },
};
