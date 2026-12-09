import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test, vi } from 'vitest';
import type { MemoryService } from '../../src/daemon/memory/service.js';
import type { StructuralIndex } from '../../src/daemon/structural/types.js';
import type { MemoryPage, SearchHit } from '../../src/shared/memory.js';
import { nettoyer } from '../../src/shared/nettoyage.js';

type Memoire = Pick<MemoryService, 'search' | 'get' | 'list' | 'links' | 'health'>;
const entree = {
  titre: 'Carnet cartographique',
  demande: 'Carnet des relevés côtiers',
  namespace: 'exemple',
  racine: join(tmpdir(), 'dossier-exemple'),
  tete: 'a'.repeat(40),
};
const cree = '2026-01-25T12:00:00.000Z';
const reindex = '2026-01-24T12:00:00.000Z';
const maintenant = () => Date.parse(cree);
type Coupe = { section: string; retires: number; raison: string };
type Dossier = {
  schema: string;
  cree: string;
  teteDossier: string;
  sources: {
    memoire: { dernierReindex: string | null };
    index: { etat: string; commit: string | null };
  };
  termes: string[];
  pages: { slug: string; titre: string; extrait: string; score: number }[];
  lecons: { slug: string }[];
  leconsPlanification: { retenues: { slug: string }[]; autres: number };
  decisions: { slug: string }[];
  index: unknown;
  coupes: Coupe[];
};

async function assembler(
  memoire: Memoire,
  index?: StructuralIndex,
  donnees = entree,
): Promise<{ dossier: Dossier; texte: string }> {
  // Charge le futur module pendant chaque test pour constater le rouge sans casser le typecheck.
  const chemin = '../../src/daemon/boucle/dossier.js';
  const module = (await import(chemin)) as {
    assemblerDossier(
      sujet: typeof entree,
      deps: { memoire: Memoire; index?: StructuralIndex; maintenant: () => number },
    ): Promise<{ dossier: Dossier; texte: string }>;
  };
  return module.assemblerDossier(donnees, { memoire, index, maintenant });
}

function page(slug: string, body = 'Une observation propre.'): MemoryPage {
  const segments = slug.split('/');
  return {
    slug,
    title: segments.at(-1)!,
    namespace: segments[0]!,
    frontmatter: { domaine: segments[1] },
    body,
    createdAt: reindex,
    updatedAt: reindex,
    author: 'exemple',
    revision: 1,
    closed: false,
  };
}

function resultat(p: MemoryPage, score = 1): SearchHit {
  return { slug: p.slug, title: p.title, snippet: p.body, score };
}

function memoireFictive({
  pages = [],
  hits = [],
  voisins = [],
  liens = [],
  dernierReindex = reindex as string | null,
}: {
  pages?: MemoryPage[];
  hits?: SearchHit[];
  voisins?: SearchHit[];
  liens?: NonNullable<ReturnType<Memoire['links']>>[];
  dernierReindex?: string | null;
} = {}) {
  return {
    get: vi.fn<Memoire['get']>((slug) => pages.find((p) => p.slug === slug)),
    list: vi.fn<Memoire['list']>((prefixe) =>
      pages.map((p) => p.slug).filter((slug) => slug.startsWith(prefixe)),
    ),
    links: vi.fn<Memoire['links']>((slug) => liens.find((lien) => lien.slug === slug)),
    search: vi.fn<Memoire['search']>().mockResolvedValue({ mode: 'hybrid', hits, voisins }),
    health: vi.fn<Memoire['health']>(async () => ({
      pages: {},
      closed: 0,
      links: { total: 0, pendants: 0 },
      fts: true,
      vectors: 'off',
      pendingJobs: 0,
      failedJobs: 0,
      mirrorDirty: false,
      mirrorSync: { push: false, origin: false, ahead: null, behind: null, conflicts: [] },
      retros: { manquantes: 0, proposees: 0, abandonnees: 0 },
      faits: { candidats: 0, aujourdhui: 0, plafond: 0 },
      dernierReindex,
    })),
  } satisfies Memoire;
}

const symboles = Array.from({ length: 7 }, (_, i) => ({
  name: `relever${i}`,
  kind: 'function',
  file: 'src/carnet.ts',
  line: i + 1,
}));

