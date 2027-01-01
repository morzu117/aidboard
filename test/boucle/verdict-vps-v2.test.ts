import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot-schema.js';
import { conditionsMerge, type FaitsMerge } from '../../src/daemon/boucle/conditions-merge.js';
import { lireVerdictVps, type ResumeVerdict } from '../../src/daemon/boucle/verdict-vps.js';
import { makeOriginAndClone, sh } from '../helpers/git.js';
import { resumeAttendu, verdictValide } from '../helpers/verdict-vps.js';
import { creerCle, ecrireSignataires, publierVerdictSigne } from '../helpers/verdict-signe.js';

/*
 * Acceptation du 77.5.1 côté AID : `lireVerdictVps` lit un verdict `aid-ci-verdict/2` par le
 * validateur partagé, et la condition `ci` reste fausse sur un `action_required` dû à la revue
 * (D77.5-b, D77.5-c). AID ne lit `revue`, `refus` et `fusion` qu'au 77.6.4 : le résumé n'est
 * contraint ici que sur ses champs v1.
 * Format de `revue` : voir `test/ci/verdict-depot-v2.test.ts` (choix du testeur).
 */

const id = 'mon-depot';

// 77.6.3a (D77.6-q) : les verdicts sont signés par la clé du VPS ; un refus garde sa raison.
const RAISON_SCHEMA = 'Verdict refusé par le schéma aid-ci-verdict/1.';
const dossierCles = mkdtempSync(join(tmpdir(), 'aid-verdict-vps-v2-cles-'));
afterAll(() => rmSync(dossierCles, { recursive: true, force: true }));
const cle = creerCle(dossierCles, 'vps');
const signataires = ecrireSignataires(join(dossierCles, 'allowed_signers'), cle);

/** Publie le verdict signé, comme le VPS. */
function publierVerdict(depotNu: string, tete: string, contenu: string) {
  const verdict = JSON.parse(contenu) as { tete: string; conclusion: string; juge_le: string };
  expect(verdict.tete).toBe(tete);
  return publierVerdictSigne(depotNu, verdict, cle);
}

/** Une copie de l'objet sans les clés données. */
function sans(objet: object, ...cles: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(objet).filter(([cle]) => !cles.includes(cle)));
}
const main = 'b'.repeat(40);
const empreinte = 'c'.repeat(40);

const nettoyages: Array<() => void> = [];
afterEach(() => {
  for (const nettoyer of nettoyages.splice(0).reverse()) nettoyer();
});

function preparer() {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-verdict-vps-v2-'));
  nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
  const { origin, clone } = makeOriginAndClone(dossier);
  return { origin, clone, tete: sh(clone, 'rev-parse', 'HEAD') };
}

type Revue = { chemins: string[]; trop_large: boolean; illisible: boolean };

function verdictV2(
  tete: string,
  conclusion: 'success' | 'failure' | 'action_required',
  revue: Revue,
  jobConclusion: 'success' | 'failure' | 'action_required' = 'success',
) {
  const v1 = verdictValide({ depot: id, tete, main, empreinte, conclusion: jobConclusion });
  return {
    ...v1,
    schema: 'aid-ci-verdict/2',
    conclusion,
    revue,
    refus: null,
    fusion: null,
  };
}

const VIDE: Revue = { chemins: [], trop_large: false, illisible: false };
const TOUCHEE: Revue = { chemins: ['conftest.py'], trop_large: false, illisible: false };

function faits(
  tete: string,
  verdict: ResumeVerdict | null,
  lecture: 'lu' | 'absent' | 'illisible',
): FaitsMerge {
  return {
    tete,
    livraison: { phase: 'livraison_prete', categories: [], planIntact: true },
    gate: { tete, issue: 'pass' },
    acceptation: { ok: true, points: ['77.5.1'] },
    revue: { tete, verdicts: ['pass'], findings: [] },
    fournisseurs: { dev: 'claude-modele-fictif', revue: 'codex-modele-fictif' },
    perimetre: { chemins: ['src/note.ts'], motifs: ['src/**'] },
    controles: { fichiersBloquants: [], environnementIntact: true, gitIntact: true },
    tetes: { locale: tete, poussee: tete, pr: tete, propre: true },
    base: { sha: main, incluse: true },
    ci: { source: 'vps', lecture, verdict, empreinteMain: empreinte },
    sources: {
      exigences: [{ context: 'check-fictif', appId: 3 }],
      checkRuns: [
        { name: 'check-fictif', app: { id: 3 }, status: 'completed', conclusion: 'success' },
      ],
      statuts: [],
    },
    arret: { demande: false },
    pr: { brouillon: false, base: 'main', baseAttendue: 'main', fork: false },
    protection: { strict: true },
    isolation: { active: true },
  };
}

