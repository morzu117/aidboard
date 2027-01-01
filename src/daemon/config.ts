import { PALETTE_AVATARS, type SurchargesAvatars } from '../shared/avatars.js';
import { FAMILLES_AVIS } from '../shared/avis-mesh-api.js';
import { dirname, isAbsolute, resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { normaliserGateway } from '../shared/meshes.js';
import { meshPaths } from './mesh/paths.js';
import { isIP } from 'node:net';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parse, parseDocument } from 'yaml';
import {
  DEFAULT_MAINTENANCE_MAX_PER_NIGHT,
  DEFAULT_MAINTENANCE_SPLIT_LINES,
  DEFAULT_DUPLICATE_DISTANCE,
} from '../shared/memory.js';
import type { AidPaths } from './paths.js';
import { empreinteSignataires } from './signataires.js';

export interface AidConfig {
  avatars: SurchargesAvatars;
  host: '127.0.0.1';
  port: number;
  editor: string[];
  hotesPrives: string[];
  env: { strip: string[] };
  terminal: { scrollback: number; logMaxBytes: number; logRetentionDays: number };
  memory: MemoryConfig;
  structural: StructuralConfig;
  mesh: MeshConfig;
  meshes: Record<string, ConfigMeshNomme>;
  github: {
    bin: string;
    depots: Record<string, ModeDepotCi>;
    signataires?: string;
    /** D77.6-bd : l'empreinte `SHA256:…` de la clé de `signataires`, lue au chargement. */
    empreinteCle?: string;
  };
  agents: AgentsConfig;
  artefacts: ArtefactsConfig;
  modeHost: ModeHostConfig;
}

/**
 * 77.6.1 (D77.6-e) : la source de la condition `ci` d'un dépôt GitHub `owner/repo`.
 * `gh` lit le rollup des checks ; `vps` lit le verdict publié dans `refs/aid-ci/<tête>`,
 * sous l'`id` du dépôt inscrit au VPS. Absent : `gh`.
 */
export interface ModeDepotCi {
  ci: 'gh' | 'vps';
  id?: string;
  /** 77.6.3a (D77.6-p, D77.6-u) : la garde de `main` en mode vps. Absente : `ruleset`. */
  garde?: GardeDepot;
}

/** Le ruleset de transition, ou la seule discipline d'AID jusqu'au jour dit, inclus. */
export type GardeDepot = 'ruleset' | { type: 'aid'; jusqu_au: string };

/** Fin de l'exception au piège du plan 77 (§7 du brief 77.6.3a) : `jusqu_au` ne la dépasse pas. */
const FIN_GARDE_AID = '2027-01-08';

/** Bascule progressive D63 : `stream` passe `claude`/`codex` par pilote structuré plutôt que PTY. */
export interface AgentsConfig {
  transport: 'pty' | 'stream';
  isolation: 'off' | 'bwrap';
}

/** Chantier 30 (D162) : le second port, réservé aux artefacts. `null` = port du daemon + 10. */
export interface ArtefactsConfig {
  port: number | null;
}

/**
 * Chantier 31 (D171, D172) : le mode host par le tailnet. Éteint par défaut. `port` : celui des
 * appareils, que Tailscale Serve est seul à atteindre ; `null` = port du daemon + 20. La clé `host`
 * reste l'adresse d'écoute, toujours 127.0.0.1 : le mode host n'y touche pas.
 */
export interface ModeHostConfig {
  relais: string | null;
  pda: boolean;
  code: boolean;
  push: boolean;
  actif: boolean;
  port: number | null;
}

export interface MemoryConfig {
  embeddings: { provider: 'off' | 'ollama'; model: string; url: string };
  // Facultatif pour les configurations injectées ; le job applique aussi le défaut de 0.15.
  maintenance: {
    enabled: boolean;
    model: string;
    window: string;
    duplicateDistance?: number;
    maxPerNight?: number;
    splitLines?: number;
    hotesPrives?: string[];
  };
  capture: { enabled: boolean; delayMinutes: number; maxPerDay: number };
  git: { push: boolean };
}

export interface StructuralConfig {
  engine: 'codegraph' | 'off';
  bin: string;
  timeoutMs: number;
  /** DO2 (chantier 08) encore ouverte : le champ existe, aucun adaptateur ne le lit encore */
  exclude: string[];
}

/** Mesh swarph (chantier 12, D39). `cell` vide = mesh désactivé, rien n'apparaît dans l'UI. Le token n'y figure jamais. */
export type ConfigMeshNomme = Omit<MeshConfig, 'bin' | 'tailscale'> & { home: string };

export interface MeshConfig {
  home?: string;
  avis?: { baseline?: string; familles: Record<string, string> };
  /** nom ou chemin du binaire swarph */
  bin: string;
  cell: string;
  /** D262 : vide = aucun proxy configuré ; jamais exposé par les routes. */
  proxySocket: string;
  /** D283 : sans proxySocket, ce réglage est sans effet. */
  proxyLectureSeule: boolean;
  /** D281 : fichier du monitor géré par le proxy ; vide = monitor CLI. Jamais exposé. */
  inboxLog: string;
  /** vide = `~/.config/swarph/cells/<cell>.yaml` */
  cellFile: string;
  /** `MESH_GATEWAY_URL` passé à swarph : une URL, pas un secret */
  gateway: string;
  /** vide = `~/swarph_state` */
  stateRoot: string;
  /** manage: true = `tailscale up`/`down` par A-I-D (D37 : défaut false, Tailscale sert aussi à autre chose) */
  tailscale: { manage: boolean; bin: string };
}

