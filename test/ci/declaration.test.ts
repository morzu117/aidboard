import { describe, expect, it } from 'vitest';
import {
  CHEMIN_DECLARATION,
  IMAGES_DECLARABLES,
  TAILLE_MAX_DECLARATION,
  analyserDeclaration,
  validerDeclaration,
} from '../../ci/declaration.js';

interface JobValide {
  readonly nom: string;
  readonly image: string;
  readonly etapes: readonly string[];
  readonly delaiMinutes: number;
}

interface DeclarationValide {
  readonly schema: 'aid-ci-declaration/1';
  readonly jobs: readonly JobValide[];
}

type Resultat = { declaration: DeclarationValide } | { raison: string };

function unJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    nom: 'a',
    image: 'node22',
    etapes: ['npm ci'],
    delaiMinutes: 15,
    ...overrides,
  };
}

function uneDeclaration(
  jobs: unknown[] = [unJob()],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: 'aid-ci-declaration/1',
    jobs,
    ...overrides,
  };
}

function sansChamp(objet: Record<string, unknown>, champ: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(objet).filter(([cle]) => cle !== champ));
}

function espererValide(entree: unknown): DeclarationValide {
  const resultat = validerDeclaration(entree) as Resultat;
  if (!('declaration' in resultat)) {
    throw new Error(`attendu valide, refusé : ${(resultat as { raison: string }).raison}`);
  }
  return resultat.declaration;
}

function espererRefus(entree: unknown): string {
  const resultat = validerDeclaration(entree) as Resultat;
  if (!('raison' in resultat)) {
    throw new Error('attendu refusé, accepté');
  }
  expect(resultat.raison).toEqual(expect.any(String));
  return resultat.raison;
}

describe('exports', () => {
  it('fixe le chemin, la taille maximale et la liste des images déclarables', () => {
    expect(CHEMIN_DECLARATION).toBe('.aid/ci.json');
    expect(TAILLE_MAX_DECLARATION).toBe(65536);
    expect(IMAGES_DECLARABLES).toEqual([
      'node20',
      'node22',
      'node24',
      'node22-uv-playwright',
      'python3.10',
      'python3.11',
      'python3.12',
      'python3.13',
      'python3.14',
    ]);
  }, 1000);
});

describe('validerDeclaration — cas valides', () => {
  it('accepte un job minimal', () => {
    espererValide(uneDeclaration([unJob()]));
  }, 1000);

  it('accepte 12 jobs', () => {
    const jobs = Array.from({ length: 12 }, (_, i) => unJob({ nom: `job-${i}` }));
    const declaration = espererValide(uneDeclaration(jobs));
    expect(declaration.jobs).toHaveLength(12);
  }, 1000);

  it.each([['a'], ['tests-py310'], ['a'.repeat(32)]])(
    'accepte le nom %j',
    (nom) => {
      espererValide(uneDeclaration([unJob({ nom })]));
    },
    1000,
  );

  it.each(IMAGES_DECLARABLES.map((image) => [image]))(
    'accepte l’image %s',
    (image) => {
      const declaration = espererValide(uneDeclaration([unJob({ image })]));
      expect(declaration.jobs[0]?.image).toBe(image);
    },
    1000,
  );

  it.each([[1], [60]])(
    'accepte delaiMinutes = %d',
    (delaiMinutes) => {
      const declaration = espererValide(uneDeclaration([unJob({ delaiMinutes })]));
      expect(declaration.jobs[0]?.delaiMinutes).toBe(delaiMinutes);
    },
    1000,
  );

  it('accepte 32 étapes', () => {
    const etapes = Array.from({ length: 32 }, (_, i) => `étape ${i}`);
    const declaration = espererValide(uneDeclaration([unJob({ etapes })]));
    expect(declaration.jobs[0]?.etapes).toHaveLength(32);
  }, 1000);

  it('accepte une étape de 2000 caractères', () => {
    const etape = 'x'.repeat(2000);
    const declaration = espererValide(uneDeclaration([unJob({ etapes: [etape] })]));
    expect(declaration.jobs[0]?.etapes[0]).toHaveLength(2000);
  }, 1000);
});

