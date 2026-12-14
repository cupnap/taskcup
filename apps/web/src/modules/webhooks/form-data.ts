export function readTextField(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

export function actorChange(initial: string, submitted: string | undefined): {actorId: string | null} | undefined {
  if (submitted === undefined) return undefined;
  const next = submitted.trim().toLowerCase();
  return next === initial ? undefined : {actorId: next || null};
}
