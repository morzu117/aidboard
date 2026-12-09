import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { packageRoot } from '../../cli/version.js';
import { gitBoucle } from './git.js';
import type { PasPlan } from './plan-structure.js';

export type GenreAgent = 'claude' | 'codex';
export interface Echelon {
  fournisseur: GenreAgent;
  modele?: string;
}

export type RoleEtape = 'decouverte' | 'plan' | 'acceptation' | 'dev' | 'review';

export type ModeLivraison = 'humain' | 'preuves';
type StrategieMerge = 'merge' | 'squash';
type Delais = Record<'plan' | 'acceptation' | 'dev' | 'gate' | 'revue' | 'merge' | 'ci', number>;

type RangsEffort = Record<PasPlan['effort'], number>;

export interface ReglagesBoucle {
  arretDecouverte: boolean;
  phases: string[];
  gate?: string;
  redevCap: number;
  envCap: number;
  echelle: Echelon[];
  effortRang: RangsEffort;
  genres: Record<Exclude<RoleEtape, 'decouverte'>, GenreAgent>;
  livraison: ModeLivraison;
  strategieMerge: StrategieMerge;
  checksAttendus: string[];
  delais: Delais;
  preparation: { quotaMax: number; quotaAgeMax: number };
}

interface Manifeste {
  phases?: string[];
  gates?: { gate?: string };
  guardrails?: { redev_cap?: number; env_cap?: number };
  capabilities?: { dev_agent?: unknown; review_agent?: unknown };
  boucle?: {
    arret_decouverte?: unknown;
    echelle?: unknown;
    effort_rang?: unknown;
    livraison?: unknown;
    strategie_merge?: unknown;
    checks_attendus?: unknown;
    delais?: Partial<Delais>;
    preparation?: { quota_max?: unknown; quota_age_max?: unknown };
  };
}

let delaiPlanParDefaut: number | undefined;

export function bornerDelaiPreparation(delai: unknown, defaut = 30): number {
  return typeof delai === 'number' && Number.isFinite(delai) && delai > 0
    ? Math.min(delai, 30)
    : defaut;
}

export function budgetPreparationMs(contenu?: string): number {
  delaiPlanParDefaut ??= (
    parse(readFileSync(join(packageRoot(), 'kernel/defaults.yml'), 'utf8')) as {
      boucle: { delais: Delais };
    }
  ).boucle.delais.plan;
  if (contenu) {
    try {
      const delai = (parse(contenu) as Manifeste | null)?.boucle?.delais?.plan;
      return bornerDelaiPreparation(delai, delaiPlanParDefaut) * 60_000;
    } catch {
      // La lecture du bilan reste disponible si le manifeste est invalide.
    }
  }
  return delaiPlanParDefaut * 60_000;
}

function genre(capacite: string, valeur: unknown): GenreAgent {
  if (typeof valeur === 'string') {
    if (/^claude(?:-|$)/.test(valeur)) return 'claude';
    if (/^codex(?:-|$)/.test(valeur)) return 'codex';
  }
  const erreur = new Error(`${capacite} : genre inconnu (${String(valeur)})`);
  erreur.name = 'GenreAgentInconnu';
  throw erreur;
}

function lireChecksAttendus(valeur: unknown): string[] {
  if (valeur === undefined) return [];
  if (
    !Array.isArray(valeur) ||
    valeur.length < 1 ||
    valeur.length > 20 ||
    new Set(valeur).size !== valeur.length ||
    !valeur.every(
      (nom) =>
        typeof nom === 'string' && nom.length > 0 && [...nom].length <= 100 && !/\p{Cc}/u.test(nom),
    )
  )
    throw new Error(
      'boucle.checks_attendus : liste de 1 à 20 noms distincts de 1 à 100 caractères sans contrôle attendue',
    );
  return valeur;
}

function lireRangsEffort(valeur: unknown, defauts: RangsEffort): RangsEffort {
  if (valeur === undefined) return defauts;
  if (
    !valeur ||
    typeof valeur !== 'object' ||
    Array.isArray(valeur) ||
    Object.entries(valeur).some(
      ([cle, rang]) =>
        !Object.hasOwn(defauts, cle) ||
        typeof rang !== 'number' ||
        !Number.isInteger(rang) ||
        rang < 1 ||
        rang > 6,
    )
  ) {
    throw new Error(
      'boucle.effort_rang : seuls leger, standard et fort sont admis, avec des entiers de 1 à 6',
    );
  }
  return { ...defauts, ...valeur };
}

