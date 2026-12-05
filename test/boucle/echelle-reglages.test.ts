import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { parse } from 'yaml';
import { lireReglagesBoucle } from '../../src/daemon/boucle/reglages.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';

let dossier: string;
let depot: string;

beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'aid-echelle-reglages-'));
  ({ clone: depot } = makeOriginAndClone(dossier, { local: true }));
});

afterEach(() => rmSync(dossier, { recursive: true, force: true }));

function regler(contenu: string) {
  commitFile(depot, 'agent.yml', contenu);
  return lireReglagesBoucle(depot, sh(depot, 'rev-parse', 'HEAD'));
}

test('conserve l’ordre du manifeste, les modèles optionnels et le plafond déclaré', async () => {
  expect(
    await regler(`
guardrails: { env_cap: 1 }
boucle:
  echelle:
    - { fournisseur: codex, modele: modele-fictif }
    - { fournisseur: claude }
    - { fournisseur: codex }
`),
  ).toMatchObject({
    envCap: 1,
    echelle: [
      { fournisseur: 'codex', modele: 'modele-fictif' },
      { fournisseur: 'claude' },
      { fournisseur: 'codex' },
    ],
  });
});

test('le noyau déclare les deux échelles par genre de dev et le plafond d’environnement', () => {
  const defauts = parse(
    readFileSync(new URL('../../kernel/defaults.yml', import.meta.url), 'utf8'),
  );
  expect(defauts).toMatchObject({
    guardrails: { env_cap: 3 },
    boucle: {
      echelle: {
        claude: [
          { fournisseur: 'claude', modele: 'sonnet' },
          { fournisseur: 'claude', modele: 'opus' },
          { fournisseur: 'codex' },
        ],
        codex: [{ fournisseur: 'codex' }, { fournisseur: 'claude', modele: 'opus' }],
      },
    },
  });
});

test('le dev Codex hérite de Codex puis Claude Opus', async () => {
  expect(await regler('capabilities: { dev_agent: codex }')).toMatchObject({
    envCap: 3,
    echelle: [{ fournisseur: 'codex' }, { fournisseur: 'claude', modele: 'opus' }],
  });
});

test.each(['inconnu', 'claude-dev', 'codex-revue'])(
  'refuse le fournisseur %s dans l’échelle à la lecture du manifeste',
  async (fournisseur) => {
    await expect(regler(`boucle: { echelle: [{ fournisseur: ${fournisseur} }] }`)).rejects.toThrow(
      /boucle\.echelle/,
    );
  },
);

test.each(['0', '-1', '1.5', '"3"'])('refuse env_cap=%s à la lecture', async (plafond) => {
  await expect(regler(`guardrails: { env_cap: ${plafond} }`)).rejects.toThrow(/env_cap/);
});
