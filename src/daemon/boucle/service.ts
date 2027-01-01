import { construirePassage, type AidPassage } from '../../shared/aid-passage.js';
import type { EventStore } from '../events/store.js';
import type { Porte } from '../confirmations/porte.js';
import { conditionsMerge, type FaitsMerge } from './conditions-merge.js';
import { couvrirDiff } from './perimetre.js';
import {
  ascendanceConfirmee,
  construirePreuve,
  depotPr,
  lireProtection,
  lireReglesBase,
  lireSourcesMerge,
  gh,
  lirePrMerge,
  lireRefDistante,
  ouvrirPr,
  pousserTete,
  raisonFixe,
  shaValide,
} from './mergeur.js';
import { lireMesuresSujet } from './mesures-sujet.js';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import {
  fichierAbonnement,
  homeIsolation,
  IsolationPreparationInactive,
  type FournisseurPreparation,
} from '../isolation/bwrap.js';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { lireChemins, lireLanceurs } from '../../cli/commands/acceptation.js';
import { verifierBarrieres } from '../../acceptation/barrieres.js';
import { lireFichiersArbre, verifierAcceptation } from '../../acceptation/verifier.js';
import type { Db } from '../db.js';
import { AidHttpError } from '../errors.js';
import type { ConversationEvent } from '../../shared/conversation.js';
import { estFenetreQuotaClaude } from '../conversation/claude.js';
import type { ReleveQuotaCompte } from '../conversation/driver.js';
import type { MemoryPage } from '../../shared/memory.js';
import type { MemoryService } from '../memory/service.js';
import type { StructuralIndex } from '../structural/types.js';
import { verifierDecouverte } from './decouverte.js';
import { verifierDemande, verifierReponseAgent } from './demande.js';
import { assemblerDossier } from './dossier.js';
import { consignerRefusPlan } from './faits-planification.js';
import { artefactPresent, executer, lireHandoffEtape } from './conducteur.js';
import {
  comparerEmpreintes,
  constatsEmpreinteHome,
  empreinteEnvironnement,
  entreesGelees,
  ManifesteGelInvalide,
  releverDiff,
  gitSujet,
  empreinteDepot,
  empreinteMetadonnees,
  preparerControleMetadonnees,
  type EmpreinteEnvironnement,
} from './controles.js';
import * as depotBoucle from './depot.js';
import {
  transition,
  type ConditionRefusee,
  type EtatBoucle,
  type EvenementBoucle,
  type ModeCi,
  type Tentative,
  type TraceLivraison,
} from './etat.js';
import { lancerGate, type ResultatGate } from './gate.js';
import { FORMAT_PLAN, verifierPlan, type ResultatPlan } from './plan-structure.js';
import { lirePerimetre } from './perimetre.js';
import {
  bornerDelaiPreparation,
  budgetPreparationMs,
  lireReglagesBoucle,
  type GenreAgent,
} from './reglages.js';
import {
  contexteConfigGitGlobale,
  lireManifesteBase,
  environnementGate,
  ENV_ASCENDANCE,
  gitBoucle,
  gitLivraison,
  lireBaseDistante,
  lireConfigGitGlobale,
} from './git.js';
import { heureDepartGroupe, memeGroupe, type ConsignerGroupe } from './groupes.js';
import { lireRevue } from './revue.js';
import {
  ajouterQuota,
  ajouterTour,
  collecter,
  lireMesuresBoucle,
  mesuresPubliques,
  mesuresVides,
  type ChronologieBoucle,
  type MesuresEtape,
} from './mesures.js';
import {
  controlerRejeu,
  depotGitHubLocal,
  empreinteDeclarationMain,
  lireVerdictVps,
  memoriserVerdictLu,
} from './verdict-vps.js';

// 77.6.3a : textes fixes de la garde du merge en mode vps.
const ALERTE_HORS_AID = 'Commit de main non mergé par AID.';
const ALERTE_COMMITS_ILLISIBLES = 'Commits de main illisibles.';
const MERGE_HORS_BASE = 'merge-hors-base : cet arbre n’a jamais été testé.';
const HISTOIRE_ALTEREE = 'Histoire du clone altérée : grafts ou clone superficiel.';

type DependancesConducteur = Parameters<typeof executer>[2];
type Agents = Pick<DependancesConducteur, 'ecrire' | 'arreter'> & {
  disponible?(genre: 'claude' | 'codex'): boolean;
  lancer(
    options: Parameters<DependancesConducteur['lancer']>[0] & {
      sujetId: string;
      consignerGroupe: ConsignerGroupe;
    },
  ): ReturnType<DependancesConducteur['lancer']>;
};
type EvenementAgent =
  | ({ type: 'turn_end'; texteFinal?: string | null; ok?: boolean; error?: string } & Pick<
      Extract<ConversationEvent, { type: 'turn_end' }>,
      'usage' | 'durationMs' | 'costUsd'
    >)
  | Extract<ConversationEvent, { type: 'quota' }>
  | ReleveQuotaCompte
  | { type: 'exit'; code?: number | null; signal?: string | null; message?: string }
  | { type: 'needs_input'; question: string }
  | { type: 'session'; sessionId: string; modele?: string };
interface Sujet {
  id: string;
  slug: string;
  title: string;
  worktree: string;
  state: string;
  base: string;
  branch: string;
  pr_number: number | null;
}
interface EtatService extends EtatBoucle {
  go?: string;
  heureGo?: number;
  revisionAttendue?: number;
  empreinteGo?: EmpreinteEnvironnement;
  metadonneesGit?: EmpreinteEnvironnement;
  plan?: string;
  empreinteDecouverte?: string;
  teteDecouverte?: string;
  erreursDecouverte?: number;
  empreinteReponsesDecouverteAuGo?: string;
  brouillonInitial?: { texte: string; baseAncienne: boolean };
  namespace?: string;
  interventions?: number;
  phaseSuspendue?: EtatBoucle['phase'];
  empreinte?: EmpreinteEnvironnement;
  resultatGate?: ResultatGate;
  tests?: { tete: string; commits: string[]; fichiers: string[]; points: string[] };
  findings?: string;
  chronologie?: ChronologieBoucle;
  ecart?: 'base_ecart';
  shaMerge?: string;
  /**
   * 77.6.3a (D77.6-ad, D77.6-al) : la tête et la tentative pour lesquelles AID a lancé
   * `gh pr merge`, marquées avant l'appel.
   */
  mergeLance?: { tete: string; tentative: number };
  /** 77.6.3a (D77.6-ad) : le commit d'une PR trouvée mergée sans la marque d'AID. */
  mergeExterne?: string;
}
type Boucle = NonNullable<ReturnType<typeof depotBoucle.lire>> & { etat: EtatService };
type EtatPreparation = {
  sujetId: string | null;
  tentatives: number;
  raisonArret: string | null;
  brouillon: string | null;
};

interface DesignationPreparation {
  sujet_id: string;
  designe_le: string;
  tentatives: number;
  brouillon: string | null;
  raison_arret: string | null;
  tete_base: string | null;
  temps_agent_ms: number;
  mesures: string;
}

interface TentativePreparation {
  designation: DesignationPreparation;
  agentId: string;
  genre: FournisseurPreparation;
  dossier: string;
  tete: string;
  debut: number;
  echeance: number;
  quotaMax: number;
  quotaAgeMax: number;
  mesures: MesuresEtape;
}

function lireIdentifiants(genre: FournisseurPreparation) {
  try {
    const home = homeIsolation();
    const fichier = fichierAbonnement(home, genre, { existsSync, realpathSync, statSync });
    if (fichier) return JSON.parse(readFileSync(fichier, 'utf8'));
  } catch {
    // Le fichier et les erreurs de décodage peuvent contenir des identifiants.
  }
}

function verifierAbonnement(genre: FournisseurPreparation, fin: number) {
  const identifiants = lireIdentifiants(genre);
  if (
    identifiants?.auth_mode === 'apikey' ||
    (typeof identifiants?.OPENAI_API_KEY === 'string' && identifiants.OPENAI_API_KEY.length > 0)
  )
    return 'cle_api';
  let expiration: unknown;
  if (genre === 'claude') {
    expiration = identifiants?.claudeAiOauth?.expiresAt;
  } else if (typeof identifiants?.tokens?.access_token === 'string') {
    const segments = identifiants.tokens.access_token.split('.');
    if (segments.length === 3 && /^[A-Za-z0-9_-]+$/.test(segments[1])) {
      try {
        // Lecture de la date uniquement. Le fournisseur vérifie le jeton.
        const { exp } = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
        if (typeof exp === 'number') expiration = exp * 1000;
      } catch {
        // Le jeton est traité comme illisible.
      }
    }
  }
  if (typeof expiration !== 'number' || !Number.isFinite(expiration))
    return 'jeton_expiration_inconnue';
  return expiration <= fin + 60 * 60_000 ? 'jeton_proche_expiration' : null;
}

const verrouPreparation = ':preparation';
const executerFichier = promisify(execFile);

function attendPreparation(etat: EtatBoucle) {
  const sousEtat = etat.etapes.at(-1)?.sousEtat;
  return (
    etat.phase === 'attente_decouverte' ||
    etat.phase === 'attente_go' ||
    etat.phase === 'escalade' ||
    (etat.phase === 'merge_en_cours' && (sousEtat === 'ci' || sousEtat === 'attente'))
  );
}

const terminal = (phase: EtatBoucle['phase']) =>
  phase === 'arretee' || phase === 'livraison_prete' || phase === 'mergee';
function empreintePlan(page?: MemoryPage) {
  const contenu =
    page && !page.closed ? [page.revision, page.title, page.frontmatter, page.body] : null;
  return createHash('sha256').update(JSON.stringify(contenu)).digest('hex');
}
function conditionsPubliques(
  etape: Tentative,
): { nom: string; vraie: boolean; valeur: unknown; raison?: string }[] {
  const preuve = etape.preuve;
  return (
    etape.conditionsMerge ??
    (preuve && 'rows' in preuve
      ? preuve.rows.map((nom, index) => ({
          nom,
          vraie: preuve.outcomes[index] === true,
          valeur: null,
        }))
      : [])
  );
}

function textePublic(texte: string) {
  const home = homedir();
  return home.length > 1 ? texte.replaceAll(home, '~') : texte;
}

class ErreurPassage extends Error {}

function passageValide(donnees: Omit<AidPassage, 'id' | 'schema' | 'aid'> & { aid: object }) {
  const resultat = construirePassage({ id: randomUUID(), ...donnees });
  if (!resultat.ok) throw new ErreurPassage(resultat.raison);
  return resultat.passage;
}

const ACTIONS_ETAPE = {
  decouverte: 'aid.decouverte.rendre',
  plan: 'aid.plan.rendre',
  acceptation: 'aid.acceptation.livrer',
  dev: 'aid.dev.livrer',
  gate: 'aid.gate.rendre',
  revue: 'aid.revue.rendre',
  triage: 'aid.triage.router',
  merge: 'aid.merge.fusionner',
} as const;

type RevueValidee = Extract<ReturnType<typeof lireRevue>, { ok: true }>;

export const SEUIL_SORTIE_PRECOCE_MS = 10 * 60_000;
export const TAILLE_MAX_REPONSE_BOUCLE = 256 * 1024;

interface HorlogeEtape {
  depuis?: number;
  actifMs: number;
  dernierTourMs: number;
}

function tempsActif(horloge: HorlogeEtape, maintenant: number) {
  return (
    horloge.actifMs + (horloge.depuis === undefined ? 0 : Math.max(0, maintenant - horloge.depuis))
  );
}

type CauseInterruptionGate = 'arreter' | 'tic' | 'plan' | 'fermer';

export class ServiceBoucle {
  private readonly debutsTentatives = new Map<string, number>();
  private readonly horloges = new Map<string, { debut: number; etape?: HorlogeEtape }>();
  private readonly verrous = new Map<string, Promise<unknown>>();
  private readonly configGitGlobale = lireConfigGitGlobale();
  private readonly maintenant: () => number;
  private fermeture?: Promise<void>;
  private preparation?: TentativePreparation;
  private copiePreparation?: AbortController;
  private dernierePasseMemoireEnAttente = -Infinity;
  private readonly quotasPreparation = new Map<
    FournisseurPreparation,
    { valeur: number | Extract<ConversationEvent, { type: 'quota' }>['statut']; recuLe: number }
  >();
  private readonly gates = new Map<
    string,
    { controle: AbortController; cause?: 'arreter' | 'tic' | 'plan' | 'fermer' }
  >();

  constructor(
    private readonly deps: {
      db: Db;
      memory: MemoryService;
      index?: StructuralIndex;
      hotesPrives?: string[];
      porte?: Porte;
      evenements?: EventStore;
      agents: Agents;
      maintenant?: () => number;
      planifierMemoireEnAttente?: () => void;
      preparation?: {
        refus: () => 'isolation_inactive' | 'cle_api' | 'preparation_non_recoltee' | null;
        lancer: (
          sujetId: string,
          genre: FournisseurPreparation,
          depot: string,
          copie: string,
        ) => string;
        arreter: (agentId: string) => Promise<void>;
      };
      lancerGate?: typeof lancerGate;
      isolationGate?: (
        sujetId: string,
        agentId: string,
      ) => Parameters<typeof lancerGate>[0]['isolation'];
      /** 77.6.1 (D77.6-g) : source de la condition `ci` d'un dépôt GitHub. Absente : `gh`. */
      modeCi?: (depotGitHub: string | null) => ModeCi;
    },
  ) {
    this.maintenant = deps.maintenant ?? Date.now;
  }

  brancherPorte(porte: Porte, evenements: EventStore) {
    this.deps.porte = porte;
    this.deps.evenements = evenements;
  }

  brancherIndex(index: StructuralIndex) {
    this.deps.index = index;
  }

  private avecVerrou<T>(sujetId: string, action: () => Promise<T>): Promise<T> {
    const suite = (this.verrous.get(sujetId) ?? Promise.resolve())
      .catch(() => {})
      .then(() => contexteConfigGitGlobale.run(this.configGitGlobale, action));
    this.verrous.set(sujetId, suite);
    return suite.finally(() => {
      if (this.verrous.get(sujetId) === suite) this.verrous.delete(sujetId);
    });
  }

  private sujet(id: string): Sujet {
    const sujet = this.deps.db
      .prepare(
        'SELECT id, slug, title, worktree, state, base, branch, pr_number FROM topics WHERE id = ?',
      )
      .get(id) as Sujet | undefined;
    if (!sujet) throw new AidHttpError(404, 'Sujet inconnu');
    return sujet;
  }

  private chercher(sujetId: string): Boucle | undefined {
    return depotBoucle.lireDerniere(this.deps.db, sujetId);
  }

  private exiger(sujetId: string, phase?: EtatBoucle['phase']): Boucle {
    const boucle = this.chercher(sujetId);
    if (
      this.fermeture ||
      !boucle ||
      terminal(boucle.etat.phase) ||
      (phase && boucle.etat.phase !== phase)
    )
      throw new AidHttpError(409, 'Commande indisponible pour cette boucle');
    return boucle;
  }

  private sauver(boucle: Boucle) {
    depotBoucle.enregistrer(this.deps.db, boucle);
  }

  private actualiserChronologie(boucle: Boucle, maintenant: number, monotone: number) {
    const { etat } = boucle;
    const chronologie = (etat.chronologie ??= { attentes: [] });
    if (
      etat.phase === 'attente_decouverte' ||
      etat.phase === 'attente_go' ||
      etat.phase === 'escalade'
    ) {
      chronologie.attenteDepuis ??= maintenant;
    } else if (chronologie.attenteDepuis !== undefined) {
      chronologie.attentes.push([chronologie.attenteDepuis, maintenant]);
      delete chronologie.attenteDepuis;
    }
    const horloge = this.horloges.get(boucle.id);
    chronologie.fin = maintenant;
    chronologie.bornesMonotones = horloge ? [horloge.debut, monotone] : undefined;
    if (terminal(etat.phase)) this.horloges.delete(boucle.id);
  }

  private mesurerFin(boucle: Boucle, etape: EtatBoucle['etapes'][number], monotone: number) {
    const horloge = this.horloges.get(boucle.id);
    this.debutsTentatives.delete(boucle.id);
    etape.mesures = {
      ...(etape.mesures ?? mesuresVides(etape.type)),
      dureeMs: horloge?.etape ? tempsActif(horloge.etape, monotone) : null,
    };
    if (horloge) delete horloge.etape;
  }

