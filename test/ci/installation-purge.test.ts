import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JOBS } from '../../ci/jobs.js';
import type { Resultat } from '../../ci/resultat.js';
import { superviser } from '../../ci/superviseur.js';

const { attendre } = vi.hoisted(() => ({ attendre: vi.fn() }));
vi.mock('node:timers/promises', () => ({ setTimeout: attendre }));

const sha = 'a'.repeat(40);
const jour = 86_400_000;
const maintenant = Date.UTC(2026, 0, 31);
const ancien = maintenant - 31 * jour;
const modules = import.meta.glob<{ purger?: Purger }>([
  '../../ci/superviseur.ts',
  '../../ci/*purg*.ts',
]);
type Purger = (
  resultats: string,
  tetesActuelles: ReadonlySet<string>,
  maintenant: number,
  jours?: number,
) => void | Promise<unknown>;
let dossier: string;
let resultats: string;

beforeEach(async () => {
  dossier = await mkdtemp(join(tmpdir(), 'aid-ci-purge-'));
  resultats = join(dossier, 'resultats');
  await mkdir(resultats);
});

afterEach(async () => {
  await rm(dossier, { recursive: true, force: true });
});

async function chargerPurge(): Promise<Purger> {
  const candidats = await Promise.all(Object.values(modules).map((importer) => importer()));
  const purger = candidats.find((module) => typeof module.purger === 'function')?.purger;
  expect(purger, 'La purge de 75.6a doit exposer purger').toBeTypeOf('function');
  return purger!;
}

async function ecrireResultats(
  dir: string,
  date: number,
  variante?:
    | 'trace absente'
    | 'trace périmée'
    | 'résultat invalide'
    | 'fichier étranger'
    | 'trace symbolique',
) {
  await mkdir(dir);
  const fin = new Date(date).toISOString();
  for (const [index, { cle, nomCheck }] of JOBS.entries()) {
    const resultat: Resultat = {
      schema: 'aid-ci-resultat/1',
      sha,
      cle,
      nomCheck,
      conclusion: 'success',
      invocation: 'a'.repeat(32),
      raison: 'Sortie 0',
      journal: '',
      debut: fin,
      fin,
    };
    const invalide = index === 0 && variante === 'résultat invalide';
    const json = JSON.stringify(invalide ? { ...resultat, surplus: true } : resultat) + '\n';
    const fichier = join(dir, `${cle}.json`);
    const trace = join(dir, `.${cle}.publie`);
    await writeFile(fichier, json);
    await utimes(fichier, date / 1000, date / 1000);
    if (index === 0 && variante === 'trace absente') continue;
    const version = invalide
      ? [json]
      : [
          resultat.invocation,
          index === 0 && variante === 'trace périmée' ? new Date(date - jour).toISOString() : fin,
        ];
    const empreinte = createHash('sha256').update(JSON.stringify(version)).digest('hex');
    if (index === 0 && variante === 'trace symbolique') {
      const cible = join(dossier, 'trace-exterieure');
      await writeFile(cible, empreinte);
      await symlink(cible, trace);
    } else {
      await writeFile(trace, empreinte);
    }
    await utimes(trace, date / 1000, date / 1000);
  }
  if (variante === 'fichier étranger') await writeFile(join(dir, 'annexe.txt'), 'à conserver');
  await utimes(dir, date / 1000, date / 1000);
}

it('purge un ancien dossier dont les six résultats sont publiés et conserve ses voisins', async () => {
  const cible = join(resultats, sha);
  await ecrireResultats(cible, ancien);
  await ecrireResultats(join(resultats, sha.slice(1)), ancien);
  await writeFile(join(resultats, 'annexe.txt'), 'à conserver');
  await (
    await chargerPurge()
  )(resultats, new Set(), maintenant);
  expect((await readdir(resultats)).sort()).toEqual([sha.slice(1), 'annexe.txt']);
  expect(await readFile(join(resultats, 'annexe.txt'), 'utf8')).toBe('à conserver');
});