export const DEFAULT_TAILSCALE_BIN =
  process.platform === 'darwin'
    ? '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
    : 'tailscale';

export const DEFAULT_CONFIG: AidConfig = {
  avatars: {},
  meshes: {},
  github: { bin: '', depots: {} },
  agents: { transport: 'stream', isolation: 'off' },
  host: '127.0.0.1',
  port: 4870,
  editor: [],
  hotesPrives: [],
  env: { strip: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] },
  terminal: { scrollback: 5000, logMaxBytes: 50 * 1024 * 1024, logRetentionDays: 30 },
  memory: {
    embeddings: { provider: 'ollama', model: 'bge-m3', url: 'http://127.0.0.1:11434' },
    maintenance: {
      enabled: false,
      model: 'qwen3:8b',
      window: '02:00-06:00',
      duplicateDistance: DEFAULT_DUPLICATE_DISTANCE,
      maxPerNight: DEFAULT_MAINTENANCE_MAX_PER_NIGHT,
      splitLines: DEFAULT_MAINTENANCE_SPLIT_LINES,
    },
    capture: { enabled: false, delayMinutes: 5, maxPerDay: 30 },
    git: { push: false },
  },
  structural: { engine: 'codegraph', bin: 'codegraph', timeoutMs: 60_000, exclude: [] },
  mesh: {
    bin: 'swarph',
    cell: '',
    proxySocket: '',
    proxyLectureSeule: false,
    inboxLog: '',
    cellFile: '',
    gateway: '',
    stateRoot: '',
    tailscale: { manage: false, bin: DEFAULT_TAILSCALE_BIN },
  },
  artefacts: { port: null },
  modeHost: { actif: false, port: null, push: false, code: false, pda: false, relais: null },
};

DEFAULT_CONFIG.meshes.principal = configMeshNomme(DEFAULT_CONFIG.mesh);

export class ConfigError extends Error {}

type Raw = Record<string, unknown>;

function isRecord(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rejectUnknown(raw: Raw, known: string[], where: string): void {
  for (const key of Object.keys(raw)) {
    if (!known.includes(key))
      throw new ConfigError(`clé inconnue dans config.yaml : ${where}${key}`);
  }
}

// Même règle que `depotValide` (boucle/mergeur.ts) et que `ID_DEPOT_RE` (ci/configuration.ts).
const DEPOT_GITHUB_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const ID_DEPOT_CI_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const LONGUEUR_MAX_ID_DEPOT_CI = 32;

function lireDepotsCi(raw: unknown): Record<string, ModeDepotCi> {
  if (!isRecord(raw)) throw new ConfigError('config.yaml : github.depots doit être un objet');
  const depots: Record<string, ModeDepotCi> = {};
  for (const [cle, entree] of Object.entries(raw)) {
    const nom = `github.depots.${cle}`;
    if (!DEPOT_GITHUB_RE.test(cle))
      throw new ConfigError(`config.yaml : github.depots : dépôt invalide (owner/repo) : ${cle}`);
    // Le nom du dépôt sans suffixe .git, comme dans l'URL normalisée du worktree.
    if (/\.git$/i.test(cle))
      throw new ConfigError(`config.yaml : github.depots : dépôt sans suffixe .git : ${cle}`);
    // La recherche ignore la casse, comme GitHub : deux clés égales en minuscules sont ambiguës.
    if (Object.keys(depots).some((autre) => autre.toLowerCase() === cle.toLowerCase()))
      throw new ConfigError(`config.yaml : github.depots : dépôt en double (casse) : ${cle}`);
    if (!isRecord(entree)) throw new ConfigError(`config.yaml : ${nom} doit être un objet`);
    rejectUnknown(entree, ['ci', 'id', 'garde'], `${nom}.`);
    const { ci, id, garde } = entree;
    if (ci !== 'gh' && ci !== 'vps')
      throw new ConfigError(`config.yaml : ${nom}.ci vaut 'gh' ou 'vps'`);
    if (
      (ci === 'vps' || id !== undefined) &&
      (typeof id !== 'string' || id.length > LONGUEUR_MAX_ID_DEPOT_CI || !ID_DEPOT_CI_RE.test(id))
    )
      throw new ConfigError(
        `config.yaml : ${nom}.id est l'identifiant du dépôt inscrit au VPS (a-z, 0-9, tirets, 32 caractères au plus)`,
      );
    // D77.6-h : aidboard est jugé par les check runs, sans refs/aid-ci/ ; en vps il attendrait sans fin.
    if (ci === 'vps' && cle.split('/')[1]!.toLowerCase() === 'aidboard')
      throw new ConfigError(`config.yaml : ${nom} : aidboard reste en mode gh`);
    // D77.6-bc : l'id désigne le dépôt inscrit au VPS ; deux dépôts ne le partagent pas.
    if (id !== undefined && Object.values(depots).some((autre) => autre.id === id))
      throw new ConfigError(`config.yaml : github.depots : id en double : ${id as string}`);
    depots[cle] = id === undefined ? { ci } : { ci, id: id as string };
    if (garde !== undefined) depots[cle] = { ...depots[cle]!, garde: lireGarde(garde, ci, nom) };
  }
  return depots;
}

function lireGarde(garde: unknown, ci: 'gh' | 'vps', nom: string): GardeDepot {
  const erreur = new ConfigError(
    `config.yaml : ${nom}.garde vaut ruleset, ou { type: aid, jusqu_au: 'AAAA-MM-JJ' } au plus tard le ${FIN_GARDE_AID}, en mode vps seulement`,
  );
  if (ci !== 'vps') throw erreur;
  if (garde === 'ruleset') return garde;
  if (!isRecord(garde)) throw erreur;
  rejectUnknown(garde, ['type', 'jusqu_au'], `${nom}.garde.`);
  const { type, jusqu_au } = garde;
  const jour = typeof jusqu_au === 'string' ? Date.parse(`${jusqu_au}T00:00:00Z`) : NaN;
  if (
    type !== 'aid' ||
    typeof jusqu_au !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(jusqu_au) ||
    Number.isNaN(jour) ||
    new Date(jour).toISOString().slice(0, 10) !== jusqu_au ||
    jusqu_au > FIN_GARDE_AID
  )
    throw erreur;
  return { type, jusqu_au };
}

/**
 * D77.6-q : le fichier `allowedSigners` est lu au chargement ; une seule clé ed25519.
 * D77.6-bd : son empreinte est rendue avec le chemin, et figée jusqu'au redémarrage.
 */
function lireSignataires(raw: unknown): { signataires: string; empreinteCle: string } {
  const erreur = new ConfigError(
    'config.yaml : github.signataires est le chemin absolu d\'un fichier allowedSigners à une seule entrée `<principal> namespaces="git" ssh-ed25519 <clé>`',
  );
  if (typeof raw !== 'string' || !isAbsolute(raw)) throw erreur;
  let texte: string;
  try {
    texte = readFileSync(raw, 'utf8');
  } catch {
    throw erreur;
  }
  const empreinteCle = empreinteSignataires(texte);
  if (!empreinteCle) throw erreur;
  return { signataires: raw, empreinteCle };
}

function positiveInt(v: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    throw new ConfigError(`config.yaml : ${name} doit être un entier entre 1 et ${max}`);
  }
  return v;
}

