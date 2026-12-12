import { expect, test } from '@playwright/test';

test('échoue volontairement dans le gate e2e', () => {
  // ESSAI 75.6g : défaut volontaire, ne jamais merger
  expect(1).toBe(2);
});
