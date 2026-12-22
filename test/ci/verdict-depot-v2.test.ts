import { beforeAll, describe, expect, it } from 'vitest';
import { nomInstanceDepot, nomUniteDepot } from '../../ci/instance.js';
import type { ResultatDepot } from '../../ci/resultat-depot.js';
import { validerVerdictDepot as validerSchema } from '../../ci/verdict-depot-schema.js';

/*
 * Acceptation du 77.5.1 : le verdict `aid-ci-verdict/2` (D77.5-c) et le validateur partagé, qui
 * accepte la v1 et la v2 (D77.5-o).
 *
 * Choix du testeur (format de `revue`) : { chemins: string[], trop_large: boolean,
 * illisible: boolean }, clés exactes, toutes obligatoires.
 *  - `chemins` : au plus 50, chacun une chaîne non vide d'au plus 1 024 octets UTF-8, sans NUL,
 *    triés strictement (ordre de `Array.prototype.sort`, donc sans doublon) ;
 *  - `trop_large: true` (B3) impose `chemins: []` ;
 *  - `illisible: true` (D77.5-m) impose `chemins: []` et `trop_large: false` ;
 *  - une conclusion `success` impose une revue vide : ni chemin, ni dépassement, ni illisible.
 * `refus` et `fusion` sont obligatoires ; au 77.5.1 ils valent `null` (leur forme non nulle
 * appartient aux 77.5.3 et 77.5.4 et n'est pas testée ici).
 *
 * Choix du testeur (construction) : `construireVerdictDepot(bilan, resultats, jugeLe, revue)`,
 * 4e argument = la revue calculée. Avec une revue, le verdict est `aid-ci-verdict/2` ; sa
 * conclusion est celle du bilan, sauf un bilan `success` dont la revue n'est pas vide (chemins,
 * trop_large ou illisible), qui devient `action_required`. Sans revue, jamais de v2.
 */

interface Revue {
  chemins: string[];
  trop_large: boolean;
  illisible: boolean;
}

type Conclusion = 'success' | 'failure' | 'action_required';

interface Bilan {
  schema: 'aid-ci-bilan-depot/1';
  depot: string;
  tete: string;
  main: string;
  empreinte: string;
  jobs: string[];
  conclusion: Conclusion;
}

let construire: (
  bilan: Bilan,
  resultats: readonly ResultatDepot[],
  jugeLe: string,
  revue?: Revue,
) => Record<string, unknown> | null;
let validerDepot: (entree: unknown) => unknown;

beforeAll(async () => {
  // Chemin non littéral : la signature à quatre arguments n'existe pas encore.
  const moduleVerdict = '../../ci/verdict-depot.ts';
  const module = (await import(moduleVerdict)) as {
    construireVerdictDepot: typeof construire;
    validerVerdictDepot: typeof validerDepot;
  };
  construire = module.construireVerdictDepot;
  validerDepot = module.validerVerdictDepot;
}, 20_000);

const depot = 'mon-depot';
const tete = 'a'.repeat(40);
const main = 'b'.repeat(40);
const empreinte = 'c'.repeat(40);
const nomJob = 'gate-24';
const unite = nomUniteDepot(nomInstanceDepot({ depot, tete, main, job: nomJob }));

const job = {
  nom: nomJob,
  unite,
  conclusion: 'success' as Conclusion | 'cancelled',
  raison: 'sortie 0',
  debut: '2026-01-01T00:00:00.000Z',
  fin: '2026-01-01T00:01:00.000Z',
  invocation: 'd'.repeat(32) as string | null,
  journal: 'fin du job',
};

const REVUE_VIDE: Revue = { chemins: [], trop_large: false, illisible: false };

/** Une copie de l'objet sans les clés données. */
function sans(objet: object, ...cles: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(objet).filter(([cle]) => !cles.includes(cle)));
}

function v2(modifs: Record<string, unknown> = {}) {
  return {
    schema: 'aid-ci-verdict/2',
    depot,
    tete,
    main,
    empreinte,
    conclusion: 'success',
    jobs: [job],
    juge_le: '2026-01-01T00:02:00.000Z',
    juge_par: 'aid-ci-locale-morzu',
    revue: REVUE_VIDE,
    refus: null,
    fusion: null,
    ...modifs,
  };
}