  private mesurerTransition(boucle: Boucle, avant: EtatService, maintenant: number) {
    collecter(() => {
      const monotone = performance.now();
      const horloge = this.horloges.get(boucle.id);
      const etapes = boucle.etat.etapes;
      const position = avant.etapes.length - 1;
      const ancienne = avant.etapes[position];
      const precedente = etapes[position];
      if (ancienne?.issue === null && precedente && precedente.issue !== null) {
        this.mesurerFin(boucle, precedente, monotone);
        if (precedente.handoff)
          precedente.handoff.daemon.dureeMs = precedente.mesures?.dureeMs ?? null;
      }
      for (const etape of etapes.slice(position + 1)) {
        etape.mesures = mesuresVides(etape.type);
        if (etape.type === 'triage') etape.mesures.dureeMs = 0;
        else if (horloge) horloge.etape = { depuis: monotone, actifMs: 0, dernierTourMs: 0 };
      }
      this.actualiserChronologie(boucle, maintenant, monotone);
    });
  }

  private mesurerEvenement(
    boucle: Boucle,
    etape: EtatBoucle['etapes'][number],
    evenement: Extract<EvenementAgent, { type: 'turn_end' | 'quota' }>,
    reception?: number,
  ) {
    collecter(() => {
      const precedentes = etape.mesures;
      const mesures = precedentes ?? mesuresVides(etape.type);
      const horloge = this.horloges.get(boucle.id)?.etape;
      if (evenement.type === 'turn_end') {
        let duree = null;
        if (horloge && reception !== undefined) {
          const actif = tempsActif(horloge, reception);
          duree = Math.max(0, actif - horloge.dernierTourMs);
          horloge.dernierTourMs = actif;
        }
        etape.mesures = ajouterTour(mesures, evenement, duree);
      } else {
        etape.mesures = ajouterQuota(mesures, evenement);
      }
      try {
        this.sauver(boucle);
      } catch (erreur) {
        etape.mesures = precedentes;
        throw erreur;
      }
    });
  }

  private pageMemoire(etat: EtatService, sujet: Sujet, type: string) {
    return this.deps.memory.get(`${etat.namespace ?? 'aid'}/${type}/${sujet.slug}`);
  }

  private page(etat: EtatService, sujet: Sujet, type: string) {
    const page = this.pageMemoire(etat, sujet, type);
    return page && !page.closed ? page.body : undefined;
  }

  private async git(sujet: Sujet, ...args: string[]) {
    const resultat = await gitSujet(sujet.worktree, args);
    if (!resultat.ok) throw new AidHttpError(409, 'Impossible de lire le dépôt du sujet');
    return resultat.stdout;
  }

  // Les fichiers modifiés ou non suivis du worktree, nommés dans les constats d'une escalade.
  private async fichiersNonPropres(sujet: Sujet): Promise<string[]> {
    const statut = await this.git(sujet, 'status', '--porcelain', '--untracked-files=all');
    const lignes = statut.split('\n').filter((ligne) => ligne.trim());
    const premiers = lignes.slice(0, 10).map((ligne) => `Worktree non propre : ${ligne.trim()}`);
    return lignes.length > 10 ? [...premiers, `(+${lignes.length - 10} autres)`] : premiers;
  }

  private async manifeste(sujet: Sujet, tete: string) {
    return (parse(await this.git(sujet, 'show', '--end-of-options', `${tete}:agent.yml`)) ??
      {}) as {
      project?: { namespace?: string };
      acceptation?: { chemins?: unknown; lancer?: unknown };
    };
  }

  lireMesures(sujetId: string) {
    this.sujet(sujetId);
    return lireMesuresSujet(depotBoucle.lirePourSujet(this.deps.db, sujetId));
  }

  private lirePassages(etat: EtatBoucle | undefined): AidPassage[] {
    if (!etat) return [];
    const { etapes, chronologie, passagesEscalade = [], positionsPassagesEscalade } = etat;
    const passagesParPosition = new Map<number, AidPassage[]>();
    // Pour les escalades déjà persistées, les dernières attentes situent les suspensions.
    const attentes = (chronologie?.attentes ?? []).map(([debut]) => debut);
    if (chronologie?.attenteDepuis !== undefined) attentes.push(chronologie.attenteDepuis);
    const debutsEscalade = attentes.slice(Math.max(0, attentes.length - passagesEscalade.length));
    for (const [index, passage] of passagesEscalade.entries()) {
      const debut = debutsEscalade[index];
      const suivante =
        debut === undefined ? -1 : etapes.findIndex(({ fin }) => fin === undefined || fin > debut);
      const position =
        positionsPassagesEscalade?.[passage.id] ?? (suivante < 0 ? etapes.length : suivante);
      const escalades = passagesParPosition.get(position) ?? [];
      escalades.push(passage);
      passagesParPosition.set(position, escalades);
    }

    const passages: AidPassage[] = [];
    for (const [index, { passage }] of etapes.entries()) {
      passages.push(...(passagesParPosition.get(index) ?? []));
      if (passage) passages.push(passage);
    }
    passages.push(...(passagesParPosition.get(etapes.length) ?? []));
    return passages;
  }

  lire(sujetId: string) {
    return this.projeter(this.sujet(sujetId), this.chercher(sujetId)?.etat);
  }

  lireAvecPassages(sujetId: string) {
    const sujet = this.sujet(sujetId);
    const etat = this.chercher(sujetId)?.etat;
    return { ...this.projeter(sujet, etat), passages: this.lirePassages(etat) };
  }

  private projeter(sujet: Sujet, etat: EtatService | undefined) {
    const mesures = etat && collecter(() => lireMesuresBoucle(etat.etapes, etat.chronologie));
    const tempsParEtapeMs: Record<string, number> = {};
    const historique = [];
    const etapePublique = (etape: Tentative) =>
      etape.mesures ? { ...etape, mesures: mesuresPubliques(etape.mesures) } : etape;
    for (const etape of etat?.etapes ?? []) {
      if (etape.issue === null || etape.fin === undefined) continue;
      historique.push(etapePublique(etape));
      const dureeMurale = etape.fin - etape.debut;
      const duree = dureeMurale >= 0 ? dureeMurale : (etape.mesures?.dureeMs ?? 0);
      tempsParEtapeMs[etape.type] = (tempsParEtapeMs[etape.type] ?? 0) + duree;
    }
    const courante = etat?.etapes.at(-1);
    const plan = etat?.phase === 'attente_go' ? this.page(etat, sujet, 'plan') : etat?.plan;
    const decouverte =
      etat?.phase === 'attente_decouverte'
        ? this.page(etat, sujet, 'decouverte')
        : etat?.decouverte;
    const escalade = etat?.escalade;
    const typeCourant = etat?.phase === 'merge_en_cours' ? 'merge' : etat?.phase;
    // Les projections antérieures au merge sur preuves peuvent omettre le mode.
    const mode: Pick<EtatBoucle, 'livraison'> = { livraison: etat?.livraison ?? 'humain' };
    return {
      phase: etat?.phase ?? null,
      ...mode,
      ...(etat?.livraisonRepli && { livraisonRepli: 'isolation_inactive' as const }),
      etapeCourante:
        courante?.issue === null && courante.type === typeCourant ? etapePublique(courante) : null,
      historique,
      ...(etat?.changements && { changements: etat.changements }),
      ...(etat?.revueFournisseurUnique !== undefined && {
        revueFournisseurUnique: etat.revueFournisseurUnique,
      }),
      ...(courante?.type === 'merge' && { conditions: conditionsPubliques(courante) }),
      ...(etat?.ecart && { ecart: etat.ecart }),
      ...(etat?.shaMerge && { shaMerge: etat.shaMerge }),
      ...(etat?.dossier && { dossier: etat.dossier }),
      ...(etat?.demande && {
        demande: etat.demande,
        empreinteDemande: etat.empreinteDemande,
      }),
      ...(decouverte !== undefined && { decouverte: textePublic(decouverte) }),
      ...(etat?.empreinteDemandeAuGo && { empreinteDemandeAuGo: etat.empreinteDemandeAuGo }),
      ...(etat?.empreinteReponsesDecouverteAuGo && {
        empreinteReponsesDecouverteAuGo: etat.empreinteReponsesDecouverteAuGo,
      }),
      plan: plan === undefined ? null : textePublic(plan),
      ...(etat?.planStructure && { planStructure: etat.planStructure }),
      ...(etat?.rangDepart !== undefined && { rangDepart: etat.rangDepart }),
      ...(etat?.resultatGate?.echafaudages && {
        resultatGate: {
          issue: etat.resultatGate.issue,
          echafaudages: etat.resultatGate.echafaudages,
        },
      }),
      ...(etat?.dossiersCrees && { dossiersCrees: etat.dossiersCrees }),
      ...(etat?.brouillonInitial && { brouillonInitial: textePublic(etat.brouillonInitial.texte) }),
      escalade: escalade
        ? {
            raison: escalade.raison,
            constats: (etat?.constats ?? []).map(textePublic),
            ...(escalade.question && { question: textePublic(escalade.question) }),
            ...(escalade.conditions && { conditions: escalade.conditions }),
          }
        : null,
      mesures: {
        tempsParEtapeMs,
        interventionsHumaines: etat?.interventions ?? 0,
        redevs: etat?.redevs ?? 0,
        ...mesures,
      },
    };
  }

  lirePreuves(sujetId: string) {
    this.sujet(sujetId);
    const etat = this.chercher(sujetId)?.etat;
    const etape = etat?.etapes.findLast(({ type }) => type === 'merge');
    if (!etape) throw new AidHttpError(404, 'Ce sujet ne possède aucune étape merge.');
    const preuve = etape.preuve;
    return {
      conditions: conditionsPubliques(etape),
      preuve: preuve && 'rows' in preuve ? preuve : null,
      shaMerge: etat?.shaMerge ?? null,
      ...(etat?.ecart && { ecart: etat.ecart }),
    };
  }

  async horsPerimetre(sujetId: string, tete: string | null) {
    const etat = this.chercher(sujetId)?.etat;
    if (!tete || !etat?.perimetre || !etat.go || etat.livraison === 'preuves') return;
    const sujet = this.sujet(sujetId);
    const diff = await this.git(
      sujet,
      'diff',
      '--name-status',
      '--no-renames',
      etat.go,
      tete,
      '--',
    );
    return couvrirDiff(diff, etat.perimetre, etat.optionsAcceptation?.chemins ?? []);
  }

  private agentDisponible(genre: GenreAgent) {
    return this.deps.agents.disponible?.(genre) ?? true;
  }

  private async reglages(sujet: Sujet, tete: string) {
    const disponible = this.deps.agents.disponible;
    const reglages = await lireReglagesBoucle(
      sujet.worktree,
      tete,
      disponible?.('codex') ? 'codex' : undefined,
    );
    if (!reglages.echelle.some(({ fournisseur }) => this.agentDisponible(fournisseur)))
      throw new AidHttpError(422, 'Aucun agent de l’échelle n’est installé');
    if (!this.agentDisponible(reglages.genres.plan))
      throw new AidHttpError(422, `${reglages.genres.plan} introuvable dans le PATH du daemon`);
    const livraisonDemandee = reglages.livraison;
    if (livraisonDemandee === 'preuves') {
      // Le même profil bubblewrap protège les agents et le gate.
      try {
        if (!this.deps.isolationGate?.(sujet.id, randomUUID())) reglages.livraison = 'humain';
      } catch {
        reglages.livraison = 'humain';
      }
    }
    const livraisonRepli =
      livraisonDemandee === 'preuves' && reglages.livraison === 'humain'
        ? (true as const)
        : undefined;
    return { reglages, livraisonRepli };
  }

  private verifierAbsenceSession(sujetId: string) {
    if (
      this.deps.db
        .prepare(
          `SELECT 1 FROM agents a JOIN runs r ON r.id = a.run_id
      WHERE r.topic_id = ? AND a.status IN ('starting', 'working', 'needs_input', 'idle')`,
        )
        .get(sujetId)
    )
      throw new AidHttpError(409, 'Une session est déjà active sur ce sujet');
  }

  lirePreparation() {
    const ligne = this.lireDesignationPreparation();
    const mesures = JSON.parse(ligne?.mesures ?? '[]') as MesuresEtape[];
    const enCours =
      ligne !== undefined &&
      this.preparation?.designation.sujet_id === ligne.sujet_id &&
      this.preparation.designation.designe_le === ligne.designe_le;
    const projet = ligne
      ? (this.deps.db
          .prepare(
            'SELECT w.root, t.base FROM topics t JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?',
          )
          .get(ligne.sujet_id) as { root: string; base: string } | undefined)
      : undefined;
    return {
      ...this.lireEtatDesignation(),
      enCours,
      tempsAgentMs: ligne?.temps_agent_ms ?? 0,
      budgetAgentMs: budgetPreparationMs(projet && lireManifesteBase(projet.root, projet.base)),
      mesures,
      dernierePreemptionMs:
        mesures.findLast(({ preemptionMs }) => preemptionMs != null)?.preemptionMs ?? null,
    };
  }

  private lireEtatDesignation(): EtatPreparation {
    const ligne = this.deps.db
      .prepare(
        'SELECT sujet_id AS sujetId, tentatives, raison_arret AS raisonArret, brouillon FROM boucle_preparation',
      )
      .get() as EtatPreparation | undefined;
    return ligne ?? { sujetId: null, tentatives: 0, raisonArret: null, brouillon: null };
  }

  async designerSuivant(sujetId: string | null): Promise<EtatPreparation> {
    const changer = async () => {
      const avant = this.lireEtatDesignation().sujetId;
      const resultat = this.enregistrerDesignation(sujetId);
      if (avant !== resultat.sujetId) {
        this.copiePreparation?.abort();
        await this.terminerPreparation(performance.now());
      }
      return resultat;
    };
    if (this.copiePreparation && !this.preparation) return changer();
    return this.avecVerrou(verrouPreparation, changer);
  }

  private enregistrerDesignation(sujetId: string | null): EtatPreparation {
    const { db } = this.deps;
    return db
      .transaction(() => {
        if (sujetId !== null) {
          const sujet = db.prepare('SELECT state FROM topics WHERE id = ?').get(sujetId) as
            Pick<Sujet, 'state'> | undefined;
          if (!sujet) throw new AidHttpError(404, 'sujet_inconnu');
          if (sujet.state !== 'active') throw new AidHttpError(409, 'sujet_non_actif');
          const boucle = db
            .prepare(
              "SELECT 1 FROM boucles WHERE sujet_id = ? AND phase NOT IN ('arretee', 'livraison_prete', 'mergee')",
            )
            .get(sujetId);
          if (boucle) throw new AidHttpError(409, 'boucle_non_terminale');
        }
        const preparation = this.lireEtatDesignation();
        if (preparation.sujetId === sujetId) return preparation;

        db.prepare('DELETE FROM boucle_preparation').run();
        if (sujetId !== null) {
          const maintenant = new Date(this.maintenant()).toISOString();
          db.prepare(
            'INSERT INTO boucle_preparation (sujet_id, designe_le, modifie_le) VALUES (?, ?, ?)',
          ).run(sujetId, maintenant, maintenant);
        }
        return this.lireEtatDesignation();
      })
      .immediate();
  }

  releverQuotaPreparation(
    genre: FournisseurPreparation,
    valeur: Extract<ConversationEvent, { type: 'quota' }>['statut'] | number,
  ) {
    this.quotasPreparation.set(genre, { valeur, recuLe: this.maintenant() });
  }

  private verifierQuota(genre: FournisseurPreparation, quotaMax: number, quotaAgeMax: number) {
    const quota = this.quotasPreparation.get(genre);
    if (!quota) return 'quota_inconnu';
    const age = this.maintenant() - quota.recuLe;
    if (age < 0 || age >= quotaAgeMax * 60_000) return 'quota_inconnu';
    if (genre === 'claude') {
      if (typeof quota.valeur === 'number') return 'quota_inconnu';
      return quota.valeur === 'allowed' ? null : 'quota_depasse';
    }
    if (typeof quota.valeur !== 'number') return 'quota_inconnu';
    return quota.valeur > quotaMax ? 'quota_depasse' : null;
  }

  private lireDesignationPreparation() {
    return this.deps.db.prepare('SELECT * FROM boucle_preparation').get() as
      DesignationPreparation | undefined;
  }