function indexFictif(commit = entree.tete, present = true, texte = 'Exploration du carnet.') {
  return {
    engine: 'codegraph',
    detect: vi.fn<StructuralIndex['detect']>(() => present),
    status: vi.fn<StructuralIndex['status']>(async () => ({
      engine: 'codegraph',
      state: 'ready',
      indexedAt: reindex,
      files: 1,
      symbols: symboles.length,
      pending: 0,
      languages: ['typescript'],
      capabilities: ['explore', 'symbols', 'impact'],
      engineVersion: null,
      builtWith: null,
      commit,
    })),
    explore: vi.fn<StructuralIndex['explore']>().mockResolvedValue({ text: texte }),
    symbols: vi.fn<StructuralIndex['symbols']>().mockResolvedValue(symboles),
    impact: vi.fn<StructuralIndex['impact']>().mockResolvedValue({
      affected: [symboles[0]!],
      provenance: 'candidate',
    }),
    init: vi.fn<StructuralIndex['init']>(),
    sync: vi.fn<StructuralIndex['sync']>(),
    callers: vi.fn<StructuralIndex['callers']>(),
    affected: vi.fn<StructuralIndex['affected']>(),
  } satisfies StructuralIndex;
}

function decision(slug: string, corps?: string): MemoryPage {
  return { ...page(slug, corps), frontmatter: { type: 'decision', raison: 'Un choix.' } };
}

function liensDecision(p: MemoryPage, d: MemoryPage) {
  return {
    slug: p.slug,
    closed: false,
    sortants: [],
    entrants: [{ slug: d.slug, type: 'cite' as const, existe: true }],
  };
}

test('sérialise les sources datées et les termes du titre et de la demande, sans coupe', async () => {
  const memoire = memoireFictive();
  const { dossier, texte } = await assembler(memoire);

  expect(dossier.schema).toBe('aid-dossier/1');
  expect(dossier.cree).toBe(cree);
  expect(dossier.teteDossier).toBe(entree.tete);
  expect(dossier.sources.memoire.dernierReindex).toBe(reindex);
  expect(JSON.parse(texte)).toEqual(dossier);
  expect(dossier.coupes).toEqual([]);
  expect(dossier.termes.map((terme) => terme.toLowerCase())).toEqual([
    'carnet',
    'cartographique',
    'des',
    'relevés',
    'côtiers',
  ]);
  expect(memoire.search).toHaveBeenCalled();
  const requetes = memoire.search.mock.calls
    .map(([requete, scope]) => {
      expect(scope).toBe(entree.namespace);
      return requete.toLowerCase();
    })
    .join(' ');
  expect(requetes).toContain('cartographique');
  expect(requetes).toContain('côtiers');
});

test('borne les termes et les pages même si la recherche renvoie plus de 20 résultats', async () => {
  const pages = Array.from({ length: 23 }, (_, i) => page(`exemple/cartographie/fiche-${i}`));
  const memoire = memoireFictive({
    pages,
    hits: pages.map((p, i) => resultat(p, 100 - i)),
  });
  const texteLong = 'é'.repeat(90);
  const mots = Array.from({ length: 25 }, (_, i) => `relevé${String.fromCharCode(97 + i)}`);
  const { dossier } = await assembler(memoire, undefined, {
    ...entree,
    titre: `Lu à Atlas Atlas ${texteLong} ${mots.join(' ')}`,
  });

  expect(dossier.termes).toHaveLength(20);
  expect(new Set(dossier.termes).size).toBe(20);
  expect(dossier.termes.map((terme) => terme.toLowerCase())).toContain('atlas');
  expect(dossier.termes.every((terme) => /^\p{L}{3,64}$/u.test(terme))).toBe(true);
  expect(dossier.pages).toHaveLength(20);
  expect(dossier.pages.map((p) => p.slug)).toEqual(pages.slice(0, 20).map((p) => p.slug));
});

