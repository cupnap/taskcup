import {formatIcuMessage, type AppLocale} from '@taskcup/shared';

const english = 'A commit message command could not run the “{transition}” transition. Open it in Taskcup and fill in the required fields.';
const messages: Record<AppLocale, string> = {
  ru: 'Команда из сообщения коммита не смогла выполнить переход «{transition}». Откройте переход в Taskcup и заполните обязательные поля.',
  en: english,
  cs: 'Příkaz ze zprávy commitu nemohl provést přechod „{transition}“. Otevřete ho v Taskcupu a vyplňte povinná pole.',
  de: 'Ein Befehl aus der Commit-Nachricht konnte den Übergang „{transition}“ nicht ausführen. Öffnen Sie ihn in Taskcup und füllen Sie die Pflichtfelder aus.',
  es: 'Un comando del mensaje de commit no pudo ejecutar la transición «{transition}». Ábrela en Taskcup y rellena los campos obligatorios.',
  fr: 'Une commande du message de commit n’a pas pu exécuter la transition « {transition} ». Ouvrez-la dans Taskcup et renseignez les champs obligatoires.',
  it: 'Un comando nel messaggio di commit non ha potuto eseguire la transizione «{transition}». Aprila in Taskcup e compila i campi obbligatori.',
  ja: 'コミットメッセージ内のコマンドで「{transition}」を実行できませんでした。Taskcup でトランジションを開き、必須フィールドを入力してください。',
  nl: 'Een opdracht uit het commitbericht kon de overgang ‘{transition}’ niet uitvoeren. Open de overgang in Taskcup en vul de verplichte velden in.',
  pl: 'Nie udało się wykonać przejścia „{transition}” za pomocą polecenia z opisu commitu. Otwórz przejście w Taskcupie i wypełnij wymagane pola.',
  'pt-BR': 'Um comando da mensagem de commit não pôde executar a transição “{transition}”. Abra a transição na Taskcup e preencha os campos obrigatórios.',
  tr: 'Commit mesajındaki komut “{transition}” geçişini çalıştıramadı. Geçişi Taskcup’ta açın ve zorunlu alanları doldurun.',
  'zh-CN': '提交消息中的命令无法执行“{transition}”转换。请在 Taskcup 中打开该转换并填写必填字段。',
  id: 'Perintah dalam pesan komit tidak dapat menjalankan transisi «{transition}». Buka transisi itu di Taskcup dan isi bidang yang wajib diisi.',
  fa: 'یکی از دستورهای پیام کامیت نتوانست گذار «{transition}» را اجرا کند. گذار را در Taskcup باز کنید و فیلدهای الزامی را پر کنید.',
};

export function smartCommitRequiredFields(locale: AppLocale, transition: string) {
  return formatIcuMessage(messages[locale], locale, {transition});
}
