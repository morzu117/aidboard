import { blocPlanAid } from './plan-aid.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { blocHandoff } from '../helpers/handoff-boucle.js';
import { WorkspaceQueue } from '../../src/daemon/actions/queue.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { openDb } from '../../src/daemon/db.js';
import { EventStore } from '../../src/daemon/events/store.js';
import { MemoryMirror } from '../../src/daemon/memory/mirror.js';
import { MemoryService } from '../../src/daemon/memory/service.js';
import { MemoryStore } from '../../src/daemon/memory/store.js';
import type { ConversationEvent } from '../../src/shared/conversation.js';
import { seedTopic } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { poserOrigineBoucle, poserTemoinGitBoucle } from './temoin-git.js';

const sujet = 'tp_1';
const plan = 'Ajouter une note fictive.' + blocPlanAid(['note.md']);
const jetons = {
  inputTokens: 10,
  outputTokens: 4,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 3,
};
const texteQuota = 'Détail libre fictif du quota';
const texteErreur = 'Détail libre fictif de collecte';

type EvenementService = Parameters<ServiceBoucle['traiterEvenementAgent']>[1];
type FinTour = Omit<
  Extract<ConversationEvent, { type: 'turn_end' }>,
  'durationMs' | 'costUsd' | 'texteFinal'
> & {
  texteFinal?: string | null;
  durationMs?: number | null;
  costUsd?: number | null;
  usage?: { [Champ in keyof typeof jetons]: number | null } | null;
};

let dossier: string;
let depot: string;
let db: ReturnType<typeof openDb>;
let memoire: MemoryService;
let boucle: ServiceBoucle;
let heureMurale: number;
let heureMonotone: number;
let numeroSession: number;

function avancer(ms: number) {
  heureMurale += ms;
  heureMonotone += ms;
}

const lire = () => boucle.lire(sujet);
const session = () => `session-fictive-${numeroSession}`;

function finTour(texteFinal?: string | null): FinTour {
  return { type: 'turn_end', ok: true, texteFinal, usage: jetons, durationMs: 7, costUsd: 0.25 };
}

function injecter(evenement: FinTour | EvenementService) {
  return boucle.traiterEvenementAgent(session(), evenement);
}

function quota(statut: 'allowed_warning' | 'rejected', kind: string, resetsAt: number | null) {
  // Le contrat du 70.2 est en cours d'ajout au type de la boucle.
  const evenement = { type: 'quota', statut, kind, resetsAt, message: texteQuota } as const;
  return injecter(evenement as unknown as EvenementService);
}

function donneesEtape(type: string, tentative = 1): unknown {
  const ligne = db
    .prepare('SELECT donnees FROM boucle_etapes WHERE type = ? AND tentative = ?')
    .get(type, tentative) as { donnees: string } | undefined;
  return ligne && JSON.parse(ligne.donnees);
}

function verifierAbsenceTexte(texte: string) {
  const lignes = db
    .prepare('SELECT donnees FROM boucles UNION ALL SELECT donnees FROM boucle_etapes')
    .all() as { donnees: string }[];
  expect(lignes.length).toBeGreaterThan(0);
  for (const ligne of lignes) expect(ligne.donnees).not.toContain(texte);
}

