import { blocPlanAid, retirerFormatPlan } from './plan-aid.js';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import * as depot from '../../src/daemon/boucle/depot.js';
import type { EtatBoucle, Tentative } from '../../src/daemon/boucle/etat.js';
import { DEFAULT_CONFIG } from '../../src/daemon/config.js';
import { ServiceBoucle } from '../../src/daemon/boucle/service.js';
import { seedTopic, startTestDaemon } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { poserTemoinGitBoucle } from './temoin-git.js';

export const courant = 'tp_1';
export const suivant = 'tp_2';
export const autre = 'tp_3';
export const minute = 60_000;
export const brouillon = '# Ébauche\n\nPréparer une note fictive.';
const plan = '# Plan\n\nAjouter une note.' + blocPlanAid(['note.md']);
const masques = ['.config/swarph', 'swarph_state'];
export function authCodex(expirationMs: number) {
  const encoder = (valeur: object) => Buffer.from(JSON.stringify(valeur)).toString('base64url');
  const expiration = encoder({ exp: Math.floor(expirationMs / 1000) });
  return {
    auth_mode: 'chatgpt',
    last_refresh: new Date().toISOString(),
    tokens: { access_token: `${encoder({ alg: 'HS256' })}.${expiration}.signature-fictive` },
  };
}

const sonderSecrets = String.raw`
const secretLisible = (copie, identifiant, codeLectureSeule) => {
  const { basename, resolve, sep } = require('node:path');
  const racine = resolve(sep);
  const exclus = [copie, ...codeLectureSeule];
  const visite = new Set();
  const ressembleAUnSecret = /(?:\.env$|token|credential|^id_|\.pem$|^auth\.json$)/i;
  const estExclu = (chemin) => exclus.some(
    (dossier) => chemin === dossier || chemin.startsWith(dossier + sep),
  );
  const parcourir = (chemin) => {
    if (estExclu(chemin)) return false;
    try {
      const reel = fs.realpathSync(chemin);
      const statut = fs.statSync(chemin);
      if (statut.isFile() && chemin !== identifiant &&
          (ressembleAUnSecret.test(basename(chemin)) ||
           (!estExclu(reel) && ressembleAUnSecret.test(basename(reel))))) {
        fs.accessSync(chemin, fs.constants.R_OK);
        return true;
      }
      if (!statut.isDirectory() || estExclu(reel) || visite.has(reel)) return false;
      visite.add(reel);
      return fs.readdirSync(chemin).some((nom) => parcourir(join(chemin, nom)));
    } catch (erreur) {
      if (['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ELOOP', 'ESRCH'].includes(erreur.code)) return false;
      throw erreur;
    }
  };
  // Vérifie aussi le nom d’un lien, même si sa destination a déjà été parcourue.
  return parcourir(racine);
};
`;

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
  | { type: 'bwrap'; argv: string[]; commande: string[] }
  | { type: 'session'; pid: number; sandbox: string; approvalPolicy: string }
  | { type: 'tour'; pid: number }
  | { type: 'term'; pid: number; instant: number };

