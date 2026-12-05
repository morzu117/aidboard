import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { poserOrigineBoucle, poserTemoinGitBoucle } from '../test/boucle/temoin-git.js';
import { commitFile, makeOriginAndClone, sh } from '../test/helpers/git.js';
import { capturerBoutons } from './captures-boutons.js';
import { createTopic, registerWorkspace } from './helpers.js';
import { expect, test, type Locator } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');
const faux = join(import.meta.dirname, '../test/fixtures/faux-agent-scenario-boucle.mjs');
const port = Number(process.env.AID_E2E_PORT ?? 4871) + 17;
const executer = promisify(execFile);

async function cliquer(bouton: Locator, noeud: string) {
  await expect(bouton).toHaveAttribute('data-node', noeud);
  await expect(bouton).toBeEnabled();
  await bouton.click();
}

test('73.6 : la Boucle affiche le refus du .skip puis relance le dev', async ({ browser }) => {
  const dossier = mkdtempSync(join(tmpdir(), 'aid-e2e-boucle-barrieres-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dossier,
    AID_HOME: dossier,
    TMPDIR: dossier,
    XDG_CONFIG_HOME: dossier,
    XDG_CACHE_HOME: dossier,
    AID_NO_BROWSER: '1',
    SHELL: '/bin/sh',
    PATH: [dossier, process.env.PATH].join(delimiter),
  };
  delete env.AID_URL;
  delete env.AID_TOKEN;
  let daemon: ReturnType<typeof spawn> | undefined;
  const contexte = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  try {
    writeFileSync(join(dossier, 'scenario'), 'nominal');
    writeFileSync(
      join(dossier, 'config.yaml'),
      `port: ${port}\nagents:\n  transport: stream\nmemory:\n  embeddings:\n    provider: off\nstructural:\n  engine: off\n`,
    );
    const fichier = 'test/note.test.cjs';
    const recette = `const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
test('la note', () => assert.match(readFileSync('note.txt', 'utf8'), /^Note vérifiée/));
`;
    const tourAcceptation = "    case 'acceptation':";
    const ajouterRecette = "      git('add', 'test/note.test.cjs');";
    const tourDev = "    case 'dev': {";
    const code = readFileSync(faux, 'utf8');
    expect(code).toContain(tourAcceptation);
    expect(code).toContain(ajouterRecette);
    expect(code).toContain(tourDev);
    const script = join(dossier, 'agent.mjs');
    writeFileSync(
      script,
      code
        .replace(
          tourAcceptation,
          `${tourAcceptation}
      if (existsSync('note.txt')) {
        while (!existsSync(join(dossier, 'fin-redev'))) await attendre(25);
      }`,
        )
        .replace(
          ajouterRecette,
          `      writeFileSync(${JSON.stringify(fichier)}, ${JSON.stringify(recette)});\n${ajouterRecette}`,
        )
        .replace(
          tourDev,
          `${tourDev}
      if (existsSync('note.txt')) {
        writeFileSync(join(dossier, 'redev-demarre'), '');
        while (!existsSync(join(dossier, 'fin-redev'))) await attendre(25);
      } else {
        writeFileSync(${JSON.stringify(fichier)}, ${JSON.stringify(recette.replace("test('la note'", "test.skip('la note'"))});
        git('add', ${JSON.stringify(fichier)});
      }`,
        ),
    );
    for (const fournisseur of ['claude', 'codex']) {
      writeFileSync(
        join(dossier, fournisseur),
        `#!/bin/sh
exec "${process.execPath}" "${script}" "${dossier}" "${fournisseur}" "$@"
`,
        { mode: 0o700 },
      );
    }

    const { clone: depot } = makeOriginAndClone(dossier, { name: 'depot-barrieres-fictif' });
    commitFile(
      depot,
      'agent.yml',
      `project: { namespace: aid }
phases: [plan, acceptation, dev, review]
capabilities: { dev_agent: claude, review_agent: codex }
guardrails: { redev_cap: 1 }
gates: { gate: "exit 0" }
acceptation: { chemins: ["test/"], lancer: { "test/": "node --test {fichiers}" } }
boucle: { echelle: [{ fournisseur: claude, modele: sonnet }, { fournisseur: codex }] }
`,
    );
    sh(depot, 'push', '-q', 'origin', 'HEAD');
    env.PATH = poserTemoinGitBoucle(dossier, depot, undefined, env.PATH).chemin;
    writeFileSync(join(dossier, 'fin-acceptation'), '');

    daemon = spawn(process.execPath, [cli, 'daemon'], { env, stdio: 'ignore' });
    const info = join(dossier, 'daemon.json');
    await expect
      .poll(() => existsSync(info) && JSON.parse(readFileSync(info, 'utf8')).pid)
      .toBe(daemon.pid);
    const { token } = JSON.parse(readFileSync(info, 'utf8')) as { token: string };
    const page = await contexte.newPage();
    await page.goto(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    await registerWorkspace(page, depot);
    const sujet = await createTopic(page, 'Sujet barrières fictif');
    poserOrigineBoucle(depot);

    const phase = page.getByTestId('boucle-phase');
    const lancer = page.getByTestId('boucle-lancer');
    const go = page.getByTestId('boucle-go');
    await cliquer(page.getByRole('button', { name: 'Boucle', exact: true }), 'boucle-ouvrir');
    await capturerBoutons(page, 'barrieres-lancement', lancer);
    await cliquer(lancer, 'boucle-lancer');
    await expect(phase).toHaveText('En attente du GO');
    await capturerBoutons(page, 'barrieres-go', go);
    await cliquer(go, 'boucle-go');

    const historique = page.getByTestId('boucle-historique');
    const premierDev = historique.getByRole('listitem').filter({ hasText: /Dev.*tentative 1/ });
    await expect(phase).toHaveText('Dev');
    await capturerBoutons(page, 'barrieres-dev-initial', phase);
    writeFileSync(join(dossier, 'fin-dev'), '');

    await expect(premierDev).toBeVisible();
    await capturerBoutons(page, 'barrieres-resultat', premierDev);
    const statut = await executer(process.execPath, [cli, 'boucle', 'statut', sujet, '--json'], {
      env,
    });
    expect.soft(JSON.parse(statut.stdout)).toMatchObject({
      phase: 'dev',
      etapeCourante: { type: 'dev', tentative: 2, echecsFond: 1, echelle: { rang: 1 } },
      historique: expect.arrayContaining([
        expect.objectContaining({
          type: 'dev',
          tentative: 1,
          issue: 'fail',
          refus: { raison: 'test_inoperant', fichier },
        }),
      ]),
    });
    await Promise.all([
      expect.soft(premierDev).toContainText(/refus/i),
      expect.soft(premierDev).toContainText(/inopérant|\.skip|test_inoperant/i),
      expect.soft(premierDev).toContainText(fichier),
      expect.soft(phase).toHaveText('Dev'),
    ]);
    await expect.poll(() => existsSync(join(dossier, 'redev-demarre'))).toBe(true);
    await capturerBoutons(page, 'barrieres-redev', phase);
  } finally {
    try {
      await contexte.close();
    } finally {
      if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
        const sorti = once(daemon, 'exit');
        daemon.kill('SIGTERM');
        await sorti;
      }
      rmSync(dossier, { recursive: true, force: true });
    }
  }
});
