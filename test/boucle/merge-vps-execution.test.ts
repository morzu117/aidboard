import { afterEach, describe, expect, test } from 'vitest';
import { executerMergeDaemon, preparerMergeDaemon } from '../../src/daemon/boucle/mergeur.js';
import { sh } from '../helpers/git.js';
import {
  appelsApi,
  appelsMerge,
  boucleAuMerge,
  nettoyerMontages,
  preparerMontage,
  reglesTransition,
  type ModeCiGarde,
  type Montage,
  type Sujet,
} from '../helpers/montage-garde-vps.js';
import { sshKeygenDisponible } from '../helpers/verdict-signe.js';
import { publierVerdict, verdictValide } from '../helpers/verdict-vps.js';

/*
 * 77.6.3a, D77.6-r et D77.6-t (a) : en mode vps, `executerMergeDaemon` ne lit plus ni `strict`
 * ni les sources des checks. Juste avant `gh pr merge`, il relit les règles du ruleset (sauf en
 * garde aid), le SHA de main, et le verdict signé de la tête par `lireVerdictVps`. Tout écart :
 * une AidHttpError 409 à texte fixe, et aucun `gh pr merge`.
 *
 * Choix du testeur :
 * - le mode, l'id, la garde et le chemin des signataires sont lus dans `modeCi` de l'étape de
 *   merge, figé à `merge_demarre` (D77.6-f) : `executerMergeDaemon(db, params)` garde sa forme ;
 * - textes fixes des 409 : VERDICT_NON_VERT (verdict lu, conclusion autre que success),
 *   VERDICT_ILLISIBLE (absent, illisible, mal signé, autre tête ou autre déclaration),
 *   RULESET_INCOMPLET (une des trois règles manque), RULESET_ILLISIBLE (lecture impossible) ;
 *   la base déplacée garde le texte existant « La base a changé » ;
 * - le verrou (D77.6-t a) est observé par son effet : deux merges simultanés sur le même dépôt
 *   et la même base ne lancent qu'un `gh pr merge` ; le second relit main après la réponse du
 *   premier, la trouve déplacée et rend 409.
 */

const VERDICT_NON_VERT = 'Verdict de la tête non vert';
const VERDICT_ILLISIBLE = 'Verdict de la tête illisible';
const RULESET_INCOMPLET = 'Ruleset de la base incomplet';
const RULESET_ILLISIBLE = 'Ruleset de la base illisible';

afterEach(nettoyerMontages);

async function preparerMerge(
  montage: Montage,
  modeCi: ModeCiGarde,
  sujet: Sujet = montage.premier,
) {
  const boucleId = boucleAuMerge(montage, modeCi, sujet);
  const params = await preparerMergeDaemon(montage.db, sujet.id, {
    type: 'daemon',
    boucleId,
    tete: sujet.tete,
  });
  return params;
}

function sansLectureDesSources(montage: Montage) {
  const appels = montage.appels();
  expect(appelsApi(appels, '/protection')).toEqual([]);
  expect(appelsApi(appels, '/check-runs')).toEqual([]);
  expect(appelsApi(appels, '/statuses')).toEqual([]);
}

