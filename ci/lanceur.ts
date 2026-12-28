import { envGitPrive, REMISE } from './ssh-lecture.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, statfs } from 'node:fs/promises';
// 77.4.5 : insertion seule, un second import du même module pour la garde du processus pause.
import { lstat, stat } from 'node:fs/promises';
// 77.4.5, review Codex (constat 3) : lecture bornée de pause.pid.
import { constants } from 'node:fs';
import { chmod, mkdir, readdir } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { placeSuffisante } from './disque.js';
import { IMAGES } from './images.js';
import { lireInstance, lireInstanceDepot, nomInstanceDepot } from './instance.js';
import { CODE_PANNE_HOTE, JOBS } from './jobs.js';
import { lireDeclarationAuCommit } from './lecture-declaration.js';

interface ConfigLanceur {
  depot: string;
  travail: string;
  installation: string;
  chemin: string;
  domicile?: string;
  repertoireExecution?: string;
  seuilDisque?: number;
  placeLibre?: (dossier: string) => number | Promise<number>;
  delaiMinutes?: number;
  remise?: string;
  depots?: readonly { id: string; url: string; prive?: boolean }[];
  // 77.4.5 (D77.4-ag, ak) : injections de la garde du processus pause, pour les tests.
  proc?: string;
  lireFichier?: (chemin: string) => Promise<string>;
  identitePause?: string;
  uidProprietaireEnregistrement?: number;
}

type Podman = (args: string[]) => Promise<string>;

const executer = promisify(execFile);
const DELAI_NETTOYAGE_MS = 15_000;
// DM138 : sur l'hôte, Podman rootless place le conteneur hors du cgroup de l'unité du job.
const PLAFOND_MEMOIRE_CONTENEUR = '6g';
const PLAFOND_MEMOIRE_ET_SWAP_CONTENEUR = PLAFOND_MEMOIRE_CONTENEUR;
const PLAFOND_TACHES_CONTENEUR = 1024;
const PLAFOND_CPU_CONTENEUR = 5;
// D77.4-ak : l'identité du processus pause, écrite par aid-ci-podman-pause.service (root).
const IDENTITE_PAUSE = '/run/aid-ci-pause/identite';
const RAISON_PAUSE = 'Processus pause de Podman absent, hors de son unité, ou /tmp perdu';

/**
 * Review Codex, constat 3 : pause.pid appartient à aid-ci. Il n'est lu que s'il est un fichier
 * ordinaire et pas un lien (ouverture sans suivre de lien, sans bloquer sur un FIFO), et 32
 * octets au plus.
 */
async function lirePidBorne(chemin: string): Promise<string> {
  const fichier = await open(
    chemin,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await fichier.stat()).isFile()) throw new Error();
    const tampon = Buffer.alloc(32);
    const { bytesRead } = await fichier.read(tampon, 0, tampon.length, 0);
    return tampon.subarray(0, bytesRead).toString('latin1');
  } finally {
    await fichier.close();
  }
}

/**
 * 77.4.5 (D77.4-ag, ak) : le processus pause de Podman est celui que son unité a enregistré.
 * L'enregistrement `<pid> <starttime>` appartient à root ; pause.pid donne le même pid, le champ
 * 22 de /proc/<pid>/stat la même starttime, la ligne Uid: l'uid réel du lanceur, et
 * /proc/<pid>/root/tmp est un dossier. Égalité exacte partout, tout ce qui est illisible est une
 * panne. La garde ne lit que des fichiers : elle ne recrée ni ne relance jamais le processus.
 */
