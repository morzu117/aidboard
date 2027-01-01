import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { analyserDeclaration } from '../../ci/declaration.js';
import { validerVerdictDepot } from '../../ci/verdict-depot.js';
import {
  depotGitHubLocal,
  empreinteDeclarationMain,
  lireVerdictVps,
  type ResumeVerdict,
} from '../../src/daemon/boucle/verdict-vps.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { exigerObjetLibre, octetsObjet, reecrireObjetLibre } from '../helpers/objets-git.js';
import {
  commitVerdict as commitNonSigne,
  JOURNAL_SECRET,
  resumeAttendu,
  verdictValide,
  type OptionsPublication,
} from '../helpers/verdict-vps.js';
import {
  avecSignature,
  creerCle,
  ecrireCommit,
  ecrireSignataires,
  poserRefVerdict,
  signerSsh,
} from '../helpers/verdict-signe.js';

// 77.6.3a (D77.6-q) : les verdicts sont signés par la clé du VPS ; chaque refus ci-dessous
// porte donc sur un commit bien signé, et garde sa raison d'origine.
const RAISON_SIGNATURE = 'Signature du verdict invalide.';
const dossierCles = mkdtempSync(join(tmpdir(), 'aid-verdict-vps-cles-'));
afterAll(() => rmSync(dossierCles, { recursive: true, force: true }));
const cle = creerCle(dossierCles, 'vps');
const signataires = ecrireSignataires(join(dossierCles, 'allowed_signers'), cle);

/** Le commit de verdict du helper, re-signé par la clé du VPS. */
function commitVerdict(depotNu: string, contenu: string | Buffer, options?: OptionsPublication) {
  const texte = execFileSync(
    'git',
    ['cat-file', 'commit', commitNonSigne(depotNu, contenu, options)],
    {
      cwd: depotNu,
      encoding: 'utf8',
    },
  );
  return ecrireCommit(depotNu, avecSignature(texte, signerSsh(texte, cle)));
}

function publierVerdict(
  depotNu: string,
  tete: string,
  contenu: string | Buffer,
  options?: OptionsPublication,
) {
  return poserRefVerdict(depotNu, tete, commitVerdict(depotNu, contenu, options));
}

const id = 'mon-depot';
const main = 'b'.repeat(40);
const empreinte = 'c'.repeat(40);
const UN_MIO = 1024 * 1024;

// §9 a : le format sha256 dépend de la version locale de git.
const sha256Disponible = (() => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-sonde-sha256-'));
  try {
    sh(dossier, 'init', '-q', '--object-format=sha256');
    return sh(dossier, 'rev-parse', '--show-object-format') === 'sha256';
  } catch {
    return false;
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
})();

const nettoyages: Array<() => void> = [];
afterEach(() => {
  for (const nettoyer of nettoyages.splice(0).reverse()) nettoyer();
});

function preparer() {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-verdict-vps-'));
  nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
  const { origin, clone } = makeOriginAndClone(dossier);
  const tete = sh(clone, 'rev-parse', 'HEAD');
  const verdict = verdictValide({ depot: id, tete, main, empreinte });
  // Le verdict fabriqué ici doit passer le validateur actuel de la CI.
  expect(validerVerdictDepot(verdict)).toEqual(verdict);
  const refsLocales = () => sh(clone, 'for-each-ref', '--format=%(refname) %(objectname)');
  return { dossier, origin, clone, tete, verdict, refsLocales };
}

type Montage = ReturnType<typeof preparer>;

async function lireIllisible(montage: Montage, tete = montage.tete, depot = id) {
  const lecture = await lireVerdictVps(montage.clone, tete, {
    id: depot,
    signataires,
    empreinteCle: cle.empreinte,
  });
  expect(lecture).toMatchObject({ etat: 'illisible' });
  const { raison } = lecture as { etat: 'illisible'; raison: string };
  // Raison à texte fixe : ni chemin local ni sortie de git.
  expect(raison).toBeTypeOf('string');
  expect(raison.trim()).not.toBe('');
  expect(raison).not.toContain(montage.dossier);
  // Le commit est bien signé : le refus garde sa raison d'origine.
  expect(raison).not.toBe(RAISON_SIGNATURE);
  return lecture;
}

