import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as depot from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle, Tentative } from '../../src/daemon/boucle/etat.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import * as maintenance from '../../src/daemon/memory/maintain.js';
import { MemoryJobs } from '../../src/daemon/memory/jobs.js';
import { MemoryProposals, RETRO_MAX_FAILED_NIGHTS } from '../../src/daemon/memory/maintain.js';
import { AgentManager } from '../../src/daemon/pty/manager.js';
import { startTestDaemon, type TestDaemon } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';

const courant = 'tp_attente';
const cycle = 'tp_cycle';
const lecon = 'lesson/memoire/observation';
const retro = 'exemple/retro/cycle';
const periodeNuit = 10_000;

async function preparer({
  heure = 12,
  plafond = 12,
  executer = false,
  bloquer,
}: { heure?: number; plafond?: number; executer?: boolean; bloquer?: 'retro' | 'maintain' } = {}) {
  const dossier = await mkdtemp(join(tmpdir(), 'aid-attente-memoire-'));
  const home = join(dossier, 'home');
  const bin = join(dossier, 'bin');
  const journalAgents = join(dossier, 'agents');
  let libererModele!: () => void;
  const modeleLibere = new Promise<void>((resolve) => {
    libererModele = resolve;
  });
  let daemon: TestDaemon | undefined;
  onTestFinished(async () => {
    libererModele();
    try {
      await daemon?.d.stop();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(dossier, { recursive: true, force: true });
    }
  });
  await mkdir(home);
  await mkdir(bin);
  // Un appel direct à un exécutable agent est lui aussi observable.
  const lancementInterdit = '#!/bin/sh\nprintf "%s\\n" "$0" >> "$TEMOIN_AGENTS"\nexit 1\n';
  for (const genre of ['claude', 'codex', 'gh']) {
    await writeFile(join(bin, genre), lancementInterdit, { mode: 0o755 });
  }
  await writeFile(journalAgents, '');
  vi.stubEnv('TEMOIN_AGENTS', journalAgents);
  vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(dossier, 'aid'));
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');

  const { clone } = makeOriginAndClone(dossier);
  commitFile(
    clone,
    'agent.yml',
    'project: { namespace: exemple }\nphases: [plan, dev, review]\nboucle: { livraison: preuves }\n',
  );
  sh(clone, 'switch', '-qc', 'feat/attente');
  const tete = sh(clone, 'rev-parse', 'HEAD');
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date(2026, 0, 1, heure));
  const ticObserve = vi.spyOn(ServiceBoucle.prototype, 'tic');
  const spawn = vi.spyOn(AgentManager.prototype, 'spawn').mockImplementation(() => {
    throw new Error('Lancement agent inattendu');
  });
  const lancerPreparation = vi
    .spyOn(AgentManager.prototype, 'lancerPreparation')
    .mockImplementation(() => {
      throw new Error('Lancement agent inattendu');
    });
  const journal = vi.spyOn(console, 'error');
  if (!executer) vi.spyOn(MemoryJobs.prototype, 'claim').mockReturnValue(undefined);

  const chat = vi.fn(async (instruction: string) => {
    const estRetro = instruction.includes('Écris une rétro');
    if (bloquer === (estRetro ? 'retro' : 'maintain')) await modeleLibere;
    if (estRetro) {
      return JSON.stringify({
        retro: { title: 'Rétro du cycle', body: 'La vérification a réussi.' },
        lecons: [
          {
            slug: 'temoin',
            title: 'Leçon témoin',
            domaine: 'memoire',
            tags: ['validation'],
            entites: [],
            body: 'Une observation de test.',
          },
        ],
      });
    }
    return JSON.stringify({ tags: ['validation'] });
  });
  const t = (daemon = await startTestDaemon(join(dossier, 'aid'), {
    config: {
      agents: { isolation: 'off' },
      memory: {
        ...DEFAULT_CONFIG.memory,
        embeddings: { ...DEFAULT_CONFIG.memory.embeddings, provider: 'off' },
        maintenance: {
          ...DEFAULT_CONFIG.memory.maintenance,
          enabled: true,
          window: '02:00-06:00',
          maxPerNight: plafond,
        },
      },
    },
    memory: { chatModel: { chat }, maintenanceScheduleMs: periodeNuit, pollMs: 10 },
  }));
  const { db, d } = t;
  const jobs = new MemoryJobs(db);
  const ancien = new Date(2025, 11, 31, 1).toISOString();
  db.prepare(
    `INSERT INTO workspaces (id, name, namespace, root, base_branch, worktrees_dir, created_at)
     VALUES ('ws_exemple', 'exemple', 'exemple', ?, 'main', ?, ?)`,
  ).run(clone, dossier, ancien);
  function ajouterSujet(id: string, slug: string, etat = 'merged') {
    db.prepare(
      `INSERT INTO topics (id, workspace_id, slug, title, type, branch, base, worktree,
                           state, index_state, pr_number, created_at, updated_at)
       VALUES (?, 'ws_exemple', ?, ?, 'feat', 'feat/attente', 'main', ?, ?, 'disabled', 7, ?, ?)`,
    ).run(id, slug, slug, clone, etat, ancien, ancien);
  }
  ajouterSujet(courant, 'attente', 'active');
  ajouterSujet(cycle, 'cycle');
  const ecrire = (slug: string, texte: string) =>
    d.memory.put(slug, texte, { kind: 'create' }, { author: 'test' });
  await ecrire('exemple/plan/cycle', 'Contenu de test.');
  await ecrire('lesson/memoire/vocabulaire', '---\ntags: [validation]\n---\nVocabulaire.');
  await ecrire(lecon, 'Conserver les observations.');
  const boucleId = 'boucle-attente';
  function poserEtat(
    phase: EtatBoucle['phase'],
    options: Partial<EtatBoucle> & {
      go?: string;
      phaseSuspendue?: EtatBoucle['phase'];
      escalade?: { raison: string; question: string };
    } = {},
    etape: Partial<Tentative> = {},
    id = courant,
  ) {
    const precedent = depot.lireDerniere(db, id);
    const boucle = {
      id: precedent?.id ?? (id === courant ? boucleId : 'boucle-autre'),
      sujetId: id,
      etat: {
        phase,
        tete,
        namespace: 'exemple',
        acceptation: false,
        redevCap: 1,
        redevs: 0,
        empreintePlan: null,
        gate: null,
        revue: null,
        etapes: [
          {
            type: 'plan' as const,
            tentative: 1,
            agentId: null,
            issue: null,
            debut: Date.now(),
            echeance: null,
            ...etape,
          },
        ],
        ...options,
      },
    };
    if (precedent) depot.enregistrer(db, boucle);
    else depot.creer(db, boucle);
  }

  async function tic() {
    const dejaVus = ticObserve.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(ticObserve.mock.calls).toHaveLength(dejaVus + 1);
    await ticObserve.mock.results[dejaVus]?.value;
  }

  function file() {
    return db
      .prepare(
        `SELECT id, kind, slug, state FROM memory_jobs
         WHERE kind IN ('retro', 'maintain') ORDER BY kind, slug, id`,
      )
      .all() as { id: string; kind: string; slug: string; state: string }[];
  }
  function cibles() {
    return file().map(({ kind, slug }) => [kind, slug]);
  }
  function pages() {
    return db.prepare('SELECT * FROM memory_pages ORDER BY slug').all() as { slug: string }[];
  }
  async function post(url: string, payload?: Record<string, unknown>) {
    const reponse = await d.app.inject({ method: 'POST', url, headers: t.headers, payload });
    expect(reponse.statusCode, url).toBe(200);
  }
  function vieillir(id: string) {
    db.prepare('UPDATE memory_jobs SET created_at = ?, updated_at = ? WHERE id = ?').run(
      ancien,
      ancien,
      id,
    );
  }
  async function verifierSansAgent() {
    expect(spawn).not.toHaveBeenCalled();
    expect(lancerPreparation).not.toHaveBeenCalled();
    expect(await readFile(journalAgents, 'utf8')).toBe('');
  }

  return {
    db,
    jobs,
    chat,
    tic,
    file,
    cibles,
    pages,
    post,
    ecrire,
    poserEtat,
    ajouterSujet,
    vieillir,
    verifierSansAgent,
    async arreter() {
      await d.stop();
      daemon = undefined;
    },
    libererModele,
    journal,
    spawn,
    tete,
    phase: () => depot.lireDerniere(db, courant)?.etat.phase,
  };
}