describe('validerDeclaration — copie figée', () => {
  it('rend une copie, pas l’objet d’entrée', () => {
    const entree = uneDeclaration([unJob({ etapes: ['npm ci', 'npm test'] })]);
    const declaration = espererValide(entree);
    expect(declaration).not.toBe(entree);
    expect(declaration.jobs).not.toBe((entree as { jobs: unknown }).jobs);
    expect(declaration.jobs[0]).not.toBe(
      ((entree as { jobs: unknown[] }).jobs as Record<string, unknown>[])[0],
    );
    expect(declaration.jobs[0]?.etapes).not.toBe(
      (
        ((entree as { jobs: unknown[] }).jobs as Record<string, unknown>[])[0] as {
          etapes: unknown;
        }
      ).etapes,
    );
  }, 1000);

  it('est indépendante d’une mutation ultérieure de l’entrée', () => {
    const job = unJob({ etapes: ['npm ci'] });
    const entree = uneDeclaration([job]);
    const declaration = espererValide(entree);
    (job.etapes as string[]).push('npm test');
    (job as Record<string, unknown>).nom = 'autre';
    expect(declaration.jobs[0]?.etapes).toEqual(['npm ci']);
    expect(declaration.jobs[0]?.nom).toBe('a');
  }, 1000);

  it('gèle l’objet, le tableau de jobs, chaque job et chaque tableau d’étapes', () => {
    const declaration = espererValide(
      uneDeclaration([unJob({ nom: 'un' }), unJob({ nom: 'deux' })]),
    );
    expect(Object.isFrozen(declaration)).toBe(true);
    expect(Object.isFrozen(declaration.jobs)).toBe(true);
    for (const job of declaration.jobs) {
      expect(Object.isFrozen(job)).toBe(true);
      expect(Object.isFrozen(job.etapes)).toBe(true);
    }
    expect(() => {
      (declaration as { schema: string }).schema = 'autre';
    }).toThrow();
  }, 1000);

  it('ne contient que les champs attendus', () => {
    const declaration = espererValide(uneDeclaration([unJob()]));
    expect(Object.keys(declaration).sort()).toEqual(['jobs', 'schema']);
    expect(Object.keys(declaration.jobs[0] as object).sort()).toEqual([
      'delaiMinutes',
      'etapes',
      'image',
      'nom',
    ]);
  }, 1000);
});

describe('validerDeclaration — cas refusés', () => {
  it.each([
    ['une chaîne', 'texte'],
    ['un nombre', 42],
    ['un booléen', true],
    ['null', null],
    ['undefined', undefined],
    ['un tableau', []],
  ])(
    'refuse une entrée qui n’est pas un objet (%s)',
    (_libelle, entree) => {
      espererRefus(entree);
    },
    1000,
  );

  it('refuse une déclaration sans schema', () => {
    espererRefus(sansChamp(uneDeclaration(), 'schema'));
  }, 1000);

  it('refuse un schema différent de aid-ci-declaration/1', () => {
    espererRefus(uneDeclaration(undefined, { schema: 'aid-ci-declaration/2' }));
  }, 1000);

  it('refuse une clé inconnue au premier niveau', () => {
    espererRefus(uneDeclaration([unJob()], { extra: true }));
  }, 1000);

  it('refuse une déclaration sans jobs', () => {
    espererRefus(sansChamp(uneDeclaration(), 'jobs'));
  }, 1000);

  it.each([
    ['un objet', {}],
    ['une chaîne', 'jobs'],
  ])(
    'refuse jobs non tableau (%s)',
    (_libelle, jobs) => {
      espererRefus(uneDeclaration(undefined, { jobs }));
    },
    1000,
  );

  it('refuse jobs vide', () => {
    espererRefus(uneDeclaration([]));
  }, 1000);

  it('refuse 13 jobs', () => {
    const jobs = Array.from({ length: 13 }, (_, i) => unJob({ nom: `job-${i}` }));
    espererRefus(uneDeclaration(jobs));
  }, 1000);

  it('refuse un job qui n’est pas un objet', () => {
    espererRefus(uneDeclaration(['pas-un-objet']));
  }, 1000);

  it.each(['env', 'palier', 'tun', 'uidInterne'])(
    'refuse la clé "%s" dans un job',
    (cle) => {
      espererRefus(uneDeclaration([unJob({ [cle]: 'valeur' })]));
    },
    1000,
  );

  it('refuse un job sans nom', () => {
    espererRefus(uneDeclaration([sansChamp(unJob(), 'nom')]));
  }, 1000);

  it.each([
    ['vide', ''],
    ['majuscule', 'Job'],
    ['underscore', 'job_a'],
    ['tiret initial', '-job'],
    ['tiret final', 'job-'],
    ['double tiret', 'jo--b'],
    ['33 caractères', 'a'.repeat(33)],
  ])(
    'refuse le nom invalide (%s)',
    (_libelle, nom) => {
      espererRefus(uneDeclaration([unJob({ nom })]));
    },
    1000,
  );

  // M2 (review Codex) : `bilan.json` est le bilan de tête ; un job de ce nom l'écraserait.
  it('refuse le nom de job réservé bilan, avec une raison qui ne recopie pas le contenu', () => {
    const raison = espererRefus(uneDeclaration([unJob({ nom: 'bilan' })]));
    expect(raison).toBe(
      'Le nom de job \u00ab\u00a0bilan\u00a0\u00bb est r\u00e9serv\u00e9 au bilan de t\u00eate.',
    );
    // Les noms qui ne font que le contenir restent acceptés.
    espererValide(uneDeclaration([unJob({ nom: 'bilan-global' }), unJob({ nom: 'mon-bilan' })]));
  }, 1000);

  it('refuse deux jobs de même nom', () => {
    espererRefus(uneDeclaration([unJob({ nom: 'double' }), unJob({ nom: 'double' })]));
  }, 1000);

  it.each(['labo', 'node18', 'python3.9', 'python3.15', 'Node22', '__proto__', 'toString'])(
    'refuse l’image "%s" hors de la liste fermée',
    (image) => {
      espererRefus(uneDeclaration([unJob({ image })]));
    },
    1000,
  );

  it('refuse un job sans etapes', () => {
    espererRefus(uneDeclaration([sansChamp(unJob(), 'etapes')]));
  }, 1000);

  it('refuse etapes vide', () => {
    espererRefus(uneDeclaration([unJob({ etapes: [] })]));
  }, 1000);

  it('refuse 33 étapes', () => {
    const etapes = Array.from({ length: 33 }, (_, i) => `étape ${i}`);
    espererRefus(uneDeclaration([unJob({ etapes })]));
  }, 1000);

  it('refuse une étape qui n’est pas une chaîne', () => {
    espererRefus(uneDeclaration([unJob({ etapes: [42] })]));
  }, 1000);

  it('refuse une étape vide', () => {
    espererRefus(uneDeclaration([unJob({ etapes: [''] })]));
  }, 1000);

  it('refuse une étape de 2001 caractères', () => {
    espererRefus(uneDeclaration([unJob({ etapes: ['x'.repeat(2001)] })]));
  }, 1000);

  it.each([
    ['\\n', '\n'],
    ['\\r', '\r'],
    ['\\t', '\t'],
    ['\\0', '\0'],
    ['\\x7f', '\x7f'],
  ])(
    'refuse une étape contenant %s',
    (_libelle, caractere) => {
      espererRefus(uneDeclaration([unJob({ etapes: [`npm ci${caractere}suite`] })]));
    },
    1000,
  );

  it.each([
    ['0', 0],
    ['61', 61],
    ['1.5', 1.5],
    ['"30"', '30'],
    ['NaN', Number.NaN],
  ])(
    'refuse delaiMinutes = %s',
    (_libelle, delaiMinutes) => {
      espererRefus(uneDeclaration([unJob({ delaiMinutes })]));
    },
    1000,
  );

  it('refuse un job sans delaiMinutes', () => {
    espererRefus(uneDeclaration([sansChamp(unJob(), 'delaiMinutes')]));
  }, 1000);
});