describe('lireVerdictVps (D77.6-b)', () => {
  test('rend absent sans ref refs/aid-ci/<tête>', async () => {
    const montage = preparer();
    await expect(
      lireVerdictVps(montage.clone, montage.tete, { id, signataires, empreinteCle: cle.empreinte }),
    ).resolves.toEqual({
      etat: 'absent',
    });
  });

  test('ne prend pas le verdict publié pour une autre tête', async () => {
    const montage = preparer();
    const autre = 'e'.repeat(40);
    publierVerdict(
      montage.origin,
      autre,
      JSON.stringify(verdictValide({ depot: id, tete: autre, main, empreinte })),
    );
    await expect(
      lireVerdictVps(montage.clone, montage.tete, { id, signataires, empreinteCle: cle.empreinte }),
    ).resolves.toEqual({
      etat: 'absent',
    });
  });

  test('lit un verdict valide et rend le commit et le résumé', async () => {
    const montage = preparer();
    const commit = publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    const lecture = await lireVerdictVps(montage.clone, montage.tete, {
      id,
      signataires,
      empreinteCle: cle.empreinte,
    });
    expect(lecture).toEqual({ etat: 'lu', commit, verdict: resumeAttendu(montage.verdict) });
  });

  test.each(['failure', 'action_required'] as const)(
    'lit un verdict %s sans le juger',
    async (conclusion) => {
      const montage = preparer();
      const verdict = verdictValide({ depot: id, tete: montage.tete, main, empreinte, conclusion });
      expect(validerVerdictDepot(verdict)).toEqual(verdict);
      const commit = publierVerdict(montage.origin, montage.tete, JSON.stringify(verdict));
      await expect(
        lireVerdictVps(montage.clone, montage.tete, {
          id,
          signataires,
          empreinteCle: cle.empreinte,
        }),
      ).resolves.toEqual({
        etat: 'lu',
        commit,
        verdict: resumeAttendu(verdict),
      });
    },
  );

  test('le résumé ne porte aucun journal de job', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    const lecture = await lireVerdictVps(montage.clone, montage.tete, {
      id,
      signataires,
      empreinteCle: cle.empreinte,
    });
    expect(lecture.etat).toBe('lu');
    const { verdict } = lecture as { etat: 'lu'; verdict: ResumeVerdict };
    expect(JSON.stringify(lecture)).not.toContain(JOURNAL_SECRET);
    expect(Object.keys(verdict).sort()).toEqual(
      ['conclusion', 'depot', 'empreinte', 'jobs', 'juge_le', 'main', 'tete'].sort(),
    );
    for (const job of verdict.jobs) {
      expect(Object.keys(job).sort()).toEqual(['conclusion', 'nom', 'raison']);
    }
  });

  test('ne crée aucune ref locale, ni refs/aid-ci/*, ni FETCH_HEAD', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    const avant = montage.refsLocales();
    const fetchHead = join(
      montage.clone,
      sh(montage.clone, 'rev-parse', '--git-path', 'FETCH_HEAD'),
    );
    const fetchHeadAvant = existsSync(fetchHead);
    // §9 c : refs/remotes/* intact, comparé tel que git le liste.
    const remotes = () => sh(montage.clone, 'for-each-ref', 'refs/remotes');
    const remotesAvant = remotes();
    expect(remotesAvant).toContain('refs/remotes/origin/main');

    expect(
      (
        await lireVerdictVps(montage.clone, montage.tete, {
          id,
          signataires,
          empreinteCle: cle.empreinte,
        })
      ).etat,
    ).toBe('lu');

    expect(sh(montage.clone, 'for-each-ref', 'refs/aid-ci')).toBe('');
    expect(montage.refsLocales()).toBe(avant);
    expect(existsSync(fetchHead)).toBe(fetchHeadAvant);
    expect(remotes()).toBe(remotesAvant);
  });

  test('laisse refs/remotes/* intact, même si un refspec d’origin couvre refs/aid-ci', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    // Un fetch de la ref par son nom la recopierait ici ; le fetch par SHA, non.
    sh(
      montage.clone,
      'config',
      '--add',
      'remote.origin.fetch',
      '+refs/aid-ci/*:refs/remotes/origin/aid-ci/*',
    );
    const remotes = () => sh(montage.clone, 'for-each-ref', 'refs/remotes');
    const avant = remotes();

    expect(
      (
        await lireVerdictVps(montage.clone, montage.tete, {
          id,
          signataires,
          empreinteCle: cle.empreinte,
        })
      ).etat,
    ).toBe('lu');

    expect(remotes()).toBe(avant);
    expect(sh(montage.clone, 'for-each-ref', 'refs/remotes/origin/aid-ci')).toBe('');
  });

  test('refuse un commit de verdict qui a un parent', async () => {
    const montage = preparer();
    const contenu = JSON.stringify(montage.verdict);
    const parent = commitVerdict(montage.origin, contenu);
    publierVerdict(montage.origin, montage.tete, contenu, { parent });
    await lireIllisible(montage);
  });

  test('refuse un fichier en trop dans l’arbre', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict), {
      enPlus: { 'autre.txt': 'en trop\n' },
    });
    await lireIllisible(montage);
  });

  test('refuse un arbre dont l’unique fichier ne s’appelle pas verdict.json', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict), {
      nom: 'autre.json',
    });
    await lireIllisible(montage);
  });

  test('refuse un verdict.json de mode autre que 100644', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict), {
      mode: '100755',
    });
    await lireIllisible(montage);
  });

  test('accepte un blob d’exactement 1 Mio', async () => {
    const montage = preparer();
    const json = JSON.stringify(montage.verdict);
    // Des espaces finaux : JSON.parse les accepte, seule la taille change.
    const contenu = json + ' '.repeat(UN_MIO - Buffer.byteLength(json));
    expect(Buffer.byteLength(contenu)).toBe(UN_MIO);
    publierVerdict(montage.origin, montage.tete, contenu);
    expect(
      (
        await lireVerdictVps(montage.clone, montage.tete, {
          id,
          signataires,
          empreinteCle: cle.empreinte,
        })
      ).etat,
    ).toBe('lu');
  });

  test('refuse un blob de plus de 1 Mio, même s’il porte un verdict valide', async () => {
    const montage = preparer();
    const json = JSON.stringify(montage.verdict);
    const contenu = json + ' '.repeat(UN_MIO + 1 - Buffer.byteLength(json));
    expect(Buffer.byteLength(contenu)).toBe(UN_MIO + 1);
    expect(validerVerdictDepot(JSON.parse(contenu))).toEqual(montage.verdict);
    publierVerdict(montage.origin, montage.tete, contenu);
    await lireIllisible(montage);
  });

  test('refuse un JSON invalide', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict).slice(0, -1));
    await lireIllisible(montage);
  });

  test('refuse un verdict que le schéma rejette', async () => {
    const montage = preparer();
    const refuse = { ...montage.verdict, refus: null };
    expect(validerVerdictDepot(refuse)).toBeNull();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(refuse));
    await lireIllisible(montage);
  });

  test('refuse un verdict publié pour une autre tête que celle de sa ref', async () => {
    const montage = preparer();
    const autre = verdictValide({ depot: id, tete: 'e'.repeat(40), main, empreinte });
    expect(validerVerdictDepot(autre)).toEqual(autre);
    publierVerdict(montage.origin, montage.tete, JSON.stringify(autre));
    await lireIllisible(montage);
  });

  test('refuse un verdict d’un autre dépôt que l’id configuré', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    await lireIllisible(montage, montage.tete, 'autre-depot');
  });

  test('refuse un verdict jugé par un autre que la CI locale', async () => {
    const montage = preparer();
    publierVerdict(
      montage.origin,
      montage.tete,
      JSON.stringify({ ...montage.verdict, juge_par: 'aid-ci-autre' }),
    );
    await lireIllisible(montage);
  });

  test('rend illisible sans remote origin', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    sh(montage.clone, 'remote', 'remove', 'origin');
    await lireIllisible(montage);
  });

  test.skipIf(!sha256Disponible)(
    'rend illisible, sans lever, dans un dépôt au format d’objet sha256 (§9 a)',
    async () => {
      const dossier = mkdtempSync(join(tmpdir(), 'aid-verdict-vps-sha256-'));
      nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
      const origin = join(dossier, 'origin.git');
      const clone = join(dossier, 'clone');
      mkdirSync(origin);
      mkdirSync(clone);
      sh(origin, 'init', '-q', '--bare', '--object-format=sha256', '-b', 'main');
      sh(clone, 'init', '-q', '--object-format=sha256', '-b', 'main');
      expect(sh(clone, 'rev-parse', '--show-object-format')).toBe('sha256');
      sh(clone, 'remote', 'add', 'origin', origin);
      commitFile(clone, 'README.md', '# dépôt sha256\n', 'initial');
      sh(clone, 'push', '-q', '-u', 'origin', 'main');
      const tete = sh(clone, 'rev-parse', 'HEAD');
      expect(tete).toMatch(/^[0-9a-f]{64}$/);
      // Un verdict est bien publié pour cette tête : « absent » n'est pas une réponse.
      // Fabriqué sur une tête SHA-1 (le nom d'unité l'exige), puis porté sur la tête sha256.
      const verdict = {
        ...verdictValide({ depot: id, tete: 'a'.repeat(40), main, empreinte }),
        tete,
      };
      publierVerdict(origin, tete, JSON.stringify(verdict));
      expect(sh(clone, 'ls-remote', 'origin', `refs/aid-ci/${tete}`)).not.toBe('');

      const lecture = await lireVerdictVps(clone, tete, {
        id,
        signataires,
        empreinteCle: cle.empreinte,
      });
      expect(lecture).toMatchObject({ etat: 'illisible' });
      const { raison } = lecture as { etat: 'illisible'; raison: string };
      expect(raison.trim()).not.toBe('');
      expect(raison).not.toContain(dossier);
      expect(sh(clone, 'for-each-ref', 'refs/aid-ci')).toBe('');
    },
  );

  test('rend illisible quand origin est injoignable', async () => {
    const montage = preparer();
    sh(montage.clone, 'remote', 'set-url', 'origin', join(montage.dossier, 'absent.git'));
    await lireIllisible(montage);
  });

  // Re-dev 1, constat 4 : un refspec générique ne crée aucune ref, FETCH_HEAD garde son contenu.
  test('laisse les refs et FETCH_HEAD intacts avec un refspec générique +*:refs/remotes/origin/*', async () => {
    const montage = preparer();
    publierVerdict(montage.origin, montage.tete, JSON.stringify(montage.verdict));
    sh(montage.clone, 'fetch', '-q', 'origin');
    const fetchHead = join(
      montage.clone,
      sh(montage.clone, 'rev-parse', '--git-path', 'FETCH_HEAD'),
    );
    const fetchHeadAvant = readFileSync(fetchHead, 'utf8');
    expect(fetchHeadAvant).not.toBe('');
    sh(montage.clone, 'config', '--add', 'remote.origin.fetch', '+*:refs/remotes/origin/*');
    const avant = montage.refsLocales();

    expect(
      (
        await lireVerdictVps(montage.clone, montage.tete, {
          id,
          signataires,
          empreinteCle: cle.empreinte,
        })
      ).etat,
    ).toBe('lu');

    expect(montage.refsLocales()).toBe(avant);
    expect(readFileSync(fetchHead, 'utf8')).toBe(fetchHeadAvant);
  });

  // Re-dev 1, constat 5 : `cat-file <type>` déréférence un tag annoté ; le type est exigé.
  function objet(depot: string, type: string, contenu: string) {
    return execFileSync('git', ['hash-object', '-t', type, '-w', '--literally', '--stdin'], {
      cwd: depot,
      input: contenu,
      encoding: 'utf8',
    }).trim();
  }

  test('refuse un commit de verdict remplacé par un tag annoté qui le désigne', async () => {
    const montage = preparer();
    const { origin, tete } = montage;
    const commit = commitVerdict(origin, JSON.stringify(montage.verdict));
    const tag = objet(
      origin,
      'tag',
      `object ${commit}\ntype commit\ntag verdict\ntagger t <t@t> 0 +0000\n\nverdict\n`,
    );
    sh(origin, 'update-ref', `refs/aid-ci/${tete}`, tag);
    await lireIllisible(montage);
  });

  // Re-dev 1, constat 6 : la ref distante est relue après la validation.
  test.each(['déplacée vers un verdict rouge', 'supprimée'] as const)(
    'rend illisible si la ref de verdict est %s pendant la lecture',
    async (cas) => {
      const montage = preparer();
      const { origin, tete } = montage;
      const vert = publierVerdict(origin, tete, JSON.stringify(montage.verdict));
      // Le commit vert reste joignable sur origin : seul refs/aid-ci/<tête> bouge.
      sh(origin, 'update-ref', 'refs/garde/vert', vert);
      const rouge = commitVerdict(
        origin,
        JSON.stringify(verdictValide({ depot: id, tete, main, empreinte, conclusion: 'failure' })),
      );
      const geste =
        cas === 'supprimée'
          ? `update-ref -d refs/aid-ci/${tete}`
          : `update-ref refs/aid-ci/${tete} ${rouge}`;
      // A2 (D77.6-x) : le verdict est lu par /usr/bin/git, hors PATH. L'upload-pack d'origin est
      // donc enveloppé par la config du clone (remote.origin.uploadpack) : au fetch qui demande
      // le commit vert, il déplace la ref d'origin avant de rendre la main au fetch.
      const vrai = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const enveloppe = join(montage.dossier, 'upload-pack.cjs');
      writeFileSync(
        enveloppe,
        `#!${process.execPath}
const { execFileSync, spawn } = require('node:child_process');
const vrai = ${JSON.stringify(vrai)};
const enfant = spawn(vrai, ['upload-pack', ...process.argv.slice(2)], {
  stdio: ['pipe', 'inherit', 'inherit'],
});
let demandes = '';
enfant.stdin.on('error', () => {});
process.stdin.on('data', (morceau) => {
  demandes += morceau.toString('latin1');
  enfant.stdin.write(morceau);
});
process.stdin.on('end', () => enfant.stdin.end());
enfant.on('exit', (code) => {
  if (demandes.includes(${JSON.stringify(`want ${vert}`)}))
    execFileSync(vrai, ['--git-dir=' + ${JSON.stringify(origin)}, ...${JSON.stringify(geste.split(' '))}]);
  process.exit(code ?? 1);
});
`,
        { mode: 0o755 },
      );
      sh(montage.clone, 'config', 'remote.origin.uploadpack', enveloppe);

      await lireIllisible(montage);
      // Le fetch a bien eu lieu, et la ref a bougé entre ls-remote et la relecture.
      expect(sh(origin, 'for-each-ref', '--format=%(objectname)', `refs/aid-ci/${tete}`)).toBe(
        cas === 'supprimée' ? '' : rouge,
      );
    },
  );
});

