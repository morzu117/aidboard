import { limitesBoucle } from '../../shared/limites-boucle.js';
import { lireVersionCommande as run } from '../../shared/version-commande.js';
import {
  swarphAtLeast,
  SWARPH_BOARD_MIN,
  SWARPH_REJOINDRE_MIN,
} from '../../shared/swarph-version.js';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { onPath } from '../../daemon/actions/editor.js';
import { wslWarnings, readProcVersion } from '../../daemon/routes/workspaces.js';
import { loadConfig } from '../../daemon/config.js';
import { portArtefacts } from '../../daemon/config.js';
import { etatModeHost } from '../../daemon/routes/host.js';
import type { EtatModeHost, EtatModeHostDaemon } from '../../shared/host.js';
import type { EtatArtefacts } from '../../shared/artefacts.js';
import { meshPaths } from '../../daemon/mesh/paths.js';
import { tailscaleState } from '../../daemon/mesh/tailscale.js';
import { resolveOnPath } from '../../daemon/pty/spawn.js';
import type { MemoryHealth } from '../../daemon/memory/service.js';
import type { AidPaths } from '../../daemon/paths.js';
import type { IndexStatus } from '../../shared/structural.js';
import { isWsl } from '../browser.js';
import { hooksStatus } from '../../daemon/hooks/claudeSettings.js';
import { daemonFetch, runningDaemon } from '../daemonInfo.js';
import { readVersion } from '../version.js';
import { currentServer, installMode } from '../../daemon/install.js';
import type {
  Environnement,
  InstallMode,
  MachineLocale,
  MeshTailscale,
} from '../../shared/model.js';
import { racineDepot } from '../../acceptation/verifier.js';
import { lireChemins, lireLanceurs, lireManifesteAcceptation } from './acceptation.js';

export type Level = 'ok' | 'warn' | 'ko';
export interface Check {
  level: Level;
  label: string;
  detail?: string;
}

/** Ce que `aid doctor` regarde du mesh (12.2) : l'existence des fichiers, jamais le contenu du token. */
export interface MeshProbe {
  cell: string;
  bin: string;
  cellFile: string;
  cellFileReadable: boolean;
  tokenExists: boolean;
  gateway: string;
  tailscale: MeshTailscale;
}

/** Ce que `aid doctor` regarde de Swairm (14.5, D49) : le binaire résolu et sa version, jamais un lancement de `cell`. */
export interface SwairmProbe {
  bin: string;
  resolved: string | null; // chemin absolu exécutable, null = introuvable
  version: string | null; // première ligne de `--version`, null = illisible
}

export interface Probes {
  nodeVersion: string;
  platform: NodeJS.Platform;
  procVersion: string | null;
  cheminsWsl?(): Promise<{ home: string; depots: string[] }>;
  has(bin: string): boolean;
  version(bin: string, args: string[]): Promise<string | null>;
  loadPty(): Promise<string | null>; // null = chargé, sinon le message d'erreur
  loadSqlite(): Promise<string | null>;
  homeMode(): number | null; // null = ~/.aid absent
  port(): Promise<{ port: number; state: 'aid' | 'libre' | 'occupe' }>;
  bwrapVersion?(): Promise<string | undefined>;
  /** chantier 30 (D162) : le second port, celui des artefacts ; `aid` = ouvert par le daemon */
  artefactsPort(): Promise<{ port: number; state: 'aid' | 'libre' | 'occupe'; raison?: string }>;
  environnement?(): Promise<Environnement | null>;
  claudeHooks(): boolean; // les hooks d'A-I-D sont-ils dans la configuration de Claude Code ?
  memoryHealth(): Promise<MemoryHealth | null>; // null = daemon arrêté ou injoignable
  mcpRegistration(): boolean; // true si `aid-memory` (06.5) est encore enregistré dans ~/.claude.json (DS10)
  structural(): Promise<IndexStatus | null>; // état du premier workspace ; null = daemon arrêté, aucun workspace, ou index indisponible
  install(): { mode: InstallMode; version: string | null }; // 13.2 : comment cette CLI est installée ; version = celle de ~/.aid/server/current (mode release)
  mesh(): Promise<MeshProbe | null>; // 12.2 : null = mesh désactivé (`mesh.cell` vide)
  swairm(): Promise<SwairmProbe | null>; // 14.5 : null = cell Swairm désactivée (`swairm.bin` vide)
  /** chantier 31 (D182) : null = mode host éteint (`modeHost.actif` vaut false) */
  modeHost(): Promise<
    (EtatModeHost & Partial<Pick<EtatModeHostDaemon, 'disponible' | 'raison'>>) | null
  >;
}