async function conditionCi(montage: ReturnType<typeof preparer>) {
  const lecture = await lireVerdictVps(montage.clone, montage.tete, {
    id,
    signataires,
    empreinteCle: cle.empreinte,
  });
  const verdict = lecture.etat === 'lu' ? lecture.verdict : null;
  return conditionsMerge(faits(montage.tete, verdict, lecture.etat)).find(
    ({ nom }) => nom === 'ci',
  );
}

describe('lireVerdictVps lit un verdict aid-ci-verdict/2 (D77.5-c)', () => {
  test('v2 vert, revue vide : lu, et la condition ci est vraie', async () => {
    const montage = preparer();
    const verdict = verdictV2(montage.tete, 'success', VIDE);
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
    const commit = publierVerdict(montage.origin, montage.tete, JSON.stringify(verdict));

    const lecture = await lireVerdictVps(montage.clone, montage.tete, {
      id,
      signataires,
      empreinteCle: cle.empreinte,
    });
    expect(lecture).toMatchObject({
      etat: 'lu',
      commit,
      verdict: resumeAttendu(verdictValide({ depot: id, tete: montage.tete, main, empreinte })),
    });
    expect(await conditionCi(montage)).toMatchObject({ nom: 'ci', vraie: true });
  });

  test('v2 action_required dû à la revue : lu, et la condition ci reste fausse', async () => {
    const montage = preparer();
    const verdict = verdictV2(montage.tete, 'action_required', TOUCHEE);
    expect(validerVerdictDepot(verdict)).toEqual(verdict);
    publierVerdict(montage.origin, montage.tete, JSON.stringify(verdict));

    const lecture = await lireVerdictVps(montage.clone, montage.tete, {
      id,
      signataires,
      empreinteCle: cle.empreinte,
    });
    expect(lecture).toMatchObject({
      etat: 'lu',
      verdict: {
        conclusion: 'action_required',
        jobs: [{ nom: 'gate-24', conclusion: 'success' }],
      },
    });
    const condition = await conditionCi(montage);
    expect(condition?.vraie).toBe(false);
    expect(condition?.raison).toBeUndefined();
  });

  test.each([
    ['trop large', { chemins: [], trop_large: true, illisible: false }],
    ['illisible', { chemins: [], trop_large: false, illisible: true }],
  ] as [string, Revue][])(
    'v2 action_required, revue %s : condition ci fausse',
    async (_l, revue) => {
      const montage = preparer();
      publierVerdict(
        montage.origin,
        montage.tete,
        JSON.stringify(verdictV2(montage.tete, 'action_required', revue)),
      );
      expect(
        (
          await lireVerdictVps(montage.clone, montage.tete, {
            id,
            signataires,
            empreinteCle: cle.empreinte,
          })
        ).etat,
      ).toBe('lu');
      expect((await conditionCi(montage))?.vraie).toBe(false);
    },
  );

  test('v2 sans revue : illisible', async () => {
    const montage = preparer();
    const sansRevue = sans(verdictV2(montage.tete, 'success', VIDE), 'revue');
    publierVerdict(montage.origin, montage.tete, JSON.stringify(sansRevue));
    expect(
      await lireVerdictVps(montage.clone, montage.tete, {
        id,
        signataires,
        empreinteCle: cle.empreinte,
      }),
    ).toEqual({
      etat: 'illisible',
      raison: RAISON_SCHEMA,
    });
    expect((await conditionCi(montage))?.vraie).toBe(false);
  });

  test('v2 success avec une revue non vide (incohérent) : illisible, jamais vert', async () => {
    const montage = preparer();
    publierVerdict(
      montage.origin,
      montage.tete,
      JSON.stringify(verdictV2(montage.tete, 'success', TOUCHEE)),
    );
    expect(
      await lireVerdictVps(montage.clone, montage.tete, {
        id,
        signataires,
        empreinteCle: cle.empreinte,
      }),
    ).toEqual({
      etat: 'illisible',
      raison: RAISON_SCHEMA,
    });
    expect((await conditionCi(montage))?.vraie).toBe(false);
  });

  test('v2 à clé inconnue : illisible', async () => {
    const montage = preparer();
    publierVerdict(
      montage.origin,
      montage.tete,
      JSON.stringify({ ...verdictV2(montage.tete, 'success', VIDE), signature: 'x' }),
    );
    expect(
      await lireVerdictVps(montage.clone, montage.tete, {
        id,
        signataires,
        empreinteCle: cle.empreinte,
      }),
    ).toEqual({
      etat: 'illisible',
      raison: RAISON_SCHEMA,
    });
  });
});