describe('empreinteDeclarationMain (D77.6-c)', () => {
  const declaration = JSON.stringify({
    schema: 'aid-ci-declaration/1',
    jobs: [{ nom: 'gate-24', image: 'node22', etapes: ['npm ci'], delaiMinutes: 15 }],
  });

  function commettreDeclaration(clone: string, contenu: string) {
    mkdirSync(join(clone, '.aid'), { recursive: true });
    writeFileSync(join(clone, '.aid', 'ci.json'), contenu);
    sh(clone, 'add', '.aid/ci.json');
    sh(clone, 'commit', '-qm', 'déclaration');
    return sh(clone, 'rev-parse', 'HEAD');
  }

  test('rend l’oid du blob .aid/ci.json au commit de main', async () => {
    expect(analyserDeclaration(declaration)).not.toHaveProperty('raison');
    const { clone } = preparer();
    const shaMain = commettreDeclaration(clone, declaration);
    commitFile(clone, 'suite.md', 'après main\n');
    expect(await empreinteDeclarationMain(clone, shaMain)).toBe(
      sh(clone, 'rev-parse', `${shaMain}:.aid/ci.json`),
    );
  });

  test('rend null sans déclaration', async () => {
    const { clone, tete } = preparer();
    expect(await empreinteDeclarationMain(clone, tete)).toBeNull();
  });

  test('rend null pour une déclaration invalide', async () => {
    const { clone } = preparer();
    const shaMain = commettreDeclaration(clone, '{}');
    expect(await empreinteDeclarationMain(clone, shaMain)).toBeNull();
  });

  test('rend null, sans lever, pour un commit inconnu', async () => {
    const { clone } = preparer();
    await expect(empreinteDeclarationMain(clone, 'f'.repeat(40))).resolves.toBeNull();
  });
});

