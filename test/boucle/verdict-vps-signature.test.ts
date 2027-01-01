import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot.js';
import {
  empreinteSignatureSsh,
  lireVerdictVps,
  type LectureVerdictVps,
} from '../../src/daemon/boucle/verdict-vps.js';
import { makeOriginAndClone, sh } from '../helpers/git.js';
import { exigerObjetLibre, octetsObjet, reecrireObjetLibre } from '../helpers/objets-git.js';
import { publierVerdict, resumeAttendu, verdictValide } from '../helpers/verdict-vps.js';
import {
  avecSignature,
  creerCle,
  ecrireCommit,
  ecrireSignataires,
  objetNonSigne,
  poserRefVerdict,
  publierVerdictSigne,
  sshKeygenDisponible,
  verificationNaive,
  verificationParLeDepot,
  type CleSsh,
} from '../helpers/verdict-signe.js';

/*
 * 77.6.3a, D77.6-q et §7 (retours du lab 131379) : en mode vps, AID n'accepte qu'un verdict
 * dont le commit est signé par la clé SSH ed25519 de son unique `allowedSigners`.
 *
 * Choix du testeur :
 * - signature : `lireVerdictVps(depot, tete, { id, signataires })`, `signataires` = chemin absolu
 *   du fichier `allowedSigners` (celui de `github.signataires`) ;
 * - une seule raison à texte fixe pour tout échec de vérification : RAISON_SIGNATURE ;
 *   un fichier de signataires illisible : RAISON_SIGNATAIRES ;
 * - ssh-keygen : `/usr/bin/ssh-keygen`, trouvé dans le PATH maîtrisé `/usr/bin:/bin` ; aucun
 *   réglage ne l'injecte, et le PATH du processus n'est jamais consulté (cas du faux ssh-keygen).
 *
 * Chaque attaque a son témoin : la commande naïve du D77.6-q (ou git sans option) l'accepte
 * (code 0). Le cas mesure donc bien la parade, et non une erreur de montage.
 */

const RAISON_SIGNATURE = 'Signature du verdict invalide.';
const RAISON_SIGNATAIRES = 'Signataires du verdict illisibles.';

const id = 'mon-depot';
const main = 'b'.repeat(40);
const empreinte = 'c'.repeat(40);

const nettoyages: Array<() => void> = [];
afterEach(() => {
  try {
    for (const nettoyer of nettoyages.splice(0).reverse()) nettoyer();
  } finally {
    vi.unstubAllEnvs();
  }
});

function preparer() {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-verdict-signe-'));
  nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
  const { origin, clone } = makeOriginAndClone(dossier);
  const tete = sh(clone, 'rev-parse', 'HEAD');
  const cles = join(dossier, 'cles');
  mkdirSync(cles);
  const vps = creerCle(cles, 'vps');
  const autre = creerCle(cles, 'autre');
  const signataires = ecrireSignataires(join(cles, 'allowed_signers'), vps);
  const verdict = verdictValide({ depot: id, tete, main, empreinte });
  expect(validerVerdictDepot(verdict)).toEqual(verdict);
  const lire = (options: { signataires?: string } = {}) =>
    lireVerdictVps(clone, tete, {
      id,
      signataires: options.signataires ?? signataires,
      empreinteCle: vps.empreinte,
    });
  return { dossier, origin, clone, tete, vps, autre, signataires, verdict, lire };
}

type Montage = ReturnType<typeof preparer>;

/** Rapatrie le commit de verdict dans le clone, pour les témoins (le lecteur, lui, le fetch). */
function rapatrier(montage: Montage, commit: string) {
  sh(montage.clone, 'fetch', '-q', '--no-write-fetch-head', 'origin', commit);
  return commit;
}

function attendreIllisible(
  montage: Montage,
  lecture: LectureVerdictVps,
  raison = RAISON_SIGNATURE,
) {
  // Jamais absent : la ref existe, son contenu est refusé (§9 du 77.6.1, D77.6-q).
  expect(lecture.etat).toBe('illisible');
  expect(lecture).toEqual({ etat: 'illisible', raison });
  expect(JSON.stringify(lecture)).not.toContain(montage.dossier);
}

/** Un script exécutable qui ignore son entrée et rend `sortie` avec le code 0. */
function scriptFaux(chemin: string, corps: string) {
  writeFileSync(chemin, `#!/bin/sh\n${corps}\n`);
  chmodSync(chemin, 0o755);
  return chemin;
}

/** Un faux gpg qui déclare toute signature bonne et de confiance ultime (le trousseau du compte). */
function fauxGpg(dossier: string) {
  return scriptFaux(
    join(dossier, 'gpg'),
    [
      'cat > /dev/null',
      'echo "[GNUPG:] NEWSIG"',
      'echo "[GNUPG:] GOODSIG 0123456789ABCDEF Essai <essai@example.invalid>"',
      'echo "[GNUPG:] VALIDSIG 0123456789ABCDEF0123456789ABCDEF01234567 2026-12-22 1766400000 0 4 0 22 10 00 0123456789ABCDEF0123456789ABCDEF01234567"',
      'echo "[GNUPG:] TRUST_ULTIMATE 0 pgp"',
      'exit 0',
    ].join('\n'),
  );
}

/**
 * Un faux programme SSH : il trouve le principal du fichier et déclare la signature bonne,
 * avec l'empreinte de la VRAIE clé du VPS. Le contrôle d'empreinte seul ne le verrait pas.
 */
function fauxSshKeygen(chemin: string, cle: CleSsh) {
  return scriptFaux(
    chemin,
    [
      'case "$*" in',
      '  *find-principals*) echo aid-ci; exit 0 ;;',
      `  *) cat > /dev/null; echo 'Good "git" signature for aid-ci with ED25519 key ${cle.empreinte}'; exit 0 ;;`,
      'esac',
    ].join('\n'),
  );
}

