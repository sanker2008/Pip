export const avatarPaths = Array.from({ length: 96 }, (_, index) =>
  'avatars/monster-' + String(index + 1).padStart(2, '0') + '.png');

export const backgroundIds = ['tide', 'iris', 'peach', 'sky', 'meadow', 'berry'];

export function avatarBackground(value) {
  if (typeof value === 'string' && value.length === 7 && /^#[a-f\d]{6}$/i.test(value)) return value.toLowerCase();
  return backgroundIds.includes(value) ? value : '';
}