describe('depotGitHubLocal (D77.6-e)', () => {
  test.each([
    ['https://github.com/exemple/depot.git', 'exemple/depot'],
    ['https://github.com/exemple/depot', 'exemple/depot'],
    ['git@github.com:exemple/depot.git', 'exemple/depot'],
    ['ssh://git@github.com/exemple/depot.git', 'exemple/depot'],
    ['https://gitlab.com/exemple/depot.git', null],
    ['https://github.com/exemple/depot/autre.git', null],
    ['/chemin/local/depot.git', null],
  ])('lit %s comme %s', async (url, attendu) => {
    const { clone } = preparer();
    sh(clone, 'remote', 'set-url', 'origin', url);
    expect(await depotGitHubLocal(clone)).toBe(attendu);
  });

  test('lit remote.origin.url tel quel, sans réécriture insteadOf', async () => {
    const { clone, origin } = preparer();
    sh(clone, 'remote', 'set-url', 'origin', 'https://github.com/exemple/depot.git');
    sh(clone, 'config', `url.${origin}.insteadOf`, 'https://github.com/exemple/depot.git');
    expect(await depotGitHubLocal(clone)).toBe('exemple/depot');
  });

  test('rend null sans remote origin', async () => {
    const { clone } = preparer();
    sh(clone, 'remote', 'remove', 'origin');
    expect(await depotGitHubLocal(clone)).toBeNull();
  });

  // Re-dev 1, constat 3 (D77.6-m) : une erreur de lecture n'est pas une URL non GitHub.
  test('rend erreur, sans lever, quand git ne peut pas lire la config', async () => {
    const { clone } = preparer();
    sh(clone, 'remote', 'set-url', 'origin', 'https://github.com/exemple/depot.git');
    const config = join(clone, '.git', 'config');
    writeFileSync(config, readFileSync(config, 'utf8') + '[cassée\n');
    await expect(depotGitHubLocal(clone)).resolves.toBe('erreur');
  });

  test('rend erreur, sans lever, quand le worktree n’existe plus', async () => {
    const { dossier } = preparer();
    await expect(depotGitHubLocal(join(dossier, 'absent'))).resolves.toBe('erreur');
  });

  // Re-dev 2 (review Codex 2, D77.6-m) : une config illisible n'est pas une clé absente.
  test('rend erreur, et non null, quand le fichier de config est un dossier', async () => {
    const { clone } = preparer();
    const config = join(clone, '.git', 'config');
    rmSync(config);
    mkdirSync(config);
    await expect(depotGitHubLocal(clone)).resolves.toBe('erreur');
  });

  // Ce que git 2.54 rend pour `--get` sur une config inaccessible : sortie 1 et un avertissement.
  test('rend erreur, et non null, quand git sort en 1 avec un diagnostic', async () => {
    const { dossier, clone } = preparer();
    sh(clone, 'remote', 'set-url', 'origin', 'https://github.com/exemple/depot.git');
    const vrai = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = join(dossier, 'bin-git-config');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = config ]; then
    echo "warning: unable to access '.git/config': Is a directory" >&2
    exit 1
  fi
done
exec '${vrai}' "$@"
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    nettoyages.push(() => vi.unstubAllEnvs());
    await expect(depotGitHubLocal(clone)).resolves.toBe('erreur');
  });

  test.each([
    [
      ['https://gitlab.com/exemple/depot.git', 'https://github.com/exemple/depot.git'],
      'exemple/depot',
    ],
    [['https://github.com/exemple/depot.git', 'https://gitlab.com/exemple/depot.git'], null],
    [
      ['https://github.com/premier/depot.git', 'https://github.com/dernier/depot.git'],
      'dernier/depot',
    ],
  ])('plusieurs remote.origin.url %j : la dernière compte (%s)', async (urls, attendu) => {
    const { clone } = preparer();
    sh(clone, 'config', '--unset-all', 'remote.origin.url');
    for (const url of urls) sh(clone, 'config', '--add', 'remote.origin.url', url);
    expect(await depotGitHubLocal(clone)).toBe(attendu);
  });
});

