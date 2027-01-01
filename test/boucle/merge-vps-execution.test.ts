import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { enregistrer, lire } from '../../src/daemon/boucle/depot.js';
import { executerMergeDaemon, preparerMergeDaemon } from '../../src/daemon/boucle/mergeur.js';
import { sh } from '../helpers/git.js';
import { substituerDeclaration } from '../helpers/objets-git.js';
import {
  appelsApi,
  appelsMerge,
  boucleAuMerge,
  DECLARATION,
  ID,
  nettoyerMontages,
  poserFauxGit,
  preparerMontage,
  reglesTransition,
  type ModeCiGarde,
  type Montage,
  type Sujet,
} from '../helpers/montage-garde-vps.js';
import {
  ecrireSignataires,
  publierVerdictSigne,
  sshKeygenDisponible,
} from '../helpers/verdict-signe.js';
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

/*
 * 77.6.3a, passe 2 : les retours de Codex sur 38bdd57f (tri-codex-7763a.md, D77.6-w à aa).
 *
 * Choix du testeur :
 * - rejeu à l'exécution (D77.6-w) : le verdict refusé comme plus ancien que `etat.verdictsLus`
 *   donne le texte VERDICT_ILLISIBLE, comme tout verdict illisible ; la mémoire est relue et
 *   écrite dans l'état persisté de la boucle (`lire(db, boucleId).etat.verdictsLus`) ;
 * - garde aid expirée (D77.6-y) : l'heure de l'exécution est celle du système (`Date.now()`),
 *   `executerMergeDaemon` ne recevant pas d'horloge ; texte fixe GARDE_AID_EXPIREE ;
 * - base de la PR relue (D77.6-z) : texte fixe BASE_PR_MODIFIEE ;
 * - ruleset sous verrou (D77.6-aa) : observé par son effet, comme le verrou lui-même.
 */

const GARDE_AID_EXPIREE = 'Garde aid expirée';
const BASE_PR_MODIFIEE = 'Base de la PR modifiée';

/** Ce que les conditions ont retenu du dernier verdict vérifié de la tête (D77.6-v). */
function memoriserVerdict(montage: Montage, juge_le: string, sujet: Sujet = montage.premier) {
  const boucle = lire(montage.db, `boucle-${sujet.id}`)!;
  boucle.etat.verdictsLus = { ...boucle.etat.verdictsLus, [`${ID}/${sujet.tete}`]: juge_le };
  enregistrer(montage.db, boucle);
}

const verdictsLus = (montage: Montage, sujet: Sujet = montage.premier) =>
  lire(montage.db, `boucle-${sujet.id}`)!.etat.verdictsLus?.[`${ID}/${sujet.tete}`];