const ciblesAttendues = [
  ['maintain', lecon],
  ['retro', cycle],
];

test('hors nuit et sans attente, la passe de maintenance laisse la file vide', async () => {
  const t = await preparer();
  for (let i = 0; i < periodeNuit / 1000; i++) await t.tic();
  expect(t.file()).toEqual([]);
});

test('la passe de nuit enfile toujours les deux travaux sans boucle en attente', async () => {
  const t = await preparer({ heure: 3 });
  for (let i = 0; i < periodeNuit / 1000; i++) await t.tic();
  expect(t.cibles()).toEqual(ciblesAttendues);
});

test.each(['attente_go', 'escalade', 'ci', 'attente'] as const)(
  'le premier tic hors nuit enfile les travaux sans désignation en %s',
  async (attente) => {
    const t = await preparer();
    if (attente === 'ci' || attente === 'attente') {
      t.poserEtat(
        'merge_en_cours',
        { livraison: 'preuves', go: t.tete },
        {
          type: 'merge',
          sousEtat: attente,
          echeance: Date.now() + 60_000,
          derniereCi: Date.now(),
        },
      );
    } else {
      t.poserEtat(attente);
    }
    await t.tic();
    expect(t.phase()).toBe(attente === 'ci' || attente === 'attente' ? 'merge_en_cours' : attente);
    expect(t.cibles()).toEqual(ciblesAttendues);
    await t.verifierSansAgent();
  },
);

