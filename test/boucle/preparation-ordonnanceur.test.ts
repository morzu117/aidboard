import { existsSync, statSync } from 'node:fs';
import { expect, test } from 'vitest';
import { blocHandoff } from '../helpers/handoff-boucle.js';
import { commitFile, sh } from '../helpers/git.js';
import { autre, brouillon, courant, minute, preparer, suivant } from './temoin-preparation.js';

test.each(['attente_go', 'escalade', 'ci', 'attente'] as const)(
  'le tic prépare pendant %s, avec un seul démarrage même sous des tics concurrents',
  async (attente) => {
    const t = await preparer({ preuves: attente === 'ci' || attente === 'attente' });
    await t.service.lancer(courant);
    await t.finirPlan();
    await t.designer();
    if (attente === 'escalade') {
      t.poserEtat('escalade', { ...t.etat().etat.etapes[0]!, issue: 'cannot_evaluate' });
    } else if (attente === 'ci' || attente === 'attente') {
      t.poserEtat('merge_en_cours', {
        type: 'merge',
        sousEtat: attente,
        tentative: 1,
        agentId: null,
        issue: null,
        debut: t.heure(),
        echeance: t.heure() + minute,
        derniereCi: t.heure(),
      });
    }
    await Promise.all([t.tic(), t.tic(), t.tic()]);
    await t.attendreLancement(1);
    await t.tic();
    expect(t.lancements()).toHaveLength(2);
    expect(t.lire()).toMatchObject({ sujetId: suivant, tentatives: 1 });
  },
  12_000,
);

test.each(['sans attente', 'sans désignation', 'livraison humaine', 'agent concurrent'] as const)(
  'la préparation ne démarre pas : %s',
  async (cas) => {
    const t = await preparer();
    await t.service.lancer(courant);
    await t.finirPlan();
    if (cas !== 'sans désignation') await t.designer();
    if (cas === 'sans attente') await t.service.arreter(courant);
    if (cas === 'livraison humaine') {
      t.poserEtat('livraison_prete', t.etat().etat.etapes[0]!);
    }
    if (cas === 'agent concurrent') {
      await t.service.lancer(autre);
      await t.attendreLancement(1);
    }
    await t.tic();
    expect(t.lancements()).toHaveLength(cas === 'agent concurrent' ? 2 : 1);
    expect(t.lire()).toMatchObject({ tentatives: 0, raisonArret: null });
  },
);

test('un gate réel sur un autre sujet bloque la préparation tant que sa commande tourne', async () => {
  const t = await preparer();
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.service.lancer(autre);
  const agentPlan = await t.attendreLancement(1);
  await t.attendreTour(agentPlan.pid);
  t.terminer(agentPlan.pid);
  await expect.poll(() => t.service.lire(autre).phase, { timeout: 3500 }).toBe('attente_go');
  await t.service.go(autre);
  const dev = await t.attendreLancement(2);
  await t.attendreTour(dev.pid);
  const sujet = t.etat(autre);
  commitFile(dev.cwd, 'note.md', 'Note fictive.');
  await t.memory.put(
    'aid/dev-handoff/autre',
    blocHandoff('Note ajoutée.'),
    { kind: 'create' },
    { author: 'test' },
  );
  // Le conducteur Dev attend son handoff avant de passer la main au gate.
  const terminerDev = t.service.traiterEvenementAgent(sujet.etat.etapes.at(-1)!.agentId!, {
    type: 'turn_end',
  });
  try {
    await expect.poll(() => existsSync(t.marqueurGate), { timeout: 2500 }).toBe(true);
    await t.designer();
    await t.tic();
    expect(t.lancements()).toHaveLength(3);
    expect(t.lire().tentatives).toBe(0);
  } finally {
    t.liberationGate();
    await terminerDev;
  }
});