beforeEach(() => {
  heureMurale = 10_000;
  heureMonotone = 1_000;
  numeroSession = 0;
  dossier = mkdtempSync(join(tmpdir(), 'aid-boucle-mesures-'));
  const home = join(dossier, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(dossier, 'aid-home'));
  ({ clone: depot } = makeOriginAndClone(dossier));
  commitFile(
    depot,
    'agent.yml',
    'project: { namespace: aid }\nphases: [plan, dev, review]\ngates: { gate: "exit 0" }\n',
  );
  sh(depot, 'push', '-q', 'origin', 'main');
  poserOrigineBoucle(depot);
  vi.stubEnv('PATH', poserTemoinGitBoucle(dossier, depot).chemin);
  db = openDb(join(dossier, 'state.db'));
  seedTopic(db);
  db.prepare('DELETE FROM agents').run();
  db.prepare('UPDATE topics SET worktree = ? WHERE id = ?').run(depot, sujet);
  const miroir = new MemoryMirror(join(dossier, 'memory'));
  vi.spyOn(miroir, 'scheduleCommit').mockImplementation(() => {});
  memoire = new MemoryService({
    store: new MemoryStore(db),
    mirror: miroir,
    events: new EventStore(db),
    queue: new WorkspaceQueue(),
  });
  vi.spyOn(performance, 'now').mockImplementation(() => heureMonotone);
  boucle = new ServiceBoucle({
    db,
    memory: memoire,
    agents: {
      lancer: async ({ genre, role }) => {
        numeroSession += 1;
        return { genre, role, modele: 'fictif', sessionId: session() };
      },
      ecrire: async () => {},
      arreter: async () => {},
    },
    maintenant: () => heureMurale,
    lancerGate: async ({ tete }) => {
      avancer(19);
      return { tete, issue: 'pass', codeSortie: 0, dureeMs: 19, journal: '' };
    },
  });
});

afterEach(async () => {
  await boucle?.fermer();
  db?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (dossier) rmSync(dossier, { recursive: true, force: true });
});

async function acheverPlan() {
  await boucle.lancer(sujet);
  avancer(30);
  await injecter(finTour(plan));
  expect(lire().phase).toBe('attente_go');
}

async function acheverDev(contenu: string) {
  commitFile(depot, 'note.md', contenu);
  const page = await memoire.put(
    'aid/dev-handoff/s',
    blocHandoff('Note fictive.'),
    { kind: 'create' },
    { author: 'test' },
  );
  await injecter(finTour());
  expect(lire().phase).toBe('revue');
  return page.revision;
}

function revue(avecBug: boolean) {
  const tete = sh(depot, 'rev-parse', 'HEAD');
  const findings = avecBug
    ? [
        {
          severite: 'majeure',
          categorie: 'bug',
          emplacement: 'note.md:1',
          probleme: 'Une phrase manque.',
          action: 'Ajouter la phrase.',
        },
      ]
    : [];
  return finTour(
    [
      '```json',
      JSON.stringify({
        tete,
        verdicts: { fichiers: { 'note.md': avecBug ? 'fail' : 'pass' }, points: {} },
        findings,
      }),
      '```',
    ].join('\n'),
  );
}

test('persiste les tours, les sources de durée, les jetons partiels et le coût d’une étape', async () => {
  await boucle.lancer(sujet);
  avancer(12);
  await injecter(finTour(null));
  expect(lire().phase).toBe('plan');
  avancer(23);
  await injecter({
    ...finTour(plan),
    durationMs: null,
    costUsd: 0.5,
    usage: {
      inputTokens: 20,
      outputTokens: 6,
      cacheReadInputTokens: null,
      cacheWriteInputTokens: 5,
    },
  });
  expect(lire().phase).toBe('attente_go');
  const mesures = {
    dureeMs: 35,
    tours: 2,
    tempsActifMs: { cli: 7, daemon: 23 },
    jetons: {
      inputTokens: { somme: 30, inconnues: 0 },
      outputTokens: { somme: 10, inconnues: 0 },
      cacheReadInputTokens: { somme: 0, inconnues: 1 },
      cacheWriteInputTokens: { somme: 8, inconnues: 0 },
    },
    coutUsd: { somme: 0.75, inconnues: 0 },
  };
  expect.soft(donneesEtape('plan')).toMatchObject({ mesures });
  expect(lire().historique).toMatchObject([{ mesures }]);
}, 20_000);

