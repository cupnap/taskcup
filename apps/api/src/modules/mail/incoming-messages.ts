import type {AppLocale} from '@taskcup/shared';

export const incomingMailKeys = [
  'incoming.attachments', 'incoming.disabled', 'incoming.tooLarge', 'incoming.commentShortened',
  'incoming.descriptionShortened', 'incoming.originalAttached', 'incoming.noSubject',
] as const;
type Incoming = readonly [string, string, string, string, string, string, string];
const english: Incoming = [
  'Attachments not saved:', 'attachments are disabled', 'file size limit exceeded', 'Comment shortened.',
  'Description shortened.', 'The full email is attached as original-message.eml.', '(No subject)',
];
const messages: Record<AppLocale, Incoming> = {
  en: english,
  ru: ['Вложения не сохранены:', 'вложения отключены', 'превышен размер файла', 'Комментарий сокращён.', 'Описание сокращено.', 'Полное письмо приложено в файле original-message.eml.', '(Без темы)'],
  cs: ['Přílohy nebyly uloženy:', 'přílohy jsou vypnuté', 'soubor překročil maximální velikost', 'Komentář byl zkrácen.', 'Popis byl zkrácen.', 'Celý e-mail je přiložen jako original-message.eml.', '(Bez předmětu)'],
  de: ['Anhänge wurden nicht gespeichert:', 'Anhänge sind deaktiviert', 'die Datei überschreitet die zulässige Größe', 'Der Kommentar wurde gekürzt.', 'Die Beschreibung wurde gekürzt.', 'Die vollständige E-Mail ist als original-message.eml angehängt.', '(Kein Betreff)'],
  es: ['No se han guardado los adjuntos:', 'los adjuntos están desactivados', 'el archivo supera el tamaño permitido', 'Se ha acortado el comentario.', 'Se ha acortado la descripción.', 'El correo completo se adjunta como original-message.eml.', '(Sin asunto)'],
  fr: ['Pièces jointes non enregistrées :', 'les pièces jointes sont désactivées', 'la taille maximale du fichier est dépassée', 'Le commentaire a été raccourci.', 'La description a été raccourcie.', 'Le message complet est joint dans le fichier original-message.eml.', '(Sans objet)'],
  it: ['Allegati non salvati:', 'gli allegati sono disattivati', 'il file supera la dimensione massima', 'Il commento è stato abbreviato.', 'La descrizione è stata abbreviata.', 'Il messaggio completo è allegato come original-message.eml.', '(Nessun oggetto)'],
  ja: ['添付ファイルを保存できませんでした:', 'ファイルの添付が無効になっています', 'ファイルがサイズ上限を超えています', 'コメントを短縮しました。', '説明を短縮しました。', '元のメール全体は original-message.eml として添付されています。', '（件名なし）'],
  nl: ['Bijlagen zijn niet opgeslagen:', 'bijlagen zijn uitgeschakeld', 'het bestand is groter dan toegestaan', 'De opmerking is ingekort.', 'De beschrijving is ingekort.', 'Het volledige bericht is bijgevoegd als original-message.eml.', '(Geen onderwerp)'],
  pl: ['Nie zapisano załączników:', 'załączniki są wyłączone', 'plik przekracza dozwolony rozmiar', 'Komentarz został skrócony.', 'Opis został skrócony.', 'Całą wiadomość załączono jako original-message.eml.', '(Brak tematu)'],
  'pt-BR': ['Os anexos não foram salvos:', 'os anexos estão desativados', 'o arquivo excede o limite de tamanho', 'O comentário foi abreviado.', 'A descrição foi abreviada.', 'O e-mail completo está no anexo original-message.eml.', '(Sem assunto)'],
  tr: ['Ekler kaydedilmedi:', 'ekler devre dışı', 'dosya boyutu sınırı aşıldı', 'Yorum kısaltıldı.', 'Açıklama kısaltıldı.', 'E-postanın tamamı original-message.eml dosyası olarak eklendi.', '(Konu yok)'],
  'zh-CN': ['未保存附件：', '附件功能已禁用', '文件超出大小限制', '评论已截短。', '描述已截短。', '完整邮件已附在 original-message.eml 文件中。', '（无主题）'],
  id: [
    'Lampiran tidak disimpan:', 'lampiran dinonaktifkan', 'ukuran berkas melebihi batas',
    'Komentar dipersingkat.', 'Deskripsi dipersingkat.', 'Email lengkap dilampirkan dalam berkas original-message.eml.',
    '(Tanpa subjek)',
  ],
  fa: [
    'پیوست‌ها ذخیره نشدند:', 'پیوست‌ها غیرفعال‌اند', 'اندازهٔ فایل از حد مجاز بیشتر است',
    'نظر کوتاه شد.', 'توضیحات کوتاه شد.', 'متن کامل ایمیل در فایل original-message.eml پیوست شده است.',
    '(بدون موضوع)',
  ],
};

const keys: readonly string[] = incomingMailKeys;
export function incomingMailText(locale: AppLocale, key: string): string | undefined {
  return messages[locale][keys.indexOf(key)];
}