function stringList(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new ConfigError(`config.yaml : ${name} doit être une liste de chaînes`);
  }
  return v as string[];
}

export function parseConfig(text: string, avertir?: (message: string) => void): AidConfig {
  const doc: unknown = text.trim() === '' ? {} : parse(text);
  if (doc === null || doc === undefined) return structuredClone(DEFAULT_CONFIG);
  if (!isRecord(doc)) throw new ConfigError('config.yaml : un objet est attendu à la racine');
  rejectUnknown(
    doc,
    [
      'avatars',
      'host',
      'port',
      'editor',
      'hotesPrives',
      'env',
      'terminal',
      'memory',
      'structural',
      'mesh',
      'meshes',
      'swairm',
      'github',
      'agents',
      'artefacts',
      'modeHost',
    ],
    '',
  );

  const cfg = structuredClone(DEFAULT_CONFIG);
  if (doc.hotesPrives !== undefined) cfg.hotesPrives = stringList(doc.hotesPrives, 'hotesPrives');
  if (doc.avatars !== undefined) cfg.avatars = parseAvatars(doc.avatars);
  if (doc.host !== undefined && doc.host !== '127.0.0.1') {
    throw new ConfigError("A-I-D n'écoute que sur 127.0.0.1 : `host` ne peut pas changer");
  }
  if (doc.port !== undefined) cfg.port = positiveInt(doc.port, 'port', 65535);
  if (doc.editor !== undefined) cfg.editor = stringList(doc.editor, 'editor');
  if (doc.env !== undefined) {
    if (!isRecord(doc.env)) throw new ConfigError('config.yaml : env doit être un objet');
    rejectUnknown(doc.env, ['strip'], 'env.');
    if (doc.env.strip !== undefined) cfg.env.strip = stringList(doc.env.strip, 'env.strip');
  }
  if (doc.terminal !== undefined) {
    if (!isRecord(doc.terminal)) throw new ConfigError('config.yaml : terminal doit être un objet');
    rejectUnknown(doc.terminal, ['scrollback', 'logMaxBytes', 'logRetentionDays'], 'terminal.');
    if (doc.terminal.scrollback !== undefined) {
      cfg.terminal.scrollback = positiveInt(doc.terminal.scrollback, 'terminal.scrollback');
    }
    if (doc.terminal.logRetentionDays !== undefined) {
      cfg.terminal.logRetentionDays = positiveInt(
        doc.terminal.logRetentionDays,
        'terminal.logRetentionDays',
      );
    }
    if (doc.terminal.logMaxBytes !== undefined) {
      cfg.terminal.logMaxBytes = positiveInt(doc.terminal.logMaxBytes, 'terminal.logMaxBytes');
    }
  }
  if (doc.memory !== undefined) parseMemory(doc.memory, cfg.memory);
  if (doc.structural !== undefined) parseStructural(doc.structural, cfg.structural);
  if (doc.mesh !== undefined) parseMesh(doc.mesh, cfg.mesh);
  lireMeshes(doc, cfg);
  if (doc.github !== undefined) {
    if (!isRecord(doc.github)) throw new ConfigError('config.yaml : github doit être un objet');
    rejectUnknown(doc.github, ['bin', 'depots', 'signataires'], 'github.');
    if (doc.github.bin !== undefined) cfg.github.bin = strOrEmpty(doc.github.bin, 'github.bin');
    if (doc.github.depots !== undefined) cfg.github.depots = lireDepotsCi(doc.github.depots);
    // Après github.depots : une erreur de dépôt reste nommée comme telle.
    if (doc.github.signataires !== undefined)
      Object.assign(cfg.github, lireSignataires(doc.github.signataires));
    if (
      cfg.github.signataires === undefined &&
      Object.values(cfg.github.depots).some(({ ci }) => ci === 'vps')
    )
      throw new ConfigError(
        "config.yaml : github.signataires est exigé dès qu'un dépôt de github.depots est en mode vps",
      );
  }
  if (Object.hasOwn(doc, 'swairm')) avertir?.('Section swairm ignorée dans config.yaml');
  if (doc.agents !== undefined) parseAgents(doc.agents, cfg.agents);
  if (doc.artefacts !== undefined) {
    if (!isRecord(doc.artefacts))
      throw new ConfigError('config.yaml : artefacts doit être un objet');
    rejectUnknown(doc.artefacts, ['port'], 'artefacts.');
    if (doc.artefacts.port !== undefined) {
      cfg.artefacts.port = positiveInt(doc.artefacts.port, 'artefacts.port', 65535);
    }
  }
  if (doc.modeHost !== undefined) {
    if (!isRecord(doc.modeHost)) throw new ConfigError('config.yaml : modeHost doit être un objet');
    rejectUnknown(doc.modeHost, ['actif', 'port', 'push', 'code', 'pda', 'relais'], 'modeHost.');
    if (doc.modeHost.relais !== undefined) cfg.modeHost.relais = validerRelais(doc.modeHost.relais);
    if (doc.modeHost.pda !== undefined) cfg.modeHost.pda = bool(doc.modeHost.pda, 'modeHost.pda');
    if (doc.modeHost.code !== undefined)
      cfg.modeHost.code = bool(doc.modeHost.code, 'modeHost.code');
    if (doc.modeHost.push !== undefined)
      cfg.modeHost.push = bool(doc.modeHost.push, 'modeHost.push');
    if (doc.modeHost.actif !== undefined) {
      cfg.modeHost.actif = bool(doc.modeHost.actif, 'modeHost.actif');
    }
    if (doc.modeHost.port !== undefined) {
      cfg.modeHost.port = positiveInt(doc.modeHost.port, 'modeHost.port', 65535);
    }
  }
  verifierPortAppareils(cfg);
  return cfg;
}

