import { clesAdmises, estObjet, extraireBloc, lireJson } from '../../shared/aid-handoff.js';
import { contientCaractereInvisible } from '../../shared/demande-boucle.js';
import { nettoyer } from '../../shared/nettoyage.js';

const listes = ['integration', 'reutilisable', 'decisions', 'incertitudes', 'questions'] as const;

export interface ReponseDecouverte {
  questions: string[];
  reponse: string;
}

interface Sources {
  chemin(ref: string): Promise<boolean>;
  page(ref: string): 'presente' | 'candidate' | 'absente';
  symbole(ref: string): Promise<boolean>;
}

function refuserTexte(valeur: unknown, hotesPrives: string[]): string | undefined {
  if (typeof valeur !== 'string' || !valeur.trim()) return 'texte vide ou mal typé';
  if (contientCaractereInvisible(valeur)) return 'caractère invisible';
  const filtre = nettoyer(valeur, { hotesPrives });
  if (!filtre.ok) return filtre.classe;
}

async function refuserSource(
  source: unknown,
  sources: Sources,
  hotesPrives: string[],
): Promise<string | undefined> {
  if (!estObjet(source) || !clesAdmises(source, ['type', 'ref']))
    return 'source absente ou invalide';
  const { type, ref } = source;
  const refus = refuserTexte(ref, hotesPrives);
  if (refus || typeof ref !== 'string') return `référence de source : ${refus}`;
  switch (type) {
    case 'chemin':
      if (
        /^(?:[\\/]|[A-Za-z]:)/.test(ref) ||
        /[\\\p{Cc}]/u.test(ref) ||
        ref.split('/').includes('..')
      )
        return 'chemin relatif sans remontée attendu';
      if (!(await sources.chemin(ref))) return 'chemin absent de la tête';
      break;
    case 'page': {
      const etat = sources.page(ref);
      if (etat === 'candidate') return 'page candidate';
      if (etat === 'absente') return 'page introuvable';
      break;
    }
    case 'symbole':
      if (!(await sources.symbole(ref))) return 'symbole introuvable';
      break;
    default:
      return 'type de source inconnu';
  }
}

export async function verifierDecouverte(
  texte: string,
  sources: Sources,
  hotesPrives: string[] = [],
) {
  const bloc = extraireBloc(texte, 'aid-decouverte');
  if (bloc === undefined)
    return { problemes: ['Un bloc aid-decouverte unique et clos est attendu.'] };
  let page: unknown;
  try {
    page = lireJson(bloc);
  } catch {
    return { problemes: ['JSON du bloc aid-decouverte invalide.'] };
  }
  if (!estObjet(page)) return { problemes: ['JSON du bloc aid-decouverte invalide.'] };
  if (page.schema !== 'aid-decouverte/1' || !clesAdmises(page, ['schema', ...listes]))
    return { problemes: ['Schéma aid-decouverte/1 attendu.'] };

  const problemes: string[] = [];
  const questions: string[] = [];
  for (const liste of listes) {
    const entrees = page[liste];
    const limite = liste === 'questions' ? 10 : 30;
    if (!Array.isArray(entrees) || entrees.length > limite) {
      problemes.push(`${liste} : liste de ${limite} entrées au maximum.`);
      continue;
    }
    for (const [indice, entree] of entrees.entries()) {
      const estQuestion = liste === 'questions';
      const champs = estQuestion ? ['texte'] : ['texte', 'source'];
      let refus: string | undefined;
      if (!estObjet(entree) || !clesAdmises(entree, champs)) {
        refus = 'entrée mal formée';
      } else {
        refus = refuserTexte(entree.texte, hotesPrives);
        if (!refus && !estQuestion)
          refus = await refuserSource(entree.source, sources, hotesPrives);
        if (!refus && estQuestion && typeof entree.texte === 'string') questions.push(entree.texte);
      }
      if (refus) problemes.push(`${liste}[${indice + 1}] : ${refus}.`);
    }
  }
  const refusPage = refuserTexte(texte, hotesPrives);
  if (refusPage && !problemes.length) problemes.push(`Page : ${refusPage}.`);
  return problemes.length ? { problemes } : { questions };
}