  private raisonPreparation(designation: DesignationPreparation, raison: string) {
    if (designation.raison_arret === raison) return;
    this.deps.db
      .prepare(
        'UPDATE boucle_preparation SET raison_arret = ?, modifie_le = ? WHERE sujet_id = ? AND designe_le = ?',
      )
      .run(
        raison,
        new Date(this.maintenant()).toISOString(),
        designation.sujet_id,
        designation.designe_le,
      );
  }

  private preempterPreparation(debut: number, humaine = true) {
    if (!this.preparation && this.copiePreparation) {
      this.copiePreparation.abort();
      return;
    }
    if (!this.preparation && !this.verrous.has(verrouPreparation)) return;
    return this.avecVerrou(verrouPreparation, () =>
      this.terminerPreparation(debut, null, null, humaine),
    );
  }

  private async terminerPreparation(
    preemption?: number,
    raison: string | null = null,
    brouillon: string | null = null,
    humaine = preemption !== undefined,
  ) {
    const tentative = this.preparation;
    const agents = this.deps.preparation;
    if (!tentative || !agents) return;
    const { designation, agentId, dossier, tete, debut, mesures } = tentative;
    await agents.arreter(agentId);
    this.preparation = undefined;
    mesures.dureeMs = Math.max(0, this.maintenant() - debut);
    if (preemption !== undefined) mesures.preemptionMs = performance.now() - preemption;
    const historique = JSON.parse(designation.mesures) as MesuresEtape[];
    this.deps.db
      .prepare(
        `UPDATE boucle_preparation
         SET raison_arret = ?, brouillon = ?, tete_base = ?, temps_agent_ms = temps_agent_ms + ?,
             mesures = ?, modifie_le = ?, tentatives = tentatives - ?
         WHERE sujet_id = ? AND designe_le = ?`,
      )
      .run(
        raison,
        brouillon,
        brouillon === null ? null : tete,
        mesures.dureeMs,
        JSON.stringify([...historique, mesuresPubliques(mesures)]),
        new Date(this.maintenant()).toISOString(),
        humaine ? 1 : 0,
        designation.sujet_id,
        designation.designe_le,
      );
    await rm(dossier, { recursive: true, force: true });
  }

  private fenetrePreparation() {
    if (this.gates.size) return false;
    const etats = this.sujetsActifs().flatMap((id) => this.chercher(id)?.etat ?? []);
    return (
      etats.some(attendPreparation) &&
      etats.every((etat) => attendPreparation(etat) || terminal(etat.phase))
    );
  }

  private refusTentative(tentative: TentativePreparation) {
    if (this.maintenant() >= tentative.echeance) return 'budget_epuise';
    const quota = this.verifierQuota(tentative.genre, tentative.quotaMax, tentative.quotaAgeMax);
    return quota === 'quota_depasse' ? quota : null;
  }

  private async ticPreparation(preparationAuDebut: TentativePreparation | undefined) {
    const agents = this.deps.preparation;
    if (
      !agents ||
      this.verrous.has(verrouPreparation) ||
      (!this.preparation && !this.lireDesignationPreparation())
    )
      return;
    await this.avecVerrou(verrouPreparation, async () => {
      if (this.fermeture) return;
      const designation = this.lireDesignationPreparation();
      const ouverte = this.fenetrePreparation();
      const active = this.preparation;
      if (active) {
        if (
          !ouverte ||
          active.designation.designe_le !== designation?.designe_le ||
          active.designation.sujet_id !== designation?.sujet_id
        ) {
          await this.terminerPreparation(performance.now(), null, null, false);
        } else {
          const refus = this.refusTentative(active);
          if (refus) await this.terminerPreparation(undefined, refus);
        }
        return;
      }
      if (preparationAuDebut || !ouverte || !designation || designation.brouillon !== null) return;
      if (['isolation_inactive', 'erreur_lancement'].includes(designation.raison_arret ?? ''))
        return;
      if ([...this.verrous.keys()].some((cle) => cle !== verrouPreparation)) return;
      const refus = agents.refus();
      if (refus) return this.raisonPreparation(designation, refus);
      const sujet = this.deps.db
        .prepare(
          'SELECT w.root AS depot, t.base, t.title FROM topics t JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?',
        )
        .get(designation.sujet_id) as { depot: string; base: string; title: string };
      const controle = new AbortController();
      this.copiePreparation = controle;
      const { signal } = controle;
      let dossier: string | undefined;
      let demarree = false;
      try {
        const tete = (
          await gitBoucle(
            sujet.depot,
            ['rev-parse', '--verify', `refs/heads/${sujet.base}^{commit}`],
            undefined,
            signal,
          )
        ).trim();
        const reglages = await lireReglagesBoucle(sujet.depot, tete);
        signal.throwIfAborted();
        const genre = reglages.genres.plan;
        if (genre === 'codex' && designation.raison_arret === 'quota_depasse') {
          const historique = JSON.parse(designation.mesures) as MesuresEtape[];
          if (historique.at(-1)?.quotas?.rejected) return;
        }
        const { quotaMax, quotaAgeMax } = reglages.preparation;
        const verifierQuota = () => this.verifierQuota(genre, quotaMax, quotaAgeMax);
        const restant =
          bornerDelaiPreparation(reglages.delais.plan) * 60_000 - designation.temps_agent_ms;
        if (restant <= 0 || designation.tentatives >= 3)
          return this.raisonPreparation(designation, 'budget_epuise');
        const quota = verifierQuota();
        if (quota) return this.raisonPreparation(designation, quota);
        const abonnement = verifierAbonnement(genre, this.maintenant() + restant);
        if (abonnement) return this.raisonPreparation(designation, abonnement);
        dossier = await mkdtemp(join(tmpdir(), `aid-preparation-${process.pid}-`));
        signal.throwIfAborted();
        const copie = join(dossier, 'base');
        const archive = join(dossier, 'base.tar');
        await mkdir(copie);
        await gitBoucle(
          sujet.depot,
          ['archive', '--format=tar', `--output=${archive}`, tete],
          undefined,
          signal,
        );
        await executerFichier('tar', ['-xf', archive, '-C', copie], {
          env: environnementGate(),
          timeout: 10_000,
          killSignal: 'SIGKILL',
          signal,
        });
        await rm(archive);
        for (const relatif of ['.claude', '.codex', '.mcp.json']) {
          await rm(join(copie, relatif), { recursive: true, force: true });
        }
        if (
          signal.aborted ||
          this.fermeture ||
          !this.fenetrePreparation() ||
          [...this.verrous.keys()].some((cle) => cle !== verrouPreparation) ||
          this.lireDesignationPreparation()?.sujet_id !== designation.sujet_id
        )
          return;
        const blocage =
          agents.refus() ??
          verifierQuota() ??
          verifierAbonnement(genre, this.maintenant() + restant);
        if (blocage) return this.raisonPreparation(designation, blocage);
        const debut = this.maintenant();
        const agentId = agents.lancer(designation.sujet_id, genre, sujet.depot, copie);
        this.preparation = {
          designation,
          agentId,
          genre,
          dossier,
          tete,
          debut,
          echeance: debut + restant,
          quotaMax,
          quotaAgeMax,
          mesures: mesuresVides('plan'),
        };
        demarree = true;
        this.deps.db
          .prepare(
            'UPDATE boucle_preparation SET tentatives = tentatives + 1, raison_arret = NULL, modifie_le = ? WHERE sujet_id = ? AND designe_le = ?',
          )
          .run(new Date(debut).toISOString(), designation.sujet_id, designation.designe_le);
        await this.deps.agents.ecrire(
          agentId,
          `Prépare un brouillon de plan pour le sujet suivant. Lis la copie de la base, puis rends ton brouillon dans ta réponse finale.\n\nSujet : ${sujet.title}`,
        );
      } catch (erreur) {
        if (signal.aborted) return;
        if (erreur instanceof IsolationPreparationInactive)
          return this.raisonPreparation(designation, 'isolation_inactive');
        console.error('Préparation : erreur_lancement');
        if (demarree) await this.terminerPreparation(undefined, 'erreur_lancement');
        else this.raisonPreparation(designation, 'erreur_lancement');
      } finally {
        this.copiePreparation = undefined;
        if (!demarree && dossier) await rm(dossier, { recursive: true, force: true });
      }
    });
  }

  lancer(sujetId: string, demande?: string) {
    const reception = performance.now();
    return this.avecVerrou(sujetId, async () => {
      const sujet = this.sujet(sujetId);
      const precedente = this.chercher(sujetId);
      if (
        this.fermeture ||
        sujet.state !== 'active' ||
        (precedente && !terminal(precedente.etat.phase))
      )
        throw new AidHttpError(409, 'Le sujet ne peut pas démarrer une boucle');
      await this.preempterPreparation(reception);
      this.verifierAbsenceSession(sujetId);
      const metadonneesGit = await empreinteMetadonnees(sujet.worktree);
      const tete = await this.git(sujet, 'rev-parse', 'HEAD');
      const distante = await gitSujet(sujet.worktree, [
        'rev-parse',
        '--verify',
        `refs/remotes/origin/${sujet.base}`,
      ]);
      let teteBaseCourante: string | undefined;
      if (distante.ok) {
        const connue = await lireBaseDistante(sujet.worktree, sujet.base).catch(() => {
          throw new AidHttpError(409, 'Impossible de lire la base distante');
        });
        const [teteBase] = connue.split('\t');
        if (!teteBase || !/^[a-f0-9]{40}$/.test(teteBase))
          throw new AidHttpError(409, 'La tête de la base est introuvable');
        teteBaseCourante = teteBase;
        const aJour = await gitSujet(sujet.worktree, [
          'merge-base',
          '--is-ancestor',
          teteBase,
          tete,
        ]);
        if (!aJour.ok)
          throw new AidHttpError(409, 'La branche du sujet doit contenir la base courante');
      }
      const { reglages, livraisonRepli } = await this.reglages(sujet, tete);
      const manifeste = await this.manifeste(sujet, tete);
      const { dossier } = await assemblerDossier(
        {
          titre: sujet.title,
          demande,
          namespace: manifeste.project?.namespace ?? 'aid',
          racine: sujet.worktree,
          tete,
        },
        {
          memoire: this.deps.memory,
          index: this.deps.index,
          maintenant: this.maintenant,
          hotesPrives: this.deps.hotesPrives,
        },
      );
      const debut = this.maintenant();
      const phase = demande ? 'decouverte' : 'plan';
      const boucle: Boucle = {
        id: randomUUID(),
        sujetId,
        etat: {
          phase,
          changements: [],
          revueFournisseurUnique: false,
          reglages,
          livraison: reglages.livraison,
          ...(livraisonRepli && { livraisonRepli }),
          acceptation: reglages.phases.includes('acceptation'),
          redevCap: reglages.redevCap,
          redevs: 0,
          tete,
          empreintePlan: null,
          formatPlan: FORMAT_PLAN,
          dossier,
          ...(demande && {
            demande,
            empreinteDemande: createHash('sha256').update(demande).digest('hex'),
          }),
          metadonneesGit,
          gate: null,
          revue: null,
          namespace: manifeste.project?.namespace ?? 'aid',
          etapes: [
            {
              type: phase,
              echelle: null,
              echecsFond: 0,
              echecsEnvironnement: 0,
              tentative: 1,
              agentId: null,
              debut,
              echeance: debut + reglages.delais.plan * 60_000,
              issue: null,
              teteDepart: tete,
              mesures: collecter(() => mesuresVides(phase)),
            },
          ],
        },
      };
      this.verifierAbsenceSession(sujetId);
      collecter(() => {
        const monotone = performance.now();
        this.horloges.set(boucle.id, {
          debut: monotone,
          etape: { depuis: monotone, actifMs: 0, dernierTourMs: 0 },
        });
        this.actualiserChronologie(boucle, debut, monotone);
      });
      const baseLocale =
        this.lireDesignationPreparation()?.sujet_id === sujetId
          ? await gitSujet(sujet.worktree, ['rev-parse', '--verify', `refs/heads/${sujet.base}`])
          : undefined;
      const designation = this.lireDesignationPreparation();
      if (designation?.sujet_id === sujetId && designation.brouillon !== null) {
        boucle.etat.brouillonInitial = {
          texte: designation.brouillon,
          baseAncienne:
            designation.tete_base !== null &&
            [baseLocale?.ok ? baseLocale.stdout : undefined, teteBaseCourante].some(
              (base) => base !== undefined && base !== designation.tete_base,
            ),
        };
      }
      depotBoucle.creer(this.deps.db, boucle);
      await this.conduire(boucle, sujet, { type: 'lancer_etape', etape: phase });
    });
  }

  validerDecouverte(sujetId: string) {
    return this.avecVerrou(sujetId, async () => {
      const boucle = this.exiger(sujetId, 'attente_decouverte');
      const sujet = this.sujet(sujetId);
      const { etat } = boucle;
      const teteDecouverte = etat.etapes.at(-1)?.teteDepart ?? etat.tete;
      if ((await this.git(sujet, 'rev-parse', 'HEAD')) !== teteDecouverte)
        throw new AidHttpError(409, 'tete_changee');

      const texte = this.page(etat, sujet, 'decouverte') ?? '';
      const resultat = await this.verifierPageDecouverte(etat, sujet, teteDecouverte, texte);
      const changements = await this.verifierDepot(boucle, sujet);
      if ((await this.git(sujet, 'rev-parse', 'HEAD')) !== teteDecouverte)
        throw new AidHttpError(409, 'tete_changee');
      if (changements.length) throw new AidHttpError(409, 'scope', { problemes: changements });
      if (resultat.problemes)
        throw new AidHttpError(409, 'decouverte_invalide', { problemes: resultat.problemes });
      if (resultat.questions.length)
        throw new AidHttpError(409, 'questions_ouvertes', { problemes: resultat.questions });

      this.gelerDecouverte(etat, teteDecouverte, texte);
      etat.interventions = (etat.interventions ?? 0) + 1;
      await this.appliquer(boucle, sujet, { type: 'decouverte_validee' });
    });
  }

  go(sujetId: string) {
    const reception = performance.now();
    return this.avecVerrou(sujetId, async () => {
      const boucle = this.exiger(sujetId, 'attente_go');
      const sujet = this.sujet(sujetId);
      const page = this.pageMemoire(boucle.etat, sujet, 'plan');
      if (!page?.body.trim() || page.closed) throw new AidHttpError(409, 'Le plan est absent');
      await this.preempterPreparation(reception);
      const changementsGit = await this.verifierMetadonnees(boucle, sujet);
      if (changementsGit.length) {
        await this.escalader(boucle, 'scope', changementsGit);
        throw new AidHttpError(409, 'Les réglages git ont changé avant le GO');
      }
      const tete = await this.git(sujet, 'rev-parse', 'HEAD');
      const { teteDecouverte } = boucle.etat;
      if (
        (teteDecouverte !== undefined && tete !== teteDecouverte) ||
        tete !== (boucle.etat.go ?? boucle.etat.etapes[0]?.teteDepart ?? boucle.etat.tete)
      ) {
        await this.escalader(boucle, 'scope', ['La tête a changé avant le GO']);
        throw new AidHttpError(409, 'La tête a changé avant le GO');
      }
      const metadonneesGit =
        boucle.etat.metadonneesGit ?? (await empreinteMetadonnees(sujet.worktree));
      const { reglages, livraisonRepli } = await this.reglages(sujet, tete);
      const manifeste = reglages.phases.includes('acceptation')
        ? await this.manifeste(sujet, tete)
        : undefined;
      const structure =
        boucle.etat.formatPlan === FORMAT_PLAN
          ? await this.verifierPagePlan(sujet, tete, page.body)
          : undefined;
      if (structure?.problemes)
        throw new AidHttpError(409, 'plan_infaisable', { problemes: structure.problemes });
      const effort = (['fort', 'standard', 'leger'] as const).find((effort) =>
        structure?.pas.some((pas) => pas.effort === effort),
      );
      const rangDepart = structure
        ? Math.min(reglages.echelle.length, effort ? reglages.effortRang[effort] : 1)
        : undefined;
      const empreinteGo = await empreinteDepot(sujet.worktree, tete, structure?.pas);
      const perimetre = structure
        ? { ok: true as const, motifs: structure.motifs }
        : lirePerimetre(page.body);
      if (reglages.livraison === 'preuves' && !perimetre.ok) {
        Object.assign(boucle.etat, { livraison: reglages.livraison, livraisonRepli });
        boucle.etat.plan = page.body;
        await this.escalader(boucle, perimetre.raison);
        throw new AidHttpError(409, perimetre.raison);
      }
      Object.assign(boucle.etat, {
        go: tete,
        fournisseursAuGo: (['claude', 'codex'] as const).filter((genre) =>
          this.agentDisponible(genre),
        ),
        heureGo: this.maintenant(),
        empreinteGo,
        metadonneesGit,
        reglages,
        livraison: reglages.livraison,
        livraisonRepli,
        optionsAcceptation: manifeste
          ? {
              base: tete,
              chemins: lireChemins(manifeste.acceptation?.chemins),
              lancer: lireLanceurs(manifeste.acceptation?.lancer),
            }
          : undefined,
        tete,
        plan: page.body,
        empreintePlan: empreintePlan(page),
        ...(boucle.etat.empreinteDemande && {
          empreinteDemandeAuGo: boucle.etat.empreinteDemande,
        }),
        ...(boucle.etat.reponsesDecouverte?.length && {
          empreinteReponsesDecouverteAuGo: createHash('sha256')
            .update(JSON.stringify(boucle.etat.reponsesDecouverte))
            .digest('hex'),
        }),
        perimetre: perimetre.ok ? perimetre.motifs : undefined,
        rangDepart,
        ...(structure && { planStructure: structure.pas, dossiersCrees: structure.dossiersCrees }),
        acceptation: reglages.phases.includes('acceptation'),
        redevCap: reglages.redevCap,
        interventions: (boucle.etat.interventions ?? 0) + 1,
        escalade: undefined,
      });
      await this.appliquer(boucle, sujet, { type: 'go' });
    });
  }