/** Le pont de redémarrage de l'app Tauri (`app/src-tauri/src/daemon_bridge.rs`). */
export const PORT_PONT_TAURI = 4871;

/** D171 : le port des appareils n'est ni celui du daemon, ni le pont Tauri, ni celui des artefacts. */
function verifierPortAppareils(cfg: AidConfig): void {
  const port = portAppareils(cfg);
  if (port === 0) return;
  const interdits: Array<[number, string]> = [
    [cfg.port, 'le port du daemon'],
    [PORT_PONT_TAURI, 'le pont de l’app'],
    [portArtefacts(cfg), 'le port des artefacts'],
  ];
  for (const [p, nom] of interdits) {
    if (port === p) {
      throw new ConfigError(`config.yaml : modeHost.port (${port}) ne peut pas être ${nom}`);
    }
  }
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || v === '')
    throw new ConfigError(`config.yaml : ${name} doit être une chaîne`);
  return v;
}

function bool(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean')
    throw new ConfigError(`config.yaml : ${name} doit être true ou false`);
  return v;
}

function parseMemory(raw: unknown, cfg: MemoryConfig): void {
  if (!isRecord(raw)) throw new ConfigError('config.yaml : memory doit être un objet');
  rejectUnknown(raw, ['embeddings', 'maintenance', 'capture', 'git'], 'memory.');
  const e = raw.embeddings;
  if (e !== undefined) {
    if (!isRecord(e)) throw new ConfigError('config.yaml : memory.embeddings doit être un objet');
    rejectUnknown(e, ['provider', 'model', 'url'], 'memory.embeddings.');
    if (e.provider !== undefined) {
      if (e.provider !== 'off' && e.provider !== 'ollama') {
        throw new ConfigError("config.yaml : memory.embeddings.provider vaut 'off' ou 'ollama'");
      }
      cfg.embeddings.provider = e.provider;
    }
    if (e.model !== undefined) cfg.embeddings.model = str(e.model, 'memory.embeddings.model');
    if (e.url !== undefined) cfg.embeddings.url = str(e.url, 'memory.embeddings.url');
  }
  const m = raw.maintenance;
  if (m !== undefined) {
    if (!isRecord(m)) throw new ConfigError('config.yaml : memory.maintenance doit être un objet');
    rejectUnknown(
      m,
      [
        'enabled',
        'model',
        'window',
        'duplicateDistance',
        'maxPerNight',
        'splitLines',
        'hotesPrives',
      ],
      'memory.maintenance.',
    );
    // Les deux limites sont des entiers strictement positifs, comme les autres limites de config.
    for (const key of ['maxPerNight', 'splitLines'] as const) {
      if (m[key] !== undefined)
        cfg.maintenance[key] = positiveInt(m[key], `memory.maintenance.${key}`);
    }
    if (m.hotesPrives !== undefined) {
      cfg.maintenance.hotesPrives = stringList(m.hotesPrives, 'memory.maintenance.hotesPrives');
    }
    if (m.duplicateDistance !== undefined) {
      const distance = m.duplicateDistance;
      if (
        typeof distance !== 'number' ||
        !Number.isFinite(distance) ||
        distance <= 0 ||
        distance > 2
      )
        throw new ConfigError(
          'config.yaml : memory.maintenance.duplicateDistance doit être dans ]0, 2]',
        );
      cfg.maintenance.duplicateDistance = distance;
    }
    if (m.enabled !== undefined)
      cfg.maintenance.enabled = bool(m.enabled, 'memory.maintenance.enabled');
    if (m.model !== undefined) cfg.maintenance.model = str(m.model, 'memory.maintenance.model');
    if (m.window !== undefined) {
      const w = str(m.window, 'memory.maintenance.window');
      if (!/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(w)) {
        throw new ConfigError('config.yaml : memory.maintenance.window attend "HH:MM-HH:MM"');
      }
      cfg.maintenance.window = w;
    }
  }
  const c = raw.capture;
  if (c !== undefined) {
    if (!isRecord(c)) throw new ConfigError('config.yaml : memory.capture doit être un objet');
    rejectUnknown(c, ['enabled', 'delayMinutes', 'maxPerDay'], 'memory.capture.');
    if (c.enabled !== undefined) cfg.capture.enabled = bool(c.enabled, 'memory.capture.enabled');
    for (const key of ['delayMinutes', 'maxPerDay'] as const) {
      if (c[key] !== undefined) cfg.capture[key] = positiveInt(c[key], `memory.capture.${key}`);
    }
  }
  const g = raw.git;
  if (g !== undefined) {
    if (!isRecord(g)) throw new ConfigError('config.yaml : memory.git doit être un objet');
    rejectUnknown(g, ['push'], 'memory.git.');
    if (g.push !== undefined) cfg.git.push = bool(g.push, 'memory.git.push');
  }
}

