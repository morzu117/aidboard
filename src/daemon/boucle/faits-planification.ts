import { estObjet, extraireBloc, lireJson } from '../../shared/aid-handoff.js';
import { nettoyer } from '../../shared/nettoyage.js';
import type { EtatBoucle, Tentative } from './etat.js';
import { couvrirDiff } from './perimetre.js';
import { FORMAT_PLAN } from './plan-structure.js';

const LIMITE_LISTE = 5;
const LIMITE_TEXTE = 160;

function texteBorne(texte: string, hotesPrives: string[]): string | undefined {
  if (!nettoyer(texte, { hotesPrives }).ok) return;
  const ligne = texte.replace(/\s+/gu, ' ').trim();
  const caracteres = Array.from(ligne);
  const extrait =
    caracteres.length > LIMITE_TEXTE ? caracteres.slice(0, LIMITE_TEXTE - 1).join('') + '…' : ligne;
  if (extrait && nettoyer(extrait, { hotesPrives }).ok) return extrait;
}

function textesBornes(textes: string[], hotesPrives: string[]): string[] {
  return textes.slice(0, LIMITE_LISTE).flatMap((texte) => {
    const valeur = texteBorne(texte, hotesPrives);
    return valeur === undefined ? [] : [valeur];
  });
}

export function consignerRefusPlan(
  etat: EtatBoucle,
  problemes: string[],
  hotesPrives: string[] = [],
): void {
  const historique = (etat.refusPlan ??= { total: etat.erreursPlan ?? 0, derniers: [] });
  historique.total++;
  historique.derniers = [
    ...historique.derniers.slice(1 - LIMITE_LISTE),
    {
      problemes: textesBornes(problemes, hotesPrives),
      autres: Math.max(0, problemes.length - LIMITE_LISTE),
    },
  ];
}

function echelons(etapes: Tentative[], rangDepart: number | undefined) {
  const rangs = new Map<Tentative['type'], number>([['dev', rangDepart ?? 1]]);
  const montees: string[] = [];
  let devMax = 0;
  for (const { type, tentative, echelle } of etapes) {
    if (!echelle) continue;
    if (type === 'dev') devMax = Math.max(devMax, echelle.rang);
    if (echelle.rang > (rangs.get(type) ?? 1))
      montees.push(`${type}, tentative ${tentative} : rang ${echelle.rang}`);
    rangs.set(type, echelle.rang);
  }
  return { montees, devMax };
}

function pasSansAcceptation(etat: EtatBoucle): string[] {
  if (etat.acceptationIncomplete) return etat.acceptationIncomplete;
  if (etat.escalade?.raison !== 'acceptation_incomplete') return [];
  // Repli pour les boucles déjà enregistrées avant la collecte des identifiants.
  return (etat.constats ?? []).flatMap((constat) => {
    const manquants = /^Points manquants : (.+)$/.exec(constat)?.[1];
    if (manquants) return manquants.split(', ');
    const id = /^Point (.+) sans fichier de test$/.exec(constat)?.[1];
    return id === undefined ? [] : [id];
  });
}

function questionsEnAttente(etat: EtatBoucle): string[] {
  const raison = etat.escalade?.raison;
  if (raison === 'questions_decouverte' || raison === 'decouverte_sans_issue')
    return etat.constats ?? [];
  const bloc = etat.decouverte && extraireBloc(etat.decouverte, 'aid-decouverte');
  if (!bloc) return [];
  // L'arrêt de la boucle peut avoir effacé le motif de l'escalade.
  try {
    const page: unknown = lireJson(bloc);
    if (estObjet(page) && Array.isArray(page.questions))
      return page.questions.flatMap((question: unknown) =>
        estObjet(question) && typeof question.texte === 'string' ? [question.texte] : [],
      );
  } catch {
    // Le texte historique reste facultatif.
  }
  return [];
}