describe.skipIf(!sshKeygenDisponible)('executerMergeDaemon en mode vps (D77.6-r)', () => {
  test.each(['squash', 'merge'] as const)(
    'garde ruleset, %s : relit règles et verdict, sans strict ni sources, puis merge',
    async (strategie) => {
      const montage = await preparerMontage({ strategie });
      montage.publier('success');
      const params = await preparerMerge(montage, montage.modeVps());

      await expect(executerMergeDaemon(montage.db, params)).resolves.toBeUndefined();

      const merges = appelsMerge(montage.appels());
      expect(merges).toHaveLength(1);
      expect(merges[0]).toEqual(
        expect.arrayContaining([`--${strategie}`, '--match-head-commit', montage.premier.tete]),
      );
      expect(appelsApi(montage.appels(), '/rules/branches/main').length).toBeGreaterThan(0);
      sansLectureDesSources(montage);
    },
    30_000,
  );

  test('garde aid : aucune lecture des règles, le merge part', async () => {
    const montage = await preparerMontage({ regles: 'erreur' });
    montage.publier('success');
    const params = await preparerMerge(
      montage,
      montage.modeVps({ type: 'aid', jusqu_au: '2027-01-08' }),
    );

    await expect(executerMergeDaemon(montage.db, params)).resolves.toBeUndefined();

    expect(appelsApi(montage.appels(), '/rules/')).toEqual([]);
    expect(appelsMerge(montage.appels())).toHaveLength(1);
    sansLectureDesSources(montage);
  }, 30_000);

  test('le verdict passe rouge entre la condition et l’exécution : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    montage.publier('success', '2026-12-18T10:05:00.000Z');
    const params = await preparerMerge(montage, montage.modeVps());
    // Le VPS rejuge la même tête, plus tard, en rouge.
    montage.publier('failure', '2026-12-18T10:30:00.000Z');

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_NON_VERT,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);

  test('action_required entre la condition et l’exécution : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    montage.publier('success', '2026-12-18T10:05:00.000Z');
    const params = await preparerMerge(montage, montage.modeVps());
    montage.publier('action_required', '2026-12-18T10:30:00.000Z');

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_NON_VERT,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);

  test.each([
    [
      'remplacé par un verdict vert non signé',
      (montage: Montage) => {
        const vert = verdictValide({
          depot: 'mon-depot',
          tete: montage.premier.tete,
          main: montage.base,
          empreinte: montage.empreinte,
        });
        publierVerdict(montage.origin, montage.premier.tete, JSON.stringify(vert));
      },
    ],
    [
      'remplacé par un verdict vert signé par une autre clé',
      (montage: Montage) => {
        montage.publier('success', '2026-12-18T10:30:00.000Z', { cle: montage.autre });
      },
    ],
    [
      'supprimé',
      (montage: Montage) => {
        sh(montage.origin, 'update-ref', '-d', `refs/aid-ci/${montage.premier.tete}`);
      },
    ],
  ])(
    'la signature devient invalide entre-temps (%s) : 409, aucun merge',
    async (_cas, alterer) => {
      const montage = await preparerMontage();
      montage.publier('success');
      const params = await preparerMerge(montage, montage.modeVps());
      alterer(montage);

      await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
        status: 409,
        message: VERDICT_ILLISIBLE,
      });
      expect(appelsMerge(montage.appels())).toEqual([]);
    },
    30_000,
  );

  test.each(['deletion', 'non_fast_forward', 'pull_request'])(
    'la règle %s est retirée entre la condition et l’exécution : 409, aucun merge',
    async (retiree) => {
      const montage = await preparerMontage();
      montage.publier('success');
      const params = await preparerMerge(montage, montage.modeVps());
      montage.configurer({ regles: reglesTransition(0, retiree) });

      await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
        status: 409,
        message: RULESET_INCOMPLET,
      });
      expect(appelsMerge(montage.appels())).toEqual([]);
    },
    30_000,
  );

  test('les règles deviennent illisibles entre-temps : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    montage.publier('success');
    const params = await preparerMerge(montage, montage.modeVps());
    montage.configurer({ regles: 'erreur' });

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: RULESET_ILLISIBLE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);

  test('main avance entre-temps : 409, aucun merge (relecture de main gardée)', async () => {
    const montage = await preparerMontage();
    montage.publier('success');
    const params = await preparerMerge(montage, montage.modeVps());
    const avance = sh(
      montage.origin,
      'commit-tree',
      `${montage.base}^{tree}`,
      '-p',
      montage.base,
      '-m',
      'Autre merge',
    );
    sh(montage.origin, 'update-ref', 'refs/heads/main', avance);

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: 'La base a changé',
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);

  test('le mode figé sans signataires (forme du 77.6.1) : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    montage.publier('success');
    const params = await preparerMerge(montage, { ci: 'vps', id: 'mon-depot' } as ModeCiGarde);

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_ILLISIBLE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)('verrou de merge par dépôt et par base (D77.6-t a)', () => {
  test('deux merges simultanés sur la même base ne se doublent pas', async () => {
    const montage = await preparerMontage();
    const second = montage.ajouterSujet();
    montage.publier('success', undefined, { sujet: montage.premier });
    montage.publier('success', undefined, { sujet: second });
    const params = [
      await preparerMerge(montage, montage.modeVps(), montage.premier),
      await preparerMerge(montage, montage.modeVps(), second),
    ];
    // gh pr merge prend son temps : sans verrou, les deux relectures de main se croisent.
    montage.configurer({ delaiMergeMs: 1500 });

    const issues = await Promise.allSettled(
      params.map((parametres) => executerMergeDaemon(montage.db, parametres)),
    );

    expect(appelsMerge(montage.appels())).toHaveLength(1);
    expect(issues.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const refus = issues.filter((issue) => issue.status === 'rejected');
    expect(refus).toHaveLength(1);
    expect((refus[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      message: 'La base a changé',
    });
  }, 60_000);
});
