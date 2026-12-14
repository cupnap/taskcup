declare const storable:unique symbol;
export type StoredText = string & {readonly [storable]:true};

const unstorable = /\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

// Text read from a file goes to PostgreSQL only through here. PostgreSQL text and jsonb reject
// U+0000, and jsonb rejects unpaired surrogates; a NUL never separates words, so it is dropped.
export function storedText(text:string):StoredText {
  return text.replace(unstorable,match=>match==='\0' ? '' : '�') as StoredText;
}
