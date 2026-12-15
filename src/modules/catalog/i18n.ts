import { z } from 'zod';
import type { I18n } from '../../db/schema/index.js';

export const LANGS = ['en', 'km'] as const;
export type Lang = (typeof LANGS)[number];
export const langSchema = z.enum(LANGS).default('en');

export function pick(value: I18n | null | undefined, lang: Lang): string | null {
  if (!value) return null;
  return (lang === 'km' ? value.km : undefined) ?? value.en;
}

// Older shops have English-only seed data. Translate known UI labels at read
// time without overwriting staff translations, product names or descriptions.
const defaultLabels = new Map<string, string>([
  ['Matchday gear for Phnom Penh', 'សម្ភារៈកីឡាសម្រាប់ថ្ងៃប្រកួតនៅភ្នំពេញ'],
  ['Boots, kits and F1 teamwear across 3 branches', 'ស្បែកជើងបាល់ទាត់ ឈុតកីឡា និងសម្លៀកបំពាក់ក្រុម F1 មាននៅសាខាទាំងបី'],
  ['Best sellers', 'ទំនិញលក់ដាច់ជាងគេ'],
  ['Shop by category', 'ទិញតាមប្រភេទ'],
  ['New arrivals', 'ទំនិញទើបមកដល់'],
  ['Football Boots', 'ស្បែកជើងបាល់ទាត់'],
  ['Jerseys & Kits', 'អាវ និងឈុតបាល់ទាត់'],
  ['Match Balls', 'បាល់សម្រាប់ប្រកួត'],
  ['Jackets', 'អាវក្រៅ'],
  ['F1 Motorsport', 'សម្លៀកបំពាក់ក្រុម F1'],
  ['GK & Essentials', 'សម្ភារៈអ្នកចាំទី និងសម្ភារៈចាំបាច់'],
  ['Phnom Penh rider delivery', 'ដឹកជូនក្នុងភ្នំពេញ'],
  ['Province courier', 'ផ្ញើតាមក្រុមហ៊ុនដឹកជញ្ជូនទៅខេត្ត'],
  ['Pick up in store', 'មកយកនៅហាង'],
  ['Same or next day', 'ក្នុងថ្ងៃនេះ ឬថ្ងៃស្អែក'],
  ['2–3 days', 'ពី ២ ទៅ ៣ ថ្ងៃ'],
  ['Ready the same day', 'អាចមកយកក្នុងថ្ងៃដដែល'],
]);

export function shopLabel(value: I18n | null | undefined, lang: Lang): string | null {
  if (lang === 'km' && value && !value.km?.trim()) return defaultLabels.get(value.en) ?? value.en;
  return pick(value, lang);
}
