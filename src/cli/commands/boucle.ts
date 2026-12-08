import { readFile } from 'node:fs/promises';
import { libellesRefusAcceptation } from '../../shared/refus-acceptation.js';
import {
  contientCaractereInvisible,
  REFUS_CARACTERE_INVISIBLE,
} from '../../shared/demande-boucle.js';
import { lirePassage } from '../../shared/aid-passage.js';
import { parseArgs } from 'node:util';
import type { MesuresSujet } from '../../daemon/boucle/mesures-sujet.js';
import type { ServiceBoucle } from '../../daemon/boucle/service.js';
import { resolvePaths } from '../../daemon/paths.js';
import {
  afficherTempsAgent,
  lignesCycle,
  lignesEtape,
  lignesSujet,
} from '../../shared/affichage-mesures-boucle.js';
import { callDaemon, resolveTarget } from '../client.js';

const AIDE = `Usage : aid boucle statut <sujet> [--json]
Affiche l’étape courante et l’historique de la boucle.
        aid boucle passages <sujet> [--json]
Affiche les passages des étapes et des escalades dans l’ordre chronologique.
        aid boucle mesures <sujet> [--json]
Affiche le cumul du sujet et le détail de ses boucles et étapes.
        aid boucle preuves <sujet> [--json]
Affiche les conditions du merge et son bloc de preuves.
        aid boucle suivant <sujet> | aid boucle suivant --aucun
Désigne le sujet suivant ou retire la désignation.
        aid boucle preparation [--json]
Affiche la préparation du sujet suivant.
        aid boucle lancer <sujet> [--demande <texte> | --demande-fichier <chemin>]
Lance une boucle avec une demande facultative.
        aid boucle valider-decouverte <sujet> [--json]
Valide la page de découverte et lance le plan.
  --json      affiche la réponse de l'API en JSON
  -h, --help  affiche cette aide`;