function parseStructural(raw: unknown, cfg: StructuralConfig): void {
  if (!isRecord(raw)) throw new ConfigError('config.yaml : structural doit être un objet');
  rejectUnknown(raw, ['engine', 'bin', 'timeoutMs', 'exclude'], 'structural.');
  if (raw.engine !== undefined) {
    if (raw.engine !== 'codegraph' && raw.engine !== 'off') {
      throw new ConfigError(
        'config.yaml : structural.engine — moteur inconnu (disponibles : codegraph, off)',
      );
    }
    cfg.engine = raw.engine;
  }
  if (raw.bin !== undefined) cfg.bin = str(raw.bin, 'structural.bin');
  if (raw.timeoutMs !== undefined) {
    cfg.timeoutMs = positiveInt(raw.timeoutMs, 'structural.timeoutMs');
  }
  if (raw.exclude !== undefined) cfg.exclude = stringList(raw.exclude, 'structural.exclude');
}

// `cell`, `cellFile` et `stateRoot` acceptent la chaîne vide (= désactivé ou dérivé) ; les autres chaînes non.
function strOrEmpty(v: unknown, name: string): string {
  if (typeof v !== 'string') throw new ConfigError(`config.yaml : ${name} doit être une chaîne`);
  return v;
}

function parseMesh(raw: unknown, cfg: MeshConfig): void {
  if (!isRecord(raw)) throw new ConfigError('config.yaml : mesh doit être un objet');
  rejectUnknown(
    raw,
    [
      'bin',
      'cell',
      'home',
      'cellFile',
      'gateway',
      'stateRoot',
      'tailscale',
      'proxySocket',
      'inboxLog',
      'proxyLectureSeule',
      'avis',
    ],
    'mesh.',
  );
  if (raw.home !== undefined) cfg.home = resolve(str(raw.home, 'mesh.home'));
  if (raw.avis !== undefined) {
    if (!isRecord(raw.avis)) throw new ConfigError('config.yaml : mesh.avis doit être un objet');
    rejectUnknown(raw.avis, ['baseline', 'familles'], 'mesh.avis.');
    const avis: NonNullable<MeshConfig['avis']> = { familles: {} };
    if (raw.avis.baseline !== undefined)
      avis.baseline = str(raw.avis.baseline, 'mesh.avis.baseline');
    if (raw.avis.familles !== undefined) {
      if (!isRecord(raw.avis.familles))
        throw new ConfigError('config.yaml : mesh.avis.familles doit être une table');
      for (const [cell, famille] of Object.entries(raw.avis.familles)) {
        if (
          !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(cell) ||
          typeof famille !== 'string' ||
          !FAMILLES_AVIS.includes(famille.toLowerCase() as (typeof FAMILLES_AVIS)[number])
        )
          throw new ConfigError(`config.yaml : famille invalide pour ${cell}`);
        Object.defineProperty(avis.familles, cell, {
          value: famille.toLowerCase(),
          enumerable: true,
        });
      }
    }
    cfg.avis = avis;
  }
  if (raw.proxyLectureSeule !== undefined)
    cfg.proxyLectureSeule = bool(raw.proxyLectureSeule, 'mesh.proxyLectureSeule');
  if (raw.proxySocket !== undefined)
    cfg.proxySocket = strOrEmpty(raw.proxySocket, 'mesh.proxySocket');
  if (raw.inboxLog !== undefined) cfg.inboxLog = strOrEmpty(raw.inboxLog, 'mesh.inboxLog');
  if (cfg.inboxLog && !isAbsolute(cfg.inboxLog)) {
    throw new ConfigError('config.yaml : mesh.inboxLog doit être un chemin absolu');
  }
  if (cfg.proxySocket && !cfg.inboxLog) {
    throw new ConfigError(
      'config.yaml : mesh.inboxLog est requis quand mesh.proxySocket est réglé (le monitor appartient au proxy).',
    );
  }
  if (raw.bin !== undefined) cfg.bin = str(raw.bin, 'mesh.bin');
  if (raw.cell !== undefined) {
    cfg.cell = strOrEmpty(raw.cell, 'mesh.cell');
    if (!/^[A-Za-z0-9._-]*$/.test(cfg.cell)) {
      throw new ConfigError(
        'config.yaml : mesh.cell — lettres, chiffres, point, tiret et souligné seulement',
      );
    }
  }
  if (raw.cellFile !== undefined) cfg.cellFile = strOrEmpty(raw.cellFile, 'mesh.cellFile');
  if (raw.gateway !== undefined) {
    cfg.gateway = strOrEmpty(raw.gateway, 'mesh.gateway');
    if (cfg.gateway !== '') {
      try {
        normaliserGateway(cfg.gateway);
      } catch (e) {
        throw new ConfigError(`config.yaml : mesh.gateway : ${(e as Error).message}`);
      }
    }
  }
  if (raw.stateRoot !== undefined) cfg.stateRoot = strOrEmpty(raw.stateRoot, 'mesh.stateRoot');
  const t = raw.tailscale;
  if (t !== undefined) {
    if (!isRecord(t)) throw new ConfigError('config.yaml : mesh.tailscale doit être un objet');
    rejectUnknown(t, ['manage', 'bin'], 'mesh.tailscale.');
    if (t.manage !== undefined) cfg.tailscale.manage = bool(t.manage, 'mesh.tailscale.manage');
    if (t.bin !== undefined) cfg.tailscale.bin = str(t.bin, 'mesh.tailscale.bin');
  }
}

