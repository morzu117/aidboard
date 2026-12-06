import { execFile, spawn } from 'node:child_process';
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
import { promisify } from 'node:util';
import type { ServiceBoucle } from '../src/daemon/boucle/service.js';
import { lirePassage, type AidPassage } from '../src/shared/aid-passage.js';
import { commitFile, makeOriginAndClone, sh } from '../test/helpers/git.js';
import { createTopic, registerWorkspace } from './helpers.js';
import { expect, test as base, type Locator, type Page } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');
const fixtures = join(import.meta.dirname, '../test/fixtures');
const port = Number(process.env.AID_E2E_PORT ?? 4871) + 18;
const origine = `http://127.0.0.1:${port}`;
const executer = promisify(execFile);

type Vue = ReturnType<ServiceBoucle['lire']> & { passages: AidPassage[] };
type Mode = 'passages-nominal' | 'passages-handoff-invalide';
type Message = { role: string; texte: string };
type Trace = { role: string; evenement: string; session: string };

async function cliquer(bouton: Locator) {
  await expect(bouton).toHaveAttribute('data-node', /.+/);
  await expect(bouton).toBeEnabled();
  await bouton.click();
}

const test = base.extend<{
  mode: Mode;
  scenario: {
    page: Page;
    lire: () => Promise<Vue>;
    lireCli: () => Promise<unknown>;
    messages: () => Message[];
    traces: () => Trace[];
    lireBase: () => string;
    baseInitiale: string;
  };
}>({
  mode: ['passages-nominal', { option: true }],
  scenario: async ({ browser, mode }, utiliser) => {
    const racine = realpathSync(tmpdir());
    // bwrap masque /tmp. Le worktree fournit un repli si TMPDIR pointe dessous.
    const parent = /^\/tmp(?:\/|$)/.test(racine) ? process.cwd() : racine;
    const dossier = realpathSync(mkdtempSync(join(parent, 'aid-e2e-passages-')));
    const domicile = join(dossier, 'home');
    const cache = join(domicile, '.cache');
    const temporaire = join(dossier, 'temp');
    const aidHome = join(dossier, 'daemon');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: domicile,
      AID_HOME: aidHome,
      TMPDIR: temporaire,
      XDG_CONFIG_HOME: domicile,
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

    function lireJournal<T>(nom: string): T[] {
      return readFileSync(join(cache, nom), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((ligne) => JSON.parse(ligne) as T);
    }

    try {
      for (const chemin of [domicile, cache, temporaire, aidHome]) mkdirSync(chemin);
      writeFileSync(
        join(aidHome, 'config.yaml'),
        `port: ${port}\nagents:\n  transport: stream\n  isolation: bwrap\nmemory:\n  embeddings:\n    provider: off\nstructural:\n  engine: off\n`,
      );
      const agent = join(dossier, 'agent.mjs');
      const script = readFileSync(join(fixtures, 'faux-agent-scenario-boucle.mjs'), 'utf8');
      writeFileSync(
        agent,
        script
          .replace('process.env.HOME !== dossier', "process.env.HOME !== join(dossier, 'home')")
          .replace(
            'Écrire la note et vérifier son contenu.',
            'Écrire la note et vérifier son contenu.\\n\\n```perimetre\\n["note.txt"]\\n```',
          )
          .replace("'processus-agents'", "'home/.cache/processus-agents'")
          .replace("'agents.jsonl'", "'home/.cache/agents.jsonl'")
          .replace("subtype: 'init', cwd:", "subtype: 'init', model: 'claude-sonnet-4-6', cwd:")
          .replace('thread: { id: session }', "thread: { id: session }, model: 'gpt-5.4'"),
      );
      writeFileSync(join(dossier, 'scenario'), mode);
      writeFileSync(join(dossier, 'fin-revue'), '');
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
      const organisation = join(dossier, 'exemple');
      mkdirSync(organisation);
      const depotDistant = join(organisation, 'depot.git');
      renameSync(origin, depotDistant);
      sh(depot, 'remote', 'set-url', 'origin', pathToFileURL(depotDistant).href);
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
          '  delais: { merge: 0 }',
          '',
        ].join('\n'),
      );
      // bwrap masque ce chemin. Le fichier vide existe dès la base du scénario.
      commitFile(depot, '.mcp.json', '');
      sh(depot, 'push', '-q', 'origin', 'main');
      const lireBase = () => sh(depotDistant, 'rev-parse', 'refs/heads/main');
      const baseInitiale = lireBase();
      writeFileSync(
        join(dossier, 'gh'),
        `#!/bin/sh\nexec "${process.execPath}" "${join(fixtures, 'faux-gh-merge-boucle.mjs')}" "${dossier}" "${depotDistant}" "${join(fixtures, 'fake-gh.sh')}" "$@"\n`,
        { mode: 0o700 },
      );
      writeFileSync(join(dossier, 'gh.jsonl'), '');

      daemon = spawn(process.execPath, [cli, 'daemon'], { env, stdio: 'ignore' });
      const info = join(aidHome, 'daemon.json');
      await expect
        .poll(() => existsSync(info) && JSON.parse(readFileSync(info, 'utf8')).pid)
        .toBe(daemon.pid);
      const { token } = JSON.parse(readFileSync(info, 'utf8')) as { token: string };
      const page = await contexte.newPage();
      await page.goto(`${origine}/?token=${encodeURIComponent(token)}`);
      await registerWorkspace(page, depot);
      const sujet = await createTopic(page, 'Sujet passages fictif');
      // Le merge doit relire la base file:// sans ref de suivi préexistante.
      sh(depot, 'update-ref', '-d', 'refs/remotes/origin/main');

      await cliquer(page.getByRole('button', { name: 'Boucle', exact: true }));
      await cliquer(page.getByTestId('boucle-lancer'));
      await expect(page.getByTestId('boucle-phase')).toHaveText('En attente du GO');
      await cliquer(page.getByTestId('boucle-go'));

      await utiliser({
        page,
        lire: async () => {
          const reponse = await page.request.get(`${origine}/api/topics/${sujet}/boucle`, {
            headers: { 'x-aid-cockpit': '1' },
          });
          expect(reponse.status()).toBe(200);
          return reponse.json() as Promise<Vue>;
        },
        lireCli: async () => {
          const { stdout } = await executer(
            process.execPath,
            [cli, 'boucle', 'passages', '--json', sujet],
            {
              env,
              timeout: 15_000,
            },
          );
          return JSON.parse(stdout) as unknown;
        },
        messages: () => lireJournal<Message>('messages-passages.jsonl'),
        traces: () => lireJournal<Trace>('agents.jsonl'),
        lireBase,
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

function passagesRecus(messages: Message[], role: string) {
  const message = messages.filter((entree) => entree.role === role);
  expect(message).toHaveLength(1);
  return Array.from(
    message[0]!.texte.matchAll(/^(`{3,})aid-passage\/1\r?\n[\s\S]*?^\1$/gm),
    ([bloc]) => {
      const resultat = lirePassage(bloc);
      expect(resultat.ok).toBe(true);
      if (!resultat.ok) throw new Error(resultat.raison);
      return resultat.passage;
    },
  );
}

test('la boucle fusionnée expose les passages et transmet les enveloppes aux agents', async ({
  scenario,
}) => {
  const { page, lire, lireCli, lireBase, baseInitiale, messages } = scenario;
  await expect.poll(async () => (await lire()).phase, { timeout: 45_000 }).toBe('mergee');
  await expect(page.getByTestId('boucle-phase')).toHaveText(/mergée|fusionnée/i);
  expect(lireBase()).not.toBe(baseInitiale);

  const vue = await lire();
  const etapes = vue.historique.flatMap(({ passage }) => (passage ? [passage] : []));
  expect(etapes.map(({ action }) => action)).toEqual([
    'aid.plan.rendre',
    'aid.acceptation.livrer',
    'aid.dev.livrer',
    'aid.gate.rendre',
    'aid.revue.rendre',
    'aid.triage.router',
    'aid.merge.fusionner',
  ]);
  const [, acceptation, dev, gate] = etapes;
  const recus = messages();
  expect(passagesRecus(recus, 'dev')).toEqual([acceptation]);
  expect(passagesRecus(recus, 'review')).toEqual([
    JSON.parse(
      JSON.stringify(dev, (cle, valeur: unknown) => (cle === 'raisonnement' ? undefined : valeur)),
    ),
    gate,
  ]);
  expect.soft(vue.passages).toEqual(etapes);
  expect(vue.passages.find(({ etape }) => etape === 'dev')).toHaveProperty(
    'aid.handoff.agent.raisonnement',
    expect.any(String),
  );
  const liste = await lireCli();
  expect(liste).toEqual(etapes);
});

test.describe('handoff invalide', () => {
  test.use({ mode: 'passages-handoff-invalide' });

  test('le dev est relancé une fois avant l’escalade pour artefact absent', async ({
    scenario,
  }) => {
    const { page, lire, traces, messages, lireBase, baseInitiale } = scenario;
    await expect(page.getByTestId('boucle-phase')).toHaveText('Escalade');
    await expect(page.getByText('ambiguity', { exact: true })).toBeVisible();
    const vue = await lire();
    expect(vue.escalade?.raison).toBe('ambiguity');
    const dev = vue.historique.filter(({ type }) => type === 'dev');
    expect(dev).toMatchObject([{ issue: 'cannot_evaluate', relance: true }]);
    expect(dev[0]?.handoff).toBeUndefined();
    expect(vue.historique.map(({ type }) => type)).toEqual(['plan', 'acceptation', 'dev']);
    expect(lireBase()).toBe(baseInitiale);

    const journal = traces().filter(({ role }) => role === 'dev');
    const session = journal[0]?.session;
    expect(session).toBeTruthy();
    expect(journal.map((trace) => [trace.evenement, trace.session])).toEqual([
      ['lancement', session],
      ['tour', session],
      ['handoff-invalide-ecrit', session],
      ['tour', session],
    ]);
    expect(
      messages()
        .filter(({ role }) => role === 'dev')
        .map(({ texte }) => texte)[1],
    ).toContain('L’artefact attendu manque.');
    expect(vue.passages?.map(({ action }) => action)).toEqual([
      'aid.plan.rendre',
      'aid.acceptation.livrer',
      'aid.dev.livrer',
      'aid.boucle.escalader',
    ]);
    expect(vue.passages.at(-1)).toMatchObject({
      outcome: 'cannot_evaluate',
      aid: { issue: 'ambiguity' },
    });
  });
});
