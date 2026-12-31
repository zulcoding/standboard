import { t } from 'elysia';

export const DivisionIdSchema = t.Union([
  t.Literal('engineering'),
  t.Literal('m2mpd'),
  t.Literal('design'),
]);

export function cleanString(value: unknown, maxLen = 500): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

export function formatCurrentTimeShort(): string {
  const now = new Date();
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}
