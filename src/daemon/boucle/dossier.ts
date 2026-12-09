import { LESSON_NS, type MemoryPage } from '../../shared/memory.js';
import { nettoyer } from '../../shared/nettoyage.js';
import { StructuralUnavailable, type Provenance, type SymbolRef } from '../../shared/structural.js';
import type { MemoryService } from '../memory/service.js';
import type { StructuralIndex } from '../structural/types.js';

const PLAFOND_OCTETS = 65_536;
const PLAFOND_PAGES = 20;
const DELAI_INDEX_MS = 3_000;
const PLAFOND_IMPACTS = 5;
const MENTION_INDEX_ABSENT = "index absent : rayon d'impact non établi";

interface SujetDossier {
  titre: string;
  demande?: string;
  namespace: string;
  racine: string;
  tete: string;
}

interface DependancesDossier {
  memoire: Pick<MemoryService, 'search' | 'get' | 'list' | 'links' | 'health'>;
  index?: StructuralIndex;
  maintenant?: () => number;
  hotesPrives?: string[];
}

interface Notice {
  slug: string;
  titre: string;
}
type PageDossier = Notice & { extrait: string; score: number };
type LeconDossier = Notice & { texte: string; actualisee: string };
type DecisionDossier = Notice & { texte: string; raison?: string };
type DonneeIndex =
  { texte: string } | { symbole: string; affected: SymbolRef[]; provenance: Provenance };
type Section = 'index' | 'pages' | 'decisions' | 'lecons' | 'leconsPlanification';
type RaisonCoupe = 'nettoyer' | 'plafond' | 'limite';

export interface DossierDecouverte {
  schema: 'aid-dossier/1';
  cree: string;
  teteDossier: string;
  sources: {
    memoire: { etat: 'prete' | 'indisponible'; dernierReindex: string | null };
    index: { etat: 'absent' | 'indisponible' | 'pret' | 'perime'; commit: string | null };
  };
  termes: string[];
  pages: PageDossier[];
  decisions: DecisionDossier[];
  lecons: LeconDossier[];
  leconsPlanification: { retenues: LeconDossier[]; autres: number };
  index: { mention?: string; donnees: DonneeIndex[] };
  coupes: { section: Section; retires: number; raison: RaisonCoupe }[];
}

function acceptation(page: MemoryPage | undefined): page is MemoryPage {
  // Les anciennes écritures directes de runs n'avaient pas le statut candidat.
  return (
    !!page &&
    page.frontmatter.statut !== 'candidat' &&
    !(page.namespace === LESSON_NS && page.author.startsWith('run:'))
  );
}

function comparerSlug(a: { slug: string }, b: { slug: string }): number {
  return a.slug < b.slug ? -1 : Number(a.slug > b.slug);
}

function lireIndexAvant<T>(echeance: number, lire: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const restant = echeance - performance.now();
    const delaiDepasse = () => reject(new StructuralUnavailable('délai du dossier dépassé'));
    if (restant <= 0) return delaiDepasse();
    const minuterie = setTimeout(delaiDepasse, restant);
    Promise.resolve()
      .then(lire)
      .then(resolve, reject)
      .finally(() => clearTimeout(minuterie));
  });
}