export function faitsPlanification(etat: EtatBoucle, hotesPrives: string[]): string {
  if (etat.formatPlan !== FORMAT_PLAN) return '';
  const lignes = ['## Faits de planification', ''];
  function ajouterAutres(nombre: number, indentation = '  ') {
    if (nombre > 0) lignes.push(`${indentation}- (+${nombre} autres)`);
  }
  function liste(titre: string, valeurs: string[], textes: string[]) {
    lignes.push(`- ${titre}`, ...textes.map((texte) => `  - ${texte}`));
    ajouterAutres(valeurs.length - LIMITE_LISTE);
  }

  const raison = etat.escalade?.raison;
  const refus = etat.refusPlan ?? {
    total: Math.max(etat.erreursPlan ?? 0, Number(raison === 'plan_infaisable')),
    derniers:
      raison === 'plan_infaisable' && etat.constats?.length
        ? [{ problemes: etat.constats, autres: 0 }]
        : [],
  };
  const derniers = refus.derniers.slice(-LIMITE_LISTE);
  const omis = Math.max(0, refus.total - derniers.length);
  lignes.push(`- Refus de faisabilité : ${refus.total}`);
  for (const [index, { problemes, autres: problemesOmis }] of derniers.entries()) {
    lignes.push(
      `  - Refus ${omis + index + 1}`,
      ...textesBornes(problemes, hotesPrives).map((probleme) => `    - ${probleme}`),
    );
    ajouterAutres(problemesOmis + Math.max(0, problemes.length - LIMITE_LISTE), '    ');
  }
  ajouterAutres(omis);

  const questions = [
    ...new Set([
      ...(etat.reponsesDecouverte ?? []).flatMap(({ questions }) => questions),
      ...questionsEnAttente(etat),
    ]),
  ];
  const tours = etat.etapes.filter(({ type }) => type === 'decouverte').length;
  liste(`Découverte : ${tours} tours, questions`, questions, textesBornes(questions, hotesPrives));

  const { montees, devMax } = echelons(etat.etapes, etat.rangDepart);
  liste('Montées sur l’échelle', montees, montees.slice(0, LIMITE_LISTE));
  const capAtteint =
    etat.redevs >= etat.redevCap ||
    raison === 'redev_cap' ||
    etat.passagesEscalade?.some(({ aid }) => aid.issue === 'redev_cap');
  lignes.push(`- redev_cap : ${capAtteint ? 'atteint' : 'non atteint'}`);

  const horsPerimetre = new Set(etat.horsPerimetre);
  if (etat.perimetre) {
    for (const { type, handoff } of etat.etapes) {
      if (type !== 'dev' || !handoff) continue;
      for (const chemin of couvrirDiff(
        handoff.daemon.fichiers.join('\n'),
        etat.perimetre,
        etat.optionsAcceptation?.chemins ?? [],
      ))
        horsPerimetre.add(chemin);
    }
  }
  const fichiers = [...horsPerimetre];
  liste('Fichiers hors périmètre', fichiers, textesBornes(fichiers, hotesPrives));

  const plan = etat.planStructure ?? [];
  const incomplets = pasSansAcceptation(etat);
  const pas = incomplets.slice(0, LIMITE_LISTE).flatMap((identifiant) => {
    const id = texteBorne(identifiant, hotesPrives);
    if (id === undefined) return [];
    const titre = plan.find((pas) => pas.id === identifiant)?.titre;
    if (titre === undefined) return [id];
    const libelle = texteBorne(titre, hotesPrives);
    if (libelle === undefined) return [];
    const entree = texteBorne(`${id} — ${libelle}`, hotesPrives);
    return entree === undefined ? [] : [entree];
  });
  liste('Pas en acceptation_incomplete', incomplets, pas);
  lignes.push(`- Pas fort : ${plan.filter(({ effort }) => effort === 'fort').length}`);
  const rangDepart = etat.rangDepart;
  lignes.push(`- Rang de départ : ${rangDepart ?? 'indisponible'}`);
  if (rangDepart !== undefined)
    lignes.push(`- Le dev a dû monter : ${devMax > rangDepart ? 'oui' : 'non'}`);
  return lignes.join('\n');
}
