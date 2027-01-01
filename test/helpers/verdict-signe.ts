import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// Importé pour son effet : identité git et config globale hermétiques.
import './git.js';

/*
 * 77.6.3a (D77.6-q, §7) : des commits de verdict signés comme le VPS les publie (brief 77.5,
 * §13 et §14) : sans parent, arbre `100644 verdict.json`, auteur et committer
 * `aid-ci <aid-ci@aid-ci.invalid>` datés de `juge_le` (tronqué à la seconde, `+0000`), message
 * `aid-ci <conclusion> <tête>` sans saut de ligne final, en-tête `gpgsig` = sortie exacte de
 * `ssh-keygen -Y sign -n git`, saut de ligne final compris (mesure 2).
 */

/** Le seul ssh-keygen employé par les tests : celui du PATH maîtrisé (choix du testeur). */
export const SSH_KEYGEN = '/usr/bin/ssh-keygen';
export const sshKeygenDisponible = existsSync(SSH_KEYGEN);

// Lu à chaque appel : un test peut changer PATH ou GNUPGHOME (vi.stubEnv).
const envGit = () => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
});

function git(depot: string, args: string[], entree?: string | Buffer): string {
  return execFileSync('git', args, {
    cwd: depot,
    encoding: 'utf8',
    input: entree,
    env: envGit(),
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

export interface CleSsh {
  /** Chemin de la clé privée, sans phrase de passe. */
  privee: string;
  /** `ssh-<type> <base64>`, sans commentaire. */
  publique: string;
  /** `SHA256:…`, telle que `ssh-keygen -l` la rend. */
  empreinte: string;
}

/** Une clé jetable, créée dans `dossier` sous le nom `nom`. */
export function creerCle(dossier: string, nom: string, type: 'ed25519' | 'rsa' = 'ed25519') {
  const privee = join(dossier, nom);
  execFileSync(
    SSH_KEYGEN,
    [
      '-q',
      '-t',
      type,
      ...(type === 'rsa' ? ['-b', '2048'] : []),
      '-N',
      '',
      '-C',
      nom,
      '-f',
      privee,
    ],
    { stdio: 'ignore' },
  );
  const publique = readFileSync(`${privee}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
  const empreinte = execFileSync(SSH_KEYGEN, ['-l', '-f', `${privee}.pub`], { encoding: 'utf8' })
    .trim()
    .split(' ')[1]!;
  return { privee, publique, empreinte } satisfies CleSsh;
}

/** La ligne `allowedSigners` du contrat D77.6-q. */
export function ligneSignataire(cle: CleSsh, principal = 'aid-ci') {
  return `${principal} namespaces="git" ${cle.publique}`;
}

/** Un fichier `allowedSigners` à une entrée, précédé d'un commentaire et d'une ligne vide. */
export function ecrireSignataires(chemin: string, cle: CleSsh, principal = 'aid-ci') {
  writeFileSync(chemin, `# Clé du VPS de test\n\n${ligneSignataire(cle, principal)}\n`);
  return chemin;
}

export interface VerdictASigner {
  tete: string;
  conclusion: string;
  juge_le: string;
}

/** Écrit blob et arbre dans le dépôt nu, et rend le texte du commit non signé. */
export function objetNonSigne(depotNu: string, contenu: string, verdict: VerdictASigner) {
  const blob = git(depotNu, ['hash-object', '-w', '--stdin'], contenu);
  const arbre = git(depotNu, ['mktree'], `100644 blob ${blob}\tverdict.json\n`);
  const date = `${Math.floor(Date.parse(verdict.juge_le) / 1000)} +0000`;
  const identite = `aid-ci <aid-ci@aid-ci.invalid> ${date}`;
  return (
    `tree ${arbre}\nauthor ${identite}\ncommitter ${identite}\n\n` +
    `aid-ci ${verdict.conclusion} ${verdict.tete}`
  );
}

/** La signature SSH du texte, sortie exacte de `ssh-keygen -Y sign`, saut de ligne final compris. */
export function signerSsh(texte: string, cle: CleSsh) {
  const sortie = spawnSync(SSH_KEYGEN, ['-Y', 'sign', '-n', 'git', '-f', cle.privee], {
    input: texte,
    encoding: 'utf8',
  });
  if (sortie.status !== 0) throw new Error(`signature impossible : ${sortie.stderr}`);
  return sortie.stdout;
}

/** Insère l'en-tête `gpgsig` avant la ligne vide, comme GitHub le stocke (mesure 2). */
export function avecSignature(texte: string, signature: string) {
  const coupure = texte.indexOf('\n\n');
  return (
    texte.slice(0, coupure) +
    '\ngpgsig ' +
    signature.replaceAll('\n', '\n ') +
    '\n' +
    texte.slice(coupure + 1)
  );
}

/** Écrit l'objet commit tel quel dans le dépôt nu et rend son SHA. */
export function ecrireCommit(depotNu: string, objet: string) {
  return git(depotNu, ['hash-object', '-w', '-t', 'commit', '--stdin'], objet);
}

export function poserRefVerdict(depotNu: string, tete: string, commit: string) {
  git(depotNu, ['update-ref', `refs/aid-ci/${tete}`, commit]);
  return commit;
}

export interface OptionsSignature {
  /** Remplace le message après la signature (signature alors invalide). */
  messageModifie?: string;
  /** Une signature déjà armurée à mettre telle quelle (PGP, par exemple). */
  signature?: (texte: string) => string;
}

/** Publie dans `refs/aid-ci/<tête>` un commit de verdict signé par `cle`, et rend son SHA. */
export function publierVerdictSigne(
  depotNu: string,
  verdict: VerdictASigner & Record<string, unknown>,
  cle: CleSsh,
  options: OptionsSignature = {},
) {
  const texte = objetNonSigne(depotNu, JSON.stringify(verdict), verdict);
  const signature = options.signature ? options.signature(texte) : signerSsh(texte, cle);
  let objet = avecSignature(texte, signature);
  if (options.messageModifie !== undefined) {
    const coupure = objet.indexOf('\n\n');
    objet = objet.slice(0, coupure + 2) + options.messageModifie;
  }
  return poserRefVerdict(depotNu, verdict.tete, ecrireCommit(depotNu, objet));
}

/**
 * `git verify-commit` tel qu'un appel naïf le ferait (seulement `gpg.format` et
 * `gpg.ssh.allowedSignersFile` sur la ligne de commande), avec l'environnement du test :
 * sert de témoin, pour prouver qu'un cas d'attaque passerait sans la parade du §7.
 */
export function verificationNaive(depot: string, commit: string, signataires: string) {
  return spawnSync(
    'git',
    [
      '-c',
      'gpg.format=ssh',
      '-c',
      `gpg.ssh.allowedSignersFile=${signataires}`,
      'verify-commit',
      commit,
    ],
    { cwd: depot, env: envGit(), encoding: 'utf8' },
  ).status;
}

/** `git verify-commit` sans option : seule la configuration du dépôt décide (témoin). */
export function verificationParLeDepot(depot: string, commit: string) {
  return spawnSync('git', ['verify-commit', commit], {
    cwd: depot,
    env: envGit(),
    encoding: 'utf8',
  }).status;
}
