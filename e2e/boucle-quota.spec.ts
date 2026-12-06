import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  nommerDepotPourLesPreuves,
  poserOrigineBoucle,
  poserTemoinGitBoucle,
} from '../test/boucle/temoin-git.js';
import { commitFile, makeOriginAndClone, sh } from '../test/helpers/git.js';
import { capturerBoutons } from './captures-boutons.js';
import { createTopic, registerWorkspace } from './helpers.js';
import { expect, test, type Locator } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');
const faux = join(import.meta.dirname, '../test/fixtures/faux-agent-scenario-boucle.mjs');
const port = Number(process.env.AID_E2E_PORT ?? 4871) + 15;
const executer = promisify(execFile);

async function cliquer(bouton: Locator, noeud: string) {
  await expect(bouton).toHaveAttribute('data-node', noeud);
  await expect(bouton).toBeEnabled();
  await bouton.click();
}

test('un dev Claude bloqué par le quota repart chez Codex et est relu chez Claude', async ({
  browser,
}) => {
  const temporaire = realpathSync(tmpdir());
  const masque = join(sep, 'tmp');
  const parent =
    temporaire === masque || temporaire.startsWith(masque + sep) ? process.cwd() : temporaire;
  const dossier = realpathSync(mkdtempSync(join(parent, 'aid-e2e-boucle-quota-')));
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
    const signaler = (nom: string) => writeFileSync(join(dossier, nom), '');
    writeFileSync(join(dossier, 'scenario'), 'nominal');
    writeFileSync(
      join(dossier, 'config.yaml'),
      `port: ${port}\nagents:\n  transport: stream\nmemory:\n  embeddings:\n    provider: off\nstructural:\n  engine: off\n`,
    );

    const code = readFileSync(faux, 'utf8');
    const tourDev = "case 'dev': {";
    expect(code).toContain(tourDev);
    const script = join(dossier, 'agent.mjs');
    writeFileSync(
      script,
      code.replace(
        tourDev,
        `${tourDev}
      if (fournisseur === 'claude') {
        claude({
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
        });
        await new Promise((resoudre) => process.stdout.write('', resoudre));
        process.exit(1);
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

    const { clone: depot } = makeOriginAndClone(dossier, { name: 'depot-quota-fictif' });
    commitFile(
      depot,
      'agent.yml',
      `project: { namespace: aid }
phases: [plan, acceptation, dev, review]
capabilities: { dev_agent: claude, review_agent: codex }
guardrails: { redev_cap: 1 }
gates: { gate: "node --test test/note.test.cjs" }
acceptation: { chemins: ["test/"], lancer: { "test/": "node --test {fichiers}" } }
boucle:
  echelle:
    - { fournisseur: claude, modele: sonnet }
    - { fournisseur: codex }
`,
    );
    sh(depot, 'push', '-q', 'origin', 'HEAD');
    env.PATH = poserTemoinGitBoucle(dossier, depot, undefined, env.PATH).chemin;
    signaler('fin-acceptation');

    daemon = spawn(process.execPath, [cli, 'daemon'], { env, stdio: 'ignore' });
    const info = join(dossier, 'daemon.json');
    await expect
      .poll(() => existsSync(info) && JSON.parse(readFileSync(info, 'utf8')).pid)
      .toBe(daemon.pid);
    const { token } = JSON.parse(readFileSync(info, 'utf8')) as { token: string };
    const page = await contexte.newPage();
    const origine = `http://127.0.0.1:${port}`;
    await page.goto(`${origine}/?token=${encodeURIComponent(token)}`);
    await registerWorkspace(page, depot);
    const sujet = await createTopic(page, 'Sujet quota fictif');
    poserOrigineBoucle(depot);
    nommerDepotPourLesPreuves(depot);

    const lire = async (suffixe = '') => {
      const reponse = await page.request.get(`${origine}/api/topics/${sujet}/boucle${suffixe}`, {
        headers: { 'x-aid-cockpit': '1' },
      });
      expect(reponse.status()).toBe(200);
      return reponse.json();
    };
    const phase = page.getByTestId('boucle-phase');
    const lancer = page.getByTestId('boucle-lancer');
    const go = page.getByTestId('boucle-go');
    await cliquer(page.getByRole('button', { name: 'Boucle', exact: true }), 'boucle-ouvrir');
    await capturerBoutons(page, 'quota-lancement', lancer);
    await cliquer(lancer, 'boucle-lancer');
    await expect(phase).toHaveText('En attente du GO');
    expect(await lire()).toMatchObject({ phase: 'attente_go' });
    await capturerBoutons(page, 'quota-go', go);
    await cliquer(go, 'boucle-go');

    const changement = { etape: 'dev', raison: 'quota', fournisseur: 'codex' };
    await expect
      .poll(async () => {
        const { phase, etapeCourante } = await lire();
        return { phase, genre: etapeCourante?.acteur?.genre };
      })
      .toEqual({ phase: 'dev', genre: 'codex' });

    const vue = await lire();
    expect(vue).toMatchObject({
      etapeCourante: {
        tentative: 2,
        echelle: { rang: 1 },
        echecsFond: 0,
        echecsEnvironnement: 1,
      },
      changements: [changement],
      historique: expect.arrayContaining([
        expect.objectContaining({
          type: 'dev',
          acteur: expect.objectContaining({ genre: 'claude' }),
          mesures: expect.objectContaining({
            quotas: expect.objectContaining({
              rejected: expect.objectContaining({
                five_hour: expect.objectContaining({ nombre: 1 }),
              }),
            }),
          }),
        }),
      ]),
    });
    const historique = page.getByTestId('boucle-historique');
    const trace = historique.getByText('Dev · Report sur quota vers codex', { exact: true });
    await expect(trace).toBeVisible();
    await capturerBoutons(page, 'quota-report', trace);

    const statut = await executer(process.execPath, [cli, 'boucle', 'statut', sujet, '--json'], {
      env,
    });
    expect(JSON.parse(statut.stdout)).toMatchObject({
      phase: 'dev',
      changements: [changement],
    });
    expect(await lire('/mesures')).toMatchObject({
      boucles: [{ changements: [changement] }],
    });

    signaler('fin-dev');
    await expect(phase).toHaveText('Revue');
    expect(await lire()).toMatchObject({ etapeCourante: { acteur: { genre: 'claude' } } });
    await expect(trace).toBeVisible();
    await capturerBoutons(page, 'quota-revue', phase);
    signaler('fin-revue');
    await expect(phase).toHaveText('Livraison prête');
    const livraison = await lire();
    expect(
      livraison.historique.filter(({ type }: { type: string }) => type === 'dev'),
    ).toMatchObject([
      { acteur: { genre: 'claude' } },
      { acteur: { genre: 'codex' }, issue: 'pass' },
    ]);
    expect(
      livraison.historique.filter(({ type }: { type: string }) => type === 'revue'),
    ).toMatchObject([{ acteur: { genre: 'claude' }, issue: 'pass' }]);
    expect(
      livraison.historique.filter(({ type }: { type: string }) => type === 'gate'),
    ).toMatchObject([{ issue: 'pass' }]);
    expect(livraison.changements).toEqual(
      expect.arrayContaining([expect.objectContaining(changement)]),
    );
    await expect(trace).toBeVisible();
    await capturerBoutons(page, 'quota-livraison', phase);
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
