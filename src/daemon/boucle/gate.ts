import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as attendre } from 'node:timers/promises';
import { produirePreuves } from '../../acceptation/preuve.js';
import { verifierAcceptation } from '../../acceptation/verifier.js';
import {
  BubblewrapIndisponible,
  envelopperCommande,
  type IsolationCommande,
} from '../isolation/lanceur.js';
import type { ConsignerGroupe } from './groupes.js';
import { environnementGate, gitBoucle } from './git.js';
import { commandeNpm, gitSujet, processusDansWorktree, verifierEchafaudage } from './controles.js';
import type { PasPlan } from './plan-structure.js';

interface OptionsGate {
  isolation?: IsolationCommande;
  signal?: AbortSignal;
  consignerGroupe?: ConsignerGroupe;
  depot: string;
  tete: string;
  go?: string;
  planStructure?: readonly PasPlan[];
  commande: string;
  verifierDepot?: () => Promise<string[]>;
  verifierMetadonnees?: () => Promise<string[]>;
  delaiMs: number;
  graceMs?: number;
  listerProcessus?: (depot: string) => Promise<number[]>;
  delaiAttenteMs?: number;
  journalMaxOctets?: number;
  acceptation?: Omit<Parameters<typeof produirePreuves>[0], 'depot'> & {
    verifier?: typeof verifierAcceptation;
    produire?: typeof produirePreuves;
  };
}

export interface ResultatGate {
  issue: 'pass' | 'fail' | 'cannot_evaluate';
  tete: string;
  codeSortie: number | null;
  dureeMs: number;
  journal: string;
  fichiersAcceptation?: string[];
  erreurIsolation?: string;
  changementsDepot?: string[];
  echafaudages?: { id: string; codeSortie: number | null; dureeMs: number }[];
}

async function attendreWorktree(
  depot: string,
  lister: (depot: string) => Promise<number[]>,
  delai: number,
): Promise<boolean> {
  const controle = new AbortController();
  const echeance = performance.now() + delai;
  async function sonder() {
    while (!controle.signal.aborted) {
      const pids = await lister(depot);
      if (performance.now() >= echeance || controle.signal.aborted) return false;
      if (!pids.length) return true;
      await attendre(50, undefined, { signal: controle.signal });
    }
    return false;
  }

  try {
    return await Promise.race([sonder(), attendre(delai, false, { signal: controle.signal })]);
  } finally {
    controle.abort();
  }
}

async function lireTete(depot: string): Promise<string | undefined> {
  const resultat = await gitSujet(depot, ['rev-parse', '--verify', '--end-of-options', 'HEAD']);
  return resultat.ok ? resultat.stdout : undefined;
}

