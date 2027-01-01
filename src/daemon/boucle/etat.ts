import type { AidPassage } from '../../shared/aid-passage.js';
import type { AidHandoff } from '../../shared/aid-handoff.js';
import type { RefusAcceptation } from '../../shared/refus-acceptation.js';
import type { ConditionMerge } from './conditions-merge.js';
import type { ReponseDecouverte } from './decouverte.js';
import type { DossierDecouverte } from './dossier.js';
import type { lancerGate } from './gate.js';
import type { GroupeBoucle } from './groupes.js';
import type { PasPlan } from './plan-structure.js';
import type { MesuresEtape } from './mesures.js';
import type { GenreAgent, ModeLivraison, ReglagesBoucle } from './reglages.js';

const suiteMerge = {
  pousser: ['pr'],
  pr: ['ci'],
  ci: ['attente'],
  attente: ['ci', 'merger'],
  merger: ['ci'],
} as const;

type SousEtatMerge = keyof typeof suiteMerge;
export type ConditionRefusee = { nom: string; vraie: false; valeur: unknown; raison?: string };

type Etape = 'decouverte' | 'plan' | 'acceptation' | 'dev' | 'gate' | 'revue';
type EtapeAgent = Exclude<Etape, 'gate'>;
export type Issue = 'pass' | 'fail' | 'cannot_evaluate' | 'skipped' | 'delai_depasse';

export interface EchelonEffectif {
  rang: number;
  fournisseur: GenreAgent;
  modele: string | null;
}

export interface ChangementBoucle {
  etape: EtapeAgent;
  raison:
    | 'echelle'
    | 'agent_absent'
    | 'revue_independante'
    | 'quota'
    | 'fournisseur_unique'
    | 'fournisseur_absent';
  fournisseur: GenreAgent;
  rang?: number;
  modele?: string | null;
}

export interface TraceLivraison {
  revueFournisseurUnique: boolean;
  dev: { fournisseur: string; modele: string } | null;
  revue: { fournisseur: string; modele: string } | null;
  changements: ChangementBoucle[];
}

export interface PreuveMerge {
  repo: string;
  head: string;
  base: string;
  patch_id: string;
  rows: string[];
  outcomes: boolean[];
  closers: Record<string, string>;
  relationship: 'not-author';
  aid: Partial<TraceLivraison> & {
    version: 1;
    go: string;
    heure: number;
    points: number[];
    gate: { codeSortie: number; points: number };
    interventions: number;
  };
  codeSortie?: never;
  comptes?: never;
}

export interface HandoffEtape {
  agent: AidHandoff;
  daemon: {
    tete: string;
    fichiers: string[];
    dureeMs: number | null;
    agent: { genre: string; modele: string; echelon: EchelonEffectif | null };
    gate?: { codeSortie: number | null; tests: number | null };
    commitsAcceptation?: string[];
  };
}

/**
 * La source de la condition `ci` d'un dépôt (D77.6-e) : le rollup de gh ou le verdict du VPS.
 * 77.6.3a : en vps, le fichier `allowedSigners` du verdict signé (D77.6-q) et la garde de `main`
 * (D77.6-p, D77.6-u ; absente : `ruleset`).
 */
export type ModeCi =
  | { ci: 'gh' }
  | {
      ci: 'vps';
      id: string;
      signataires: string;
      garde?: 'ruleset' | { type: 'aid'; jusqu_au: string };
    };

/**
 * Le mode figé à `merge_demarre`. D77.6-bd : en vps, il porte aussi l'empreinte de la clé lue au
 * chargement de la configuration, comparée à celle du fichier à chaque vérification.
 */
export type ModeCiFige =
  Extract<ModeCi, { ci: 'gh' }> | (Extract<ModeCi, { ci: 'vps' }> & { empreinteCle?: string });