function configMeshNomme(cfg: MeshConfig): ConfigMeshNomme {
  const mesh = { ...cfg };
  delete (mesh as Partial<MeshConfig>).bin;
  delete (mesh as Partial<MeshConfig>).tailscale;
  return { ...mesh, home: cfg.home ?? process.env.HOME ?? homedir() };
}

function lireMeshes(doc: Raw, cfg: AidConfig): void {
  if (doc.meshes === undefined) {
    cfg.meshes = { principal: configMeshNomme(cfg.mesh) };
    return;
  }
  if (!isRecord(doc.meshes)) throw new ConfigError('config.yaml : meshes doit être une table');
  if (isRecord(doc.mesh) && Object.keys(doc.mesh).some((k) => !['bin', 'tailscale'].includes(k)))
    throw new ConfigError(
      'config.yaml : mesh et meshes : les deux formes ne peuvent pas coexister',
    );
  cfg.meshes = {};
  const couples = new Map<string, string>();
  const fichiers = new Map<string, string>();
  for (const [nom, raw] of Object.entries(doc.meshes)) {
    if (!nomMeshValide(nom)) throw new ConfigError(`config.yaml : nom de mesh invalide : ${nom}`);
    if (!isRecord(raw)) throw new ConfigError(`config.yaml : meshes.${nom} doit être un objet`);
    rejectUnknown(
      raw,
      [
        'cell',
        'gateway',
        'home',
        'proxySocket',
        'proxyLectureSeule',
        'inboxLog',
        'cellFile',
        'stateRoot',
        'avis',
      ],
      `meshes.${nom}.`,
    );
    const mesh = structuredClone(DEFAULT_CONFIG.mesh);
    parseMesh(raw, mesh);
    const config = configMeshNomme(mesh);
    cfg.meshes[nom] = config;
    if (!config.cell) continue;
    const couple = JSON.stringify([
      config.cell,
      config.gateway ? normaliserGateway(config.gateway) : '',
    ]);
    const autre = couples.get(couple);
    if (autre)
      throw new ConfigError(`config.yaml : meshes ${autre} et ${nom} : même couple cell/gateway`);
    couples.set(couple, nom);
    const chemins = meshPaths(config, config.home);
    for (const [type, chemin] of Object.entries({
      'fichier de jeton': chemins.tokenFile,
      'fichier de cell': chemins.cellFile,
      'dossier d’état': join(chemins.stateRoot, config.cell),
      'inbox.log': chemins.inboxLog,
    })) {
      const absolu = resolve(chemin);
      const precedent = fichiers.get(absolu);
      if (precedent && precedent !== nom)
        throw new ConfigError(`config.yaml : meshes ${precedent} et ${nom} : même ${type}`);
      fichiers.set(absolu, nom);
    }
  }
  // Compatibilité 46.1 : les services existants continuent à servir uniquement principal.
  if (cfg.meshes.principal) Object.assign(cfg.mesh, cfg.meshes.principal);
}

function parseAgents(raw: unknown, cfg: AgentsConfig): void {
  if (!isRecord(raw)) throw new ConfigError('config.yaml : agents doit être un objet');
  rejectUnknown(raw, ['transport', 'isolation'], 'agents.');
  if (raw.transport !== undefined) {
    if (raw.transport !== 'pty' && raw.transport !== 'stream') {
      throw new ConfigError("config.yaml : agents.transport vaut 'pty' ou 'stream'");
    }
    cfg.transport = raw.transport;
  }
  if (raw.isolation !== undefined) {
    if (raw.isolation !== 'off' && raw.isolation !== 'bwrap') {
      throw new ConfigError("config.yaml : agents.isolation vaut 'off' ou 'bwrap'");
    }
    cfg.isolation = raw.isolation;
  }
}