const signatureFauxPgp = () =>
  '-----BEGIN PGP SIGNATURE-----\n\niHUEABYKAB0WIQQBI0VniavN7wEjRWeJq83vASNFZwUCZ0gAAAAKCRA=\n=AbCd\n-----END PGP SIGNATURE-----\n';

describe.skipIf(!sshKeygenDisponible)('lireVerdictVps vérifie la signature (D77.6-q, §7)', () => {
  test('lit un verdict signé par la clé du fichier allowedSigners', async () => {
    const montage = preparer();
    const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps);
    // Témoin : le commit produit est bien celui que git vérifie.
    expect(verificationNaive(montage.origin, commit, montage.signataires)).toBe(0);

    await expect(montage.lire()).resolves.toEqual({
      etat: 'lu',
      commit,
      verdict: resumeAttendu(montage.verdict),
    });
  });

  test.each(['failure', 'action_required'] as const)(
    'lit un verdict %s signé, sans le juger',
    async (conclusion) => {
      const montage = preparer();
      const verdict = { ...montage.verdict, conclusion };
      verdict.jobs = verdict.jobs.map((job) => ({ ...job, conclusion, raison: 'sortie 1' }));
      expect(validerVerdictDepot(verdict)).toEqual(verdict);
      const commit = publierVerdictSigne(montage.origin, verdict, montage.vps);
      await expect(montage.lire()).resolves.toEqual({
        etat: 'lu',
        commit,
        verdict: resumeAttendu(verdict),
      });
    },
  );

  test('sans ref de verdict : toujours absent', async () => {
    const montage = preparer();
    await expect(montage.lire()).resolves.toEqual({ etat: 'absent' });
  });

  test('un commit non signé est illisible, jamais absent', async () => {
    const montage = preparer();
    const commit = publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    expect(verificationNaive(montage.origin, commit, montage.signataires)).not.toBe(0);
    attendreIllisible(montage, await montage.lire());
  });

  test('un commit signé par une autre clé est illisible', async () => {
    const montage = preparer();
    const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.autre);
    expect(verificationNaive(montage.origin, commit, montage.signataires)).not.toBe(0);
    attendreIllisible(montage, await montage.lire());
  });

  test('un commit dont le message a été modifié après la signature est illisible', async () => {
    const montage = preparer();
    const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps, {
      messageModifie: `aid-ci success ${montage.tete} (modifié)`,
    });
    expect(verificationNaive(montage.origin, commit, montage.signataires)).not.toBe(0);
    attendreIllisible(montage, await montage.lire());
  });

  test('la signature est vérifiée avant toute lecture de l’arbre', async () => {
    const montage = preparer();
    // Non signé ET arbre non conforme : c'est la signature qui est refusée.
    const blob = sh(montage.origin, 'hash-object', '-w', '/dev/null');
    const texte = objetNonSigne(montage.origin, JSON.stringify(montage.verdict), montage.verdict);
    const arbre = execFileSync('git', ['mktree'], {
      cwd: montage.origin,
      encoding: 'utf8',
      input: `100644 blob ${blob}\tautre.txt\n100644 blob ${blob}\tverdict.json\n`,
    }).trim();
    poserRefVerdict(
      montage.origin,
      montage.tete,
      ecrireCommit(montage.origin, texte.replace(/^tree [0-9a-f]{40}/, `tree ${arbre}`)),
    );
    attendreIllisible(montage, await montage.lire());
  });

  test('signé par la bonne clé, un verdict d’un autre dépôt reste illisible (lab N6)', async () => {
    const montage = preparer();
    const autre = verdictValide({ depot: 'autre-depot', tete: montage.tete, main, empreinte });
    expect(validerVerdictDepot(autre)).toEqual(autre);
    publierVerdictSigne(montage.origin, autre, montage.vps);
    const lecture = await montage.lire();
    expect(lecture).toEqual({ etat: 'illisible', raison: 'Verdict d’un autre dépôt.' });
  });

  test('un fichier de signataires absent rend illisible, sans le chemin dans la raison', async () => {
    const montage = preparer();
    publierVerdictSigne(montage.origin, montage.verdict, montage.vps);
    const lecture = await montage.lire({ signataires: join(montage.dossier, 'absent') });
    attendreIllisible(montage, lecture, RAISON_SIGNATAIRES);
  });

  describe('la configuration du dépôt et du compte ne change pas la vérification (§7)', () => {
    test('signé en PGP, gpg du compte qui l’accepte : illisible', async () => {
      const montage = preparer();
      const bin = join(montage.dossier, 'bin-gpg');
      mkdirSync(bin);
      const gpg = fauxGpg(bin);
      const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps, {
        signature: signatureFauxPgp,
      });
      rapatrier(montage, commit);
      // Le gpg du compte : premier du PATH, et nommé par la config du dépôt.
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      sh(montage.clone, 'config', 'gpg.program', gpg);
      // Témoin (git choisit l'outil d'après la signature, pas d'après gpg.format) : accepté.
      expect(verificationNaive(montage.clone, commit, montage.signataires)).toBe(0);

      attendreIllisible(montage, await montage.lire());
    });

    test('signé en PGP, gpg seulement dans le PATH du compte : illisible', async () => {
      const montage = preparer();
      const bin = join(montage.dossier, 'bin-gpg');
      mkdirSync(bin);
      fauxGpg(bin);
      const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps, {
        signature: signatureFauxPgp,
      });
      rapatrier(montage, commit);
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      expect(verificationNaive(montage.clone, commit, montage.signataires)).toBe(0);

      attendreIllisible(montage, await montage.lire());
    });

    test('gpg.x509.program et gpg.format remplacés par le dépôt : illisible', async () => {
      const montage = preparer();
      const bin = join(montage.dossier, 'bin-gpg');
      mkdirSync(bin);
      const gpg = fauxGpg(bin);
      const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps, {
        signature: signatureFauxPgp,
      });
      rapatrier(montage, commit);
      sh(montage.clone, 'config', 'gpg.program', gpg);
      sh(montage.clone, 'config', 'gpg.x509.program', gpg);
      sh(montage.clone, 'config', 'gpg.format', 'openpgp');
      expect(verificationParLeDepot(montage.clone, commit)).toBe(0);

      attendreIllisible(montage, await montage.lire());
    });

    test('gpg.ssh.program remplacé par le dépôt, commit signé par une autre clé : illisible', async () => {
      const montage = preparer();
      const programme = fauxSshKeygen(join(montage.dossier, 'faux-ssh-keygen'), montage.vps);
      const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.autre);
      rapatrier(montage, commit);
      sh(montage.clone, 'config', 'gpg.ssh.program', programme);
      // Témoin : code 0, et même l'empreinte affichée est celle de la clé du VPS.
      expect(verificationNaive(montage.clone, commit, montage.signataires)).toBe(0);
      const empreinteAffichee = spawnSync(
        'git',
        [
          '-c',
          'gpg.format=ssh',
          '-c',
          `gpg.ssh.allowedSignersFile=${montage.signataires}`,
          'log',
          '-1',
          '--format=%GF',
          commit,
        ],
        { cwd: montage.clone, encoding: 'utf8' },
      ).stdout.trim();
      expect(empreinteAffichee).toBe(montage.vps.empreinte);

      attendreIllisible(montage, await montage.lire());
    });

    test('un faux ssh-keygen en tête du PATH du compte, autre clé : illisible', async () => {
      const montage = preparer();
      const bin = join(montage.dossier, 'bin-ssh');
      mkdirSync(bin);
      fauxSshKeygen(join(bin, 'ssh-keygen'), montage.vps);
      const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.autre);
      rapatrier(montage, commit);
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      expect(verificationNaive(montage.clone, commit, montage.signataires)).toBe(0);

      attendreIllisible(montage, await montage.lire());
    });

    test('gpg.ssh.allowedSignersFile changé par le dépôt vers une autre clé : illisible', async () => {
      const montage = preparer();
      const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.autre);
      rapatrier(montage, commit);
      const autres = ecrireSignataires(join(montage.dossier, 'autres_signers'), montage.autre);
      sh(montage.clone, 'config', 'gpg.format', 'ssh');
      sh(montage.clone, 'config', 'gpg.ssh.allowedSignersFile', autres);
      // Témoin : git sans option suit la config du dépôt et accepte l'autre clé.
      expect(verificationParLeDepot(montage.clone, commit)).toBe(0);

      attendreIllisible(montage, await montage.lire());
    });

    test('gpg.ssh.allowedSignersFile changé par le dépôt : la bonne clé reste lue', async () => {
      const montage = preparer();
      const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps);
      sh(montage.clone, 'config', 'gpg.format', 'ssh');
      sh(
        montage.clone,
        'config',
        'gpg.ssh.allowedSignersFile',
        ecrireSignataires(join(montage.dossier, 'autres_signers'), montage.autre),
      );
      await expect(montage.lire()).resolves.toMatchObject({ etat: 'lu', commit });
    });
  });
});

