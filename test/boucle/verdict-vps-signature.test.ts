import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot.js';
import { lireVerdictVps, type LectureVerdictVps } from '../../src/daemon/boucle/verdict-vps.js';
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
