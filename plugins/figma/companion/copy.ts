import {matchLocale, type AppLocale} from '../../../packages/shared/src/modules/localization/locale-tags.ts';

type Copy = readonly [
  design: string, key: string, open: string, backlink: string, invalid: string, unavailable: string, opened: string,
];

const companionCopy: Record<AppLocale, Copy> = {
  en: [
    "Copied design link", "Taskcup issue key", "Open issue",
    "Add a link to the issue to the selected layer",
    "Check the design URL and issue key.",
    "Could not add the link to this layer. Check permissions or clear the checkbox.",
    "Confirm the link on the issue page.",
  ],
  es: [
    "Enlace del diseño copiado", "Clave de la incidencia de Taskcup", "Abrir incidencia",
    "Añadir un enlace a la incidencia en la capa seleccionada",
    "Comprueba la URL del diseño y la clave de la incidencia.",
    "No se pudo añadir el enlace a esta capa. Comprueba los permisos o desmarca la casilla.",
    "Confirma el vínculo en la página de la incidencia.",
  ],
  de: [
    "Kopierter Designlink", "Taskcup-Vorgangsschlüssel", "Vorgang öffnen",
    "Der ausgewählten Ebene einen Link zum Vorgang hinzufügen",
    "Prüfe die Design-URL und den Vorgangsschlüssel.",
    "Der Link konnte nicht zur Ebene hinzugefügt werden. Prüfe deine Berechtigungen oder deaktiviere das Kontrollkästchen.",
    "Bestätige die Verknüpfung auf der Vorgangsseite.",
  ],
  ja: [
    "コピーしたデザインリンク", "Taskcup の課題キー", "課題を開く",
    "選択したレイヤーに課題へのリンクを追加",
    "デザインの URL と課題キーを確認してください。",
    "レイヤーにリンクを追加できませんでした。権限を確認するか、チェックボックスをオフにしてください。",
    "課題ページでリンクを確認してください。",
  ],
  fr: [
    "Lien copié de la maquette", "Clé du ticket Taskcup", "Ouvrir le ticket",
    "Ajouter un lien vers le ticket au calque sélectionné",
    "Vérifiez l’URL de la maquette et la clé du ticket.",
    "Impossible d’ajouter le lien à ce calque. Vérifiez vos autorisations ou décochez la case.",
    "Confirmez l’association sur la page du ticket.",
  ],
  'pt-BR': [
    "Link do design copiado", "Chave da tarefa no Taskcup", "Abrir tarefa",
    "Adicionar um link para a tarefa à camada selecionada",
    "Verifique a URL do design e a chave da tarefa.",
    "Não foi possível adicionar o link à camada. Verifique as permissões ou desmarque a caixa.",
    "Confirme o vínculo na página da tarefa.",
  ],
  ru: [
    "Скопированная ссылка на макет", "Ключ задачи Taskcup", "Открыть задачу",
    "Добавить ссылку на задачу к выбранному слою",
    "Проверьте ссылку на макет и ключ задачи.",
    "Не удалось добавить ссылку к слою. Проверьте права или снимите флажок.",
    "Подтвердите связывание на странице задачи.",
  ],
  it: [
    "Link del design copiato", "Chiave dell’attività Taskcup", "Apri l’attività",
    "Aggiungi un link all’attività al livello selezionato",
    "Controlla l’URL del design e la chiave dell’attività.",
    "Impossibile aggiungere il link al livello. Controlla le autorizzazioni o deseleziona la casella.",
    "Conferma il collegamento nella pagina dell’attività.",
  ],
  nl: [
    "Gekopieerde ontwerplink", "Taskcup-werkitemsleutel", "Werkitem openen",
    "Voeg een link naar het werkitem toe aan de geselecteerde laag",
    "Controleer de ontwerp-URL en de werkitemsleutel.",
    "De link kon niet aan deze laag worden toegevoegd. Controleer je rechten of schakel het selectievakje uit.",
    "Bevestig de koppeling op de pagina van het werkitem.",
  ],
  pl: [
    "Skopiowany link do projektu", "Klucz zgłoszenia Taskcup", "Otwórz zgłoszenie",
    "Dodaj link do zgłoszenia do wybranej warstwy",
    "Sprawdź adres URL projektu i klucz zgłoszenia.",
    "Nie udało się dodać linku do warstwy. Sprawdź uprawnienia lub odznacz pole.",
    "Potwierdź powiązanie na stronie zgłoszenia.",
  ],
  tr: [
    "Kopyalanan tasarım bağlantısı", "Taskcup iş kaydı anahtarı", "İş kaydını aç",
    "Seçili katmana iş kaydı bağlantısı ekle",
    "Tasarım URL’sini ve iş kaydı anahtarını kontrol edin.",
    "Bağlantı bu katmana eklenemedi. İzinleri kontrol edin veya onay kutusunu temizleyin.",
    "Bağlantıyı iş kaydı sayfasında onaylayın.",
  ],
  id: [
    "Tautan desain yang disalin", "Kunci tugas Taskcup", "Buka tugas",
    "Tambahkan tautan ke tugas pada layer yang dipilih",
    "Periksa URL desain dan kunci tugas.",
    "Tautan tidak dapat ditambahkan ke layer ini. Periksa izin atau kosongkan kotak centang.",
    "Konfirmasi tautan pada halaman tugas.",
  ],
  'zh-CN': [
    "复制的设计链接", "Taskcup 事项键", "打开事项",
    "将事项的链接添加到选定图层",
    "请检查设计 URL 和事项键。",
    "无法将链接添加到此图层。请检查权限或取消勾选。",
    "请在事项页面确认关联。",
  ],
  fa: [
    "پیوند کپی‌شدهٔ طرح", "کلید کار در Taskcup", "باز کردن کار",
    "افزودن پیوند کار به لایهٔ انتخاب‌شده",
    "نشانی طرح و کلید کار را بررسی کنید.",
    "افزودن پیوند به این لایه ممکن نبود. مجوزها را بررسی کنید یا تیک را بردارید.",
    "پیوند را در صفحهٔ کار تأیید کنید.",
  ],
  cs: [
    "Zkopírovaný odkaz na návrh", "Klíč úkolu v Taskcup", "Otevřít úkol",
    "Přidat odkaz na úkol do vybrané vrstvy",
    "Zkontrolujte adresu URL návrhu a klíč úkolu.",
    "Odkaz se nepodařilo přidat do vrstvy. Zkontrolujte oprávnění nebo zrušte zaškrtnutí.",
    "Potvrďte propojení na stránce úkolu.",
  ],
};

export function figmaCompanionCopy(locale: string) {
  const language = matchLocale(locale) ?? 'en';
  const [design, key, open, backlink, invalid, unavailable, opened] = companionCopy[language];
  return {language, design, key, open, backlink, invalid, unavailable, opened};
}
