import { spawn } from 'node:child_process';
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
import { delimiter, join } from 'node:path';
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
const port = Number(process.env.AID_E2E_PORT ?? 4871) + 14;

async function cliquer(bouton: Locator, noeud: string) {
  await expect(bouton).toHaveAttribute('data-node', noeud);
  await expect(bouton).toBeEnabled();
  await bouton.click();
}

test('une boucle livrée affiche les mesures d’étape et le cumul du sujet', async ({ browser }) => {
  const dossier = realpathSync(mkdtempSync(join(tmpdir(), 'aid-e2e-boucle-mesures-')));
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
  const contexte = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let daemon: ReturnType<typeof spawn> | undefined;
  try {
    writeFileSync(join(dossier, 'scenario'), 'nominal');
    writeFileSync(
      join(dossier, 'config.yaml'),
      `port: ${port}\nagents:\n  transport: stream\nmemory:\n  embeddings:\n    provider: off\nstructural:\n  engine: off\n`,
    );

    // Le scénario existant joue toutes les étapes. On enrichit seulement sa sortie Claude.
    const script = readFileSync(faux, 'utf8');
    const resultat = "claude({ type: 'result', subtype: 'success', result: texte });";
    expect(script).toContain(resultat);
    const scriptAgent = join(dossier, 'agent.mjs');
    writeFileSync(
      scriptAgent,
      script.replace(
        resultat,
        `claude({
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 2000000002 },
        });
        claude({
          type: 'result', subtype: 'success', result: texte, duration_ms: 123, total_cost_usd: 0.25,
          usage: { input_tokens: 137, output_tokens: 23, cache_creation_input_tokens: 4 },
        });`,
      ),
    );
    for (const fournisseur of ['claude', 'codex']) {
      writeFileSync(
        join(dossier, fournisseur),
        `#!/bin/sh\nexec "${process.execPath}" "${scriptAgent}" "${dossier}" "${fournisseur}" "$@"\n`,
        { mode: 0o700 },
      );
    }

    const { clone: depot } = makeOriginAndClone(dossier, { name: 'depot-mesures-fictif' });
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
        '',
      ].join('\n'),
    );
    sh(depot, 'push', '-q', 'origin', 'HEAD');
    env.PATH = poserTemoinGitBoucle(dossier, depot, undefined, env.PATH).chemin;
    for (const etape of ['acceptation', 'dev', 'revue']) {
      writeFileSync(join(dossier, `fin-${etape}`), '');
    }

    daemon = spawn(process.execPath, [cli, 'daemon'], { env, stdio: 'ignore' });
    const info = join(dossier, 'daemon.json');
    await expect
      .poll(() => existsSync(info) && JSON.parse(readFileSync(info, 'utf8')).pid)
      .toBe(daemon.pid);
    const { token } = JSON.parse(readFileSync(info, 'utf8')) as { token: string };
    const page = await contexte.newPage();
    await page.goto(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    await registerWorkspace(page, depot);
    const sujet = await createTopic(page, 'Sujet mesures fictif');
    poserOrigineBoucle(depot);
    nommerDepotPourLesPreuves(depot);

    const route = `/api/topics/${sujet}/boucle`;
    const phase = page.getByTestId('boucle-phase');
    const lire = async () => {
      const reponse = await page.request.get(new URL(route, page.url()).href, {
        headers: { 'x-aid-cockpit': '1' },
      });
      expect(reponse.status()).toBe(200);
      return reponse.json();
    };

    await cliquer(page.getByRole('button', { name: 'Boucle', exact: true }), 'boucle-ouvrir');
    await expect(phase).toHaveText('Aucune boucle');
    await cliquer(page.getByRole('button', { name: 'Lancer', exact: true }), 'boucle-lancer');
    await expect(phase).toHaveText('En attente du GO');
    expect(await lire()).toMatchObject({ phase: 'attente_go' });
    await cliquer(page.getByRole('button', { name: 'GO', exact: true }), 'boucle-go');
    await expect(phase).toHaveText('Livraison prête');
    expect(await lire()).toMatchObject({
      phase: 'livraison_prete',
      historique: expect.arrayContaining(
        ['plan', 'acceptation', 'dev', 'gate', 'revue'].map((type) =>
          expect.objectContaining({ type, issue: 'pass' }),
        ),
      ),
    });

    const panneau = page.getByRole('region', { name: 'Boucle', exact: true });
    const verifier = expect.configure({ soft: true, timeout: 2_500 });
    const titre = panneau.getByRole('heading', { name: 'Ce sujet', exact: true });
    await verifier(titre).toBeVisible();
    await capturerBoutons(page, 'boucle-mesures', (await titre.isVisible()) ? titre : phase);
    const plan = panneau
      .getByTestId('boucle-historique')
      .getByRole('listitem')
      .filter({
        hasText: /^Plan\b/,
      });
    await verifier(plan).toContainText(/\b137\b/);
    await verifier(plan).toContainText(/\b23\b/);
    await verifier(plan).toContainText(/allowed_warning|avertissement/i);
    await verifier(plan).toContainText('—');
    await verifier(panneau).toContainText(/≥\s*411\s*\([1-9]\d* inconnue[s]?\)/);
    await verifier(panneau).toContainText(/\b0[,.]75\b/);
    await verifier(panneau).toContainText('équivalent API');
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