test.each(['isolation_inactive', 'quota_inconnu'] as const)(
  'le refus de préparation %s laisse passer le travail mémoire',
  async (raison) => {
    const t = await preparer();
    if (raison === 'quota_inconnu') {
      vi.spyOn(AgentManager.prototype, 'refusPreparation').mockReturnValue(null);
    }
    t.ajouterSujet('tp_suivant', 'suivant', 'active');
    t.poserEtat('attente_go');
    await t.post('/api/boucle/suivant', { sujetId: 'tp_suivant' });
    await t.tic();
    expect(t.db.prepare('SELECT raison_arret FROM boucle_preparation').get()).toEqual({
      raison_arret: raison,
    });
    expect(t.cibles()).toEqual(ciblesAttendues);
    await t.verifierSansAgent();
  },
);

test.each(['dev', 'gate'] as const)(
  'une étape %s active sur un autre sujet empêche la passe hors nuit',
  async (phase) => {
    const t = await preparer();
    t.ajouterSujet('tp_autre', 'autre', 'active');
    t.poserEtat('attente_go');
    t.poserEtat(phase, {}, { type: phase, agentId: 'session-temoin' }, 'tp_autre');
    await t.tic();
    expect(t.file()).toEqual([]);
    t.poserEtat('arretee', {}, {}, 'tp_autre');
    await t.tic();
    expect(t.cibles()).toEqual(ciblesAttendues);
  },
);

test('la livraison prête en mode humain ne déclenche pas de passe hors nuit', async () => {
  const t = await preparer();
  t.poserEtat('livraison_prete', { livraison: 'humain' });
  await t.tic();
  expect(t.file()).toEqual([]);
  t.poserEtat('attente_go');
  await t.tic();
  expect(t.cibles()).toEqual(ciblesAttendues);
});

test('les passes de nuit et d’attente consomment le même plafond pour les deux types de jobs', async () => {
  const t = await preparer({ heure: 3, plafond: 2 });
  await t.ecrire(retro, 'Rétro déjà écrite.');
  for (let i = 0; i < periodeNuit / 1000; i++) await t.tic();
  const nuit = t.file();
  expect(t.cibles()).toEqual([['maintain', lecon]]);
  t.ajouterSujet('tp_retard', 'retard');
  // Ce candidat est le plus récent selon l’ordre existant des rétros manquantes.
  t.db
    .prepare('UPDATE topics SET created_at = ? WHERE id = ?')
    .run(new Date().toISOString(), 'tp_retard');
  t.ajouterSujet('tp_second', 'second');
  vi.setSystemTime(new Date(2026, 0, 1, 12));
  t.poserEtat('attente_go');
  await t.tic();
  expect(t.cibles()).toEqual([
    ['maintain', lecon],
    ['retro', 'tp_retard'],
  ]);
  expect(t.file()[0]).toEqual(nuit[0]);
  await t.tic();
  expect(t.cibles()).toEqual([
    ['maintain', lecon],
    ['retro', 'tp_retard'],
  ]);
});

