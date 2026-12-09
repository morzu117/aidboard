import { posix } from 'node:path';
import {
  appartient,
  clesAdmises,
  estObjet,
  extraireBloc,
  lireJson,
} from '../../shared/aid-handoff.js';
import { contientCaractereInvisible } from '../../shared/demande-boucle.js';
import { nettoyer } from '../../shared/nettoyage.js';
import {
  changementRepertoire,
  cleNpmrcInterdite,
  commandeNpm,
  contexteGel,
  estGele,
  installeDependances,
  lireGelManifeste,
} from './controles.js';
import { gitBoucle } from './git.js';
import { verifierMotifs } from './perimetre.js';

export const FORMAT_PLAN = 'aid-plan/1';

export type PasPlan = {
  id: string;
  titre: string;
  effort: 'leger' | 'standard' | 'fort';
  justification?: string;
  apres: string[];
  perimetre: string[];
  lit?: string[];
} & ({ type: 'code'; critere: string } | { type: 'echafaudage'; commande: string });

export type ResultatPlan =
  | { problemes: string[] }
  | { problemes?: undefined; pas: PasPlan[]; dossiersCrees: string[]; motifs: string[] };

const idPas = /^\d+\.\d+$/;

function listeTextes(valeur: unknown): valeur is string[] {
  return Array.isArray(valeur) && valeur.every((element) => typeof element === 'string');
}

function problemeTexte(valeur: unknown, limite: number, hotesPrives: string[]) {
  if (typeof valeur !== 'string' || !valeur.trim() || valeur.length > limite)
    return `texte attendu (1 à ${limite} caractères)`;
  if (contientCaractereInvisible(valeur)) return 'texte refusé (caractère invisible)';
  const filtre = nettoyer(valeur, { hotesPrives });
  if (!filtre.ok) return `texte refusé (${filtre.classe})`;
}

function cheminRelatif(chemin: string) {
  return (
    !/^(?:[\\/]|[A-Za-z]:)/.test(chemin) &&
    !/[\\\p{Cc}]/u.test(chemin) &&
    !chemin.split('/').includes('..')
  );
}

function lirePas(entrees: unknown[], hotesPrives: string[]) {
  const problemes: string[] = [];
  const pas: PasPlan[] = [];
  for (const [indice, entree] of entrees.entries()) {
    const id =
      estObjet(entree) && typeof entree.id === 'string' && idPas.test(entree.id)
        ? entree.id
        : String(indice + 1);
    const signaler = (message: string) => problemes.push(`pas ${id} : ${message}`);
    const avant = problemes.length;
    if (!estObjet(entree)) {
      signaler('objet attendu');
      continue;
    }
    const champType = entree.type === 'echafaudage' ? 'commande' : 'critere';
    if (
      !clesAdmises(entree, [
        'id',
        'titre',
        'type',
        'effort',
        'justification',
        'apres',
        'perimetre',
        'lit',
        champType,
      ])
    ) {
      signaler('champ inconnu ou interdit pour ce type (critère ou commande)');
    }
    if (typeof entree.id !== 'string' || !idPas.test(entree.id))
      signaler('id au format N.M attendu');
    if (pas.some((autre) => autre.id === id)) signaler('id en doublon');
    if (!appartient(entree.type, ['code', 'echafaudage'])) signaler('type inconnu');
    if (!appartient(entree.effort, ['leger', 'standard', 'fort'])) signaler('effort inconnu');
    const textes: [string, unknown, number][] = [
      ['titre', entree.titre, 200],
      [champType, entree[champType], 1000],
    ];
    if (entree.effort === 'fort' || entree.justification !== undefined)
      textes.push(['justification', entree.justification, 300]);
    const motifs = verifierMotifs(entree.perimetre);
    if (!motifs.ok || !motifs.motifs.every(cheminRelatif)) signaler('glob de périmètre invalide');
    else for (const motif of motifs.motifs) textes.push(['périmètre', motif, Infinity]);
    if (entree.lit !== undefined) {
      if (!listeTextes(entree.lit) || entree.lit.length > 20) signaler('lit : au plus 20 chemins');
      else for (const chemin of entree.lit) textes.push(['lit', chemin, Infinity]);
    }
    for (const [champ, valeur, limite] of textes) {
      const probleme = problemeTexte(valeur, limite, hotesPrives);
      if (probleme) signaler(`${champ} : ${probleme}`);
    }
    if (!listeTextes(entree.apres) || entree.apres.some((dep) => !idPas.test(dep) || dep === id))
      signaler('dépendance apres invalide');
    if (avant === problemes.length) pas.push(entree as PasPlan);
  }
  return { problemes, pas };
}

