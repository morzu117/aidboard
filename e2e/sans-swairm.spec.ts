import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { EN_TETE_COCKPIT } from '../src/shared/cockpit.js';
import { bloc } from '../test/fixtures/swairm-trailers.js';
import { capturerBoutons } from './captures-boutons.js';
import { createTopic, newRepo, node, registerWorkspace } from './helpers.js';
import { expect, test } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');

test('ancien config.yaml : ni statut Swairm ni proposition ni terminal dans le navigateur', async ({
  browser,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'aid-e2e-sans-swairm-'));
  const port = Number(process.env.AID_E2E_PORT ?? 4871) + 26;
  const origine = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HOME: home, AID_HOME: home, AID_NO_BROWSER: '1' };
  const contexte = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let demarre = false;
  try {
    const bin = join(home, 'swairm');
    const journal = join(home, 'swairm-appels');
    const statut = {
      format: 'swairm-status/1',
      projets: [
        {
          projet: 'exemple/depot',
          sujets: ['feat/exemple', '13'].map((id) => ({
            id,
            titre: `Sujet ${id}`,
            etat: 'planned',
            colonne: 'travail',
            en_pause: false,
            pas: { total: 0, par_etat: {} },
            maj: '2026-01-01',
          })),
          vols: [],
        },
      ],
      erreurs: [],
    };
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${journal}"\nprintf '%s\\n' '${JSON.stringify(statut)}'\n`,
      { mode: 0o700 },
    );
    const fixtures = join(import.meta.dirname, '../test/fixtures');
    const board = join(home, 'board');
    cpSync(join(fixtures, 'board'), board, { recursive: true });
    const lire = (nom: string) => JSON.parse(readFileSync(join(board, nom), 'utf8'));
    const sauver = (nom: string, valeur: unknown) =>
      writeFileSync(join(board, nom), JSON.stringify(valeur));
    const sujet = 'feat/exemple';
    const lien = `Swairm: exemple/depot#${sujet}`;
    const cartes = lire('cards-list-42.json');
    cartes.cards[0].body = lien;
    sauver('cards-list-42.json', cartes);
    sauver('cards-search.json', { ...cartes, searched: cartes.cards.length });
    sauver('cards-show-101.json', { ...lire('cards-show-101.json'), body: lien });
    const swarph = join(home, 'swarph');
    writeFileSync(
      swarph,
      `#!/bin/sh
if [ "$1 $2 $3 $4" = 'board cards list --search' ]; then
  exec cat "${join(board, 'cards-search.json')}"
fi
export FAKE_SWARPH_BOARD="${board}"
exec "${join(fixtures, 'fake-swarph.sh')}" "$@"
`,
      { mode: 0o700 },
    );
    const gh = join(home, 'gh');
    const pr = { number: 7, state: 'OPEN' };
    const liste = [
      {
        ...pr,
        headRefName: sujet,
        isCrossRepository: false,
        headRepositoryOwner: { login: 'exemple' },
      },
    ];
    const vue = {
      ...pr,
      url: 'https://example.com/pull/7',
      commits: [
        {
          oid: 'a'.repeat(40),
          committedDate: '2026-01-01T00:00:00Z',
          messageHeadline: 'Commit de test',
          messageBody: bloc,
        },
      ],
    };
    writeFileSync(
      gh,
      `#!/bin/sh
case "$1 $2" in
  'pr list') printf '%s\n' '${JSON.stringify(liste)}';;
  'pr view') printf '%s\n' '${JSON.stringify(vue)}';;
  *) exit 2;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(home, 'config.yaml'),
      [
        `port: ${port}`,
        'mesh:',
        `  bin: ${swarph}`,
        '  cell: cell-aid',
        '  gateway: https://example.com',
        `  stateRoot: ${join(home, 'mesh')}`,
        '  tailscale:',
        '    manage: false',
        `    bin: ${join(fixtures, 'fake-tailscale.sh')}`,
        'github:',
        `  bin: ${gh}`,
        'memory:',
        '  embeddings:',
        '    provider: off',
        'swairm:',
        `  bin: ${bin}`,
        '',
      ].join('\n'),
    );
    execFileSync(process.execPath, [cli], { env, timeout: 40_000 });
    demarre = true;
    const db = new Database(join(home, 'state.db'));
    try {
      db.prepare(
        'INSERT INTO swairm_propositions (mesh, projet, sujet, etat, titre, carte, cree_a) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'principal',
        'exemple/depot',
        '12',
        'merged',
        'Proposition historique',
        101,
        '2026-01-01',
      );
    } finally {
      db.close();
    }
    const { token } = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')) as {
      token: string;
    };
    const page = await contexte.newPage();
    const lecturesRetirees: string[] = [];
    page.on('request', (requete) => {
      const chemin = new URL(requete.url()).pathname;
      if (['/api/swairm/board', '/api/swairm/propositions'].includes(chemin))
        lecturesRetirees.push(chemin);
    });
    await page.goto(`${origine}/?token=${token}`);
    await node(page, '1-1.barre.nav-board').click();
    const carte = node(page, 'board.carte-101');
    await expect(carte).toBeVisible();
    await expect.soft(page.getByText(/Sujets Swairm sans carte/)).toHaveCount(0, { timeout: 2000 });
    await expect.soft(page.getByText(/^Swairm ·/)).toHaveCount(0, { timeout: 2000 });
    await capturerBoutons(page, '73-3-board', carte);
    await carte.click();
    const fiche = node(page, 'carte-board.titre');
    await expect(fiche).toHaveText('Carte de test sans responsable');
    await expect(node(page, 'carte-board.corps.texte')).toHaveText(lien);
    const chronologie = node(page, 'carte-board.chronologie');
    await expect(chronologie).toContainText('s1');
    await expect
      .soft(page.getByRole('heading', { name: 'Swairm', exact: true }))
      .toHaveCount(0, { timeout: 2000 });
    await capturerBoutons(page, '73-3-carte', fiche);

    await page.goto(`${origine}/boite`);
    const boite = node(page, '1-2.entete.titre');
    await expect(boite).toHaveText('Boîte de réception');
    await expect.soft(page.getByText(/Proposition historique/)).toHaveCount(0, { timeout: 2000 });
    await capturerBoutons(page, '73-3-boite', boite);

    await registerWorkspace(page, newRepo('depot-acceptation'));
    await createTopic(page, 'Sujet de test');
    const shell = node(page, '1-3.vide.shell');
    await expect(shell).toBeVisible();
    await expect
      .soft(page.getByRole('button', { name: 'Ouvrir la cell Swairm' }))
      .toHaveCount(0, { timeout: 2000 });
    await capturerBoutons(page, '73-3-sujet', shell);
    expect
      .soft(
        await page.request
          .get(`${origine}/api/swairm/board`, { headers: { [EN_TETE_COCKPIT]: '1' } })
          .then((r) => r.status()),
      )
      .toBe(404);
    expect.soft(lecturesRetirees).toEqual([]);
    expect(existsSync(journal) ? readFileSync(journal, 'utf8') : '').toBe('');
  } finally {
    await contexte.close();
    if (demarre) execFileSync(process.execPath, [cli, 'stop', '--force'], { env, timeout: 30_000 });
    rmSync(home, { recursive: true, force: true });
  }
});