test('inclut les voisins, les décisions liées et les seules leçons du domaine touché', async () => {
  const fiche = page('exemple/cartographie/marais');
  const voisin = page('exemple/cartographie/berge');
  const liee = decision('exemple/decision/carnet');
  const sansLien = decision('exemple/decision/carte');
  const lecon = page('lesson/cartographie/echelle');
  const autre = page('lesson/poterie/cuisson');
  const memoire = memoireFictive({
    pages: [fiche, voisin, liee, sansLien, lecon, autre],
    hits: [resultat(fiche, 2)],
    voisins: [{ ...resultat(voisin, 0), via: { slug: fiche.slug, type: 'cite' } }],
    liens: [liensDecision(fiche, liee)],
  });

  const { dossier } = await assembler(memoire);

  expect(dossier.pages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        slug: fiche.slug,
        titre: fiche.title,
        extrait: fiche.body,
        score: 2,
      }),
      expect.objectContaining({
        slug: voisin.slug,
        titre: voisin.title,
        extrait: voisin.body,
        score: 0,
      }),
    ]),
  );
  expect(dossier.decisions.map((p) => p.slug)).toEqual([liee.slug]);
  expect(dossier.lecons.map((p) => p.slug)).toEqual([lecon.slug]);
});

test('écarte les candidats et une proposition renvoyée par la recherche sans page acceptée', async () => {
  const fiche = page('exemple/cartographie/marais');
  const candidate = page('exemple/cartographie/fiche-candidate');
  candidate.frontmatter.statut = 'candidat';
  const voisin = page('exemple/cartographie/voisin-candidat');
  voisin.frontmatter.statut = 'candidat';
  const lecon = page('lesson/cartographie/lecon-candidate');
  lecon.frontmatter.statut = 'candidat';
  const proposition = page('lesson/cartographie/proposition-en-attente');
  const memoire = memoireFictive({
    pages: [fiche, candidate, voisin, lecon],
    hits: [resultat(fiche), { ...resultat(candidate), candidat: true }, resultat(proposition)],
    voisins: [{ ...resultat(voisin), candidat: true }],
  });

  const { dossier, texte } = await assembler(memoire);

  expect(dossier.pages.map((p) => p.slug)).toEqual([fiche.slug]);
  for (const p of [candidate, voisin, lecon, proposition]) {
    expect(texte).not.toContain(p.slug);
  }
});

test('retient les 20 leçons de planification acceptées les plus récentes et compte les autres', async () => {
  const pages = Array.from({ length: 23 }, (_, i) => {
    const p = page(`lesson/planification/fiche-${i}`);
    p.createdAt = p.updatedAt = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
    return p;
  });
  const candidate = page('lesson/planification/plan-candidat');
  candidate.frontmatter.statut = 'candidat';
  const { dossier, texte } = await assembler(memoireFictive({ pages: [candidate, ...pages] }));

  expect(dossier.leconsPlanification.retenues.map((p) => p.slug)).toEqual(
    pages
      .slice(-20)
      .reverse()
      .map((p) => p.slug),
  );
  expect(dossier.leconsPlanification.autres).toBe(3);
  expect(dossier.coupes).toEqual([]);
  expect(texte).not.toContain(candidate.slug);
});

test.each([
  { etat: 'pret', commit: entree.tete },
  { etat: 'perime', commit: 'b'.repeat(40) },
])(
  'date un index $etat et calcule les impacts sur au plus cinq symboles',
  async ({ etat, commit }) => {
    const index = indexFictif(commit);
    const { dossier } = await assembler(memoireFictive(), index);

    expect(dossier.sources.index).toMatchObject({ etat, commit });
    expect(index.explore.mock.calls[0]?.[0]).toBe(entree.racine);
    expect(index.explore.mock.calls[0]?.[1]).toMatch(/cartographique.*côtiers/iu);
    expect(String(JSON.stringify(dossier.index))).toContain('Exploration du carnet.');
    expect(index.impact.mock.calls.length).toBeGreaterThan(0);
    expect(index.impact.mock.calls.length).toBeLessThanOrEqual(5);
    const noms = symboles.map((symbole) => symbole.name);
    for (const [racine, symbole] of index.impact.mock.calls) {
      expect(racine).toBe(entree.racine);
      expect(noms).toContain(symbole);
    }
  },
);

test.each([undefined, indexFictif(entree.tete, false)])(
  'déclare l’index absent et une date de réindex inconnue (%#)',
  async (index) => {
    const { dossier } = await assembler(memoireFictive({ dernierReindex: null }), index);

    expect(dossier.sources.index).toMatchObject({ etat: 'absent', commit: null });
    expect(dossier.sources.memoire.dernierReindex).toBeNull();
    expect(JSON.stringify(dossier.index)).toContain("index absent : rayon d'impact non établi");
    if (index) {
      expect(index.explore).not.toHaveBeenCalled();
      expect(index.impact).not.toHaveBeenCalled();
    }
  },
);

