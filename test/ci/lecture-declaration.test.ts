import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TAILLE_MAX_DECLARATION } from '../../ci/declaration.js';
import { lireDeclaration } from '../../ci/lecture-declaration.js';

const executer = promisify(execFile);
const SHA_RE = /^[0-9a-f]{40}$/;
const delaiTest = 20_000;

// Dépôts jetables hermétiques : ni la config git de la machine, ni son identité.
const ENV_GIT = {
  PATH: process.env.PATH ?? '',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await executer('git', args, { cwd, env: ENV_GIT });
  return stdout.trim();
}

async function depotTemporaire(racine: string): Promise<string> {
  const depot = await mkdtemp(join(racine, 'depot-'));
  await git(depot, 'init', '-q', '-b', 'main');
  return depot;
}

async function commettre(
  depot: string,
  chemin: string,
  contenu: string,
  message = 'commit',
): Promise<string> {
  await mkdir(join(depot, dirname(chemin)), { recursive: true });
  await writeFile(join(depot, chemin), contenu);
  await git(depot, 'add', chemin);
  await git(depot, 'commit', '-q', '-m', message);
  return git(depot, 'rev-parse', 'HEAD');
}

function declarationValide(suffixe = ''): string {
  return JSON.stringify({
    schema: 'aid-ci-declaration/1',
    jobs: [{ nom: `job${suffixe}`, image: 'node22', etapes: ['npm ci'], delaiMinutes: 15 }],
  });
}

interface ResultatValide {
  etat: 'valide';
  main: string;
  declaration: { jobs: readonly { nom: string }[] };
}
interface ResultatAbsente {
  etat: 'absente';
  main: string;
}
interface ResultatInvalide {
  etat: 'invalide';
  main: string;
  raison: string;
}
type Resultat = ResultatValide | ResultatAbsente | ResultatInvalide;

let racine: string;

beforeEach(async () => {
  racine = await mkdtemp(join(tmpdir(), 'aid-ci-lecture-'));
});

afterEach(async () => {
  await rm(racine, { recursive: true, force: true });
});

async function dossierTravail(): Promise<string> {
  return mkdtemp(join(racine, 'travail-'));
}

function config(depot: string, travail: string) {
  return { depot, chemin: process.env.PATH ?? '', travail };
}