export function nodeSupported(v: string): boolean {
  const [major = 0, minor = 0] = v.replace(/^v/, '').split('.').map(Number);
  return (major === 22 && minor >= 12) || major === 23 || major === 24;
}

export function gitAtLeast(output: string, major: number, minor: number): boolean {
  const m = /(\d+)\.(\d+)/.exec(output);
  if (!m) return true;
  return Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor);
}

export { swarphAtLeast, SWARPH_BOARD_MIN } from '../../shared/swarph-version.js';

// Pas une erreur (pièges du chantier 08 : builtWith peut dépasser la CLI), juste à afficher.
export function versionDecalage(cliLine: string, builtWith: string | null): string | undefined {
  if (!builtWith || cliLine.includes(builtWith)) return undefined;
  const cli = /(\d+\.\d+\.\d+)/.exec(cliLine)?.[1] ?? cliLine;
  return `CLI ${cli}, index bâti par ${builtWith} : reindex conseillé`;
}

export async function runChecks(p: Probes): Promise<Check[]> {
  const c: Check[] = [];
  const add = (level: Level, label: string, detail?: string) =>
    c.push({ level, label, ...(detail && { detail }) });
  // une condition, deux issues : ok ou le niveau d'échec voulu
  const verify = (
    ok: boolean,
    label: string,
    fail: { level: Level; label?: string; detail: string },
  ) => (ok ? add('ok', label) : add(fail.level, fail.label ?? label, fail.detail));

  verify(nodeSupported(p.nodeVersion), `node ${p.nodeVersion}`, {
    level: 'ko',
    detail: 'version prise en charge : 22.12 à 24 (mise install node@22)',
  });

  // 13.2 (DR5) : le mode gouverne la mise à jour ; `inconnu` = aucune (tarball installé à la main).
  const inst = p.install();
  if (inst.mode === 'repo')
    add('ok', 'installation : mode repo (clone git, mise à jour par pull et build)');
  else if (inst.mode === 'release')
    add(
      'ok',
      `installation : release ${inst.version ?? '?'} (~/.aid/server, mise à jour par les releases GitHub)`,
    );
  else
    add(
      'warn',
      'installation : mode inconnu',
      'ni clone git ni ~/.aid/server au-dessus du build : la mise à jour est désactivée (install-server.sh)',
    );

  const pty = await p.loadPty();
  const ptyHelp =
    p.platform === 'linux'
      ? 'Linux et WSL2 : sudo apt install build-essential python3, puis npm rebuild node-pty'
      : 'réinstaller : npm rebuild node-pty';
  verify(pty === null, 'node-pty : un terminal se lance', {
    level: 'ko',
    label: 'node-pty',
    detail: `${pty}. ${ptyHelp}`,
  });

  const sqlite = await p.loadSqlite();
  verify(sqlite === null, 'better-sqlite3', {
    level: 'ko',
    detail: `${sqlite}. npm rebuild better-sqlite3`,
  });

  const git = await p.version('git', ['--version']);
  if (!git) add('ko', 'git', 'introuvable');
  else
    verify(gitAtLeast(git, 2, 38), git, {
      level: 'warn',
      detail: 'git 2.38 ou plus recommandé pour les worktrees',
    });

  verify(p.has('bash'), 'bash', {
    level: 'ko',
    detail: 'introuvable : les scripts d’action sont en bash',
  });

  for (const [bin, effet] of [
    ['claude', 'l’agent claude sera refusé'],
    ['codex', 'l’agent codex sera refusé'],
    ['codegraph', 'les sujets seront sans index : lecture directe'],
    ['gh', 'requis à partir de la v0.3 (PR et fusion)'],
    ['ollama', 'la recherche sera FTS5 seule'],
  ] as const) {
    verify(p.has(bin), bin, { level: 'warn', label: `${bin} introuvable`, detail: effet });
  }

  // La seule présence du binaire ne dit rien de la session : topic.pr/topic.merge
  // appellent `gh` en tant qu'utilisateur courant, pas en tant que simple exécutable.
  if (p.has('gh')) {
    const authed = await p.version('gh', ['auth', 'status']);
    verify(authed !== null, 'gh : authentifié', {
      level: 'warn',
      label: 'gh non authentifié',
      detail: 'gh auth login requis pour ouvrir ou fusionner des PR (v0.3)',
    });
  }

  // Présence seule déjà couverte par la boucle ci-dessus (warn si absent) : ici, la version,
  // pour repérer d'un coup d'œil un décalage avec l'index déjà bâti sur un dépôt (chantier 08).
  if (p.has('codegraph')) {
    const v = await p.version('codegraph', ['--version']);
    if (v === null) {
      add(
        'warn',
        'codegraph : version illisible',
        '`codegraph --version` a échoué : impossible de repérer un décalage avec un index déjà bâti',
      );
    } else {
      const idx = await p.structural();
      add('ok', `codegraph ${v}`, versionDecalage(v, idx?.builtWith ?? null));
    }
  }

  const mode = p.homeMode();
  if (mode !== null) {
    const perms = mode & 0o777;
    verify(perms === 0o700, '~/.aid en 0700', {
      level: 'ko',
      label: `~/.aid en ${perms.toString(8)}`,
      detail: 'les journaux de terminaux peuvent contenir des secrets : chmod 700 ~/.aid',
    });
  }

  const port = await p.port();
  verify(
    port.state !== 'occupe',
    port.state === 'aid' ? `port ${port.port} : le daemon A-I-D tourne` : `port ${port.port} libre`,
    {
      level: 'ko',
      label: `port ${port.port} occupé`,
      detail: 'par autre chose qu’A-I-D : changer `port` dans ~/.aid/config.yaml',
    },
  );

  const bwrapVersion = await p.bwrapVersion?.();
  if (bwrapVersion !== undefined) {
    const isolation =
      bwrapVersion === 'off'
        ? 'off'
        : `bwrap ${bwrapVersion.replace(/^bubblewrap\s+/, '')} (expérimental). L’agent peut lire et remplacer le jeton d’abonnement. Le réseau reste ouvert. À la racine, .claude/ et .mcp.json sont en lecture seule. Leurs équivalents imbriqués et .github/ restent modifiables et relèvent du relevé de fin d’étape de la boucle (chantier 69). L’agent peut modifier CLAUDE.md et AGENTS.md, que lit la session suivante. Ces changements sont visibles dans le diff. Un agent qui doit modifier .claude/ ou .mcp.json à la racine travaille sans isolation.`;
    add('ok', `Isolation : ${isolation}`);
    if (bwrapVersion !== 'off') {
      add('ok', 'Réseau : les sockets Unix abstraites de l’hôte restent accessibles sous bwrap.');
    }
  }

  const environnement = await p.environnement?.();
  if (environnement) {
    const segments = [
      `Environnement : ${environnement.os} ${environnement.arch}${environnement.wsl ? ' (WSL)' : ''}`,
    ];
    const outils = Object.entries(environnement.outils)
      .flatMap(([nom, version]) => (version === null ? [] : [`${nom} ${version}`]))
      .join(', ');
    if (outils) segments.push(outils);
    if (environnement.modelesOllama !== null) {
      const n = environnement.modelesOllama.length;
      segments.push(`Ollama : ${n} modèle${n === 1 ? '' : 's'}`);
    }
    add('ok', segments.join(' · '));
  }

  const artefacts = await p.artefactsPort();
  verify(
    artefacts.state !== 'occupe',
    artefacts.state === 'aid'
      ? `port des artefacts ${artefacts.port} : ouvert par le daemon`
      : `port des artefacts ${artefacts.port} libre`,
    {
      level: 'warn',
      label: `port des artefacts ${artefacts.port} indisponible`,
      detail: `${artefacts.raison ?? 'occupé'} : l’onglet Artefacts ne s’affichera pas ; changer \`artefacts.port\` dans ~/.aid/config.yaml`,
    },
  );

  // chantier 31 (D182) : seulement si le mode host est actif ; rien n'est lancé, tout est lu
  const host = await p.modeHost();
  if (host) {
    // 31.5 : seulement quand le daemon répond ; arrêté, la ligne du daemon le dit déjà
    if (host.disponible !== undefined) {
      verify(host.disponible, `mode host : port des appareils ${host.port} ouvert par le daemon`, {
        level: 'warn',
        label: `mode host : port des appareils ${host.port} indisponible`,
        detail: `${host.raison ?? 'raison inconnue'} : les appareils n’entrent pas`,
      });
    }
    verify(host.tailnet.nom !== null, 'mode host : le nom du Mac sur le tailnet est lu', {
      level: 'warn',
      label: 'mode host : nom du Mac sur le tailnet introuvable',
      detail:
        host.tailnet.etat === 'running'
          ? 'activer MagicDNS et HTTPS dans la console Tailscale'
          : 'démarrer Tailscale',
    });
    verify(
      host.serve.etat === 'ok',
      `mode host : Tailscale Serve vise le port des appareils ${host.port} en HTTPS`,
      {
        level: 'warn',
        label: `mode host : Tailscale Serve ne vise pas le port des appareils ${host.port}`,
        detail: `lancer : ${host.commande}`,
      },
    );
    verify(!host.serve.funnel, 'mode host : aucun Funnel, rien sur internet', {
      level: 'ko',
      label: 'mode host : un Funnel est actif',
      detail: 'quelque chose de ce Mac est sur internet par Tailscale : couper le Funnel',
    });
    verify(
      host.serve.interdits.length === 0,
      'mode host : Serve n’expose ni le daemon, ni le pont de l’app, ni les artefacts',
      {
        level: 'ko',
        label: `mode host : Serve expose le port ${host.serve.interdits.join(', ')}`,
        detail: 'seul le port des appareils doit passer par Serve : retirer ce service',
      },
    );
  }

  if (p.has('claude')) {
    verify(p.claudeHooks(), 'hooks Claude Code installés', {
      level: 'warn',
      label: 'hooks Claude Code absents',
      detail: 'les statuts de claude seront seulement estimés : aid hooks install',
    });
    // DS10 (chantier 08) : l'ancien nom casse une fois, puis les agents doivent se réenregistrer.
    if (p.mcpRegistration()) {
      add(
        'warn',
        'serveur MCP enregistré sous `aid-memory`',
        'ré-enregistrer sous `aid` : claude mcp remove --scope user aid-memory && claude mcp add --scope user aid -- aid mcp',
      );
    }
  }

  if (isWsl(p.procVersion)) {
    verify(/microsoft-standard|wsl2/i.test(p.procVersion ?? ''), 'WSL2', {
      level: 'ko',
      label: 'WSL1 détecté',
      detail: 'WSL2 requis : wsl --set-version <distribution> 2 depuis PowerShell',
    });
    const chemins = await p.cheminsWsl?.();
    if (chemins) {
      if (wslWarnings(chemins.home, p.procVersion).length)
        add('warn', 'AID_HOME sous /mnt', 'placer AID_HOME dans le système de fichiers Linux');
      if (chemins.depots.some((root) => wslWarnings(root, p.procVersion).length))
        add('warn', 'dépôt sous /mnt', 'placer les dépôts dans le système de fichiers Linux');
    }
    verify(p.has('wslview'), 'wslview', {
      level: 'warn',
      label: 'wslview introuvable',
      detail: p.has('cmd.exe')
        ? 'repli disponible : cmd.exe /c start ; wslview conseillé : sudo apt install wslu'
        : 'wslview et cmd.exe introuvables : ouverture automatique indisponible ; sudo apt install wslu',
    });
  }

  // 12.2 : le mesh est optionnel, tout est `warn` ; chaque prérequis manquant est nommé, le token jamais affiché.
  const mesh = await p.mesh();
  if (!mesh) add('ok', 'mesh : désactivé (`mesh.cell` vide dans config.yaml)');
  else {
    if (!p.has(mesh.bin)) {
      add(
        'warn',
        `${mesh.bin} introuvable`,
        'mesh désactivé : uv tool install --python 3.12 swarph-cli',
      );
    } else {
      const v = await p.version(mesh.bin, ['--version']);
      verify(v !== null, `swarph ${v ?? ''}`.trim(), {
        level: 'warn',
        label: 'swarph : version illisible',
        detail:
          '`swarph --version` a échoué : réinstaller (uv tool install --python 3.12 swarph-cli)',
      });
      if (v !== null && !swarphAtLeast(v, SWARPH_REJOINDRE_MIN))
        add(
          'warn',
          `swarph ${v} : rejoindre un mesh demande ${SWARPH_REJOINDRE_MIN}`,
          'uv tool upgrade swarph-cli',
        );
      if (v !== null && !swarphAtLeast(v))
        add(
          'warn',
          `swarph ${v} : la vue board demande ${SWARPH_BOARD_MIN}`,
          'uv tool upgrade swarph-cli',
        );
    }
    verify(mesh.cellFileReadable, `cell ${mesh.cell} (${mesh.cellFile})`, {
      level: 'warn',
      label: `cell ${mesh.cell} : fichier illisible`,
      detail: `${mesh.cellFile} : swarph init ${mesh.cell} --provider claude --role ${mesh.cell}`,
    });
    verify(mesh.tokenExists, `token de ${mesh.cell} présent`, {
      level: 'warn',
      label: `token de ${mesh.cell} absent`,
      detail: `~/.config/swarph/${mesh.cell}.peer_token : enregistrement auprès du mesh (swarph onboard ${mesh.cell})`,
    });
    verify(mesh.gateway !== '', `gateway ${mesh.gateway}`, {
      level: 'warn',
      label: 'mesh.gateway vide',
      detail: 'l’URL du gateway va dans ~/.aid/config.yaml (mesh.gateway)',
    });
    if (mesh.tailscale === 'running') add('ok', 'Tailscale : connecté');
    else if (mesh.tailscale === 'stopped')
      add(
        'warn',
        'Tailscale arrêté',
        'le gateway est sur le tailnet : démarrer Tailscale (A-I-D ne le fait pas tant que mesh.tailscale.manage vaut false)',
      );
    else add('warn', 'Tailscale introuvable', 'installer Tailscale, ou poser mesh.tailscale.bin');
  }

  // 14.5 (D49) : optionnel, tout est `warn`. La version lue ne dit rien de la compatibilité de `cell`.
  const swairm = await p.swairm();
  if (!swairm) add('ok', 'swairm : désactivé (`swairm.bin` vide dans config.yaml)');
  else if (!swairm.resolved) {
    add(
      'warn',
      `swairm introuvable : ${swairm.bin}`,
      'la cell Swairm sera refusée : vérifier le lien et l’interpréteur du clone de déploiement, et poser swairm.bin en chemin absolu dans ~/.aid/config.yaml',
    );
  } else {
    verify(swairm.version !== null, `swairm ${swairm.version ?? ''}`.trim(), {
      level: 'warn',
      label: 'swairm : version illisible',
      detail: `\`${swairm.resolved} --version\` a échoué : vérifier le lien et l’interpréteur du clone de déploiement`,
    });
  }
  // nom nu : doctor le résout dans le PATH du shell qui le lance, que le daemon (launchd, release) n'a pas forcément
  if (swairm?.resolved && swairm.resolved !== swairm.bin) {
    add(
      'warn',
      'swairm.bin n’est pas un chemin absolu',
      `résolu ici dans le PATH du shell (${swairm.resolved}), pas dans celui du daemon : poser swairm.bin en chemin absolu dans ~/.aid/config.yaml`,
    );
  }

  const mem = await p.memoryHealth();
  if (mem) {
    const total = Object.values(mem.pages).reduce((a, b) => a + b, 0);
    const detail = Object.entries(mem.pages)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ns, n]) => `${ns} ${n}`)
      .join(', ');
    const label = `mémoire : ${total} page${total === 1 ? '' : 's'}${detail ? ` (${detail})` : ''}`;
    const reasons: string[] = [];
    const sync = mem.mirrorSync;
    if (sync) {
      if (sync.push && !sync.origin)
        reasons.push('distant origin absent alors que memory.git.push est activé');
      if (sync.origin) {
        if (sync.ahead === null || sync.behind === null)
          reasons.push('avance/retard inconnus : référence distante origin non disponible');
        else
          add(
            sync.ahead > 0 || sync.behind > 0 ? 'warn' : 'ok',
            `miroir mémoire : ${sync.ahead} commit(s) en avance, ${sync.behind} en retard`,
            'par rapport à la dernière référence origin récupérée',
          );
      }
      if (sync.conflicts.length > 0)
        reasons.push(
          `conflit en attente : ${sync.conflicts.join(', ')} ; résolution manuelle requise`,
        );
    }
    if (mem.mirrorDirty) reasons.push('miroir non commité : aid mem reindex');
    if (mem.failedJobs > 0) {
      reasons.push(
        `${mem.failedJobs} job${mem.failedJobs === 1 ? '' : 's'} d’embedding en échec : voir le journal du daemon`,
      );
    }
    verify(reasons.length === 0, label, { level: 'warn', label, detail: reasons.join(' ; ') });
    if (mem.faits) {
      const { candidats, aujourdhui, plafond } = mem.faits;
      add(
        plafond > 0 && aujourdhui >= plafond ? 'warn' : 'ok',
        plafond === 0
          ? 'Faits candidats : capture éteinte'
          : `Faits candidats : ${candidats} en mémoire, ${aujourdhui} extraits aujourd'hui sur ${plafond}`,
      );
    }
    if (mem.retros) {
      const { manquantes, proposees, abandonnees } = mem.retros;
      add(
        abandonnees > 0 ? 'warn' : 'ok',
        `Rétros : ${manquantes} manquantes, ${proposees} proposées, ${abandonnees} à écrire à la main`,
      );
    }
  }
  return c;
}