test('produit exactement le même texte avec les mêmes données et la même horloge', async () => {
  const memoire = memoireFictive();
  const index = indexFictif();

  const premier = await assembler(memoire, index);
  const second = await assembler(memoire, index);

  expect(second.texte).toBe(premier.texte);
});

test('retire les entrées refusées par nettoyer et comptabilise chaque section', async () => {
  const contenuRefuse = 'Consulter note-privee.aid-e2e.ts.net.';
  expect(nettoyer(contenuRefuse)).toMatchObject({ ok: false });
  const fiche = page('exemple/cartographie/marais');
  const refusee = page('exemple/cartographie/fiche-refusee', contenuRefuse);
  const choix = decision('exemple/decision/choix-refuse', contenuRefuse);
  choix.frontmatter.raison = contenuRefuse;
  const lecon = page('lesson/cartographie/lecon-refusee', contenuRefuse);
  const plan = page('lesson/planification/plan-refuse', contenuRefuse);
  const memoire = memoireFictive({
    pages: [fiche, refusee, choix, lecon, plan],
    hits: [resultat(fiche), resultat(refusee)],
    liens: [liensDecision(fiche, choix)],
  });

  const { dossier, texte } = await assembler(
    memoire,
    indexFictif(entree.tete, true, contenuRefuse),
  );

  expect(dossier.pages.map((p) => p.slug)).toEqual([fiche.slug]);
  for (const p of [refusee, choix, lecon, plan]) expect(texte).not.toContain(p.slug);
  expect(texte).not.toContain('note-privee.aid-e2e.ts.net');
  for (const section of ['index', 'pages', 'decisions', 'lecons', 'leconsPlanification']) {
    expect(dossier.coupes).toContainEqual(
      expect.objectContaining({ section, retires: 1, raison: 'nettoyer' }),
    );
  }
});

const plafond = 65_536;
const corpsVolumineux = '漢'.repeat(11_500);

test.each([
  ['index', 'pages'],
  ['pages', 'decisions'],
  ['decisions', 'lecons'],
  ['lecons', 'leconsPlanification'],
  ['leconsPlanification', 'leconsPlanification'],
] as const)('applique le plafond UTF-8 en départageant %s et %s', async (premiere, seconde) => {
  // Deux entrées dépassent 64 Kio ensemble, mais restent sous la limite de nettoyer chacune.
  expect(nettoyer(corpsVolumineux)).toEqual({ ok: true });
  expect(corpsVolumineux.length * 2).toBeLessThan(plafond);
  expect(Buffer.byteLength(corpsVolumineux, 'utf8') * 2).toBeGreaterThan(plafond);

  const corps = (section: string) =>
    section === premiere || section === seconde ? corpsVolumineux : undefined;
  const fiche = page('exemple/cartographie/marais', corps('pages'));
  const choix = decision('exemple/decision/carnet', corps('decisions'));
  const lecon = page('lesson/cartographie/echelle', corps('lecons'));
  const plan = page('lesson/planification/etapes', corps('leconsPlanification'));
  const pages = [fiche, choix, lecon, plan];
  if (premiere === 'leconsPlanification') {
    pages.push(page('lesson/planification/criteres', corpsVolumineux));
  }

  const memoire = memoireFictive({
    pages,
    hits: [resultat(fiche)],
    liens: [liensDecision(fiche, choix)],
  });
  const index = indexFictif(entree.tete, true, corps('index'));
  const { dossier, texte } = await assembler(memoire, index);

  expect(Buffer.byteLength(texte, 'utf8')).toBeLessThanOrEqual(plafond);
  expect(JSON.parse(texte)).toEqual(dossier);
  const notice = (p: MemoryPage) => ({ slug: p.slug, titre: p.title });
  const noticeLecon = (p: MemoryPage) => ({
    ...notice(p),
    texte: p.body,
    actualisee: p.updatedAt,
  });
  const sections = {
    pages: [{ ...notice(fiche), extrait: fiche.body, score: 1 }],
    decisions: [{ ...notice(choix), texte: choix.body, raison: choix.frontmatter.raison }],
    lecons: [noticeLecon(lecon)],
    leconsPlanification: pages
      .filter((p) => p.namespace === 'lesson' && p.frontmatter.domaine === 'planification')
      .map(noticeLecon),
  };
  const ordreMemoire = ['pages', 'decisions', 'lecons', 'leconsPlanification'] as const;
  const ordre = ['index', ...ordreMemoire] as const;
  const derniere = ordre.indexOf(premiere);
  expect(dossier.coupes).toEqual(
    ordre.slice(0, derniere + 1).map((section, position) => ({
      section,
      raison: 'plafond',
      retires: section === 'index' ? 6 : position < derniere ? sections[section].length : 1,
    })),
  );
  expect(dossier.index).toMatchObject({ donnees: [] });
  const entrees = {
    pages: dossier.pages,
    decisions: dossier.decisions,
    lecons: dossier.lecons,
    leconsPlanification: dossier.leconsPlanification.retenues,
  };
  for (const section of ordreMemoire) {
    const position = ordre.indexOf(section);
    if (position < derniere) expect(entrees[section]).toEqual([]);
    else if (position > derniere) expect(entrees[section]).toEqual(sections[section]);
    else expect(entrees[section]).toHaveLength(sections[section].length - 1);
  }
  expect(texte.match(new RegExp(corpsVolumineux, 'g'))).toHaveLength(1);
});