const revueTouchee: Revue = { chemins: ['conftest.py'], trop_large: false, illisible: false };
const jobHote = {
  ...job,
  conclusion: 'action_required' as const,
  raison: 'Invocation introuvable',
  invocation: null,
};

/** D77.5-b : seul un `action_required` dû à la revue seule peut être levé par un humain. */
function levableParHumain(verdict: Record<string, unknown>): boolean {
  const revue = verdict.revue as Revue;
  const jobs = verdict.jobs as { conclusion: string }[];
  return (
    verdict.conclusion === 'action_required' &&
    revue.chemins.length > 0 &&
    !revue.trop_large &&
    !revue.illisible &&
    jobs.every(({ conclusion }) => conclusion === 'success')
  );
}

describe('validateur partagé : aid-ci-verdict/2 (D77.5-c)', () => {
  it('le module de verdict réexporte toujours le validateur du module de schéma', () => {
    expect(validerDepot).toBe(validerSchema);
  });

  it('accepte un v2 vert, revue vide, refus et fusion nuls, et en rend une copie', () => {
    const verdict = v2();
    const valide = validerSchema(verdict);
    expect(valide).toEqual(verdict);
    expect(valide).not.toBe(verdict);
    expect((valide as unknown as { revue: Revue }).revue).not.toBe(verdict.revue);
  });

  it.each<[string, Record<string, unknown>]>([
    ['revue non vide, jobs verts', { conclusion: 'action_required', revue: revueTouchee }],
    [
      'revue trop large',
      { conclusion: 'action_required', revue: { chemins: [], trop_large: true, illisible: false } },
    ],
    [
      'revue illisible',
      { conclusion: 'action_required', revue: { chemins: [], trop_large: false, illisible: true } },
    ],
    ['panne d’hôte, revue vide', { conclusion: 'action_required', jobs: [jobHote] }],
    [
      'panne d’hôte et revue non vide',
      { conclusion: 'action_required', jobs: [jobHote], revue: revueTouchee },
    ],
    [
      'job en échec, revue non vide',
      {
        conclusion: 'failure',
        jobs: [{ ...job, conclusion: 'failure', invocation: null }],
        revue: revueTouchee,
      },
    ],
    [
      '50 chemins triés',
      {
        conclusion: 'action_required',
        revue: {
          chemins: Array.from(
            { length: 50 },
            (_, i) => `d${String(i).padStart(2, '0')}/conftest.py`,
          ),
          trop_large: false,
          illisible: false,
        },
      },
    ],
    [
      'un chemin de 1 024 octets',
      {
        conclusion: 'action_required',
        revue: {
          chemins: [`${'é'.repeat(506)}/conftest.py`],
          trop_large: false,
          illisible: false,
        },
      },
    ],
  ])('accepte un v2 : %s', (_label, modifs) => {
    const verdict = v2(modifs);
    if (_label === 'un chemin de 1 024 octets') {
      expect(Buffer.byteLength((verdict.revue as Revue).chemins[0]!)).toBe(1024);
    }
    expect(validerSchema(verdict)).toEqual(verdict);
  });

  it('accepte toujours un v1 strict', () => {
    const v1 = { ...sans(v2(), 'revue', 'refus', 'fusion'), schema: 'aid-ci-verdict/1' };
    expect(validerSchema(v1)).toEqual(v1);
  });

  it.each(['revue', 'refus', 'fusion'])('refuse un v2 sans %s', (champ) => {
    const incomplet: Record<string, unknown> = v2();
    delete incomplet[champ];
    expect(validerSchema(incomplet)).toBeNull();
  });

  it.each([
    ['une clé inconnue au niveau du verdict', v2({ supplement: true })],
    ['une clé inconnue dans la revue', v2({ revue: { ...REVUE_VIDE, motif: 'x' } })],
    ['une clé inconnue dans un job', v2({ jobs: [{ ...job, supplement: true }] })],
    ['un v1 portant revue, refus et fusion', v2({ schema: 'aid-ci-verdict/1' })],
    [
      'un v1 portant la seule revue',
      { ...sans(v2(), 'refus', 'fusion'), schema: 'aid-ci-verdict/1' },
    ],
    ['un schéma inconnu', v2({ schema: 'aid-ci-verdict/3' })],
    ['une revue nulle', v2({ revue: null })],
    ['une revue sans chemins', v2({ revue: { trop_large: false, illisible: false } })],
    ['une revue sans trop_large', v2({ revue: { chemins: [], illisible: false } })],
    ['une revue sans illisible', v2({ revue: { chemins: [], trop_large: false } })],
    ['des chemins qui ne sont pas un tableau', v2({ revue: { ...REVUE_VIDE, chemins: 'a' } })],
    [
      'un chemin qui n’est pas une chaîne',
      v2({ conclusion: 'action_required', revue: { ...REVUE_VIDE, chemins: [1] } }),
    ],
    [
      'un chemin vide',
      v2({ conclusion: 'action_required', revue: { ...REVUE_VIDE, chemins: [''] } }),
    ],
    [
      'un chemin avec NUL',
      v2({ conclusion: 'action_required', revue: { ...REVUE_VIDE, chemins: ['a\0b'] } }),
    ],
    [
      '51 chemins',
      v2({
        conclusion: 'action_required',
        revue: {
          ...REVUE_VIDE,
          chemins: Array.from(
            { length: 51 },
            (_, i) => `d${String(i).padStart(2, '0')}/conftest.py`,
          ),
        },
      }),
    ],
    [
      'un chemin de 1 025 octets',
      v2({
        conclusion: 'action_required',
        revue: { ...REVUE_VIDE, chemins: [`${'é'.repeat(506)}/conftest.pyx`] },
      }),
    ],
    [
      'des chemins en double',
      v2({
        conclusion: 'action_required',
        revue: { ...REVUE_VIDE, chemins: ['conftest.py', 'conftest.py'] },
      }),
    ],
    [
      'des chemins non triés',
      v2({
        conclusion: 'action_required',
        revue: { ...REVUE_VIDE, chemins: ['package.json', 'conftest.py'] },
      }),
    ],
    [
      'trop_large avec des chemins',
      v2({
        conclusion: 'action_required',
        revue: { chemins: ['conftest.py'], trop_large: true, illisible: false },
      }),
    ],
    [
      'illisible avec des chemins',
      v2({
        conclusion: 'action_required',
        revue: { chemins: ['conftest.py'], trop_large: false, illisible: true },
      }),
    ],
    [
      'illisible et trop_large ensemble',
      v2({
        conclusion: 'action_required',
        revue: { chemins: [], trop_large: true, illisible: true },
      }),
    ],
    ['trop_large non booléen', v2({ revue: { ...REVUE_VIDE, trop_large: 'non' } })],
    ['illisible non booléen', v2({ revue: { ...REVUE_VIDE, illisible: 0 } })],
    ['success avec une revue non vide', v2({ revue: revueTouchee })],
    [
      'success avec une revue trop large',
      v2({ revue: { chemins: [], trop_large: true, illisible: false } }),
    ],
    [
      'success avec une revue illisible',
      v2({ revue: { chemins: [], trop_large: false, illisible: true } }),
    ],
  ] as [string, unknown][])('refuse %s', (_label, entree) => {
    expect(validerSchema(entree)).toBeNull();
  });
});

