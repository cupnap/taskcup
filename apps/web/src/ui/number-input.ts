export function asciiDigits(value: string) {
  return value.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, digit => String('٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹'.indexOf(digit) % 10));
}

export function acceptLocalizedNumbers(document: Document) {
  function insert(event: InputEvent | ClipboardEvent, value: string | null) {
    const field = event.target;
    if (!(field instanceof HTMLInputElement) || field.type !== 'number' || field.readOnly || field.disabled ||
        !event.cancelable || value == null) return;
    const normalized = asciiDigits(value).replaceAll('٫', '.');
    if (normalized !== value && document.execCommand('insertText', false, normalized)) event.preventDefault();
  }
  document.addEventListener('beforeinput', event => insert(event, event.data));
  document.addEventListener('paste', event => insert(event, event.clipboardData?.getData('text') ?? null));
}
