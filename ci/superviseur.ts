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
  terminer,
  type Candidat,
} from './file-commune.js';
import { nomInstance, nomUnite, SHA_RE } from './instance.js';
import { nomInstanceDepot, nomUniteDepot } from './instance.js';
import { JOBS, type CleJob } from './jobs.js';
import { finJournal } from './journal.js';
import { lireDeclaration } from './lecture-declaration.js';
import { JOUR_MS, purger } from './purge.js';
import { validerResultat, type Resultat } from './resultat.js';
import { validerResultatDepot, type ResultatDepot } from './resultat-depot.js';
import { INVOCATION_RE, verdictUnite } from './verdict.js';

/** Un dépôt inscrit (DM157) : son identifiant court, son URL et le préfixe de ses branches. */
interface DepotInscrit {
  readonly id: string;
  readonly url: string;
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
interface BilanDepot {
  readonly schema: 'aid-ci-bilan-depot/1';
  readonly depot: string;
  readonly tete: string;
  readonly main: string;
  readonly empreinte: string;
  readonly jobs: readonly string[];
  readonly conclusion: ConclusionBilanDepot;
}

const PREFIXE_DEPOT_DEFAUT = 'aid/';
const MAX_BRANCHES_PAR_DEPOT_DEFAUT = 20;
const AVERTISSEMENT_DECLARATION = 'Déclaration de CI absente ou invalide sur main du dépôt';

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
  maxBranchesParDepot?: number;
}

export { purger } from './purge.js';

type Bilan = Pick<Resultat, 'conclusion' | 'raison'>;
type Etat = ReturnType<typeof etatInitial>;
type EtatCommun = ReturnType<typeof etatInitialCommun>;

export const RAISON_PLACE_DISQUE = 'Place disque insuffisante';

export function attendPlace(resultat: Bilan): boolean {
  return resultat.conclusion === 'action_required' && resultat.raison === RAISON_PLACE_DISQUE;
}

const executer = promisify(execFile);
const CHAMPS = 'InvocationID,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus';

