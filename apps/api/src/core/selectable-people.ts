// Account directories can also display inactive people. A pending self-signup
// is private until mailbox confirmation, federation, or an explicit invitation.
export function registeredPerson(alias: string) {
  return `NOT ${alias}.anonymous_author AND ${alias}.deleted_at IS NULL
    AND NOT EXISTS (SELECT FROM sso_signup_pending pending WHERE pending.user_id=${alias}.id)`;
}

export function selectablePerson(alias: string) {
  return `${alias}.active AND ${registeredPerson(alias)}`;
}

// Background actors need current product admission even when they have no session.
export function admittedAccount(alias: string) {
  return `${selectablePerson(alias)} AND directory_product_allowed(${alias})`;
}