export interface Tentative {
  type: Etape | 'triage' | 'merge';
  sousEtat?: SousEtatMerge;
  tentative: number;
  agentId: string | null;
  debut: number;
  echeance: number | null;
  issue: Issue | null;
  handoff?: HandoffEtape;
  passage?: AidPassage;
  refus?: RefusAcceptation;
  fin?: number;
  relance?: boolean;
  acteur?: { genre: string; modele: string; role: string; sessionId: string };
  teteDepart?: string;
  teteArrivee?: string;
  preuve?: { codeSortie?: number; comptes?: Record<string, number> } | PreuveMerge;
  modeleServi?: string;
  echelle?: EchelonEffectif | null;
  echecsFond?: number;
  echecsEnvironnement?: number;
  quotaRefuse?: true;
  fenetresQuotaRefusees?: (string | null)[];
  quotaCompteEpuise?: boolean;
  fournisseurReport?: GenreAgent;
  reportAbsent?: true;
  tourReussi?: true;
  environnement?: 'erreur_lancement';
  revueFournisseurUnique?: true;
  verdictsMerge?: string[];
  conditionsMerge?: (ConditionMerge | ConditionRefusee)[];
  derniereCi?: number;
  erreurMerge?: string;
  tentativeMerge?: boolean;
  /** 77.6.1 (D77.6-f) : source de la condition `ci`, figée à `merge_demarre`. Absente : `gh`. */
  modeCi?: ModeCiFige;
  categories?: string[];
  route?: 'dev' | 'humain' | 'livraison';
  mesures?: MesuresEtape;
}

interface ResultatEtape {
  tete: string;
  issue: Issue;
}

export interface EtatBoucle {
  chronologie?: import('./mesures.js').ChronologieBoucle;
  phase:
    | Etape
    | 'attente_decouverte'
    | 'attente_go'
    | 'triage'
    | 'livraison_prete'
    | 'merge_en_cours'
    | 'mergee'
    | 'escalade'
    | 'arretee';
  livraison?: ModeLivraison;
  livraisonRepli?: true;
  reglages?: ReglagesBoucle;
  acceptation: boolean;
  redevCap: number;
  changements?: ChangementBoucle[];
  fournisseursAuGo?: GenreAgent[];
  revueFournisseurUnique?: boolean;
  redevs: number;
  tete: string;
  empreintePlan: string | null;
  demande?: string;
  dossier?: DossierDecouverte;
  empreinteDemande?: string;
  empreinteDemandeAuGo?: string;
  perimetre?: string[];
  formatPlan?: 'aid-plan/1';
  planStructure?: PasPlan[];
  rangDepart?: number;
  premierDevApresGo?: true;
  dossiersCrees?: string[];
  erreursPlan?: number;
  refusPlan?: { total: number; derniers: { problemes: string[]; autres: number }[] };
  decouverte?: string;
  reponsesDecouverte?: ReponseDecouverte[];
  escalade?: { raison: string; question?: string; conditions?: ConditionRefusee[] };
  constats?: string[];
  horsPerimetre?: string[];
  optionsAcceptation?: NonNullable<Parameters<typeof lancerGate>[0]['acceptation']>;
  acceptationIncomplete?: string[];
  gate: ResultatEtape | null;
  revue: ResultatEtape | null;
  etapes: Tentative[];
  passagesEscalade?: AidPassage[];
  positionsPassagesEscalade?: Record<string, number>;
  groupes?: GroupeBoucle[];
  /** 77.6.3a (D77.6-v) : par `<id>/<tête>`, le `juge_le` le plus récent lu dans un verdict vérifié. */
  verdictsLus?: Record<string, string>;
}

