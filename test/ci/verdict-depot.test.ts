import { expect, it } from 'vitest';
import { nomInstanceDepot, nomUniteDepot } from '../../ci/instance.js';
import { LIMITE_JOURNAL } from '../../ci/journal.js';
import type { ResultatDepot } from '../../ci/resultat-depot.js';
import { construireVerdictDepot, validerVerdictDepot } from '../../ci/verdict-depot.js';
import { MASK } from '../../src/daemon/secrets.js';

const depot = 'mon-depot';
const tete = 'a'.repeat(40);
const main = 'b'.repeat(40);
const empreinte = 'c'.repeat(40);
const nomJob = 'gate-24';
const unite = nomUniteDepot(nomInstanceDepot({ depot, tete, main, job: nomJob }));

const job = {
  nom: nomJob,
  unite,
  conclusion: 'success' as const,
  raison: 'sortie 0',
  debut: '2026-01-01T00:00:00.000Z',
  fin: '2026-01-01T00:01:00.000Z',
  invocation: 'd'.repeat(32),
  journal: 'fin du job',
};

const verdict = {
  schema: 'aid-ci-verdict/1' as const,
  depot,
  tete,
  main,
  empreinte,
  conclusion: 'success' as const,
  jobs: [job],
  juge_le: '2026-01-01T00:02:00.000Z',
  juge_par: 'aid-ci-locale-morzu' as const,
};

it('accepte un verdict minimal valide', () => {
  expect(validerVerdictDepot(verdict)).toEqual(verdict);
});

it('rend une copie, pas le même objet', () => {
  const valide = validerVerdictDepot(verdict);
  expect(valide).toEqual(verdict);
  expect(valide).not.toBe(verdict);
});

it.each(['success', 'failure', 'cancelled', 'action_required'] as const)(
  'accepte la conclusion %s pour un job',
  (conclusion) => {
    const donnees = {
      ...verdict,
      jobs: [
        {
          ...job,
          conclusion,
          invocation: conclusion === 'success' ? job.invocation : null,
        },
      ],
    };
    expect(validerVerdictDepot(donnees)).toEqual(donnees);
  },
);

it.each(['success', 'failure', 'action_required'] as const)(
  'accepte la conclusion %s pour le verdict',
  (conclusion) => {
    const donnees = { ...verdict, conclusion };
    expect(validerVerdictDepot(donnees)).toEqual(donnees);
  },
);

it('rejette la conclusion cancelled pour le verdict', () => {
  expect(validerVerdictDepot({ ...verdict, conclusion: 'cancelled' })).toBeNull();
});

it('rejette une liste de jobs vide', () => {
  expect(validerVerdictDepot({ ...verdict, jobs: [] })).toBeNull();
});

it('rejette des noms de job dupliqués', () => {
  expect(validerVerdictDepot({ ...verdict, jobs: [job, job] })).toBeNull();
});

it('rejette une unité qui ne correspond pas à la formule nomUniteDepot(nomInstanceDepot(...))', () => {
  expect(
    validerVerdictDepot({
      ...verdict,
      jobs: [{ ...job, unite: 'aid-ci-job@autre-instance.service' }],
    }),
  ).toBeNull();
});

it('rejette sans lever quand le dépôt ou le job ne respecte pas le format d’instance', () => {
  const donnees = { ...verdict, depot: 'Mon-Depot' };
  expect(() => validerVerdictDepot(donnees)).not.toThrow();
  expect(validerVerdictDepot(donnees)).toBeNull();
});

it('rejette le champ refus, même sans valeur utile', () => {
  expect(validerVerdictDepot({ ...verdict, refus: null })).toBeNull();
});

it('rejette un champ en trop au niveau du verdict', () => {
  expect(validerVerdictDepot({ ...verdict, supplement: true })).toBeNull();
});

it('rejette un champ en trop au niveau du job', () => {
  expect(validerVerdictDepot({ ...verdict, jobs: [{ ...job, supplement: true }] })).toBeNull();
});

it.each(Object.keys(verdict))('rejette le verdict sans le champ %s', (champ) => {
  const incomplet = Object.fromEntries(Object.entries(verdict).filter(([cle]) => cle !== champ));
  expect(validerVerdictDepot(incomplet)).toBeNull();
});

it.each(Object.keys(job))('rejette le job sans le champ %s', (champ) => {
  const incomplet = Object.fromEntries(Object.entries(job).filter(([cle]) => cle !== champ));
  expect(validerVerdictDepot({ ...verdict, jobs: [incomplet] })).toBeNull();
});

it.each([null, [], 42, '{}'])(
  'rejette une entrée qui ne représente pas le verdict %j',
  (entree) => {
    expect(validerVerdictDepot(entree)).toBeNull();
  },
);

