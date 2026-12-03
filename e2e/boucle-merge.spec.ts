import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { commitFile, makeOriginAndClone, sh } from '../test/helpers/git.js';
import { nomsConditions } from '../test/helpers/preuves-boucle.js';
import { capturerBoutons } from './captures-boutons.js';
import { createTopic, registerWorkspace } from './helpers.js';
import { expect, test as base, type Locator, type Page } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');
const fixtures = join(import.meta.dirname, '../test/fixtures');
const port = Number(process.env.AID_E2E_PORT ?? 4871) + 15;

type Vue = {
  phase: string;
  livraison: string;
  etapeCourante: { sousEtat?: string } | null;
};

async function cliquer(bouton: Locator) {
  await expect(bouton).toHaveAttribute('data-node', /.+/);
  await expect(bouton).toBeEnabled();
  await bouton.click();
}

const test = base.extend<{
  delaiMerge: number;
  scenario: {
    page: Page;
    lire: () => Promise<Vue>;
    appelsMerge: () => string[][];
    origine: string;
    baseInitiale: string;
  };
}>({
  delaiMerge: [0, { option: true }],
  scenario: async ({ browser, delaiMerge }, utiliser) => {
    const racineTemporaire = realpathSync(tmpdir());
    // bwrap masque /tmp, où les lanceurs et le faux agent deviendraient invisibles.
    const racine =
      racineTemporaire === '/tmp' || racineTemporaire.startsWith('/tmp/')
        ? '/var/tmp'
        : racineTemporaire;
    const dossier = realpathSync(mkdtempSync(join(racine, 'aid-e2e-boucle-merge-')));
    const aidHome = join(dossier, 'daemon');
    const home = join(dossier, 'home');
    const cache = join(home, '.cache');
    const temporaire = join(dossier, 'tmp');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      AID_HOME: aidHome,
      TMPDIR: temporaire,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: cache,
      AID_NO_BROWSER: '1',
      SHELL: '/bin/sh',
      PATH: [dossier, process.env.PATH].join(delimiter),
      AID_GH_BIN: join(dossier, 'gh'),
    };
    delete env.AID_URL;
    delete env.AID_TOKEN;
    const contexte = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    let daemon: ReturnType<typeof spawn> | undefined;
    const journal = join(dossier, 'gh.jsonl');
    try {
      for (const chemin of [aidHome, home, cache, temporaire]) mkdirSync(chemin);
      writeFileSync(
        join(aidHome, 'config.yaml'),
        `port: ${port}\nagents:\n  transport: stream\n  isolation: bwrap\nmemory:\n  embeddings:\n    provider: off\nstructural:\n  engine: off\n`,
      );
      const script = readFileSync(join(fixtures, 'faux-agent-scenario-boucle.mjs'), 'utf8');
      const retourPlan = 'Écrire la note et vérifier son contenu.';
      expect(script).toContain(retourPlan);
      const agent = join(dossier, 'agent.mjs');
      writeFileSync(
        agent,
        script
          .replace('process.env.HOME !== dossier', "process.env.HOME !== join(dossier, 'home')")
          .replace(retourPlan, retourPlan + '\\n\\n```perimetre\\n["note.txt"]\\n```')
          .replace("'processus-agents'", "'home/.cache/processus-agents'")
          .replace("'agents.jsonl'", "'home/.cache/agents.jsonl'")
          .replace("subtype: 'init', cwd:", "subtype: 'init', model: 'claude-sonnet-4-6', cwd:")
          .replace('thread: { id: session }', "thread: { id: session }, model: 'gpt-5.4'"),
      );
      writeFileSync(join(dossier, 'scenario'), 'nominal');
      for (const etape of ['acceptation', 'dev', 'revue'])
        writeFileSync(join(dossier, `fin-${etape}`), '');
      for (const fournisseur of ['claude', 'codex']) {
        writeFileSync(
          join(dossier, fournisseur),
          `#!/bin/sh\nexec "${process.execPath}" "${agent}" "${dossier}" "${fournisseur}" "$@"\n`,
          { mode: 0o700 },
        );
      }

      const { clone: depot, origin } = makeOriginAndClone(dossier, { name: 'source-fictive' });
      sh(depot, 'config', '--local', 'user.name', 'Auteur fictif');
      sh(depot, 'config', '--local', 'user.email', 'auteur@example.com');
      const parent = join(dossier, 'exemple');
      mkdirSync(parent);
      const origine = join(parent, 'depot.git');
      renameSync(origin, origine);
      sh(depot, 'remote', 'set-url', 'origin', pathToFileURL(origine).href);
      commitFile(
        depot,
        'agent.yml',
        [
          'project: { namespace: aid }',
          'phases: [plan, acceptation, dev, review]',
          'capabilities: { dev_agent: claude, review_agent: codex }',
          'guardrails: { redev_cap: 1 }',
          'gates: { gate: "node --test test/note.test.cjs" }',
          'acceptation:',
          '  chemins: [test/]',
          '  lancer:',
          '    test/: "node --test {fichiers}"',
          'boucle:',
          '  livraison: preuves',
          '  strategie_merge: merge',
          `  delais: { merge: ${delaiMerge} }`,
          '',
        ].join('\n'),
      );
      sh(depot, 'push', '-q', 'origin', 'main');
      const baseInitiale = sh(origine, 'rev-parse', 'refs/heads/main');
      writeFileSync(
        join(dossier, 'gh'),
        `#!/bin/sh\nexec "${process.execPath}" "${join(fixtures, 'faux-gh-merge-boucle.mjs')}" "${dossier}" "${origine}" "${join(fixtures, 'fake-gh.sh')}" "$@"\n`,
        { mode: 0o700 },
      );
      writeFileSync(journal, '');

      daemon = spawn(process.execPath, [cli, 'daemon'], { env, stdio: 'ignore' });
      const info = join(aidHome, 'daemon.json');
      await expect
        .poll(() => existsSync(info) && JSON.parse(readFileSync(info, 'utf8')).pid)
        .toBe(daemon.pid);
      const { token } = JSON.parse(readFileSync(info, 'utf8')) as { token: string };
      const page = await contexte.newPage();
      await page.goto(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
      await registerWorkspace(page, depot);
      const sujet = await createTopic(page, 'Sujet merge fictif');
      // Le contrôle de lancement historique réserve sa lecture distante aux transports réseau.
      // Le mergeur doit relire la véritable base file://, sans ref de suivi préexistante.
      sh(depot, 'update-ref', '-d', 'refs/remotes/origin/main');

      await cliquer(page.getByRole('button', { name: 'Boucle', exact: true }));
      await cliquer(page.getByTestId('boucle-lancer'));
      await expect(page.getByTestId('boucle-phase')).toHaveText('En attente du GO');
      await cliquer(page.getByTestId('boucle-go'));

      await utiliser({
        page,
        lire: async () => {
          const reponse = await page.request.get(
            `http://127.0.0.1:${port}/api/topics/${sujet}/boucle`,
            {
              headers: { 'x-aid-cockpit': '1' },
            },
          );
          expect(reponse.ok()).toBe(true);
          return reponse.json() as Promise<Vue>;
        },
        appelsMerge: () =>
          readFileSync(journal, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((ligne) => JSON.parse(ligne) as string[])
            .filter(([commande, action]) => commande === 'pr' && action === 'merge'),
        origine,
        baseInitiale,
      });
    } finally {
      try {
        await contexte.close();
      } finally {
        if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
          const sortie = once(daemon, 'exit');
          daemon.kill('SIGTERM');
          await sortie;
        }
        rmSync(dossier, { recursive: true, force: true });
      }
    }
  },
});