export function realProbes(paths: AidPaths): Probes {
  const require = createRequire(import.meta.url);
  return {
    nodeVersion: process.version,
    platform: process.platform,
    procVersion: readProcVersion(),
    async cheminsWsl() {
      const depots = [process.cwd()];
      const info = await runningDaemon(paths);
      if (info) {
        try {
          const state = await daemonFetch(info, 'GET', '/api/state');
          const workspaces = (state.json as { workspaces?: Array<{ root: string }> }).workspaces;
          if (state.status === 200) depots.push(...(workspaces ?? []).map((w) => w.root));
        } catch {
          // Daemon injoignable : le répertoire courant reste contrôlé.
        }
      }
      return { home: paths.home, depots };
    },
    has: (b) => onPath(b),
    version: (bin, args) => run(bin, args, bin === 'ssh'),
    async loadPty() {
      try {
        const { ptyPreflight } = await import('../../daemon/pty/native.js');
        await ptyPreflight();
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    },
    async loadSqlite() {
      try {
        const Database = require('better-sqlite3') as new (path: string) => { close(): void };
        new Database(':memory:').close();
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    },
    homeMode() {
      try {
        return statSync(paths.home).mode;
      } catch {
        return null;
      }
    },
    claudeHooks: () => hooksStatus().installed,
    async port() {
      const { port } = loadConfig(paths);
      if (await runningDaemon(paths)) return { port, state: 'aid' };
      return new Promise((resolve) => {
        const s = createServer();
        s.once('error', () => resolve({ port, state: 'occupe' }));
        s.listen(port, '127.0.0.1', () => s.close(() => resolve({ port, state: 'libre' })));
      });
    },
    async bwrapVersion() {
      const info = await runningDaemon(paths);
      if (!info) return undefined;
      try {
        const { status, json } = await daemonFetch(info, 'GET', '/api/state');
        if (status === 200 && typeof json.bwrapVersion === 'string') return json.bwrapVersion;
      } catch {
        return undefined;
      }
    },
    async environnement() {
      const info = await runningDaemon(paths);
      if (!info) return null;
      try {
        const { status, json } = await daemonFetch(info, 'GET', '/api/machines/local');
        return status === 200 ? ((json as Partial<MachineLocale>)?.environnement ?? null) : null;
      } catch {
        return null;
      }
    },
    async artefactsPort() {
      const port = portArtefacts(loadConfig(paths));
      const info = await runningDaemon(paths);
      if (info) {
        try {
          const { status, json } = await daemonFetch(info, 'GET', '/api/artefacts/etat');
          const e = json as unknown as EtatArtefacts;
          if (status === 200) {
            return e.disponible
              ? { port: e.port ?? port, state: 'aid' }
              : { port: e.port ?? port, state: 'occupe', raison: e.raison };
          }
        } catch {
          // daemon d'avant le chantier 30 ou injoignable : on teste le port comme s'il était arrêté
        }
      }
      return new Promise((resolve) => {
        const s = createServer();
        s.once('error', () => resolve({ port, state: 'occupe' }));
        s.listen(port, '127.0.0.1', () => s.close(() => resolve({ port, state: 'libre' })));
      });
    },
    async memoryHealth() {
      const info = await runningDaemon(paths);
      if (!info) return null;
      try {
        const { status, json } = await daemonFetch(info, 'GET', '/api/memory/health');
        return status === 200 ? (json as unknown as MemoryHealth) : null;
      } catch {
        return null;
      }
    },
    mcpRegistration: () => mcpServerNames(claudeJsonPath()).includes('aid-memory'),
    install() {
      const mode = installMode(dirname(fileURLToPath(import.meta.url)), paths.home);
      return {
        mode,
        version: mode === 'release' ? (currentServer(paths.home)?.version ?? null) : null,
      };
    },
    async mesh() {
      const cfg = loadConfig(paths).mesh;
      if (!cfg.cell) return null;
      const mp = meshPaths(cfg, homedir());
      const readable = (f: string) => {
        try {
          accessSync(f, constants.R_OK);
          return true;
        } catch {
          return false;
        }
      };
      return {
        cell: cfg.cell,
        bin: cfg.bin,
        cellFile: mp.cellFile,
        cellFileReadable: readable(mp.cellFile),
        tokenExists: existsSync(mp.tokenFile),
        gateway: cfg.gateway,
        tailscale: await tailscaleState(cfg.tailscale.bin),
      };
    },
    async modeHost() {
      const cfg = loadConfig(paths);
      if (!cfg.modeHost.actif) return null;
      const info = await runningDaemon(paths);
      if (info) {
        try {
          const { status, json } = await daemonFetch(info, 'GET', '/api/host');
          if (status === 200) return json as unknown as EtatModeHostDaemon;
        } catch {
          // daemon d'avant le chantier 31 ou injoignable : Tailscale est lu d'ici
        }
      }
      return etatModeHost(cfg, cfg.port);
    },
    async swairm() {
      const { bin } = loadConfig(paths).swairm;
      if (!bin) return null;
      // on résout comme le lancement mais dans le PATH de ce shell (celui du daemon est inconnu d'ici), puis on appelle le chemin trouvé
      const resolved = resolveOnPath(bin, process.env.PATH ?? '');
      return { bin, resolved, version: resolved ? await run(resolved, ['--version']) : null };
    },
    async structural() {
      const info = await runningDaemon(paths);
      if (!info) return null;
      try {
        const state = await daemonFetch(info, 'GET', '/api/state');
        const workspaces = (state.json as { workspaces?: Array<{ id: string }> }).workspaces;
        if (state.status !== 200 || !workspaces?.length) return null;
        const { status, json } = await daemonFetch(
          info,
          'GET',
          `/api/structural/status?workspace=${workspaces[0]!.id}`,
        );
        return status === 200 ? (json as unknown as IndexStatus) : null;
      } catch {
        return null;
      }
    },
  };
}

function claudeJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME ?? homedir(), '.claude.json');
}