async function outil(
  config: ConfigSuperviseur,
  nom: 'git' | 'systemctl' | 'journalctl',
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const env: NodeJS.ProcessEnv = { PATH: config.chemin, LC_ALL: 'C' };
  if (nom === 'git') {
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
  if (invocation) {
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

function conclusionBilan(resultats: readonly ResultatDepot[]): ConclusionBilanDepot {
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

function validerBilanDepot(entree: unknown): BilanDepot | null {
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

async function lireBilanDepot(
  config: ConfigSuperviseur,
  depot: string,
  tete: string,
  empreinte: string,
): Promise<BilanDepot | null> {
  try {
    const fichier = join(dossierTeteDepot(config, depot, tete), empreinte, 'bilan.json');
    const bilan = validerBilanDepot(JSON.parse(await readFile(fichier, 'utf8')));
    if (bilan?.depot === depot && bilan.tete === tete && bilan.empreinte === empreinte)
      return bilan;
  } catch {
    // Un bilan absent ou illisible vaut une tête à juger de nouveau.
  }
  return null;
}

/**
 * Juge une tête de dépôt inscrit : les jobs de la déclaration dans l'ordre, un résultat par job,
 * puis le bilan de tête dès que tous les résultats sont définitifs.
 */
export async function jugerTeteDepot(
  tete: TeteDepot,
  config: ConfigSuperviseur,
  signal?: AbortSignal,
): Promise<ResultatDepot[]> {
  const resultats: ResultatDepot[] = [];
  for (const job of tete.jobs) {
    const stocke = await lireResultatDepotDefinitif(config, tete, job.nom);
    if (stocke) {
      resultats.push(stocke);
      continue;
    }
    const execution = await executerUnite(
      nomUniteDepot(
        nomInstanceDepot({ depot: tete.depot, tete: tete.tete, main: tete.main, job: job.nom }),
      ),
      job.delaiMinutes,
      config,
      signal,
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
    await ecrireAtomique(dossierEmpreinteDepot(config, tete), 'bilan.json', bilan);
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

interface TourCommun {
  readonly etat: EtatCommun;
  readonly actions: readonly (Candidat & { readonly type: 'annuler' | 'juger' })[];
  /** Les têtes de dépôt inscrit à juger, par clé de file. */
  readonly tetes: ReadonlyMap<string, TeteDepot>;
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
    for (const { pr, sha } of decouvertes) candidats.push({ fil: `aidboard#${pr}`, cle: sha });
  } catch {
    // Une panne de la découverte d'aidboard ne bloque pas les dépôts inscrits.
  }

  for (const depot of config.depots ?? []) {
    if (signal?.aborted) break;
    const prefixe = depot.prefixe ?? PREFIXE_DEPOT_DEFAUT;
    let decouverte;
    try {
      const sortie = await outil(
        config,
        'git',
        ['ls-remote', '--', depot.url, 'refs/heads/main', `refs/heads/${prefixe}*`],
        signal,
      );
      decouverte = tetesDepot(sortie, prefixe);
    } catch {
      // Une panne de git saute ce dépôt pour ce tour.
      continue;
    }
    const { main: mainVu, branches } = decouverte;
    if (!mainVu) continue;
    tetesParDepot.set(depot.id, new Set(branches.map(({ sha }) => sha)));

    let lecture = cache.get(depot.id);
    if (lecture?.mainVu !== mainVu) {
      let resultat;
      try {
        resultat = await lireDeclaration(
          {
            depot: depot.url,
            chemin: config.chemin,
            travail: config.travailDeclarations ?? tmpdir(),
          },
          signal,
        );
      } catch {
        // Une panne de git saute ce dépôt pour ce tour, sans rien retenir.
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
      cache.set(depot.id, lecture);
      // Un seul avertissement par SHA de main, et jamais le contenu du fichier lu.
      if (!lecture.jobs) console.warn(`${AVERTISSEMENT_DECLARATION} ${depot.id}`);
    }
    if (!lecture.jobs) continue;

    const plafond = config.maxBranchesParDepot ?? MAX_BRANCHES_PAR_DEPOT_DEFAUT;
    for (const { branche, sha } of branches.slice(0, plafond)) {
      const cle = `${depot.id}:${sha}:${lecture.empreinte}`;
      candidats.push({ fil: `${depot.id}:${branche}`, cle });
      tetes.set(cle, {
        depot: depot.id,
        tete: sha,
        main: lecture.main,
        empreinte: lecture.empreinte,
        jobs: lecture.jobs,
      });
    }
  }

  const decision = deciderCommun(etat, candidats, (config.maintenant ?? Date.now)());
  return { ...decision, tetes, tetesAidboard, tetesParDepot };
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
  return vu;
}

/**
 * Purge des résultats des dépôts inscrits (D77.4-t) : une tête qui n'est plus courante et dont
 * tous les fichiers ont plus de 30 jours. Les têtes actives sont conservées.
 */
async function purgerDepots(
  config: ConfigSuperviseur,
  tetesParDepot: ReadonlyMap<string, ReadonlySet<string>>,
  maintenant: number,
  jours = 30,
): Promise<void> {
  const limite = maintenant - jours * JOUR_MS;
  if (!Number.isFinite(limite) || jours < 0) throw new Error('Durée de rétention invalide');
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
      const dossier = join(racine, tete);
      if (await dossierDepotPurgeable(dossier, limite)) await rm(dossier, { recursive: true });
    }
  }
}

/** Les clés `<id>:<tête>:<empreinte>` dont le bilan stocké est valide : elles sont déjà jugées. */
async function reprendreDepots(config: ConfigSuperviseur): Promise<string[]> {
  const cles: string[] = [];
  const racine = join(config.resultats, 'depots');
  let depots;
  try {
    depots = await readdir(racine, { withFileTypes: true });
  } catch {
    return cles;
  }
  for (const entreeDepot of depots) {
    if (!entreeDepot.isDirectory()) continue;
    const depot = entreeDepot.name;
    let tetes;
    try {
      tetes = await readdir(join(racine, depot), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entreeTete of tetes) {
      const tete = entreeTete.name;
      if (!entreeTete.isDirectory() || !SHA_RE.test(tete)) continue;
      let empreintes;
      try {
        empreintes = await readdir(join(racine, depot, tete), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entreeEmpreinte of empreintes) {
        const empreinte = entreeEmpreinte.name;
        if (!entreeEmpreinte.isDirectory() || !SHA_RE.test(empreinte)) continue;
        if (await lireBilanDepot(config, depot, tete, empreinte)) {
          cles.push(`${depot}:${tete}:${empreinte}`);
        }
      }
    }
  }
  return cles;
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
  for (const cle of await reprendreDepots(config)) terminees.add(cle);
  return { ...etatInitialCommun(), terminees };
}

export async function superviser(config: ConfigSuperviseur, signal: AbortSignal): Promise<void> {
  let etat = await reprendre(config);
  let prochainePurge = -Infinity;
  const maintenant = config.maintenant ?? Date.now;
  let jugement: { controleur: AbortController; fin: Promise<void> } | undefined;
  const arret = new AbortController();
  const signalBoucle = AbortSignal.any([signal, arret.signal]);
  let echec: { erreur: unknown } | undefined;
  const cacheDeclarations = new Map<string, CacheDeclaration>();
  try {
    while (!signalBoucle.aborted) {
      const avant = etat;
      const decision = await tourCommun(avant, config, cacheDeclarations, signalBoucle);
      if (decision.tetesAidboard) {
        const date = maintenant();
        if (date >= prochainePurge) {
          prochainePurge = date + JOUR_MS;
          const aConserver = new Set(decision.tetesAidboard);
          if (avant.active && SHA_RE.test(avant.active.cle)) aConserver.add(avant.active.cle);
          try {
            await purger(config.resultats, aConserver, date);
          } catch {
            console.warn('Purge des résultats de CI en échec');
          }
          try {
            await purgerDepots(config, decision.tetesParDepot, date);
          } catch {
            console.warn('Purge des résultats de CI en échec');
          }
        }
      }
      if (signalBoucle.aborted) break;
      if (etat === avant) {
        for (const action of decision.actions) {
          if (action.type === 'annuler') {
            jugement?.controleur.abort();
            await jugement?.fin;
          }
        }
        if (signalBoucle.aborted) break;
        const { terminees, aReessayerApres } = etat;
        etat = { ...decision.etat, terminees, aReessayerApres };
        for (const action of decision.actions) {
          if (action.type !== 'juger') continue;
          const controleur = new AbortController();
          const signalJugement = AbortSignal.any([signalBoucle, controleur.signal]);
          const teteDepot = decision.tetes.get(action.cle);
          const juge = teteDepot
            ? jugerTeteDepot(teteDepot, config, signalJugement)
            : jugerTete(action.cle, config, signalJugement);
          const fin = juge
            .then((resultats: readonly Bilan[]) => {
              etat = resultats.some(attendPlace)
                ? reporter(
                    etat,
                    action.cle,
                    maintenant() + (config.delaiReessaiDisqueMs ?? 600_000),
                  )
                : terminer(etat, action.cle);
            })
            .catch((erreur: unknown) => {
              echec = { erreur };
              arret.abort();
            });
          jugement = { controleur, fin };
        }
      }
      await pause(config.intervalleMs ?? 60_000, signalBoucle);
    }
  } finally {
    jugement?.controleur.abort();
    await jugement?.fin;
  }
  if (echec) throw echec.erreur;
}