describe('lireDeclaration', () => {
  it(
    'rend la déclaration valide lue sur main, avec le sha de main',
    async () => {
      const depot = await depotTemporaire(racine);
      const sha = await commettre(depot, '.aid/ci.json', declarationValide('-m'));
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(resultat.etat).toBe('valide');
      expect(resultat.main).toMatch(SHA_RE);
      expect(resultat.main).toBe(sha);
      if (resultat.etat === 'valide') {
        expect(resultat.declaration.jobs[0]?.nom).toBe('job-m');
      }
    },
    delaiTest,
  );

  it(
    'ignore la déclaration d’une branche aid/* et lit celle de main',
    async () => {
      const depot = await depotTemporaire(racine);
      const shaMain = await commettre(depot, '.aid/ci.json', declarationValide('-main'));
      await git(depot, 'checkout', '-q', '-b', 'aid/sujet');
      await commettre(depot, '.aid/ci.json', declarationValide('-sujet'), 'autre déclaration');
      await git(depot, 'checkout', '-q', 'main');
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(resultat.etat).toBe('valide');
      expect(resultat.main).toBe(shaMain);
      if (resultat.etat === 'valide') {
        expect(resultat.declaration.jobs[0]?.nom).toBe('job-main');
      }
    },
    delaiTest,
  );

  it(
    'rend absente quand main n’a pas de déclaration, même si une branche en a une',
    async () => {
      const depot = await depotTemporaire(racine);
      const shaMain = await commettre(depot, 'README.md', '# rien ici\n');
      await git(depot, 'checkout', '-q', '-b', 'aid/sujet');
      await commettre(depot, '.aid/ci.json', declarationValide('-sujet'), 'déclaration ailleurs');
      await git(depot, 'checkout', '-q', 'main');
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(resultat.etat).toBe('absente');
      expect(resultat.main).toBe(shaMain);
    },
    delaiTest,
  );

  it(
    'rend invalide quand .aid/ci.json est un lien symbolique sur main',
    async () => {
      const depot = await depotTemporaire(racine);
      await mkdir(join(depot, '.aid'), { recursive: true });
      await writeFile(join(depot, 'cible.json'), declarationValide());
      await symlink('cible.json', join(depot, '.aid', 'ci.json'));
      await git(depot, 'add', '.');
      await git(depot, 'commit', '-q', '-m', 'lien symbolique');
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(resultat.etat).toBe('invalide');
    },
    delaiTest,
  );

  it(
    'n’accepte jamais .aid comme lien symbolique, même vers un dossier qui contient ci.json',
    async () => {
      const depot = await depotTemporaire(racine);
      await mkdir(join(depot, 'vrai-dossier'), { recursive: true });
      await writeFile(join(depot, 'vrai-dossier', 'ci.json'), declarationValide());
      await symlink('vrai-dossier', join(depot, '.aid'));
      await git(depot, 'add', '.');
      await git(depot, 'commit', '-q', '-m', '.aid en lien symbolique');
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(['absente', 'invalide']).toContain(resultat.etat);
    },
    delaiTest,
  );

  it(
    'rend invalide un fichier de 65537 octets',
    async () => {
      const depot = await depotTemporaire(racine);
      const contenu = ' '.repeat(TAILLE_MAX_DECLARATION + 1);
      expect(Buffer.byteLength(contenu, 'utf8')).toBe(TAILLE_MAX_DECLARATION + 1);
      await commettre(depot, '.aid/ci.json', contenu, 'fichier trop gros');
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(resultat.etat).toBe('invalide');
    },
    delaiTest,
  );

  it(
    'rend invalide un JSON illisible',
    async () => {
      const depot = await depotTemporaire(racine);
      await commettre(depot, '.aid/ci.json', '{ ceci n’est pas du json', 'json illisible');
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(resultat.etat).toBe('invalide');
    },
    delaiTest,
  );

  it(
    'rend invalide un schéma faux',
    async () => {
      const depot = await depotTemporaire(racine);
      await commettre(
        depot,
        '.aid/ci.json',
        JSON.stringify({ schema: 'autre-chose', jobs: [] }),
        'schéma faux',
      );
      const travail = await dossierTravail();
      const resultat = (await lireDeclaration(config(depot, travail))) as Resultat;
      expect(resultat.etat).toBe('invalide');
    },
    delaiTest,
  );

  it(
    'rejette la promesse quand le dépôt n’existe pas',
    async () => {
      const travail = await dossierTravail();
      await expect(
        lireDeclaration(config(join(racine, 'depot-absent'), travail)),
      ).rejects.toThrow();
    },
    delaiTest,
  );

  it(
    'nettoie le dossier de travail après un appel réussi et après un appel en échec',
    async () => {
      const depot = await depotTemporaire(racine);
      await commettre(depot, '.aid/ci.json', declarationValide());
      const travail = await dossierTravail();

      await lireDeclaration(config(depot, travail));
      expect(await readdir(travail)).toEqual([]);

      await expect(
        lireDeclaration(config(join(racine, 'depot-absent'), travail)),
      ).rejects.toThrow();
      expect(await readdir(travail)).toEqual([]);
    },
    delaiTest,
  );

  it(
    'rejette quand le signal est déjà annulé',
    async () => {
      const depot = await depotTemporaire(racine);
      await commettre(depot, '.aid/ci.json', declarationValide());
      const travail = await dossierTravail();
      const controleur = new AbortController();
      controleur.abort();
      await expect(lireDeclaration(config(depot, travail), controleur.signal)).rejects.toThrow();
    },
    delaiTest,
  );
});