test('le plan de préparation lit la base et le daemon persiste uniquement sa réponse finale', async () => {
  const t = await preparer({ depotDistinct: true });
  await t.service.lancer(courant);
  const agentPlan = await t.attendreLancement(0);
  await t.finirPlan();
  const instantane = () =>
    t.depots.map((depot) => ({
      refs: sh(depot, 'show-ref', '--head'),
      worktrees: sh(depot, 'worktree', 'list', '--porcelain'),
      objets: sh(depot, 'count-objects', '-v'),
    }));
  const avant = instantane();
  const mesuresBoucle = t.service.lireMesures(courant);
  expect(t.cibleExiste()).toBe(false);

  await t.designer();
  await t.tic();
  const preparation = await t.attendreLancement(1);
  await t.attendreTour(preparation.pid);
  const session = (pid: number) =>
    t.traces().find((trace) => trace.type === 'session' && trace.pid === pid);
  expect(preparation.genre).toBe(agentPlan.genre);
  expect(session(preparation.pid)).toMatchObject({
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
  });
  expect(session(preparation.pid)).toMatchObject({
    ...session(agentPlan.pid),
    pid: preparation.pid,
  });
  expect(preparation.base).toBe(t.contenuBase);
  expect(
    t.db.prepare('SELECT role FROM agents WHERE id = ?').get(t.idAgent(preparation.pid)),
  ).toEqual({
    role: 'plan',
  });
  const reglagesAgent = (pid: number) =>
    t.db
      .prepare(
        "SELECT json_extract(data, '$.mode') AS mode FROM events WHERE type = 'agent.settings' AND agent_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(t.idAgent(pid));
  expect(reglagesAgent(preparation.pid)).toEqual({ mode: 'plan' });
  expect(reglagesAgent(preparation.pid)).toEqual(reglagesAgent(agentPlan.pid));
  expect(t.cibleExiste()).toBe(false);
  expect(instantane()).toEqual(avant);
  expect(t.lire().brouillon).toBeNull();

  t.terminer(preparation.pid);
  await expect.poll(() => t.lire().brouillon, { timeout: 2500 }).toBe(brouillon);
  expect(t.mesures()).toEqual([
    expect.objectContaining({
      dureeMs: expect.any(Number),
      tours: 1,
      tempsActifMs: { cli: 123, daemon: null },
      jetons: expect.objectContaining({
        inputTokens: { somme: 13, inconnues: 0 },
        outputTokens: { somme: 5, inconnues: 0 },
      }),
      coutUsd: { somme: null, inconnues: 1 },
    }),
  ]);
  expect(t.service.lireMesures(courant)).toEqual(mesuresBoucle);
  expect(t.db.prepare('SELECT tete_base FROM boucle_preparation').get()).toEqual({
    tete_base: t.teteBase,
  });
  expect(t.cibleExiste()).toBe(false);
  expect(instantane()).toEqual(avant);
  await t.tic();
  expect(t.lancements()).toHaveLength(2);
});

test('sans isolation active, la préparation est refusée explicitement', async () => {
  const t = await preparer({ isolation: 'off' });
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.designer();
  await t.tic();
  expect(t.lire()).toMatchObject({ raisonArret: 'isolation_inactive', tentatives: 0 });
  expect(t.lancements()).toHaveLength(1);
});

test('l’argv bwrap et l’environnement effectifs séparent la préparation du mesh', async () => {
  const t = await preparer({
    environnementFictif: ['SWARPH_SELF', 'SWARPH_EXEMPLE', 'MESH_GATEWAY_URL', 'MESH_EXEMPLE'],
  });
  await t.service.lancer(courant);
  await t.finirPlan();
  await t.designer();
  await t.tic();
  const preparation = await t.attendreLancement(1);
  expect(preparation.environnement.filter((nom) => /^(SWARPH_|MESH_)/.test(nom))).toEqual([]);
  const invocation = t
    .traces()
    .filter((trace) => trace.type === 'bwrap')
    .at(-1);
  expect(invocation?.type).toBe('bwrap');
  if (invocation?.type !== 'bwrap') throw new Error('Invocation bwrap absente');
  const { argv } = invocation;
  for (const masque of t.masques) {
    // Un fichier de jeton peut aussi être recouvert par un fichier vide.
    const jeton = masque + '/temoin.peer_token';
    expect(
      argv.some(
        (arg, index) =>
          (arg === '--tmpfs' && argv[index + 1] === masque) ||
          (arg === '--ro-bind' &&
            argv[index + 2] === jeton &&
            statSync(argv[index + 1]!).size === 0),
      ),
    ).toBe(true);
  }
  expect(argv.filter((arg) => /^(SWARPH_|MESH_)/.test(arg))).toEqual(
    argv.filter((arg, index) => /^(SWARPH_|MESH_)/.test(arg) && argv[index - 1] === '--unsetenv'),
  );
});