test('une somme partielle conserve les jetons connus, y compris si un autre compteur est toujours inconnu', async () => {
  await boucle.lancer(sujet);
  avancer(12);
  await injecter({ ...finTour(null), usage: { ...jetons, cacheWriteInputTokens: null } });
  avancer(23);
  await injecter({ ...finTour(plan), usage: null, costUsd: null, durationMs: 0 });
  expect(lire().phase).toBe('attente_go');
  expect(donneesEtape('plan')).toMatchObject({
    mesures: {
      tours: 2,
      tempsActifMs: { cli: 7, daemon: null },
      jetons: {
        inputTokens: { somme: 10, inconnues: 1 },
        outputTokens: { somme: 4, inconnues: 1 },
        cacheReadInputTokens: { somme: 0, inconnues: 1 },
        cacheWriteInputTokens: { somme: null, inconnues: 2 },
      },
      coutUsd: { somme: 0.25, inconnues: 1 },
    },
  });
}, 20_000);

test('compte les quotas par statut et type et conserve la dernière remise à zéro fournie', async () => {
  await boucle.lancer(sujet);
  await quota('allowed_warning', 'five_hour', 2_000_000_001);
  await quota('allowed_warning', 'five_hour', 2_000_000_002);
  await quota('allowed_warning', 'five_hour', null);
  await quota('rejected', 'five_hour', 2_000_000_003);
  await quota('rejected', 'seven_day', null);
  expect.soft(lire().phase).toBe('plan');
  avancer(30);
  await injecter(finTour(plan));
  expect.soft(lire().phase).toBe('attente_go');
  verifierAbsenceTexte(texteQuota);
  expect(donneesEtape('plan')).toMatchObject({
    mesures: {
      tours: 1,
      quotas: {
        allowed_warning: { five_hour: { nombre: 3, resetsAt: 2_000_000_002 } },
        rejected: {
          five_hour: { nombre: 1, resetsAt: 2_000_000_003 },
          seven_day: { nombre: 1, resetsAt: null },
        },
      },
    },
  });
}, 20_000);

test('mesure la durée du gate sans attribuer de tours, de jetons ni de coût', async () => {
  await acheverPlan();
  await boucle.go(sujet);
  avancer(11);
  await acheverDev('Une note fictive.');
  expect(donneesEtape('gate')).toMatchObject({
    mesures: {
      dureeMs: 19,
      tours: null,
      tempsActifMs: null,
      jetons: null,
      coutUsd: null,
      quotas: null,
    },
  });
}, 20_000);

test('mesure le cycle de livraison, le GO et les reprises du dev, de la revue et du triage', async () => {
  await acheverPlan();
  avancer(50);
  await boucle.go(sujet);
  avancer(20);
  const revision = await acheverDev('Une note fictive.');
  avancer(5);
  await injecter(finTour('Réponse mal formée.'));
  expect(lire().phase).toBe('revue');
  avancer(10);
  await injecter(revue(true));
  expect(lire().phase).toBe('dev');
  avancer(40);
  commitFile(depot, 'note.md', 'Une note fictive complétée.');
  await memoire.put(
    'aid/dev-handoff/s',
    blocHandoff('Note fictive complétée.'),
    { kind: 'replace', expectedRevision: revision },
    { author: 'test' },
  );
  await injecter(finTour());
  expect(lire().phase).toBe('revue');
  avancer(25);
  await injecter(revue(false));
  expect(lire().phase).toBe('livraison_prete');
  avancer(100);
  expect(lire().mesures).toMatchObject({
    tempsParEtapeMs: { plan: 30, dev: 60, gate: 38, revue: 40, triage: 0 },
    interventionsHumaines: 1,
    redevs: 1,
    tempsTotalMs: 218,
    attenteHumaineMs: 50,
    tempsMachineMs: 168,
    reprisesParEtape: { dev: 1, revue: 2, triage: 1 },
  });
}, 30_000);