/*
 * 77.6.3a, re-dev 1 de la relecture du lab (tri-lab-254.md, D77.6-bg) : côté daemon, la
 * déclaration de main est lue par une chaîne vérifiée, commit de main → arbre racine → entrée
 * `.aid` → arbre `.aid` → entrée `ci.json` → blob, chaque objet rattaché à son oid par sha1.
 *
 * Choix du testeur : main porte la déclaration courante ; une ancienne déclaration valide (celle
 * d'un commit plus ancien) est présente dans le clone. Un objet libre de la chaîne de main est
 * réécrit dans le clone (zlib valide, même chemin) pour que `<main>:.aid/ci.json` désigne
 * l'ancienne : `empreinteDeclarationMain` rend `null`, jamais l'oid de l'ancienne.
 */
describe('empreinteDeclarationMain, chaîne rattachée à ses oid (D77.6-bg)', () => {
  const courante = JSON.stringify({
    schema: 'aid-ci-declaration/1',
    jobs: [{ nom: 'gate-24', image: 'node22', etapes: ['npm ci'], delaiMinutes: 20 }],
  });
  const ancienne = JSON.stringify({
    schema: 'aid-ci-declaration/1',
    jobs: [{ nom: 'gate-24', image: 'node22', etapes: ['npm ci'], delaiMinutes: 15 }],
  });

  function commettre(clone: string, contenu: string) {
    mkdirSync(join(clone, '.aid'), { recursive: true });
    writeFileSync(join(clone, '.aid', 'ci.json'), contenu);
    sh(clone, 'add', '.aid/ci.json');
    sh(clone, 'commit', '-qm', 'déclaration');
    return sh(clone, 'rev-parse', 'HEAD');
  }

  test.each([
    ['le sous-arbre .aid', (commit: string) => `${commit}:.aid`, 'tree'],
    ['l’arbre racine', (commit: string) => `${commit}^{tree}`, 'tree'],
    ['le commit de main', (commit: string) => commit, 'commit'],
  ] as const)(
    'D77.6-bg %s de main réécrit pour désigner l’ancienne déclaration : null',
    async (_cas, objet, type) => {
      expect(analyserDeclaration(courante)).not.toHaveProperty('raison');
      expect(analyserDeclaration(ancienne)).not.toHaveProperty('raison');
      const { clone } = preparer();
      const ancien = commettre(clone, ancienne);
      const shaMain = commettre(clone, courante);
      const blobAncien = sh(clone, 'rev-parse', `${ancien}:.aid/ci.json`);
      const blobCourant = sh(clone, 'rev-parse', `${shaMain}:.aid/ci.json`);
      expect(blobAncien).not.toBe(blobCourant);
      // Témoin : avant la réécriture, l'empreinte est celle de la déclaration courante.
      expect(await empreinteDeclarationMain(clone, shaMain)).toBe(blobCourant);

      // L'objet de main prend le contenu de son homologue de l'ancien commit.
      const cible = sh(clone, 'rev-parse', objet(shaMain));
      exigerObjetLibre(clone, cible);
      reecrireObjetLibre(
        clone,
        cible,
        type,
        octetsObjet(clone, type, sh(clone, 'rev-parse', objet(ancien))),
      );
      // Témoin : le git du test désigne maintenant l'ancienne déclaration pour main.
      expect(sh(clone, 'rev-parse', `${shaMain}:.aid/ci.json`)).toBe(blobAncien);

      await expect(empreinteDeclarationMain(clone, shaMain)).resolves.toBeNull();
    },
  );
});
