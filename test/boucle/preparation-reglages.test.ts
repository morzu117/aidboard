import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { lireReglagesBoucle } from '../../src/daemon/boucle/reglages.js';
import { commitFile, sh } from '../helpers/git.js';

let depot: string;

beforeEach(() => {
  depot = mkdtempSync(join(tmpdir(), 'aid-preparation-reglages-'));
  sh(depot, 'init', '-q');
});

afterEach(() => rmSync(depot, { recursive: true, force: true }));

function enregistrer(reglages: string) {
  commitFile(depot, 'agent.yml', `boucle: { preparation: { ${reglages} } }\n`);
  return sh(depot, 'rev-parse', 'HEAD');
}

it.each([
  ['', 80, 60],
  ['quota_max: 1', 1, 60],
  ['quota_max: 100, quota_age_max: 1', 80, 1],
  ['quota_age_max: 600', 80, 60],
  ['quota_max: invalide, quota_age_max: invalide', 80, 60],
])('lit les réglages de préparation et leurs défauts (%s)', async (yaml, quotaMax, quotaAgeMax) => {
  expect(await lireReglagesBoucle(depot, enregistrer(yaml))).toMatchObject({
    preparation: { quotaMax, quotaAgeMax },
  });
});

it('lit les quotas au commit demandé, malgré un HEAD et un fichier modifié différents', async () => {
  const go = enregistrer('quota_max: 75, quota_age_max: 15');
  enregistrer('quota_max: 90, quota_age_max: 30');
  writeFileSync(join(depot, 'agent.yml'), 'boucle: { preparation: { quota_max: 0 } }\n');
  expect(await lireReglagesBoucle(depot, go)).toMatchObject({
    preparation: { quotaMax: 75, quotaAgeMax: 15 },
  });
});

it.each([
  ['quota_max', '0'],
  ['quota_max', '101'],
  ['quota_max', '"80"'],
  ['quota_age_max', '0'],
  ['quota_age_max', '-1'],
  ['quota_age_max', '1.5'],
  ['quota_age_max', '"60"'],
])('un réglage invalide boucle.preparation.%s = %s reprend le défaut', async (cle, valeur) => {
  expect(await lireReglagesBoucle(depot, enregistrer(`${cle}: ${valeur}`))).toMatchObject({
    preparation: { quotaMax: 80, quotaAgeMax: 60 },
  });
});
