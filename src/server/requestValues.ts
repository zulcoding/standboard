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
