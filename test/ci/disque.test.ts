import { expect, it } from 'vitest';
import { placeSuffisante } from '../../ci/disque.js';

it('accepte le seuil exact et refuse un octet de moins', () => {
  expect(placeSuffisante(100, 100)).toBe(true);
  expect(placeSuffisante(99, 100)).toBe(false);
  expect(placeSuffisante(101, 100)).toBe(true);
}, 1000);

it('utilise par défaut un seuil de 15 milliards d’octets', () => {
  expect(placeSuffisante(15e9)).toBe(true);
  expect(placeSuffisante(15e9 - 1)).toBe(false);
}, 1000);