export async function runBoucle(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        aucun: { type: 'boolean' },
        demande: { type: 'string' },
        'demande-fichier': { type: 'string' },
      },
    });
    if (values.help) {
      console.log(AIDE);
      return 0;
    }
    const [commande, sujet] = positionals;
    const { demande, 'demande-fichier': fichier } = values;
    if (commande === 'lancer') {
      if (demande !== undefined && fichier !== undefined) {
        console.error('Les options --demande et --demande-fichier sont incompatibles.');
        return 1;
      }
      if (!sujet || positionals.length !== 2 || values.aucun) {
        console.error(AIDE);
        return 1;
      }
      let texte = demande;
      if (fichier !== undefined) {
        try {
          texte = await readFile(fichier, 'utf8');
        } catch (erreur) {
          const code = (erreur as NodeJS.ErrnoException).code;
          console.error(
            code === 'ENOENT' ? 'Fichier de demande introuvable.' : 'Fichier de demande illisible.',
          );
          return 1;
        }
      }
      if (texte !== undefined && contientCaractereInvisible(texte)) {
        console.error(JSON.stringify(REFUS_CARACTERE_INVISIBLE));
        return 1;
      }
      if (texte !== undefined && (!texte.trim() || [...texte.trim()].length > 4000)) {
        console.error('La demande doit contenir entre 1 et 4 000 caractères après trim.');
        return 1;
      }
      const { status, json } = await callDaemon(
        resolveTarget(resolvePaths()),
        'POST',
        `/api/topics/${encodeURIComponent(sujet)}/boucle`,
        texte === undefined ? undefined : { demande: texte },
      );
      if (status !== 200 && status !== 202) {
        console.error(json.error ?? `Lancement impossible (HTTP ${status})`);
        return 1;
      }
      console.log(
        values.json
          ? JSON.stringify(json, null, 2)
          : status === 202
            ? 'Confirmation en attente.'
            : 'Boucle lancée.',
      );
      return 0;
    }
    if (demande !== undefined || fichier !== undefined) {
      console.error(AIDE);
      return 1;
    }
    if (commande === 'suivant' || commande === 'preparation') {
      const mutation = commande === 'suivant';
      const nombreAttendu = mutation && !values.aucun ? 2 : 1;
      if (positionals.length !== nombreAttendu || (!mutation && values.aucun)) {
        console.error(AIDE);
        return 1;
      }
      const { status, json } = await callDaemon(
        resolveTarget(resolvePaths()),
        mutation ? 'POST' : 'GET',
        `/api/boucle/${commande}`,
        mutation ? { sujetId: values.aucun ? null : sujet } : undefined,
      );
      if (status !== 200) {
        console.error(json.error ?? `Commande ${commande} impossible (HTTP ${status})`);
        return 1;
      }
      if (values.json) {
        console.log(JSON.stringify(json, null, 2));
        return 0;
      }
      const etat = json as ReturnType<ServiceBoucle['lirePreparation']>;
      console.log(
        etat.sujetId === null ? 'Aucun sujet désigné.' : `Sujet suivant : ${etat.sujetId}`,
      );
      if (!mutation && etat.sujetId !== null) {
        console.log(`Tentatives : ${etat.tentatives}`);
        if (etat.raisonArret !== null) console.log(`Raison d’arrêt : ${etat.raisonArret}`);
        if (etat.enCours) console.log('Préparation en cours.');
        if (etat.tempsAgentMs !== undefined && etat.budgetAgentMs !== undefined)
          console.log(
            `Temps d’agent : ${afficherTempsAgent(etat.tempsAgentMs)} / ${afficherTempsAgent(etat.budgetAgentMs)}`,
          );
        if (etat.dernierePreemptionMs != null)
          console.log(`Dernière préemption : ${Math.round(etat.dernierePreemptionMs)} ms`);
        for (const [index, tentative] of (etat.mesures ?? []).entries()) {
          console.log(`Tentative ${index + 1}`);
          for (const [libelle, valeur] of lignesEtape(tentative))
            console.log(`  ${libelle} : ${valeur}`);
        }
        if (etat.brouillon !== null) console.log(etat.brouillon);
      }
      return 0;
    }
    if (values.aucun) {
      console.error(AIDE);
      return 1;
    }
    if (commande === 'valider-decouverte' && sujet && positionals.length === 2) {
      const { status, json } = await callDaemon(
        resolveTarget(resolvePaths()),
        'POST',
        `/api/topics/${encodeURIComponent(sujet)}/boucle/valider-decouverte`,
      );
      if (status !== 200 && status !== 202) {
        const problemes = Array.isArray(json.problemes) ? json.problemes : [];
        console.error(
          [json.error ?? `Validation impossible (HTTP ${status})`, ...problemes].join('\n'),
        );
        return 1;
      }
      console.log(
        values.json
          ? JSON.stringify(json, null, 2)
          : status === 202
            ? 'Confirmation en attente.'
            : 'Découverte validée.',
      );
      return 0;
    }
    if (
      (commande !== 'mesures' &&
        commande !== 'preuves' &&
        commande !== 'statut' &&
        commande !== 'passages') ||
      !sujet ||
      positionals.length !== 2
    ) {
      console.error(AIDE);
      return 1;
    }
    const suffixe = commande === 'statut' || commande === 'passages' ? '' : `/${commande}`;
    const { status, json } = await callDaemon(
      resolveTarget(resolvePaths()),
      'GET',
      `/api/topics/${encodeURIComponent(sujet)}/boucle${suffixe}`,
    );
    if (status !== 200) {
      console.error(json.error ?? `Lecture des ${commande} impossible (HTTP ${status})`);
      return 1;
    }
    if (commande === 'passages') {
      const etat = json as ReturnType<ServiceBoucle['lireAvecPassages']>;
      const passages = etat.passages ?? [];
      if (values.json) {
        for (const passage of passages) {
          const resultat = lirePassage(JSON.stringify(passage));
          if (!resultat.ok) throw new Error(resultat.raison);
        }
        console.log(JSON.stringify(passages, null, 2));
      } else if (passages.length === 0) {
        console.log(etat.phase === null ? 'Aucune boucle' : 'Aucun passage');
      } else {
        for (const { action, outcome, tete, evidence } of passages) {
          console.log(
            `${action} · ${outcome} · ${tete.slice(0, 7)} · ${evidence.replace(/\r\n|[\r\n]/g, ' ')}`,
          );
        }
      }
      return 0;
    }
    if (values.json) {
      console.log(JSON.stringify(json, null, 2));
    } else if (commande === 'statut') {
      const etat = json as ReturnType<ServiceBoucle['lire']>;
      console.log(etat.phase ?? 'Aucune boucle');
      if (etat.escalade) console.log(`Escalade · ${etat.escalade.raison}`);
      for (const etape of [
        ...etat.historique,
        ...(etat.etapeCourante ? [etat.etapeCourante] : []),
      ]) {
        const selection = etape.echelle;
        const details = [
          etape.type,
          `tentative ${etape.tentative}`,
          selection && `échelon ${selection.rang} · ${selection.fournisseur}`,
          selection?.modele,
          etape.acteur?.genre,
          etape.modeleServi ?? etape.acteur?.modele,
          etape.issue,
          etape.refus &&
            `Refus · ${libellesRefusAcceptation[etape.refus.raison]} · ${etape.refus.fichier}`,
        ];
        console.log(details.filter(Boolean).join(' · '));
      }
      for (const changement of etat.changements ?? []) {
        console.log(
          [changement.etape, changement.raison, changement.rang, changement.fournisseur]
            .filter(Boolean)
            .join(' · '),
        );
      }
      if (etat.revueFournisseurUnique) console.log('Revue chez le seul fournisseur installé.');
    } else if (commande === 'preuves') {
      const { conditions, preuve, shaMerge, ecart } = json as ReturnType<
        ServiceBoucle['lirePreuves']
      >;
      for (const { nom, vraie, raison } of conditions) {
        console.log(
          `${nom} : ${raison === 'attendre' ? 'en attente' : vraie ? 'vraie' : 'fausse'}`,
        );
      }
      if (shaMerge) console.log(`Commit mergé : ${shaMerge}`);
      if (ecart) console.log('Écart de base (base_ecart).');
      if (preuve) console.log('```aid-preuve/1\n' + JSON.stringify(preuve, null, 2) + '\n```');
    } else {
      const sujet = json as MesuresSujet;
      console.log('Ce sujet');
      for (const [libelle, valeur] of lignesSujet(sujet)) console.log(`  ${libelle} : ${valeur}`);
      for (const boucle of sujet.boucles) {
        console.log(`\nBoucle ${boucle.id} · ${boucle.phase}`);
        for (const [libelle, valeur] of lignesCycle(boucle.mesures))
          console.log(`  ${libelle} : ${valeur}`);
        for (const etape of boucle.etapes) {
          console.log(`  ${etape.type} · tentative ${etape.tentative}`);
          for (const [libelle, valeur] of lignesEtape(etape.mesures))
            console.log(`    ${libelle} : ${valeur}`);
        }
      }
    }
    return 0;
  } catch (erreur) {
    console.error(erreur instanceof Error ? erreur.message : String(erreur));
    return 1;
  }
}
