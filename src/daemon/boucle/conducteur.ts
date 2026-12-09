import { homedir, tmpdir } from 'node:os';
import { lireHandoff, type AidHandoff } from '../../shared/aid-handoff.js';
import {
  avertissements,
  comparerEmpreintes,
  constatsEmpreinteHome,
  empreinteEnvironnement,
  releverDiff,
  type EmpreinteEnvironnement,
} from './controles.js';
import type { ActionBoucle, Tentative } from './etat.js';
import { lancerGate, type ResultatGate } from './gate.js';
import { gitBoucle } from './git.js';
import { messageEtape, type ContexteMessage } from './messages.js';
import { lireReglagesBoucle, type ReglagesBoucle, type RoleEtape } from './reglages.js';
import type { AttenduRevue } from './revue.js';

interface ContexteConduite {
  depot: string;
  slug: string;
  teteDepart: string;
  sessionId?: string;
  reglages: Pick<ReglagesBoucle, 'phases' | 'gate' | 'genres'> & {
    delais: Pick<ReglagesBoucle['delais'], 'gate'>;
  };
  message: ContexteMessage;
  revue?: AttenduRevue & { namespace: string };
  gate?: {
    go: string;
    planStructure?: Parameters<typeof lancerGate>[0]['planStructure'];
    reglagesGeles?: boolean;
    signal?: AbortSignal;
    consignerGroupe?: Parameters<typeof lancerGate>[0]['consignerGroupe'];
    tete: string;
    acceptation?: Parameters<typeof lancerGate>[0]['acceptation'];
  };
}

interface Acteur {
  genre: ReglagesBoucle['genres']['plan'];
  modele: string;
  sessionId: string;
}

interface LecturesArtefact {
  lirePage(slug: string): Promise<string | undefined>;
  lireMessagesCommits(depot: string, teteDepart: string): Promise<string[]>;
}

interface DependancesConduite extends LecturesArtefact {
  lancer(options: {
    depot: string;
    role: RoleEtape;
    genre: Acteur['genre'];
    modele?: string;
  }): Promise<Acteur>;
  ecrire(sessionId: string, texte: string): Promise<void>;
  arreter(sessionId: string): Promise<void>;
  consignerActeur(acteur: Acteur & { role: RoleEtape }): Promise<void>;
  escalader(raison: string, details?: string[]): Promise<void>;
  lancerGate?: typeof lancerGate;
  gate?: {
    isolation?(): Parameters<typeof lancerGate>[0]['isolation'];
    consignerEmpreinte(empreinte: EmpreinteEnvironnement): Promise<void>;
    lireEmpreinte(): Promise<EmpreinteEnvironnement | undefined>;
    verifierDepot?(): Promise<string[]>;
    verifierMetadonnees?(): Promise<string[]>;
    consignerResultat(
      resultat: ResultatGate,
      alertes: Awaited<ReturnType<typeof avertissements>>,
    ): Promise<void>;
  };
}

async function controlerGate(contexte: ContexteConduite, deps: DependancesConduite): Promise<void> {
  if (!contexte.gate || !deps.gate) return deps.escalader('cannot_evaluate');
  const { depot } = contexte;
  const { go, tete, acceptation, planStructure } = contexte.gate;

  let constat;
  try {
    const changementsDepot = (await deps.gate.verifierDepot?.()) ?? [];
    if (changementsDepot.length) return deps.escalader('scope', changementsDepot);
    const { entrees, alertes } = await releverDiff(depot, go, tete, planStructure);
    if (entrees.length) {
      return deps.escalader(
        'scope',
        entrees.map(({ fichier, raison }) => `${fichier} : ${raison}`),
      );
    }
    const avantDev = await deps.gate.lireEmpreinte();
    if (!avantDev) return deps.escalader('cannot_evaluate');
    const avantGate = await empreinteEnvironnement(homedir(), undefined, {
      worktree: contexte.depot,
    });
    const changementsDev = comparerEmpreintes(avantDev, avantGate);
    if (changementsDev.length) return deps.escalader('scope', changementsDev);

    const reglages = contexte.gate.reglagesGeles
      ? contexte.reglages
      : await lireReglagesBoucle(depot, go);
    const avecAcceptation = reglages.phases.includes('acceptation');
    if (!reglages.gate || (avecAcceptation && !acceptation)) {
      return deps.escalader('cannot_evaluate');
    }
    let isolation;
    try {
      isolation = deps.gate.isolation?.();
    } catch (erreur) {
      return deps.escalader('cannot_evaluate', [String(erreur)]);
    }
    const resultat = await (deps.lancerGate ?? lancerGate)({
      ...(isolation && { isolation }),
      depot,
      tete,
      ...(planStructure && { go, planStructure }),
      commande: reglages.gate,
      verifierDepot: deps.gate.verifierDepot,
      verifierMetadonnees: deps.gate.verifierMetadonnees,
      delaiMs: reglages.delais.gate * 60_000,
      consignerGroupe: contexte.gate.consignerGroupe,
      acceptation: avecAcceptation ? acceptation : undefined,
      ...(contexte.gate.signal && { signal: contexte.gate.signal }),
    });
    if (resultat.erreurIsolation) {
      return deps.escalader('cannot_evaluate', [resultat.erreurIsolation]);
    }
    const changementsDepotApresGate =
      resultat.changementsDepot ?? (await deps.gate.verifierDepot?.()) ?? [];
    if (changementsDepotApresGate.length) {
      await deps.escalader('scope', changementsDepotApresGate);
      return deps.gate.consignerResultat({ ...resultat, issue: 'cannot_evaluate' }, alertes);
    }
    const apresGate = await empreinteEnvironnement(homedir(), undefined, {
      worktree: contexte.depot,
    });
    constat = {
      resultat,
      alertes,
      apresGate,
      changementsGate: comparerEmpreintes(avantGate, apresGate),
    };
  } catch {
    return deps.escalader('cannot_evaluate');
  }
  if (constat.changementsGate.length) {
    await deps.escalader('scope', constat.changementsGate);
    return deps.gate.consignerResultat(
      { ...constat.resultat, issue: 'cannot_evaluate' },
      constat.alertes,
    );
  }
  await deps.gate.consignerEmpreinte(constat.apresGate);
  return deps.gate.consignerResultat(constat.resultat, constat.alertes);
}

