import type { ParsedMail } from './parser';

function unfoldComments(value: string) {
  let depth = 0;
  let quoted = false;
  const output: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char === '\\' && (quoted || depth)) {
      if (!depth && i + 1 < value.length) output.push(char, value[i + 1]!);
      i++;
    } else if (char === '(' && !quoted) {
      if (!depth) output.push(' ');
      depth++;
    } else if (char === ')' && depth) depth--;
    else if (!depth) {
      if (char === '"') quoted = !quoted;
      output.push(char);
    }
  }
  return output.join('');
}

const recognized = /^\s*(dkim|spf|dmarc)(?:\/\d+)?\s*=\s*([a-z]+)\b/i;
const property = /(?:^|\s)(header\.(?:d|i|from)|smtp\.mailfrom)\s*=\s*(?:"([^"]*)"|([^\s";]+))/gi;

function aligned(result: string, method: string, address: string) {
  const fromDomain = address.split('@').at(-1);
  const parameters = new Map([...result.matchAll(property)].map(match =>
    [match[1]!.toLowerCase(), (match[2] ?? match[3]!).toLowerCase()]));
  const authenticated = method === 'dkim' ? (parameters.get('header.d') ?? parameters.get('header.i'))
    : method === 'spf' ? parameters.get('smtp.mailfrom') : parameters.get('header.from');
  return authenticated?.replace(/^<|>$/g, '').split('@').at(-1) === fromDomain;
}

export function senderAuthentication(mail: ParsedMail, required: boolean, trusted: string | null) {
  let pass = false;
  for (const field of mail.authentication) {
    const [authserv, ...results] = unfoldComments(field).split(';');
    const fromGateway = authserv?.trim().split(/\s+/)[0]?.toLowerCase() === trusted;
    for (const result of results) {
      const match = recognized.exec(result);
      if (!match) continue;
      const method = match[1]!.toLowerCase();
      const status = match[2]!.toLowerCase();
      if (status === 'fail') return false;
      if (required && fromGateway && status === 'pass' && mail.from && aligned(result, method, mail.from)) pass = true;
    }
  }
  return !required || pass;
}
