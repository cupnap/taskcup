declare module 'virtual:taskcup-offline-messages' {
  const messages: {en: Record<string, string>} & Partial<Record<import('@taskcup/shared').AppLocale, Record<string, string>>>;
  export default messages;
}

declare module 'virtual:taskcup-push-messages' {
  const messages: {en: Record<string, string>} & Partial<Record<import('@taskcup/shared').AppLocale, Record<string, string>>>;
  export default messages;
}
