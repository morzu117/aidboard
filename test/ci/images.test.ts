import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { IMAGES_DECLARABLES } from '../../ci/declaration.js';
import { IMAGES } from '../../ci/images.js';
import { JOBS } from '../../ci/jobs.js';

const cheminNode = new URL('../../ci/Containerfile.node', import.meta.url);
const cheminPython = new URL('../../ci/Containerfile.python', import.meta.url);

function versionUvDuContratCli(): string {
  const job = JOBS.find(({ cle }) => cle === 'contrat-cli');
  const etape = job?.etapes.find((e) => /\buv==/.test(e));
  const version = etape?.match(/\buv==([0-9.]+)/)?.[1];
  if (!version) throw new Error('version de uv introuvable dans le job contrat-cli');
  return version;
}

describe('IMAGES', () => {
  it('a exactement les clés de IMAGES_DECLARABLES', () => {
    expect(Object.keys(IMAGES).sort()).toEqual([...IMAGES_DECLARABLES].sort());
  }, 1000);

  it.each([
    ['node20', 'Containerfile.node', 'NODE_VERSION=20'],
    ['node22', 'Containerfile.node', 'NODE_VERSION=22'],
    ['node24', 'Containerfile.node', 'NODE_VERSION=24'],
    ['node22-uv-playwright', 'Containerfile.e2e', 'NODE_VERSION=22'],
    ['python3.10', 'Containerfile.python', 'PYTHON_VERSION=3.10'],
    ['python3.11', 'Containerfile.python', 'PYTHON_VERSION=3.11'],
    ['python3.12', 'Containerfile.python', 'PYTHON_VERSION=3.12'],
    ['python3.13', 'Containerfile.python', 'PYTHON_VERSION=3.13'],
    ['python3.14', 'Containerfile.python', 'PYTHON_VERSION=3.14'],
  ])(
    'donne pour %s la recette %s et l’argument %s',
    (nom, recette, argument) => {
      expect((IMAGES as Record<string, { recette: string; argument: string }>)[nom]).toEqual({
        recette,
        argument,
      });
    },
    1000,
  );
});

describe('ci/Containerfile.node', () => {
  it('existe et déclare NODE_VERSION', async () => {
    const contenu = await readFile(cheminNode, 'utf8');
    expect(contenu).toMatch(/^ARG NODE_VERSION\b/m);
  }, 1000);

  it('part de docker.io/library/node en variante bookworm, jamais latest', async () => {
    const contenu = await readFile(cheminNode, 'utf8');
    expect(contenu).toMatch(/^FROM docker\.io\/library\/node:[^\n]*bookworm/m);
    expect(contenu).not.toMatch(/latest/);
  }, 1000);

  it('crée /run/user/1000 en mode 0700 pour l’UID 1000', async () => {
    const contenu = await readFile(cheminNode, 'utf8');
    expect(contenu).toMatch(/\/run\/user\/1000\b/);
    expect(contenu).toMatch(/\b0700\b/);
    expect(contenu).toMatch(/chown[^\n]*(?:1000:1000|node:node)/);
  }, 1000);

  it('active corepack sans invite de téléchargement', async () => {
    const contenu = await readFile(cheminNode, 'utf8');
    expect(contenu).toMatch(/corepack enable/);
    expect(contenu).toMatch(/COREPACK_ENABLE_DOWNLOAD_PROMPT=0/);
  }, 1000);
});

describe('ci/Containerfile.python', () => {
  it('existe et déclare PYTHON_VERSION', async () => {
    const contenu = await readFile(cheminPython, 'utf8');
    expect(contenu).toMatch(/^ARG PYTHON_VERSION\b/m);
  }, 1000);

  it('part de docker.io/library/python en variante bookworm, jamais latest', async () => {
    const contenu = await readFile(cheminPython, 'utf8');
    expect(contenu).toMatch(/^FROM docker\.io\/library\/python:[^\n]*bookworm/m);
    expect(contenu).not.toMatch(/latest/);
  }, 1000);

  it('crée /run/user/1000 en mode 0700 pour l’UID 1000', async () => {
    const contenu = await readFile(cheminPython, 'utf8');
    expect(contenu).toMatch(/\/run\/user\/1000\b/);
    expect(contenu).toMatch(/\b0700\b/);
    expect(contenu).toMatch(/chown[^\n]*(?:1000:1000|node:node)/);
  }, 1000);

  it('installe uv à la même version que l’étape du job contrat-cli de ci/jobs.ts', async () => {
    const version = versionUvDuContratCli();
    expect(version).toBe('0.12.19');
    const contenu = await readFile(cheminPython, 'utf8');
    expect(contenu).toMatch(new RegExp(`\\buv==${version.replace(/\./g, '\\.')}\\b`));
  }, 1000);

  it('crée un compte d’UID 1000 avec le domicile /home/node', async () => {
    const contenu = await readFile(cheminPython, 'utf8');
    expect(contenu).toMatch(/useradd[^\n]*(?:-u|--uid)[ =]?1000/);
    expect(contenu).toMatch(/\/home\/node\b/);
  }, 1000);

  it('fixe UV_PYTHON_DOWNLOADS=never', async () => {
    const contenu = await readFile(cheminPython, 'utf8');
    expect(contenu).toMatch(/UV_PYTHON_DOWNLOADS=never/);
  }, 1000);

  it('installe un Java 17 sans interface, pour les tests Spark', async () => {
    const contenu = await readFile(cheminPython, 'utf8');
    expect(contenu).toMatch(/--no-install-recommends[^\n]*\bopenjdk-17-jre-headless\b/);
    expect(contenu).toMatch(/rm -rf \/var\/lib\/apt\/lists/);
  }, 1000);
});

describe('ci/Containerfile.e2e', () => {
  it('aligne uv et Playwright sur les recettes Python et aidboard', async () => {
    const contenu = await readFile(new URL('../../ci/Containerfile.e2e', import.meta.url), 'utf8');
    const python = await readFile(cheminPython, 'utf8');
    const aidboard = await readFile(new URL('../../ci/Containerfile', import.meta.url), 'utf8');
    const uv = /\buv==[0-9.]+\b/;
    const playwright = /^ARG PLAYWRIGHT_VERSION=[0-9.]+$/m;
    expect(python).toMatch(uv);
    expect(aidboard).toMatch(playwright);
    expect(contenu.match(uv)?.[0]).toBe(python.match(uv)?.[0]);
    expect(contenu.match(playwright)?.[0]).toBe(aidboard.match(playwright)?.[0]);
  }, 1000);

  it('préinstalle Python 3.12, Chromium et WebKit pour les jobs sans root', async () => {
    const contenu = await readFile(new URL('../../ci/Containerfile.e2e', import.meta.url), 'utf8');
    expect(contenu).toContain('ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python');
    expect(contenu).toContain('uv python install 3.12');
    expect(contenu).toContain('ENV UV_PYTHON_DOWNLOADS=never');
    expect(contenu).toContain('ENV UV_PYTHON=3.12');
    expect(contenu).toContain('ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright');
    expect(contenu).toContain(
      'playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium webkit',
    );
    expect(contenu).toContain('chown -R 1000:1000 /ms-playwright');
  }, 1000);
});