export type EvenementBoucle =
  | { type: 'decouverte_terminee' | 'decouverte_repondue' }
  | { type: 'decouverte_a_valider' | 'decouverte_validee' }
  | { type: 'plan_termine' | 'plan_modifie'; empreinte: string }
  | { type: 'go' | 'tic' | 'artefact_manquant' | 'arreter' | 'etape_perdue' }
  | { type: 'acceptation_incomplete'; constats: string[] }
  | { type: 'tests_modifies'; tete?: string; refus?: RefusAcceptation }
  | { type: 'controle_impossible'; tete: string }
  | { type: 'etape_terminee'; etape: 'acceptation' | 'dev'; tete: string; issue?: 'fail' }
  | { type: 'gate_termine'; tete: string; issue: Issue; codeSortie?: number | null }
  | {
      type: 'sortie_agent';
      code?: number | null;
      signal?: string | null;
      reportQuota?: GenreAgent | 'quota' | 'fournisseur_absent';
      sortieTardive?: boolean;
    }
  | { type: 'revue_terminee'; tete: string; issue?: 'pass' | 'fail' }
  | { type: 'tete_modifiee'; tete: string }
  | { type: 'triage_termine'; categories: string[] }
  | { type: 'merge_demarre'; modeCi?: ModeCiFige }
  | { type: 'merge_termine' }
  | { type: 'merge_avance'; sousEtat: SousEtatMerge }
  | { type: 'merge_refuse'; conditions: ConditionRefusee[] };

export type ActionBoucle =
  | { type: 'lancer_etape'; etape: EtapeAgent; rangMinimal?: number; memeEchelon?: true }
  | { type: 'relancer_etape'; etape: EtapeAgent; constats?: string[] }
  | { type: 'arreter_etape'; etape: Etape }
  | { type: 'lancer_gate' }
  | { type: 'escalader'; constats?: string[]; raison: string; conditions?: ConditionRefusee[] };

interface ResultatTransition {
  etat: EtatBoucle;
  actions: ActionBoucle[];
}

function courante(etat: EtatBoucle): Tentative | undefined {
  const derniere = etat.etapes.at(-1);
  const type = etat.phase === 'merge_en_cours' ? 'merge' : etat.phase;
  if (derniere?.type === type && derniere.issue === null) return derniere;
}