// Le vrai gpg, quand le poste l'a (Linux : /usr/bin/gpg). Sur un Mac sans GnuPG, le cas est
// sauté ; le faux gpg ci-dessus couvre la même attaque partout.
const GPG = ['/usr/bin/gpg', '/opt/homebrew/bin/gpg', '/usr/local/bin/gpg'].find((chemin) =>
  existsSync(chemin),
);

describe.skipIf(!sshKeygenDisponible || !GPG)('signature PGP avec un vrai gpg (§7)', () => {
  test('commit signé par une clé GPG jetable du trousseau du compte : illisible', async () => {
    const montage = preparer();
    const trousseau = join(montage.dossier, 'gnupg');
    mkdirSync(trousseau, { mode: 0o700 });
    const gpg = (args: string[], entree?: string) =>
      execFileSync(
        GPG!,
        [
          '--homedir',
          trousseau,
          '--batch',
          '--pinentry-mode',
          'loopback',
          '--passphrase',
          '',
          ...args,
        ],
        { encoding: 'utf8', input: entree, stdio: ['pipe', 'pipe', 'ignore'] },
      );
    gpg(['--quick-gen-key', 'Essai <essai@example.invalid>', 'ed25519', 'sign', 'never']);
    const empreinteGpg = /^fpr:+([0-9A-F]{40}):/m.exec(
      gpg(['--list-secret-keys', '--with-colons']),
    )![1]!;
    const texte = objetNonSigne(montage.origin, JSON.stringify(montage.verdict), montage.verdict);
    const signature = gpg(['--armor', '--detach-sign', '--local-user', empreinteGpg], texte);
    expect(signature).toContain('-----BEGIN PGP SIGNATURE-----');
    const commit = poserRefVerdict(
      montage.origin,
      montage.tete,
      ecrireCommit(montage.origin, avecSignature(texte, signature)),
    );
    rapatrier(montage, commit);
    vi.stubEnv('GNUPGHOME', trousseau);
    sh(montage.clone, 'config', 'gpg.program', GPG!);
    expect(verificationNaive(montage.clone, commit, montage.signataires)).toBe(0);

    attendreIllisible(montage, await montage.lire());
  }, 60_000);
});

/*
 * 77.6.3a, passe 2 : les retours de Codex sur 38bdd57f (tri-codex-7763a.md, D77.6-x, D77.6-af).
 *
 * Choix du testeur :
 * - D77.6-x : le git du PATH du processus n'est jamais employé pour la vérification ni pour
 *   les lectures d'objets du verdict ; un faux `git` en tête du PATH, qui délègue le reste au
 *   vrai git, ne change rien au résultat ;
 * - D77.6-af : l'analyse de la sortie de `verify-commit` est la fonction exportée
 *   `empreinteSignatureSsh(stdout, stderr)` de verdict-vps.ts. Elle rend l'empreinte
 *   `SHA256:…` de l'unique ligne `Good "git" signature for <principal> with ED25519 key
 *   <empreinte>` des deux flux réunis, et `null` sinon (aucune, ou plus d'une ligne `Good`).
 *   Le faux git ne peut plus servir à produire la sortie ambiguë une fois D77.6-x en place, et
 *   ssh-keygen est fixé : la fonction d'analyse est donc testée seule.
 */