export async function executer(
  action: ActionBoucle,
  contexte: ContexteConduite,
  deps: DependancesConduite,
): Promise<void> {
  switch (action.type) {
    case 'lancer_etape': {
      const role = action.etape === 'revue' ? 'review' : action.etape;
      const texte = messageEtape(role, { ...contexte.message, revue: contexte.revue });
      if (role === 'dev' && deps.gate) {
        const empreinte = await empreinteEnvironnement(homedir(), undefined, {
          worktree: contexte.depot,
        });
        const constats = constatsEmpreinteHome(empreinte);
        if (constats.length) return deps.escalader('scope', constats);
        await deps.gate.consignerEmpreinte(empreinte);
      }
      const acteur = await deps.lancer({
        depot: contexte.depot,
        role,
        genre: contexte.reglages.genres[role === 'decouverte' ? 'plan' : role],
      });
      await deps.consignerActeur({ ...acteur, role });
      return deps.ecrire(acteur.sessionId, texte);
    }
    case 'escalader':
      return deps.escalader(action.raison);
    case 'relancer_etape':
      if (!contexte.sessionId) throw new Error('Session de l’étape introuvable');
      return deps.ecrire(
        contexte.sessionId,
        action.constats
          ? [
              'Corrige la couverture des pas code dans les trailers « Acceptation: ».',
              ...action.constats,
            ].join('\n')
          : 'L’artefact attendu manque. Produis-le avant de terminer.',
      );
    case 'arreter_etape':
      if (action.etape === 'gate') throw new Error('L’arrêt du gate relève du contrôle du gate');
      if (contexte.sessionId) await deps.arreter(contexte.sessionId);
      return;
    case 'lancer_gate':
      return controlerGate(contexte, deps);
  }
}

async function porteTrailerAcceptation(message: string): Promise<boolean> {
  const trailers = await gitBoucle(tmpdir(), ['interpret-trailers', '--parse'], message);
  return /^Acceptation:[ \t]*\S/im.test(trailers);
}

export async function lireHandoffEtape(
  etape: 'acceptation' | 'dev',
  slug: string,
  deps: LecturesArtefact,
): Promise<AidHandoff | null> {
  const page = await deps.lirePage(`aid/${etape}-handoff/${slug}`);
  const resultat = lireHandoff(page ?? '');
  if (!resultat.ok) return null;
  const { handoff } = resultat;
  if (handoff.outcome !== 'pass' && handoff.outcome !== 'fail') return null;
  if (etape === 'acceptation' && !handoff.points) return null;
  return handoff;
}

export async function artefactPresent(
  etape: Tentative['type'],
  contexte: ContexteConduite,
  deps: LecturesArtefact,
  handoff?: AidHandoff | null,
): Promise<boolean> {
  switch (etape) {
    case 'plan':
      return Boolean((await deps.lirePage(`aid/plan/${contexte.slug}`))?.trim());
    case 'acceptation':
    case 'dev': {
      const livraison =
        handoff === undefined ? await lireHandoffEtape(etape, contexte.slug, deps) : handoff;
      if (livraison?.outcome === 'fail') return true;
      if (livraison?.outcome !== 'pass') return false;
      const messages = await deps.lireMessagesCommits(contexte.depot, contexte.teteDepart);
      if (etape === 'dev') return messages.length > 0;
      for (const message of messages) {
        if (await porteTrailerAcceptation(message)) return true;
      }
      return false;
    }
    case 'decouverte':
    case 'revue':
    case 'gate':
    case 'triage':
    case 'merge':
      return false;
  }
}
