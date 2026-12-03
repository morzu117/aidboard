import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import * as depot from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle, Tentative } from '../../src/daemon/boucle/etat.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { seedTopic, startTestDaemon } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { poserTemoinGitBoucle } from './temoin-git.js';

export const courant = 'tp_1';
export const suivant = 'tp_2';
export const autre = 'tp_3';
export const minute = 60_000;
export const brouillon = '# Ébauche\n\nPréparer une note fictive.';
const plan = '# Plan\n\nAjouter une note.\n\n```perimetre\n["note.md"]\n```';
const masques = ['.config/swarph', 'swarph_state'];

type Lancement = {
  genre: string;
  pid: number;
  cwd: string;
  base: string;
  environnement: string[];
  precedentsVivants: number[];
  resiste: boolean;
};

type Trace =
  | { type: 'lancement'; donnees: Lancement }
  | { type: 'bwrap'; argv: string[] }
  | { type: 'session'; pid: number; sandbox: string; approvalPolicy: string }
  | { type: 'tour'; pid: number }
  | { type: 'term'; pid: number; instant: number };

interface Options {
  isolation?: 'bwrap' | 'off';
  vraiBwrap?: string;
  quota?: number | number[] | null;
  quotaMax?: number;
  quotaAgeMax?: number;
  delaiPlan?: number;
  preuves?: boolean;
  depotDistinct?: boolean;
  environnementFictif?: string[];
}

