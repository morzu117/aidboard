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

test('deux gates rouges font monter le dev, puis la revue réussit chez l’autre fournisseur', async ({
  browser,
}) => {
  const temporaire = realpathSync(tmpdir());
  const masque = join(sep, 'tmp');
  const parent =
    temporaire === masque || temporaire.startsWith(masque + sep) ? process.cwd() : temporaire;
  const dossier = realpathSync(mkdtempSync(join(parent, 'aid-e2e-boucle-echelle-')));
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

    // Le faux agent existant fournit les artefacts. On ajoute le modèle annoncé
    // par le protocole et un point d’attente avant de terminer le dev Codex.
    const code = readFileSync(faux, 'utf8');
    const tourDev = "case 'dev': {";
    const demarrageCodex = 'repondre({ thread: { id: session } });';
    expect(code).toContain(tourDev);
    expect(code).toContain(demarrageCodex);
    const note = "'Note vérifiée.\\n'";
    const ecrireNote = `writeFileSync(redev ? 'precision.txt' : 'note.txt', ${note});`;
    expect(code).toContain(ecrireNote);
    const verdictFichiers = "fichiers: { 'note.txt': 'pass', 'test/note.test.cjs': 'pass' },";
    expect(code).toContain(verdictFichiers);
    const script = join(dossier, 'agent.mjs');
    writeFileSync(
      script,
      code
        .replace(
          tourDev,
          `${tourDev}
      if (fournisseur === 'codex') {
        while (!existsSync(join(dossier, 'fin-dev-codex'))) await attendre(25);
      }`,
        )
        .replace(
          ecrireNote,
          `writeFileSync(redev ? 'precision.txt' : 'note.txt', redev ? fournisseur + '\\n' : ${note});`,
        )
        .replace(
          verdictFichiers,
          "fichiers: { 'note.txt': 'pass', 'test/note.test.cjs': 'pass', 'precision.txt': 'pass' },",
        )
        .replace(
          demarrageCodex,
          "repondre({ thread: { id: session }, model: 'codex-modele-servi' });",
        ),
    );
    for (const fournisseur of ['claude', 'codex']) {
      writeFileSync(
        join(dossier, fournisseur),
        `#!/bin/sh
if [ "$1" != --version ]; then printf '%s\\n' "$@" >> "${join(dossier, fournisseur + '.argv')}"; fi
exec "${process.execPath}" "${script}" "${dossier}" "${fournisseur}" "$@"
`,
        { mode: 0o700 },
      );
    }

    const { clone: depot } = makeOriginAndClone(dossier, { name: 'depot-echelle-fictif' });
    commitFile(
      depot,
      'agent.yml',
      `project: { namespace: aid }
phases: [plan, acceptation, dev, review]
capabilities: { dev_agent: claude, review_agent: codex }
guardrails: { redev_cap: 1 }
gates: { gate: "sh gate.sh" }
acceptation: { chemins: ["test/"], lancer: { "test/": "node --test {fichiers}" } }
boucle:
  echelle:
    - { fournisseur: claude, modele: sonnet }
    - { fournisseur: codex, modele: codex-modele-demande }
`,
    );
    commitFile(
      depot,
      'gate.sh',
      `set -eu
git rev-parse HEAD >> "$HOME/gates"
[ "$(wc -l < "$HOME/gates")" -gt 2 ] || exit 1
node --test test/note.test.cjs
`,
    );
    sh(depot, 'push', '-q', 'origin', 'HEAD');
    env.PATH = poserTemoinGitBoucle(dossier, depot, undefined, env.PATH).chemin;
    signaler('fin-acceptation');
    signaler('fin-dev');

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
    const sujet = await createTopic(page, 'Sujet échelle fictif');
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
    await capturerBoutons(page, 'echelle-lancement', lancer);
    await cliquer(lancer, 'boucle-lancer');
    await expect(phase).toHaveText('En attente du GO');
    expect(await lire()).toMatchObject({ phase: 'attente_go' });
    await capturerBoutons(page, 'echelle-go', go);
    await cliquer(go, 'boucle-go');

    const rang = page.getByTestId('boucle-echelon-courant');
    const monte = rang.filter({ hasText: /^Échelon 2\b/ });
    const escalade = phase.filter({ hasText: /^Escalade$/ });
    await expect(monte.or(escalade)).toBeVisible();
    if (await escalade.isVisible()) await capturerBoutons(page, 'echelle-ecart-base', phase);
    const vue = await lire();
    expect(vue.historique.filter(({ type }: { type: string }) => type === 'gate')).toMatchObject([
      { issue: 'fail', preuve: { codeSortie: 1 } },
      { issue: 'fail', preuve: { codeSortie: 1 } },
    ]);
    await expect(rang).toHaveText('Échelon 2 · codex · codex-modele-demande');
    await capturerBoutons(page, 'echelle-montee', rang);
    const echelonInitial = { rang: 1, fournisseur: 'claude', modele: 'sonnet' };
    const selection = { rang: 2, fournisseur: 'codex', modele: 'codex-modele-demande' };
    expect(vue).toMatchObject({
      phase: 'dev',
      etapeCourante: { echelle: selection, echecsFond: 0 },
      changements: [{ etape: 'dev', raison: 'echelle', ...selection }],
    });
    expect(readFileSync(join(dossier, 'claude.argv'), 'utf8')).toContain('--model\nsonnet\n');
    const argvCodex = join(dossier, 'codex.argv');
    await expect
      .poll(() => (existsSync(argvCodex) ? readFileSync(argvCodex, 'utf8') : ''))
      .toContain('-m\ncodex-modele-demande\n');

    const statut = await executer(process.execPath, [cli, 'boucle', 'statut', sujet, '--json'], {
      env,
    });
    expect(JSON.parse(statut.stdout)).toMatchObject({
      phase: 'dev',
      etapeCourante: { echelle: selection },
      historique: expect.arrayContaining([
        expect.objectContaining({ type: 'plan', echelle: null }),
        expect.objectContaining({ type: 'acceptation', echelle: echelonInitial }),
        expect.objectContaining({ type: 'dev', echelle: echelonInitial }),
      ]),
    });

    signaler('fin-dev-codex');
    await expect(phase).toHaveText('Revue');
    expect(await lire()).toMatchObject({
      etapeCourante: { acteur: { genre: 'claude' }, echelle: null },
    });
    const historique = page.getByTestId('boucle-historique');
    await expect(historique.getByText(/Dev.*Échelon 2.*codex.*codex-modele-demande/)).toBeVisible();
    await capturerBoutons(page, 'echelle-revue', phase);
    signaler('fin-revue');
    await expect(phase).toHaveText('Livraison prête');
    const livraison = await lire();
    expect(
      livraison.historique.filter(({ type }: { type: string }) => type === 'dev'),
    ).toMatchObject([
      { echelle: echelonInitial, acteur: { genre: 'claude' } },
      { echelle: echelonInitial, acteur: { genre: 'claude' } },
      {
        echelle: selection,
        issue: 'pass',
        acteur: { genre: 'codex' },
        modeleServi: 'codex-modele-servi',
      },
    ]);
    expect(
      livraison.historique.filter(({ type }: { type: string }) => type === 'revue'),
    ).toMatchObject([{ issue: 'pass', acteur: { genre: 'claude' }, echelle: null }]);
    expect(await lire('/mesures')).toMatchObject({
      boucles: [
        {
          etapes: expect.arrayContaining([
            expect.objectContaining({
              type: 'dev',
              tentative: 3,
              echelle: selection,
              modeleServi: 'codex-modele-servi',
            }),
          ]),
        },
      ],
    });
    await capturerBoutons(page, 'echelle-livraison', phase);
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