test('porte non armée : Lancer et GO conduisent à la fusion prouvée', async ({ scenario }) => {
  const { page, lire, appelsMerge, origine, baseInitiale } = scenario;
  await expect
    .poll(lire, { timeout: 45_000 })
    .toMatchObject({ phase: 'mergee', livraison: 'preuves' });

  const sha = sh(origine, 'rev-parse', 'refs/heads/main');
  expect(sha).not.toBe(baseInitiale);
  expect(appelsMerge()).toHaveLength(1);
  const corps = sh(origine, 'show', '-s', '--format=%B', sha);
  const bloc = corps.match(/^```aid-preuve\/1\r?\n([\s\S]*?)\r?\n```$/m)?.[1];
  expect(bloc).toBeDefined();
  expect(JSON.parse(bloc!)).toMatchObject({
    rows: nomsConditions,
    outcomes: nomsConditions.map(() => true),
  });

  const phase = page.getByTestId('boucle-phase');
  await expect(phase).toHaveText(/mergée|fusionnée/i);
  await expect(page.getByText(sha, { exact: true })).toBeVisible();
  const liste = page.getByRole('list', { name: /conditions du merge/i });
  await expect(liste.getByRole('listitem')).toHaveCount(14);
  for (const nom of nomsConditions)
    await expect(liste.getByTestId(`boucle-condition-${nom}`)).toHaveText(/vraie/i);
  await capturerBoutons(page, 'boucle-mergee', phase);

  await cliquer(page.getByRole('link', { name: /preuves/i }));
  await expect(page).toHaveURL(/\/livraison#preuves$/);
  await expect(page.getByText(/mergé par le daemon/i)).toBeVisible();
  const preuves = page.locator('#preuves');
  await expect(preuves).toContainText('aid-preuve/1');
  await expect(preuves).toContainText(JSON.parse(bloc!).patch_id as string);
  await capturerBoutons(page, 'livraison-mergee', preuves);
});

test.describe('délai de merge', () => {
  test.use({ delaiMerge: 1 });

  test('Arrêter pendant le délai annule la fusion', async ({ scenario }) => {
    const { page, lire, appelsMerge, origine, baseInitiale } = scenario;
    await expect.poll(lire, { timeout: 45_000 }).toMatchObject({
      phase: 'merge_en_cours',
      livraison: 'preuves',
      etapeCourante: { sousEtat: 'attente' },
    });
    await expect(page.getByRole('timer')).toContainText(/\d/);
    await cliquer(page.getByTestId('boucle-arreter'));
    await expect(page.getByTestId('boucle-phase')).toHaveText('Arrêtée');
    await expect.poll(lire).toMatchObject({ phase: 'arretee', livraison: 'humain' });
    expect(appelsMerge()).toEqual([]);
    expect(sh(origine, 'rev-parse', 'refs/heads/main')).toBe(baseInitiale);
  });
});
