import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot.js';
import {
  empreinteSignatureSsh,
  lireVerdictVps,
  type LectureVerdictVps,
} from '../../src/daemon/boucle/verdict-vps.js';
import { makeOriginAndClone, sh } from '../helpers/git.js';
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
    lireVerdictVps(clone, tete, { id, signataires: options.signataires ?? signataires });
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