  preparerReponse(sujetId: string, reponse: unknown): string {
    const raison = this.chercher(sujetId)?.etat.escalade?.raison;
    return raison === 'questions_decouverte'
      ? verifierDemande(reponse)
      : verifierReponseAgent(reponse);
  }

  repondre(sujetId: string, reponse: unknown) {
    const reception = performance.now();
    return this.avecVerrou(sujetId, async () => {
      const boucle = this.exiger(sujetId, 'escalade');
      if (boucle.etat.escalade?.raison === 'questions_decouverte') {
        const texte = verifierDemande(reponse);
        await this.preempterPreparation(reception);
        (boucle.etat.reponsesDecouverte ??= []).push({
          questions: boucle.etat.constats ?? [],
          reponse: texte,
        });
        delete boucle.etat.escalade;
        delete boucle.etat.constats;
        boucle.etat.interventions = (boucle.etat.interventions ?? 0) + 1;
        await this.appliquer(boucle, this.sujet(sujetId), { type: 'decouverte_repondue' });
        return;
      }
      const texte = verifierReponseAgent(reponse);
      const etape = boucle.etat.etapes.at(-1);
      if (!etape?.agentId || !boucle.etat.phaseSuspendue)
        throw new AidHttpError(409, 'Aucune question en attente');
      await this.preempterPreparation(reception);
      await this.deps.agents.ecrire(etape.agentId, texte);
      boucle.etat.phase = boucle.etat.phaseSuspendue;
      delete boucle.etat.phaseSuspendue;
      delete boucle.etat.escalade;
      boucle.etat.interventions = (boucle.etat.interventions ?? 0) + 1;
      collecter(() => {
        const monotone = performance.now();
        const horloge = this.horloges.get(boucle.id)?.etape;
        if (horloge) horloge.depuis = monotone;
        this.actualiserChronologie(boucle, this.maintenant(), monotone);
      });
      this.sauver(boucle);
    });
  }

  arreter(sujetId: string) {
    const reception = performance.now();
    this.interrompreGate(sujetId, 'arreter');
    return this.avecVerrou(sujetId, async () => {
      const boucle = this.exiger(sujetId);
      boucle.etat.interventions = (boucle.etat.interventions ?? 0) + 1;
      boucle.etat.phase = boucle.etat.phaseSuspendue ?? boucle.etat.phase;
      delete boucle.etat.phaseSuspendue;
      delete boucle.etat.escalade;
      await this.preempterPreparation(reception);
      await this.appliquer(boucle, this.sujet(sujetId), { type: 'arreter' });
    });
  }

  private passageEtape(boucle: Boucle, sujet: Sujet, etape: Tentative, revue?: RevueValidee) {
    const { etat } = boucle;
    const { type, issue, handoff, tentative } = etape;
    const tete = etape.teteArrivee ?? etat.tete;
    const construit = type === 'dev' || type === 'acceptation';
    const arret = construit && issue === 'fail' && handoff?.agent.outcome === 'fail';
    const action = arret ? (`aid.${type}.arreter` as const) : ACTIONS_ETAPE[type];
    const codeSortie =
      etape.preuve && 'codeSortie' in etape.preuve ? etape.preuve.codeSortie : undefined;
    let outcome: AidPassage['outcome'] = 'cannot_evaluate';
    if (type === 'gate' && issue !== 'delai_depasse' && codeSortie !== undefined)
      outcome = codeSortie === 0 ? 'pass' : 'fail';
    else if (type === 'revue' && revue)
      outcome = issue === 'pass' && !revue.findings.length ? 'pass' : 'fail';
    else if (type === 'merge' && issue !== 'delai_depasse')
      outcome = issue === 'pass' ? 'pass' : 'fail';
    else if (arret) outcome = 'fail';
    else if (issue === 'pass' && (!construit || handoff?.agent.outcome === 'pass'))
      outcome = 'pass';

    const artefacts: AidPassage['artefacts'] = [];
    const rolePage = construit
      ? `${type}-handoff`
      : type === 'revue'
        ? 'review'
        : type === 'plan' || type === 'decouverte'
          ? type
          : undefined;
    const page =
      rolePage && (handoff || revue || outcome === 'pass')
        ? this.pageMemoire(etat, sujet, rolePage)
        : undefined;
    if (page && !page.closed)
      artefacts.push({ type: 'page', ref: page.slug, revision: page.revision });
    if (construit && etape.teteDepart && tete !== etape.teteDepart) {
      artefacts.push(
        { type: 'commit', ref: tete },
        { type: 'diff', ref: `${etape.teteDepart}..${tete}` },
      );
    }
    if (type === 'gate' && etat.resultatGate?.tete === tete && etape.preuve) {
      artefacts.push({ type: 'rapport_gate', ref: `${boucle.id}/gate/${tentative}` });
    }
    if (type === 'merge' && etape.preuve && 'base' in etape.preuve) {
      artefacts.push({ type: 'preuve', ref: `aid-preuve/1@${etat.shaMerge ?? tete}` });
    }

    const jeton = construit
      ? 'built-head'
      : type === 'gate' || type === 'revue'
        ? 'validated-head'
        : 'head';
    const evidence = [`${jeton}=${tete}`];
    if (codeSortie !== undefined) evidence.push(`gate=${codeSortie}`);
    if (handoff) evidence.push(`fichiers=${handoff.daemon.fichiers.length}`);

    return passageValide({
      action,
      tache: `${etat.namespace ?? 'aid'}/${sujet.slug}`,
      etape: type,
      tentative,
      outcome,
      tete,
      evidence: evidence.join(' '),
      artefacts,
      aid: {
        ...(handoff && { handoff }),
        ...(revue && { verdicts: revue.verdicts, findings: revue.findings }),
        ...(etape.route && { route: etape.route }),
        ...(issue === 'delai_depasse' && { issue }),
      },
    });
  }

  private consignerPassageEscalade(boucle: Boucle, raison: string, question?: string) {
    const { etat } = boucle;
    const passages = (etat.passagesEscalade ??= []);
    passages.push(
      passageValide({
        action: 'aid.boucle.escalader',
        tache: `${etat.namespace ?? 'aid'}/${this.sujet(boucle.sujetId).slug}`,
        etape: 'escalade',
        tentative: passages.length + 1,
        outcome: 'cannot_evaluate',
        tete: etat.tete,
        evidence: `head=${etat.tete}`,
        artefacts: [],
        aid: { issue: raison, ...(question && { question }) },
      }),
    );
    const passage = passages.at(-1)!;
    const positions = (etat.positionsPassagesEscalade ??= {});
    // Une étape suspendue rendra son passage après l’escalade, à sa clôture.
    positions[passage.id] = etat.etapes.length - (etat.etapes.at(-1)?.issue === null ? 1 : 0);
  }

  private async appliquer(
    boucle: Boucle,
    sujet: Sujet,
    evenement: EvenementBoucle,
    revue?: RevueValidee,
  ) {
    const avant = boucle.etat;
    const precedente = avant.etapes.at(-1);
    const ancienAgent = precedente?.agentId ?? undefined;
    if (
      evenement.type === 'arreter' &&
      ancienAgent &&
      precedente?.issue === null &&
      precedente.type === avant.phase
    ) {
      await this.deps.agents.arreter(ancienAgent);
    }
    const maintenant = this.maintenant();
    const { etat, actions } = transition(avant, evenement, maintenant);
    if (etat === avant) return;
    if (attendPreparation(avant) && !attendPreparation(etat))
      await this.preempterPreparation(performance.now());
    boucle.etat = etat;
    this.mesurerTransition(boucle, avant, maintenant);
    const debut = Math.max(0, avant.etapes.length - 1);
    for (const [index, etape] of etat.etapes.slice(debut).entries()) {
      if (etape.issue !== null && (avant.etapes[debut + index]?.issue ?? null) === null) {
        etape.passage = this.passageEtape(boucle, sujet, etape, revue);
      }
    }
    this.sauver(boucle);
    for (const action of actions) {
      if (evenement.type === 'arreter' && action.type === 'arreter_etape') continue;
      await this.conduire(boucle, sujet, action, ancienAgent);
    }
  }

  private async escalader(
    boucle: Boucle,
    raison: string,
    constats?: string[],
    conditions?: ConditionRefusee[],
  ) {
    const etape = boucle.etat.etapes.at(-1);
    const agentActif = etape?.issue === null ? etape.agentId : null;
    const report = etape?.fournisseurReport;
    if (
      raison === 'fournisseur_absent' &&
      etape &&
      report &&
      (!this.agentDisponible(report) ||
        (boucle.etat.fournisseursAuGo && !boucle.etat.fournisseursAuGo.includes(report)))
    )
      etape.reportAbsent = true;
    if (etape?.issue === null) {
      etape.issue = 'cannot_evaluate';
      etape.fin = this.maintenant();
      etape.teteArrivee = boucle.etat.tete;
      collecter(() => this.mesurerFin(boucle, etape, performance.now()));
      etape.passage = this.passageEtape(boucle, this.sujet(boucle.sujetId), etape);
    }
    boucle.etat.phase = 'escalade';
    boucle.etat.escalade = { raison, ...(conditions && { conditions }) };
    this.consignerPassageEscalade(boucle, raison);
    boucle.etat.constats = constats;
    collecter(() => this.actualiserChronologie(boucle, this.maintenant(), performance.now()));
    this.sauver(boucle);
    if (agentActif) await this.deps.agents.arreter(agentActif);
  }

  private async contexte(boucle: Boucle, sujet: Sujet) {
    const { etat } = boucle;
    const etape = etat.etapes.at(-1)!;
    const go = etat.go ?? etat.tete;
    const reglages = etat.reglages ?? (await lireReglagesBoucle(sujet.worktree, go));
    const pasCode = etat.planStructure?.filter((pas) => pas.type === 'code');
    const revue =
      etape.type === 'revue'
        ? {
            namespace: etat.namespace ?? 'aid',
            tete: etat.tete,
            points:
              reglages.phases.includes('acceptation') && pasCode
                ? pasCode.map(({ id }) => id)
                : (etat.tests?.points ?? []),
            fichiers: (
              await this.git(
                sujet,
                'diff',
                '--no-ext-diff',
                '--no-renames',
                '--name-only',
                '-z',
                go,
                etat.tete,
                '--',
              )
            )
              .split('\0')
              .filter(Boolean),
          }
        : undefined;
    const passage = (type: Tentative['type']) =>
      etat.etapes.findLast((tentative) => tentative.type === type)?.passage;
    const precedente = etat.etapes.at(-2);
    const passages =
      etape.type === 'dev'
        ? [
            precedente?.type === 'gate' || precedente?.type === 'triage'
              ? precedente.passage
              : passage('acceptation'),
          ]
        : etape.type === 'revue'
          ? [passage('dev'), passage('gate')]
          : etape.type === 'triage'
            ? [passage('revue')]
            : [];
    const cadrage = etape.type === 'plan' || etape.type === 'decouverte';
    return {
      depot: sujet.worktree,
      slug: sujet.slug,
      namespace: etat.namespace,
      teteDepart: etape.teteDepart ?? etat.tete,
      sessionId: etape.agentId ?? undefined,
      reglages,
      revue,
      message: {
        plan: etat.plan ?? '',
        pasCode,
        brouillon: etat.brouillonInitial,
        empreintePlan: etat.empreintePlan ?? '',
        sujet: { namespace: etat.namespace ?? 'aid', slug: sujet.slug, titre: sujet.title },
        demande: cadrage ? etat.demande : undefined,
        decouverte: etape.type === 'plan' ? etat.decouverte : undefined,
        reponsesDecouverte: etape.type === 'decouverte' ? etat.reponsesDecouverte : undefined,
        dossier: cadrage && etat.dossier ? JSON.stringify(etat.dossier) : undefined,
        commitTests: etat.tests?.commits.join(', '),
        findings: etat.findings,
        passages: passages.filter((passage) => passage !== undefined),
        rapportGate: etat.resultatGate?.journal,
        diff: revue
          ? await this.git(sujet, 'diff', '--no-ext-diff', '--no-textconv', go, etat.tete, '--')
          : undefined,
      },
      gate: {
        go,
        tete: etat.tete,
        planStructure: etat.planStructure,
        reglagesGeles: true,
        signal: this.gates.get(sujet.id)?.controle.signal,
        acceptation: etat.optionsAcceptation,
        consignerGroupe: (pid: number) => this.consignerGroupe(boucle, pid),
      },
    };
  }

  private lectures(boucle: Boucle, sujet: Sujet, garderPage = false) {
    return {
      lirePage: async (slug: string) => {
        const page = this.pageMemoire(boucle.etat, sujet, slug.split('/').at(-2)!);
        if (page && !page.closed && (garderPage || page.revision !== boucle.etat.revisionAttendue))
          return page.body;
      },
      lireMessagesCommits: async (_depot: string, depart: string) =>
        (await this.git(sujet, 'log', '-z', '--format=%B', `${depart}..HEAD`))
          .split('\0')
          .slice(0, -1),
    };
  }

  private choisirEchelon(
    etat: EtatBoucle,
    etape: Tentative,
    echelle: NonNullable<EtatBoucle['reglages']>['echelle'],
    rangMinimal: number,
    memeEchelon = false,
  ) {
    if (etape.type !== 'dev' && etape.type !== 'acceptation') return;
    const changements = (etat.changements ??= []);
    const dernierRang = memeEchelon ? Math.min(rangMinimal, echelle.length) : echelle.length;
    for (let rang = rangMinimal; rang <= dernierRang; rang++) {
      const { fournisseur, modele = null } = echelle[rang - 1]!;
      if (!this.agentDisponible(fournisseur)) {
        changements.push({ etape: etape.type, raison: 'agent_absent', rang, fournisseur });
        continue;
      }
      const precedente = etape.echelle;
      etape.echelle = { rang, fournisseur, modele };
      if (rang !== (precedente?.rang ?? 1)) {
        etape.echecsFond = 0;
        changements.push({ etape: etape.type, raison: 'echelle', ...etape.echelle });
      }
      return etape.echelle;
    }
  }

  private reportQuota(etat: EtatBoucle, etape: Tentative) {
    const genre = etape.acteur?.genre === 'claude' ? 'claude' : 'codex';
    const autre = genre === 'claude' ? 'codex' : 'claude';
    if (etat.fournisseursAuGo?.some((fournisseur) => !this.agentDisponible(fournisseur)))
      return 'fournisseur_absent';
    if (
      !this.agentDisponible(autre) ||
      (etat.fournisseursAuGo && !etat.fournisseursAuGo.includes(autre)) ||
      etat.changements?.some(
        ({ etape: type, raison }) => type === etape.type && raison === 'quota',
      ) ||
      etape.type === 'revue'
    )
      return 'quota';
    return autre;
  }

  private dernierDev(etat: EtatBoucle) {
    return etat.etapes.findLast(({ type, acteur }) => type === 'dev' && acteur);
  }