test('cumule les attentes en escalade jusqu’à la réponse puis jusqu’à l’arrêt', async () => {
  await acheverPlan();
  avancer(50);
  await boucle.go(sujet);
  avancer(10);
  await injecter({ type: 'needs_input', question: 'Quel format fictif ?' });
  expect(lire().phase).toBe('escalade');
  avancer(70);
  await boucle.repondre(sujet, 'Texte fictif');
  expect(lire().phase).toBe('dev');
  avancer(20);
  await injecter({ type: 'needs_input', question: 'Quelle longueur fictive ?' });
  expect(lire().phase).toBe('escalade');
  avancer(90);
  await boucle.arreter(sujet);
  expect(lire().phase).toBe('arretee');
  avancer(100);
  expect.soft(lire().mesures).toMatchObject({
    tempsParEtapeMs: { plan: 30, dev: 190 },
    interventionsHumaines: 3,
    redevs: 0,
    tempsTotalMs: 270,
    attenteHumaineMs: 210,
    tempsMachineMs: 60,
  });
  expect(donneesEtape('dev')).toMatchObject({ mesures: { dureeMs: 30 } });
}, 20_000);

test('clôt l’attente du GO à l’arrêt de la boucle', async () => {
  await acheverPlan();
  avancer(50);
  await boucle.arreter(sujet);
  avancer(100);
  expect(lire().phase).toBe('arretee');
  expect(lire().mesures).toMatchObject({
    tempsTotalMs: 80,
    attenteHumaineMs: 50,
    tempsMachineMs: 30,
    reprisesParEtape: {},
  });
}, 20_000);

test('garde les durées positives quand l’horloge murale recule pendant le plan', async () => {
  await boucle.lancer(sujet);
  avancer(30);
  heureMurale -= 1_000;
  await injecter({ ...finTour(plan), durationMs: null });
  expect(lire().phase).toBe('attente_go');
  await boucle.arreter(sujet);
  expect.soft(lire().mesures).toMatchObject({
    tempsParEtapeMs: { plan: 30 },
    tempsTotalMs: expect.any(Number),
    tempsMachineMs: 30,
    attenteHumaineMs: 0,
  });
  const mesures = lire().mesures as ReturnType<typeof lire>['mesures'] & { tempsTotalMs?: number };
  expect.soft(mesures.tempsTotalMs ?? -1).toBeGreaterThanOrEqual(0);
  expect(donneesEtape('plan')).toMatchObject({
    mesures: { dureeMs: 30, tempsActifMs: { cli: null, daemon: 30 } },
  });
}, 20_000);

test('ignore un quota invalide sans relancer le plan ni l’empêcher de finir', async () => {
  await boucle.lancer(sujet);
  await quota('rejected', 'five_hour', Number.NaN);
  expect.soft(lire().phase).toBe('plan');
  expect.soft(donneesEtape('plan')).not.toMatchObject({ relance: true });
  avancer(30);
  await injecter(finTour(plan));
  expect.soft(lire().phase).toBe('attente_go');
  verifierAbsenceTexte(texteQuota);
  const donnees = donneesEtape('plan') as { mesures?: { quotas: unknown } };
  expect(donnees.mesures?.quotas).toStrictEqual({});
}, 20_000);

test.each(['invalide', 'exception'] as const)(
  'préserve le passage en attente du GO avec un usage %s',
  async (cas) => {
    await acheverPlan();
    const phaseTemoin = lire().phase;
    await boucle.arreter(sujet);
    await boucle.lancer(sujet);
    const lireUsage = vi.fn(() => {
      if (cas === 'exception') throw new Error(texteErreur);
      return { ...jetons, inputTokens: -7 };
    });
    avancer(30);
    await injecter({
      ...finTour(plan),
      error: texteErreur,
      get usage() {
        return lireUsage();
      },
    });
    expect.soft(lireUsage).toHaveBeenCalled();
    expect.soft(lire().phase).toBe(phaseTemoin);
    verifierAbsenceTexte(texteErreur);
    expect(lire().historique).toMatchObject([
      { type: 'plan', issue: 'pass', mesures: { jetons: null } },
    ]);
  },
  20_000,
);
