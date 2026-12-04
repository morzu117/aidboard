import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { startTestDaemon } from '../helpers/daemon.js';
import { courant, preparer } from './temoin-preparation.js';

async function ouvrirAttente() {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.designer();
  return t;
}

function observerCopies(
  dossier: string,
  panne?: 'archive' | 'tar' | 'exécutable',
  bloquer = false,
) {
  const bin = join(dossier, 'outils-copie');
  mkdirSync(bin);
  const journal = join(bin, 'archives.jsonl');
  const liberation = join(bin, 'liberation');
  const chemin = process.env.PATH;
  const preambule = `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const env = { ...process.env, PATH: ${JSON.stringify(chemin)} };
const executer = (outil) => process.exit(spawnSync(outil, args, { stdio: 'inherit', env }).status ?? 1);
`;
  writeFileSync(
    join(bin, 'git'),
    preambule +
      `
if (!args.includes('archive')) executer('git');
const sortie = args.find((arg) => arg.startsWith('--output=')).slice('--output='.length);
fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify(sortie) + '\\n');
if (${panne === 'archive'}) process.exit(42);
if (${bloquer}) {
  setInterval(() => {
    if (fs.existsSync(${JSON.stringify(liberation)})) executer('git');
  }, 10);
} else executer('git');
`,
    { mode: 0o700 },
  );
  if (panne === 'tar') {
    writeFileSync(join(bin, 'tar'), '#!/bin/sh\nexit 43\n', { mode: 0o700 });
  }
  vi.stubEnv('PATH', [bin, chemin].join(delimiter));
  return {
    archives: (): string[] =>
      existsSync(journal)
        ? readFileSync(journal, 'utf8')
            .trim()
            .split('\n')
            .map((ligne) => JSON.parse(ligne))
        : [],
    liberer: () => writeFileSync(liberation, ''),
  };
}

test.each(['archive', 'tar', 'exécutable'] as const)(
  'échec %s : une seule copie et arrêt de la désignation',
  async (panne) => {
    const t = await ouvrirAttente();
    const copie = observerCopies(t.home, panne);
    const journal = vi.spyOn(console, 'error').mockImplementation(() => {});
    if (panne === 'exécutable') {
      rmSync(t.agent);
      // Le shim Git délègue à son PATH initial. Le daemon ne voit que le shim et tar.
      const chemin = process.env.PATH!.split(delimiter);
      const outils = join(t.home, 'outils-sans-agent');
      mkdirSync(outils);
      const tar = chemin.map((dossier) => join(dossier, 'tar')).find(existsSync);
      expect(tar).toBeDefined();
      symlinkSync(tar!, join(outils, 'tar'));
      vi.stubEnv('PATH', [chemin[0], outils].join(delimiter));
    }

    const erreurs: unknown[] = [];
    for (let tic = 0; tic < 3; tic++) {
      await t.tic().catch((erreur: unknown) => erreurs.push(erreur));
    }
    expect.soft(t.lire().raisonArret).toBe('erreur_lancement');
    expect.soft(copie.archives()).toHaveLength(1);
    expect.soft(journal.mock.calls.flat().map(String).join('\n')).toMatch(/erreur_lancement/);
    expect(t.lancements()).toHaveLength(1);
    expect(erreurs).toEqual([]);
  },
);

test('deux tics concurrents ne produisent qu’une archive', async () => {
  const t = await ouvrirAttente();
  const copie = observerCopies(t.home);
  await Promise.all([t.tic(), t.tic()]);
  await t.attendreLancement(1);
  expect(copie.archives()).toHaveLength(1);
  expect(t.lancements()).toHaveLength(2);
});

test('le GO rend la main en moins de cinq secondes et abandonne la copie non terminée', async () => {
  const t = await ouvrirAttente();
  const copie = observerCopies(t.home, undefined, true);
  const tic = Promise.allSettled([t.tic()]);
  let resultatGo: Promise<PromiseSettledResult<void>[]> | undefined;
  try {
    await expect.poll(copie.archives).toHaveLength(1);
    expect(t.lancements()).toHaveLength(1);
    const debut = performance.now();
    let termine = false;
    const go = t.service.go(courant).then(() => {
      termine = true;
    });
    resultatGo = Promise.allSettled([go]);

    await expect.poll(() => termine, { timeout: 4_950 }).toBe(true);
    expect(performance.now() - debut).toBeLessThan(5000);
    await expect.poll(() => existsSync(dirname(copie.archives()[0]!))).toBe(false);
    expect(t.lire().tentatives).toBe(0);
  } finally {
    copie.liberer();
    await Promise.all([tic, resultatGo]);
  }
  await t.attendreLancement(1);
  expect(t.lancements()).toHaveLength(2);
  expect(t.lire().brouillon).toBeNull();
}, 12_000);

test('le démarrage du daemon supprime les copies de préparation orphelines', async () => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-test-orphelins-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(dossier, { recursive: true, force: true });
  });
  const temporaire = join(dossier, 'temporaire');
  mkdirSync(temporaire);
  const orpheline = mkdtempSync(join(temporaire, 'aid-preparation-'));
  writeFileSync(join(orpheline, 'base.tar'), 'archive interrompue');
  const voisine = mkdtempSync(join(temporaire, 'aid-autre-'));
  vi.stubEnv('TMPDIR', temporaire);

  const { d } = await startTestDaemon(join(dossier, 'aid'));
  try {
    expect(existsSync(orpheline)).toBe(false);
    expect(existsSync(voisine)).toBe(true);
  } finally {
    await d.stop();
  }
});