export async function preparer(options: Options = {}) {
  const temporaire = realpathSync(tmpdir());
  const masque = join(sep, 'tmp');
  const parent =
    options.vraiBwrap && (temporaire === masque || temporaire.startsWith(masque + sep))
      ? process.cwd()
      : temporaire;
  const racine = mkdtempSync(join(parent, 'aid-preparation-'));
  const home = join(racine, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(racine, 'aid'));
  for (const nom of Object.keys(process.env)) {
    if (/^(SWARPH_|MESH_)|_API_KEY$|^ANTHROPIC_AUTH_TOKEN$/.test(nom)) vi.stubEnv(nom, undefined);
  }
  for (const nom of options.environnementFictif ?? []) vi.stubEnv(nom, randomUUID());
  let nettoyer = async () => {};
  onTestFinished(async () => {
    try {
      await nettoyer();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(racine, { recursive: true, force: true });
    }
  });
  const { clone, origin } = makeOriginAndClone(racine);
  const bin = join(racine, 'bin');
  const journal = join(racine, 'lancements.jsonl');
  const resistance = join(racine, 'resistance');
  const contenuBase = randomUUID();
  const jeton = randomUUID();
  mkdirSync(bin);
  writeFileSync(journal, '');
  for (const relatif of masques) {
    const dossier = join(home, relatif);
    mkdirSync(dossier, { recursive: true });
    writeFileSync(join(dossier, 'temoin.peer_token'), jeton, { mode: 0o600 });
  }
  const marqueurGate = join(racine, 'gate-demarre');
  const liberationGate = join(racine, 'gate-libre');
  const commandeGate = `touch "${marqueurGate}"; until test -f "${liberationGate}"; do sleep 0.05; done`;
  const manifeste = `project: { namespace: aid }
phases: [plan, dev, review]
capabilities: { dev_agent: codex, review_agent: claude }
gates: { gate: '${commandeGate}' }
boucle:
  livraison: ${options.preuves ? 'preuves' : 'humain'}
  delais: { plan: ${options.delaiPlan ?? 30} }
  preparation: { quota_max: ${options.quotaMax ?? 80}, quota_age_max: ${options.quotaAgeMax ?? 60} }
`;
  commitFile(clone, 'agent.yml', manifeste);
  commitFile(clone, 'marqueur-base', options.depotDistinct ? 'Autre dépôt.' : contenuBase);
  sh(clone, 'push', '-q', 'origin', 'main');
  const worktree = join(racine, 'courant');
  const worktreeAutre = join(racine, 'autre');
  sh(clone, 'worktree', 'add', '-qb', 'feat/s', worktree, 'main');
  sh(clone, 'worktree', 'add', '-qb', 'feat/autre', worktreeAutre, 'main');
  commitFile(worktree, 'marqueur-base', 'Version de la branche du sujet courant.');
  let depotSuivant = clone;
  let origineSuivant = origin;
  if (options.depotDistinct) {
    const racineSuivante = join(racine, 'depot-suivant');
    ({ clone: depotSuivant, origin: origineSuivant } = makeOriginAndClone(racineSuivante));
    commitFile(depotSuivant, 'agent.yml', manifeste);
    commitFile(depotSuivant, 'marqueur-base', contenuBase);
    sh(depotSuivant, 'push', '-q', 'origin', 'main');
    sh(depotSuivant, 'switch', '-qc', 'feat/suivant');
    commitFile(depotSuivant, 'marqueur-base', 'Version de la branche du sujet désigné.');
    sh(depotSuivant, 'switch', '-q', 'main');
  } else {
    sh(clone, 'branch', 'feat/suivant', 'feat/s');
  }
  const teteBase = sh(depotSuivant, 'rev-parse', 'main');
  sh(clone, 'remote', 'set-url', 'origin', 'https://example.com/exemple/depot.git');
  const chemin = [bin, process.env.PATH].join(delimiter);
  if (options.depotDistinct) {
    // La règle ne concerne que l'URL fictive du dépôt courant.
    const config = join(racine, 'gitconfig');
    writeFileSync(
      config,
      `[url "${origin}"]
  insteadOf = https://example.com/exemple/depot.git
`,
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    vi.stubEnv('PATH', chemin);
  } else {
    vi.stubEnv('PATH', poserTemoinGitBoucle(racine, clone, undefined, chemin).chemin);
  }

  const faux = (genre: string) => `#!${process.execPath}
const fs = require('node:fs');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const journal = ${JSON.stringify(journal)};
const vraiBwrap = ${Boolean(options.vraiBwrap)};
const pid = process.pid;
const genre = ${JSON.stringify(genre)};
const resiste = fs.existsSync(${JSON.stringify(resistance)});
const noter = (type, champs) => {
  if (!vraiBwrap) fs.appendFileSync(journal, JSON.stringify({ type, ...champs }) + '\\n');
};
const lire = (fichier) => { try { return fs.readFileSync(fichier, 'utf8'); } catch { return null; } };
const vivant = (pid) => {
  try { process.kill(pid, 0); return true; } catch (erreur) { return erreur.code !== 'ESRCH'; }
};
process.on('SIGTERM', () => {
  noter('term', { pid, instant: performance.timeOrigin + performance.now() });
  if (!resiste) process.exit(0);
});
if (resiste) setTimeout(() => process.exit(2), 20000).unref();
const precedents = vraiBwrap ? [] : fs.readFileSync(journal, 'utf8').split('\\n').filter(Boolean)
  .map(JSON.parse).filter((trace) => trace.type === 'lancement');
noter('lancement', { donnees: {
  genre, pid, cwd: process.cwd(), base: lire('marqueur-base'),
  environnement: Object.keys(process.env).filter((nom) => /^(SWARPH_|MESH_)|_API_KEY$/.test(nom)),
  precedentsVivants: precedents.map(({ donnees }) => donnees.pid).filter(vivant), resiste,
} });
const envoyer = (message) => console.log(JSON.stringify(message));
const threadId = 'fil-' + pid;
const turnId = 'tour-' + pid;
const relevés = ${JSON.stringify(options.quota === undefined ? [35] : [options.quota].flat().filter((quota) => quota !== null))};
const repondre = (id, result) => envoyer({ id, result });
const entree = require('node:readline').createInterface({ input: process.stdin });
entree.on('close', () => { if (resiste) setTimeout(() => process.exit(2), 15000); });
entree.on('line', (ligne) => {
  const { id, method, params } = JSON.parse(ligne);
  if (method === 'thread/start') {
    noter('session', { pid, sandbox: params.sandbox, approvalPolicy: params.approvalPolicy });
    repondre(id, { thread: { id: threadId } });
    for (const pourcentage of relevés) envoyer({ method: 'account/rateLimits/updated', params: {
      rateLimits: { primary: { usedPercent: pourcentage, windowDurationMins: 300, resetsAt: 2000000000 } },
    } });
    return;
  }
  if (method === 'turn/start') {
    repondre(id, { turn: { id: turnId } });
    noter('tour', { pid });
    const commande = join(${JSON.stringify(racine)}, 'reponse-' + pid);
    const attente = setInterval(() => {
      const jetonLisible = vraiBwrap && Boolean(lire(${JSON.stringify(join(home, '.config/swarph/temoin.peer_token'))}));
      const texte = vraiBwrap ? (jetonLisible ? '# Jeton lisible' : '# Jeton masqué') : lire(commande);
      if (texte === null) return;
      clearInterval(attente);
      envoyer({ method: 'item/completed', params: {
        threadId, turnId, item: { id: 'commentaire', type: 'agentMessage', phase: 'commentary', text: 'Texte intermédiaire' },
      } });
      envoyer({ method: 'item/completed', params: {
        threadId, turnId, item: { id: 'final', type: 'agentMessage', phase: 'final_answer', text: texte },
      } });
      envoyer({ method: 'thread/tokenUsage/updated', params: {
        threadId, turnId, tokenUsage: { total: { inputTokens: 13, outputTokens: 5, cachedInputTokens: 2 } },
      } });
      envoyer({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', durationMs: 123 } } });
    }, 10);
    if (!resiste) attente.unref();
    return;
  }
  if (id !== undefined) repondre(id, { data: [] });
});
`;
  for (const genre of ['claude', 'codex']) {
    writeFileSync(join(bin, genre), faux(genre), { mode: 0o700 });
  }
  if (!options.vraiBwrap) {
    const relever = join(bin, 'relever-bwrap');
    writeFileSync(
      relever,
      `#!${process.execPath}
const argv = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ type: 'bwrap',
  argv: argv.slice(0, argv.indexOf('--')) }) + '\\n');
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(bin, 'bwrap'),
      `#!/bin/sh
if [ "$1" = --version ]; then echo 'bubblewrap test'; exit 0; fi
"${relever}" "$@" || exit 2
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$#" -gt 0 ] || exit 2
shift
exec "$@"
`,
      { mode: 0o700 },
    );
  }
  // Toutes les commandes gh restent locales, même pour un délai de merge expiré.
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

  let heure = Date.now();
  // Le constructeur garde cette fonction comme source pour son « maintenant ».
  class DateTemoin extends Date {
    static override now() {
      return heure;
    }
  }
  vi.stubGlobal('Date', DateTemoin);
  const designation = vi.spyOn(ServiceBoucle.prototype, 'designerSuivant');
  const vraiTic = ServiceBoucle.prototype.tic;
  vi.spyOn(ServiceBoucle.prototype, 'tic').mockResolvedValue(undefined);
  const traiter = ServiceBoucle.prototype.traiterEvenementAgent;
  const sorties = new Map<string, { signal: unknown; instant: number }>();
  vi.spyOn(ServiceBoucle.prototype, 'traiterEvenementAgent').mockImplementation(function (
    this: ServiceBoucle,
    id,
    evenement,
    reponse,
  ) {
    if (evenement.type === 'exit' && 'signal' in evenement) {
      sorties.set(id, {
        signal: evenement.signal,
        instant: performance.timeOrigin + performance.now(),
      });
    }
    return traiter.call(this, id, evenement, reponse);
  });
  const daemon = await startTestDaemon(join(racine, 'aid'), {
    config: { agents: { isolation: options.isolation ?? 'bwrap' } },
    sondeBwrap: { platform: 'linux' },
  }).finally(() => vi.unstubAllGlobals());
  const { d, db, headers } = daemon;
  const traces = (): Trace[] =>
    readFileSync(journal, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((ligne) => JSON.parse(ligne) as Trace);
  const lancements = () =>
    traces().flatMap((trace) => (trace.type === 'lancement' ? [trace.donnees] : []));
  nettoyer = async () => {
    for (const { pid, resiste } of lancements()) {
      if (resiste) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (erreur) {
          if ((erreur as NodeJS.ErrnoException).code !== 'ESRCH') throw erreur;
        }
      }
    }
    await d.stop();
  };
  seedTopic(db);
  db.prepare('DELETE FROM agents').run();
  db.prepare('UPDATE workspaces SET root = ?, worktrees_dir = ?').run(clone, racine);
  db.prepare('UPDATE topics SET worktree = ?, pr_number = ?').run(worktree, 7);
  const cible = join(racine, 'suivant');
  if (options.depotDistinct) {
    db.prepare(
      `INSERT INTO workspaces (id, name, root, base_branch, worktrees_dir, created_at)
      VALUES ('ws_2', 'Dépôt fictif', ?, 'main', ?, 't0')`,
    ).run(depotSuivant, racine);
  }
  for (const [id, slug, chemin] of [
    [suivant, 'suivant', cible],
    [autre, 'autre', worktreeAutre],
  ]) {
    db.prepare(
      `INSERT INTO topics
      SELECT ?, workspace_id, ?, title, type, ?, base, ?, state, phase, index_state, created_at,
             updated_at, pr_number, pr_url, stash_ref FROM topics WHERE id = ?`,
    ).run(id, slug, 'feat/' + slug, chemin, courant);
    if (id === suivant && options.depotDistinct) {
      db.prepare("UPDATE topics SET workspace_id = 'ws_2' WHERE id = ?").run(id);
    }
    db.prepare("INSERT INTO runs VALUES (?, ?, 'standard', 'open', 't0')").run('run-' + slug, id);
  }
  const designer = async (sujetId: string | null = suivant) => {
    const reponse = await d.app.inject({
      method: 'POST',
      url: '/api/boucle/suivant',
      headers,
      payload: { sujetId },
    });
    expect(reponse.statusCode).toBe(200);
  };
  await designer(null);
  const service = designation.mock.contexts[0] as ServiceBoucle;
  const tic = () => vraiTic.call(service);
  const etat = (id = courant) => depot.lireDerniere(db, id)!;
  const lire = () => service.lirePreparation();
  const mesures = () => {
    const ligne = db.prepare('SELECT mesures FROM boucle_preparation').get() as
      { mesures: string | null } | undefined;
    return JSON.parse(ligne?.mesures ?? '[]') as Array<Record<string, unknown>>;
  };
  async function attendreLancement(index: number) {
    await expect
      .poll(() => lancements()[index], {
        timeout: 2_000,
        message: `Le lancement d’indice ${index} est attendu après la transition`,
      })
      .toBeDefined();
    return lancements()[index]!;
  }
  const attendreTour = (pid: number) =>
    expect
      .poll(() => traces().some((trace) => trace.type === 'tour' && trace.pid === pid), {
        timeout: 2_000,
        message: 'Le faux agent doit recevoir un tour',
      })
      .toBe(true);
  async function finirPlan() {
    if (!options.vraiBwrap) {
      const agent = await attendreLancement(0);
      await attendreTour(agent.pid);
      writeFileSync(join(racine, 'reponse-' + agent.pid), plan);
    }
    await expect
      .poll(() => service.lire(courant).phase, {
        timeout: 3500,
        message: 'Le plan témoin doit finir avant de tester la préparation',
      })
      .toBe('attente_go');
  }
  function poserEtat(phase: EtatBoucle['phase'], etape: Tentative, id = courant) {
    const precedente = depot.lireDerniere(db, id);
    const donnees = {
      phase,
      tete: sh(worktree, 'rev-parse', 'HEAD'),
      acceptation: false,
      redevCap: 1,
      redevs: 0,
      empreintePlan: null,
      gate: null,
      revue: null,
      etapes: [etape],
      ...(phase === 'merge_en_cours' && {
        livraison: 'preuves' as const,
        go: sh(worktree, 'rev-parse', 'HEAD'),
      }),
    };
    const boucle = { id: precedente?.id ?? randomUUID(), sujetId: id, etat: donnees };
    if (precedente) depot.enregistrer(db, boucle);
    else depot.creer(db, boucle);
  }
  return {
    db,
    service,
    designer,
    tic,
    lire,
    mesures,
    etat,
    poserEtat,
    finirPlan,
    traces,
    lancements,
    attendreLancement,
    attendreTour,
    depots: [...new Set([clone, origin, depotSuivant, origineSuivant])],
    teteBase,
    contenuBase,
    heure: () => heure,
    avancer: (ms: number) => {
      heure += ms;
    },
    masques: masques.map((relatif) => join(home, relatif)),
    memory: d.memory,
    resister: () => writeFileSync(resistance, ''),
    nePlusResister: () => rmSync(resistance, { force: true }),
    terminer: (pid: number, texte = brouillon) =>
      writeFileSync(join(racine, 'reponse-' + pid), texte),
    sorties,
    idAgent: (pid: number) => {
      const ligne = db.prepare('SELECT id FROM agents WHERE session_id = ?').get(`fil-${pid}`) as
        { id: string } | undefined;
      expect(ligne, 'Le faux agent a ouvert une session via le daemon').toBeDefined();
      return ligne!.id;
    },
    marqueurGate,
    liberationGate: () => writeFileSync(liberationGate, ''),
    cibleExiste: () => existsSync(cible),
  };
}