/** Le vrai git, résolu dans le PATH du test avant qu'il ne soit remplacé. */
function vraiGit() {
  for (const dossier of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dossier)) continue;
    try {
      accessSync(join(dossier, 'git'), constants.X_OK);
      return join(dossier, 'git');
    } catch {
      // Dossier suivant.
    }
  }
  throw new Error('git introuvable');
}

/**
 * Un faux `git` en tête du PATH du compte : `verify-commit` annonce une bonne signature avec
 * l'empreinte attendue, et tout le reste (sauf `remplacer`) est délégué au vrai git.
 */
function fauxGit(montage: Montage, remplacer: string[] = []) {
  const bin = join(montage.dossier, 'bin-git');
  mkdirSync(bin);
  scriptFaux(
    join(bin, 'git'),
    [
      'case " $* " in',
      `  *" verify-commit "*) echo 'Good "git" signature for aid-ci with ED25519 key ${montage.vps.empreinte}' >&2; exit 0 ;;`,
      ...remplacer,
      'esac',
      `exec ${vraiGit()} "$@"`,
    ].join('\n'),
  );
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  return bin;
}

describe.skipIf(!sshKeygenDisponible)('git au chemin fixe, jamais celui du PATH (D77.6-x)', () => {
  test('un faux git en tête du PATH qui annonce une bonne signature : un commit non signé reste illisible', async () => {
    const montage = preparer();
    const commit = publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    expect(verificationNaive(montage.origin, commit, montage.signataires)).not.toBe(0);
    fauxGit(montage);
    // Témoin : le faux git est bien celui du PATH, et il ment.
    const temoin = spawnSync('git', ['verify-commit', commit], {
      cwd: montage.origin,
      encoding: 'utf8',
    });
    expect(temoin.status).toBe(0);
    expect(temoin.stderr).toContain(montage.vps.empreinte);

    attendreIllisible(montage, await montage.lire());
  });

  test('un faux git en tête du PATH qui remplace le contenu du verdict : le verdict signé est lu', async () => {
    const montage = preparer();
    const rouge = {
      ...montage.verdict,
      conclusion: 'failure' as const,
      jobs: montage.verdict.jobs.map((job) => ({
        ...job,
        conclusion: 'failure' as const,
        raison: 'sortie 1',
      })),
    };
    expect(validerVerdictDepot(rouge)).toEqual(rouge);
    const commit = publierVerdictSigne(montage.origin, rouge, montage.vps);
    const faux = join(montage.dossier, 'verdict-vert.json');
    writeFileSync(faux, JSON.stringify(montage.verdict));
    fauxGit(montage, [`  *" cat-file blob "*) cat '${faux}'; exit 0 ;;`]);

    await expect(montage.lire()).resolves.toEqual({
      etat: 'lu',
      commit,
      verdict: resumeAttendu(rouge),
    });
  });
});

describe('analyse de la sortie de verify-commit (D77.6-af)', () => {
  const attendue = `SHA256:${'A'.repeat(43)}`;
  const autre = `SHA256:${'B'.repeat(43)}`;
  const bonne = (empreinte: string) =>
    `Good "git" signature for aid-ci with ED25519 key ${empreinte}`;

  test.each([
    ['sur stderr seul', '', `${bonne(attendue)}\n`],
    ['sur stdout seul', `${bonne(attendue)}\n`, ''],
    ['entourée d’autres lignes', 'gpg: rien\n', `avant\n${bonne(attendue)}\napres\n`],
  ])('une seule ligne Good %s : son empreinte', (_cas, stdout, stderr) => {
    expect(empreinteSignatureSsh(stdout, stderr)).toBe(attendue);
  });

  test.each([
    ['deux lignes Good contradictoires sur stderr', '', `${bonne(attendue)}\n${bonne(autre)}\n`],
    ['deux lignes Good contradictoires, une par flux', `${bonne(attendue)}\n`, `${bonne(autre)}\n`],
    ['la contradictoire en premier', `${bonne(autre)}\n`, `${bonne(attendue)}\n`],
    ['deux fois la même ligne Good', '', `${bonne(attendue)}\n${bonne(attendue)}\n`],
    ['aucune ligne Good', '', 'Could not verify signature.\n'],
    ['une empreinte mal formée', '', `${bonne('SHA256:court')}\n`],
    ['une clé autre qu’ED25519', '', `Good "git" signature for aid-ci with RSA key ${attendue}\n`],
  ])('%s : null', (_cas, stdout, stderr) => {
    expect(empreinteSignatureSsh(stdout, stderr)).toBeNull();
  });
});

/*
 * 77.6.3a, passe 3 : les retours de Codex sur fbb8a487 (tri-codex-7763a-b.md, D77.6-ah,
 * D77.6-an).
 *
 * Choix du testeur :
 * - D77.6-ah : la sélection du verdict (les deux `ls-remote` de la ref) passe par le git au
 *   chemin fixe. Un faux git du PATH qui ne ment QUE sur `ls-remote`, en désignant un ancien
 *   vert signé déjà présent dans le clone, ne change pas le verdict lu : le rouge publié, ou
 *   `illisible`, jamais le vert ;
 * - D77.6-an : `empreinteSignatureSsh` exige exactement une empreinte `SHA256:` reconnue
 *   (`SHA256:` suivi de 43 caractères base64) dans stdout et stderr réunis, en plus de
 *   l'unique ligne `Good`. Deux empreintes, même identiques, même sur la seule ligne `Good`,
 *   rendent `null`.
 */