  private choisirRevue(etat: EtatBoucle, prefere: GenreAgent) {
    const dernierDev = this.dernierDev(etat);
    const autre: GenreAgent = prefere === 'claude' ? 'codex' : 'claude';
    const disponibles = [prefere, autre].filter((genre) => this.agentDisponible(genre));
    const independant = disponibles.find((genre) => genre !== dernierDev?.acteur?.genre);
    const devReporte = etat.changements?.some(
      ({ etape, raison }) => etape === 'dev' && raison === 'quota',
    );
    const uniqueAuGo = (etat.fournisseursAuGo ?? disponibles).length === 1;
    const fournisseur = independant ?? (uniqueAuGo && !devReporte ? disponibles[0] : undefined);
    etat.revueFournisseurUnique = !!fournisseur && !independant;
    const precedente = etat.etapes.findLast(({ type, acteur }) => type === 'revue' && acteur);
    if (independant && independant !== (precedente?.acteur?.genre ?? prefere)) {
      (etat.changements ??= []).push({
        etape: 'revue',
        raison: 'revue_independante',
        fournisseur: independant,
      });
    }
    return fournisseur;
  }

  private async conduire(
    boucle: Boucle,
    sujet: Sujet,
    action: Parameters<typeof executer>[0],
    ancienAgent?: string,
  ) {
    if (this.fermeture && action.type !== 'arreter_etape') return;
    try {
      if (action.type === 'arreter_etape') {
        if (ancienAgent) await this.deps.agents.arreter(ancienAgent);
        return;
      }
      if (action.type === 'escalader') {
        if (action.raison === 'ambiguity' && ancienAgent)
          await this.deps.agents.arreter(ancienAgent);
        await this.escalader(boucle, action.raison, action.constats, action.conditions);
        return;
      }
      if (action.type === 'lancer_gate') {
        this.gates.set(sujet.id, { controle: new AbortController() });
      }
      const contexte = await this.contexte(boucle, sujet);
      const etape = boucle.etat.etapes.at(-1)!;
      let fournisseur: GenreAgent | undefined;
      if (action.type === 'lancer_etape' || action.type === 'lancer_gate') {
        const type = action.type === 'lancer_gate' ? 'gate' : action.etape;
        etape.echeance =
          etape.debut + contexte.reglages.delais[type === 'decouverte' ? 'plan' : type] * 60_000;
        if (action.type === 'lancer_etape') {
          if (action.etape === 'plan') boucle.etat.erreursPlan = 0;
          if (boucle.etat.fournisseursAuGo?.some((genre) => !this.agentDisponible(genre)))
            return await this.escalader(boucle, 'fournisseur_absent');
          if (etape.fournisseurReport) {
            fournisseur = etape.fournisseurReport;
            if (
              !this.agentDisponible(fournisseur) ||
              (boucle.etat.fournisseursAuGo && !boucle.etat.fournisseursAuGo.includes(fournisseur))
            )
              return await this.escalader(boucle, 'fournisseur_absent');
          } else if (action.etape === 'dev' || action.etape === 'acceptation') {
            const choix = this.choisirEchelon(
              boucle.etat,
              etape,
              contexte.reglages.echelle ?? [
                { fournisseur: contexte.reglages.genres[action.etape] },
              ],
              action.rangMinimal ?? etape.echelle?.rang ?? boucle.etat.rangDepart ?? 1,
              action.memeEchelon,
            );
            if (!choix) {
              const raison = action.memeEchelon ? 'cannot_evaluate' : 'echelle_epuisee';
              return await this.escalader(boucle, raison);
            }
            fournisseur = choix.fournisseur;
          } else if (action.etape === 'revue') {
            fournisseur = this.choisirRevue(boucle.etat, contexte.reglages.genres.review);
            if (!fournisseur) {
              const aucun = !this.agentDisponible('claude') && !this.agentDisponible('codex');
              return await this.escalader(boucle, aucun ? 'revue_sans_fournisseur' : 'quota');
            }
          }
          const page =
            action.etape === 'dev' || action.etape === 'acceptation'
              ? `${action.etape}-handoff`
              : 'plan';
          if (action.etape !== 'revue' && action.etape !== 'decouverte')
            boucle.etat.revisionAttendue = this.pageMemoire(boucle.etat, sujet, page)?.revision;
          if (
            action.etape === 'plan' ||
            action.etape === 'acceptation' ||
            action.etape === 'decouverte'
          ) {
            const empreinte = await empreinteEnvironnement(homedir(), undefined, {
              worktree: sujet.worktree,
            });
            const constats = constatsEmpreinteHome(empreinte);
            if (constats.length) return await this.escalader(boucle, 'scope', constats);
            boucle.etat.empreinte = empreinte;
          }
        }
        this.sauver(boucle);
      }

      let controlerMetadonnees: Awaited<ReturnType<typeof preparerControleMetadonnees>> | undefined;
      await executer(action, contexte, {
        ...this.lectures(boucle, sujet),
        lancer: (options) => {
          this.debutsTentatives.set(boucle.id, performance.now());
          return this.deps.agents.lancer({
            ...options,
            ...(fournisseur && { genre: fournisseur }),
            ...(!etape.fournisseurReport &&
              etape.echelle?.modele && { modele: etape.echelle.modele }),
            sujetId: sujet.id,
            consignerGroupe: contexte.gate.consignerGroupe,
          });
        },
        ecrire: (session, texte) => {
          collecter(() => {
            const horloge = this.horloges.get(boucle.id)?.etape;
            if (horloge) horloge.dernierTourMs = tempsActif(horloge, performance.now());
          });
          return this.deps.agents.ecrire(session, texte);
        },
        arreter: (session) => this.deps.agents.arreter(session),
        consignerActeur: async (acteur) => {
          if (
            boucle.etat.etapes.some(
              (autre) => autre !== etape && autre.agentId === acteur.sessionId,
            )
          )
            throw new Error('Session déjà utilisée par une autre étape');
          etape.agentId = acteur.sessionId;
          etape.acteur = acteur;
          if (
            action.type === 'lancer_etape' &&
            action.etape === 'revue' &&
            boucle.etat.revueFournisseurUnique &&
            fournisseur
          ) {
            etape.revueFournisseurUnique = true;
            (boucle.etat.changements ??= []).push({
              etape: 'revue',
              raison: 'fournisseur_unique',
              fournisseur,
            });
          }
          if (action.type === 'lancer_etape' && etape.fournisseurReport) {
            const changements = (boucle.etat.changements ??= []);
            if (
              !changements.some(({ etape, raison }) => etape === action.etape && raison === 'quota')
            )
              changements.push({
                etape: action.etape,
                raison: 'quota',
                fournisseur: etape.fournisseurReport,
              });
          }
          this.sauver(boucle);
        },
        escalader: (raison, constats) =>
          this.escalader(
            boucle,
            action.type === 'lancer_gate' && raison === 'cannot_evaluate'
              ? 'controle_impossible'
              : raison,
            constats,
          ),
        lancerGate: this.deps.lancerGate,
        gate: {
          isolation: () => {
            const dev = boucle.etat.etapes.findLast(({ type }) => type === 'dev');
            return this.deps.isolationGate?.(sujet.id, dev?.agentId ?? boucle.id);
          },
          lireEmpreinte: async () => boucle.etat.empreinte,
          verifierMetadonnees: async () => {
            if (!controlerMetadonnees) throw new Error('relevé des métadonnées absent');
            return controlerMetadonnees();
          },
          verifierDepot: async () => {
            const changements = await controlerMetadonnees?.();
            if (changements?.length) return changements;
            const ecarts = await this.verifierDepot(boucle, sujet);
            if (!ecarts.length)
              controlerMetadonnees ??= await preparerControleMetadonnees(sujet.worktree);
            return ecarts;
          },
          consignerEmpreinte: async (empreinte) => {
            boucle.etat.empreinte = empreinte;
            this.sauver(boucle);
          },
          consignerResultat: async (resultat, alertes) => {
            boucle.etat.resultatGate = resultat;
            etape.preuve = { codeSortie: resultat.codeSortie ?? undefined };
            const dev = boucle.etat.etapes.findLast(({ type }) => type === 'dev');
            if (dev?.handoff && dev.handoff.daemon.tete === resultat.tete) {
              const resume = resultat.journal.match(/^\s*Tests[ \t]+(.*)$/m)?.[1];
              const total =
                resume?.match(/\((\d+)\)\s*$/)?.[1] ??
                resume?.match(/^(\d+)\s+(?:passed|failed)\s*$/)?.[1];
              dev.handoff.daemon.gate = {
                codeSortie: resultat.codeSortie,
                tests: total === undefined ? null : Number(total),
              };
            }
            if (boucle.etat.phase !== 'escalade')
              boucle.etat.constats = alertes.map(({ fichier, raison }) => `${fichier} : ${raison}`);
            this.sauver(boucle);
          },
        },
      });
      if (action.type === 'lancer_gate' && boucle.etat.phase === 'gate') {
        const cause = this.gates.get(sujet.id)?.cause;
        this.gates.delete(sujet.id);
        if (cause === 'arreter' || cause === 'fermer') return;
        if (await this.planChange(boucle, sujet)) return;
        if (
          cause === 'tic' ||
          (boucle.etat.resultatGate?.issue === 'cannot_evaluate' &&
            etape.echeance !== null &&
            this.maintenant() >= etape.echeance)
        ) {
          await this.appliquer(boucle, sujet, { type: 'tic' });
          return;
        }
        const tete = await this.git(sujet, 'rev-parse', 'HEAD');
        if (tete !== boucle.etat.tete) {
          await this.appliquer(boucle, sujet, { type: 'tete_modifiee', tete });
          return;
        }
        const resultat = boucle.etat.resultatGate!;
        await this.appliquer(boucle, sujet, {
          type: 'gate_termine',
          tete: resultat.tete,
          issue: resultat.issue,
          codeSortie: resultat.codeSortie,
        });
      }
    } catch (erreur) {
      if (erreur instanceof ErreurPassage) throw erreur;
      await this.escalader(boucle, 'cannot_evaluate');
    } finally {
      if (action.type === 'lancer_gate') this.gates.delete(sujet.id);
    }
  }

  private async verifierMetadonnees(boucle: Boucle, sujet: Sujet) {
    const { metadonneesGit } = boucle.etat;
    return metadonneesGit
      ? comparerEmpreintes(metadonneesGit, await empreinteMetadonnees(sujet.worktree))
      : [];
  }

  private async verifierDepot(boucle: Boucle, sujet: Sujet) {
    const changements = await this.verifierMetadonnees(boucle, sujet);
    const { go, empreinteGo } = boucle.etat;
    if (changements.length || !go || !empreinteGo) return changements;
    return comparerEmpreintes(
      empreinteGo,
      await empreinteDepot(sujet.worktree, go, boucle.etat.planStructure),
    );
  }

  private async planChange(boucle: Boucle, sujet: Sujet) {
    if (!boucle.etat.go || !boucle.etat.empreintePlan) return false;
    const empreinte = empreintePlan(this.pageMemoire(boucle.etat, sujet, 'plan'));
    if (empreinte === boucle.etat.empreintePlan) return false;
    boucle.etat.phase = boucle.etat.phaseSuspendue ?? boucle.etat.phase;
    delete boucle.etat.phaseSuspendue;
    delete boucle.etat.escalade;
    await this.appliquer(boucle, sujet, { type: 'plan_modifie', empreinte });
    return true;
  }

  private sujetsActifs(): string[] {
    return (
      this.deps.db
        .prepare(
          "SELECT sujet_id FROM boucles WHERE phase NOT IN ('arretee', 'livraison_prete', 'mergee') OR (phase = 'livraison_prete' AND json_extract(donnees, '$.livraison') = 'preuves')",
        )
        .all() as { sujet_id: string }[]
    ).map(({ sujet_id }) => sujet_id);
  }

  async traiterEvenementAgent(
    sessionId: string,
    evenement: EvenementAgent,
    reponse?: { texteFinal: string | null | undefined },
  ) {
    if (this.fermeture) return;
    if (this.preparation?.agentId === sessionId) {
      if (evenement.type === 'quota' && evenement.statut === 'allowed') return;
      if (evenement.type === 'session' || evenement.type === 'quota_compte') return;
      await this.avecVerrou(verrouPreparation, async () => {
        const tentative = this.preparation;
        if (tentative?.agentId !== sessionId) return;
        if (evenement.type === 'quota') {
          tentative.mesures = ajouterQuota(tentative.mesures, evenement);
          if (evenement.statut === 'rejected' || tentative.genre === 'claude')
            await this.terminerPreparation(undefined, 'quota_depasse');
        } else if (evenement.type === 'turn_end') {
          tentative.mesures = ajouterTour(
            tentative.mesures,
            evenement,
            Math.max(0, this.maintenant() - tentative.debut),
          );
          const refus = this.refusTentative(tentative);
          const texte = reponse ? reponse.texteFinal : evenement.texteFinal;
          await this.terminerPreparation(undefined, refus, !refus && texte?.trim() ? texte : null);
        } else {
          const raison =
            evenement.type === 'exit' && evenement.message?.startsWith('bwrap:')
              ? 'erreur_lancement'
              : null;
          if (raison) console.error('Préparation : erreur_lancement');
          await this.terminerPreparation(undefined, raison);
        }
      });
      return;
    }
    const sortieRecue = evenement.type === 'exit' ? performance.now() : undefined;
    const reception =
      evenement.type === 'turn_end' ? collecter(() => performance.now()) : undefined;
    const ligne = this.deps.db
      .prepare(
        `SELECT b.sujet_id FROM boucles b JOIN boucle_etapes e ON e.boucle_id = b.id
      WHERE json_extract(e.donnees, '$.agentId') = ? AND json_extract(e.donnees, '$.issue') IS NULL`,
      )
      .get(sessionId) as { sujet_id: string } | undefined;
    if (!ligne) return;
    await this.avecVerrou(ligne.sujet_id, async () => {
      const boucle = this.chercher(ligne.sujet_id);
      const etape = boucle?.etat.etapes.at(-1);
      if (!boucle || etape?.agentId !== sessionId || etape.issue !== null) return;
      if (evenement.type === 'quota_compte') {
        if (
          etape.acteur?.genre === 'codex' &&
          Number.isFinite(evenement.usedPercent) &&
          evenement.usedPercent >= 0
        ) {
          etape.quotaCompteEpuise = evenement.usedPercent >= 100;
          this.sauver(boucle);
        }
        return;
      }
      if (evenement.type === 'quota') {
        if (evenement.statut === 'allowed') {
          const fenetre = evenement.kind;
          if (etape.acteur?.genre === 'claude' && estFenetreQuotaClaude(fenetre)) {
            const refusees = etape.fenetresQuotaRefusees;
            if (refusees?.includes(fenetre)) {
              etape.fenetresQuotaRefusees = refusees.filter((refusee) => refusee !== fenetre);
              this.sauver(boucle);
            }
          }
          return;
        }
        if (
          evenement.statut === 'rejected' &&
          (etape.acteur?.genre === 'claude' ||
            (etape.acteur?.genre === 'codex' && evenement.kind === 'usageLimitExceeded'))
        ) {
          if (etape.acteur?.genre === 'claude') {
            const fenetre = estFenetreQuotaClaude(evenement.kind) ? evenement.kind : null;
            const refusees = (etape.fenetresQuotaRefusees ??= []);
            if (!refusees.includes(fenetre)) refusees.push(fenetre);
          } else {
            etape.quotaRefuse = true;
          }
          this.sauver(boucle);
        }
        this.mesurerEvenement(boucle, etape, evenement);
        return;
      }
      if (evenement.type === 'turn_end') {
        if (evenement.ok === true) {
          etape.tourReussi = true;
          delete etape.quotaRefuse;
          delete etape.fenetresQuotaRefusees;
          this.sauver(boucle);
        }
        this.mesurerEvenement(boucle, etape, evenement, reception);
      }
      const quotaEpuise =
        etape.quotaRefuse || etape.quotaCompteEpuise || !!etape.fenetresQuotaRefusees?.length;
      const sujet = this.sujet(boucle.sujetId);
      try {
        if (await this.planChange(boucle, sujet)) return;
        if (evenement.type === 'session') {
          if (
            boucle.etat.etapes.some(
              (autre) => autre !== etape && autre.acteur?.sessionId === evenement.sessionId,
            )
          ) {
            await this.escalader(boucle, 'cannot_evaluate');
            return;
          }
          if (etape.acteur) {
            etape.acteur.sessionId = evenement.sessionId;
            if (evenement.modele) etape.acteur.modele = evenement.modele;
            etape.modeleServi = evenement.modele;
          }
          this.sauver(boucle);
        } else if (
          evenement.type === 'exit' ||
          (evenement.type === 'turn_end' && evenement.ok === false && quotaEpuise)
        ) {
          const reportQuota = quotaEpuise ? this.reportQuota(boucle.etat, etape) : undefined;
          const debut = this.debutsTentatives.get(boucle.id);
          const sortieTardive =
            debut !== undefined &&
            sortieRecue !== undefined &&
            sortieRecue - debut > SEUIL_SORTIE_PRECOCE_MS;
          if (!reportQuota) await this.deps.agents.arreter(sessionId);
          if (boucle.etat.phaseSuspendue) {
            boucle.etat.phase = boucle.etat.phaseSuspendue;
            delete boucle.etat.phaseSuspendue;
            delete boucle.etat.escalade;
          }
          await this.appliquer(boucle, sujet, {
            ...evenement,
            type: 'sortie_agent',
            reportQuota,
            sortieTardive,
          });
        } else if (evenement.type === 'needs_input') {
          if (etape.type === 'decouverte') {
            await this.escalader(boucle, 'decouverte_invalide', [
              'Les questions doivent figurer dans le bloc aid-decouverte de la réponse finale.',
            ]);
            return;
          }
          if (boucle.etat.phase === 'escalade') return;
          boucle.etat.phaseSuspendue = boucle.etat.phase;
          boucle.etat.phase = 'escalade';
          boucle.etat.escalade = { raison: 'needs_input', question: evenement.question };
          this.consignerPassageEscalade(boucle, 'needs_input', evenement.question);
          delete boucle.etat.constats;
          collecter(() => {
            const monotone = performance.now();
            const horloge = this.horloges.get(boucle.id)?.etape;
            if (horloge) {
              horloge.actifMs = tempsActif(horloge, monotone);
              delete horloge.depuis;
            }
            this.actualiserChronologie(boucle, this.maintenant(), monotone);
          });
          this.sauver(boucle);
        } else if (boucle.etat.phase !== 'escalade') {
          if (
            etape.type === 'plan' &&
            boucle.etat.formatPlan === FORMAT_PLAN &&
            evenement.ok === false
          )
            return this.appliquer(boucle, sujet, { type: 'artefact_manquant' });
          await this.terminer(
            boucle,
            sujet,
            etape,
            reponse ? reponse.texteFinal : evenement.texteFinal,
          );
        }
      } catch (erreur) {
        if (erreur instanceof ErreurPassage) throw erreur;
        await this.escalader(boucle, 'cannot_evaluate');
      }
    });
  }