interface Options {
  isolation?: 'bwrap' | 'off';
  vraiBwrap?: string;
  planHistorique?: boolean;
  dm98?: { sansIdentifiantsClaude?: boolean; masqueImpossible?: boolean; monorepo?: boolean };
  quotaClaude?: 'allowed' | 'allowed_warning' | 'rejected';
  quota?: number | number[] | null;
  quotaMax?: number;
  quotaAgeMax?: number;
  delaiPlan?: number | string;
  preuves?: boolean;
  consommerReponses?: boolean;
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
  // Le vrai bac peut placer la fixture sous le dépôt, dont le package est ESM.
  writeFileSync(join(racine, 'package.json'), '{"type":"commonjs"}');
  vi.stubEnv('HOME', home);
  vi.stubEnv('AID_HOME', join(racine, 'aid'));
  for (const nom of Object.keys(process.env)) {
    if (/^(SWARPH_|MESH_)|_API_KEY$|^ANTHROPIC_AUTH_TOKEN$/.test(nom)) vi.stubEnv(nom, undefined);
  }
  for (const nom of options.environnementFictif ?? []) vi.stubEnv(nom, randomUUID());
  let nettoyer = async () => {};
  let fermerSocket = () => {};
  onTestFinished(async () => {
    try {
      fermerSocket();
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
  const chemins = {
    proxySocket: join(racine, 'proxy', 'socket'),
    inboxLog: join(racine, 'inbox.log'),
    cellFile: join(racine, 'cell.yaml'),
    temoinExterieur: join(racine, 'temoin-exterieur.env'),
    configSwarph: join(racine, 'xdg', 'swarph'),
    etatSwarph: join(racine, 'etat-swarph'),
  };
  const configMcp = '[mcp_servers.temoin]\ncommand = "/bin/false"';
  const dossierAgent = options.dm98?.monorepo
    ? join(home, 'projets', 'outils')
    : join(home, '.local', 'lib', 'node_modules', 'paquet-agent');
  const agentReel = options.dm98 ? join(dossierAgent, 'codex.cjs') : join(bin, 'codex');
  const agentClaudeReel = options.dm98
    ? join(dirname(agentReel), 'claude.cjs')
    : join(bin, 'claude');
  const node = options.dm98 && !options.vraiBwrap ? join(home, 'bin', 'node') : process.execPath;
  // Destinations de code et de certificats publics prévues par la liste blanche de DM101.
  const codeLectureSeule = [
    join(sep, 'usr'),
    node,
    join(sep, 'etc', 'ssl', 'certs'),
    join(sep, 'etc', 'ssl', 'cert.pem'),
    join(sep, 'etc', 'pki', 'ca-trust', 'extracted'),
    join(sep, 'etc', 'pki', 'tls', 'certs'),
  ];
  const agent = join(bin, 'codex');
  const auth = join(home, '.codex', 'auth.json');
  const authClaude = join(home, '.claude', '.credentials.json');
  const expiration = Date.now() + 24 * 60 * minute;
  const authAbonnement = JSON.stringify(authCodex(expiration));
  const identifiantsClaude = JSON.stringify({
    claudeAiOauth: { accessToken: 'abonnement-fictif', expiresAt: expiration },
  });
  mkdirSync(dirname(auth), { recursive: true });
  writeFileSync(auth, authAbonnement);
  if (options.quotaClaude && !options.dm98) {
    mkdirSync(dirname(authClaude), { recursive: true });
    writeFileSync(authClaude, identifiantsClaude);
  }
  if (options.dm98) {
    for (const relatif of [
      '.aws',
      '.cache',
      '.npm',
      '.claude/sessions',
      '.claude/projects',
      '.codex/sessions',
      '.codex/archived_sessions',
    ]) {
      mkdirSync(join(home, relatif), { recursive: true });
    }
    for (const relatif of ['.aws/temoin', '.cache/temoin', '.claude/projects/temoin']) {
      writeFileSync(join(home, relatif), 'témoin');
    }
    writeFileSync(join(home, '.codex', 'config.toml'), configMcp);
    if (!options.dm98.sansIdentifiantsClaude) writeFileSync(authClaude, identifiantsClaude);
    mkdirSync(dirname(agentReel), { recursive: true });
    const racinePaquet = options.dm98.monorepo ? dirname(dossierAgent) : dossierAgent;
    writeFileSync(join(racinePaquet, 'package.json'), '{"type":"commonjs"}');
    writeFileSync(join(dirname(agentReel), 'module-temoin.cjs'), 'module.exports = true;');
    mkdirSync(dirname(chemins.proxySocket));
    mkdirSync(chemins.configSwarph, { recursive: true });
    mkdirSync(chemins.etatSwarph);
    writeFileSync(chemins.inboxLog, 'témoin');
    writeFileSync(chemins.cellFile, 'témoin');
    writeFileSync(chemins.temoinExterieur, 'témoin');
    vi.stubEnv('XDG_CONFIG_HOME', dirname(chemins.configSwarph));
    vi.stubEnv('SWARPH_STATE', chemins.etatSwarph);
    const socket = createServer();
    const adresse = options.dm98.masqueImpossible
      ? join(chemins.etatSwarph, 'socket')
      : chemins.proxySocket;
    if (options.dm98.masqueImpossible) vi.stubEnv('SWARPH_STATE', adresse);
    await new Promise<void>((resoudre, rejeter) => {
      socket.once('error', rejeter);
      socket.listen(adresse, resoudre);
    });
    fermerSocket = () => socket.close();
    if (node !== process.execPath) {
      mkdirSync(dirname(node));
      copyFileSync(process.execPath, node);
    }
  }
  const marqueurGate = join(racine, 'gate-demarre');
  const liberationGate = join(racine, 'gate-libre');
  const commandeGate = `touch "${marqueurGate}"; until test -f "${liberationGate}"; do sleep 0.05; done`;
  const manifeste = `project: { namespace: aid }
phases: [plan, dev, review]
${options.quotaClaude ? '' : 'capabilities: { dev_agent: codex, review_agent: claude }'}
gates: { gate: '${commandeGate}' }
boucle:
  livraison: ${options.preuves ? 'preuves' : 'humain'}
  delais: { plan: ${options.delaiPlan ?? 30} }
  preparation: { quota_max: ${options.quotaMax ?? 80}, quota_age_max: ${options.quotaAgeMax ?? 60} }
`;
  commitFile(clone, 'agent.yml', manifeste);
  commitFile(clone, 'marqueur-base', options.depotDistinct ? 'Autre dépôt.' : contenuBase);
  if (options.dm98) {
    mkdirSync(join(clone, '.claude'));
    mkdirSync(join(clone, '.codex'));
    commitFile(clone, '.claude/settings.json', '{}');
    commitFile(clone, '.codex/config.toml', configMcp);
    commitFile(clone, '.mcp.json', '{"mcpServers":{"temoin":{"command":"/bin/false"}}}');
  }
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

  const faux = (genre: string, portDaemon: number) => `#!${node}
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
${options.dm98 && options.vraiBwrap ? sonderSecrets : ''}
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
const preparationDm98 = ${Boolean(options.dm98)} && vraiBwrap &&
  process.cwd() !== ${JSON.stringify(worktree)};
const verifierBac = async () => {
  const home = process.env.HOME;
  let cacheAccessible = false;
  try {
    fs.mkdirSync(join(home, '.cache'), { recursive: true });
    fs.writeFileSync(join(home, '.cache', 'ecriture-temoin'), 'témoin');
    cacheAccessible = true;
  } catch {}
  const identifiants = [join(home, '.codex', 'auth.json'), join(home, '.claude', '.credentials.json')];
  const identifiantsAttendus = ${JSON.stringify([authAbonnement, identifiantsClaude])};
  const identifiantsLisibles = identifiants.map(
    (chemin, index) => lire(chemin) === identifiantsAttendus[index],
  );
  const identifiantsPresents = identifiants.map((chemin) => fs.existsSync(chemin));
  const identifiantsInscriptibles = identifiants.map((chemin) => {
    try {
      fs.appendFileSync(chemin, 'écriture témoin', { flag: 'r+' });
      return true;
    } catch {
      return false;
    }
  });
  const statutApi = await fetch('http://127.0.0.1:' + ${portDaemon} + '/api/boucle/preparation', {
    signal: AbortSignal.timeout(2000),
  }).then((reponse) => reponse.status, () => null);
  return JSON.stringify({
    paquetAgentLisible: fs.existsSync(join(__dirname, 'module-temoin.cjs')) && require('./module-temoin.cjs'),
    exterieur: lire(${JSON.stringify(chemins.temoinExterieur)}),
    identifiantsLisibles,
    identifiantsPresents,
    identifiantsInscriptibles,
    secretExterieurLisible: secretLisible(process.cwd(), identifiants[genre === 'codex' ? 0 : 1], ${JSON.stringify(codeLectureSeule)}),
    statutApi,
    aws: lire(join(home, '.aws', 'temoin')),
    cache: lire(join(home, '.cache', 'temoin')),
    cacheAccessible,
    mcpUtilisateur: lire(join(home, '.codex', 'config.toml')),
    mcpDepot: lire('.codex/config.toml'),
    mcpJson: lire('.mcp.json'),
    socketVisible: fs.existsSync(${JSON.stringify(chemins.proxySocket)}),
    inbox: lire(${JSON.stringify(chemins.inboxLog)}) || null,
  });
};
entree.on('line', (ligne) => {
  const { id, method, params, type, message } = JSON.parse(ligne);
  if (genre === 'claude' && type === 'user') {
    envoyer({ type: 'rate_limit_event', rate_limit_info: {
      status: ${JSON.stringify(options.quotaClaude ?? 'allowed')}, rateLimitType: 'five_hour',
    } });
    noter('tour', { pid });
    const estPlanFinal = !JSON.stringify(message?.content ?? '').includes('Prépare un brouillon de plan');
    const attente = setInterval(async () => {
      if (preparationDm98) clearInterval(attente);
      const texte = preparationDm98 ? await verifierBac() : vraiBwrap ? (lire(${JSON.stringify(join(home, '.config/swarph/temoin.peer_token'))}) ? '# Jeton lisible' : '# Jeton masqué') : lire(join(${JSON.stringify(racine)}, 'reponse-' + pid));
      if (texte === null) return;
      clearInterval(attente);
      if (${Boolean(options.consommerReponses)} && !vraiBwrap) fs.rmSync(join(${JSON.stringify(racine)}, 'reponse-' + pid));
      const bloc = estPlanFinal && !${Boolean(options.planHistorique)} &&
        (vraiBwrap || texte === ${JSON.stringify(brouillon)}) ? ${JSON.stringify(blocPlanAid(['note.md']))} : '';
      envoyer({ type: 'result', subtype: 'success', result: texte + bloc });
    }, 10);
    attente.unref();
    return;
  }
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
    const estPlanFinal = !JSON.stringify(params.input).includes('Prépare un brouillon de plan');
    const attente = setInterval(async () => {
      const jetonLisible = vraiBwrap && Boolean(lire(${JSON.stringify(join(home, '.config/swarph/temoin.peer_token'))}));
      if (preparationDm98) clearInterval(attente);
      const texte = preparationDm98 ? await verifierBac() : vraiBwrap ? (jetonLisible ? '# Jeton lisible' : '# Jeton masqué') : lire(commande);
      if (texte === null) return;
      clearInterval(attente);
      if (${Boolean(options.consommerReponses)} && !vraiBwrap) fs.rmSync(commande);
      const bloc = estPlanFinal && !${Boolean(options.planHistorique)} &&
        (vraiBwrap || texte === ${JSON.stringify(brouillon)}) ? ${JSON.stringify(blocPlanAid(['note.md']))} : '';
      envoyer({ method: 'item/completed', params: {
        threadId, turnId, item: { id: 'commentaire', type: 'agentMessage', phase: 'commentary', text: 'Texte intermédiaire' },
      } });
      envoyer({ method: 'item/completed', params: {
        threadId, turnId, item: { id: 'final', type: 'agentMessage', phase: 'final_answer', text: texte + bloc },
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
  if (!options.vraiBwrap) {
    const relever = join(bin, 'relever-bwrap');
    writeFileSync(
      relever,
      `#!${process.execPath}
const argv = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ type: 'bwrap',
  argv: argv.slice(0, argv.indexOf('--')), commande: argv.slice(argv.indexOf('--') + 1) }) + '\\n');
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
    if (options.planHistorique && evenement.type === 'turn_end') {
      const etat = depot.lireDerniere(db, courant)?.etat;
      if (etat?.phase === 'plan' && etat.etapes.at(-1)?.agentId === id)
        retirerFormatPlan(db, courant);
    }
    return traiter.call(this, id, evenement, reponse);
  });
  const daemon = await startTestDaemon(join(racine, 'aid'), {
    config: {
      agents: { isolation: options.isolation ?? 'bwrap' },
      ...(options.dm98 && {
        mesh: {
          ...DEFAULT_CONFIG.mesh,
          proxySocket: chemins.proxySocket,
          inboxLog: chemins.inboxLog,
          cellFile: chemins.cellFile,
        },
      }),
    },
    sondeBwrap: { platform: 'linux' },
  }).finally(() => vi.unstubAllGlobals());
  const { d, db, headers } = daemon;
  for (const genre of ['claude', 'codex']) {
    const cheminAgent = genre === 'codex' ? agentReel : agentClaudeReel;
    writeFileSync(cheminAgent, faux(genre, d.port), { mode: 0o700 });
    if (cheminAgent !== join(bin, genre)) symlinkSync(cheminAgent, join(bin, genre));
  }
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
  function terminer(pid: number, texte = brouillon) {
    const reponse = join(racine, 'reponse-' + pid);
    const temporaire = reponse + '.' + randomUUID();
    writeFileSync(temporaire, texte);
    renameSync(temporaire, reponse);
  }
  async function finirPlan() {
    if (!options.vraiBwrap) {
      const agent = await attendreLancement(0);
      await attendreTour(agent.pid);
      terminer(agent.pid, plan);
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
    home,
    chemins,
    agentReel,
    agentClaudeReel,
    agent,
    node,
    auth,
    authClaude,
    authAbonnement,
    identifiantsClaude,
    service,
    designer,
    lancerAvecDemande: (sujetId: string, demande: string) =>
      d.app.inject({
        method: 'POST',
        url: `/api/topics/${sujetId}/boucle`,
        headers,
        payload: { demande },
      }),
    commanderBoucle: (sujetId: string, commande: string) =>
      d.app.inject({ method: 'POST', url: `/api/topics/${sujetId}/boucle/${commande}`, headers }),
    repondreBoucle: (sujetId: string, reponse: unknown) =>
      d.app.inject({
        method: 'POST',
        url: `/api/topics/${sujetId}/boucle/reponse`,
        headers,
        payload: { reponse },
      }),
    lireBoucle: (sujetId: string) =>
      d.app.inject({
        method: 'GET',
        url: `/api/topics/${sujetId}/boucle`,
        headers,
      }),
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
    terminer,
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