test('une attente respecte RETRO_MANQUANTE et le plafond des échecs', async () => {
  const t = await preparer();
  const propositions = new MemoryProposals(t.db);
  for (const slug of ['ecrite', 'proposee', 'vue', 'abandonnee']) {
    t.ajouterSujet('tp_' + slug, slug);
  }
  await t.ecrire('exemple/retro/ecrite', 'Rétro existante.');
  propositions.create('retro', 'exemple/retro/proposee', {}, 'Proposition existante');
  propositions.recordSeen({ slug: 'exemple/retro/vue', revision: 0 }, 'retro', 'vide');
  for (const [id, echecs] of [
    ['tp_abandonnee', RETRO_MAX_FAILED_NIGHTS],
    [cycle, RETRO_MAX_FAILED_NIGHTS - 1],
  ] as const) {
    for (let i = 0; i < echecs; i++) {
      const job = t.jobs.enqueue('retro', id)!;
      t.jobs.fail(job, 'échec témoin', null);
      t.vieillir(job);
    }
  }
  t.poserEtat('attente_go');
  await t.tic();
  expect(
    t
      .file()
      .filter(({ state }) => state !== 'failed')
      .map(({ kind, slug }) => [kind, slug]),
  ).toEqual(ciblesAttendues);
});

test.each(['pending', 'running'] as const)(
  'une attente ne double aucun job %s et laisse passer les autres candidats',
  async (etat) => {
    const t = await preparer();
    for (const [kind, slug] of [
      ['retro', cycle],
      ['maintain', lecon],
    ] as const) {
      const id = t.jobs.enqueue(kind, slug)!;
      t.vieillir(id);
      t.db.prepare('UPDATE memory_jobs SET state = ? WHERE id = ?').run(etat, id);
    }
    const avant = t.file();
    t.ajouterSujet('tp_retard', 'retard');
    t.poserEtat('attente_go');
    await t.tic();
    expect(t.file()).toEqual([
      ...avant,
      { id: expect.any(String), kind: 'retro', slug: 'tp_retard', state: 'pending' },
    ]);
  },
);

test('les jobs exécutés pendant l’attente ouvrent deux propositions et laissent toutes les pages intactes', async () => {
  const t = await preparer({ executer: true });
  const avant = t.pages();
  t.poserEtat('attente_go');
  await t.tic();
  expect(t.cibles()).toEqual(ciblesAttendues);
  await expect.poll(() => t.file().map(({ state }) => state)).toEqual(['done', 'done']);
  expect(t.chat).toHaveBeenCalledTimes(2);
  expect(t.pages()).toEqual(avant);
  const propositions = new MemoryProposals(t.db).list('open');
  expect(propositions).toHaveLength(2);
  expect(propositions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'retro',
        slug: retro,
        payload: expect.objectContaining({
          topicId: cycle,
          retro: { slug: retro, text: expect.stringContaining('La vérification a réussi.') },
          lecons: [
            {
              slug: 'lesson/memoire/temoin',
              text: expect.stringContaining('Une observation de test.'),
            },
          ],
        }),
      }),
      expect.objectContaining({
        kind: 'tags',
        slug: lecon,
        state: 'open',
        payload: { tags: ['validation'] },
      }),
    ]),
  );
  await t.verifierSansAgent();
});

test('la proposition de rétro a la même forme pendant l’attente que pendant la nuit', async () => {
  const nuit = await preparer({ heure: 3, executer: true });
  for (let i = 0; i < periodeNuit / 1000; i++) await nuit.tic();
  await expect.poll(() => nuit.file().map(({ state }) => state)).toEqual(['done', 'done']);
  const propositionNuit = new MemoryProposals(nuit.db)
    .list('open')
    .find(({ kind }) => kind === 'retro');
  expect(propositionNuit).toBeDefined();
  await nuit.arreter();

  const attente = await preparer({ executer: true });
  attente.poserEtat('attente_go');
  await attente.tic();
  await expect.poll(() => attente.file().map(({ state }) => state)).toEqual(['done', 'done']);
  const propositionAttente = new MemoryProposals(attente.db)
    .list('open')
    .find(({ kind }) => kind === 'retro');
  expect(propositionAttente).toEqual({
    ...propositionNuit,
    id: expect.any(String),
    createdAt: expect.any(String),
  });
});