  private async enregistrerReponse(
    boucle: Boucle,
    sujet: Sujet,
    type: 'plan' | 'revue' | 'decouverte',
    texte: string,
  ) {
    const role = type === 'revue' ? 'review' : type;
    const precedente = this.pageMemoire(boucle.etat, sujet, role);
    return this.deps.memory.put(
      `${boucle.etat.namespace ?? 'aid'}/${role}/${sujet.slug}`,
      texte,
      precedente ? { kind: 'replace', expectedRevision: precedente.revision } : { kind: 'create' },
      { author: role, topicId: sujet.id },
    );
  }

  private async verifierPageDecouverte(
    etat: EtatService,
    sujet: Sujet,
    tete: string,
    texte: string,
  ) {
    const index = etat.dossier?.sources.index.etat === 'pret' ? this.deps.index : undefined;
    const resultat =
      Buffer.byteLength(texte) > TAILLE_MAX_REPONSE_BOUCLE
        ? { problemes: ['Page de découverte trop longue.'] }
        : await verifierDecouverte(
            texte,
            {
              chemin: async (ref) => {
                const entrees = await this.git(
                  sujet,
                  '--literal-pathspecs',
                  'ls-tree',
                  '-z',
                  '--full-tree',
                  tete,
                  '--',
                  ref,
                );
                return entrees
                  .split('\0')
                  .some((entree) => entree.slice(entree.indexOf('\t') + 1) === ref);
              },
              page: (ref) => {
                const page = this.deps.memory.get(ref);
                if (!page || page.closed) return 'absente';
                return page.frontmatter.statut === 'candidat' ? 'candidate' : 'presente';
              },
              symbole: async (ref) =>
                !index ||
                (await index.symbols(sujet.worktree, ref)).some(({ name }) => name === ref),
            },
            this.deps.hotesPrives,
          );
    return resultat;
  }

  private gelerDecouverte(etat: EtatService, tete: string, texte: string) {
    etat.decouverte = texte;
    etat.empreinteDecouverte = createHash('sha256').update(texte).digest('hex');
    etat.teteDecouverte = tete;
  }

  private async terminerDecouverte(boucle: Boucle, sujet: Sujet, etape: Tentative, texte: string) {
    const { etat } = boucle;
    const tete = etape.teteDepart ?? etat.tete;
    const resultat = await this.verifierPageDecouverte(etat, sujet, tete, texte);
    const changements = await this.verifierDepot(boucle, sujet);
    if ((await this.git(sujet, 'rev-parse', 'HEAD')) !== tete)
      changements.push('La tête a changé pendant la découverte');
    if (changements.length) return this.escalader(boucle, 'scope', changements);
    if (resultat.problemes) {
      etat.erreursDecouverte = (etat.erreursDecouverte ?? 0) + 1;
      if (etat.erreursDecouverte >= 3 || !etape.agentId)
        return this.escalader(boucle, 'decouverte_invalide', resultat.problemes);
      this.sauver(boucle);
      await this.deps.agents.ecrire(
        etape.agentId,
        ['Ta page de découverte est refusée :', ...resultat.problemes].join('\n'),
      );
      return;
    }
    await this.enregistrerReponse(boucle, sujet, 'decouverte', texte);
    etat.decouverte = texte;
    if (resultat.questions.length) {
      const raison =
        (etat.reponsesDecouverte?.length ?? 0) >= 3
          ? 'decouverte_sans_issue'
          : 'questions_decouverte';
      return this.escalader(boucle, raison, resultat.questions);
    }
    if (etape.agentId) await this.deps.agents.arreter(etape.agentId);
    if (etat.reglages?.arretDecouverte !== false) {
      await this.appliquer(boucle, sujet, { type: 'decouverte_a_valider' });
      return;
    }
    this.gelerDecouverte(etat, tete, texte);
    await this.appliquer(boucle, sujet, { type: 'decouverte_terminee' });
  }

  private async verifierPagePlan(sujet: Sujet, tete: string, texte: string): Promise<ResultatPlan> {
    return Buffer.byteLength(texte) > TAILLE_MAX_REPONSE_BOUCLE
      ? { problemes: ['Page de plan trop longue.'] }
      : verifierPlan(texte, sujet.worktree, tete, this.deps.hotesPrives);
  }

  private async terminerPlanStructure(
    boucle: Boucle,
    sujet: Sujet,
    etape: Tentative,
    texteFinal?: string | null,
  ) {
    const { etat } = boucle;
    const tete = await this.git(sujet, 'rev-parse', 'HEAD');
    const changements = await this.verifierDepot(boucle, sujet);
    if (tete !== (etape.teteDepart ?? etat.tete))
      changements.push('La tête a changé pendant le plan');
    if (etat.empreinte)
      changements.push(
        ...comparerEmpreintes(
          etat.empreinte,
          await empreinteEnvironnement(homedir(), undefined, { worktree: sujet.worktree }),
        ),
      );
    if (changements.length) return this.escalader(boucle, 'scope', changements);
    if (texteFinal === null || Buffer.byteLength(texteFinal ?? '') > TAILLE_MAX_REPONSE_BOUCLE)
      return this.appliquer(boucle, sujet, { type: 'artefact_manquant' });

    const precedente = this.pageMemoire(etat, sujet, 'plan');
    if (texteFinal === undefined && (!precedente?.body.trim() || precedente.closed))
      return this.appliquer(boucle, sujet, { type: 'artefact_manquant' });
    const texte = texteFinal?.trim()
      ? texteFinal
      : texteFinal === undefined && !precedente?.closed
        ? (precedente?.body ?? '')
        : '';
    let resultat: ResultatPlan;
    try {
      resultat = await this.verifierPagePlan(sujet, tete, texte);
    } catch (erreur) {
      if (!(erreur instanceof ManifesteGelInvalide)) throw erreur;
      return this.escalader(boucle, 'manifeste_invalide', [erreur.message]);
    }
    if (resultat.problemes) {
      consignerRefusPlan(etat, resultat.problemes, this.deps.hotesPrives);
      etat.erreursPlan = (etat.erreursPlan ?? 0) + 1;
      if (etat.erreursPlan >= 3 || !etape.agentId)
        return this.escalader(boucle, 'plan_infaisable', resultat.problemes);
      this.sauver(boucle);
      await this.deps.agents.ecrire(
        etape.agentId,
        ['Ton plan est refusé :', ...resultat.problemes].join('\n'),
      );
      return;
    }
    if (etape.agentId) await this.deps.agents.arreter(etape.agentId);
    const sale = await this.fichiersNonPropres(sujet);
    if (sale.length) return this.escalader(boucle, 'scope', sale);
    if (texteFinal?.trim()) await this.enregistrerReponse(boucle, sujet, 'plan', texte);
    etat.plan = texte;
    etat.planStructure = resultat.pas;
    etat.dossiersCrees = resultat.dossiersCrees;
    await this.appliquer(boucle, sujet, {
      type: 'plan_termine',
      empreinte: empreintePlan(this.pageMemoire(etat, sujet, 'plan')),
    });
  }

  private async terminer(
    boucle: Boucle,
    sujet: Sujet,
    etape: EtatBoucle['etapes'][number],
    texteFinal?: string | null,
  ) {
    if (etape.type === 'decouverte')
      return this.terminerDecouverte(boucle, sujet, etape, texteFinal ?? '');
    if (etape.type === 'plan' && boucle.etat.formatPlan === FORMAT_PLAN)
      return this.terminerPlanStructure(boucle, sujet, etape, texteFinal);
    const lectureSeule = etape.type === 'plan' || etape.type === 'revue';
    const refus =
      lectureSeule &&
      (texteFinal === null || Buffer.byteLength(texteFinal ?? '') > TAILLE_MAX_REPONSE_BOUCLE);
    if (etape.type === 'revue' && (refus || !texteFinal?.trim())) {
      await this.appliquer(boucle, sujet, { type: 'artefact_manquant' });
      return;
    }
    const contexte = await this.contexte(boucle, sujet);
    const revue = contexte.revue && texteFinal ? lireRevue(texteFinal, contexte.revue) : undefined;
    const garderPage = etape.type === 'plan' && !refus && !texteFinal?.trim();
    if (etape.type === 'plan' && !refus && texteFinal?.trim())
      await this.enregistrerReponse(boucle, sujet, 'plan', texteFinal);
    const lectures = this.lectures(boucle, sujet, garderPage);
    const handoff =
      etape.type === 'dev' || etape.type === 'acceptation'
        ? await lireHandoffEtape(etape.type, contexte.slug, lectures)
        : null;
    let artefact =
      etape.type === 'revue'
        ? revue?.ok === true
        : !refus && (await artefactPresent(etape.type, contexte, lectures, handoff));
    const pasCode = contexte.message.pasCode;
    const constats = [];
    const pasSansTest: string[] = [];
    if (etape.type === 'acceptation' && handoff?.outcome === 'pass' && pasCode) {
      const { base, chemins } = contexte.gate.acceptation!;
      const { points } = await verifierAcceptation({
        depot: sujet.worktree,
        base,
        chemins,
        lireGit: gitBoucle,
      });
      const fichiersHead = await lireFichiersArbre(sujet.worktree, 'HEAD', gitBoucle);
      const attendus = new Set(pasCode.map(({ id }) => id));
      const marques = new Map(Object.entries(points));
      const prefixes = chemins.map((chemin) => chemin.replace(/\/+$/, '') + '/');
      const manquants = [...attendus].filter((id) => !marques.has(id));
      const inconnus = [...marques.keys()].filter((id) => !attendus.has(id));
      if (manquants.length) {
        pasSansTest.push(...manquants);
        constats.push(`Points manquants : ${manquants.join(', ')}`);
      }
      for (const id of attendus) {
        const point = marques.get(id);
        if (
          point &&
          !point.fichiers.some(
            (fichier) =>
              fichiersHead.has(fichier) && prefixes.some((prefixe) => fichier.startsWith(prefixe)),
          )
        ) {
          pasSansTest.push(id);
          constats.push(`Point ${id} sans fichier de test`);
        }
      }
      if (inconnus.length) constats.push(`Points inconnus : ${JSON.stringify(inconnus)}`);
    }
    if (artefact && !constats.length && etape.agentId)
      await this.deps.agents.arreter(etape.agentId);
    if (await this.planChange(boucle, sujet)) return;
    const tete = await this.git(sujet, 'rev-parse', 'HEAD');
    if (handoff?.outcome === 'pass' && tete === contexte.teteDepart) artefact = false;
    const { go, empreinte, tests } = boucle.etat;
    const changementsDepot = await this.verifierDepot(boucle, sujet);
    if (changementsDepot.length) {
      await this.escalader(boucle, 'scope', changementsDepot);
      return;
    }
    let refusDev;
    if (etape.type === 'dev') {
      try {
        refusDev = await verifierBarrieres({
          depot: sujet.worktree,
          base: tests?.tete ?? contexte.teteDepart,
          tete,
          fichiers: tests?.fichiers ?? [],
          chemins: tests ? (contexte.gate.acceptation?.chemins ?? []) : [],
          lireGit: gitBoucle,
        });
      } catch {
        await this.appliquer(boucle, sujet, { type: 'controle_impossible', tete });
        return;
      }
    }
    // Le relevé d’entrée du gate couvre aussi la sortie d’un dev qui lui passe la main.
    const versGate = etape.type === 'dev' && artefact && handoff?.outcome === 'pass' && !refusDev;
    if (!versGate) {
      const changements = empreinte
        ? comparerEmpreintes(
            empreinte,
            await empreinteEnvironnement(homedir(), undefined, { worktree: sujet.worktree }),
          )
        : [];
      const interdits = await entreesGelees(
        sujet.worktree,
        go ?? contexte.teteDepart,
        tete,
        boucle.etat.planStructure,
      );
      if (changements.length || interdits.length) {
        await this.escalader(boucle, 'scope', [
          ...changements,
          ...interdits.map(({ fichier, raison }) => `${fichier} : ${raison}`),
        ]);
        return;
      }
    }
    if (etape.type === 'revue' && tete !== boucle.etat.tete) {
      await this.appliquer(boucle, sujet, { type: 'tete_modifiee', tete });
      return;
    }
    if (refusDev) {
      await this.appliquer(boucle, sujet, { type: 'tests_modifies', tete, refus: refusDev });
      return;
    }
    if (artefact || constats.length) {
      const sale = await this.fichiersNonPropres(sujet);
      if (sale.length) {
        await this.escalader(boucle, 'scope', sale);
        return;
      }
    }
    if (constats.length) {
      if (pasSansTest.length)
        boucle.etat.acceptationIncomplete = [
          ...new Set([...(boucle.etat.acceptationIncomplete ?? []), ...pasSansTest]),
        ];
      await this.appliquer(boucle, sujet, { type: 'acceptation_incomplete', constats });
      return;
    }
    if (!artefact && !etape.relance) {
      await this.appliquer(boucle, sujet, { type: 'artefact_manquant' });
      return;
    }
    if (handoff && etape.acteur) {
      const fichiers = (
        await gitBoucle(sujet.worktree, [
          'diff',
          '--name-status',
          '--no-renames',
          '--no-ext-diff',
          contexte.teteDepart,
          tete,
          '--',
        ])
      )
        .split('\n')
        .filter(Boolean);
      const { genre, modele } = etape.acteur;
      etape.handoff = {
        agent: handoff,
        daemon: {
          tete,
          fichiers,
          dureeMs: null,
          agent: { genre, modele, echelon: etape.echelle ?? null },
        },
      };
      if (etape.type === 'acceptation') {
        const marques = await this.git(
          sujet,
          'log',
          '--format=%H%x00%(trailers:key=Acceptation,valueonly)%x00',
          `${contexte.teteDepart}..${tete}`,
        );
        const champs = marques.split('\0');
        const commits: string[] = [];
        for (let i = 0; i + 1 < champs.length; i += 2) {
          if (champs[i + 1]?.trim()) commits.push(champs[i]!.trim());
        }
        etape.handoff.daemon.commitsAcceptation = commits;
      }
    }
    if (!artefact) {
      await this.appliquer(boucle, sujet, { type: 'artefact_manquant' });
      return;
    }
    if (handoff?.outcome === 'fail' && (etape.type === 'dev' || etape.type === 'acceptation')) {
      await this.appliquer(boucle, sujet, {
        type: 'etape_terminee',
        etape: etape.type,
        tete,
        issue: 'fail',
      });
      if (etape.type === 'dev') {
        await this.appliquer(boucle, sujet, {
          type: 'triage_termine',
          categories: [handoff.arret.categorie],
        });
      }
      return;
    }
    switch (etape.type) {
      case 'plan': {
        const page = this.pageMemoire(boucle.etat, sujet, 'plan');
        boucle.etat.plan = page?.body;
        if (boucle.etat.livraison === 'preuves') {
          const perimetre = lirePerimetre(page && !page.closed ? page.body : '');
          if (!perimetre.ok) {
            await this.escalader(boucle, perimetre.raison);
            return;
          }
        }
        await this.appliquer(boucle, sujet, {
          type: 'plan_termine',
          empreinte: empreintePlan(page),
        });
        break;
      }
      case 'acceptation': {
        const options = contexte.gate.acceptation!;
        const rapport = await verifierAcceptation({
          depot: sujet.worktree,
          base: options.base,
          chemins: options.chemins,
          lireGit: gitBoucle,
        });
        if (!rapport.ok || !Object.keys(rapport.points).length) {
          await this.escalader(boucle, 'scope');
          return;
        }
        boucle.etat.tests = {
          tete,
          commits: [...new Set(Object.values(rapport.points).flatMap(({ commits }) => commits))],
          points: Object.keys(rapport.points),
          fichiers: [...new Set(Object.values(rapport.points).flatMap(({ fichiers }) => fichiers))],
        };
        await this.appliquer(boucle, sujet, { type: 'etape_terminee', etape: etape.type, tete });
        break;
      }
      case 'dev':
        await this.appliquer(boucle, sujet, { type: 'etape_terminee', etape: etape.type, tete });
        break;
      case 'revue': {
        if (!revue?.ok || !texteFinal) return;
        await this.enregistrerReponse(boucle, sujet, 'revue', texteFinal);
        const issue = [
          ...Object.values(revue.verdicts.fichiers),
          ...Object.values(revue.verdicts.points),
        ].includes('fail')
          ? 'fail'
          : 'pass';
        etape.verdictsMerge = [
          ...Object.values(revue.verdicts.fichiers),
          ...Object.values(revue.verdicts.points),
        ];
        boucle.etat.findings = JSON.stringify(revue.findings);
        await this.appliquer(boucle, sujet, { type: 'revue_terminee', tete, issue }, revue);
        await this.appliquer(boucle, sujet, {
          type: 'triage_termine',
          categories: revue.categories,
        });
        break;
      }
    }
  }

