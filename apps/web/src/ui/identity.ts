import type { useText } from '../i18n';
import { RequestError } from '../client';

export function personLabel(person: {name: string; active?: boolean; serviceAccount?: boolean}, t: ReturnType<typeof useText>['t']) {
  const name = person.serviceAccount ? t('integrations.botName', {name:person.name}) : person.name;
  return person.active === false ? t('workspace.inactivePerson', {name}) : name;
}

export function initials(name: string, locale: string) {
  const words = name.trim().split(/\s+/);
  const parts = words.length > 1 ? [words[0], words.at(-1)] : words;
  return parts
    .map((word) => Array.from(word ?? '')[0] ?? '')
    .join('')
    .toLocaleUpperCase(locale);
}

export const avatarImageTypes = ['image/jpeg', 'image/png', 'image/webp'];

export async function avatarImage(file: File) {
  if (file.size > 10_000_000 || !avatarImageTypes.includes(file.type))
    throw new RequestError('INVALID_AVATAR', 400);
  const image = await createImageBitmap(file).catch(() => {
    throw new RequestError('INVALID_AVATAR', 400);
  });
  try {
    const crop = Math.min(image.width, image.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = Math.min(crop, 192);
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, (image.width - crop) / 2, (image.height - crop) / 2,
      crop, crop, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', 0.88);
    if (data.length > 90_000) throw new RequestError('INVALID_AVATAR', 400);
    return data;
  } finally {
    image.close();
  }
}
