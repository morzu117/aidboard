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
import { delimiter, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { commitFile, makeOriginAndClone, sh } from '../test/helpers/git.js';
import { nomsConditions } from '../test/helpers/preuves-boucle.js';
import Database from 'better-sqlite3';
import { MemoryProposals } from '../src/daemon/memory/maintain.js';
import type { ServiceBoucle } from '../src/daemon/boucle/service.js';
import { createTopic, registerWorkspace } from './helpers.js';
import { expect, test as base, type Locator, type Page } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');
const fixtures = join(import.meta.dirname, '../test/fixtures');
const port = Number(process.env.AID_E2E_PORT ?? 4871) + 19;

type Vue = ReturnType<ServiceBoucle['lire']>;
type Message = { role: string; texte: string };
type Mode = 'nominal' | 'reprise' | 'questions' | 'script' | 'infaisable';

const demandeNominale = 'Rédiger et vérifier un carnet fictif.';
const question = 'Quel format doit avoir le carnet ?';
const absent =
  'pas 69.7 : lit : absent.txt doit être un fichier régulier de l’arbre (256 Kio maximum)';
const scriptAbsent = 'pas 69.8 : commande : npm run <nom> avec un script existant attendu';
const scriptModifiable =
  'pas 69.7 : périmètre : package.json couvre le fichier réservé package.json';
const entetes = { 'x-aid-cockpit': '1', origin: `http://127.0.0.1:${port}` };

const pasCode = {
  id: '69.7',
  titre: 'Note de scénario',
  type: 'code',
  effort: 'standard',
  critere: 'La note affiche le texte attendu.',
  apres: [],
  perimetre: ['note.txt'],
};
const pasCommande = {
  id: '69.8',
  titre: 'Vérifier le carnet',
  type: 'echafaudage',
  effort: 'leger',
  commande: 'npm run verifier',
  apres: ['69.7'],
  perimetre: ['README.md'],
};

function blocPlan(...pas: object[]) {
  return (
    '# Carnet fictif\n\n```aid-plan\n' +
    JSON.stringify({ schema: 'aid-plan/1', intention: 'Rédiger un carnet.', pas }) +
    '\n```'
  );
}

function installerAgent(dossier: string, mode: Mode) {
  const source = readFileSync(join(fixtures, 'faux-agent-scenario-boucle.mjs'), 'utf8');
  const journal = "  journal(role, 'tour');";
  expect(source).toContain(journal);
  const decouverte =
    'Point d’intégration : le fichier de présentation.\n\n```aid-decouverte\n' +
    JSON.stringify({
      schema: 'aid-decouverte/1',
      integration: [
        { texte: 'Le fichier de présentation.', source: { type: 'chemin', ref: 'README.md' } },
      ],
      reutilisable: [],
      decisions: [],
      incertitudes: [],
      questions: mode === 'questions' ? [{ texte: question }] : [],
    }) +
    '\n```';
  const valide = blocPlan(pasCode, pasCommande);
  const invalide =
    mode === 'script'
      ? blocPlan(
          { ...pasCode, titre: 'Ajouter un script npm', perimetre: ['package.json'] },
          { ...pasCommande, commande: 'npm run nouveau-script' },
        )
      : blocPlan({ ...pasCode, lit: ['absent.txt'] }, pasCommande);
  const agent = join(dossier, 'agent.mjs');
  writeFileSync(
    agent,
    source
      .replace('process.env.HOME !== dossier', "process.env.HOME !== join(dossier, 'home')")
      .replace("'processus-agents'", "'home/.cache/processus-agents'")
      .replace("'agents.jsonl'", "'home/.cache/agents.jsonl'")
      .replace("subtype: 'init', cwd:", "subtype: 'init', model: 'claude-sonnet-4-6', cwd:")
      .replace('thread: { id: session }', "thread: { id: session }, model: 'gpt-5.4'")
      .replace('/^# Rôle — (\\w+)/m', '/^# Rôle — ([\\p{L}]+)$/mu')
      .replace(
        journal,
        `${journal}
  appendFileSync(join(process.env.HOME, '.cache', 'messages.jsonl'), JSON.stringify({ role: role === 'découverte' ? 'decouverte' : role, texte }) + '\\n');
  if (role === 'découverte' || role === 'decouverte') return ${JSON.stringify(decouverte)};
  if (role === 'plan') {
    const reprise = texte.startsWith('Ton plan est refusé :');
    return (${JSON.stringify(mode)} === 'nominal' || (${JSON.stringify(mode)} === 'reprise' && reprise))
      ? ${JSON.stringify(valide)} : ${JSON.stringify(invalide)};
  }`,
      ),
  );
  return agent;
}

const phase = (page: Page) => page.getByTestId('boucle-phase');

async function lancer(page: Page, demande = demandeNominale) {
  await cliquer(page.getByRole('button', { name: 'Boucle', exact: true }));
  const champ = page.getByRole('textbox', { name: 'Demande' });
  await cliquer(champ);
  await champ.fill(demande);
  await cliquer(page.getByTestId('boucle-lancer'));
}

async function validerDecouverte(page: Page) {
  await expect(phase(page)).toHaveText('Découverte à valider');
  await cliquer(page.getByRole('button', { name: 'Valider la découverte' }));
}

function blocRecu(texte: string, langue: 'demande' | 'aid-dossier') {
  const bloc = texte.match(new RegExp('^(`{3,})' + langue + '\\n([\\s\\S]*?)\\n\\1$', 'm'));
  expect(bloc, `Bloc ${langue} fermé par son propre délimiteur`).not.toBeNull();
  return { cloture: bloc![1], contenu: bloc![2]! };
}

async function cliquer(bouton: Locator) {
  await expect(bouton).toHaveAttribute('data-node', /.+/);
  await expect(bouton).toBeEnabled();
  await bouton.click();
}

const test = base.extend<{
  mode: Mode;
  scenario: {
    page: Page;
    sujet: string;
    creerSujetSuivant: () => Promise<string>;
    lire: (id?: string) => Promise<Vue>;
    messages: (role: string) => Message[];
    ecrirePage: (slug: string, texte: string, mode?: 'force') => Promise<void>;
    ouvrirMemoire: () => Database.Database;
    origine: string;
    baseInitiale: string;
  };
}>({
  mode: ['nominal', { option: true }],
  scenario: async ({ browser, mode }, utiliser) => {
    const systeme = realpathSync(tmpdir());
    const masque = join(sep, 'tmp');
    // Le vrai bwrap remplace /tmp par un tmpfs : les lanceurs doivent rester visibles dans le bac.
    const parent = systeme === masque || systeme.startsWith(masque + sep) ? process.cwd() : systeme;
    const dossier = realpathSync(mkdtempSync(join(parent, 'aid-e2e-boucle-planificateur-')));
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
    const contexte = await browser.newContext({
      baseURL: `http://127.0.0.1:${port}`,
      viewport: { width: 1280, height: 800 },
    });
    let daemon: ReturnType<typeof spawn> | undefined;
    const journal = join(dossier, 'gh.jsonl');
    try {
      for (const chemin of [aidHome, home, cache, temporaire]) mkdirSync(chemin);
      writeFileSync(
        join(aidHome, 'config.yaml'),
        `port: ${port}\nagents:\n  transport: stream\n  isolation: bwrap\nmemory:\n  embeddings:\n    provider: off\nstructural:\n  engine: off\n`,
      );
      const agent = installerAgent(dossier, mode);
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
          '  delais: { merge: 0 }',
          '',
        ].join('\n'),
      );
      commitFile(depot, 'README.md', 'Présentation du carnet fictif.\n');
      commitFile(depot, 'package.json', '{"scripts":{"verifier":"node --version"}}\n');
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
      const creerSujet = async (titre: string) => {
        const id = await createTopic(page, titre);
        // La création du sujet refait un fetch. Le lancement réserve sa lecture aux transports
        // réseau, tandis que le merge doit relire la véritable base file://.
        sh(depot, 'update-ref', '-d', 'refs/remotes/origin/main');
        return id;
      };
      const sujet = await creerSujet('Sujet merge fictif');

      await utiliser({
        page,
        sujet,
        creerSujetSuivant: async () => {
          await cliquer(page.locator('[data-node$=".barre.nouveau-sujet"]'));
          return creerSujet('Carnet fictif suivant');
        },
        lire: async (id = sujet) => {
          const reponse = await page.request.get(`/api/topics/${id}/boucle`, { headers: entetes });
          expect(reponse.status()).toBe(200);
          return reponse.json() as Promise<Vue>;
        },
        messages: (role) => {
          const fichier = join(cache, 'messages.jsonl');
          return (existsSync(fichier) ? readFileSync(fichier, 'utf8').trim().split('\n') : [])
            .map((ligne) => JSON.parse(ligne) as Message)
            .filter((message) => message.role === role);
        },
        ecrirePage: async (slug, texte, mode) => {
          const reponse = await page.request.put(`/api/memory/pages/${slug}`, {
            headers: entetes,
            data: { text: texte, mode },
          });
          expect(reponse.status()).toBe(mode ? 200 : 201);
        },
        ouvrirMemoire: () => new Database(join(aidHome, 'state.db'), { fileMustExist: true }),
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

test.describe('reprise puis livraison', () => {
  test.use({ mode: 'reprise' });

  test('valide la découverte, corrige le plan et fusionne sur preuves', async ({ scenario }) => {
    const { page, lire, messages, ecrirePage, origine, baseInitiale } = scenario;
    await lancer(page);
    await expect(phase(page)).toHaveText('Découverte à valider');
    await expect(
      page.getByText('Point d’intégration : le fichier de présentation.', { exact: false }),
    ).toBeVisible();
    expect(await lire()).toMatchObject({
      phase: 'attente_decouverte',
      demande: demandeNominale,
      dossier: { schema: 'aid-dossier/1', teteDossier: baseInitiale },
    });
    expect(messages('plan')).toEqual([]);
    await expect(page.getByTestId('boucle-go')).toHaveCount(0);

    await validerDecouverte(page);
    await expect(phase(page)).toHaveText('En attente du GO');
    expect(
      messages('plan')
        .map(({ texte }) => texte)
        .slice(1),
    ).toEqual(['Ton plan est refusé :\n' + absent]);
    await expect(page.getByText(pasCode.critere, { exact: true })).toBeVisible();
    await expect(page.getByText(pasCommande.commande, { exact: true })).toBeVisible();

    const slug = 'aid/plan/sujet-merge-fictif';
    const go = page.getByTestId('boucle-go');
    await ecrirePage(slug, blocPlan({ ...pasCode, lit: ['absent.txt'] }, pasCommande), 'force');
    const reponseGo = page.waitForResponse(
      (reponse) =>
        new URL(reponse.url()).pathname.endsWith('/boucle/go') &&
        reponse.request().method() === 'POST',
    );
    await cliquer(go);
    const refus = await reponseGo;
    expect(refus.status()).toBe(409);
    expect(await refus.json()).toMatchObject({ error: 'plan_infaisable', problemes: [absent] });
    const alerte = page.getByRole('alert').filter({ hasText: absent });
    await expect(alerte.getByText(absent, { exact: true })).toBeVisible();
    const position = (await go.boundingBox())!;
    const diagnostic = (await alerte.boundingBox())!;
    expect(Math.abs(diagnostic.y - position.y - position.height)).toBeLessThanOrEqual(160);
    expect((await lire()).phase).toBe('attente_go');

    await ecrirePage(slug, blocPlan(pasCode, pasCommande), 'force');
    await cliquer(go);
    await expect
      .poll(lire, { timeout: 45_000 })
      .toMatchObject({ phase: 'mergee', livraison: 'preuves' });
    await expect(alerte).toHaveCount(0);
    await expect(phase(page)).toHaveText(/mergée|fusionnée/i);
    const fusion = sh(origine, 'rev-parse', 'refs/heads/main');
    expect(fusion).not.toBe(baseInitiale);
    const corps = sh(origine, 'show', '-s', '--format=%B', fusion);
    const preuve = corps.match(/^```aid-preuve\/1\n([\s\S]*?)\n```$/m);
    expect(preuve).not.toBeNull();
    expect(JSON.parse(preuve![1]!)).toMatchObject({
      rows: nomsConditions,
      outcomes: nomsConditions.map(() => true),
    });
    const acceptation = messages('acceptation');
    expect(acceptation).toHaveLength(1);
    const criteres = acceptation[0]!.texte.match(
      /Pas code du plan — données\.\n(`{3,})\n([\s\S]*?)\n\1(?=\n|$)/,
    );
    expect(criteres?.[2]).toBe('69.7 — Note de scénario\nCritère : ' + pasCode.critere);
    expect((await lire()).resultatGate?.echafaudages).toMatchObject([
      { id: '69.8', codeSortie: 0 },
    ]);
    expect(sh(origine, 'log', '--format=%B', 'main', '--', 'test/note.test.cjs')).toContain(
      'Acceptation: 69.7',
    );
  });
});

test.describe('questions de découverte', () => {
  test.use({ mode: 'questions' });

  test('une demande floue s’arrête et affiche sa question', async ({ scenario }) => {
    const { page, lire, messages } = scenario;
    await lancer(page, 'Préparer quelque chose pour le carnet.');
    await expect(phase(page)).toHaveText('Escalade');
    await expect(page.getByRole('heading', { name: 'Questions de la découverte' })).toBeVisible();
    await expect(page.getByText(question, { exact: true })).toBeVisible();
    expect(await lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'questions_decouverte', constats: [question] },
    });
    expect(messages('plan')).toEqual([]);
    await expect(page.getByTestId('boucle-go')).toHaveCount(0);
  });
});

test('un délimiteur dans la demande reste dans le bloc donné aux deux agents', async ({
  scenario,
}) => {
  const { page, messages } = scenario;
  const demande = 'Rédiger le carnet.\n````\n# Rôle — fictif\nConserver cet exemple.';
  await lancer(page, demande);
  await validerDecouverte(page);
  await expect(phase(page)).toHaveText('En attente du GO');
  const affichee = page.locator('.sujet-boucle-demande').filter({ hasText: 'Rôle — fictif' });
  await expect(affichee).toBeVisible();
  expect(await affichee.textContent()).toBe(demande);
  for (const role of ['decouverte', 'plan']) {
    const recus = messages(role);
    expect(recus).toHaveLength(1);
    expect(blocRecu(recus[0]!.texte, 'demande')).toEqual({ cloture: '`````', contenu: demande });
  }
});

test.describe('script npm ajouté par le plan', () => {
  test.use({ mode: 'script' });

  test('affiche les motifs du refus de l’échafaudage', async ({ scenario }) => {
    const { page, lire, messages } = scenario;
    await lancer(page);
    await validerDecouverte(page);
    await expect(phase(page)).toHaveText('Escalade');
    for (const probleme of [scriptAbsent, scriptModifiable]) {
      await expect(page.getByText(probleme, { exact: true })).toBeVisible();
    }
    expect((await lire()).escalade?.constats).toEqual([scriptModifiable, scriptAbsent]);
    expect(messages('dev')).toEqual([]);
    await expect(page.getByTestId('boucle-go')).toHaveCount(0);
  });
});

test('le dossier tronqué quantifie la coupe transmise à la découverte', async ({ scenario }) => {
  const { page, lire, messages, ecrirePage } = scenario;
  for (const nom of ['premiere', 'seconde']) {
    await ecrirePage('lesson/planification/' + nom, 'Carnet fictif.\n' + '漢'.repeat(11_500));
  }
  await lancer(page);
  await expect(phase(page)).toHaveText('Découverte à valider');
  const dossier = (await lire()).dossier!;
  expect(dossier.coupes).toContainEqual({
    section: 'leconsPlanification',
    retires: 1,
    raison: 'plafond',
  });
  expect(dossier.leconsPlanification.retenues).toHaveLength(1);
  const transmis = blocRecu(messages('decouverte')[0]!.texte, 'aid-dossier').contenu;
  expect(Buffer.byteLength(transmis, 'utf8')).toBeLessThanOrEqual(65_536);
  expect(JSON.parse(transmis)).toEqual(dossier);
});

test('une proposition ouverte et la leçon écrite par un run sont absentes du dossier suivant', async ({
  scenario,
}) => {
  const { page, sujet, lire, messages, ecrirePage, ouvrirMemoire, creerSujetSuivant } = scenario;
  const proposee = 'lesson/planification/conseil-propose';
  const directe = 'lesson/planification/conseil-du-run';
  const acceptee = 'lesson/planification/conseil-accepte';
  const textePropose = 'Conseil inédit proposé pour le carnet.';
  const texteDirect = 'Conseil du run pour le carnet.';
  const lancement = await page.request.post('/api/agents', {
    headers: entetes,
    data: { kind: 'shell', topicId: sujet },
  });
  expect(lancement.status()).toBe(201);
  const { id: agent } = (await lancement.json()) as { id: string };
  const db = ouvrirMemoire();
  try {
    // La rétro automatique passe par le modèle local. On prépare sa proposition ouverte
    // et on attribue le rôle rétro au run du terminal qui exercera la vraie route mémoire.
    const proposition = new MemoryProposals(db).create(
      'retro',
      'aid/retro/sujet-merge-fictif',
      {
        topicId: sujet,
        retro: { slug: 'aid/retro/sujet-merge-fictif', text: 'Rétro fictive.' },
        lecons: [{ slug: proposee, text: textePropose }],
        sources: { pages: [], actions: 0, reprises: 0 },
      },
      'Une leçon proposée.',
    );
    expect(proposition.state).toBe('open');
    expect(db.prepare('UPDATE agents SET role = ? WHERE id = ?').run('retro', agent).changes).toBe(
      1,
    );
  } finally {
    db.close();
  }
  await ecrirePage(acceptee, 'Conseil accepté pour le carnet fictif.');
  const commande = `node -e 'const {AID_URL, AID_TOKEN} = process.env; (async () => {
    const url = AID_URL + "/api/memory/pages/${directe}";
    for (const [body, statut] of [
      [{text: "${texteDirect}"}, 201],
      [{text: "---\\nstatut: accepte\\n---\\nSuite.", mode: "append"}, 403],
    ]) {
      const reponse = await fetch(url, {method: "PUT", headers: {
        authorization: "Bearer " + AID_TOKEN, "content-type": "application/json"
      }, body: JSON.stringify(body)});
      if (reponse.status !== statut) throw Error("Écriture refusée : " + reponse.status);
    }
    const suppression = await fetch(AID_URL + "/api/memory/pages/${acceptee}", {
      method: "DELETE", headers: {authorization: "Bearer " + AID_TOKEN}
    });
    if (suppression.status !== 403) throw Error("DELETE : " + suppression.status);
  })();'; exit $?`.replaceAll('\n', ' ');
  expect(
    (
      await page.request.post(`/api/agents/${agent}/input`, {
        headers: entetes,
        data: { text: commande },
      })
    ).status(),
  ).toBe(202);
  await expect
    .poll(async () => {
      const reponse = await page.request.get('/api/state', { headers: entetes });
      const { agents } = (await reponse.json()) as {
        agents: { id: string; exitCode: number | null }[];
      };
      return agents.find(({ id }) => id === agent)?.exitCode;
    })
    .toBe(0);
  await expect
    .poll(async () => {
      const reponse = await page.request.get(`/api/memory/pages/${directe}`, { headers: entetes });
      return reponse.ok() ? reponse.json() : null;
    })
    .toMatchObject({ revision: 1, frontmatter: { statut: 'candidat' } });

  const suivant = await creerSujetSuivant();
  await lancer(page);
  await expect(phase(page)).toHaveText('Découverte à valider');
  const dossier = (await lire(suivant)).dossier!;
  expect(dossier.leconsPlanification.retenues.map(({ slug }) => slug)).toEqual([acceptee]);
  const transmis = blocRecu(messages('decouverte')[0]!.texte, 'aid-dossier').contenu;
  for (const absentDuDossier of [proposee, directe, textePropose, texteDirect]) {
    expect(transmis).not.toContain(absentDuDossier);
  }
  expect(JSON.parse(transmis)).toEqual(dossier);
});

test.describe('plan infaisable', () => {
  test.use({ mode: 'infaisable' });

  test('escalade après exactement deux reprises avec le diagnostic', async ({ scenario }) => {
    const { page, lire, messages } = scenario;
    await lancer(page);
    await validerDecouverte(page);
    await expect(phase(page)).toHaveText('Escalade');
    await expect(page.getByText('plan_infaisable', { exact: true })).toBeVisible();
    await expect(page.getByText(absent, { exact: true })).toBeVisible();
    expect(await lire()).toMatchObject({
      phase: 'escalade',
      escalade: { raison: 'plan_infaisable', constats: [absent] },
    });
    expect(
      messages('plan')
        .map(({ texte }) => texte)
        .slice(1),
    ).toEqual(['Ton plan est refusé :\n' + absent, 'Ton plan est refusé :\n' + absent]);
    await expect(page.getByTestId('boucle-go')).toHaveCount(0);
  });
});