it.each([
  ['schema', 'aid-ci-verdict/2'],
  ['tete', 'a'.repeat(39)],
  ['tete', 'A'.repeat(40)],
  ['main', 'b'.repeat(39)],
  ['main', 'B'.repeat(40)],
  ['empreinte', 'c'.repeat(39)],
  ['empreinte', 'C'.repeat(40)],
  ['jobs', 'texte'],
  ['jobs', {}],
] as const)('rejette la variante invalide du champ %s', (champ, valeur) => {
  expect(validerVerdictDepot({ ...verdict, [champ]: valeur })).toBeNull();
});

it.each([
  ['debut', '2026-01-01T00:00:00Z'],
  ['fin', '2026-01-01T00:01:00Z'],
] as const)('rejette une date non exactement ISO 8601 pour le job (%s)', (champ, valeur) => {
  expect(validerVerdictDepot({ ...verdict, jobs: [{ ...job, [champ]: valeur }] })).toBeNull();
});

it('rejette juge_le non exactement ISO 8601', () => {
  expect(validerVerdictDepot({ ...verdict, juge_le: '2026-01-01T00:02:00Z' })).toBeNull();
});

it('rejette invocation=null pour un job de conclusion success', () => {
  expect(validerVerdictDepot({ ...verdict, jobs: [{ ...job, invocation: null }] })).toBeNull();
});

it('accepte invocation=null pour un job de conclusion non terminale success', () => {
  const donnees = {
    ...verdict,
    conclusion: 'failure' as const,
    jobs: [{ ...job, conclusion: 'failure' as const, invocation: null }],
  };
  expect(validerVerdictDepot(donnees)).toEqual(donnees);
});

it.each(['', 'd'.repeat(31), 'D'.repeat(32)])(
  'rejette une invocation invalide (%s)',
  (invocation) => {
    const donnees = {
      ...verdict,
      conclusion: 'failure' as const,
      jobs: [{ ...job, conclusion: 'failure' as const, invocation }],
    };
    expect(validerVerdictDepot(donnees)).toBeNull();
  },
);

it('accepte un journal de job à la limite', () => {
  const donnees = { ...verdict, jobs: [{ ...job, journal: 'x'.repeat(LIMITE_JOURNAL) }] };
  expect(validerVerdictDepot(donnees)).toEqual(donnees);
});

it('rejette un journal de job au-delà de la limite', () => {
  expect(
    validerVerdictDepot({
      ...verdict,
      jobs: [{ ...job, journal: 'x'.repeat(LIMITE_JOURNAL + 1) }],
    }),
  ).toBeNull();
});

it('rejette une autre valeur de juge_par', () => {
  expect(validerVerdictDepot({ ...verdict, juge_par: 'autre-chose' })).toBeNull();
});

const bilan = {
  schema: 'aid-ci-bilan-depot/1' as const,
  depot,
  tete,
  main,
  empreinte,
  jobs: [nomJob],
  conclusion: 'success' as const,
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

it('construit un verdict valide depuis un bilan et ses résultats', () => {
  expect(construireVerdictDepot(bilan, [resultat], jugeLe)).toEqual({
    ...verdict,
    juge_le: jugeLe,
  });
});

it('rend null si un job du bilan n’a pas son résultat', () => {
  expect(construireVerdictDepot(bilan, [], jugeLe)).toBeNull();
});

it.each([
  ['depot', 'autre-depot'],
  ['tete', 'e'.repeat(40)],
  ['main', 'f'.repeat(40)],
  ['empreinte', '1'.repeat(40)],
  ['job', 'autre-job'],
] as const)('rend null si le résultat est hors identité (%s)', (champ, valeur) => {
  expect(construireVerdictDepot(bilan, [{ ...resultat, [champ]: valeur }], jugeLe)).toBeNull();
});

it('rend null si un résultat n’est pas définitif (cancelled)', () => {
  expect(
    construireVerdictDepot(
      bilan,
      [{ ...resultat, conclusion: 'cancelled', invocation: null }],
      jugeLe,
    ),
  ).toBeNull();
});

it('rend null si la conclusion recalculée diffère de celle du bilan', () => {
  expect(
    construireVerdictDepot({ ...bilan, conclusion: 'failure' }, [resultat], jugeLe),
  ).toBeNull();
});

it('masque un secret connu dans le journal et la raison du job', () => {
  const secret = 'AKIAIOSFODNN7EXAMPLE';
  const construit = construireVerdictDepot(
    bilan,
    [{ ...resultat, raison: `voir ${secret}`, journal: `log ${secret} fin` }],
    jugeLe,
  );
  expect(construit).not.toBeNull();
  const [jobConstruit] = construit?.jobs ?? [];
  expect(jobConstruit?.raison).not.toContain(secret);
  expect(jobConstruit?.journal).not.toContain(secret);
  expect(jobConstruit?.raison).toContain(MASK);
  expect(jobConstruit?.journal).toContain(MASK);
});

it('rend un résultat déjà accepté par validerVerdictDepot', () => {
  const construit = construireVerdictDepot(bilan, [resultat], jugeLe);
  expect(construit).not.toBeNull();
  expect(validerVerdictDepot(construit)).toEqual(construit);
});