export function transition(
  etat: EtatBoucle,
  evenement: EvenementBoucle,
  maintenant: number,
): ResultatTransition {
  if ('tete' in evenement && evenement.tete !== undefined && evenement.tete.length !== 40) {
    throw new Error('Une tête de commit doit compter 40 caractères');
  }

  const tentative = courante(etat);
  const portes = { gate: null, revue: null };
  const inchange = { etat, actions: [] };
  const terminal =
    etat.phase === 'arretee' || etat.phase === 'mergee' || etat.phase === 'livraison_prete';

  function modifier(changements: Partial<EtatBoucle>, actions: ActionBoucle[] = []) {
    return { etat: { ...etat, ...changements }, actions };
  }

  function etapes(ajout: Partial<Tentative>) {
    if (!tentative) return etat.etapes;
    return [...etat.etapes.slice(0, -1), { ...tentative, ...ajout }];
  }

  function clore(issue: Issue, teteArrivee = etat.tete) {
    return etapes({ issue, fin: maintenant, teteArrivee });
  }

  function arreter(): ActionBoucle[] {
    return tentative && tentative.type !== 'triage' && tentative.type !== 'merge'
      ? [{ type: 'arreter_etape', etape: tentative.type }]
      : [];
  }

  function escalader(raison: string, etatDepart = etat, actions: ActionBoucle[] = []) {
    return {
      etat: { ...etatDepart, phase: 'escalade' as const },
      actions: [...actions, { type: 'escalader' as const, raison }],
    };
  }

  function lancer(phase: Etape, etatDepart = etat, reprendreReport = false): ResultatTransition {
    const precedente = etatDepart.etapes.findLast((etape) => etape.type === phase);
    const nouveauDepart =
      etatDepart.rangDepart !== undefined &&
      (evenement.type === 'go' ||
        (evenement.type === 'etape_terminee' &&
          evenement.etape === 'acceptation' &&
          phase === 'dev' &&
          etatDepart.premierDevApresGo));
    const reportAbandonne =
      reprendreReport && precedente?.reportAbsent ? precedente.fournisseurReport : undefined;
    const tentative = (precedente?.tentative ?? 0) + 1;
    const action: ActionBoucle =
      phase === 'gate' ? { type: 'lancer_gate' } : { type: 'lancer_etape', etape: phase };
    return {
      etat: {
        ...etatDepart,
        ...(phase === 'dev' && etatDepart.premierDevApresGo && { premierDevApresGo: undefined }),
        phase,
        ...(phase !== 'gate' &&
          reportAbandonne && {
            changements: [
              ...(etatDepart.changements ?? []),
              { etape: phase, raison: 'fournisseur_absent', fournisseur: reportAbandonne },
            ],
          }),
        etapes: [
          ...etatDepart.etapes,
          {
            type: phase,
            tentative,
            agentId: null,
            debut: maintenant,
            echeance: null,
            issue: null,
            teteDepart: etatDepart.tete,
            ...(phase !== 'gate' && {
              echelle:
                nouveauDepart && !(reprendreReport && precedente?.fournisseurReport)
                  ? null
                  : (precedente?.echelle ?? null),
              echecsFond: precedente?.echecsFond ?? 0,
              echecsEnvironnement: precedente?.echecsEnvironnement ?? 0,
              ...(reprendreReport &&
                !reportAbandonne &&
                precedente?.fournisseurReport && {
                  fournisseurReport: precedente.fournisseurReport,
                }),
            }),
          },
        ],
      },
      actions: [action],
    };
  }

  function relancer(phase: 'dev' | 'acceptation', etatDepart = etat, actions: ActionBoucle[] = []) {
    if (etatDepart.reglages?.echelle) {
      const precedente = etatDepart.etapes.findLast((etape) => etape.type === phase);
      const rang = precedente?.echelle?.rang ?? 1;
      const echecsFond = (precedente?.echecsFond ?? 0) + 1;
      const monte = echecsFond > etatDepart.redevCap;
      if (monte && rang >= etatDepart.reglages.echelle.length)
        return escalader('echelle_epuisee', etatDepart, actions);
      const suite = lancer(phase, etatDepart);
      const nouvelle = suite.etat.etapes.at(-1)!;
      nouvelle.echecsFond = monte ? 0 : echecsFond;
      if (!monte && precedente?.fournisseurReport)
        nouvelle.fournisseurReport = precedente.fournisseurReport;
      suite.etat = { ...suite.etat, ...portes, redevs: etat.redevs + 1 };
      suite.actions = [
        ...actions,
        { type: 'lancer_etape', etape: phase, rangMinimal: monte ? rang + 1 : rang },
      ];
      return suite;
    }
    if (etatDepart.redevs >= etatDepart.redevCap)
      return escalader('redev_cap', etatDepart, actions);
    const suite = lancer(phase, etatDepart);
    return {
      etat: { ...suite.etat, ...portes, redevs: etat.redevs + 1 },
      actions: [...actions, ...suite.actions],
    };
  }

  const transitions: { [T in EvenementBoucle['type']]: () => ResultatTransition } = {
    decouverte_a_valider: () =>
      etat.phase === 'decouverte'
        ? modifier({ phase: 'attente_decouverte', etapes: clore('pass') })
        : inchange,
    decouverte_validee: () => (etat.phase === 'attente_decouverte' ? lancer('plan') : inchange),
    decouverte_terminee: () =>
      etat.phase === 'decouverte' ? lancer('plan', { ...etat, etapes: clore('pass') }) : inchange,
    decouverte_repondue: () => (etat.phase === 'escalade' ? lancer('decouverte') : inchange),
    plan_termine: () => {
      if (evenement.type !== 'plan_termine' || etat.phase !== 'plan') return inchange;
      return modifier({
        phase: 'attente_go',
        empreintePlan: evenement.empreinte,
        etapes: clore('pass'),
      });
    },
    go: () => {
      if (etat.phase !== 'attente_go') return inchange;
      // Ce garde couvre une reprise de l’acceptation après un dev dans le même GO.
      // Le pilote ne relance pas l’acceptation dans ce cas aujourd’hui.
      const premierDevApresGo = etat.acceptation && etat.rangDepart !== undefined;
      return lancer(
        etat.acceptation ? 'acceptation' : 'dev',
        { ...etat, ...(premierDevApresGo && { premierDevApresGo: true }) },
        true,
      );
    },
    plan_modifie: () => {
      if (
        evenement.type !== 'plan_modifie' ||
        etat.phase === 'plan' ||
        etat.empreintePlan === evenement.empreinte
      )
        return inchange;
      return modifier(
        {
          ...portes,
          phase: 'attente_go',
          empreintePlan: evenement.empreinte,
          perimetre: undefined,
          etapes: clore('skipped'),
        },
        arreter(),
      );
    },
    etape_terminee: () => {
      if (evenement.type !== 'etape_terminee' || evenement.etape !== etat.phase) return inchange;
      const suite = {
        ...etat,
        ...portes,
        tete: evenement.tete,
        etapes: clore(evenement.issue ?? 'pass', evenement.tete),
      };
      if (evenement.issue === 'fail') {
        if (evenement.etape === 'dev') return { etat: { ...suite, phase: 'triage' }, actions: [] };
        return escalader('finding', suite);
      }
      return evenement.etape === 'dev' ? lancer('gate', suite) : lancer('dev', suite, true);
    },
    gate_termine: () => {
      if (evenement.type !== 'gate_termine' || etat.phase !== 'gate') return inchange;
      if (evenement.tete !== etat.tete) {
        return lancer('gate', { ...etat, ...portes, etapes: clore('skipped', evenement.tete) });
      }
      const issue = evenement.codeSortie === null ? 'cannot_evaluate' : evenement.issue;
      const fini = {
        ...etat,
        gate: { tete: evenement.tete, issue },
        etapes: clore(issue),
      };
      if (issue === 'pass') return lancer('revue', fini);
      if (issue === 'fail') return relancer('dev', fini);
      return escalader(
        issue === 'cannot_evaluate' && evenement.codeSortie !== undefined
          ? 'controle_impossible'
          : issue,
        fini,
      );
    },
    revue_terminee: () => {
      if (evenement.type !== 'revue_terminee' || etat.phase !== 'revue') return inchange;
      if (
        evenement.tete !== etat.tete ||
        etat.gate?.tete !== etat.tete ||
        etat.gate.issue !== 'pass'
      ) {
        return lancer('gate', { ...etat, ...portes, etapes: clore('skipped', evenement.tete) });
      }
      const issue = evenement.issue ?? 'fail';
      return modifier({
        phase: 'triage',
        revue: { tete: evenement.tete, issue },
        etapes: clore(issue, evenement.tete),
      });
    },
    tete_modifiee: () => {
      if (evenement.type !== 'tete_modifiee' || evenement.tete === etat.tete) return inchange;
      const change = { ...etat, ...portes, tete: evenement.tete };
      if (etat.phase !== 'gate' && etat.phase !== 'revue' && etat.phase !== 'triage') {
        return { etat: change, actions: [] };
      }
      const suite = lancer('gate', { ...change, etapes: clore('skipped', evenement.tete) });
      return { etat: suite.etat, actions: [...arreter(), ...suite.actions] };
    },
    triage_termine: () => {
      if (evenement.type !== 'triage_termine' || etat.phase !== 'triage') return inchange;
      const categories = evenement.categories;
      function consigner(route: NonNullable<Tentative['route']>): EtatBoucle {
        const numero =
          (etat.etapes.findLast((etape) => etape.type === 'triage')?.tentative ?? 0) + 1;
        const tete = etat.revue?.tete ?? etat.tete;
        return {
          ...etat,
          etapes: [
            ...etat.etapes,
            {
              type: 'triage',
              tentative: numero,
              agentId: null,
              debut: maintenant,
              echeance: null,
              issue: 'pass',
              fin: maintenant,
              teteDepart: tete,
              teteArrivee: tete,
              categories: [...categories],
              route,
            },
          ],
        };
      }
      if (categories.length === 0) {
        return modifier({ phase: 'livraison_prete', etapes: consigner('livraison').etapes });
      }
      if (
        evenement.categories.every((categorie) => ['bug', 'test-gap', 'nit'].includes(categorie))
      ) {
        const dev = etat.etapes.findLast(({ type }) => type === 'dev');
        const echelle = etat.reglages?.echelle;
        const epuisee = echelle
          ? (dev?.echelle?.rang ?? 1) >= echelle.length && (dev?.echecsFond ?? 0) >= etat.redevCap
          : etat.redevs >= etat.redevCap;
        return relancer('dev', consigner(epuisee ? 'humain' : 'dev'));
      }
      return escalader('finding', consigner('humain'));
    },
    merge_demarre: () => {
      if (etat.phase !== 'livraison_prete' || etat.livraison !== 'preuves') return inchange;
      const numero = (etat.etapes.findLast((etape) => etape.type === 'merge')?.tentative ?? 0) + 1;
      return modifier({
        phase: 'merge_en_cours',
        etapes: [
          ...etat.etapes,
          {
            type: 'merge',
            sousEtat: 'pousser',
            tentative: numero,
            agentId: null,
            debut: maintenant,
            echeance: null,
            issue: null,
            teteDepart: etat.tete,
            // D77.6-l : le mode, résolu avant la transition, entre avec la tentative.
            ...(evenement.type === 'merge_demarre' && evenement.modeCi
              ? { modeCi: evenement.modeCi }
              : {}),
          },
        ],
      });
    },
    merge_avance: () => {
      if (evenement.type !== 'merge_avance' || tentative?.type !== 'merge' || !tentative.sousEtat)
        return inchange;
      const suivants: readonly SousEtatMerge[] = suiteMerge[tentative.sousEtat];
      const sousEtat = evenement.sousEtat;
      if (!suivants.includes(sousEtat)) return inchange;
      if (sousEtat === 'merger' && tentative.echeance !== null && maintenant < tentative.echeance)
        return inchange;
      const delai =
        sousEtat === 'ci'
          ? etat.reglages?.delais.ci
          : sousEtat === 'attente'
            ? etat.reglages?.delais.merge
            : undefined;
      return modifier({
        etapes: etapes({
          sousEtat,
          echeance: delai === undefined ? null : maintenant + delai * 60_000,
        }),
      });
    },
    merge_termine: () => {
      if (tentative?.type !== 'merge' || tentative.sousEtat !== 'merger') return inchange;
      return modifier({ phase: 'mergee', etapes: clore('pass') });
    },
    merge_refuse: () => {
      if (evenement.type !== 'merge_refuse' || tentative?.type !== 'merge') return inchange;
      return modifier({ phase: 'escalade', etapes: clore('fail') }, [
        { type: 'escalader', raison: 'merge_refuse', conditions: evenement.conditions },
      ]);
    },
    tests_modifies: () => {
      if (evenement.type !== 'tests_modifies' || tentative?.type !== 'dev') return inchange;
      const tete = evenement.tete ?? etat.tete;
      return relancer(
        'dev',
        {
          ...etat,
          ...portes,
          tete,
          etapes: etapes({
            issue: 'fail',
            fin: maintenant,
            teteArrivee: tete,
            refus: evenement.refus,
          }),
        },
        arreter(),
      );
    },
    controle_impossible: () => {
      if (evenement.type !== 'controle_impossible' || tentative?.type !== 'dev') return inchange;
      return escalader(
        'controle_impossible',
        {
          ...etat,
          ...portes,
          tete: evenement.tete,
          etapes: clore('cannot_evaluate', evenement.tete),
        },
        arreter(),
      );
    },
    acceptation_incomplete: () => {
      if (evenement.type !== 'acceptation_incomplete' || tentative?.type !== 'acceptation')
        return inchange;
      const { constats } = evenement;
      if (tentative.relance) {
        return {
          etat: { ...etat, phase: 'escalade', etapes: clore('cannot_evaluate') },
          actions: [
            ...arreter(),
            { type: 'escalader', raison: 'acceptation_incomplete', constats },
          ],
        };
      }
      return modifier({ etapes: etapes({ relance: true }) }, [
        { type: 'relancer_etape', etape: 'acceptation', constats },
      ]);
    },
    artefact_manquant: () => {
      if (tentative?.type === 'triage' || tentative?.type === 'merge') return inchange;
      if (!tentative || tentative.type === 'gate') return inchange;
      if (tentative.relance) {
        return escalader('ambiguity', { ...etat, etapes: clore('cannot_evaluate') });
      }
      return modifier({ etapes: etapes({ relance: true }) }, [
        { type: 'relancer_etape', etape: tentative.type },
      ]);
    },
    tic: () => {
      if (!tentative || tentative.echeance === null || maintenant < tentative.echeance)
        return inchange;
      if (tentative.type === 'merge') {
        return tentative.sousEtat === 'ci'
          ? escalader('ci_delai', { ...etat, etapes: clore('delai_depasse') })
          : inchange;
      }
      return escalader('delai_depasse', { ...etat, etapes: clore('delai_depasse') }, arreter());
    },
    sortie_agent: () => {
      if (evenement.type !== 'sortie_agent' || !tentative) return inchange;
      const phase = tentative.type;
      if (phase === 'gate' || phase === 'merge' || phase === 'triage') return inchange;
      const { reportQuota } = evenement;
      if (tentative.echeance !== null && maintenant >= tentative.echeance)
        return escalader(
          'delai_depasse',
          { ...etat, etapes: clore('delai_depasse') },
          reportQuota ? arreter() : [],
        );
      if (!reportQuota && !evenement.signal && !tentative.tourReussi && evenement.sortieTardive)
        return transitions.etape_perdue();
      const erreurLancement = !reportQuota && !evenement.signal && !tentative.tourReussi;
      if (reportQuota || evenement.signal || erreurLancement) {
        const echecsEnvironnement = (tentative.echecsEnvironnement ?? 0) + 1;
        const fini = {
          ...etat,
          etapes: erreurLancement
            ? etapes({
                issue: 'cannot_evaluate',
                fin: maintenant,
                teteArrivee: etat.tete,
                environnement: 'erreur_lancement',
              })
            : clore('cannot_evaluate'),
        };
        const actions = reportQuota ? arreter() : [];
        if (reportQuota === 'fournisseur_absent') return escalader(reportQuota, fini, actions);
        if (echecsEnvironnement > (etat.reglages?.envCap ?? 3))
          return escalader('environnement_repete', fini, actions);
        if (reportQuota === 'quota') return escalader(reportQuota, fini, actions);
        const suite = lancer(phase, fini);
        const nouvelle = suite.etat.etapes.at(-1)!;
        nouvelle.echecsEnvironnement = echecsEnvironnement;
        const fournisseur = reportQuota ?? tentative.fournisseurReport;
        if (fournisseur) nouvelle.fournisseurReport = fournisseur;
        return {
          etat: suite.etat,
          actions: [...actions, { type: 'lancer_etape', etape: phase, memeEchelon: true }],
        };
      }
      if (
        (phase === 'dev' || phase === 'acceptation') &&
        evenement.code != null &&
        evenement.code !== 0
      ) {
        return relancer(phase, { ...etat, etapes: clore('fail') });
      }
      return escalader('cannot_evaluate', { ...etat, etapes: clore('cannot_evaluate') });
    },
    etape_perdue: () => {
      if (!tentative) return inchange;
      return escalader('cannot_evaluate', { ...etat, etapes: clore('cannot_evaluate') });
    },
    arreter: () =>
      modifier(
        {
          phase: 'arretee',
          ...(etat.phase === 'merge_en_cours' && { livraison: 'humain' }),
          etapes: clore('skipped'),
        },
        arreter(),
      ),
  };

  return terminal && evenement.type !== 'merge_demarre' ? inchange : transitions[evenement.type]();
}
