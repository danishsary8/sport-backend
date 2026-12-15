import { expect, it } from 'vitest';
import { pick, shopLabel } from '../../src/modules/catalog/i18n.js';

it('fills missing Khmer labels from the original shop defaults only', () => {
  expect(shopLabel({ en: 'Football Boots' }, 'km')).toBe('ស្បែកជើងបាល់ទាត់');
  expect(shopLabel({ en: 'Same or next day' }, 'km')).toBe('ក្នុងថ្ងៃនេះ ឬថ្ងៃស្អែក');
  expect(shopLabel({ en: 'Jackets', km: 'អាវធំ' }, 'km')).toBe('អាវធំ');
  expect(shopLabel({ en: 'Jackets' }, 'en')).toBe('Jackets');
  expect(shopLabel({ en: 'Club 2026' }, 'km')).toBe('Club 2026');
  expect(shopLabel(null, 'km')).toBeNull();
  expect(pick({ en: 'Jackets' }, 'km')).toBe('Jackets');
});