describe.skipIf(!sshKeygenDisponible)('sélection du verdict par le git fixe (D77.6-ah)', () => {
  test('un vert signé ancien déjà récupéré, un rouge courant, un faux git qui ment sur ls-remote : jamais le vert', async () => {
    const montage = preparer();
    const vert = { ...montage.verdict, juge_le: '2026-12-18T10:05:00.000Z' };
    const rouge = {
      ...verdictValide({ depot: id, tete: montage.tete, main, empreinte, conclusion: 'failure' }),
      juge_le: '2026-12-18T10:30:00.000Z',
    };
    expect(validerVerdictDepot(vert)).toEqual(vert);
    expect(validerVerdictDepot(rouge)).toEqual(rouge);
    const commitVert = rapatrier(montage, publierVerdictSigne(montage.origin, vert, montage.vps));
    // Le VPS rejuge la tête en rouge : la ref distante désigne désormais le rouge.
    const commitRouge = publierVerdictSigne(montage.origin, rouge, montage.vps);
    expect(sh(montage.origin, 'rev-parse', `refs/aid-ci/${montage.tete}`)).toBe(commitRouge);
    fauxGit(montage, [
      `  *" ls-remote "*"refs/aid-ci/"*) printf '%s\\trefs/aid-ci/%s\\n' ${commitVert} ${montage.tete}; exit 0 ;;`,
    ]);
    // Témoin : le git du PATH désigne bien le vieux vert.
    const temoin = spawnSync('git', ['ls-remote', 'origin', `refs/aid-ci/${montage.tete}`], {
      cwd: montage.clone,
      encoding: 'utf8',
    });
    expect(temoin.stdout.trim()).toBe(`${commitVert}\trefs/aid-ci/${montage.tete}`);

    const lecture = await montage.lire();

    expect(lecture).not.toMatchObject({ etat: 'lu', commit: commitVert });
    const issue =
      lecture.etat === 'lu'
        ? { commit: lecture.commit, verdict: lecture.verdict }
        : { etat: lecture.etat };
    expect([
      { commit: commitRouge, verdict: resumeAttendu(rouge) },
      { etat: 'illisible' },
    ]).toContainEqual(issue);
  });
});

describe('une seule empreinte dans la sortie réunie (D77.6-an)', () => {
  const attendue = `SHA256:${'A'.repeat(43)}`;
  const autre = `SHA256:${'B'.repeat(43)}`;
  const bonne = (empreinte: string, principal = 'aid-ci') =>
    `Good "git" signature for ${principal} with ED25519 key ${empreinte}`;

  test.each([
    ['deux empreintes sur la seule ligne Good', '', `${bonne(attendue, autre)}\n`],
    ['la même empreinte deux fois sur la seule ligne Good', '', `${bonne(attendue, attendue)}\n`],
    [
      'une ligne Good et une autre empreinte sur une autre ligne',
      '',
      `${bonne(attendue)}\n${autre}\n`,
    ],
    [
      'une ligne Good sur stdout, une autre empreinte sur stderr',
      `${bonne(attendue)}\n`,
      `clé ${autre}\n`,
    ],
    ['une autre empreinte avant la ligne Good', `note ${autre}\n`, `${bonne(attendue)}\n`],
  ])('%s : null', (_cas, stdout, stderr) => {
    expect(empreinteSignatureSsh(stdout, stderr)).toBeNull();
  });
});

/*
 * 77.6.3a, relecture du lab sur la #254 (tri-lab-254.md, D77.6-ay, ba, bd, be), au niveau de
 * `lireVerdictVps`.
 *
 * Choix du testeur :
 * - D77.6-ay : un objet libre du clone réécrit (ou planté avant le fetch par SHA, que le fetch ne
 *   remplace pas), zlib valide, au même chemin `.git/objects/xx/…`, rend `illisible` avec la
 *   raison fixe RAISON_ALTERE, jamais `lu`. Les trois objets lus sont couverts : blob, arbre,
 *   commit ;
 * - D77.6-ba : un verdict dont `juge_le` dépasse maintenant + 10 minutes rend `illisible` avec la
 *   raison fixe RAISON_FUTUR, sans appel de `memoriser` ; à maintenant + 9 minutes, il est lu ;
 * - D77.6-bd : l'empreinte figée au chargement de la configuration est passée à la lecture dans
 *   le troisième argument, `{ id, signataires, empreinteCle }`. Si l'empreinte relue du fichier
 *   en diffère : `illisible`, RAISON_CLE_CHANGEE (texte du tri) ;
 * - D77.6-be : un `gpg.openpgp.program` de la config locale du clone, qui imprime la bonne ligne
 *   `Good` et la bonne empreinte, reste sans effet (comportement existant, figé ici).
 */

const RAISON_ALTERE = 'Objet du verdict altéré.';
const RAISON_FUTUR = 'Verdict daté dans le futur.';
const RAISON_CLE_CHANGEE = 'Clé de signature changée depuis le démarrage.';

function verdictRouge(montage: Montage, juge_le = '2026-12-18T10:30:00.000Z') {
  const rouge = {
    ...verdictValide({ depot: id, tete: montage.tete, main, empreinte, conclusion: 'failure' }),
    juge_le,
  };
  expect(validerVerdictDepot(rouge)).toEqual(rouge);
  return rouge;
}

/**
 * Les pid des processus ssh-keygen (le programme lui-même, pas le git qui le nomme dans ses
 * options) dont la ligne de commande nomme `chemin`. Une erreur de lecture de `/proc` ou de `ps`
 * est levée ; seul un processus disparu pendant le parcours est ignoré.
 */
