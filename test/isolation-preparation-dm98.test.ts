import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { expect, test, vi } from 'vitest';
import { spawnChildIsole } from '../src/daemon/isolation/lanceur.js';
import { AgentManager } from '../src/daemon/pty/manager.js';
import { authCodex, courant, minute, preparer } from './boucle/temoin-preparation.js';
import { preparerSujet, utiliserBac } from './isolation-acceptation-temoins.js';

async function ouvrirPreparation(dm98: NonNullable<Parameters<typeof preparer>[0]>['dm98'] = {}) {
  const t = await preparer({ dm98 });
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.designer();
  return t;
}

async function releverPreparation(t: Awaited<ReturnType<typeof ouvrirPreparation>>) {
  await t.tic();
  const lancement = await t.attendreLancement(1);
  const trace = t
    .traces()
    .filter((entree) => entree.type === 'bwrap')
    .at(-1);
  if (!trace) throw new Error('Invocation bwrap absente');
  const montages = trace.argv.flatMap((option, index) =>
    /^--(?:ro-|dev-)?bind(?:-try)?$/.test(option)
      ? [{ option, source: trace.argv[index + 1]!, cible: trace.argv[index + 2]! }]
      : [],
  );
  return { lancement, trace, montages };
}

test.each([true, false])(
  'HOME tmpfs et identifiants en lecture seule (fichier Claude présent = %s)',
  async (presents) => {
    const t = await ouvrirPreparation({ sansIdentifiantsClaude: !presents });
    const { lancement, trace, montages } = await releverPreparation(t);
    const sousHome = (chemin: string) => chemin === t.home || chemin.startsWith(t.home + sep);
    const attendus = presents ? [t.authClaude, t.auth] : [t.auth];
    const indexHome = trace.argv.findIndex(
      (arg, index) => arg === '--tmpfs' && trace.argv[index + 1] === t.home,
    );
    expect.soft(indexHome).toBeGreaterThanOrEqual(0);
    const montagesHome = montages.filter(
      ({ source, cible }) => sousHome(source) || sousHome(cible),
    );
    const supportAgent = (source: string, cible: string) =>
      source === cible && [t.agentReel, dirname(t.agentReel), t.node, t.agent].includes(source);
    expect
      .soft(
        montagesHome
          .filter(({ source, cible }) => !supportAgent(source, cible))
          .sort((a, b) => a.source.localeCompare(b.source)),
      )
      .toEqual(
        attendus
          .map((chemin) => ({ option: '--ro-bind', source: chemin, cible: chemin }))
          .sort((a, b) => a.source.localeCompare(b.source)),
      );
    expect.soft(montages.filter(({ option }) => !option.startsWith('--ro-bind'))).toEqual([]);
    expect.soft(montages.some(({ source, cible }) => source === sep || cible === sep)).toBe(false);
    const etc = join(sep, 'etc');
    const systeme = [
      ...['usr', 'bin', 'sbin'].map((nom) => join(sep, nom)),
      ...['resolv.conf', 'stub-resolv.conf'].map((nom) =>
        join(sep, 'run', 'systemd', 'resolve', nom),
      ),
      ...[
        'resolv.conf',
        'hosts',
        'host.conf',
        'gai.conf',
        'passwd',
        'group',
        'nsswitch.conf',
        'localtime',
        'ssl/certs',
        'ssl/cert.pem',
        'ca-certificates',
        'pki/ca-trust',
        'pki/tls/certs',
      ].map((nom) => join(etc, nom)),
    ];
    const masques = [t.chemins.inboxLog, t.chemins.cellFile];
    for (const { source, cible } of montages) {
      const dansArbre = (racine: string) => cible === racine || cible.startsWith(racine + sep);
      const autorise =
        systeme.some(dansArbre) ||
        /^\/lib(?:32|64|x32)?(?:\/|$)/.test(cible) ||
        supportAgent(source, cible) ||
        attendus.includes(cible) ||
        masques.includes(cible) ||
        dansArbre(lancement.cwd);
      expect.soft(autorise, `Montage hors liste blanche vers ${cible}`).toBe(true);
    }
    for (const executable of [t.agentReel, t.node]) {
      expect
        .soft(
          montages.some(
            ({ option, source, cible }) =>
              option === '--ro-bind' &&
              source === cible &&
              (executable !== t.agentReel || source === dirname(executable)) &&
              (source === executable || executable.startsWith(source + sep)) &&
              sousHome(source),
          ),
          executable,
        )
        .toBe(true);
    }
  },
);