// Jamais d'écriture ici (contrairement à claudeSettings.ts) : doctor ne fait que lire et
// conseiller. Un fichier absent ou illisible n'est pas une erreur, juste « rien d'enregistré ».
function mcpServerNames(path: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      mcpServers?: Record<string, unknown>;
    };
    return Object.keys(parsed.mcpServers ?? {});
  } catch {
    return [];
  }
}

const MARK: Record<Level, string> = { ok: '✓', warn: '⚠', ko: '✗' };

async function verifierManifeste(): Promise<Check[]> {
  const cwd = process.cwd();
  const depot = await racineDepot(cwd).catch(() => cwd);
  const manifeste = await lireManifesteAcceptation(depot).catch(() => null);
  const livraison = manifeste?.boucle?.livraison;
  const alertesLivraison: Check[] =
    livraison !== undefined && livraison !== 'humain' && livraison !== 'preuves'
      ? [{ level: 'warn', label: 'boucle.livraison inconnue dans agent.yml (mode humain)' }]
      : [];
  return [...alertesLivraison, ...verifierLanceursAcceptation(manifeste)];
}

function verifierLanceursAcceptation(
  manifeste: Awaited<ReturnType<typeof lireManifesteAcceptation>>,
): Check[] {
  if (!Array.isArray(manifeste?.phases) || !manifeste.phases.includes('acceptation')) return [];

  const lancer = manifeste.acceptation?.lancer;
  let prefixes: string[];
  try {
    prefixes = Object.keys(lireLanceurs(lancer));
  } catch {
    return [{ level: 'warn', label: 'acceptation.lancer invalide dans agent.yml' }];
  }
  if (prefixes.length === 0) {
    return [{ level: 'warn', label: 'acceptation.lancer absent ou vide dans agent.yml' }];
  }

  try {
    return lireChemins(manifeste.acceptation?.chemins)
      .filter((chemin) => !prefixes.some((prefixe) => chemin.startsWith(prefixe)))
      .map((chemin) => ({
        level: 'warn',
        label: `acceptation.lancer : aucune commande pour ${chemin}`,
      }));
  } catch {
    return [];
  }
}

export async function runDoctor(
  paths: AidPaths,
  probes: Probes = realProbes(paths),
  out: (s: string) => void = console.log,
): Promise<number> {
  out(`aidboard ${readVersion()}`);
  const checks = await runChecks(probes);
  if (!probes.has('ssh')) {
    checks.push({ level: 'warn', label: 'ssh introuvable' });
  } else {
    const ssh = await probes.version('ssh', ['-V']);
    const version = /\bOpenSSH[_ ](\d+\.\d+)/.exec(ssh ?? '')?.[1];
    if (!ssh || !version) {
      checks.push({ level: 'warn', label: ssh || 'ssh : version illisible' });
    } else if (gitAtLeast(version, 9, 6)) {
      checks.push({ level: 'ok', label: ssh });
    } else {
      checks.push({ level: 'warn', label: ssh, detail: 'OpenSSH 9.6 ou plus recommandé' });
    }
  }
  checks.push(...(await verifierManifeste()));
  for (const k of checks) out(`  ${MARK[k.level]} ${k.label}${k.detail ? ` : ${k.detail}` : ''}`);
  out(`  Boucle — ${limitesBoucle}`);
  return checks.some((k) => k.level === 'ko') ? 1 : 0;
}
