import { preparerBundle } from './remise.js';
import { envSshLecture, REMISE } from './ssh-lecture.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, statfs } from 'node:fs/promises';
import { lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { promisify } from 'node:util';
import { tetesAJuger } from './decouverte.js';
import { tetesDepot } from './decouverte.js';
import { placeSuffisante } from './disque.js';
import { decider, etatInitial } from './file.js';
import {
  decider as deciderCommun,
  etatInitial as etatInitialCommun,
  reporter,
  restreindre,
  terminer,
  type Candidat,
} from './file-commune.js';
import { nomInstance, nomUnite, SHA_RE } from './instance.js';
import { nomInstanceDepot, nomUniteDepot } from './instance.js';
import { JOBS, type CleJob } from './jobs.js';
import { finJournal } from './journal.js';
import { lireDeclaration } from './lecture-declaration.js';
import { JOUR_MS, purger, purgerBundles } from './purge.js';
import { validerResultat, type Resultat } from './resultat.js';
import { validerResultatDepot, type ResultatDepot } from './resultat-depot.js';
import {
  lireRevue,
  REVUE_ILLISIBLE,
  SCHEMA_REVUE_DEPOT,
  validerRevueStockee,
  type RevueDepot,
} from './revue-depot.js';
import { validerRevue } from './verdict-depot-schema.js';
import { INVOCATION_RE, verdictUnite } from './verdict.js';

/** Un dépôt inscrit (DM157) : son identifiant court, son URL et le préfixe de ses branches. */
interface DepotInscrit {
  readonly id: string;
  readonly url: string;
  readonly prive?: boolean;
  readonly prefixe?: string;
}

/** Une tête de dépôt inscrit à juger, avec les jobs de la déclaration lue sur main. */
export interface TeteDepot {
  readonly depot: string;
  readonly tete: string;
  readonly main: string;
  readonly empreinte: string;
  readonly jobs: readonly { readonly nom: string; readonly delaiMinutes: number }[];
}

type ConclusionBilanDepot = 'success' | 'failure' | 'action_required';

/** Le bilan d'une tête de dépôt inscrit : c'est lui que publiera le 77.4.4. */
export interface BilanDepot {
  readonly schema: 'aid-ci-bilan-depot/1';
  readonly depot: string;
  readonly tete: string;
  readonly main: string;
  readonly empreinte: string;
  readonly jobs: readonly string[];
  readonly conclusion: ConclusionBilanDepot;
}

const PREFIXE_DEPOT_DEFAUT = '';
const MAX_BRANCHES_PAR_DEPOT_DEFAUT = 50;
const AVERTISSEMENT_DECLARATION = 'Déclaration de CI absente ou invalide sur main du dépôt';
const AVERTISSEMENT_PLAFOND = 'Branches au-delà du plafond ignorées pour le dépôt';
const AVERTISSEMENT_ATTENTE = 'Tête candidate en attente de jugement depuis trop longtemps';
const AVERTISSEMENT_REVUE = 'Revue de CI non écrite, nouvelle tentative au prochain jugement';
const ALARME_ATTENTE_MS_DEFAUT = 2 * 60 * 60_000;

interface ConfigSuperviseur {
  depot: string;
  chemin: string;
  resultats: string;
  travail: string;
  seuilDisque?: number;
  placeLibre?: (dossier: string) => number | Promise<number>;
  intervalleMs?: number;
  delaiReessaiDisqueMs?: number;
  sondageMs?: number;
  margeDelaiMs?: number;
  maintenant?: () => number;
  depots?: readonly DepotInscrit[];
  travailDeclarations?: string;
  remise?: string;
  maxBranchesParDepot?: number;
  alarmeAttenteMs?: number;
  /** Le calcul de la revue d'une tête (77.5.1) ; `lireRevue` sur le dépôt inscrit par défaut. */
  calculerRevue?: (tete: TeteDepot, signal?: AbortSignal) => Promise<RevueDepot>;
}

export { purger } from './purge.js';

type Bilan = Pick<Resultat, 'conclusion' | 'raison'>;
type Etat = ReturnType<typeof etatInitial>;
type EtatCommun = ReturnType<typeof etatInitialCommun>;

export const RAISON_PLACE_DISQUE = 'Place disque insuffisante';

export function attendPlace(resultat: Bilan): boolean {
  return resultat.conclusion === 'action_required' && resultat.raison === RAISON_PLACE_DISQUE;
}

/** Une annulation n'est pas une terminaison : la clé reste à juger si la branche y revient. */
function estAnnule(resultat: Bilan): boolean {
  return resultat.conclusion === 'cancelled';
}

const executer = promisify(execFile);
const CHAMPS = 'InvocationID,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus';

async function outil(
  config: ConfigSuperviseur,
  nom: 'git' | 'systemctl' | 'journalctl',
  args: string[],
  signal?: AbortSignal,
  idPrive?: string,
): Promise<string> {
  const env: NodeJS.ProcessEnv = { PATH: config.chemin, LC_ALL: 'C' };
  if (nom === 'git') {
    Object.assign(env, envSshLecture(idPrive));
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = '/dev/null';
  }
  const { stdout } = await executer(nom, args, {
    env,
    signal,
    timeout: 30_000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await attendre(ms, undefined, { signal });
  } catch (erreur) {
    if (!signal?.aborted) throw erreur;
  }
}

async function octetsLibres(dossier: string): Promise<number> {
  const { bavail, bsize } = await statfs(dossier);
  return bavail * bsize;
}

async function ecrireResultat(config: ConfigSuperviseur, entree: Resultat): Promise<Resultat> {
  const resultat = validerResultat(entree);
  if (!resultat) throw new Error('Résultat de CI invalide');
  const dossier = join(config.resultats, resultat.sha);
  await mkdir(dossier, { recursive: true, mode: 0o700 });
  const temporaire = join(dossier, `.${randomUUID()}.json`);
  const fichier = await open(temporaire, 'wx', 0o600);
  try {
    try {
      await fichier.writeFile(JSON.stringify(resultat) + '\n');
    } finally {
      await fichier.close();
    }
    await rename(temporaire, join(dossier, `${resultat.cle}.json`));
  } catch (erreur) {
    await rm(temporaire, { force: true });
    throw erreur;
  }
  return resultat;
}

async function journalInvocation(config: ConfigSuperviseur, invocation: string): Promise<string> {
  let sortie: string;
  try {
    sortie = await outil(config, 'journalctl', [
      '--namespace=aid-ci',
      '--no-pager',
      '-o',
      'cat',
      `_SYSTEMD_INVOCATION_ID=${invocation}`,
    ]);
  } catch {
    return 'Journal illisible';
  }
  return finJournal(sortie);
}

/** Ce que l'exécution d'une unité de job rend, avant l'écriture du résultat propre au dépôt. */
interface ExecutionUnite {
  readonly bilan: Bilan;
  readonly invocation: string | null;
  readonly journal: string;
  readonly arretEnEchec: boolean;
  readonly debut: string;
  readonly fin: string;
}

/**
 * La mécanique systemd commune à aidboard et aux dépôts inscrits : arrêt de l'ancienne unité,
 * lecture de l'InvocationID, démarrage, observation jusqu'à la fin ou au délai, journal, arrêt.
 */
async function executerUnite(
  unite: string,
  delaiMinutes: number,
  config: ConfigSuperviseur,
  signal?: AbortSignal,
  remise?: { preparer: () => Promise<void>; fichier: string },
): Promise<ExecutionUnite> {
  const maintenant = config.maintenant ?? Date.now;
  const debut = maintenant();
  const systeme = (verbe: 'show' | 'start' | 'stop', options: string[] = []) =>
    outil(config, 'systemctl', ['--no-ask-password', verbe, ...options, '--', unite]);
  const lire = async (champs: string): Promise<Record<string, string>> => {
    const stdout = await systeme('show', [`--property=${champs}`]);
    return Object.fromEntries(
      stdout.split('\n').flatMap((ligne) => {
        const separateur = ligne.indexOf('=');
        return separateur > 0 ? [[ligne.slice(0, separateur), ligne.slice(separateur + 1)]] : [];
      }),
    );
  };

  let invocation: string | null = null;
  let journal = '';
  let demarrageDemande = false;
  let demarre = false;
  let phase = 'vérification de la place disque';
  async function observer(): Promise<Bilan> {
    if (signal?.aborted) return { conclusion: 'cancelled', raison: 'Jugement annulé' };
    const place = await (config.placeLibre ?? octetsLibres)(config.travail);
    if (!placeSuffisante(place, config.seuilDisque)) {
      return { conclusion: 'action_required', raison: RAISON_PLACE_DISQUE };
    }
    phase = 'arrêt de l’ancienne unité';
    try {
      await systeme('stop');
    } catch (erreur) {
      // Une instance encore inconnue de systemd peut déjà être inactive.
      const { ActiveState, Job } = await lire('ActiveState,Job');
      if (ActiveState !== 'inactive' || (Job && Job !== '0')) throw erreur;
    }
    phase = 'lecture de l’ancienne invocation';
    const avant = (await lire('InvocationID')).InvocationID;
    if (signal?.aborted) return { conclusion: 'cancelled', raison: 'Jugement annulé' };
    if (remise) {
      phase = 'préparation du bundle privé';
      await remise.preparer();
      if (signal?.aborted) return { conclusion: 'cancelled', raison: 'Jugement annulé' };
    }
    phase = 'démarrage de l’unité';
    const limite = maintenant() + delaiMinutes * 60_000 + (config.margeDelaiMs ?? 30 * 60_000);
    demarrageDemande = true;
    await systeme('start');
    demarre = true;
    phase = 'lecture de la nouvelle invocation';
    const nouvelle = (await lire('InvocationID')).InvocationID;
    if (!nouvelle || !INVOCATION_RE.test(nouvelle) || nouvelle === avant) {
      return { conclusion: 'action_required', raison: 'Invocation neuve introuvable' };
    }
    invocation = nouvelle;
    phase = 'observation de l’unité';
    while (!signal?.aborted && maintenant() < limite) {
      const proprietes = await lire(CHAMPS);
      if (signal?.aborted || maintenant() >= limite) break;
      const { ActiveState, SubState, InvocationID } = proprietes;
      if (
        InvocationID !== nouvelle ||
        ActiveState === 'failed' ||
        ActiveState === 'inactive' ||
        (ActiveState === 'active' && SubState === 'exited')
      ) {
        return verdictUnite(proprietes, nouvelle);
      }
      await pause(Math.min(config.sondageMs ?? 1_000, limite - maintenant()), signal);
    }
    return signal?.aborted
      ? { conclusion: 'cancelled', raison: 'Jugement annulé' }
      : { conclusion: 'failure', raison: 'Délai dépassé' };
  }

  let bilan: Bilan;
  try {
    bilan = await observer();
  } catch {
    bilan = {
      conclusion: demarre ? 'failure' : 'action_required',
      raison: `Échec pendant ${phase}`,
    };
  }
  let arretEnEchec = false;
  if (demarrageDemande) {
    try {
      await systeme('stop');
    } catch {
      arretEnEchec = true;
    }
  }
  if (remise) {
    await rm(remise.fichier, { force: true }).catch(() =>
      console.warn('Suppression du bundle privé en échec'),
    );
  }
  if (invocation && !remise) {
    try {
      journal = await journalInvocation(config, invocation);
    } catch {
      bilan = { conclusion: 'failure', raison: 'Échec du traitement du journal' };
    }
  }
  if (arretEnEchec) {
    bilan = {
      conclusion: demarre ? 'failure' : 'action_required',
      raison: 'Arrêt de l’unité en échec',
    };
  }
  if (arretEnEchec && demarrageDemande && !demarre) {
    // D77.4-ah : un start refusé, sans invocation, garde sa raison. L'arrêt qui le suit et
    // échoue ne la masque plus ; jugerJob lève toujours, avec cette raison.
    bilan = { conclusion: 'action_required', raison: 'Échec pendant démarrage de l’unité' };
  }
  return {
    bilan,
    invocation,
    journal,
    arretEnEchec,
    debut: new Date(debut).toISOString(),
    fin: new Date(Math.max(debut, maintenant())).toISOString(),
  };
}

export async function jugerJob(
  sha: string,
  cle: CleJob,
  config: ConfigSuperviseur,
  signal?: AbortSignal,
): Promise<Resultat> {
  const job = JOBS.find((candidat) => candidat.cle === cle)!;
  const execution = await executerUnite(
    nomUnite(nomInstance(sha, cle)),
    job.delaiMinutes,
    config,
    signal,
  );
  const { bilan, invocation, journal, arretEnEchec, debut, fin } = execution;
  const resultat = await ecrireResultat(config, {
    schema: 'aid-ci-resultat/1',
    sha,
    cle,
    nomCheck: job.nomCheck,
    ...bilan,
    debut,
    fin,
    invocation,
    journal,
  });
  // Empêche le prochain démarrage si l’arrêt du job reste incertain.
  if (arretEnEchec) throw new Error(bilan.raison);
  return resultat;
}

async function lireResultatDefinitif(
  config: ConfigSuperviseur,
  sha: string,
  cle: CleJob,
): Promise<Resultat | null> {
  try {
    const fichier = join(config.resultats, sha, `${cle}.json`);
    const resultat = validerResultat(JSON.parse(await readFile(fichier, 'utf8')));
    if (
      resultat?.sha === sha &&
      resultat.cle === cle &&
      resultat.conclusion !== 'cancelled' &&
      !attendPlace(resultat)
    ) {
      return resultat;
    }
  } catch {
    // Un résultat absent ou illisible doit être rejugé.
  }
  return null;
}

export async function jugerTete(
  sha: string,
  config: ConfigSuperviseur,
  signal?: AbortSignal,
): Promise<Resultat[]> {
  const resultats: Resultat[] = [];
  for (const { cle } of JOBS) {
    const stocke = await lireResultatDefinitif(config, sha, cle);
    resultats.push(stocke ?? (await jugerJob(sha, cle, config, signal)));
  }
  return resultats;
}

function dossierTeteDepot(config: ConfigSuperviseur, depot: string, tete: string): string {
  return join(config.resultats, 'depots', depot, tete);
}

function dossierEmpreinteDepot(config: ConfigSuperviseur, tete: TeteDepot): string {
  return join(dossierTeteDepot(config, tete.depot, tete.tete), tete.empreinte);
}

/** Écrit un JSON en mode 600 dans un dossier en 700, par fichier temporaire puis renommage. */
async function ecrireAtomique(dossier: string, nom: string, contenu: unknown): Promise<void> {
  await mkdir(dossier, { recursive: true, mode: 0o700 });
  const temporaire = join(dossier, `.${randomUUID()}.json`);
  const fichier = await open(temporaire, 'wx', 0o600);
  try {
    try {
      await fichier.writeFile(JSON.stringify(contenu) + '\n');
    } finally {
      await fichier.close();
    }
    await rename(temporaire, join(dossier, nom));
  } catch (erreur) {
    await rm(temporaire, { force: true });
    throw erreur;
  }
}

async function ecrireResultatDepot(
  config: ConfigSuperviseur,
  tete: TeteDepot,
  entree: ResultatDepot,
): Promise<ResultatDepot> {
  const resultat = validerResultatDepot(entree);
  if (!resultat) throw new Error('Résultat de CI invalide');
  await ecrireAtomique(dossierEmpreinteDepot(config, tete), `${resultat.job}.json`, resultat);
  return resultat;
}

/** Un résultat définitif n'est ni annulé ni en attente de place disque : il n'est pas rejugé. */
function resultatDepotDefinitif(resultat: ResultatDepot): boolean {
  return resultat.conclusion !== 'cancelled' && !attendPlace(resultat);
}

async function lireResultatDepotDefinitif(
  config: ConfigSuperviseur,
  tete: TeteDepot,
  job: string,
): Promise<ResultatDepot | null> {
  try {
    const fichier = join(dossierEmpreinteDepot(config, tete), `${job}.json`);
    const resultat = validerResultatDepot(JSON.parse(await readFile(fichier, 'utf8')));
    if (
      resultat?.depot === tete.depot &&
      resultat.tete === tete.tete &&
      // D77.5-w : un résultat d'un autre main est relancé, bilan et revue n'en mélangent jamais deux.
      resultat.main === tete.main &&
      resultat.empreinte === tete.empreinte &&
      resultat.job === job &&
      resultatDepotDefinitif(resultat)
    ) {
      return resultat;
    }
  } catch {
    // Un résultat absent ou illisible doit être rejugé.
  }
  return null;
}

export function conclusionBilan(resultats: readonly ResultatDepot[]): ConclusionBilanDepot {
  if (resultats.some(({ conclusion }) => conclusion === 'failure')) return 'failure';
  if (resultats.some(({ conclusion }) => conclusion === 'action_required'))
    return 'action_required';
  return 'success';
}

function estConclusionBilan(valeur: unknown): valeur is ConclusionBilanDepot {
  return valeur === 'success' || valeur === 'failure' || valeur === 'action_required';
}

const CHAMPS_BILAN = [
  'schema',
  'depot',
  'tete',
  'main',
  'empreinte',
  'jobs',
  'conclusion',
] as const satisfies readonly (keyof BilanDepot)[];

export function validerBilanDepot(entree: unknown): BilanDepot | null {
  if (!entree || typeof entree !== 'object' || Array.isArray(entree)) return null;
  if (
    Reflect.ownKeys(entree).length !== CHAMPS_BILAN.length ||
    !CHAMPS_BILAN.every((champ) => Object.hasOwn(entree, champ))
  )
    return null;
  const { schema, depot, tete, main, empreinte, jobs, conclusion } = entree as Record<
    string,
    unknown
  >;
  if (
    schema !== 'aid-ci-bilan-depot/1' ||
    typeof depot !== 'string' ||
    typeof tete !== 'string' ||
    !SHA_RE.test(tete) ||
    typeof main !== 'string' ||
    !SHA_RE.test(main) ||
    typeof empreinte !== 'string' ||
    !SHA_RE.test(empreinte) ||
    !Array.isArray(jobs) ||
    jobs.length === 0 ||
    !jobs.every((job) => typeof job === 'string') ||
    !estConclusionBilan(conclusion)
  )
    return null;
  return { schema, depot, tete, main, empreinte, jobs: jobs as string[], conclusion };
}

/** La revue par défaut : lue sur le dépôt inscrit de la tête, illisible s'il n'est pas inscrit. */
async function revueParDefaut(
  config: ConfigSuperviseur,
  tete: TeteDepot,
  signal?: AbortSignal,
): Promise<RevueDepot> {
  const depot = config.depots?.find(({ id }) => id === tete.depot);
  if (!depot) return REVUE_ILLISIBLE;
  return lireRevue(
    {
      depot: depot.url,
      idPrive: depot.prive ? depot.id : undefined,
      chemin: config.chemin,
      travail: config.travailDeclarations ?? tmpdir(),
    },
    tete.main,
    tete.tete,
    signal,
  );
}

/**
 * Écrit `_revue.json` à côté de `bilan.json` (D77.5-n, D77.5-q), sauf si une revue valide, de
 * même identité et lisible y est déjà. Un calcul qui échoue ou rend une revue invalide s'écrit
 * comme une revue illisible : jamais d'absence silencieuse, jamais de levée. Rend `false` si
 * l'écriture échoue (D77.5-u) : le jugement suivant retente. Limite (D77.5-ab) : si c'est la
 * suppression de l'ancienne revue qui échoue (par exemple attribut immuable, montage en lecture
 * seule ou erreur d'entrée-sortie), cette ancienne revue, de même identité, reste publiable
 * pendant le report.
 */
async function assurerRevue(
  config: ConfigSuperviseur,
  tete: TeteDepot,
  signal?: AbortSignal,
): Promise<boolean> {
  const dossier = dossierEmpreinteDepot(config, tete);
  const identite = {
    depot: tete.depot,
    tete: tete.tete,
    main: tete.main,
    empreinte: tete.empreinte,
  };
  try {
    const stockee = validerRevueStockee(
      JSON.parse(await readFile(join(dossier, '_revue.json'), 'utf8')),
    );
    if (
      stockee?.depot === identite.depot &&
      stockee.tete === identite.tete &&
      stockee.main === identite.main &&
      stockee.empreinte === identite.empreinte &&
      !stockee.illisible
    ) {
      return true;
    }
  } catch {
    // Une revue absente ou illisible est calculée.
  }
  let revue: RevueDepot;
  try {
    const calculee = await (config.calculerRevue
      ? config.calculerRevue(tete, signal)
      : revueParDefaut(config, tete, signal));
    revue = validerRevue(calculee) ?? REVUE_ILLISIBLE;
  } catch {
    revue = REVUE_ILLISIBLE;
  }
  try {
    // D77.5-y : l'ancienne revue disparaît d'abord ; si l'écriture échoue après la suppression,
    // aucune revue de cette identité ne reste publiable. Si la suppression elle-même échoue
    // (attribut immuable, lecture seule, erreur d'E/S), l'ancienne revue reste publiable
    // pendant le report (D77.5-ab).
    await rm(join(dossier, '_revue.json'), { force: true });
    await ecrireAtomique(dossier, '_revue.json', {
      schema: SCHEMA_REVUE_DEPOT,
      ...identite,
      chemins: revue.chemins,
      trop_large: revue.trop_large,
      illisible: revue.illisible,
    });
  } catch {
    // Texte fixe : aucun chemin du disque, aucun contenu venu du dépôt.
    console.warn(AVERTISSEMENT_REVUE);
    return false;
  }
  return true;
}

/**
 * Le bilan complet de la tête (D77.5-aa), ou `null` : un bilan valide de même dépôt, tête et
 * empreinte, dont les jobs sont exactement ceux de la déclaration, dont chaque résultat est
 * définitif et porte le main DU BILAN, et dont la conclusion concorde avec ces résultats.
 */
async function lireBilanComplet(
  config: ConfigSuperviseur,
  tete: TeteDepot,
): Promise<{ main: string; resultats: ResultatDepot[] } | null> {
  let bilan: BilanDepot | null;
  try {
    bilan = validerBilanDepot(
      JSON.parse(await readFile(join(dossierEmpreinteDepot(config, tete), 'bilan.json'), 'utf8')),
    );
  } catch {
    return null;
  }
  if (
    bilan?.depot !== tete.depot ||
    bilan.tete !== tete.tete ||
    bilan.empreinte !== tete.empreinte ||
    bilan.jobs.length !== tete.jobs.length ||
    !bilan.jobs.every((job, i) => job === tete.jobs[i]!.nom)
  ) {
    return null;
  }
  const resultats: ResultatDepot[] = [];
  for (const job of bilan.jobs) {
    const stocke = await lireResultatDepotDefinitif(config, { ...tete, main: bilan.main }, job);
    if (!stocke) return null;
    resultats.push(stocke);
  }
  if (conclusionBilan(resultats) !== bilan.conclusion) return null;
  return { main: bilan.main, resultats };
}

/**
 * Juge une tête de dépôt inscrit : les jobs de la déclaration dans l'ordre, un résultat par job,
 * puis le bilan de tête dès que tous les résultats sont définitifs.
 * `suivi.revueEcrite` passe à `false` si `_revue.json` n'a pas pu être écrit (D77.5-u).
 */
export async function jugerTeteDepot(
  tete: TeteDepot,
  config: ConfigSuperviseur,
  signal?: AbortSignal,
  suivi?: { revueEcrite: boolean },
): Promise<ResultatDepot[]> {
  // D77.5-aa : un bilan complet est final, quel que soit le main courant. Aucun job n'est
  // relancé, le bilan garde son main, et la revue manquante se calcule contre CE main.
  const complet = await lireBilanComplet(config, tete);
  if (complet) {
    const ecrite = await assurerRevue(config, { ...tete, main: complet.main }, signal);
    if (suivi) suivi.revueEcrite = ecrite;
    return complet.resultats;
  }
  const resultats: ResultatDepot[] = [];
  for (const job of tete.jobs) {
    const stocke = await lireResultatDepotDefinitif(config, tete, job.nom);
    if (stocke) {
      resultats.push(stocke);
      continue;
    }
    const instance = nomInstanceDepot({ ...tete, job: job.nom });
    const depot = config.depots?.find(({ id }) => id === tete.depot);
    const remise = config.remise ?? REMISE;
    const execution = await executerUnite(
      nomUniteDepot(instance),
      job.delaiMinutes,
      config,
      signal,
      depot?.prive
        ? {
            fichier: join(remise, `${instance}.bundle`),
            preparer: () =>
              preparerBundle(
                {
                  depot: depot.url,
                  idPrive: depot.id,
                  chemin: config.chemin,
                  travail: config.travailDeclarations ?? tmpdir(),
                },
                remise,
                instance,
                signal,
              ),
          }
        : undefined,
    );
    const { bilan, invocation, journal, arretEnEchec, debut, fin } = execution;
    const resultat = await ecrireResultatDepot(config, tete, {
      schema: 'aid-ci-resultat-depot/1',
      depot: tete.depot,
      tete: tete.tete,
      main: tete.main,
      empreinte: tete.empreinte,
      job: job.nom,
      ...bilan,
      debut,
      fin,
      invocation,
      journal,
    });
    // Empêche le prochain démarrage si l’arrêt du job reste incertain.
    if (arretEnEchec) throw new Error(bilan.raison);
    resultats.push(resultat);
  }
  if (resultats.length === tete.jobs.length && resultats.every(resultatDepotDefinitif)) {
    const bilan: BilanDepot = {
      schema: 'aid-ci-bilan-depot/1',
      depot: tete.depot,
      tete: tete.tete,
      main: tete.main,
      empreinte: tete.empreinte,
      jobs: resultats.map(({ job }) => job),
      conclusion: conclusionBilan(resultats),
    };
    // Même discipline que `ecrireResultat` : un bilan invalide ne s'écrit pas, il échoue fort.
    const valide = validerBilanDepot(bilan);
    if (!valide) throw new Error('Bilan de CI invalide');
    await ecrireAtomique(dossierEmpreinteDepot(config, tete), 'bilan.json', valide);
    // La revue (77.5.1) ne change ni l'exécution des jobs ni leur conclusion.
    const ecrite = await assurerRevue(config, tete, signal);
    if (suivi) suivi.revueEcrite = ecrite;
  }
  return resultats;
}

export async function tour(
  etat: Etat,
  config: ConfigSuperviseur,
  signal?: AbortSignal,
  entretenir?: (tetes: ReadonlySet<string>) => Promise<void>,
) {
  let sortie: string;
  try {
    sortie = await outil(
      config,
      'git',
      ['ls-remote', '--', config.depot, 'refs/pull/*/head', 'refs/heads/*'],
      signal,
    );
  } catch {
    return { etat, actions: [] };
  }
  const tetes = tetesAJuger(sortie);
  if (entretenir && !signal?.aborted) await entretenir(new Set(tetes.map(({ sha }) => sha)));
  return decider(etat, tetes, (config.maintenant ?? Date.now)());
}

/** La lecture de déclaration retenue pour un dépôt, valable tant que le SHA de main vu ne change pas. */
interface CacheDeclaration {
  readonly mainVu: string;
  readonly jobs: readonly { readonly nom: string; readonly delaiMinutes: number }[] | null;
  readonly main: string;
  readonly empreinte: string;
}

/**
 * Les derniers candidats connus d'une voie de découverte (aidboard ou un dépôt inscrit). Une panne
 * de découverte les reprend tels quels pour le tour : la voie garde ses fils au lieu de
 * disparaître, et le jugement actif n'est pas annulé.
 */
interface VoieMemorisee {
  readonly candidats: readonly Candidat[];
  readonly tetes: ReadonlyMap<string, TeteDepot>;
  /** Vrai si le plafond de branches tronquait déjà au dernier tour découvert sans panne. */
  readonly tronquee: boolean;
}

const VOIE_AIDBOARD = 'aidboard';
const VOIE_VIDE: VoieMemorisee = { candidats: [], tetes: new Map(), tronquee: false };

/** Reprend les derniers candidats connus d'une voie dont la découverte est en panne ce tour. */
function reprendreVoie(
  derniers: ReadonlyMap<string, VoieMemorisee>,
  voie: string,
  candidats: Candidat[],
  tetes: Map<string, TeteDepot>,
): void {
  const memoire = derniers.get(voie);
  // Une voie jamais découverte n'apporte rien.
  if (!memoire) return;
  candidats.push(...memoire.candidats);
  for (const [cle, tete] of memoire.tetes) tetes.set(cle, tete);
}

interface TourCommun {
  readonly etat: EtatCommun;
  readonly actions: readonly (Candidat & { readonly type: 'annuler' | 'juger' })[];
  /** Les têtes de dépôt inscrit à juger, par clé de file. */
  readonly tetes: ReadonlyMap<string, TeteDepot>;
  /** Les clés candidates de ce tour, toutes voies confondues. */
  readonly cles: ReadonlySet<string>;
  /** Les têtes courantes d'aidboard, ou `null` si sa découverte a échoué ce tour. */
  readonly tetesAidboard: ReadonlySet<string> | null;
  /** Les têtes courantes de chaque dépôt inscrit découvert sans panne ce tour. */
  readonly tetesParDepot: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Un tour de la file commune (DM153) : les têtes de PR d'aidboard et les branches au préfixe de
 * chaque dépôt inscrit. Une panne git saute la voie concernée sans bloquer les autres.
 */
async function tourCommun(
  etat: EtatCommun,
  config: ConfigSuperviseur,
  cache: Map<string, CacheDeclaration>,
  derniers: Map<string, VoieMemorisee>,
  signal?: AbortSignal,
): Promise<TourCommun> {
  const candidats: Candidat[] = [];
  const tetes = new Map<string, TeteDepot>();
  const tetesParDepot = new Map<string, ReadonlySet<string>>();

  let tetesAidboard: ReadonlySet<string> | null = null;
  try {
    const sortie = await outil(
      config,
      'git',
      ['ls-remote', '--', config.depot, 'refs/pull/*/head', 'refs/heads/*'],
      signal,
    );
    const decouvertes = tetesAJuger(sortie);
    tetesAidboard = new Set(decouvertes.map(({ sha }) => sha));
    const siens = decouvertes.map(({ pr, sha }) => ({ fil: `aidboard#${pr}`, cle: sha }));
    candidats.push(...siens);
    derniers.set(VOIE_AIDBOARD, { candidats: siens, tetes: new Map(), tronquee: false });
  } catch {
    // Une panne de la découverte d'aidboard ne bloque pas les dépôts inscrits, et ne lui fait pas
    // perdre ses fils : elle reprend ses derniers candidats connus pour ce tour.
    reprendreVoie(derniers, VOIE_AIDBOARD, candidats, tetes);
  }

  for (const depot of config.depots ?? []) {
    if (signal?.aborted) break;
    const prefixe = depot.prefixe ?? PREFIXE_DEPOT_DEFAUT;
    const voie = `depot:${depot.id}`;
    let decouverte;
    try {
      const sortie = await outil(
        config,
        'git',
        ['ls-remote', '--', depot.url, 'refs/heads/main', `refs/heads/${prefixe}*`],
        signal,
        depot.prive ? depot.id : undefined,
      );
      decouverte = tetesDepot(sortie, prefixe);
    } catch {
      if (depot.prive && !signal?.aborted) console.warn('Découverte du dépôt privé en échec');
      // Panne de découverte : la voie garde ses derniers candidats connus, et n'est pas purgée
      // ce tour-ci faute de connaître ses têtes courantes.
      reprendreVoie(derniers, voie, candidats, tetes);
      continue;
    }
    const { main: mainVu, branches } = decouverte;
    if (!mainVu) {
      // Lecture réussie : sans main, il n'y a plus de déclaration, donc plus de candidat.
      derniers.set(voie, VOIE_VIDE);
      continue;
    }

    let lecture = cache.get(depot.id);
    if (lecture?.mainVu !== mainVu) {
      let resultat;
      try {
        resultat = await lireDeclaration(
          {
            depot: depot.url,
            idPrive: depot.prive ? depot.id : undefined,
            chemin: config.chemin,
            travail: config.travailDeclarations ?? tmpdir(),
          },
          signal,
        );
      } catch {
        if (depot.prive && !signal?.aborted)
          console.warn('Lecture de la déclaration privée en échec');
        // Panne de lecture : la voie garde ses derniers candidats connus, sans rien retenir
        // en cache, et sans purge faute d'une vue sûre de ses têtes.
        reprendreVoie(derniers, voie, candidats, tetes);
        continue;
      }
      lecture =
        resultat.etat === 'valide'
          ? {
              mainVu,
              jobs: resultat.declaration.jobs.map(({ nom, delaiMinutes }) => ({
                nom,
                delaiMinutes,
              })),
              main: resultat.main,
              empreinte: resultat.empreinte,
            }
          : { mainVu, jobs: null, main: resultat.main, empreinte: '' };
      // Le SHA vraiment lu peut différer de celui vu par `ls-remote` (merge entre les deux) :
      // n'indexer la lecture que si les deux coïncident, sinon relire au tour suivant.
      if (resultat.main === mainVu) cache.set(depot.id, lecture);
      // Un seul avertissement par SHA de main, et jamais le contenu du fichier lu.
      if (!lecture.jobs)
        console.warn(`${AVERTISSEMENT_DECLARATION} ${depot.prive ? 'privé' : depot.id}`);
    }
    // La découverte de ce dépôt a abouti : sa purge peut avoir lieu, quoi qu'il arrive ailleurs.
    tetesParDepot.set(depot.id, new Set(branches.map(({ sha }) => sha)));
    if (!lecture.jobs) {
      derniers.set(voie, VOIE_VIDE);
      continue;
    }

    const plafond = config.maxBranchesParDepot ?? MAX_BRANCHES_PAR_DEPOT_DEFAUT;
    const ignorees = Math.max(0, branches.length - plafond);
    // Un seul avertissement par dépôt tant que le dépassement dure, et jamais un nom de branche.
    if (ignorees > 0 && !derniers.get(voie)?.tronquee)
      console.warn(`${AVERTISSEMENT_PLAFOND} ${depot.prive ? 'privé' : depot.id} : ${ignorees}`);
    const siens: Candidat[] = [];
    const siennes = new Map<string, TeteDepot>();
    for (const { branche, sha } of branches.slice(0, plafond)) {
      const cle = `${depot.id}:${sha}:${lecture.empreinte}`;
      siens.push({ fil: `${depot.id}:${branche}`, cle });
      siennes.set(cle, {
        depot: depot.id,
        tete: sha,
        main: lecture.main,
        empreinte: lecture.empreinte,
        jobs: lecture.jobs,
      });
    }
    candidats.push(...siens);
    for (const [cle, tete] of siennes) tetes.set(cle, tete);
    derniers.set(voie, { candidats: siens, tetes: siennes, tronquee: ignorees > 0 });
  }

  const decision = deciderCommun(etat, candidats, (config.maintenant ?? Date.now)());
  const cles = new Set(candidats.map(({ cle }) => cle));
  return { ...decision, tetes, cles, tetesAidboard, tetesParDepot };
}

/** Vrai si le dossier ne contient que des fichiers, tous antérieurs à la limite. */
async function dossierDepotPurgeable(dossier: string, limite: number): Promise<boolean> {
  let vu = false;
  for (const entree of await readdir(dossier, { withFileTypes: true, recursive: true })) {
    if (entree.isDirectory()) continue;
    if (!entree.isFile()) return false;
    vu = true;
    if ((await lstat(join(entree.parentPath, entree.name))).mtimeMs >= limite) return false;
  }
  // Un dossier sans fichier se juge sur son propre âge, sinon il ne partirait jamais.
  if (!vu) return (await lstat(dossier)).mtimeMs < limite;
  return vu;
}

/** Décompose une clé de file de dépôt inscrit, `<id>:<tête>:<empreinte>` ; `null` pour aidboard. */
function decomposerCleDepot(cle: string): { depot: string; tete: string } | null {
  const morceaux = cle.split(':');
  if (morceaux.length !== 3) return null;
  const [depot, tete, empreinte] = morceaux as [string, string, string];
  if (!SHA_RE.test(tete) || !SHA_RE.test(empreinte)) return null;
  return { depot, tete };
}

/**
 * Purge des résultats des dépôts inscrits (D77.4-t) : une tête qui n'est plus courante et dont
 * tous les fichiers ont plus de 30 jours. Les têtes actives sont conservées.
 */
async function purgerDepots(
  config: ConfigSuperviseur,
  tetesParDepot: ReadonlyMap<string, ReadonlySet<string>>,
  maintenant: number,
  cleActive?: string,
  jours = 30,
): Promise<void> {
  const limite = maintenant - jours * JOUR_MS;
  if (!Number.isFinite(limite) || jours < 0) throw new Error('Durée de rétention invalide');
  // La tête en cours de jugement est protégée, comme `avant.active` l'est pour aidboard.
  const active = cleActive ? decomposerCleDepot(cleActive) : null;
  for (const [id, tetesActuelles] of tetesParDepot) {
    const racine = join(config.resultats, 'depots', id);
    let entrees;
    try {
      entrees = await readdir(racine, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entree of entrees) {
      const tete = entree.name;
      if (!entree.isDirectory() || !SHA_RE.test(tete) || tetesActuelles.has(tete)) continue;
      if (active?.depot === id && active.tete === tete) continue;
      const dossier = join(racine, tete);
      if (await dossierDepotPurgeable(dossier, limite)) await rm(dossier, { recursive: true });
    }
  }
}

async function reprendre(config: ConfigSuperviseur): Promise<EtatCommun> {
  await mkdir(config.resultats, { recursive: true, mode: 0o700 });
  const terminees = new Set<string>();
  for (const entree of await readdir(config.resultats, { withFileTypes: true })) {
    const sha = entree.name;
    if (!entree.isDirectory() || !SHA_RE.test(sha)) continue;
    const complets = await Promise.all(
      JOBS.map(({ cle }) => lireResultatDefinitif(config, sha, cle)),
    );
    if (complets.every(Boolean)) terminees.add(sha);
  }
  // Aucune clé de dépôt n'est terminée d'office : chaque tête courante est jugée de nouveau
  // (D77.4-x, révisé par D77.5-w). Un bilan complet est final et ne relance aucune unité
  // (D77.5-aa) ; sinon `jugerTeteDepot` ne réutilise que les résultats définitifs du même main
  // (D77.5-w) et relance les autres.
  return { ...etatInitialCommun(), terminees };
}

export async function superviser(config: ConfigSuperviseur, signal: AbortSignal): Promise<void> {
  let etat = await reprendre(config);
  let prochainePurgeBundles = -Infinity;
  let prochainePurge = -Infinity;
  const maintenant = config.maintenant ?? Date.now;
  let jugement: { controleur: AbortController; fin: Promise<void> } | undefined;
  const arret = new AbortController();
  const signalBoucle = AbortSignal.any([signal, arret.signal]);
  let echec: { erreur: unknown } | undefined;
  const cacheDeclarations = new Map<string, CacheDeclaration>();
  const derniersCandidats = new Map<string, VoieMemorisee>();
  const prochainePurgeDepot = new Map<string, number>();
  // M3.3 : la fin du jugement actif réveille la pause pour enchaîner aussitôt le tour suivant.
  // Le contrôleur est réarmé à chaque tour ; un réveil arrivé hors pause est retenu par le
  // drapeau, sinon il serait perdu et la boucle attendrait un intervalle entier pour rien.
  let reveilCourant: AbortController | undefined;
  let reveilEnAttente = false;
  const reveiller = (): void => {
    reveilEnAttente = true;
    reveilCourant?.abort();
  };
  // Clés déjà signalées par l'alarme d'attente, bornées aux clés candidates de chaque tour.
  const alarmees = new Set<string>();
  try {
    while (!signalBoucle.aborted) {
      const avant = etat;
      const decision = await tourCommun(
        avant,
        config,
        cacheDeclarations,
        derniersCandidats,
        signalBoucle,
      );
      // Chaque voie purge à son propre rythme, selon la seule réussite de SA découverte.
      const date = maintenant();
      if (date >= prochainePurgeBundles && config.remise) {
        prochainePurgeBundles = date + JOUR_MS;
        await purgerBundles(config.remise, date).catch(() =>
          console.warn('Purge des bundles en échec'),
        );
      }
      if (decision.tetesAidboard && date >= prochainePurge) {
        prochainePurge = date + JOUR_MS;
        const aConserver = new Set(decision.tetesAidboard);
        if (avant.active && SHA_RE.test(avant.active.cle)) aConserver.add(avant.active.cle);
        try {
          await purger(config.resultats, aConserver, date);
        } catch {
          console.warn('Purge des résultats de CI en échec');
        }
      }
      const depotsAPurger = new Map<string, ReadonlySet<string>>();
      for (const [id, tetesActuelles] of decision.tetesParDepot) {
        if (date < (prochainePurgeDepot.get(id) ?? -Infinity)) continue;
        prochainePurgeDepot.set(id, date + JOUR_MS);
        depotsAPurger.set(id, tetesActuelles);
      }
      if (depotsAPurger.size > 0) {
        try {
          await purgerDepots(config, depotsAPurger, date, avant.active?.cle);
        } catch {
          console.warn('Purge des résultats de CI en échec');
        }
      }
      const seuilAlarme = config.alarmeAttenteMs ?? ALARME_ATTENTE_MS_DEFAUT;
      // On ne signale que la plus ancienne attente (lab) : elle est choisie parmi toutes les clés
      // au-delà du seuil, PUIS dédupliquée. Tant qu'elle reste la plus ancienne, rien d'autre
      // n'est signalé ; une clé déjà signalée ne l'est jamais deux fois (review Codex).
      let plusAncienne: { fil: string; cle: string; depuis: number } | undefined;
      for (const [fil, { cle, depuis }] of decision.etat.vus) {
        if (etat.terminees.has(cle)) continue;
        if (etat.active?.cle === cle || decision.etat.active?.cle === cle) continue;
        if (date - depuis <= seuilAlarme) continue;
        if (!plusAncienne || depuis < plusAncienne.depuis) plusAncienne = { fil, cle, depuis };
      }
      if (plusAncienne && !alarmees.has(plusAncienne.cle)) {
        alarmees.add(plusAncienne.cle);
        // Texte fixe : la voie et l'attente, jamais un contenu venu du dépôt.
        const voie = config.depots?.some(
          ({ id, prive }) => prive && plusAncienne.fil.startsWith(`${id}:`),
        )
          ? 'privée'
          : plusAncienne.fil;
        console.warn(
          `${AVERTISSEMENT_ATTENTE} ${voie} : ` +
            `${Math.floor((date - plusAncienne.depuis) / 60_000)} min`,
        );
      }
      for (const cle of alarmees) if (!decision.cles.has(cle)) alarmees.delete(cle);
      if (signalBoucle.aborted) break;
      if (etat === avant) {
        for (const action of decision.actions) {
          if (action.type === 'annuler') {
            jugement?.controleur.abort();
            await jugement?.fin;
          }
        }
        if (signalBoucle.aborted) break;
        // La mémoire du tour ne garde que les clés encore candidates, plus celle en jugement.
        const clesDuTour = new Set(decision.cles);
        if (avant.active) clesDuTour.add(avant.active.cle);
        const { terminees, aReessayerApres } = restreindre(etat, clesDuTour);
        etat = { ...decision.etat, terminees, aReessayerApres };
        for (const action of decision.actions) {
          if (action.type !== 'juger') continue;
          const controleur = new AbortController();
          const signalJugement = AbortSignal.any([signalBoucle, controleur.signal]);
          const teteDepot = decision.tetes.get(action.cle);
          const suivi = { revueEcrite: true };
          const juge = teteDepot
            ? jugerTeteDepot(teteDepot, config, signalJugement, suivi)
            : jugerTete(action.cle, config, signalJugement);
          const fin = juge
            .then((resultats: readonly Bilan[]) => {
              // Annulée par un nouveau push : l'actif est libéré par le tour, mais la clé n'est
              // pas terminée — la branche qui y revient doit être jugée.
              if (resultats.some(estAnnule)) {
                reveiller();
                return;
              }
              if (resultats.some(attendPlace)) {
                // Report : surtout pas de réveil. Le jugement a rendu la main aussitôt, et un
                // délai de réessai court relancerait la découverte git sans la moindre pause —
                // le tour suivant attend `intervalleMs`, comme avant.
                etat = reporter(
                  etat,
                  action.cle,
                  maintenant() + (config.delaiReessaiDisqueMs ?? 600_000),
                );
                return;
              }
              if (!suivi.revueEcrite) {
                // D77.5-u : la revue n'a pas pu être écrite, la tête n'est pas terminée. Elle est
                // rejugée après le délai de réessai. Son bilan, complet, est final : aucun job
                // relancé, même si main a avancé (D77.5-aa, D77.5-n) ; un bilan incomplet suit
                // D77.5-w, qui a remplacé D77.4-x. Le délai laisse passer les autres têtes si
                // l'écriture échoue encore.
                // D77.5-x : elle repasse derrière les candidats déjà en attente, son ancienneté
                // d'ordonnancement étant remise à l'instant du report.
                etat = reporter(
                  etat,
                  action.cle,
                  maintenant() + (config.delaiReessaiDisqueMs ?? 600_000),
                  maintenant(),
                );
                return;
              }
              etat = terminer(etat, action.cle);
              reveiller();
            })
            .catch((erreur: unknown) => {
              reveiller();
              echec = { erreur };
              arret.abort();
            });
          jugement = { controleur, fin };
        }
      }
      if (reveilEnAttente) {
        reveilEnAttente = false;
      } else {
        reveilCourant = new AbortController();
        await pause(
          config.intervalleMs ?? 60_000,
          AbortSignal.any([signalBoucle, reveilCourant.signal]),
        );
        reveilCourant = undefined;
        reveilEnAttente = false;
      }
    }
  } finally {
    jugement?.controleur.abort();
    await jugement?.fin;
  }
  if (echec) throw echec.erreur;
}
