import {matchLocale, type AppLocale} from '../../../packages/shared/src/modules/localization/locale-tags.ts';

type Copy = readonly [
  target: string, description: string, comment: string, prepare: string, open: string, waiting: string,
  insert: string, ready: string, added: string, error: string, conflict: string,
  invalidLink: string, openLink: string, playerTitle: string, title: string, record: string, send: string,
  recordError: string, unsupported: string, done: string,
];

const copy: Record<AppLocale, Copy> = {
  en: [
    "Add the recording to", "Description", "Comment", "Prepare recorder", "Open recorder", "Open the recorder and choose “Add to Taskcup”.",
    "Add recording", "The recording is ready to add.", "Recording added.", "The action failed. Check your access and try again.", "The description changed. Try adding to the current description.",
    "Check the Loom recording link.", "Open in Loom", "Loom recording", "Record with Loom", "Record", "Add to Taskcup",
    "Could not start or save the recording. Prepare a new recorder from the issue.",
    "This browser cannot start Loom. Check access to your devices and third-party cookies.",
    "The recording is ready. Return to the issue to add the link.",
  ],
  es: [
    "Añadir la grabación a", "Descripción", "Comentario", "Preparar la grabación", "Abrir la grabadora", "Abre la grabadora y selecciona «Añadir a Taskcup».",
    "Añadir grabación", "La grabación está lista para añadirla.", "Grabación añadida.", "No se pudo completar la acción. Comprueba tus permisos e inténtalo de nuevo.", "La descripción ha cambiado. Intenta añadir la grabación a la descripción actual.",
    "Comprueba el enlace de la grabación de Loom.", "Abrir en Loom", "Grabación de Loom", "Grabar con Loom", "Grabar", "Añadir a Taskcup",
    "No se pudo iniciar o guardar la grabación. Prepara una nueva grabación desde la incidencia.",
    "Este navegador no puede iniciar Loom. Comprueba el acceso a tus dispositivos y a las cookies de terceros.",
    "La grabación está lista. Vuelve a la incidencia para añadir el enlace.",
  ],
  de: [
    "Aufnahme hinzufügen zu", "Beschreibung", "Kommentar", "Aufnahme vorbereiten", "Aufnahmefenster öffnen", "Öffne das Aufnahmefenster und wähle „Zu Taskcup hinzufügen“.",
    "Aufnahme hinzufügen", "Die Aufnahme kann jetzt hinzugefügt werden.", "Aufnahme hinzugefügt.", "Die Aktion ist fehlgeschlagen. Prüfe deine Berechtigungen und versuche es erneut.", "Die Beschreibung wurde geändert. Versuche, die Aufnahme zur aktuellen Beschreibung hinzuzufügen.",
    "Prüfe den Link zur Loom-Aufnahme.", "In Loom öffnen", "Loom-Aufnahme", "Mit Loom aufnehmen", "Aufnehmen", "Zu Taskcup hinzufügen",
    "Die Aufnahme konnte nicht gestartet oder gespeichert werden. Bereite im Vorgang eine neue Aufnahme vor.",
    "Dieser Browser kann Loom nicht starten. Prüfe den Gerätezugriff und die Einstellungen für Drittanbieter-Cookies.",
    "Die Aufnahme ist bereit. Kehre zum Vorgang zurück, um den Link hinzuzufügen.",
  ],
  ja: [
    "録画の追加先", "説明", "コメント", "録画を準備", "録画画面を開く", "録画画面を開き、「Taskcup に追加」を選択してください。",
    "録画を追加", "録画を追加できます。", "録画を追加しました。", "操作できませんでした。アクセス権を確認して再試行してください。", "説明が変更されました。現在の説明に録画を追加し直してください。",
    "Loom の録画リンクを確認してください。", "Loom で開く", "Loom の録画", "Loom で録画", "録画", "Taskcup に追加",
    "録画を開始または保存できませんでした。課題から録画画面を開き直してください。",
    "このブラウザーでは Loom を起動できません。デバイスへのアクセスとサードパーティ Cookie の設定を確認してください。",
    "録画が準備できました。課題に戻ってリンクを追加してください。",
  ],
  fr: [
    "Ajouter l’enregistrement à", "Description", "Commentaire", "Préparer l’enregistrement", "Ouvrir l’enregistreur", "Ouvrez l’enregistreur et sélectionnez « Ajouter à Taskcup ».",
    "Ajouter l’enregistrement", "L’enregistrement peut être ajouté.", "Enregistrement ajouté.", "L’action a échoué. Vérifiez vos autorisations et réessayez.", "La description a changé. Réessayez d’ajouter l’enregistrement à la description actuelle.",
    "Vérifiez le lien de l’enregistrement Loom.", "Ouvrir dans Loom", "Enregistrement Loom", "Enregistrer avec Loom", "Enregistrer", "Ajouter à Taskcup",
    "Impossible de démarrer ou d’enregistrer la capture. Préparez un nouvel enregistrement depuis le ticket.",
    "Ce navigateur ne peut pas lancer Loom. Vérifiez l’accès à vos appareils et les cookies tiers.",
    "L’enregistrement est prêt. Revenez au ticket pour ajouter le lien.",
  ],
  'pt-BR': [
    "Adicionar a gravação a", "Descrição", "Comentário", "Preparar gravação", "Abrir gravador", "Abra o gravador e selecione “Adicionar ao Taskcup”.",
    "Adicionar gravação", "A gravação está pronta para ser adicionada.", "Gravação adicionada.", "A ação falhou. Verifique suas permissões e tente novamente.", "A descrição mudou. Tente adicionar a gravação à descrição atual.",
    "Verifique o link da gravação do Loom.", "Abrir no Loom", "Gravação do Loom", "Gravar com o Loom", "Gravar", "Adicionar ao Taskcup",
    "Não foi possível iniciar ou salvar a gravação. Prepare uma nova gravação na tarefa.",
    "Este navegador não pode iniciar o Loom. Verifique o acesso aos dispositivos e aos cookies de terceiros.",
    "A gravação está pronta. Volte à tarefa para adicionar o link.",
  ],
  ru: [
    "Куда добавить запись", "Описание", "Комментарий", "Подготовить запись", "Открыть запись", "Откройте окно записи и выберите «Добавить в Taskcup».",
    "Добавить запись", "Запись готова к добавлению.", "Запись добавлена.", "Не удалось выполнить действие. Проверьте права и повторите попытку.", "Описание было изменено. Повторите добавление к текущему описанию.",
    "Проверьте ссылку на запись Loom.", "Открыть в Loom", "Запись Loom", "Запись в Loom", "Записать", "Добавить в Taskcup",
    "Не удалось запустить или сохранить запись. Подготовьте новое окно из задачи.",
    "Браузер не может запустить Loom. Проверьте доступ к устройствам и сторонним cookie.",
    "Запись подготовлена. Вернитесь в задачу и добавьте ссылку.",
  ],
  it: [
    "Aggiungi la registrazione a", "Descrizione", "Commento", "Prepara la registrazione", "Apri il registratore", "Apri il registratore e seleziona «Aggiungi a Taskcup».",
    "Aggiungi registrazione", "La registrazione è pronta per essere aggiunta.", "Registrazione aggiunta.", "L’operazione non è riuscita. Controlla le autorizzazioni e riprova.", "La descrizione è cambiata. Prova ad aggiungere la registrazione alla descrizione attuale.",
    "Controlla il link della registrazione di Loom.", "Apri in Loom", "Registrazione Loom", "Registra con Loom", "Registra", "Aggiungi a Taskcup",
    "Impossibile avviare o salvare la registrazione. Preparane una nuova dall’attività.",
    "Il browser non può avviare Loom. Controlla l’accesso ai dispositivi e ai cookie di terze parti.",
    "La registrazione è pronta. Torna all’attività per aggiungere il link.",
  ],
  nl: [
    "Voeg de opname toe aan", "Beschrijving", "Opmerking", "Opname voorbereiden", "Opnamevenster openen", "Open het opnamevenster en kies ‘Toevoegen aan Taskcup’.",
    "Opname toevoegen", "Je kunt de opname nu toevoegen.", "Opname toegevoegd.", "De actie is mislukt. Controleer je rechten en probeer het opnieuw.", "De beschrijving is gewijzigd. Probeer de opname aan de huidige beschrijving toe te voegen.",
    "Controleer de link naar de Loom-opname.", "Openen in Loom", "Loom-opname", "Opnemen met Loom", "Opnemen", "Toevoegen aan Taskcup",
    "De opname kon niet worden gestart of opgeslagen. Bereid vanuit het werkitem een nieuwe opname voor.",
    "Deze browser kan Loom niet starten. Controleer de toegang tot je apparaten en cookies van derden.",
    "De opname is klaar. Ga terug naar het werkitem om de link toe te voegen.",
  ],
  pl: [
    "Dodaj nagranie do", "Opis", "Komentarz", "Przygotuj nagrywanie", "Otwórz okno nagrywania", "Otwórz okno nagrywania i wybierz „Dodaj do Taskcup”.",
    "Dodaj nagranie", "Nagranie można już dodać.", "Dodano nagranie.", "Operacja się nie powiodła. Sprawdź uprawnienia i spróbuj ponownie.", "Opis uległ zmianie. Spróbuj dodać nagranie do aktualnego opisu.",
    "Sprawdź link do nagrania Loom.", "Otwórz w Loom", "Nagranie w Loom", "Nagrywaj w Loom", "Nagrywaj", "Dodaj do Taskcup",
    "Nie udało się rozpocząć lub zapisać nagrania. Przygotuj nowe nagranie ze zgłoszenia.",
    "Ta przeglądarka nie może uruchomić Loom. Sprawdź dostęp do urządzeń i plików cookie innych firm.",
    "Nagranie jest gotowe. Wróć do zgłoszenia, aby dodać link.",
  ],
  tr: [
    "Kaydın ekleneceği alan", "Açıklama", "Yorum", "Kaydı hazırla", "Kayıt penceresini aç", "Kayıt penceresini açın ve “Taskcup’a ekle” seçeneğini belirleyin.",
    "Kaydı ekle", "Kayıt eklenmeye hazır.", "Kayıt eklendi.", "İşlem başarısız oldu. İzinlerinizi kontrol edip tekrar deneyin.", "Açıklama değişti. Kaydı güncel açıklamaya eklemeyi deneyin.",
    "Loom kayıt bağlantısını kontrol edin.", "Loom’da aç", "Loom kaydı", "Loom ile kaydet", "Kaydet", "Taskcup’a ekle",
    "Kayıt başlatılamadı veya kaydedilemedi. İş kaydından yeni bir kayıt hazırlayın.",
    "Bu tarayıcı Loom’u başlatamıyor. Cihaz erişimini ve üçüncü taraf çerezlerini kontrol edin.",
    "Kayıt hazır. Bağlantıyı eklemek için iş kaydına dönün.",
  ],
  id: [
    "Tambahkan rekaman ke", "Deskripsi", "Komentar", "Siapkan perekam", "Buka perekam", "Buka perekam dan pilih “Tambahkan ke Taskcup”.",
    "Tambahkan rekaman", "Rekaman siap ditambahkan.", "Rekaman ditambahkan.", "Tindakan gagal. Periksa akses Anda dan coba lagi.", "Deskripsi telah berubah. Coba tambahkan rekaman ke deskripsi terbaru.",
    "Periksa tautan rekaman Loom.", "Buka di Loom", "Rekaman Loom", "Rekam dengan Loom", "Rekam", "Tambahkan ke Taskcup",
    "Rekaman tidak dapat dimulai atau disimpan. Siapkan perekam baru dari tugas.",
    "Browser ini tidak dapat memulai Loom. Periksa akses ke perangkat dan cookie pihak ketiga.",
    "Rekaman sudah siap. Kembali ke tugas untuk menambahkan tautan.",
  ],
  'zh-CN': [
    "将录制添加到", "描述", "评论", "准备录制", "打开录制窗口", "打开录制窗口并选择“添加到 Taskcup”。",
    "添加录制", "录制已就绪，可以添加。", "已添加录制。", "操作失败。请检查访问权限后重试。", "描述已更改。请尝试将录制添加到当前描述。",
    "请检查 Loom 录制链接。", "在 Loom 中打开", "Loom 录制", "使用 Loom 录制", "录制", "添加到 Taskcup",
    "无法开始或保存录制。请从事项中重新准备录制。",
    "此浏览器无法启动 Loom。请检查设备访问权限和第三方 Cookie 设置。",
    "录制已就绪。返回事项以添加链接。",
  ],
  fa: [
    "افزودن ضبط به", "توضیحات", "دیدگاه", "آماده‌سازی ضبط", "باز کردن پنجرهٔ ضبط", "پنجرهٔ ضبط را باز کنید و «افزودن به Taskcup» را انتخاب کنید.",
    "افزودن ضبط", "ضبط آمادهٔ افزودن است.", "ضبط افزوده شد.", "عملیات انجام نشد. دسترسی را بررسی کنید و دوباره تلاش کنید.", "توضیحات تغییر کرده است. دوباره ضبط را به توضیحات فعلی اضافه کنید.",
    "پیوند ضبط Loom را بررسی کنید.", "باز کردن در Loom", "ضبط Loom", "ضبط با Loom", "ضبط", "افزودن به Taskcup",
    "شروع یا ذخیرهٔ ضبط ممکن نبود. از داخل کار ضبط تازه‌ای آماده کنید.",
    "این مرورگر نمی‌تواند Loom را اجرا کند. دسترسی به دستگاه‌ها و کوکی‌های شخص ثالث را بررسی کنید.",
    "ضبط آماده است. برای افزودن پیوند به کار برگردید.",
  ],
  cs: [
    "Přidat záznam do", "Popis", "Komentář", "Připravit nahrávání", "Otevřít okno nahrávání", "Otevřete okno nahrávání a vyberte „Přidat do Taskcup“.",
    "Přidat záznam", "Záznam je připraven k přidání.", "Záznam byl přidán.", "Akce se nezdařila. Zkontrolujte oprávnění a zkuste to znovu.", "Popis byl změněn. Zkuste přidat záznam k aktuálnímu popisu.",
    "Zkontrolujte odkaz na záznam Loom.", "Otevřít v Loom", "Záznam Loom", "Nahrávat pomocí Loom", "Nahrávat", "Přidat do Taskcup",
    "Záznam se nepodařilo spustit nebo uložit. Připravte nové nahrávání z úkolu.",
    "Prohlížeč nemůže spustit Loom. Zkontrolujte přístup k zařízením a souborům cookie třetích stran.",
    "Záznam je připraven. Vraťte se k úkolu a přidejte odkaz.",
  ],
};

export function loomCopy(locale: string | null | undefined) {
  const language = matchLocale(locale) ?? 'en';
  const [target, description, comment, prepare, open, waiting, insert, ready, added, error, conflict,
    invalidLink, openLink, playerTitle, title, record, send, recordError, unsupported, done] = copy[language];
  return {language, target, description, comment, prepare, open, waiting, insert, ready, added, error, conflict,
    invalidLink, openLink, playerTitle, title, record, send, recordError, unsupported, done};
}