test('vide index et pages puis coupe des décisions avant de toucher aux leçons', async () => {
  const fiche = page('exemple/cartographie/marais', 'p'.repeat(1_800));
  const choix = ['a', 'b', 'c'].map((nom) =>
    decision(`exemple/decision/${nom}`, nom.repeat(1_500)),
  );
  const lecons = ['a', 'b', 'c'].map((nom) =>
    page(`lesson/cartographie/${nom}`, '漢'.repeat(6_900)),
  );
  const plan = page('lesson/planification/etapes');
  const memoire = memoireFictive({
    pages: [fiche, ...choix, ...lecons, plan],
    hits: [resultat(fiche)],
    liens: [
      {
        ...liensDecision(fiche, choix[0]!),
        entrants: choix.flatMap((p) => liensDecision(fiche, p).entrants),
      },
    ],
  });
  const index = indexFictif(entree.tete, true, 'i'.repeat(1_800));
  const { dossier, texte } = await assembler(memoire, index);

  expect(Buffer.byteLength(texte, 'utf8')).toBeLessThanOrEqual(plafond);
  expect(JSON.parse(texte)).toEqual(dossier);
  const nombreRetire = choix.length - dossier.decisions.length;
  expect(nombreRetire).toBeGreaterThan(0);
  expect(nombreRetire).toBeLessThan(choix.length);
  expect(dossier.coupes).toEqual([
    { section: 'index', retires: 6, raison: 'plafond' },
    { section: 'pages', retires: 1, raison: 'plafond' },
    { section: 'decisions', retires: nombreRetire, raison: 'plafond' },
  ]);
  expect(dossier.index).toMatchObject({ donnees: [] });
  expect(dossier.pages).toEqual([]);
  expect(dossier.decisions.map((p) => p.slug)).toEqual(
    choix.slice(0, choix.length - nombreRetire).map((p) => p.slug),
  );
  expect(dossier.lecons).toEqual(
    lecons.map((p) => ({
      slug: p.slug,
      titre: p.title,
      texte: p.body,
      actualisee: p.updatedAt,
    })),
  );
  expect(dossier.leconsPlanification).toEqual({
    retenues: [
      { slug: plan.slug, titre: plan.title, texte: plan.body, actualisee: plan.updatedAt },
    ],
    autres: 0,
  });
});

test('retire la page au score le plus faible avant celle au score le plus élevé', async () => {
  const faible = page('exemple/cartographie/marais', corpsVolumineux);
  const forte = page('exemple/cartographie/berge', corpsVolumineux);
  const memoire = memoireFictive({
    pages: [faible, forte],
    hits: [resultat(faible, 1), resultat(forte, 12)],
  });

  const { dossier, texte } = await assembler(memoire);

  expect(Buffer.byteLength(texte, 'utf8')).toBeLessThanOrEqual(plafond);
  expect(dossier.pages.map((p) => p.slug)).toEqual([forte.slug]);
  expect(dossier.coupes).toEqual([{ section: 'pages', retires: 1, raison: 'plafond' }]);
});