function sshKeygenEnCours(chemin: string): string[] {
  if (existsSync('/proc/self/cmdline'))
    return readdirSync('/proc')
      .filter((entree) => /^\d+$/.test(entree))
      .filter((pid) => {
        let args: string[];
        try {
          args = readFileSync(join('/proc', pid, 'cmdline'), 'utf8').split('\0');
        } catch (erreur) {
          const code = (erreur as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ESRCH') return false;
          throw erreur;
        }
        return basename(args[0] ?? '') === 'ssh-keygen' && args.includes(chemin);
      });
  // Sans /proc (macOS) : `ps` joint les arguments par des espaces. Le programme est le premier
  // mot (`/usr/bin/ssh-keygen`, sans espace) ; le chemin, qui peut en contenir (TMPDIR), est
  // cherché dans la ligne entière, sans découpage. `ps` est borné : bloqué, il figerait la boucle
  // d'événements, donc l'échéance du montage, le délai de git et celui de vitest.
  let sortie: string;
  try {
    sortie = execFileSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='], {
      encoding: 'utf8',
      timeout: DELAI_PS,
      killSignal: 'SIGKILL',
    });
  } catch (erreur) {
    if ((erreur as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw erreur;
    throw new Error(`montage : ps sans réponse en ${DELAI_PS} ms`, { cause: erreur });
  }
  return sortie
    .split('\n')
    .map((ligne) => /^\s*(\d+)\s+(.*)$/.exec(ligne))
    .filter((trouve) => trouve !== null)
    .filter(
      ([, , args]) => basename(args!.split(' ', 1)[0]!) === 'ssh-keygen' && args!.includes(chemin),
    )
    .map(([, pid]) => pid!);
}

/**
 * D77.6-ay : l'échéance unique de la détection des deux ssh-keygen de verify-commit
 * (find-principals, puis verify), sous les 10 s que le daemon donne à verify-commit
 * (`src/daemon/boucle/verdict-vps.ts`) : passée, le montage sert lui-même les ssh-keygen en
 * attente, et git se termine avant d'être tué. Une échéance relancée à chaque lecteur ne
 * bornerait pas mieux le second : git serait tué avant qu'elle tombe, sans diagnostic. La
 * détection des deux prend moins d'une seconde, même sous charge.
 */
const ECHEANCE_SSH_KEYGEN = 8_000;
/** Les lecteurs ssh-keygen attendus : find-principals, puis verify. */
const LECTEURS_SSH_KEYGEN = 2;
/** Le délai maximal d'un appel de `ps` (détection sans /proc). */
const DELAI_PS = 2_000;
/** L'intervalle de la recherche du ssh-keygen suivant (attente d'une condition). */
const INTERVALLE_SSH_KEYGEN = 5;

/**
 * D77.6-ay : la fenêtre entre `verify-commit` et la relecture du commit, sans toucher au git
 * fixe. Le fichier de signataires devient une FIFO servie par le test, avec le contenu du vrai
 * fichier, une fois par lecteur, dans l'ordre de la lecture :
 * 1. le daemon lit le fichier pour l'empreinte (D77.6-bd), seul lecteur avant git ;
 * 2. chaque ssh-keygen lancé par verify-commit (find-principals, puis verify) le lit à son tour.
 * Chaque lecteur est servi une seule fois, et la FIFO n'est rouverte qu'à l'apparition du
 * ssh-keygen suivant : le lecteur précédent a alors fermé la FIFO (le daemon lance git après sa
 * lecture, git attend la fin de chaque ssh-keygen avant le suivant), et ne peut pas recevoir le
 * contenu une seconde fois. Rouvrir aussitôt, comme une boucle d'ouvertures, peut servir le
 * lecteur qui n'a pas encore vu la fin de fichier : le daemon lit alors deux entrées, rend
 * RAISON_SIGNATAIRES, et git ne tourne jamais (gate node 24).
 * Le contenu servi se termine sans saut de ligne : ssh-keygen, qui s'arrête à la première entrée
 * reconnue, doit attendre la fin de fichier pour lire la dernière ligne, donc la fermeture de la
 * FIFO par le test. Il ne peut pas sortir, ni git lancer le ssh-keygen suivant, tant que
 * l'écriture est ouverte : sinon, le suivant l'ouvre encore ouverte, et lit un fichier vide.
 * Quand le premier ssh-keygen existe, git a déjà lu l'objet (et vérifié son empreinte) :
 * `pendant` est appelé une fois, avant de le servir.
 * Sortie bornée : sans les deux ssh-keygen détectés à l'échéance, sur une erreur de détection
 * (`ps` compris, borné) ou de `pendant`, l'échec est noté, chaque lecteur en attente ou à venir
 * est servi (git se termine), et `arreter` lève l'échec.
 */
async function servirSignatairesEnFifo(montage: Montage, pendant: () => void) {
  const chemin = join(montage.dossier, 'cles', 'allowed_signers_fifo');
  execFileSync('mkfifo', [chemin]);
  const contenu = Buffer.from(readFileSync(montage.signataires, 'utf8').trimEnd());
  let arret = false;
  let fait = false;
  let detectes = 0;
  let expire = false;
  let enAttente = false;
  let echec: { erreur: unknown } | undefined;
  // Débloque l'ouverture en écriture en attente d'un lecteur ; `ecrire` dit alors de ne rien écrire.
  const debloquer = () => {
    if (enAttente) closeSync(openSync(chemin, constants.O_RDONLY | constants.O_NONBLOCK));
  };
  // Une ouverture en écriture, bloquante jusqu'au lecteur, puis le contenu et la fin de fichier.
  const servir = async (ecrire: () => boolean) => {
    enAttente = true;
    const fichier = await open(chemin, 'w').finally(() => (enAttente = false));
    try {
      if (ecrire()) await fichier.writeFile(contenu);
    } finally {
      await fichier.close();
    }
  };
  const minuterie = setTimeout(() => {
    if (detectes >= LECTEURS_SSH_KEYGEN) return;
    expire = true;
    debloquer();
  }, ECHEANCE_SSH_KEYGEN);
  const boucle = (async () => {
    try {
      await servir(() => !arret && !expire);
      const servis = new Set<string>();
      while (!arret && !echec) {
        if (expire)
          throw new Error(
            detectes === 0
              ? `montage : aucun ssh-keygen détecté avant l'échéance (${ECHEANCE_SSH_KEYGEN} ms)`
              : `montage : ${detectes} ssh-keygen détecté sur ${LECTEURS_SSH_KEYGEN} avant l'échéance (${ECHEANCE_SSH_KEYGEN} ms)`,
          );
        const lecteur = sshKeygenEnCours(chemin).find((pid) => !servis.has(pid));
        if (lecteur === undefined) {
          // Attente de l'apparition du ssh-keygen suivant (condition, pas une durée).
          await new Promise((resoudre) => setTimeout(resoudre, INTERVALLE_SSH_KEYGEN));
          continue;
        }
        detectes += 1;
        servis.add(lecteur);
        if (!fait) {
          try {
            pendant();
            fait = true;
          } catch (erreur) {
            // Levée par `arreter` ; ssh-keygen est servi quand même, pour que git se termine.
            echec = { erreur };
          }
        }
        await servir(() => !arret && !expire);
      }
    } catch (erreur) {
      echec ??= { erreur };
    }
    // Après un échec : chaque lecteur en attente, ou à venir, est servi, pour que git se termine.
    // Un lecteur parti (EPIPE) n'arrête pas ce service ; seule la première erreur est gardée.
    while (!arret) {
      try {
        await servir(() => !arret);
      } catch (erreur) {
        echec ??= { erreur };
      }
    }
  })();
  return {
    chemin,
    reecrit: () => fait,
    async arreter() {
      arret = true;
      clearTimeout(minuterie);
      let fini = false;
      void boucle.then(
        () => (fini = true),
        () => (fini = true),
      );
      while (!fini) {
        debloquer();
        await new Promise((resoudre) => setTimeout(resoudre, 10));
      }
      await boucle;
      // Un ssh-keygen encore bloqué à l'ouverture (git tué) reçoit la fin de fichier et sort.
      try {
        closeSync(openSync(chemin, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch (erreur) {
        if ((erreur as NodeJS.ErrnoException).code !== 'ENXIO') echec ??= { erreur };
      }
      if (echec) throw echec.erreur;
    },
  };
}

describe.skipIf(!sshKeygenDisponible)('chaque objet lu est rattaché à son oid (D77.6-ay)', () => {
  test('D77.6-ay blob du verdict réécrit après le fetch (failure → success) : illisible, jamais lu', async () => {
    const montage = preparer();
    const rouge = verdictRouge(montage);
    const commit = publierVerdictSigne(montage.origin, rouge, montage.vps);
    // Première lecture : le rouge signé est lu, et ses objets sont récupérés dans le clone.
    await expect(montage.lire()).resolves.toEqual({
      etat: 'lu',
      commit,
      verdict: resumeAttendu(rouge),
    });
    const blob = sh(montage.clone, 'rev-parse', `${commit}:verdict.json`);
    exigerObjetLibre(montage.clone, blob);
    const vert = { ...montage.verdict, juge_le: rouge.juge_le };
    reecrireObjetLibre(montage.clone, blob, 'blob', JSON.stringify(vert));

    const lecture = await montage.lire();

    expect(lecture.etat).not.toBe('lu');
    attendreIllisible(montage, lecture, RAISON_ALTERE);
  });

  test('D77.6-ay arbre du verdict réécrit vers un blob vert : illisible, jamais lu', async () => {
    const montage = preparer();
    const rouge = verdictRouge(montage);
    const commit = publierVerdictSigne(montage.origin, rouge, montage.vps);
    await expect(montage.lire()).resolves.toMatchObject({ etat: 'lu', commit });
    const arbre = sh(montage.clone, 'rev-parse', `${commit}^{tree}`);
    exigerObjetLibre(montage.clone, arbre);
    const vert = { ...montage.verdict, juge_le: rouge.juge_le };
    const blobVert = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: montage.clone,
      input: JSON.stringify(vert),
    })
      .toString()
      .trim();
    reecrireObjetLibre(
      montage.clone,
      arbre,
      'tree',
      Buffer.concat([Buffer.from('100644 verdict.json\0'), Buffer.from(blobVert, 'hex')]),
    );

    const lecture = await montage.lire();

    expect(lecture.etat).not.toBe('lu');
    attendreIllisible(montage, lecture, RAISON_ALTERE);
  });

  test('D77.6-ay blob du verdict planté avant le fetch par SHA (success sous l’oid du failure) : illisible', async () => {
    const montage = preparer();
    const rouge = verdictRouge(montage);
    const commit = publierVerdictSigne(montage.origin, rouge, montage.vps);
    const blob = sh(montage.origin, 'rev-parse', `${commit}:verdict.json`);
    // Rien n'est encore dans le clone : le blob vert est planté sous l'oid du blob rouge.
    expect(spawnSync('git', ['cat-file', '-e', blob], { cwd: montage.clone }).status).not.toBe(0);
    const vert = { ...montage.verdict, juge_le: rouge.juge_le };
    reecrireObjetLibre(montage.clone, blob, 'blob', JSON.stringify(vert));

    const lecture = await montage.lire();

    expect(lecture.etat).not.toBe('lu');
    attendreIllisible(montage, lecture, RAISON_ALTERE);
    // Le fetch par SHA n'a pas remplacé l'objet planté.
    expect(octetsObjet(montage.clone, 'blob', blob).toString()).toBe(JSON.stringify(vert));
  });

  test('D77.6-ay commit réécrit entre verify-commit et sa relecture (contenu d’un ancien vert signé) : illisible, jamais lu', async () => {
    const montage = preparer();
    const vert = { ...montage.verdict, juge_le: '2026-12-18T10:05:00.000Z' };
    const commitVert = rapatrier(montage, publierVerdictSigne(montage.origin, vert, montage.vps));
    const rouge = verdictRouge(montage);
    const commitRouge = rapatrier(montage, publierVerdictSigne(montage.origin, rouge, montage.vps));
    exigerObjetLibre(montage.clone, commitRouge);
    const ancien = octetsObjet(montage.clone, 'commit', commitVert);
    const fenetre = await servirSignatairesEnFifo(montage, () =>
      reecrireObjetLibre(montage.clone, commitRouge, 'commit', ancien),
    );

    let lecture: LectureVerdictVps;
    try {
      lecture = await montage.lire({ signataires: fenetre.chemin });
    } catch (erreur) {
      // Le montage est arrêté quand même ; l'erreur de la lecture reste celle du test.
      await fenetre.arreter().catch(() => {});
      throw erreur;
    }
    await fenetre.arreter();

    // Montage : l'objet a bien été réécrit pendant la vérification de signature.
    expect(fenetre.reecrit(), 'montage : réécriture pendant verify-commit').toBe(true);
    expect(lecture).not.toMatchObject({ etat: 'lu' });
    attendreIllisible(montage, lecture, RAISON_ALTERE);
    // Témoin : réécrit avant elle, le commit est refusé par verify-commit lui-même ; la prise
    // est donc bien la fenêtre entre la vérification et la relecture.
    expect(verificationNaive(montage.clone, commitRouge, montage.signataires)).not.toBe(0);
    // Délai : au pire, l'échéance du montage (8 s), puis git servi par le montage ou tué par le
    // daemon (10 s), et les témoins ; les 5 s par défaut de vitest couperaient avant l'échéance.
  }, 30_000);
});

describe.skipIf(!sshKeygenDisponible)('un verdict daté dans le futur (D77.6-ba)', () => {
  test('D77.6-ba juge_le au-delà de maintenant + 10 minutes : illisible, jamais mémorisé', async () => {
    const montage = preparer();
    const dans = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const memoriser = vi.fn<(jugeLe: string) => void>();
    const options = { id, signataires: montage.signataires, empreinteCle: montage.vps.empreinte };

    // Dans la marge : lu, et mémorisé.
    const proche = { ...montage.verdict, juge_le: dans(9) };
    expect(validerVerdictDepot(proche)).toEqual(proche);
    publierVerdictSigne(montage.origin, proche, montage.vps);
    await expect(
      lireVerdictVps(montage.clone, montage.tete, options, memoriser),
    ).resolves.toMatchObject({ etat: 'lu', verdict: { juge_le: proche.juge_le } });
    expect(memoriser).toHaveBeenCalledTimes(1);
    expect(memoriser).toHaveBeenLastCalledWith(proche.juge_le);

    // Au-delà : refusé avant la mémorisation.
    memoriser.mockClear();
    const futur = { ...montage.verdict, juge_le: dans(60) };
    expect(validerVerdictDepot(futur)).toEqual(futur);
    publierVerdictSigne(montage.origin, futur, montage.vps);
    const lecture = await lireVerdictVps(montage.clone, montage.tete, options, memoriser);

    attendreIllisible(montage, lecture, RAISON_FUTUR);
    expect(memoriser).not.toHaveBeenCalled();
  });
});

describe.skipIf(!sshKeygenDisponible)('la clé épinglée au démarrage (D77.6-bd)', () => {
  test('D77.6-bd fichier de signataires changé pour une autre clé depuis le démarrage : illisible', async () => {
    const montage = preparer();
    // L'empreinte figée au chargement de la configuration, passée avec le chemin du fichier.
    const options = {
      id,
      signataires: montage.signataires,
      empreinteCle: montage.vps.empreinte,
    };
    const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps);
    await expect(lireVerdictVps(montage.clone, montage.tete, options)).resolves.toEqual({
      etat: 'lu',
      commit,
      verdict: resumeAttendu(montage.verdict),
    });

    // Rotation sans redémarrage : le fichier désigne l'autre clé, qui signe un verdict plus récent.
    ecrireSignataires(montage.signataires, montage.autre);
    const suivant = { ...montage.verdict, juge_le: '2026-12-18T10:30:00.000Z' };
    const commitAutre = publierVerdictSigne(montage.origin, suivant, montage.autre);
    // Témoin : la nouvelle clé du fichier vérifie bien le nouveau commit.
    expect(
      verificationNaive(montage.origin, commitAutre, montage.signataires),
      'montage : la clé du fichier doit vérifier le commit',
    ).toBe(0);

    attendreIllisible(
      montage,
      await lireVerdictVps(montage.clone, montage.tete, options),
      RAISON_CLE_CHANGEE,
    );
  });
});

describe.skipIf(!sshKeygenDisponible)('gpg.openpgp.program du clone (D77.6-be)', () => {
  test('D77.6-be un faux programme openpgp qui imprime la bonne ligne Good et la bonne empreinte : illisible', async () => {
    const montage = preparer();
    const programme = scriptFaux(
      join(montage.dossier, 'faux-openpgp'),
      [
        'cat > /dev/null',
        'echo "[GNUPG:] NEWSIG"',
        'echo "[GNUPG:] GOODSIG 0123456789ABCDEF aid-ci"',
        'echo "[GNUPG:] VALIDSIG 0123456789ABCDEF0123456789ABCDEF01234567 2026-12-22 1766400000 0 4 0 22 10 00 0123456789ABCDEF0123456789ABCDEF01234567"',
        'echo "[GNUPG:] TRUST_ULTIMATE 0 pgp"',
        `echo 'Good "git" signature for aid-ci with ED25519 key ${montage.vps.empreinte}' >&2`,
        'exit 0',
      ].join('\n'),
    );
    const commit = publierVerdictSigne(montage.origin, montage.verdict, montage.vps, {
      signature: signatureFauxPgp,
    });
    rapatrier(montage, commit);
    sh(montage.clone, 'config', 'gpg.openpgp.program', programme);
    // Témoin : sans la parade, git suit la config locale et accepte le commit.
    expect(verificationNaive(montage.clone, commit, montage.signataires)).toBe(0);
    const sortie = spawnSync(
      'git',
      [
        '-c',
        'gpg.format=ssh',
        '-c',
        `gpg.ssh.allowedSignersFile=${montage.signataires}`,
        'verify-commit',
        commit,
      ],
      { cwd: montage.clone, encoding: 'utf8' },
    );
    expect(`${sortie.stdout}${sortie.stderr}`).toContain(montage.vps.empreinte);

    attendreIllisible(montage, await montage.lire());
  });
});