async function pauseEnregistree(config: ConfigLanceur): Promise<boolean> {
  try {
    if (config.repertoireExecution === undefined) return false;
    const lire = config.lireFichier ?? ((chemin: string) => readFile(chemin, 'utf8'));
    const proc = config.proc ?? '/proc';
    const identite = config.identitePause ?? IDENTITE_PAUSE;
    const fiche = await lstat(identite);
    if (!fiche.isFile() || fiche.uid !== (config.uidProprietaireEnregistrement ?? 0)) return false;
    const enregistrement = /^([1-9][0-9]*) ([1-9][0-9]*)\n$/.exec(await lire(identite));
    if (!enregistrement) return false;
    const [, pid, debut] = enregistrement;
    // Constat 3 : fichier ordinaire, pas un lien, et exactement un pid suivi au plus d'un LF.
    const cheminPid = join(config.repertoireExecution, 'libpod', 'tmp', 'pause.pid');
    if (!(await lstat(cheminPid)).isFile()) return false;
    const pidLu = await (config.lireFichier ?? lirePidBorne)(cheminPid);
    if (!/^[1-9][0-9]{0,9}\n?$/.test(pidLu) || pidLu.replace(/\n$/, '') !== pid) return false;
    const etat = await lire(join(proc, pid!, 'stat'));
    const finNom = etat.lastIndexOf(') ');
    if (finNom < 0 || etat.slice(finNom + 2).split(' ')[19] !== debut) return false;
    const uid = process.getuid?.();
    const ligneUid = (await lire(join(proc, pid!, 'status')))
      .split('\n')
      .find((ligne) => ligne.startsWith('Uid:'));
    if (uid === undefined || ligneUid?.slice(4).trim().split(/\s+/)[0] !== String(uid)) {
      return false;
    }
    return (await stat(join(proc, pid!, 'root', 'tmp'))).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Review Codex, constat 6 : la garde est refaite juste avant chaque appel à podman, nettoyage
 * compris. En échec, la raison fixe va au journal et l'appel n'a pas lieu. Fenêtre résiduelle :
 * rien n'empêche Podman de recréer la pause si elle disparaît entre la garde et l'appel.
 */
async function exigerPause(config: ConfigLanceur): Promise<void> {
  if (await pauseEnregistree(config)) return;
  console.log(RAISON_PAUSE);
  throw new Error(RAISON_PAUSE);
}

/**
 * D77.4-w : le pilote des étapes d'un job déclaré. Texte constant du lanceur, jamais interpolé :
 * les étapes lui arrivent en arguments positionnels (`$@`) et chacune tourne dans son propre
 * `bash -euo pipefail -c`. Le pilote sort au premier code non nul avec ce code, et ne rend 0
 * qu'après la dernière étape. Rien ne passe d'une étape à l'autre (sémantique des steps d'Actions).
 */
export const PILOTE_ETAPES = [
  'set -u',
  'for etape in "$@"; do',
  '  printf "+ %s\\n" "$etape"',
  '  bash -euo pipefail -c "$etape"',
  '  code=$?',
  '  [ "$code" -eq 0 ] || exit "$code"',
  'done',
  'exit 0',
].join('\n');

/** Le `$0` du pilote : ce n'est pas une étape, seulement le nom du shell dans ses diagnostics. */
export const NOM_PILOTE = 'aid-ci-etapes';

async function octetsLibres(dossier: string): Promise<number> {
  const { bavail, bsize } = await statfs(dossier);
  return bavail * bsize;
}

async function imageInstallee(
  podman: Podman,
  installation: string,
  recette: string,
  argument: string,
  fichiers: string[] = [],
): Promise<string> {
  const fichier = join(installation, recette);
  const empreinte = createHash('sha256').update(argument);
  for (const source of [fichier, ...fichiers]) {
    // Chaque entrée a une taille fixe dans l'empreinte finale.
    empreinte.update(
      createHash('sha256')
        .update(await readFile(source))
        .digest(),
    );
  }
  const image = `localhost/aid-ci:${empreinte.digest('hex')}`;
  try {
    await podman(['image', 'exists', image]);
  } catch (erreur) {
    if ((erreur as { code?: unknown }).code !== 1) throw erreur;
    await podman([
      'build',
      '--tag',
      image,
      '--file',
      fichier,
      '--build-arg',
      argument,
      installation,
    ]);
  }
  return image;
}

async function executerConteneur(
  args: string[],
  nom: string,
  env: NodeJS.ProcessEnv,
  installation: string,
  delaiMs: number,
  arreter: Podman,
): Promise<number> {
  const enfant = spawn('podman', args, {
    cwd: installation,
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let expiration: Promise<unknown> | undefined;
  const minuteur = setTimeout(() => {
    expiration = arreter(['stop', '--time', '2', nom])
      .catch(() => console.log('Arrêt du conteneur en échec'))
      .finally(() => enfant.kill('SIGKILL'));
  }, delaiMs);
  try {
    const code = await new Promise<number | null>((resultat, echec) => {
      enfant.once('error', echec);
      enfant.once('close', resultat);
    });
    if (expiration) {
      await expiration;
      return 124;
    }
    if (code === 125) return CODE_PANNE_HOTE;
    return code === CODE_PANNE_HOTE ? 1 : (code ?? 1);
  } finally {
    clearTimeout(minuteur);
  }
}

async function preparerTemporairesPodman(env: NodeJS.ProcessEnv, entretien: Podman): Promise<void> {
  if (env.HOME === undefined) return;
  const dossier = join(env.HOME, 'tmp-images');
  await mkdir(dossier, { recursive: true, mode: 0o700 });
  if (!(await lstat(dossier)).isDirectory()) throw new Error();
  await chmod(dossier, 0o700);
  env.TMPDIR = dossier;

  // Seul le lanceur peut écrire ici. Comme pour les bundles, un jour dépasse la durée d'un job.
  const limite = Date.now() - 24 * 60 * 60 * 1000;
  const entrees = await readdir(dossier).catch(() => {
    console.warn('Purge des fichiers temporaires de Podman en échec');
    return [];
  });
  for (const nom of entrees) {
    const chemin = join(dossier, nom);
    try {
      if ((await lstat(chemin)).mtimeMs < limite) {
        await rm(chemin, { recursive: true, force: true }).catch(() =>
          entretien(['unshare', 'rm', '-rf', '--', chemin]),
        );
      }
    } catch {
      console.warn('Purge d’une entrée temporaire de Podman en échec');
    }
  }
}

/**
 * Chemin d'un dépôt inscrit (77.4.2) : la déclaration est lue au SHA de main, dans le clone,
 * après contrôle que ce commit appartient bien à `origin/main` (DM157). Le chemin du 75
 * reste à l'identique dans `lancer` : cette fonction en duplique délibérément la mécanique
 * plutôt que de la réécrire.
 */
async function lancerDepot(
  identite: { depot: string; tete: string; main: string; job: string },
  config: ConfigLanceur,
): Promise<number> {
  const inscrit = config.depots?.find(({ id }) => id === identite.depot);
  if (!inscrit) {
    console.log('Dépôt de CI non inscrit');
    return CODE_PANNE_HOTE;
  }
  // D77.4-ag : la garde du processus pause passe avant tout appel externe, clone compris.
  if (!(await pauseEnregistree(config))) {
    console.log(RAISON_PAUSE);
    return CODE_PANNE_HOTE;
  }

  const installation = resolve(config.installation);
  const env: NodeJS.ProcessEnv = { PATH: config.chemin };
  if (config.domicile !== undefined) env.HOME = config.domicile;
  if (config.repertoireExecution !== undefined) env.XDG_RUNTIME_DIR = config.repertoireExecution;
  const envGit = {
    ...(inscrit.prive ? envGitPrive('file') : {}),
    PATH: config.chemin,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (args: string[]) => executer('git', args, { cwd: installation, env: envGit });
  const podman = async (args: string[], timeout?: number) => {
    await exigerPause(config);
    return (await executer('podman', args, { cwd: installation, env, timeout })).stdout;
  };
  const entretien = (args: string[]) => podman(args, DELAI_NETTOYAGE_MS);

  let copie: string | undefined;
  let nom: string | undefined;
  let phase = 'place disque';
  try {
    const place = await (config.placeLibre ?? octetsLibres)(config.travail);
    if (!placeSuffisante(place, config.seuilDisque)) throw new Error();

    phase = 'préparation du dossier temporaire de Podman';
    await preparerTemporairesPodman(env, entretien);

    phase = 'création de la copie';
    copie = await mkdtemp(join(resolve(config.travail), 'aid-ci-'));
    const dossier = copie;
    phase = 'clone';
    if (inscrit.prive) {
      const bundle = join(config.remise ?? REMISE, `${nomInstanceDepot(identite)}.bundle`);
      if (!(await lstat(bundle)).isFile()) throw new Error();
      await git(['clone', '--no-checkout', '--no-tags', '--branch', 'tete', '--', bundle, dossier]);
      const ref = await git(['-C', dossier, 'rev-parse', 'refs/remotes/origin/tete']);
      if (ref.stdout.trim() !== identite.tete) throw new Error();
    } else {
      await git(['clone', '--no-checkout', '--', inscrit.url, dossier]);
    }
    phase = 'checkout';
    await git(['-C', dossier, 'checkout', '--detach', identite.tete]);
    phase = 'vérification de HEAD';
    const { stdout } = await git(['-C', dossier, 'rev-parse', 'HEAD']);
    if (stdout.trim() !== identite.tete) throw new Error();

    phase = 'appartenance du SHA de main';
    // Seul le code 0 vaut appartenance : tout autre résultat est une panne de l'hôte.
    const appartient = await git([
      '-C',
      dossier,
      'merge-base',
      '--is-ancestor',
      identite.main,
      'refs/remotes/origin/main',
    ]).then(
      () => true,
      () => false,
    );
    if (!appartient) throw new Error();

    phase = 'lecture de la déclaration';
    const lecture = await lireDeclarationAuCommit(
      async (args) => (await git(['-C', dossier, ...args])).stdout,
      identite.main,
    );
    if (lecture.etat !== 'valide') throw new Error();
    const job = lecture.declaration.jobs.find(({ nom: declare }) => declare === identite.job);
    if (!job) throw new Error();

    phase = 'préparation de l’image';
    const recette = IMAGES[job.image];
    const image = await imageInstallee(podman, installation, recette.recette, recette.argument);
    const digest = (await podman(['image', 'inspect', '--format', '{{.Id}}', image])).trim();

    phase = 'lancement du conteneur';
    const delaiMs = (config.delaiMinutes ?? job.delaiMinutes) * 60_000;
    if (!Number.isFinite(delaiMs) || delaiMs <= 0 || delaiMs > 2_147_483_647) throw new Error();
    const variables = {
      CI: 'true',
      HOME: '/home/node',
      NO_COLOR: '1',
      DEBIAN_FRONTEND: 'noninteractive',
      RUNNER_TEMP: '/tmp/aid-runner',
      GITHUB_PATH: '/tmp/aid-runner/github-path',
    };
    const options = [
      // Le PID 1 récolte les orphelins, ce qui permet au job de tourner hors PID 1 comme dans Actions.
      '--init',
      ...(inscrit.prive ? ['--log-driver=none'] : []),
      '--pull=never',
      `--memory=${PLAFOND_MEMOIRE_CONTENEUR}`,
      `--memory-swap=${PLAFOND_MEMOIRE_ET_SWAP_CONTENEUR}`,
      `--pids-limit=${PLAFOND_TACHES_CONTENEUR}`,
      `--cpus=${PLAFOND_CPU_CONTENEUR}`,
      '--http-proxy=false',
      '--image-volume=ignore',
      '--hostname',
      'aid-ci',
      '--user',
      '1000:1000',
      '--userns',
      'keep-id:uid=1000,gid=1000',
      // Code d'un dépôt tiers : aucune capacité, et aucun gain de privilège par setuid.
      '--cap-drop=all',
      '--security-opt=no-new-privileges',
      '--volume',
      `${dossier}:/src`,
      '--workdir',
      '/src',
      '--entrypoint',
      'bash',
      ...Object.entries(variables).flatMap(([cle, valeur]) => ['--env', `${cle}=${valeur}`]),
    ];

    const etapes = job.etapes.map((etape) => `+ ${etape}`).join('\n');
    console.log(
      `CI dépôt ${identite.depot} tête ${identite.tete} main ${lecture.main} job ${job.nom}` +
        ` image ${image} (${digest}) déclaration ${lecture.empreinte}` +
        `\nétapes, chacune dans son propre bash -euo pipefail -c\n${etapes}`,
    );
    await exigerPause(config);
    const debut = Date.now();
    nom = `aid-ci-${identite.tete}-${job.nom}-${createHash('sha256').update(dossier).digest('hex').slice(0, 16)}`;
    const code = await executerConteneur(
      ['run', '--name', nom, ...options, image, '-c', PILOTE_ETAPES, NOM_PILOTE, ...job.etapes],
      nom,
      env,
      installation,
      delaiMs,
      entretien,
    );
    console.log(`Sortie du job ${code}, durée ${Date.now() - debut} ms`);
    return code;
  } catch {
    console.log(`Panne de l’hôte pendant ${phase}`);
    return CODE_PANNE_HOTE;
  } finally {
    if (nom) {
      await entretien(['rm', '--force', '--ignore', nom]).catch(() =>
        console.log('Suppression du conteneur en échec'),
      );
    }
    if (copie) {
      try {
        await rm(copie, { recursive: true, force: true });
      } catch {
        await entretien(['unshare', 'rm', '-rf', '--', copie]).catch(() =>
          console.log('Suppression de la copie en échec'),
        );
      }
    }
  }
}

export async function lancer(instance: string, config: ConfigLanceur): Promise<number> {
  const identite = lireInstance(instance);
  const job = JOBS.find(({ cle }) => cle === identite?.cle);
  if (!identite || !job) {
    const depot = lireInstanceDepot(instance);
    if (depot) return await lancerDepot(depot, config);
    console.log('Instance de CI invalide');
    return CODE_PANNE_HOTE;
  }
  // D77.4-ag : la garde du processus pause passe avant tout appel externe, clone compris.
  if (!(await pauseEnregistree(config))) {
    console.log(RAISON_PAUSE);
    return CODE_PANNE_HOTE;
  }

  const { sha } = identite;
  const installation = resolve(config.installation);
  const env: NodeJS.ProcessEnv = { PATH: config.chemin };
  if (config.domicile !== undefined) env.HOME = config.domicile;
  if (config.repertoireExecution !== undefined) env.XDG_RUNTIME_DIR = config.repertoireExecution;
  const envGit = {
    PATH: config.chemin,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (args: string[]) => executer('git', args, { cwd: installation, env: envGit });
  const podman = async (args: string[], timeout?: number) => {
    await exigerPause(config);
    return (await executer('podman', args, { cwd: installation, env, timeout })).stdout;
  };
  const entretien = (args: string[]) => podman(args, DELAI_NETTOYAGE_MS);

  let copie: string | undefined;
  let nom: string | undefined;
  let phase = 'place disque';
  try {
    const place = await (config.placeLibre ?? octetsLibres)(config.travail);
    if (!placeSuffisante(place, config.seuilDisque)) throw new Error();

    phase = 'préparation du dossier temporaire de Podman';
    await preparerTemporairesPodman(env, entretien);

    phase = 'création de la copie';
    copie = await mkdtemp(join(resolve(config.travail), 'aid-ci-'));
    phase = 'clone';
    await git(['clone', '--no-checkout', '--', config.depot, copie]);
    phase = 'checkout';
    await git(['-C', copie, 'checkout', '--detach', sha]);
    phase = 'vérification de HEAD';
    const { stdout } = await git(['-C', copie, 'rev-parse', 'HEAD']);
    if (stdout.trim() !== sha) throw new Error();

    phase = 'préparation de l’image';
    const version = job.image === 'node24' ? '24' : '22';
    const base = await imageInstallee(
      podman,
      installation,
      'Containerfile',
      `NODE_VERSION=${version}`,
    );
    const image =
      job.image === 'labo'
        ? await imageInstallee(podman, installation, 'Containerfile.labo', `IMAGE_NODE22=${base}`, [
            join(installation, 'docker-imbrique'),
          ])
        : base;
    const digest = (await podman(['image', 'inspect', '--format', '{{.Id}}', image])).trim();

    phase = 'lancement du conteneur';
    const delaiMs = (config.delaiMinutes ?? job.delaiMinutes) * 60_000;
    if (!Number.isFinite(delaiMs) || delaiMs <= 0 || delaiMs > 2_147_483_647) throw new Error();
    const variables = {
      CI: 'true',
      HOME: job.uidInterne === 0 ? '/root' : '/home/node',
      NO_COLOR: '1',
      DEBIAN_FRONTEND: 'noninteractive',
      RUNNER_TEMP: '/tmp/aid-runner',
      GITHUB_PATH: '/tmp/aid-runner/github-path',
      ...job.env,
    };
    const options = [
      // Le PID 1 récolte les orphelins, ce qui permet au job de tourner hors PID 1 comme dans Actions.
      '--init',
      '--pull=never',
      `--memory=${PLAFOND_MEMOIRE_CONTENEUR}`,
      `--memory-swap=${PLAFOND_MEMOIRE_ET_SWAP_CONTENEUR}`,
      `--pids-limit=${PLAFOND_TACHES_CONTENEUR}`,
      `--cpus=${PLAFOND_CPU_CONTENEUR}`,
      '--http-proxy=false',
      '--image-volume=ignore',
      '--hostname',
      'aid-ci',
      '--user',
      `${job.uidInterne}:${job.uidInterne}`,
      '--userns',
      job.uidInterne === 0 ? 'host' : 'keep-id:uid=1000,gid=1000',
      '--volume',
      `${copie}:/src`,
      '--workdir',
      '/src',
      '--entrypoint',
      'bash',
      ...Object.entries(variables).flatMap(([cle, valeur]) => ['--env', `${cle}=${valeur}`]),
    ];
    if (job.palier === 'proc') {
      options.push(
        '--security-opt',
        `seccomp=${join(installation, 'seccomp.json')}`,
        '--security-opt',
        'unmask=/proc/*',
      );
    }
    if (job.tun) options.push('--device', '/dev/net/tun');

    const commande = job.etapes.join('\n');
    console.log(
      `CI ${sha} ${job.cle} image ${image} (${digest})\nbash -euo pipefail -c\n${commande}`,
    );
    await exigerPause(config);
    const debut = Date.now();
    nom = `aid-ci-${sha}-${job.cle}-${createHash('sha256').update(copie).digest('hex').slice(0, 16)}`;
    const code = await executerConteneur(
      ['run', '--name', nom, ...options, image, '-euo', 'pipefail', '-c', commande],
      nom,
      env,
      installation,
      delaiMs,
      entretien,
    );
    console.log(`Sortie du job ${code}, durée ${Date.now() - debut} ms`);
    return code;
  } catch {
    console.log(`Panne de l’hôte pendant ${phase}`);
    return CODE_PANNE_HOTE;
  } finally {
    if (nom) {
      await entretien(['rm', '--force', '--ignore', nom]).catch(() =>
        console.log('Suppression du conteneur en échec'),
      );
    }
    if (copie) {
      try {
        await rm(copie, { recursive: true, force: true });
      } catch {
        await entretien(['unshare', 'rm', '-rf', '--', copie]).catch(() =>
          console.log('Suppression de la copie en échec'),
        );
      }
    }
  }
}