export async function assemblerDossier(
  sujet: SujetDossier,
  deps: DependancesDossier,
): Promise<{ dossier: DossierDecouverte; texte: string }> {
  const propre = (texte: string) => nettoyer(texte, { hotesPrives: deps.hotesPrives }).ok;
  const termes = [
    ...new Set(
      [sujet.titre, sujet.demande ?? '']
        .filter(propre)
        .flatMap(
          (texte) =>
            texte
              .normalize('NFC')
              .toLowerCase()
              .match(/\p{L}+/gu) ?? [],
        )
        .filter((terme) => /^\p{L}{3,64}$/u.test(terme) && propre(terme)),
    ),
  ].slice(0, 20);
  const requete = termes.join(' ');
  const cree = new Date((deps.maintenant ?? Date.now)()).toISOString();
  const dossier: DossierDecouverte = {
    schema: 'aid-dossier/1',
    cree: propre(cree) ? cree : '',
    teteDossier:
      propre(sujet.tete) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sujet.tete) ? sujet.tete : '',
    sources: {
      memoire: { etat: 'prete', dernierReindex: null },
      index: { etat: 'absent', commit: null },
    },
    termes,
    pages: [],
    decisions: [],
    lecons: [],
    leconsPlanification: { retenues: [], autres: 0 },
    index: { mention: MENTION_INDEX_ABSENT, donnees: [] },
    coupes: [],
  };
  const couper = (section: Section, raison: RaisonCoupe, retires = 1) => {
    const coupe = dossier.coupes.find((c) => c.section === section && c.raison === raison);
    if (coupe) coupe.retires += retires;
    else dossier.coupes.push({ section, raison, retires });
  };
  const retenir = (section: Section, textes: string[]) => {
    if (textes.every(propre)) return true;
    couper(section, 'nettoyer');
    return false;
  };

  async function lireMemoire() {
    const { memoire } = deps;
    const { dernierReindex } = await memoire.health('reindex');
    if (dernierReindex && propre(dernierReindex))
      dossier.sources.memoire.dernierReindex = dernierReindex;
    const { hits, voisins } = await memoire.search(requete, sujet.namespace, PLAFOND_PAGES, {
      sansModele: true,
    });
    const domaines = new Set<string>();
    const decisions = new Set<string>();
    const vues = new Set<string>();
    const resultats = [...hits, ...voisins].sort((a, b) => b.score - a.score || comparerSlug(a, b));
    for (const hit of resultats) {
      if (hit.candidat || vues.has(hit.slug)) continue;
      const page = memoire.get(hit.slug);
      if (!acceptation(page)) continue;
      vues.add(hit.slug);
      // Les leçons ont leur propre section et leur propre limite.
      if (hit.slug.startsWith('lesson/')) continue;
      if (!retenir('pages', [hit.slug, hit.title, hit.snippet, page.body])) continue;
      if (dossier.pages.length === PLAFOND_PAGES) {
        couper('pages', 'limite');
        continue;
      }
      dossier.pages.push({
        slug: hit.slug,
        titre: hit.title,
        extrait: hit.snippet,
        score: hit.score,
      });
      const segments = hit.slug.split('/');
      const domaine = page.frontmatter.domaine ?? (segments.length > 2 ? segments[1] : undefined);
      if (typeof domaine === 'string' && /^[\p{L}\p{N}_-]+$/u.test(domaine)) domaines.add(domaine);
      const liens = memoire.links(hit.slug);
      for (const lien of [...(liens?.entrants ?? []), ...(liens?.sortants ?? [])])
        if (lien.existe) decisions.add(lien.slug);
    }
    for (const slug of [...decisions].sort()) {
      const page = memoire.get(slug);
      if (!acceptation(page) || page.frontmatter.type !== 'decision') continue;
      const raison =
        typeof page.frontmatter.raison === 'string' ? page.frontmatter.raison : undefined;
      if (retenir('decisions', [slug, page.title, page.body, raison ?? '']))
        dossier.decisions.push({ slug, titre: page.title, texte: page.body, raison });
    }

    function lecons(domaine: string, section: 'lecons' | 'leconsPlanification'): LeconDossier[] {
      const retenues: LeconDossier[] = [];
      for (const slug of memoire.list(`lesson/${domaine}/`)) {
        const page = memoire.get(slug);
        if (acceptation(page) && retenir(section, [slug, page.title, page.body, page.updatedAt]))
          retenues.push({ slug, titre: page.title, texte: page.body, actualisee: page.updatedAt });
      }
      return retenues.sort(
        (a, b) => b.actualisee.localeCompare(a.actualisee) || comparerSlug(a, b),
      );
    }

    domaines.delete('planification');
    dossier.lecons = [...domaines].sort().flatMap((domaine) => lecons(domaine, 'lecons'));
    const planification = lecons('planification', 'leconsPlanification');
    dossier.leconsPlanification = {
      retenues: planification.slice(0, PLAFOND_PAGES),
      autres: Math.max(0, planification.length - PLAFOND_PAGES),
    };
  }

  async function lireIndex() {
    const { index } = deps;
    const { racine } = sujet;
    if (!index?.detect(racine)) return;
    const echeance = performance.now() + DELAI_INDEX_MS;
    const statut = await lireIndexAvant(echeance, () => index.status(racine, { frais: true }));
    if (statut.state === 'unavailable') throw new StructuralUnavailable('index indisponible');
    const commit = statut.commit && propre(statut.commit) ? statut.commit : null;
    const perime =
      !commit || commit !== sujet.tete || statut.state !== 'ready' || statut.pending > 0;
    dossier.sources.index = { etat: perime ? 'perime' : 'pret', commit };
    dossier.index.mention = perime ? "index périmé : rayon d'impact non établi" : undefined;
    if (!requete) return;
    const [{ text: texte }, symboles] = await lireIndexAvant(echeance, () =>
      Promise.all([
        index.explore(racine, requete, { maxFiles: 10 }),
        index.symbols(racine, requete, { limit: PLAFOND_IMPACTS }),
      ]),
    );
    if (retenir('index', [texte])) dossier.index.donnees.push({ texte });
    const noms = [...new Set(symboles.map(({ name }) => name))].slice(0, PLAFOND_IMPACTS);
    const impacts = await lireIndexAvant(echeance, () =>
      Promise.all(
        noms
          .filter((nom) => retenir('index', [nom]))
          .map(async (symbole) => ({
            symbole,
            ...(await index.impact(racine, symbole, 1)),
          })),
      ),
    );
    for (const { symbole, affected, provenance } of impacts) {
      const references = affected.filter((ref) => retenir('index', [ref.name, ref.kind, ref.file]));
      if (retenir('index', [provenance]))
        dossier.index.donnees.push({ symbole, affected: references, provenance });
    }
  }

  await Promise.all([
    lireMemoire().catch(() => {
      dossier.sources.memoire.etat = 'indisponible';
      dossier.pages = [];
      dossier.decisions = [];
      dossier.lecons = [];
      dossier.leconsPlanification = { retenues: [], autres: 0 };
    }),
    lireIndex().catch(() => {
      dossier.sources.index.etat = 'indisponible';
      dossier.index = { mention: "index indisponible : rayon d'impact non établi", donnees: [] };
    }),
  ]);

  const sections = {
    index: dossier.index.donnees,
    pages: dossier.pages,
    decisions: dossier.decisions,
    lecons: dossier.lecons,
    leconsPlanification: dossier.leconsPlanification.retenues,
  };
  // Ordonne aussi les refus indépendamment de l'ordre de réponse des sources.
  const ordre = Object.keys(sections) as Section[];
  dossier.coupes.sort((a, b) => ordre.indexOf(a.section) - ordre.indexOf(b.section));
  let texte = JSON.stringify(dossier);
  for (const section of ordre) {
    const taille = Buffer.byteLength(texte, 'utf8');
    if (taille <= PLAFOND_OCTETS) break;

    const entrees = sections[section];
    if (entrees.length === 0) continue;

    let nombre = entrees.length;
    let octetsRetires = 0;
    // Coupe depuis la fin : score croissant pour les pages, avec slug inverse
    // à égalité. Pour l'index, c'est l'inverse de l'ordre d'assemblage, pour
    // les décisions le slug inverse, et pour les leçons l'ordre de liste
    // inverse (domaines triés, puis dates décroissantes et slugs croissants).
    for (let retires = 1; retires <= entrees.length; retires++) {
      const entree = entrees[entrees.length - retires];
      octetsRetires += Buffer.byteLength(JSON.stringify(entree), 'utf8');
      if (retires < entrees.length) octetsRetires += 1; // Virgule du tableau.
      const coupe = { section, raison: 'plafond', retires };
      const octetsAjoutes =
        Buffer.byteLength(JSON.stringify(coupe), 'utf8') + Number(dossier.coupes.length > 0);
      if (taille - octetsRetires + octetsAjoutes <= PLAFOND_OCTETS) {
        nombre = retires;
        break;
      }
    }

    // La coupe de l'index retire les données et conserve l'état de la source.
    entrees.length -= nombre;
    couper(section, 'plafond', nombre);
    texte = JSON.stringify(dossier);
  }
  return { dossier, texte };
}