test.each(['GO', 'réponse', 'fin du délai de merge', 'Arrêter'] as const)(
  '%s coupe l’enfilage hors nuit au plus tard au tic suivant',
  async (action) => {
    const t = await preparer();
    const chemin = `/api/topics/${courant}/boucle`;
    if (action === 'réponse') {
      t.poserEtat(
        'escalade',
        { phaseSuspendue: 'plan', escalade: { raison: 'question', question: 'Continuer ?' } },
        { agentId: 'session-temoin' },
      );
    } else if (action === 'fin du délai de merge') {
      t.poserEtat(
        'merge_en_cours',
        { livraison: 'preuves', go: t.tete },
        { type: 'merge', sousEtat: 'attente', echeance: Date.now() + 2000 },
      );
    } else {
      t.poserEtat('attente_go');
    }

    await t.tic();
    const avant = t.file();
    // Il reste de la place sous le plafond et un nouveau candidat est éligible.
    t.ajouterSujet('tp_nouveau', 'nouveau');

    if (action === 'GO') {
      await t.ecrire('exemple/plan/attente', 'Plan de test.\n\n```perimetre\n["note.md"]\n```');
      t.spawn.mockReturnValueOnce({
        id: 'session-temoin',
      } as ReturnType<AgentManager['spawn']>);
      vi.spyOn(AgentManager.prototype, 'ecrireBoucle').mockImplementation(() => {});
      await t.post(chemin + '/go');
      expect(t.phase()).toBe('dev');
      expect(t.spawn).toHaveBeenCalledOnce();
    } else if (action === 'réponse') {
      const ecrire = vi.spyOn(AgentManager.prototype, 'ecrireBoucle').mockImplementation(() => {});
      await t.post(chemin + '/reponse', { reponse: 'Continuer' });
      expect(t.phase()).toBe('plan');
      expect(ecrire).toHaveBeenCalledWith('session-temoin', 'Continuer');
    } else if (action === 'Arrêter') {
      await t.post(chemin + '/arreter');
      expect(t.phase()).toBe('arretee');
    }

    await t.tic();
    if (action === 'fin du délai de merge') {
      // La tentative de merge échoue sur le faux gh et ouvre une nouvelle escalade.
      expect(t.phase()).toBe('escalade');
    }
    expect(avant.map(({ kind, slug }) => [kind, slug])).toEqual(ciblesAttendues);
    expect(t.file()).toEqual(avant);
  },
);

test.each(['retro', 'maintain'] as const)(
  'à la reprise, le job %s déjà running finit normalement et sa durée est relevée',
  async (kind) => {
    const t = await preparer({ executer: true, bloquer: kind });
    t.poserEtat('attente_go');
    await t.tic();
    const job = t.file().find((candidat) => candidat.kind === kind);
    expect(job).toBeDefined();
    await expect.poll(() => t.jobs.get(job!.id)?.state).toBe('running');

    t.ajouterSujet('tp_nouveau', 'nouveau');
    await t.post(`/api/topics/${courant}/boucle/arreter`);
    await t.tic();
    expect(t.cibles()).toEqual(ciblesAttendues);
    expect(t.jobs.get(job!.id)?.state).toBe('running');
    t.libererModele();

    await expect.poll(() => t.jobs.get(job!.id)?.state).toBe('done');
    if (kind === 'retro') {
      expect(new MemoryProposals(t.db).list()).toContainEqual(
        expect.objectContaining({ kind: 'retro', slug: retro, state: 'open' }),
      );
    } else {
      expect(new MemoryProposals(t.db).list()).toContainEqual(
        expect.objectContaining({ kind: 'tags', slug: lecon, state: 'open' }),
      );
    }
    expect(t.journal).toHaveBeenCalledWith(`mémoire : job ${kind} ${job!.slug} terminé en 1000 ms`);
    await t.verifierSansAgent();
  },
);

test('les tics d’attente espacent les passes mémoire de quinze minutes', async () => {
  const planifier = vi.spyOn(maintenance, 'scheduleMaintenance');
  const t = await preparer();
  t.poserEtat('attente_go');
  const passesAttente = () =>
    planifier.mock.calls.filter(([, , pendantAttente]) => pendantAttente).map(([date]) => +date);

  await t.tic();
  const premierePasse = Date.now();
  expect(passesAttente()).toEqual([premierePasse]);

  await vi.advanceTimersByTimeAsync(15 * 60_000 - 1000);
  expect.soft(passesAttente()).toHaveLength(1);

  await t.tic();
  expect(passesAttente().slice(-1)).toEqual([premierePasse + 15 * 60_000]);
  expect(passesAttente()).toHaveLength(2);
});