it.each([
  ['tête actuelle', ancien, undefined, true],
  ['moins de 30 jours', maintenant - 29 * jour, undefined, false],
  ['30 jours exactement', maintenant - 30 * jour, undefined, false],
  ['trace absente', ancien, 'trace absente', false],
  ['trace périmée', ancien, 'trace périmée', false],
  ['résultat invalide', ancien, 'résultat invalide', false],
  ['fichier étranger', ancien, 'fichier étranger', false],
  ['trace symbolique', ancien, 'trace symbolique', false],
] as const)('conserve intégralement un dossier avec %s', async (_nom, date, variante, courante) => {
  const dir = join(resultats, sha);
  await ecrireResultats(dir, date, variante);
  const fichiers = (await readdir(dir)).sort();
  await (
    await chargerPurge()
  )(resultats, new Set(courante ? [sha] : []), maintenant);
  expect((await readdir(dir)).sort()).toEqual(fichiers);
});

it('ne suit pas un répertoire symbolique portant un SHA valide', async () => {
  const cible = join(dossier, 'exterieur');
  await ecrireResultats(cible, ancien);
  const lien = join(resultats, sha);
  await symlink(cible, lien, 'dir');
  await (
    await chargerPurge()
  )(resultats, new Set(), maintenant);
  expect((await lstat(lien)).isSymbolicLink()).toBe(true);
  expect(await readdir(cible)).toHaveLength(JOBS.length * 2);
});

it('honore la durée de rétention explicite', async () => {
  await ecrireResultats(join(resultats, sha), maintenant - 10 * jour);
  await (
    await chargerPurge()
  )(resultats, new Set(), maintenant, 7);
  expect(await readdir(resultats)).toEqual([]);
});

it('le superviseur purge au plus une fois par jour', async () => {
  const chemin = join(dossier, 'bin');
  await mkdir(chemin);
  await writeFile(join(chemin, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const controleur = new AbortController();
  let date = maintenant;
  let tours = 0;
  let reprendre: (() => void) | undefined;
  attendre.mockImplementation(() => {
    tours++;
    return new Promise<void>((resoudre) => {
      reprendre = resoudre;
    });
  });
  const dir = join(resultats, sha);
  await ecrireResultats(dir, ancien);
  const boucle = superviser(
    {
      depot: 'https://example.com/exemple/projet.git',
      chemin,
      travail: dossier,
      resultats,
      maintenant: () => date,
    },
    controleur.signal,
  );
  async function avancer(ms: number) {
    const prochainTour = tours + 1;
    date += ms;
    reprendre!();
    await vi.waitFor(() => expect(tours).toBe(prochainTour));
  }
  try {
    await vi.waitFor(() => expect(tours).toBe(1));
    if ((await readdir(resultats)).length > 0) await avancer(jour + 1000);
    expect(await readdir(resultats), 'Le superviseur doit effectuer la purge').toEqual([]);

    await ecrireResultats(dir, ancien);
    await avancer(1000);
    expect(await readdir(resultats)).toEqual([sha]);
    await avancer(jour + 1000);
    expect(await readdir(resultats)).toEqual([]);
  } finally {
    controleur.abort();
    reprendre?.();
    await boucle;
  }
});

it.each([true, false])('vérifie l’empreinte des traces d’essai (valide : %s)', async (valide) => {
  const cible = join(resultats, sha);
  await ecrireResultats(cible, ancien);
  for (const { cle } of JOBS) {
    const trace = join(cible, `.${cle}.publie`);
    const empreinte = valide ? await readFile(trace, 'utf8') : '0'.repeat(64);
    await writeFile(trace, `essai:${empreinte}`);
    await utimes(trace, ancien / 1000, ancien / 1000);
  }
  await (
    await chargerPurge()
  )(resultats, new Set(), maintenant);
  expect(await readdir(resultats)).toEqual(valide ? [] : [sha]);
});

it('purge seulement les remises orphelines de plus de 24 h, même interrompues', async () => {
  const { purgerBundles } = await import('../../ci/purge.js');
  const instance = `exemple-${sha}-${sha}-job`;
  const ancien = join(dossier, instance + '.bundle');
  const preparation = join(dossier, '.' + instance + '.bundle-123abc');
  const recent = join(dossier, instance + '2.bundle');
  const autre = join(dossier, 'autre.bundle');
  await mkdir(preparation);
  await writeFile(ancien, '');
  await writeFile(autre, '');
  await writeFile(recent, '');
  for (const nom of [ancien, preparation, autre]) await utimes(nom, 0, 0);
  await purgerBundles(dossier, Date.now());
  expect((await readdir(dossier)).sort()).toEqual([
    'autre.bundle',
    instance + '2.bundle',
    'resultats',
  ]);
});