  private async piloterMerge(boucle: Boucle, sujet: Sujet) {
    const { etat } = boucle;
    const maintenant = this.maintenant();
    const { worktree: depot, branch, base } = sujet;
    const publier = (type: 'topic.pr' | 'topic.state', data: Record<string, unknown>) => {
      const { workspace_id } = this.deps.db
        .prepare('SELECT workspace_id FROM topics WHERE id = ?')
        .get(sujet.id) as { workspace_id: string };
      this.deps.evenements?.append({
        source: 'daemon',
        type,
        workspaceId: workspace_id,
        topicId: sujet.id,
        data,
      });
    };
    const { tete, go, optionsAcceptation } = etat;
    const lire = async <T>(fn: () => Promise<T>) => fn().catch(() => null);
    let nomErreur = 'github';
    try {
      // D77.6-f, D77.6-l : le mode est résolu une fois, avant merge_demarre qui le porte.
      let modeDemarre: ModeCi | undefined;
      if (etat.phase === 'livraison_prete' && this.deps.modeCi) {
        const depotGitHub = await depotGitHubLocal(depot);
        // D77.6-m : identité du dépôt illisible, le merge ne démarre pas ; le tic suivant relit.
        if (depotGitHub === 'erreur') return;
        modeDemarre = this.deps.modeCi(depotGitHub);
      }
      if (etat.phase === 'livraison_prete')
        await this.appliquer(boucle, sujet, {
          type: 'merge_demarre',
          ...(modeDemarre && { modeCi: modeDemarre }),
        });
      const avancer = async (sousEtat: NonNullable<Tentative['sousEtat']>) =>
        this.appliquer(boucle, sujet, { type: 'merge_avance', sousEtat });
      let etape = boucle.etat.etapes.at(-1)!;
      if (!this.deps.porte || !shaValide(go) || !shaValide(tete))
        throw new Error('Mode ou porte de merge indisponible');
      const reglages = await lireReglagesBoucle(depot, go);
      if (reglages.livraison !== 'preuves') throw new Error('Mode ou porte de merge indisponible');
      if (etape.sousEtat === 'pousser' || etape.sousEtat === 'pr') {
        nomErreur = 'controles';
        if (
          !etat.metadonneesGit ||
          !etat.empreinteGo ||
          (await this.verifierDepot(boucle, sujet)).length
        )
          throw new Error('Métadonnées Git ou entrées gelées modifiées');
      }
      if (etape.sousEtat === 'pousser') {
        nomErreur = 'tetes';
        if (
          (await this.git(sujet, 'rev-parse', 'HEAD')) !== tete ||
          (await this.git(sujet, 'rev-parse', '--verify', `refs/heads/${branch}`)) !== tete ||
          (await this.git(sujet, 'status', '--porcelain', '--untracked-files=all'))
        )
          throw new Error('Tête locale modifiée ou worktree sale');
        await pousserTete(depot, branch, tete);
        await avancer('pr');
        etape = boucle.etat.etapes.at(-1)!;
      }
      nomErreur = 'github';
      if (etape.sousEtat === 'pr') {
        if (sujet.pr_number === null) {
          const distante = await lireRefDistante(depot, `refs/heads/${branch}`);
          if (distante !== tete) {
            nomErreur = 'tetes';
            throw new Error('Tête distante modifiée avant ouverture de la PR');
          }
          const { numero, url } = await ouvrirPr(depot, branch, base, etat.plan ?? '');
          sujet.pr_number = numero;
          if (this.deps.evenements) publier('topic.pr', { prNumber: numero, prUrl: url });
          else
            this.deps.db
              .prepare('UPDATE topics SET pr_number = ?, pr_url = ? WHERE id = ?')
              .run(numero, url ?? null, sujet.id);
        }
        await avancer('ci');
        etape = boucle.etat.etapes.at(-1)!;
      }
      const pr = sujet.pr_number;
      if (!pr) throw new Error('PR du sujet absente');
      // D77.6-al : la marque d'AID pour la tentative courante.
      const marqueCourante = () =>
        boucle.etat.mergeLance?.tete === tete &&
        boucle.etat.mergeLance.tentative === etape.tentative;
      const fermer = async () => {
        const vps = etape.modeCi?.ci === 'vps';
        const lecture = gh(depot, 'pr', 'view', String(pr), '--json', 'state,mergeCommit').then(
          (sortie) => JSON.parse(sortie) as { state: string; mergeCommit?: { oid?: string } },
        );
        // D77.6-ak : en mode vps, quatre issues. MERGED avec un SHA valide ; OPEN ou CLOSED, qui
        // effacent la marque (D77.6-al) ; sinon (échec, JSON incomplet, état nul, MERGED sans SHA
        // valide), l'issue est inconnue (`null`) et la marque est gardée.
        const vue = vps ? await lecture.catch(() => null) : await lecture;
        if (vps && (vue?.state === 'OPEN' || vue?.state === 'CLOSED')) {
          delete boucle.etat.mergeLance;
          return false;
        }
        if (vps && (vue?.state !== 'MERGED' || !shaValide(vue.mergeCommit?.oid))) return null;
        const sha = vue!.mergeCommit?.oid;
        const preuve = etape.preuve;
        if (vue!.state !== 'MERGED' || !preuve || !('base' in preuve)) return false;
        // D77.6-ad : en mode vps, seul un merge que la marque d'AID prouve est le sien.
        if (shaValide(sha) && vps && !marqueCourante()) boucle.etat.mergeExterne = sha;
        else if (shaValide(sha)) boucle.etat.shaMerge = sha;
        const verifierCommit =
          shaValide(sha) &&
          (await lire(async () => {
            await gitLivraison(depot, [
              'fetch',
              '--no-tags',
              '--no-write-fetch-head',
              'origin',
              sha,
            ]);
            return (
              (await this.git(sujet, 'rev-parse', sha + '^1')) === preuve.base &&
              (await this.git(sujet, 'rev-parse', sha + '^{tree}')) ===
                (await this.git(sujet, 'rev-parse', tete + '^{tree}'))
            );
          }));
        if (!verifierCommit) boucle.etat.ecart = 'base_ecart';
        // D77.6-t (b), en mode vps seulement : squash sur le main relu, ou merge du main relu
        // et de la tête. Sinon, l'arbre mergé n'a jamais été jugé.
        const horsBase =
          etape.modeCi?.ci === 'vps' &&
          (await lire(async () => {
            const entetes = (await this.git(sujet, 'cat-file', 'commit', sha!)).split('\n\n')[0]!;
            return entetes
              .split('\n')
              .filter((ligne) => ligne.startsWith('parent '))
              .map((ligne) => ligne.slice('parent '.length))
              .join(' ');
          })) !==
            (reglages.strategieMerge === 'merge' ? [preuve.base, tete] : [preuve.base]).join(' ');
        if (this.deps.evenements) publier('topic.state', { state: 'merged' });
        else this.deps.db.prepare("UPDATE topics SET state = 'merged' WHERE id = ?").run(sujet.id);
        await this.appliquer(boucle, sujet, { type: 'merge_termine' });
        if (horsBase) await this.escalader(boucle, 'merge_hors_base', [MERGE_HORS_BASE]);
        return true;
      };
      if (etape.sousEtat === 'merger' && etape.tentativeMerge) {
        const demande = this.deps.db
          .prepare(
            `
            SELECT etat, resultat, echeance FROM pda_demandes WHERE action = 'merge'
              AND json_extract(params, '$.daemon.boucleId') = ? ORDER BY rowid DESC LIMIT 1
          `,
          )
          .get(boucle.id) as
          { etat: string; resultat: string | null; echeance: number } | undefined;
        if (
          demande &&
          !demande.resultat &&
          ((demande.etat === 'ouverte' && maintenant < demande.echeance) ||
            (demande.etat === 'confirmee' && maintenant < demande.echeance + 120_000))
        )
          return;
        // D77.6-ab, D77.6-ak : merge lancé par AID et issue inconnue, le passage suivant reprend.
        const fermee = await fermer().catch((erreur: unknown) => {
          if (etape.modeCi?.ci === 'vps' && marqueCourante()) return null;
          throw erreur;
        });
        if (fermee || (fermee === null && marqueCourante())) return;
        throw new Error(etape.erreurMerge ?? 'Fusion non confirmée ou refusée');
      }
      if (etape.echeance != null && maintenant < etape.echeance && etape.sousEtat === 'attente')
        return;
      if (etape.echeance != null && maintenant >= etape.echeance && etape.sousEtat === 'ci') {
        await this.appliquer(boucle, sujet, { type: 'tic' });
        return;
      }
      if (etape.derniereCi !== undefined && maintenant - etape.derniereCi < 60_000) return;
      etape.derniereCi = maintenant;
      this.sauver(boucle);
      // D77.6-g, D77.6-i : en mode vps, le verdict est relu à chaque relecture, jamais gardé.
      const modeCi = etape.modeCi;
      const vps = modeCi?.ci === 'vps' ? modeCi : null;
      // D77.6-aq : un verdict authentifié fait avancer le maximum partagé, même refusé ensuite.
      const lectureVerdict = vps
        ? lireVerdictVps(
            depot,
            tete,
            { id: vps.id, signataires: vps.signataires, empreinteCle: vps.empreinteCle },
            (jugeLe) => memoriserVerdictLu(this.deps.db, `${vps.id}/${tete}`, jugeLe),
          )
        : null;
      const [vue, distante, shaBase, locale, statut, diff, rapport, controles] = await Promise.all([
        lire(() => lirePrMerge(depot, pr, vps !== null)),
        lire(() => lireRefDistante(depot, `refs/heads/${branch}`)),
        lire(() => lireRefDistante(depot, `refs/heads/${base}`)),
        lire(() => this.git(sujet, 'rev-parse', 'HEAD')),
        lire(() => this.git(sujet, 'status', '--porcelain', '--untracked-files=all')),
        lire(() => this.git(sujet, 'diff', '--name-status', '--no-renames', go, tete, '--')),
        optionsAcceptation
          ? lire(() =>
              verifierAcceptation({
                depot,
                base: go,
                chemins: optionsAcceptation.chemins,
                lireGit: (depot, args) =>
                  gitBoucle(
                    depot,
                    args.map((arg) => (arg === 'HEAD' ? tete : arg)),
                  ),
              }),
            )
          : null,
        lire(async () => ({
          fichiersBloquants: (await releverDiff(depot, go, tete, etat.planStructure)).entrees.map(
            ({ fichier }) => fichier,
          ),
          environnementIntact:
            !!etat.empreinte &&
            !comparerEmpreintes(
              etat.empreinte,
              await empreinteEnvironnement(homedir(), undefined, { worktree: depot }),
            ).length,
          gitIntact:
            !!etat.metadonneesGit &&
            !!etat.empreinteGo &&
            !(await this.verifierDepot(boucle, sujet)).length,
        })),
      ]);
      const repo = depotPr(vue);
      // 77.6.3a (D77.6-n) : en mode vps, ni protection classique ni sources des checks.
      const protection = repo && !vps ? await lire(() => lireProtection(depot, repo, base)) : null;
      const sources =
        repo && protection && vue?.headRefOid === tete
          ? await lire(() => lireSourcesMerge(depot, repo, base, tete, protection.checksRequis))
          : null;
      const garde = typeof vps?.garde === 'object' ? vps.garde : null;
      // D77.6-aj : en mode vps, des grafts ou un clone superficiel, vus avant tout contrôle
      // d'ascendance, rendent la protection illisible.
      const histoireAlteree =
        vps !== null &&
        (await lire(async () => {
          const dossiers = (
            await gitBoucle(depot, [
              'rev-parse',
              '--path-format=absolute',
              '--git-dir',
              '--git-common-dir',
            ])
          )
            .split('\n')
            .filter(Boolean);
          return (
            dossiers.length === 2 &&
            !dossiers.some((dossier) =>
              ['info/grafts', 'shallow'].some((fichier) => existsSync(join(dossier, fichier))),
            )
          );
        })) !== true;
      // D77.6-o : le ruleset de transition, sauf en garde aid (D77.6-p).
      const reglesBase =
        vps && !garde && repo ? await lire(() => lireReglesBase(depot, repo, base)) : null;
      // D77.6-u : les commits de main depuis le GO qu'aucune boucle d'AID n'a mergés.
      const horsAid =
        garde && shaValide(shaBase) && !histoireAlteree
          ? await lire(async () => {
              // D77.6-ac : le main lu par ls-remote, récupéré par SHA, sans ref locale.
              await gitLivraison(depot, [
                'fetch',
                '--no-tags',
                '--no-write-fetch-head',
                '--no-recurse-submodules',
                '--refmap=',
                '--no-prune',
                'origin',
                shaBase,
              ]);
              // D77.6-ar : seuls comptent les merges d'AID du même dépôt (`repo` persisté dans la
              // preuve d'une étape `merge`) et de la même base ; sans identité persistée, une
              // boucle ne compte pas.
              const nosMerges = new Set(
                repo
                  ? (
                      this.deps.db
                        .prepare(
                          `
                  SELECT json_extract(b.donnees, '$.shaMerge') AS sha
                  FROM boucles b JOIN topics t ON t.id = b.sujet_id
                  WHERE json_extract(b.donnees, '$.shaMerge') IS NOT NULL AND t.base = ?
                    AND EXISTS (
                      SELECT 1 FROM boucle_etapes e
                      WHERE e.boucle_id = b.id AND e.type = 'merge'
                        AND lower(json_extract(e.donnees, '$.preuve.repo')) = lower(?)
                    )
                `,
                        )
                        .all(base, repo) as { sha: string }[]
                    ).map(({ sha }) => sha)
                  : [],
              );
              const commits = await gitBoucle(
                depot,
                ['rev-list', '--first-parent', `${go}..${shaBase}`],
                undefined,
                undefined,
                undefined,
                ENV_ASCENDANCE,
              );
              return commits.split('\n').filter((commit) => commit && !nosMerges.has(commit));
            })
          : null;
      // Commits illisibles : une alerte, non bloquante, sans rendre la protection illisible.
      const alerteAid =
        horsAid === null ? ALERTE_COMMITS_ILLISIBLES : horsAid.length ? ALERTE_HORS_AID : null;
      if (horsAid?.length)
        console.error(`${ALERTE_HORS_AID} ${repo ?? depot} : ${horsAid.join(', ')}`);
      else if (garde && shaValide(shaBase) && !horsAid)
        console.error(`${ALERTE_COMMITS_ILLISIBLES} ${repo ?? depot}`);
      const triage = etat.etapes.findLast(({ type }) => type === 'triage');
      const verdicts = etat.etapes.findLast(({ type }) => type === 'revue')?.verdictsMerge;
      const horsPerimetre =
        diff !== null && etat.perimetre
          ? couvrirDiff(diff, etat.perimetre, optionsAcceptation?.chemins ?? [])
          : null;
      if (etat.formatPlan === FORMAT_PLAN && horsPerimetre !== null)
        etat.horsPerimetre = horsPerimetre;
      const faits: FaitsMerge = {
        tete,
        livraison:
          triage?.categories && triage.route === 'livraison'
            ? {
                phase: 'livraison_prete',
                categories: triage.categories,
                planIntact:
                  empreintePlan(this.pageMemoire(etat, sujet, 'plan')) === etat.empreintePlan,
              }
            : null,
        gate: etat.gate,
        acceptation: rapport && { ok: rapport.ok, points: Object.keys(rapport.points) },
        revue:
          etat.revue && verdicts && etat.findings
            ? { tete: etat.revue.tete, verdicts, findings: JSON.parse(etat.findings) as unknown[] }
            : null,
        fournisseurs: {
          dev: etat.etapes.findLast(({ type }) => type === 'dev')?.modeleServi ?? null,
          revue: etat.etapes.findLast(({ type }) => type === 'revue')?.modeleServi ?? null,
        },
        perimetre: horsPerimetre && { chemins: horsPerimetre, motifs: [] },
        controles,
        tetes:
          locale && distante && vue && statut !== null
            ? { locale, poussee: distante, pr: vue.headRefOid, propre: statut === '' }
            : null,
        // D77.6-as : en mode vps, aucun contrôle d'ascendance sur un clone altéré.
        // D77.6-az : en mode vps, GitHub confirme en plus ce que dit le git local.
        base:
          shaValide(shaBase) && !histoireAlteree
            ? {
                sha: shaBase,
                incluse:
                  (
                    await gitSujet(
                      depot,
                      ['merge-base', '--is-ancestor', shaBase, tete],
                      vps ? ENV_ASCENDANCE : undefined,
                    )
                  ).ok &&
                  (!vps || (await ascendanceConfirmee(depot, repo, shaBase, tete))),
              }
            : null,
        ci:
          !vps && vue && Array.isArray(vue.statusCheckRollup)
            ? {
                headRefOid: vue.headRefOid,
                mergeable: vue.mergeable,
                checks: vue.statusCheckRollup.map((check) => ({
                  status:
                    check?.status ??
                    (check?.state === 'SUCCESS' ||
                    check?.state === 'FAILURE' ||
                    check?.state === 'ERROR'
                      ? 'COMPLETED'
                      : (check?.state ?? '')),
                  conclusion:
                    check?.conclusion ||
                    (['SUCCESS', 'FAILURE', 'ERROR'].includes(check?.state ?? '')
                      ? (check?.state ?? null)
                      : null),
                })),
              }
            : null,
        sources: vps ? { source: 'vps' } : sources,
        arret: { demande: this.chercher(sujet.id)?.etat.phase !== 'merge_en_cours' },
        pr:
          vue && vue.number === pr && vue.state === 'OPEN' && vue.headRefName === branch
            ? {
                brouillon: vue.isDraft,
                base: vue.baseRefName,
                baseAttendue: base,
                fork: vue.isCrossRepository,
              }
            : null,
        protection: garde
          ? shaValide(shaBase)
            ? {
                garde: 'aid',
                jusqu_au: garde.jusqu_au,
                horsAid: horsAid ?? [],
                ...(alerteAid && { alerte: alerteAid }),
              }
            : null
          : vps
            ? reglesBase
            : protection && { strict: protection.strict },
        isolation: { active: Boolean(this.deps.isolationGate?.(sujet.id, 'boucle')) },
        maintenant,
      };
      if (histoireAlteree)
        faits.protection = { garde: garde ? 'aid' : 'ruleset', raison: HISTOIRE_ALTEREE };
      if (vps && lectureVerdict) {
        // D77.6-v : un verdict vérifié plus ancien que le dernier lu pour cette tête est un rejeu.
        const { lecture, verdictsLus } = controlerRejeu(
          this.deps.db,
          await lectureVerdict,
          `${vps.id}/${tete}`,
          boucle.etat.verdictsLus,
        );
        if (verdictsLus) boucle.etat.verdictsLus = verdictsLus;
        faits.ci = {
          source: 'vps',
          lecture: lecture.etat,
          verdict: lecture.etat === 'lu' ? lecture.verdict : null,
          // D77.6-bb : la preuve garde le commit de verdict et la clé qui l'a signé (égale à
          // l'empreinte figée, D77.6-bd).
          ...(lecture.etat === 'lu' && {
            commit: lecture.commit,
            // D77.6-bh : lu, l'empreinte figée est présente et non vide.
            empreinteCle: vps.empreinteCle,
          }),
          empreinteMain: shaValide(shaBase) ? await empreinteDeclarationMain(depot, shaBase) : null,
          ...(lecture.etat === 'illisible' && { raison: lecture.raison }),
        };
      }
      const conditions = conditionsMerge(faits, reglages.checksAttendus);
      etape.conditionsMerge = conditions;
      this.sauver(boucle);
      const refus = conditions.flatMap((condition): ConditionRefusee[] =>
        condition.vraie || condition.raison === 'attendre' ? [] : [{ ...condition, vraie: false }],
      );
      if (refus.length) {
        await this.appliquer(boucle, sujet, { type: 'merge_refuse', conditions: refus });
        return;
      }
      if (conditions.some(({ raison }) => raison === 'attendre')) {
        if (etape.sousEtat !== 'ci') await avancer('ci');
        return;
      }
      if (etape.sousEtat === 'ci') {
        await avancer('attente');
        etape = boucle.etat.etapes.at(-1)!;
        if (etape.echeance === null || etape.echeance > this.maintenant()) return;
      }
      await avancer('merger');
      etape = boucle.etat.etapes.at(-1)!;
      const patch = await gitBoucle(depot, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        `${shaBase}..${tete}`,
      ]);
      const [patchId] = (await gitBoucle(depot, ['patch-id', '--stable'], patch))
        .trim()
        .split(/\s+/);
      const acteurEffectif = (type: 'dev' | 'revue'): TraceLivraison['dev'] => {
        const { acteur } = etat.etapes.findLast((etape) => etape.type === type) ?? {};
        return acteur ? { fournisseur: acteur.genre, modele: acteur.modele } : null;
      };
      nomErreur = 'preuve';
      etape.preuve = construirePreuve(
        repo,
        tete,
        shaBase ?? '',
        patchId ?? '',
        conditions,
        go,
        etat.heureGo ?? NaN,
        faits.acceptation?.points.slice() ?? [],
        etat.resultatGate?.codeSortie ?? NaN,
        etat.interventions ?? 0,
        {
          dev: acteurEffectif('dev'),
          revue: acteurEffectif('revue'),
          revueFournisseurUnique: etat.revueFournisseurUnique ?? false,
          changements: etat.changements ?? [],
        },
      );
      etape.tentativeMerge = true;
      this.sauver(boucle);
      nomErreur = 'github';
      // D77.6-w, D77.6-ad : executerMergeDaemon persiste verdictsLus et sa marque ; la boucle en
      // mémoire les reprend avant toute sauvegarde.
      // D77.6-aw : en mode vps, elle reprend aussi l'erreur écrite sur l'étape `merge` de la même
      // tentative (D77.6-at), que `enregistrerEtapes` effacerait sinon.
      const reprendre = () => {
        const relue = depotBoucle.lire(this.deps.db, boucle.id)?.etat as EtatService | undefined;
        if (relue?.verdictsLus) boucle.etat.verdictsLus = relue.verdictsLus;
        if (relue?.mergeLance) boucle.etat.mergeLance = relue.mergeLance;
        if (etape.modeCi?.ci === 'vps') {
          const erreurMerge = relue?.etapes.find(
            ({ type, tentative }) => type === 'merge' && tentative === etape.tentative,
          )?.erreurMerge;
          if (erreurMerge !== undefined) etape.erreurMerge = erreurMerge;
        }
      };
      let demande;
      try {
        demande = await this.deps.porte.demander('merge', {
          topicId: sujet.id,
          acteur: { type: 'daemon', boucleId: boucle.id, tete },
        });
      } catch (erreur) {
        reprendre();
        // D77.6-ab : `gh pr merge` lancé puis en erreur ; AID relit la PR avant de conclure.
        if (etape.modeCi?.ci !== 'vps' || !marqueCourante()) throw erreur;
        const fermee = await fermer().catch(() => null);
        if (fermee === null) {
          // Issue inconnue : la boucle reste en merge_en_cours, le passage suivant réconcilie.
          this.sauver(boucle);
          return;
        }
        if (fermee) return;
        throw erreur;
      }
      reprendre();
      // D77.6-ak : merge réussi mais issue inconnue (mode vps), le passage suivant réconcilie.
      const fermee = 'confirmation' in demande || (await fermer());
      if (fermee === null) {
        this.sauver(boucle);
        return;
      }
      if (!fermee) {
        throw new Error('Commit produit par le merge illisible');
      }
    } catch (erreur) {
      if (erreur instanceof ErreurPassage) throw erreur;
      if (erreur instanceof AidHttpError && erreur.extra.condition === 'sources')
        nomErreur = 'sources';
      // D77.6-am : en mode vps, aucune sortie de gh ni de git n'est persistée.
      const message =
        boucle.etat.etapes.at(-1)?.modeCi?.ci === 'vps'
          ? raisonFixe(erreur)
          : erreur instanceof Error
            ? erreur.message
            : 'Merge impossible';
      const preuve = boucle.etat.etapes.at(-1)?.preuve;
      if (preuve && 'base' in preuve) {
        const distante = await lire(() => lireRefDistante(depot, `refs/heads/${base}`));
        if (distante && distante !== preuve.base) nomErreur = 'base';
      }
      const condition = { nom: nomErreur, vraie: false as const, valeur: null };
      const courante = boucle.etat.etapes.at(-1);
      if (courante) {
        courante.conditionsMerge = [
          ...(courante.conditionsMerge ?? []).filter(({ nom }) => nom !== nomErreur),
          condition,
        ];
      }
      await this.appliquer(boucle, sujet, {
        type: 'merge_refuse',
        conditions: [condition],
      });
      boucle.etat.constats = [message];
      this.sauver(boucle);
    }
  }

  private interrompreGate(sujetId: string, cause: CauseInterruptionGate) {
    const gate = this.gates.get(sujetId);
    if (gate && !gate.cause) {
      gate.cause = cause;
      gate.controle.abort();
    }
  }

  async tic() {
    if (this.fermeture) return;
    const preparationAuDebut = this.preparation;
    let repriseMerge = false;
    for (const id of this.gates.keys()) {
      const boucle = this.chercher(id);
      if (!boucle) continue;
      const etape = boucle.etat.etapes.at(-1);
      const plan = this.pageMemoire(boucle.etat, this.sujet(id), 'plan');
      if (empreintePlan(plan) !== boucle.etat.empreintePlan) {
        this.interrompreGate(id, 'plan');
      } else if (etape?.echeance != null && this.maintenant() >= etape.echeance) {
        this.interrompreGate(id, 'tic');
      }
    }
    await Promise.all(
      this.sujetsActifs()
        .filter((id) => !this.verrous.has(id))
        .map((id) =>
          this.avecVerrou(id, async () => {
            const boucle = this.chercher(id);
            if (
              boucle?.etat.livraison === 'preuves' &&
              ['livraison_prete', 'merge_en_cours'].includes(boucle.etat.phase)
            ) {
              const echeance = boucle.etat.etapes.at(-1)?.echeance;
              if (echeance != null && this.maintenant() >= echeance) {
                repriseMerge = true;
                await this.preempterPreparation(performance.now(), false);
              }
              await this.piloterMerge(boucle, this.sujet(id));
              return;
            }
            if (
              !boucle ||
              terminal(boucle.etat.phase) ||
              boucle.etat.phase === 'attente_go' ||
              boucle.etat.phase === 'attente_decouverte'
            )
              return;
            const sujet = this.sujet(id);
            if (await this.planChange(boucle, sujet)) return;
            const echeance = boucle.etat.etapes.at(-1)?.echeance;
            if (boucle.etat.phaseSuspendue && echeance != null && this.maintenant() >= echeance) {
              await this.preempterPreparation(performance.now(), false);
              boucle.etat.phase = boucle.etat.phaseSuspendue;
              delete boucle.etat.phaseSuspendue;
              delete boucle.etat.escalade;
            }
            await this.appliquer(boucle, sujet, { type: 'tic' });
          }),
        ),
    );
    // Un merge qui reprend peut ouvrir une nouvelle escalade dans le même tic.
    if (
      this.deps.planifierMemoireEnAttente &&
      this.maintenant() - this.dernierePasseMemoireEnAttente >= 15 * 60_000 &&
      !this.fermeture &&
      !repriseMerge &&
      ![...this.verrous.keys()].some((cle) => cle !== verrouPreparation) &&
      this.fenetrePreparation()
    ) {
      this.dernierePasseMemoireEnAttente = this.maintenant();
      this.deps.planifierMemoireEnAttente();
    }
    await this.ticPreparation(preparationAuDebut);
  }

  private consignerGroupe(boucle: Boucle, pid: number) {
    const heureDepart = heureDepartGroupe(pid);
    if (!heureDepart) return;
    const groupe = { pid, heureDepart };
    boucle.etat.groupes = [...(boucle.etat.groupes ?? []).filter(memeGroupe), groupe];
    this.sauver(boucle);
    return () => {
      boucle.etat.groupes = boucle.etat.groupes?.filter((entree) => entree !== groupe);
      this.sauver(boucle);
    };
  }

  private nettoyerReprise(boucle: Boucle) {
    for (const groupe of boucle.etat.groupes ?? []) {
      if (!memeGroupe(groupe)) continue;
      try {
        process.kill(-groupe.pid, 'SIGKILL');
      } catch (erreur) {
        if ((erreur as NodeJS.ErrnoException).code !== 'ESRCH') throw erreur;
      }
    }
    delete boucle.etat.groupes;
  }

  async reprendre() {
    const echecs = new Set<string>();
    for (const boucle of depotBoucle.lireAvecGroupes(this.deps.db)) {
      try {
        this.nettoyerReprise(boucle);
        this.sauver(boucle);
      } catch {
        echecs.add(boucle.id);
      }
    }
    const escalader = (boucle: Boucle) =>
      this.escalader(
        boucle,
        'cannot_evaluate',
        echecs.has(boucle.id)
          ? ['Le nettoyage des groupes de la boucle à la reprise a échoué']
          : undefined,
      );
    for (const boucle of depotBoucle.reprendre(this.deps.db, this.maintenant())) {
      const etape = boucle.etat.etapes.at(-1)!;
      etape.passage = this.passageEtape(boucle, this.sujet(boucle.sujetId), etape);
      await escalader(boucle);
    }
    for (const id of this.sujetsActifs()) {
      const boucle = this.chercher(id);
      if (!boucle?.etat.phaseSuspendue) continue;
      delete boucle.etat.phaseSuspendue;
      await escalader(boucle);
    }
  }

  fermer(): Promise<void> {
    return (this.fermeture ??= this.fermerInterne());
  }

  private async fermerInterne() {
    this.copiePreparation?.abort();
    for (const id of this.gates.keys()) this.interrompreGate(id, 'fermer');
    await Promise.allSettled(this.verrous.values());
    await this.preempterPreparation(performance.now(), false);
    await Promise.allSettled(
      this.sujetsActifs().map(async (id) => {
        const etape = this.chercher(id)?.etat.etapes.at(-1);
        if (etape?.issue === null && etape.agentId) await this.deps.agents.arreter(etape.agentId);
      }),
    );
  }
}