describe('validerDeclaration — les raisons ne recopient jamais le contenu fourni', () => {
  it('n’inclut pas le marqueur d’un nom invalide dans la raison', () => {
    const raison = espererRefus(uneDeclaration([unJob({ nom: 'MARQUEUR-7f3a' })]));
    expect(raison).not.toContain('MARQUEUR-7f3a');
  }, 1000);

  it('n’inclut pas le marqueur d’une étape invalide dans la raison', () => {
    const raison = espererRefus(uneDeclaration([unJob({ etapes: ['MARQUEUR-7f3a\n'] })]));
    expect(raison).not.toContain('MARQUEUR-7f3a');
  }, 1000);
});

describe('validerDeclaration — pollution du prototype', () => {
  it('refuse une clé __proto__ au premier niveau sans polluer Object.prototype', () => {
    const entree = JSON.parse(
      '{"schema":"aid-ci-declaration/1","jobs":[],"__proto__":{"pollue":true}}',
    ) as unknown;
    espererRefus(entree);
    expect(({} as Record<string, unknown>).pollue).toBeUndefined();
  }, 1000);

  it('refuse une clé __proto__ dans un job sans polluer Object.prototype', () => {
    const entree = JSON.parse(
      `{"schema":"aid-ci-declaration/1","jobs":[${JSON.stringify(unJob()).slice(
        0,
        -1,
      )}, "__proto__":{"pollue":true}}]}`,
    ) as unknown;
    espererRefus(entree);
    expect(({} as Record<string, unknown>).pollue).toBeUndefined();
  }, 1000);
});

describe('analyserDeclaration', () => {
  it('valide un texte JSON bien formé', () => {
    const texte = JSON.stringify(uneDeclaration([unJob({ nom: 'depuis-texte' })]));
    const resultat = analyserDeclaration(texte) as Resultat;
    if (!('declaration' in resultat)) throw new Error('attendu valide');
    expect(resultat.declaration.jobs[0]?.nom).toBe('depuis-texte');
  }, 1000);

  it('refuse un JSON illisible', () => {
    const resultat = analyserDeclaration('{ ceci n’est pas du json') as Resultat;
    if (!('raison' in resultat)) throw new Error('attendu refusé');
    expect(resultat.raison).toEqual(expect.any(String));
  }, 1000);

  it('refuse un texte de plus de TAILLE_MAX_DECLARATION octets UTF-8', () => {
    // 65536 caractères ASCII (1 octet chacun), dont un remplacé par un caractère de 2 octets :
    // même longueur en caractères que la limite, une longueur en octets qui la dépasse de 1.
    const texte = 'é' + 'a'.repeat(TAILLE_MAX_DECLARATION - 1);
    expect(texte).toHaveLength(TAILLE_MAX_DECLARATION);
    expect(Buffer.byteLength(texte, 'utf8')).toBe(TAILLE_MAX_DECLARATION + 1);
    const resultat = analyserDeclaration(texte) as Resultat;
    if (!('raison' in resultat)) throw new Error('attendu refusé');
    expect(resultat.raison).toEqual(expect.any(String));
  }, 1000);
});
