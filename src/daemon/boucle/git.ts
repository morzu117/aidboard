import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, execFileSync } from 'node:child_process';
import { delimiter, isAbsolute } from 'node:path';

export function lireConfigGitGlobale() {
  const { GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME } = process.env;
  return {
    GIT_CONFIG_GLOBAL: isAbsolute(GIT_CONFIG_GLOBAL ?? '') ? GIT_CONFIG_GLOBAL : undefined,
    XDG_CONFIG_HOME: isAbsolute(XDG_CONFIG_HOME ?? '') ? XDG_CONFIG_HOME : undefined,
  };
}

// Tous les appels Git et relevés d'une action utilisent le même environnement de démarrage.
export const contexteConfigGitGlobale = new AsyncLocalStorage<
  ReturnType<typeof lireConfigGitGlobale>
>();

export function configGitGlobale() {
  return contexteConfigGitGlobale.getStore() ?? lireConfigGitGlobale();
}

const variablesGate = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TERM',
  'TZ',
  'CI',
]);

export function environnementGate(temporaire?: string): NodeJS.ProcessEnv {
  const chemin = process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter);
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([nom]) => variablesGate.has(nom) || nom.startsWith('LC_'),
      ),
    ),
    ...(chemin !== undefined && { PATH: chemin }),
    ...(temporaire && { TMPDIR: temporaire }),
  };
}

export const protectionsGit = [
  '-c',
  'core.useReplaceRefs=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.ext.allow=never',
];

function lancerGit(
  depot: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
  entree: string | undefined,
  signal: AbortSignal | undefined,
  executable: string,
  octets: boolean,
  tampon = 64 * 1024 * 1024,
): Promise<string | Buffer> {
  return new Promise((resoudre, rejeter) => {
    const enfant = execFile(
      executable,
      [...protectionsGit, ...args],
      {
        cwd: depot,
        env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        timeout,
        signal,
        killSignal: 'SIGKILL',
        maxBuffer: tampon,
        // Sans encodage, stdout est rendu en octets (Buffer).
        encoding: octets ? null : 'utf8',
      },
      (erreur, stdout) => (erreur ? rejeter(erreur) : resoudre(stdout)),
    );
    enfant.stdin?.on('error', rejeter);
    enfant.stdin?.end(entree);
  });
}

function executerGit(
  depot: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
  entree?: string,
  signal?: AbortSignal,
  executable = 'git',
): Promise<string> {
  return lancerGit(depot, args, env, timeout, entree, signal, executable, false) as Promise<string>;
}

/**
 * 77.6.3a (D77.6-aj) : l'environnement des parcours d'ascendance du mode vps, sans grafts ni
 * objets de remplacement.
 */
export const ENV_ASCENDANCE = { GIT_GRAFT_FILE: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' };

export function gitBoucle(
  depot: string,
  args: string[],
  entree?: string,
  signal?: AbortSignal,
  executable?: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const lectureLongue =
    (args[0] === 'worktree' && args[1] === 'add') ||
    (args[0] === 'status' && args.some((arg) => /^--ignored(?:=|$)/.test(arg)));
  return executerGit(
    depot,
    ['-c', 'credential.helper=', '-c', 'core.sshCommand=false', ...args],
    { ...environnementGate(), ...configGitGlobale(), ...env },
    lectureLongue ? 60_000 : 10_000,
    entree,
    signal,
    executable,
  );
}

/**
 * 77.6.3a (D77.6-ay) : comme `gitBoucle`, mais rend les octets exacts de stdout, sans décodage
 * (lecture d'objets dont l'empreinte est recalculée). D77.6-bi : `tampon` borne la sortie lue.
 */
export function gitBoucleOctets(
  depot: string,
  args: string[],
  executable = 'git',
  tampon?: number,
): Promise<Buffer> {
  return lancerGit(
    depot,
    ['-c', 'credential.helper=', '-c', 'core.sshCommand=false', ...args],
    { ...environnementGate(), ...configGitGlobale() },
    10_000,
    undefined,
    undefined,
    executable,
    true,
    tampon,
  ) as Promise<Buffer>;
}

export function lireManifesteBase(depot: string, base: string): string | undefined {
  try {
    return execFileSync(
      'git',
      [...protectionsGit, 'show', '--end-of-options', `refs/heads/${base}:agent.yml`],
      {
        cwd: depot,
        env: { ...environnementGate(), ...configGitGlobale(), GIT_OPTIONAL_LOCKS: '0' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      },
    );
  } catch {
    return undefined;
  }
}

const hote = '[a-zA-Z0-9.][a-zA-Z0-9.-]*';
const utilisateur = '[a-zA-Z0-9_][a-zA-Z0-9_.-]*';
const adressesDistantes = [
  new RegExp(`^https://(?:${utilisateur}@)?${hote}(?::[0-9]+)?/.+$`),
  new RegExp(`^ssh://(?:${utilisateur}@)?${hote}(?::[0-9]+)?/.+$`),
  new RegExp(`^${utilisateur}@${hote}:.+$`),
  /^(?!-|file:)(?=[^:]*[a-z])[a-z0-9._-]+:[^:/\\].*$/i,
];

// La livraison est un acte du daemon et utilise ses identifiants Git.
export function gitLivraison(depot: string, args: string[], executable?: string): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...configGitGlobale() };
  for (const nom of Object.keys(env)) {
    if (
      /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_.*|CONFIG_VALUE_.*)$/.test(
        nom,
      )
    )
      delete env[nom];
  }
  return executerGit(depot, args, env, 120_000, undefined, undefined, executable);
}

export async function lireBaseDistante(depot: string, base: string): Promise<string> {
  const valeur = await gitBoucle(depot, [
    'config',
    '--local',
    '--null',
    '--get',
    'remote.origin.url',
  ]);
  const adresse = valeur
    .slice(0, -1)
    .replace(/^(?:https|ssh)(?=:\/\/)/i, (schema) => schema.toLowerCase());
  if (
    /[\p{Cc}\s]/u.test(adresse) ||
    (!adresse.startsWith('https://') && /[[%]/.test(adresse)) ||
    !adressesDistantes.some((forme) => forme.test(adresse))
  ) {
    throw new Error('Adresse distante non autorisée');
  }
  // Conserver les identifiants et la config utilisateur sans hériter du dépôt courant.
  const env: NodeJS.ProcessEnv = { ...process.env, ...configGitGlobale() };
  for (const nom of [
    'GIT_DIR',
    'GIT_COMMON_DIR',
    'GIT_WORK_TREE',
    'GIT_CONFIG',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
  ] as const)
    delete env[nom];
  return executerGit(
    '/',
    [
      '-c',
      'protocol.file.allow=never',
      'ls-remote',
      '--exit-code',
      '--',
      adresse,
      `refs/heads/${base}`,
    ],
    env,
    10_000,
  );
}