test('la copie de la base est sans réglages d’agent et sans confiance Codex', async () => {
  const t = await ouvrirPreparation();
  const { lancement, trace } = await releverPreparation(t);
  expect(lancement.base).toBe(t.contenuBase);
  for (const relatif of ['.claude', '.codex', '.mcp.json']) {
    expect.soft(fs.existsSync(join(lancement.cwd, relatif)), relatif).toBe(false);
  }
  expect(trace.commande.join(' ')).not.toMatch(/trust_level\s*=\s*["']trusted/);
});

test('l’argv masque les chemins du mesh et de swarph situés hors HOME', async () => {
  const t = await ouvrirPreparation();
  const { trace, montages } = await releverPreparation(t);
  for (const dossier of [
    dirname(t.chemins.proxySocket),
    t.chemins.configSwarph,
    t.chemins.etatSwarph,
  ]) {
    expect
      .soft(
        trace.argv.some((arg, index) => arg === '--tmpfs' && trace.argv[index + 1] === dossier),
        dossier,
      )
      .toBe(true);
  }
  for (const fichier of [t.chemins.inboxLog, t.chemins.cellFile]) {
    const montage = montages.find(
      ({ option, cible }) => option === '--ro-bind' && cible === fichier,
    );
    expect.soft(montage && fs.statSync(montage.source).size, fichier).toBe(0);
  }
});

test('un masque impossible est un refus sans exception et sans nouvel essai', async () => {
  const t = await ouvrirPreparation({ masqueImpossible: true });
  const lancer = vi.spyOn(AgentManager.prototype, 'lancerPreparation');
  const premier = await t.tic().then(
    () => null,
    (erreur: unknown) => String(erreur),
  );
  expect.soft(premier).toBeNull();
  expect.soft(t.lire()).toMatchObject({ raisonArret: 'isolation_inactive', tentatives: 0 });
  const appels = lancer.mock.calls.length;
  const second = await t.tic().then(
    () => null,
    (erreur: unknown) => String(erreur),
  );
  expect.soft(second).toBeNull();
  expect.soft(lancer).toHaveBeenCalledTimes(appels);
  expect(t.lancements()).toHaveLength(1);
});

test.each([{ OPENAI_API_KEY: 'cle-fictive' }, { auth_mode: 'apikey' }])(
  'refuse auth.json en mode clé (%j)',
  async (identifiants) => {
    const t = await ouvrirPreparation();
    fs.writeFileSync(t.auth, JSON.stringify(identifiants));
    await t.tic();
    expect(t.lire()).toMatchObject({ raisonArret: 'cle_api', tentatives: 0 });
    expect(t.lancements()).toHaveLength(1);
  },
);

test('diffère un jeton proche de l’expiration et reprend au tic suivant après rafraîchissement', async () => {
  const t = await ouvrirPreparation();
  const invocationsBwrap = () => t.traces().filter(({ type }) => type === 'bwrap').length;
  const avantPreparation = invocationsBwrap();
  // Sur les 30 minutes prévues, il reste 10 minutes d’agent et 5 minutes de marge.
  t.db.prepare('UPDATE boucle_preparation SET temps_agent_ms = ?').run(20 * minute);
  const ecrireExpiration = (delai: number) =>
    fs.writeFileSync(t.auth, JSON.stringify(authCodex(t.heure() + delai * minute)));
  ecrireExpiration(14);
  await t.tic();
  expect.soft(t.lire()).toMatchObject({ raisonArret: 'jeton_proche_expiration', tentatives: 0 });
  expect.soft(invocationsBwrap() - avantPreparation).toBe(0);

  ecrireExpiration(16);
  await t.tic();
  const agent = await t.attendreLancement(1);
  await t.attendreTour(agent.pid);
  expect(t.lire()).toMatchObject({ raisonArret: null, tentatives: 1 });
});

test.each([
  ['fichier absent', null],
  ['expiration absente', JSON.stringify({ auth_mode: 'chatgpt' })],
  [
    'expiration illisible',
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'invalide' } }),
  ],
])('diffère la préparation si l’expiration est inconnue (%s)', async (_cas, contenu) => {
  const t = await ouvrirPreparation();
  const invocationsBwrap = () => t.traces().filter(({ type }) => type === 'bwrap').length;
  const avantPreparation = invocationsBwrap();
  if (contenu === null) fs.rmSync(t.auth);
  else fs.writeFileSync(t.auth, contenu);
  await t.tic();
  expect.soft(t.lire()).toMatchObject({ raisonArret: 'jeton_expiration_inconnue', tentatives: 0 });
  expect(invocationsBwrap() - avantPreparation).toBe(0);
});

test('accepte auth.json en mode abonnement', async () => {
  const t = await ouvrirPreparation();
  fs.writeFileSync(
    t.auth,
    JSON.stringify({ ...authCodex(t.heure() + 60 * minute), OPENAI_API_KEY: '' }),
  );
  const { lancement } = await releverPreparation(t);
  await t.attendreTour(lancement.pid);
  expect(t.lire()).toMatchObject({ raisonArret: null, tentatives: 1 });
});

const bac = utiliserBac();

test('le lancement de préparation Claude ne crée pas de projets sur l’hôte', async () => {
  const { racine, home } = bac();
  const { profil, worktree } = preparerSujet(racine, home);
  const projets = join(home, '.claude', 'projects');
  const lanceur = spawnChildIsole(
    '/bin/sh',
    profil,
    fs,
    (bin, args, options) => {
      expect(args[args.indexOf('--') + 1]).toBe('claude');
      return spawn(bin, ['-c', 'exit 0'], options);
    },
    [],
  );
  expect(fs.existsSync(projets)).toBe(false);
  const enfant = lanceur('claude', [], {
    cwd: worktree,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  await expect(once(enfant, 'close')).resolves.toEqual([0, null]);
  expect(fs.existsSync(projets)).toBe(false);
});