describe.skipIf(!sshKeygenDisponible)('rejeu contrôlé à l’exécution (D77.6-w)', () => {
  test('un vert de 10:20 lu aux conditions, puis un vert signé de 10:10 republié : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    montage.publier('success', '2026-12-18T10:20:00.000Z');
    const params = await preparerMerge(montage, montage.modeVps());
    memoriserVerdict(montage, '2026-12-18T10:20:00.000Z');
    // Un vert plus ancien, toujours bien signé, remplace la ref avant l'exécution.
    montage.publier('success', '2026-12-18T10:10:00.000Z');

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_ILLISIBLE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
    expect(verdictsLus(montage)).toBe('2026-12-18T10:20:00.000Z');
  }, 30_000);

  test('un rouge plus récent, vu seulement à l’exécution, est persisté : le vieux vert relu ensuite est refusé', async () => {
    const montage = await preparerMontage();
    const vert = montage.publier('success', '2026-12-18T10:05:00.000Z').commit;
    const params = await preparerMerge(montage, montage.modeVps());
    memoriserVerdict(montage, '2026-12-18T10:05:00.000Z');
    montage.publier('failure', '2026-12-18T10:30:00.000Z');

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_NON_VERT,
    });
    // Le rouge vérifié est retenu avant la décision, et persisté.
    expect(verdictsLus(montage)).toBe('2026-12-18T10:30:00.000Z');

    // Le vieux vert, toujours bien signé, est remis à sa place.
    sh(montage.origin, 'update-ref', `refs/aid-ci/${montage.premier.tete}`, vert);
    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_ILLISIBLE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
    expect(verdictsLus(montage)).toBe('2026-12-18T10:30:00.000Z');
  }, 30_000);

  test('sans mémoire préalable, le verdict vérifié à l’exécution est retenu', async () => {
    const montage = await preparerMontage();
    montage.publier('failure', '2026-12-18T10:30:00.000Z');
    const params = await preparerMerge(montage, montage.modeVps());

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_NON_VERT,
    });
    expect(verdictsLus(montage)).toBe('2026-12-18T10:30:00.000Z');
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)('garde aid revérifiée sous verrou (D77.6-y)', () => {
  const garde = { type: 'aid' as const, jusqu_au: '2027-01-08' };

  async function executerA(conditions: string, execution: string) {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(conditions));
      const montage = await preparerMontage({ regles: 'erreur' });
      montage.publier('success');
      const params = await preparerMerge(montage, montage.modeVps(garde));
      vi.setSystemTime(new Date(execution));
      const issue = await executerMergeDaemon(montage.db, params).then(
        () => null,
        (erreur: unknown) => erreur,
      );
      return { montage, issue };
    } finally {
      vi.useRealTimers();
    }
  }

  test('conditions vertes le 8 janvier à 23:59:59 UTC, exécution le 9 à 00:00:01 : 409, aucun merge', async () => {
    const { montage, issue } = await executerA(
      '2027-01-08T23:59:59.000Z',
      '2027-01-09T00:00:01.000Z',
    );
    expect(issue).toMatchObject({ status: 409, message: GARDE_AID_EXPIREE });
    expect(appelsMerge(montage.appels())).toEqual([]);
    expect(appelsApi(montage.appels(), '/rules/')).toEqual([]);
  }, 30_000);

  test('témoin : exécution le 8 janvier à 23:59:59 UTC, jour compris : le merge part', async () => {
    const { montage, issue } = await executerA(
      '2027-01-08T23:59:58.000Z',
      '2027-01-08T23:59:59.000Z',
    );
    expect(issue).toBeNull();
    expect(appelsMerge(montage.appels())).toHaveLength(1);
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)('base de la PR relue sous verrou (D77.6-z)', () => {
  test('la PR est redirigée vers une autre branche entre les conditions et l’exécution : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    montage.publier('success');
    const params = await preparerMerge(montage, montage.modeVps());
    montage.configurer({ bases: { [montage.premier.numero]: 'autre-base' } });

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: BASE_PR_MODIFIEE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);

  test('garde aid : la redirection est refusée de même', async () => {
    const montage = await preparerMontage({ regles: 'erreur' });
    montage.publier('success');
    const params = await preparerMerge(
      montage,
      montage.modeVps({ type: 'aid', jusqu_au: '2027-01-08' }),
    );
    montage.configurer({ bases: { [montage.premier.numero]: 'autre-base' } });

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: BASE_PR_MODIFIEE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)('ruleset relu sous le verrou (D77.6-aa)', () => {
  test('pull_request retirée pendant qu’une première tentative tient le verrou : la seconde rend 409', async () => {
    const montage = await preparerMontage();
    const second = montage.ajouterSujet();
    montage.publier('success', undefined, { sujet: montage.premier });
    montage.publier('success', undefined, { sujet: second });
    const params = [
      await preparerMerge(montage, montage.modeVps(), montage.premier),
      await preparerMerge(montage, montage.modeVps(), second),
    ];
    // La première tentative tient le verrou, la règle disparaît, puis elle échoue sans
    // déplacer main.
    montage.configurer({
      delaiMergeMs: 1500,
      echecMerge: 'avant',
      reglesPendantMerge: reglesTransition(0, 'pull_request'),
    });

    const issues = await Promise.allSettled(
      params.map((parametres) => executerMergeDaemon(montage.db, parametres)),
    );

    expect(sh(montage.origin, 'rev-parse', 'refs/heads/main')).toBe(montage.base);
    expect(appelsMerge(montage.appels())).toHaveLength(1);
    expect(issues.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(issues.map((issue) => (issue as PromiseRejectedResult).reason)).toContainEqual(
      expect.objectContaining({ status: 409, message: RULESET_INCOMPLET }),
    );
  }, 60_000);
});

/*
 * 77.6.3a, passe 3 : les retours de Codex sur fbb8a487 (tri-codex-7763a-b.md, D77.6-ah,
 * D77.6-ai, D77.6-ao).
 *
 * Choix du testeur :
 * - D77.6-ah : l'empreinte de déclaration de main, comparée à celle du verdict, est lue par le
 *   git au chemin fixe. Un faux git du PATH qui ne ment que sur `ls-tree <main> -- .aid/ci.json`
 *   (il désigne une autre déclaration valide, présente dans le clone) ne fait pas accepter un
 *   verdict jugé sur cette autre déclaration ;
 * - D77.6-ai : la mémoire du rejeu est commune à toutes les boucles d'un couple (dépôt, tête).
 *   Elle est alimentée ici par une vraie lecture (la boucle 1 lit le rouge à l'exécution), sans
 *   écrire nulle part à la main : son emplacement reste libre ;
 * - D77.6-ao : en mode gh, l'exécution est celle de la base 7f0fd5bb. Une exécution seule fait
 *   les groupes d'appels gh dans cet ordre : la vue de la PR, la protection, les trois lectures
 *   des sources (lancées en parallèle, ordre libre entre elles), puis `gh pr merge`. Deux
 *   exécutions simultanées sur le même dépôt et la même base ne s'attendent pas : chacune
 *   relit main avant que la première n'ait écrit, et lance son `gh pr merge`.
 */

describe.skipIf(!sshKeygenDisponible)('empreinte de main lue par le git fixe (D77.6-ah)', () => {
  test('un faux git du PATH qui substitue la déclaration de main : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    // Une autre déclaration valide, écrite dans le clone du daemon.
    const autreDeclaration = DECLARATION.replace('"delaiMinutes":15', '"delaiMinutes":20');
    expect(autreDeclaration).not.toBe(DECLARATION);
    const autre = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: montage.clone,
      input: autreDeclaration,
      encoding: 'utf8',
    }).trim();
    expect(autre).not.toBe(montage.empreinte);
    // Un vert bien signé, mais jugé sur l'autre déclaration.
    publierVerdictSigne(
      montage.origin,
      {
        ...verdictValide({
          depot: ID,
          tete: montage.premier.tete,
          main: montage.base,
          empreinte: autre,
        }),
        juge_le: '2026-12-18T10:05:00.000Z',
      },
      montage.vps,
    );
    const params = await preparerMerge(montage, montage.modeVps());
    poserFauxGit(montage.dossier, [
      `  *" ls-tree ${montage.base} -- .aid/ci.json "*) printf '100644 blob %s\\t.aid/ci.json\\n' ${autre}; exit 0 ;;`,
    ]);
    // Témoin : le git du PATH désigne bien l'autre déclaration pour main.
    expect(sh(montage.clone, 'ls-tree', montage.base, '--', '.aid/ci.json')).toBe(
      `100644 blob ${autre}\t.aid/ci.json`,
    );

    await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_ILLISIBLE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)('mémoire du rejeu commune aux boucles (D77.6-ai)', () => {
  test('la boucle 1 lit un rouge de 10:30, une boucle 2 sur la même tête voit un vert signé de 10:05 republié : 409, aucun merge', async () => {
    const montage = await preparerMontage();
    const vert = montage.publier('success', '2026-12-18T10:05:00.000Z').commit;
    const boucle1 = boucleAuMerge(montage, montage.modeVps(), montage.premier, 'boucle-1');
    const params1 = await preparerMergeDaemon(montage.db, montage.premier.id, {
      type: 'daemon',
      boucleId: boucle1,
      tete: montage.premier.tete,
    });
    montage.publier('failure', '2026-12-18T10:30:00.000Z');
    // La boucle 1 lit le rouge de 10:30 (vérifié) à l'exécution.
    await expect(executerMergeDaemon(montage.db, params1)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_NON_VERT,
    });

    // La boucle 1 est abandonnée (arrêtée) ; une boucle 2, d'un autre identifiant, reprend la
    // même tête, et le vieux vert, toujours bien signé, est remis en place.
    const abandonnee = lire(montage.db, boucle1)!;
    abandonnee.etat.phase = 'arretee';
    enregistrer(montage.db, abandonnee);
    const boucle2 = boucleAuMerge(montage, montage.modeVps(), montage.premier, 'boucle-2');
    sh(montage.origin, 'update-ref', `refs/aid-ci/${montage.premier.tete}`, vert);
    const params2 = await preparerMergeDaemon(montage.db, montage.premier.id, {
      type: 'daemon',
      boucleId: boucle2,
      tete: montage.premier.tete,
    });

    await expect(executerMergeDaemon(montage.db, params2)).rejects.toMatchObject({
      status: 409,
      message: VERDICT_ILLISIBLE,
    });
    expect(appelsMerge(montage.appels())).toEqual([]);
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)(
  'mode gh : exécution de la base, sans verrou (D77.6-ao)',
  () => {
    /** Le groupe d'un appel gh de l'exécution en mode gh, dans l'ordre de la base 7f0fd5bb. */
    function groupe(args: string[]) {
      if (args[0] === 'pr' && args[1] === 'view') return 0;
      if (args[0] === 'api' && args[1]!.endsWith('/protection')) return 1;
      if (args[0] === 'api' && /\/rules\/branches\/|\/check-runs|\/statuses/.test(args[1]!))
        return 2;
      if (args[0] === 'pr' && args[1] === 'merge') return 3;
      return -1;
    }

    test('ordre des groupes d’appels d’une exécution, puis deux exécutions simultanées qui ne s’attendent pas', async () => {
      // Une exécution seule : les groupes, dans l'ordre de la base.
      const seul = await preparerMontage();
      const params = await preparerMerge(seul, { ci: 'gh' });
      const avant = seul.appels().length;
      await expect(executerMergeDaemon(seul.db, params)).resolves.toBeUndefined();
      const tete = seul.premier.tete;
      const appels = seul.appels().slice(avant);
      const rangs = appels.map(groupe);
      expect(rangs).toEqual([...rangs].sort((a, b) => a - b));
      const parGroupe = [0, 1, 2, 3].map((rang) =>
        appels
          .filter((args) => groupe(args) === rang)
          .map((args) => JSON.stringify(args.slice(0, 6)).replaceAll(tete, '<tete>'))
          .sort(),
      );
      expect(parGroupe).toEqual([
        ['["pr","view","7","--json","number,headRefOid,state"]'],
        ['["api","repos/exemple/depot/branches/main/protection"]'],
        [
          '["api","repos/exemple/depot/commits/<tete>/check-runs?filter=latest","--paginate","--slurp"]',
          '["api","repos/exemple/depot/commits/<tete>/statuses","--paginate","--slurp"]',
          '["api","repos/exemple/depot/rules/branches/main","--paginate","--slurp"]',
        ],
        ['["pr","merge","7","--squash","--match-head-commit","<tete>"]'],
      ]);

      // Deux exécutions simultanées sur la même base : aucun verrou en mode gh.
      const montage = await preparerMontage();
      const second = montage.ajouterSujet();
      const paires = [
        await preparerMerge(montage, { ci: 'gh' }, montage.premier),
        await preparerMerge(montage, { ci: 'gh' }, second),
      ];
      // gh pr merge prend son temps avant d'écrire main : sans verrou, les relectures se croisent.
      montage.configurer({ delaiMergeMs: 3000 });

      const issues = await Promise.allSettled(
        paires.map((parametres) => executerMergeDaemon(montage.db, parametres)),
      );

      expect(appelsMerge(montage.appels())).toHaveLength(2);
      expect(
        issues.map((issue) => (issue.status === 'rejected' ? issue.reason : null)),
      ).not.toContainEqual(expect.objectContaining({ message: 'La base a changé' }));
    }, 60_000);
  },
);

/*
 * Dernier passage commun 77.5.2 + 77.6.3a (tri-final-77-verdicts-signes.md, D77.6-at).
 *
 * Choix du testeur : la seconde tentative est posée comme la pose le service (étape `merge`
 * suivante, `merger`, `tentativeMerge`, même preuve), sa garde étant une garde aid échue
 * (2020-01-08) ; la première est refusée par un verdict signé d'une autre clé (raison fixe
 * VERDICT_ILLISIBLE), la seconde, verdict bien signé cette fois, par la garde expirée. Les deux
 * raisons sont lues dans `erreurMerge` de chaque étape, relue de la base.
 */

describe.skipIf(!sshKeygenDisponible)(
  'erreurMerge cible la seule tentative exécutée (D77.6-at)',
  () => {
    test('tentative 1 refusée (signature invalide), tentative 2 refusée (garde expirée) : chaque raison reste sur sa tentative', async () => {
      const montage = await preparerMontage();
      montage.publier('success', '2026-12-18T10:05:00.000Z', { cle: montage.autre });
      const premiere = await preparerMerge(montage, montage.modeVps());
      await expect(executerMergeDaemon(montage.db, premiere)).rejects.toMatchObject({
        status: 409,
        message: VERDICT_ILLISIBLE,
      });

      // Tentative 2 sur la même tête, en garde aid échue ; le verdict est maintenant bien signé.
      montage.publier('success', '2026-12-18T10:20:00.000Z');
      const boucleId = `boucle-${montage.premier.id}`;
      const boucle = lire(montage.db, boucleId)!;
      const etape1 = boucle.etat.etapes.at(-1)!;
      expect(etape1).toMatchObject({ type: 'merge', tentative: 1, erreurMerge: VERDICT_ILLISIBLE });
      boucle.etat.etapes.push({
        ...etape1,
        tentative: 2,
        debut: 1,
        teteDepart: montage.premier.tete,
        modeCi: montage.modeVps({ type: 'aid', jusqu_au: '2020-01-08' }),
        erreurMerge: undefined,
      } as (typeof boucle.etat.etapes)[number]);
      enregistrer(montage.db, boucle);
      const seconde = await preparerMergeDaemon(montage.db, montage.premier.id, {
        type: 'daemon',
        boucleId,
        tete: montage.premier.tete,
      });
      await expect(executerMergeDaemon(montage.db, seconde)).rejects.toMatchObject({
        status: 409,
        message: GARDE_AID_EXPIREE,
      });
      expect(appelsMerge(montage.appels())).toEqual([]);

      const erreurs = (
        montage.db
          .prepare(
            "SELECT tentative, json_extract(donnees, '$.erreurMerge') AS erreur FROM boucle_etapes WHERE boucle_id = ? AND type = 'merge' ORDER BY tentative",
          )
          .all(boucleId) as { tentative: number; erreur: string | null }[]
      ).map(({ tentative, erreur }) => [tentative, erreur]);
      expect(erreurs).toEqual([
        [1, VERDICT_ILLISIBLE],
        [2, GARDE_AID_EXPIREE],
      ]);
    }, 30_000);
  },
);

/*
 * 77.6.3a, relecture du lab sur la #254 (tri-lab-254.md, D77.6-bd) : l'empreinte de la clé figée
 * dans `modeCi` (`empreinteCle`, choix du testeur) est comparée à celle relue du fichier à chaque
 * vérification, y compris juste avant `gh pr merge`.
 */
describe.skipIf(!sshKeygenDisponible)(
  'la clé épinglée au démarrage, à l’exécution (D77.6-bd)',
  () => {
    test('D77.6-bd clé du fichier changée entre la condition et l’exécution : 409, aucun merge', async () => {
      const montage = await preparerMontage();
      montage.publier('success', '2026-12-18T10:05:00.000Z');
      const params = await preparerMerge(montage, montage.modeVps());
      // Rotation sans redémarrage : l'autre clé dans le fichier, et un vert plus récent signé par elle.
      ecrireSignataires(montage.signataires, montage.autre);
      montage.publier('success', '2026-12-18T10:30:00.000Z', { cle: montage.autre });

      await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
        status: 409,
        message: VERDICT_ILLISIBLE,
      });
      expect(appelsMerge(montage.appels())).toEqual([]);
    }, 30_000);
  },
);

/*
 * 77.6.3a, re-dev 1 de la relecture du lab (tri-lab-254.md, D77.6-bg, bh), à la revérification
 * finale de `executerMergeDaemon`.
 *
 * Choix du testeur :
 * - D77.6-bg : entre la condition et l'exécution, le sous-arbre `.aid` de main est réécrit dans
 *   le clone pour désigner une ancienne déclaration valide, et un vert signé jugé sur elle est
 *   publié : VERDICT_ILLISIBLE, aucun merge ;
 * - D77.6-bh : un mode vps figé sans `empreinteCle`, ou avec une empreinte vide :
 *   VERDICT_ILLISIBLE, aucun merge.
 */

const ANCIENNE_DECLARATION = DECLARATION.replace('"delaiMinutes":15', '"delaiMinutes":20');

describe.skipIf(!sshKeygenDisponible)(
  'déclaration de main lue par une chaîne vérifiée, à l’exécution (D77.6-bg)',
  () => {
    test('D77.6-bg sous-arbre .aid de main réécrit vers l’ancienne déclaration d’un vert signé : 409, aucun merge', async () => {
      const montage = await preparerMontage();
      const params = await preparerMerge(montage, montage.modeVps());
      expect(ANCIENNE_DECLARATION).not.toBe(DECLARATION);
      const ancienne = substituerDeclaration(montage.clone, montage.base, ANCIENNE_DECLARATION);
      expect(ancienne).not.toBe(montage.empreinte);
      publierVerdictSigne(
        montage.origin,
        {
          ...verdictValide({
            depot: ID,
            tete: montage.premier.tete,
            main: montage.base,
            empreinte: ancienne,
            conclusion: 'success',
          }),
          juge_le: '2026-12-18T10:05:00.000Z',
        },
        montage.vps,
      );

      await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
        status: 409,
        message: VERDICT_ILLISIBLE,
      });
      expect(appelsMerge(montage.appels())).toEqual([]);
    }, 30_000);
  },
);

describe.skipIf(!sshKeygenDisponible)(
  'empreinte de clé obligatoire en mode vps, à l’exécution (D77.6-bh)',
  () => {
    test.each([
      ['sans empreinteCle', undefined],
      ['avec empreinteCle vide', ''],
    ] as const)(
      'D77.6-bh mode vps figé %s : 409, aucun merge',
      async (_cas, empreinteCle) => {
        const montage = await preparerMontage();
        montage.publier('success');
        const mode: ModeCiGarde = {
          ci: 'vps',
          id: ID,
          signataires: montage.signataires,
          ...(empreinteCle !== undefined && { empreinteCle }),
        };
        const params = await preparerMerge(montage, mode);

        await expect(executerMergeDaemon(montage.db, params)).rejects.toMatchObject({
          status: 409,
          message: VERDICT_ILLISIBLE,
        });
        expect(appelsMerge(montage.appels())).toEqual([]);
      },
      30_000,
    );
  },
);
