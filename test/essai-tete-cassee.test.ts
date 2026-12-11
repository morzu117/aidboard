import { expect, test } from 'vitest';

test('échoue volontairement dans le gate unitaire', () => {
  // ESSAI 75.6g : défaut volontaire, ne jamais merger
  expect(1).toBe(2);
});