/** D337 : remplacer la cible seulement après une écriture complète et synchronisée. */
export function ecrireConfig(p: AidPaths, texte: string): void {
  let cible = p.config;
  let mode = 0o600;
  let present = false;
  try {
    lstatSync(cible);
    present = true;
  } catch (erreur) {
    if ((erreur as NodeJS.ErrnoException).code !== 'ENOENT') throw erreur;
  }
  if (present) {
    try {
      cible = realpathSync(cible);
    } catch (erreur) {
      if ((erreur as NodeJS.ErrnoException).code === 'ENOENT')
        throw new ConfigError("config.yaml : lien cassé, rien n'est écrit");
      throw erreur;
    }
    mode = statSync(cible).mode & 0o7777;
  }
  const dossier = dirname(cible);
  const temporaire = join(dossier, `.config.yaml.${randomUUID()}.tmp`);
  let fichier: number | undefined;
  let cree = false;
  let renomme = false;
  try {
    fichier = openSync(temporaire, 'wx', mode);
    cree = true;
    // La création applique le umask ; rétablir exactement les droits demandés.
    fchmodSync(fichier, mode);
    writeFileSync(fichier, texte, 'utf8');
    fsyncSync(fichier);
    closeSync(fichier);
    fichier = undefined;
    renameSync(temporaire, cible);
    renomme = true;
  } finally {
    try {
      if (fichier !== undefined) closeSync(fichier);
    } catch {
      // Le nettoyage ne doit pas masquer l'erreur d'origine.
    }
    try {
      if (cree && !renomme) unlinkSync(temporaire);
    } catch {
      // Même garantie si la suppression du temporaire échoue.
    }
  }
  // Certains systèmes ne permettent pas la synchronisation d'un dossier.
  let repertoire: number | undefined;
  try {
    repertoire = openSync(dossier, 'r');
    fsyncSync(repertoire);
  } catch {
    // Au mieux, notamment sous Windows.
  } finally {
    if (repertoire !== undefined) {
      try {
        closeSync(repertoire);
      } catch {
        // Le remplacement a déjà réussi.
      }
    }
  }
}

/**
 * Chantier 31 (D172) : l'interrupteur du mode host écrit `modeHost.actif` dans config.yaml, en
 * gardant le reste du fichier, commentaires compris. Le résultat est relu par `parseConfig`
 * avant d'être écrit : un fichier qui ne passerait plus n'est jamais posé.
 */
export function ecrireModeHostActif(p: AidPaths, actif: boolean): void {
  const doc = parseDocument(existsSync(p.config) ? readFileSync(p.config, 'utf8') : '');
  if (doc.errors.length > 0) throw new ConfigError("config.yaml illisible : rien n'est écrit");
  try {
    doc.setIn(['modeHost', 'actif'], actif);
  } catch {
    throw new ConfigError('config.yaml : modeHost doit être un objet');
  }
  const texte = doc.toString();
  parseConfig(texte);
  ecrireConfig(p, texte);
}

export function ecrireModeHostPush(p: AidPaths, actif: boolean): void {
  const doc = parseDocument(existsSync(p.config) ? readFileSync(p.config, 'utf8') : '');
  if (doc.errors.length > 0) throw new ConfigError("config.yaml illisible : rien n'est écrit");
  try {
    doc.setIn(['modeHost', 'push'], actif);
  } catch {
    throw new ConfigError('config.yaml : modeHost doit être un objet');
  }
  const texte = doc.toString();
  parseConfig(texte);
  ecrireConfig(p, texte);
}

export function ecrireModeHostCode(p: AidPaths, actif: boolean): void {
  const doc = parseDocument(existsSync(p.config) ? readFileSync(p.config, 'utf8') : '');
  if (doc.errors.length > 0) throw new ConfigError("config.yaml illisible : rien n'est écrit");
  try {
    doc.setIn(['modeHost', 'code'], actif);
  } catch {
    throw new ConfigError('config.yaml : modeHost doit être un objet');
  }
  const texte = doc.toString();
  parseConfig(texte);
  ecrireConfig(p, texte);
}

export function loadConfig(p: AidPaths, avertir?: (message: string) => void): AidConfig {
  if (!existsSync(p.config)) return structuredClone(DEFAULT_CONFIG);
  return parseConfig(readFileSync(p.config, 'utf8'), avertir);
}

const DEFAULT_FILE = `# Configuration d'A-I-D. Tout est facultatif : ce sont les valeurs par défaut.
# port: 4870
# editor: []              # vide = détection (code, open, xdg-open) ; "{path}" est remplacé
# hotesPrives: []         # noms ou suffixes DNS privés supplémentaires, sans point initial
# env:
#   strip:                # retirées de l'environnement des agents
#     - ANTHROPIC_API_KEY
#     - ANTHROPIC_AUTH_TOKEN
# terminal:
#   scrollback: 5000
#   logMaxBytes: 52428800
#   logRetentionDays: 30     # les journaux plus vieux sont supprimés au démarrage
# memory:
#   embeddings:
#     provider: ollama       # off = recherche FTS5 seule ; ollama = vecteurs si le modèle répond
#     model: bge-m3          # ollama pull bge-m3
#     url: http://127.0.0.1:11434
#   maintenance:
#     enabled: false         # propositions (tags, doublons, découpage) par un modèle local, jamais appliquées sans clic
#     model: qwen3:8b
#     window: "02:00-06:00"
#     duplicateDistance: ${DEFAULT_DUPLICATE_DISTANCE} # distance cosinus maximale des candidats doublons (]0, 2])
#     maxPerNight: 20        # jobs créés depuis le début de la fenêtre courante
#     splitLines: 40         # découpage au-delà de ce nombre de lignes non vides
#     hotesPrives: []       # hôtes dont la présence bloque l'envoi d'un récit au modèle
#   capture:
#     enabled: false         # extraction de faits après un handoff ou une review
#     delayMinutes: 5        # délai après la dernière écriture
#     maxPerDay: 30          # jobs créés depuis minuit, heure locale
#   git:
#     push: false            # true : git push de ~/.aid/memory après chaque commit, si un remote origin existe
# structural:
#   engine: codegraph      # off = aucune lecture structurelle, les sujets restent "disabled"
#   bin: codegraph         # chemin ou nom du binaire codegraph
#   timeoutMs: 60000
#   exclude: []            # dossiers à exclure des résultats (dist, …) — ex. ["dist"]
# mesh:                    # mesh swarph (chantier 12) ; cell vide = désactivé
#   bin: swarph
#   cell: ""               # ex. cell-aid — sa propre identité, jamais celle d'une autre machine
#   cellFile: ""           # vide = ~/.config/swarph/cells/<cell>.yaml
#   gateway: ""            # ex. http://gateway.example.ts.net:8788 (MESH_GATEWAY_URL, pas un secret)
#   stateRoot: ""          # vide = ~/swarph_state
#   tailscale:
#     manage: false        # true : A-I-D lance tailscale up/down à la connexion ; false : il le lit seulement
#     bin: /Applications/Tailscale.app/Contents/MacOS/Tailscale   # tailscale sous Linux
# github:
#   bin: ""                # vide = gh dans le PATH ; sinon chemin du binaire GitHub CLI
#   depots: {}             # mode de lecture de la condition ci, par dépôt ; absent = gh
#     # owner/repo: { ci: vps, id: mon-depot }   # id = le dépôt inscrit au VPS
#     # Choix de lecture local à cette machine, pas une politique du dépôt : deux machines
#     # peuvent diverger sans danger, c'est le VPS qui décide du merge. aidboard reste en gh.
# agents:
#   transport: stream      # stream = claude/codex par pilote structuré (D63, défaut) ; pty = terminal
#   isolation: off         # off = désactivée (défaut) ; bwrap = isolation bubblewrap sous Linux
# modeHost:                # chantier 31 : le cockpit sur ton tailnet, jamais sur internet
#   actif: false           # s'active depuis Machines, sur le Mac seulement
#   port: 4890             # vide = port + 20 ; Tailscale Serve y envoie les appareils
`;

