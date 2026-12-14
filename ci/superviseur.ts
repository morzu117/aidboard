import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { promisify } from 'node:util';
import { tetesAJuger } from './decouverte.js';
import { placeSuffisante } from './disque.js';
import { decider, etatInitial, reporter, terminer } from './file.js';
import { nomInstance, nomUnite, SHA_RE } from './instance.js';
import { JOBS, type CleJob } from './jobs.js';
import { finJournal } from './journal.js';
import { JOUR_MS, purger } from './purge.js';
import { validerResultat, type Resultat } from './resultat.js';
import { INVOCATION_RE, verdictUnite } from './verdict.js';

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
}

export { purger } from './purge.js';

type Bilan = Pick<Resultat, 'conclusion' | 'raison'>;
type Etat = ReturnType<typeof etatInitial>;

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

export async function jugerJob(
  sha: string,
  cle: CleJob,
  config: ConfigSuperviseur,
  signal?: AbortSignal,
): Promise<Resultat> {
  const unite = nomUnite(nomInstance(sha, cle));
  const job = JOBS.find((candidat) => candidat.cle === cle)!;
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
    const limite = maintenant() + job.delaiMinutes * 60_000 + (config.margeDelaiMs ?? 30 * 60_000);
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
  const resultat = await ecrireResultat(config, {
    schema: 'aid-ci-resultat/1',
    sha,
    cle,
    nomCheck: job.nomCheck,
    ...bilan,
    debut: new Date(debut).toISOString(),
    fin: new Date(Math.max(debut, maintenant())).toISOString(),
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

async function reprendre(config: ConfigSuperviseur): Promise<Etat> {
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
  return { ...etatInitial(), terminees };
}

export async function superviser(config: ConfigSuperviseur, signal: AbortSignal): Promise<void> {
  let etat = await reprendre(config);
  let prochainePurge = -Infinity;
  const maintenant = config.maintenant ?? Date.now;
  let jugement: { controleur: AbortController; fin: Promise<void> } | undefined;
  const arret = new AbortController();
  const signalBoucle = AbortSignal.any([signal, arret.signal]);
  let echec: { erreur: unknown } | undefined;
  try {
    while (!signalBoucle.aborted) {
      const avant = etat;
      const decision = await tour(avant, config, signalBoucle, async (tetes) => {
        const date = maintenant();
        if (date < prochainePurge) return;
        prochainePurge = date + JOUR_MS;
        const aConserver = new Set(tetes);
        if (avant.active) aConserver.add(avant.active.sha);
        try {
          await purger(config.resultats, aConserver, date);
        } catch {
          console.warn('Purge des résultats de CI en échec');
        }
      });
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
          const fin = jugerTete(
            action.sha,
            config,
            AbortSignal.any([signalBoucle, controleur.signal]),
          )
            .then((resultats) => {
              etat = resultats.some(attendPlace)
                ? reporter(
                    etat,
                    action.sha,
                    maintenant() + (config.delaiReessaiDisqueMs ?? 600_000),
                  )
                : terminer(etat, action.sha);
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