const bilan: Bilan = {
  schema: 'aid-ci-bilan-depot/1',
  depot,
  tete,
  main,
  empreinte,
  jobs: [nomJob],
  conclusion: 'success',
};

const resultat: ResultatDepot = {
  schema: 'aid-ci-resultat-depot/1',
  depot,
  tete,
  main,
  empreinte,
  job: nomJob,
  conclusion: 'success',
  raison: job.raison,
  debut: job.debut,
  fin: job.fin,
  invocation: job.invocation,
  journal: job.journal,
};

const jugeLe = '2026-01-01T00:02:00.000Z';

describe('construction du verdict v2 depuis le bilan et la revue (D77.5-b, D77.5-c)', () => {
  it('jobs verts et revue vide : v2 success, refus et fusion nuls', () => {
    const verdict = construire(bilan, [resultat], jugeLe, REVUE_VIDE);
    expect(verdict).toEqual(v2());
    expect(validerSchema(verdict)).toEqual(verdict);
  });

  it('tous les jobs success et une revue non vide : action_required dû à la revue', () => {
    const verdict = construire(bilan, [resultat], jugeLe, revueTouchee);
    expect(verdict).toEqual(v2({ conclusion: 'action_required', revue: revueTouchee }));
    expect(validerSchema(verdict)).toEqual(verdict);
    expect(levableParHumain(verdict!)).toBe(true);
  });

  it.each([
    ['trop large', { chemins: [], trop_large: true, illisible: false }],
    ['illisible', { chemins: [], trop_large: false, illisible: true }],
  ] as [string, Revue][])(
    'jobs verts et revue %s : action_required, jamais success',
    (_l, revue) => {
      const verdict = construire(bilan, [resultat], jugeLe, revue);
      expect(verdict).toEqual(v2({ conclusion: 'action_required', revue }));
      // Une revue trop large ou illisible ne se lève pas par une acceptation de chemins.
      expect(levableParHumain(verdict!)).toBe(false);
    },
  );

  it('un job action_required d’hôte reste distinguable d’une revue', () => {
    const resultatHote: ResultatDepot = {
      ...resultat,
      conclusion: 'action_required',
      raison: 'Invocation introuvable',
      invocation: null,
    };
    const bilanHote: Bilan = { ...bilan, conclusion: 'action_required' };
    const hote = construire(bilanHote, [resultatHote], jugeLe, REVUE_VIDE);
    expect(hote).toEqual(v2({ conclusion: 'action_required', jobs: [jobHote] }));
    expect(levableParHumain(hote!)).toBe(false);

    const hoteEtRevue = construire(bilanHote, [resultatHote], jugeLe, revueTouchee);
    expect(hoteEtRevue).toEqual(
      v2({ conclusion: 'action_required', jobs: [jobHote], revue: revueTouchee }),
    );
    expect(levableParHumain(hoteEtRevue!)).toBe(false);

    const revueSeule = construire(bilan, [resultat], jugeLe, revueTouchee);
    expect(levableParHumain(revueSeule!)).toBe(true);
  });

  it('un job en échec garde la conclusion failure, quelle que soit la revue', () => {
    const resultatRouge: ResultatDepot = {
      ...resultat,
      conclusion: 'failure',
      raison: 'sortie 1',
    };
    const verdict = construire(
      { ...bilan, conclusion: 'failure' },
      [resultatRouge],
      jugeLe,
      revueTouchee,
    );
    expect(verdict).toMatchObject({ schema: 'aid-ci-verdict/2', conclusion: 'failure' });
  });

  it('la règle ne change pas la conclusion des jobs : un bilan incohérent ne se publie pas', () => {
    // Le bilan porte la conclusion des jobs ; c'est le verdict qui tient compte de la revue.
    expect(
      construire({ ...bilan, conclusion: 'action_required' }, [resultat], jugeLe, revueTouchee),
    ).toBeNull();
  });

  it.each([
    ['clé en trop', { ...REVUE_VIDE, motif: 'x' }],
    ['chemins non triés', { chemins: ['b', 'a'], trop_large: false, illisible: false }],
    [
      '51 chemins',
      {
        chemins: Array.from({ length: 51 }, (_, i) => `x${1000 + i}`),
        trop_large: false,
        illisible: false,
      },
    ],
  ] as [string, Revue][])('une revue invalide (%s) ne donne aucun verdict', (_l, revue) => {
    expect(construire(bilan, [resultat], jugeLe, revue)).toBeNull();
  });

  it('aucun verdict v2 sans revue calculée', () => {
    const sansRevue = construire(bilan, [resultat], jugeLe);
    expect(sansRevue?.schema).not.toBe('aid-ci-verdict/2');
  });
});
