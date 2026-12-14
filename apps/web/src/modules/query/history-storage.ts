export const queryHistoryKey = (userId: string) => 'taskcup.query-history:' + userId;

export function forgetQueryHistory(userId: string) {
  try { window.localStorage.removeItem(queryHistoryKey(userId)); } catch { /* Storage can be unavailable. */ }
}