export async function lireReglagesBoucle(
  depot: string,
  commit: string,
  revueParDefaut?: GenreAgent,
): Promise<ReglagesBoucle> {
  const contenu = await gitBoucle(depot, ['show', '--end-of-options', `${commit}:agent.yml`]);
  const projet = (parse(contenu) as Manifeste | null) ?? {};
  const defauts = parse(await readFile(join(packageRoot(), 'kernel/defaults.yml'), 'utf8')) as {
    phases: string[];
    guardrails: { redev_cap: number; env_cap: number };
    capabilities: { dev_agent: string; review_agent: string };
    boucle: {
      arret_decouverte: boolean;
      echelle: Record<GenreAgent, Echelon[]>;
      effort_rang: RangsEffort;
      livraison: ModeLivraison;
      strategie_merge: StrategieMerge;
      checks_attendus?: unknown;
      delais: Delais;
      preparation: { quota_max: number; quota_age_max: number };
    };
  };
  const capacites = { ...defauts.capabilities, ...projet.capabilities };
  const dev = genre('dev_agent', capacites.dev_agent);
  const echelle =
    projet.boucle?.echelle === undefined ? defauts.boucle.echelle[dev] : projet.boucle.echelle;
  if (!Array.isArray(echelle) || echelle.length === 0) {
    throw new Error('boucle.echelle : liste d’échelons attendue');
  }
  if (echelle.length > 6) {
    throw new Error('boucle.echelle : 6 échelons au maximum');
  }
  for (const [index, echelon] of echelle.entries()) {
    if (
      !echelon ||
      (echelon.fournisseur !== 'claude' && echelon.fournisseur !== 'codex') ||
      (echelon.modele !== undefined &&
        (typeof echelon.modele !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(echelon.modele)))
    ) {
      throw new Error(`boucle.echelle[${index}] : fournisseur ou modèle invalide`);
    }
  }
  const envCap =
    projet.guardrails?.env_cap === undefined
      ? defauts.guardrails.env_cap
      : projet.guardrails.env_cap;
  if (!Number.isSafeInteger(envCap) || envCap < 1 || envCap > 10) {
    throw new Error('guardrails.env_cap : entier entre 1 et 10 attendu');
  }
  const strategieMerge = projet.boucle?.strategie_merge ?? defauts.boucle.strategie_merge;
  if (strategieMerge !== 'merge' && strategieMerge !== 'squash') {
    throw new Error(`boucle.strategie_merge : stratégie refusée (${String(strategieMerge)})`);
  }

  const arretDecouverte =
    projet.boucle?.arret_decouverte === undefined
      ? defauts.boucle.arret_decouverte
      : projet.boucle.arret_decouverte;
  if (typeof arretDecouverte !== 'boolean')
    throw new Error('boucle.arret_decouverte : booléen attendu');

  const { quota_max: quotaMax, quota_age_max: quotaAgeMax } = {
    ...defauts.boucle.preparation,
    ...projet.boucle?.preparation,
  };
  return {
    arretDecouverte,
    preparation: {
      quotaMax:
        typeof quotaMax === 'number' && Number.isFinite(quotaMax) && quotaMax >= 1
          ? Math.min(quotaMax, defauts.boucle.preparation.quota_max)
          : defauts.boucle.preparation.quota_max,
      quotaAgeMax:
        typeof quotaAgeMax === 'number' && Number.isSafeInteger(quotaAgeMax) && quotaAgeMax >= 1
          ? Math.min(quotaAgeMax, defauts.boucle.preparation.quota_age_max)
          : defauts.boucle.preparation.quota_age_max,
    },
    phases: projet.phases ?? defauts.phases,
    gate: projet.gates?.gate,
    redevCap: projet.guardrails?.redev_cap ?? defauts.guardrails.redev_cap,
    envCap,
    echelle,
    effortRang: lireRangsEffort(projet.boucle?.effort_rang, defauts.boucle.effort_rang),
    genres: {
      plan: dev,
      acceptation: dev,
      dev,
      review: genre(
        'review_agent',
        projet.capabilities?.review_agent ?? revueParDefaut ?? capacites.review_agent,
      ),
    },
    livraison: projet.boucle?.livraison === 'preuves' ? 'preuves' : defauts.boucle.livraison,
    strategieMerge,
    checksAttendus: lireChecksAttendus(
      projet.boucle?.checks_attendus === undefined
        ? defauts.boucle.checks_attendus
        : projet.boucle.checks_attendus,
    ),
    delais: { ...defauts.boucle.delais, ...projet.boucle?.delais },
  };
}