export function writeDefaultConfigIfAbsent(p: AidPaths): void {
  if (!existsSync(p.config)) ecrireConfig(p, DEFAULT_FILE);
}

/** Chantier 30 (D162) : le port des artefacts ; un daemon sur un port libre (0, tests) donne 0. */
export function portArtefacts(config: AidConfig): number {
  if (config.artefacts.port !== null) return config.artefacts.port;
  return config.port === 0 ? 0 : config.port + 10;
}

/** Chantier 31 (D171) : le port des appareils ; un daemon sur un port libre (0, tests) donne 0. */
export function portAppareils(config: AidConfig): number {
  if (config.modeHost.port !== null) return config.modeHost.port;
  return config.port === 0 ? 0 : config.port + 20;
}

export function ecrireModeHostPda(p: AidPaths, actif: boolean, relais?: string | null): void {
  const doc = parseDocument(existsSync(p.config) ? readFileSync(p.config, 'utf8') : '');
  if (doc.errors.length > 0) throw new ConfigError("config.yaml illisible : rien n'est écrit");
  try {
    doc.setIn(['modeHost', 'pda'], actif);
    if (relais !== undefined) doc.setIn(['modeHost', 'relais'], validerRelais(relais));
  } catch {
    throw new ConfigError('config.yaml : modeHost doit être un objet');
  }
  const texte = doc.toString();
  parseConfig(texte);
  ecrireConfig(p, texte);
}

/** L'unique destination de sortie PDA, validée aussi avant toute écriture. */
export function validerRelais(valeur: unknown): string | null {
  if (valeur === null) return null;
  try {
    if (typeof valeur !== 'string' || valeur.trim() !== valeur) throw new Error();
    const url = new URL(valeur);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      (url.port !== '' && url.port !== '443') ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      valeur.includes('?') ||
      valeur.includes('#') ||
      url.hostname.endsWith('.') ||
      isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0 ||
      !/^https:\/\/[^\s/@?#\\]+\/?$/i.test(valeur)
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new ConfigError(
      'modeHost.relais : origine HTTPS (port 443), sans chemin, IP ni identifiants requise',
    );
  }
}

function parseAvatars(raw: unknown): SurchargesAvatars {
  if (!isRecord(raw)) throw new ConfigError('config.yaml : avatars doit être une table');
  if (Object.keys(raw).length > 200)
    throw new ConfigError('config.yaml : avatars accepte au plus 200 entrées');
  const avatars: SurchargesAvatars = {};
  for (const [nom, valeur] of Object.entries(raw)) {
    if (!/^[^\s\p{Cc}]{1,64}$/u.test(nom))
      throw new ConfigError(
        'config.yaml : avatars : clé invalide (1 à 64 caractères sans espace ni contrôle)',
      );
    if (!isRecord(valeur)) throw new ConfigError(`config.yaml : avatars.${nom} doit être un objet`);
    rejectUnknown(valeur, ['initiales', 'couleur'], `avatars.${nom}.`);
    const avatar: SurchargesAvatars[string] = {};
    if (valeur.initiales !== undefined) {
      if (typeof valeur.initiales !== 'string' || !/^[\p{L}\p{N}]{1,2}$/u.test(valeur.initiales))
        throw new ConfigError(
          `config.yaml : avatars.${nom}.initiales attend une ou deux lettres ou chiffres`,
        );
      avatar.initiales = valeur.initiales;
    }
    if (valeur.couleur !== undefined) {
      const couleur = PALETTE_AVATARS.find((couleur) => couleur.id === valeur.couleur);
      if (!couleur)
        throw new ConfigError(
          `config.yaml : avatars.${nom}.couleur doit être un identifiant de la palette`,
        );
      avatar.couleur = couleur.id;
    }
    Object.defineProperty(avatars, nom, {
      value: avatar,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return avatars;
}

/** Forme du nom local de mesh (D311). */
export function nomMeshValide(nom: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(nom);
}