function trier(pas: PasPlan[]) {
  const ordre: PasPlan[] = [];
  const restants = [...pas];
  const places = new Set<string>();
  while (restants.length) {
    const indice = restants.findIndex(
      (pas) => pas.apres.length > 0 && pas.apres.every((id) => places.has(id)),
    );
    const suivant = indice < 0 ? restants.findIndex((pas) => !pas.apres.length) : indice;
    if (suivant < 0) break;
    const [pas] = restants.splice(suivant, 1);
    ordre.push(pas!);
    places.add(pas!.id);
  }
  return { ordre, restants };
}

function prefixeStatique(motif: string) {
  const segments = posix.normalize(motif).split('/');
  const joker = segments.findIndex((segment) => /[*?[{]|[@+!]\(/.test(segment));
  return segments.slice(0, joker < 0 ? segments.length : joker).join('/');
}

async function verifierArbre(
  depot: string,
  commit: string,
  pas: PasPlan[],
  manifesteGel: Awaited<ReturnType<typeof lireGelManifeste>>,
): Promise<ResultatPlan> {
  const git = (args: string[]) => gitBoucle(depot, args);
  const inventaire = await git([
    'ls-tree',
    '-r',
    '-t',
    '-l',
    '-z',
    '--full-tree',
    '--end-of-options',
    commit,
  ]);
  const arbre = new Map(
    inventaire
      .split('\0')
      .filter(Boolean)
      .map((entree) => {
        const tab = entree.indexOf('\t');
        const [mode, type, oid, taille] = entree.slice(0, tab).trim().split(/ +/);
        return [entree.slice(tab + 1), { mode, type, oid, taille: Number(taille) }] as const;
      }),
  );
  const fichiers = [...arbre]
    .filter(([, entree]) => entree.type !== 'tree')
    .map(([chemin]) => chemin);
  const gel = await contexteGel(depot, commit, fichiers, pas, manifesteGel);
  const geles = fichiers.filter((chemin) => estGele(chemin, gel));
  const echafaudage = pas.some((etape) => etape.type === 'echafaudage');
  const configurations = [
    'package.json',
    '.npmrc',
    ...fichiers.filter((chemin) => posix.basename(chemin) === '.npmrc'),
  ];
  const npmrc = arbre.get('.npmrc');
  const cleInterdite =
    echafaudage && npmrc?.mode?.startsWith('100')
      ? cleNpmrcInterdite(await git(['cat-file', 'blob', npmrc.oid!]))
      : undefined;
  const manifeste = arbre.get('package.json');
  const contenu =
    echafaudage && manifeste?.mode?.startsWith('100')
      ? await git(['cat-file', 'blob', manifeste.oid!])
      : '{}';
  let scripts: unknown;
  try {
    scripts = (JSON.parse(contenu) as { scripts?: unknown } | null)?.scripts;
  } catch {
    // Un manifeste illisible ne fournit aucun script.
  }
  const problemes: string[] = [];
  const dossiers = new Map<string, Set<string>>();
  for (const etape of pas) {
    const signaler = (message: string) => problemes.push(`pas ${etape.id} : ${message}`);
    const herites = new Set(etape.apres.flatMap((id) => [...dossiers.get(id)!]));
    const crees = new Set(herites);
    for (const chemin of etape.lit ?? []) {
      const entree = arbre.get(posix.normalize(chemin));
      if (!cheminRelatif(chemin) || !entree?.mode?.startsWith('100') || entree.taille > 256 * 1024)
        signaler(`lit : ${chemin} doit être un fichier régulier de l’arbre (256 Kio maximum)`);
    }
    for (const motif of etape.perimetre) {
      const normalise = posix.normalize(motif).replace(/\/$/, '');
      const prefixe = prefixeStatique(normalise);
      const parent = posix.dirname(prefixe);
      const joker = prefixe !== normalise;
      const touches = new Set(geles.filter((fichier) => posix.matchesGlob(fichier, normalise)));
      if (echafaudage) {
        for (const fichier of configurations)
          if (posix.matchesGlob(fichier, normalise)) touches.add(fichier);
        // Un glob peut viser un futur .npmrc dans un dossier déjà suivi.
        for (const [dossier, entree] of arbre) {
          if (entree.type === 'tree' && posix.matchesGlob(dossier + '/.npmrc', normalise))
            touches.add(dossier + '/.npmrc');
        }
        if (posix.basename(prefixe) === '.npmrc') touches.add(prefixe);
      }
      if (!prefixe) {
        if (!touches.size) signaler(`périmètre : ${motif}, glob à la racine`);
      } else if (!joker && arbre.get(prefixe)?.type === 'tree') {
        signaler(`périmètre : ${motif} est un dossier, utiliser ${prefixe}/**`);
      } else if (
        (arbre.has(prefixe) && joker && arbre.get(prefixe)?.type !== 'tree') ||
        (!arbre.has(prefixe) &&
          parent !== '.' &&
          arbre.get(parent)?.type !== 'tree' &&
          ![...herites].some((dossier) => prefixe.startsWith(dossier + '/')))
      ) {
        signaler(`périmètre : ${motif} a un préfixe infaisable (${prefixe})`);
      } else if (!arbre.has(prefixe)) {
        if (joker) crees.add(prefixe);
        else if (parent !== '.' && !arbre.has(parent)) crees.add(parent);
      }
      for (const fichier of touches)
        signaler(
          `périmètre : ${motif}${prefixe ? '' : ' (glob à la racine)'} couvre le fichier réservé ${fichier}`,
        );
    }
    dossiers.set(etape.id, crees);
    if (etape.type === 'echafaudage') {
      const nom = commandeNpm.exec(etape.commande)?.[1];
      const script =
        nom && estObjet(scripts)
          ? (Object.getOwnPropertyDescriptor(scripts, nom)?.value as unknown)
          : undefined;
      if (typeof script !== 'string' || !script.trim())
        signaler('commande : npm run <nom> avec un script existant attendu');
      else if (estObjet(scripts) && installeDependances(etape.commande, scripts))
        signaler('commande : installation de dépendances interdite');
      if (estObjet(scripts)) {
        const probleme = changementRepertoire(etape.commande, scripts);
        if (probleme) signaler(`commande : ${probleme}`);
      }
      if (npmrc && !npmrc.mode?.startsWith('100')) signaler('.npmrc doit être un fichier régulier');
      if (cleInterdite) signaler(`.npmrc : clé ${cleInterdite} interdite`);
    }
  }
  if (problemes.length) return { problemes };
  return {
    pas,
    dossiersCrees: [...new Set([...dossiers.values()].flatMap((dossiers) => [...dossiers]))].sort(),
    motifs: [...new Set(pas.flatMap((etape) => etape.perimetre))].sort(),
  };
}

export async function verifierPlan(
  texte: string,
  depot: string,
  commit: string,
  hotesPrives: string[] = [],
): Promise<ResultatPlan> {
  const manifesteGel = await lireGelManifeste(depot, commit);
  const bloc = extraireBloc(texte, 'aid-plan');
  if (bloc === undefined)
    return { problemes: ['aid_plan_absent : un bloc aid-plan unique et clos est attendu'] };
  if (/^[ \t]*`{3,}[ \t]*perimetre[ \t]*\r?$/m.test(texte))
    return { problemes: ['Le bloc aid-plan doit être le seul format de plan'] };
  let plan: unknown;
  try {
    plan = lireJson(bloc);
  } catch {
    return { problemes: ['JSON du bloc aid-plan invalide'] };
  }
  if (
    !estObjet(plan) ||
    plan.schema !== FORMAT_PLAN ||
    !clesAdmises(plan, ['schema', 'intention', 'pas'])
  )
    return { problemes: ['Schéma aid-plan/1 attendu, sans champ supplémentaire'] };
  const intention = problemeTexte(plan.intention, 500, hotesPrives);
  if (intention) return { problemes: [`intention : ${intention}`] };
  if (!Array.isArray(plan.pas) || plan.pas.length < 1 || plan.pas.length > 12)
    return { problemes: ['Le plan doit contenir de 1 à 12 pas'] };
  const { pas, problemes } = lirePas(plan.pas, hotesPrives);
  if (problemes.length) return { problemes };
  const connus = new Set(pas.map(({ id }) => id));
  for (const etape of pas) {
    for (const id of etape.apres)
      if (!connus.has(id)) problemes.push(`pas ${etape.id} : dépendance inconnue ${id}`);
  }
  if (problemes.length) return { problemes };
  const { ordre, restants } = trier(pas);
  if (restants.length)
    return { problemes: restants.map(({ id }) => `pas ${id} : cycle dans apres`) };
  return verifierArbre(depot, commit, ordre, manifesteGel);
}