function executerCommande(
  depot: string,
  programme: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  delai: number,
  grace: number,
  maximum: number,
  signal?: AbortSignal,
  consignerGroupe?: ConsignerGroupe,
  isolation?: IsolationCommande,
): Promise<{ codeSortie: number | null; journal: string }> {
  const lancement = isolation && envelopperCommande(isolation, programme, args, env);
  return new Promise<{ codeSortie: number | null; journal: string }>((rendre, rejeter) => {
    const enfant = spawn(lancement?.file ?? programme, lancement?.args ?? args, {
      cwd: depot,
      env: lancement?.env ?? env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let oublier: (() => void) | undefined;
    let restant = maximum;
    let octetsJournal = 0;
    let journal = '';
    let expire = false;
    let sorti = false;
    let terminee = false;
    let tuer: NodeJS.Timeout | undefined;

    for (const flux of [enfant.stdout, enfant.stderr]) {
      const decodeur = new StringDecoder('utf8');
      flux.on('data', (octets: Buffer) => {
        if (restant <= 0) return;
        const texte = decodeur.write(octets.subarray(0, restant));
        restant -= octets.length;
        const taille = Buffer.byteLength(texte);
        if (octetsJournal + taille <= maximum) {
          journal += texte;
          octetsJournal += taille;
          return;
        }
        // Les octets UTF-8 invalides peuvent être remplacés par un caractère plus long.
        for (const caractere of texte) {
          const tailleCaractere = Buffer.byteLength(caractere);
          if (octetsJournal + tailleCaractere > maximum) {
            restant = 0;
            break;
          }
          journal += caractere;
          octetsJournal += tailleCaractere;
        }
      });
    }

    function signaler(signal: NodeJS.Signals) {
      if (!enfant.pid) return;
      try {
        process.kill(-enfant.pid, signal);
      } catch {
        // Le groupe a pu disparaître avant l'envoi du signal.
      }
    }

    function finir(codeSortie: number | null) {
      if (terminee) return;
      terminee = true;
      clearTimeout(echeance);
      clearTimeout(tuer);
      signal?.removeEventListener('abort', arreter);
      try {
        oublier?.();
      } catch {
        codeSortie = null;
      }
      rendre({ codeSortie, journal });
    }

    function forcerArret() {
      signaler('SIGKILL');
      enfant.stdout.destroy();
      enfant.stderr.destroy();
      if (!isolation || sorti || !enfant.pid) finir(null);
    }

    function arreter() {
      if (expire || terminee) return;
      expire = true;
      signaler('SIGTERM');
      if (sorti) forcerArret();
      else tuer = setTimeout(forcerArret, grace);
    }
    const echeance = setTimeout(arreter, delai);
    signal?.addEventListener('abort', arreter, { once: true });

    enfant.on('error', () => {
      if (isolation) rejeter(new BubblewrapIndisponible());
      finir(null);
    });
    enfant.on('exit', () => {
      sorti = true;
      if (expire && !terminee) forcerArret();
      else signaler('SIGKILL');
    });
    enfant.on('close', (code) => finir(expire ? null : code));
    if (enfant.pid) {
      try {
        oublier = consignerGroupe?.(enfant.pid);
      } catch {
        forcerArret();
      }
    }
    if (signal?.aborted) arreter();
  }).finally(lancement?.nettoyer);
}

async function avecEnvironnementGate<T>(
  evaluer: (env: NodeJS.ProcessEnv & { TMPDIR: string }) => Promise<T>,
) {
  const temporaire = await mkdtemp(join(tmpdir(), 'aid-gate-'));
  try {
    return await evaluer({ ...environnementGate(), TMPDIR: temporaire });
  } finally {
    await rm(temporaire, { recursive: true, force: true });
  }
}

function tronquerJournal(texte: string, maximum: number) {
  const octets = Buffer.from(texte);
  if (octets.length <= maximum) return texte;
  while ((octets[maximum]! & 0xc0) === 0x80) maximum--;
  return octets.subarray(0, maximum).toString();
}

async function trouverNpm(chemin: string) {
  for (const dossier of chemin.split(delimiter).filter(isAbsolute)) {
    const npm = join(dossier, 'npm');
    try {
      if (!(await stat(npm)).isFile()) continue;
      await access(npm, constants.X_OK);
      return npm;
    } catch {
      // Essayer l’entrée suivante du PATH.
    }
  }
}

export async function lancerGate({
  isolation,
  signal,
  consignerGroupe,
  depot,
  tete,
  go,
  planStructure,
  commande,
  verifierDepot,
  verifierMetadonnees,
  delaiMs,
  graceMs = 5_000,
  listerProcessus = processusDansWorktree,
  delaiAttenteMs = 5_000,
  journalMaxOctets = 64 * 1024,
  acceptation,
}: OptionsGate): Promise<ResultatGate> {
  const debut = performance.now();
  let codeSortie: number | null = null;
  let journal = '';
  let changementsDepot: string[] | undefined;
  let fichiersAcceptation: string[] | undefined;
  const pas = (planStructure ?? []).filter((pas) => pas.type === 'echafaudage');
  const echafaudages: NonNullable<ResultatGate['echafaudages']> = [];
  function resultat(issue: ResultatGate['issue']): ResultatGate {
    return {
      issue,
      tete,
      codeSortie,
      journal,
      dureeMs: performance.now() - debut,
      ...(changementsDepot?.length && { changementsDepot }),
      ...(echafaudages.length > 0 && { echafaudages }),
      ...(fichiersAcceptation === undefined ? {} : { fichiersAcceptation }),
    };
  }

  function ajouterLigne(texte: string) {
    const ligne = tronquerJournal(`\n${texte}\n`, journalMaxOctets);
    journal = tronquerJournal(journal, journalMaxOctets - Buffer.byteLength(ligne)) + ligne;
  }

  async function releverChangementsDepot(verifier = verifierDepot): Promise<string[]> {
    const ecarts = (await verifier?.()) ?? [];
    if (ecarts.length) {
      changementsDepot = ecarts;
      ajouterLigne(`Changements du dépôt : ${ecarts.join(', ')}`);
    }
    return ecarts;
  }

  async function depotModifie(): Promise<boolean> {
    return (await releverChangementsDepot()).length > 0;
  }

  async function evaluerEchafaudages(
    environnement: NodeJS.ProcessEnv,
    echeance: number,
  ): Promise<ResultatGate['issue']> {
    const base = Object.fromEntries(
      Object.entries(environnement).filter(([nom]) => !/^(?:npm_config_|node_options$)/i.test(nom)),
    );
    const npm = await trouverNpm(base.PATH ?? '');
    for (const etape of pas) {
      const nom = commandeNpm.exec(etape.commande)?.[1];
      let probleme: string | undefined;
      try {
        probleme =
          go && /^[a-f0-9]{40}$/.test(go) && nom
            ? await verifierEchafaudage(depot, go, tete, etape.commande, nom)
            : 'commande npm ou commit du GO invalide';
      } catch {
        probleme = 'relecture de package.json ou de .npmrc impossible';
      }
      probleme ??= npm ? undefined : 'npm introuvable dans le PATH du gate';
      ajouterLigne(`Pas ${etape.id} : ${probleme ?? nom}`);
      if (!nom || !npm || probleme) return 'fail';

      if (signal?.aborted || (await lireTete(depot)) !== tete) return 'cannot_evaluate';
      const execution = await avecEnvironnementGate(async ({ TMPDIR }) => {
        const env = {
          ...base,
          TMPDIR,
          npm_config_userconfig: join(TMPDIR, 'npm-utilisateur'),
          npm_config_globalconfig: join(TMPDIR, 'npm-global'),
        };
        await Promise.all([
          writeFile(env.npm_config_userconfig, '', { flag: 'wx', mode: 0o400 }),
          writeFile(env.npm_config_globalconfig, '', { flag: 'wx', mode: 0o400 }),
        ]);
        const debutPas = performance.now();
        const delai = echeance - debutPas;
        if (delai <= 0 || signal?.aborted) return 'cannot_evaluate';
        const { codeSortie, journal: trace } = await executerCommande(
          depot,
          npm,
          ['run', '--ignore-scripts', nom],
          env,
          delai,
          graceMs,
          journalMaxOctets - Buffer.byteLength(journal),
          signal,
          consignerGroupe,
          isolation,
        );
        echafaudages.push({ id: etape.id, codeSortie, dureeMs: performance.now() - debutPas });
        journal += trace;
        if (await depotModifie()) return 'cannot_evaluate';
        const statut = await gitSujet(depot, ['status', '--porcelain', '--untracked-files=no']);
        if (!statut.ok) return 'cannot_evaluate';
        if (statut.stdout) {
          ajouterLigne(`pas ${etape.id} : l'échafaudage a modifié des fichiers suivis`);
          return 'fail';
        }
        return codeSortie === 0 ? 'pass' : 'fail';
      });
      if (execution === 'cannot_evaluate') return execution;
      if ((await lireTete(depot)) !== tete || signal?.aborted) return 'cannot_evaluate';
      if (execution !== 'pass') return execution;
    }
    return 'pass';
  }

  async function evaluer(env?: NodeJS.ProcessEnv): Promise<ResultatGate> {
    if (signal?.aborted || (await lireTete(depot)) !== tete) return resultat('cannot_evaluate');

    const echeance = performance.now() + delaiMs;
    const executer = async (env: NodeJS.ProcessEnv) => ({
      environnement: env,
      ...(await executerCommande(
        depot,
        '/bin/sh',
        ['-c', commande],
        env,
        delaiMs,
        graceMs,
        journalMaxOctets,
        signal,
        consignerGroupe,
        isolation,
      )),
    });
    // Le TMPDIR isolé disparaît avant les relectures Git, y compris celles des preuves.
    const execution = await (env ? executer(env) : avecEnvironnementGate(executer));
    ({ codeSortie, journal } = execution);
    if (await depotModifie()) return resultat('cannot_evaluate');
    if (codeSortie === null || (await lireTete(depot)) !== tete) return resultat('cannot_evaluate');
    if (codeSortie !== 0) return resultat('fail');
    if (pas.length) {
      const issue = await evaluerEchafaudages(execution.environnement, echeance);
      if (issue !== 'pass') return resultat(issue);
    }
    if (!acceptation) return resultat('pass');

    const { base, chemins, lancer, verifier, produire } = acceptation;
    const verification = verifier
      ? await verifier({ depot, base, chemins })
      : await verifierAcceptation({ depot, base, chemins, lireGit: gitBoucle });
    if ((await lireTete(depot)) !== tete) return resultat('cannot_evaluate');
    fichiersAcceptation = [
      ...new Set(Object.values(verification.points).flatMap(({ fichiers }) => fichiers)),
    ];
    if (!verification.ok) return resultat('fail');

    const options = { depot, base, chemins, lancer };
    const produireRapports = (env: NodeJS.ProcessEnv) =>
      (produire ?? produirePreuves)(options, delaiMs, env, signal, gitBoucle, {
        enGroupe: true,
        verifierDepot: () => releverChangementsDepot(verifierMetadonnees ?? verifierDepot),
        consignerGroupe,
        ...(isolation && { isolation }),
      });
    const preuves = await (env ? produireRapports(env) : avecEnvironnementGate(produireRapports));
    if (
      changementsDepot?.length ||
      (await lireTete(depot)) !== tete ||
      !preuves.length ||
      preuves.some(({ preuve }) => preuve.head !== tete)
    ) {
      return resultat('cannot_evaluate');
    }
    if (preuves.some(({ preuve, fautes }) => preuve.outcome === 'fail' || fautes.length > 0)) {
      return resultat('fail');
    }
    return resultat(
      preuves.some(({ preuve }) => preuve.outcome === 'cannot_evaluate')
        ? 'cannot_evaluate'
        : 'pass',
    );
  }

  try {
    if (
      !/^[a-f0-9]{40}$/.test(tete) ||
      !commande.trim() ||
      !Number.isSafeInteger(journalMaxOctets) ||
      journalMaxOctets < 0 ||
      ![delaiMs, delaiAttenteMs, graceMs].every((delai) => delai > 0 && delai <= 2 ** 31 - 1)
    ) {
      return resultat('cannot_evaluate');
    }
    if (!(await attendreWorktree(depot, listerProcessus, delaiAttenteMs))) {
      return resultat('cannot_evaluate');
    }
    return isolation ? await evaluer() : await avecEnvironnementGate(evaluer);
  } catch (erreur) {
    if (erreur instanceof BubblewrapIndisponible) {
      return { ...resultat('cannot_evaluate'), erreurIsolation: erreur.message };
    }
    return resultat('cannot_evaluate');
  }
}
