import { sonderBwrap } from './isolation/sonde.js';
import { resolveOnPath } from './pty/spawn.js';
import { ServiceBoucle, TAILLE_MAX_REPONSE_BOUCLE } from './boucle/service.js';
import type { ModeCiFige } from './boucle/etat.js';
import { MeshRegistry } from './mesh/registre.js';
import { ServiceCommandant } from './commandant/service.js';
import { notifierCommandant } from './push/commandant.js';
import type { LigneDemande } from './pda/file.js';
import { FilePda } from './pda/file.js';
import { ClientRelais } from './pda/relais.js';
import { RegistrePda } from './pda/registre.js';
import { creerFournisseurClePda } from './pda/cle.js';
import { creerDeclencheur } from './push/declencheur.js';
import { livraisonPourAppareil } from './host/livraison.js';
import { existsSync, lstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { type AidConfig, loadConfig, writeDefaultConfigIfAbsent } from './config.js';
import { type Db, openDb } from './db.js';
import { ptyPreflight } from './pty/native.js';
import { AgentManager } from './pty/manager.js';
import { purgeOldLogs } from './pty/retention.js';
import { resumeFromManifest } from './pty/reprise.js';
import { replaySpool } from './events/spool.js';
import { EventStore } from './events/store.js';
import { WorkspaceQueue } from './actions/queue.js';
import { type Embedder, ollamaEmbedder, VectorIndex } from './memory/embed.js';
import type { StoredEvent } from '../shared/events.js';
import { onMemoryEvent } from './memory/capture.js';
import { MemoryJobs } from './memory/jobs.js';
import {
  type ChatModel,
  MemoryProposals,
  ollamaChatModel,
  runMaintainJob,
  scheduleMaintenance,
} from './memory/maintain.js';
import { runFaitsJob } from './memory/faits.js';
import { runRetroJob } from './memory/retro.js';
import { MemoryMirror } from './memory/mirror.js';
import { MemoryWorker } from './memory/worker.js';
import { MemoryService } from './memory/service.js';
import { MemoryStore } from './memory/store.js';
import type { MeshService } from './mesh/service.js';
import { acquireLock } from './lock.js';
import { ensureHome, resolvePaths } from './paths.js';
import { reconcile } from './reconcile.js';
import { reconcileNamespaces } from './routes/workspaces.js';
import { type AuthState, createAuthState, loadSessionToken } from './security.js';
import { buildServer, defaultWebRoot, type ServerDeps } from './server.js';
import { StructuralService } from './structural/service.js';
import { Indexer } from './topics/index.js';
import { rattraperIndex } from './topics/rattrapage.js';
import { UpdateWatcher, type WatchStatus } from './updateWatcher.js';
import { installMode } from './install.js';
import { readVersion } from '../cli/version.js';
import type { IndexEngine } from '../shared/structural.js';
import type { TransportOptions } from './remote/transport.js';
import type { RemoteKind } from './remote/agents.js';
import { JetonsArtefacts } from './artefacts/jetons.js';
import { ouvrirServeurArtefacts, type ServeurArtefacts } from './artefacts/serveur.js';
import { PORT_PONT_TAURI, portAppareils, portArtefacts } from './config.js';
import { Appairages } from './host/appairage.js';
import { RegistreAppareils } from './host/appareils.js';
import { ModeHost } from './host/controleur.js';
import { buildSnapshot } from './state/snapshot.js';
import type { TailscaleExec } from './mesh/tailscale.js';
import type { EtatArtefacts } from '../shared/artefacts.js';

function nettoyerCopiesPreparation() {
  const temporaire = tmpdir();
  const uid = process.getuid?.();
  if (uid === undefined) return;
  for (const entree of readdirSync(temporaire, { withFileTypes: true })) {
    if (
      !entree.isDirectory() ||
      !/^aid-preparation-(?:[1-9]\d*-)?[a-zA-Z0-9]{6}$/.test(entree.name)
    )
      continue;
    const proprietaire = /^aid-preparation-([1-9]\d*)-/.exec(entree.name);
    if (proprietaire && Number(proprietaire[1]) !== process.pid) {
      try {
        process.kill(Number(proprietaire[1]), 0);
        continue;
      } catch (erreur) {
        if ((erreur as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }
    }
    const dossier = join(temporaire, entree.name);
    const statut = lstatSync(dossier, { throwIfNoEntry: false });
    if (!statut?.isDirectory() || statut.uid !== uid) continue;
    // Les anciennes copies partagent leur préfixe avec d'autres dossiers temporaires.
    if (
      !proprietaire &&
      !existsSync(join(dossier, 'base.tar')) &&
      !existsSync(join(dossier, 'base'))
    )
      continue;
    rmSync(dossier, { recursive: true, force: true });
  }
}

export class AidPortInUse extends Error {
  constructor(port: number) {
    super(`port ${port} occupé : changer \`port\` dans ~/.aid/config.yaml`);
  }
}

export interface DaemonHandle {
  app: FastifyInstance;
  port: number;
  auth: AuthState;
  db: Db;
  store: EventStore;
  agents: AgentManager;
  memory: MemoryService;
  /** 12.3 : null quand `mesh.cell` est vide */
  mesh: MeshService | null;
  /** 13.4 : ce que le watcher sait d'une mise à jour (null : rien, ou vérification coupée) */
  updates: () => WatchStatus | null;
  /** chantier 31 (D171, D172) : le port des appareils */
  modeHost: ModeHost;
  stop(): Promise<void>;
}

export async function startDaemon(
  opts: {
    home?: string;
    config?: Partial<AidConfig>;
    logger?: boolean;
    codegraphBin?: string;
    sondeBwrap?: Parameters<typeof sonderBwrap>[0];
    structuralEngine?: IndexEngine;
    onStopRequested?: () => void;
    onUpdateRequested?: () => void;
    onCycleRequested?: () => void;
    /** Dernier échec d'une mise à jour déclenchée (pull ou build) : `null` si la dernière tentative a réussi ou si aucune n'a encore eu lieu. */
    updateError?: () => string | null;
    /** `git ls-remote origin` en tâche de fond ; coupé dans les tests, pas de réseau à chaque daemon. */
    checkUpdates?: boolean;
    /** Chantier 17 : `ssh` et environnement du transport distant ; les tests passent un faux ssh (D79). */
    remote?: TransportOptions;
    /** Chantier 17 (R.4) : binaires des agents distants ; les tests passent les faux agents. */
    remoteBins?: Partial<Record<RemoteKind, string>>;
    /** chantier 31 (D173) : l'exécution de `tailscale` ; un test passe une fausse sortie */
    tailscaleExec?: TailscaleExec;
    relectureHostMs?: number;
    /** chantier 31 : le build de l'interface, servi aux deux ports ; null = aucun (tests) */
    webRoot?: string | null;
    /** chantier 31 (D174), tests : les routes du port du Mac */
    onRoute?: ServerDeps['onRoute'];
    // tests : un Embedder/ChatModel déterministe, des délais courts, un rythme d'entretien rapide
    memory?: {
      embedder?: Embedder;
      readyTimeoutMs?: number;
      backoffMs?: number[];
      pollMs?: number;
      chatModel?: ChatModel;
      maintenanceScheduleMs?: number;
    };
  } = {},
): Promise<DaemonHandle> {
  const paths = resolvePaths(opts.home);
  ensureHome(paths);
  const lock = acquireLock(paths);
  let db: Db | undefined;
  try {
    try {
      nettoyerCopiesPreparation();
    } catch {
      console.error('Préparation : nettoyage des copies orphelines impossible');
    }
    writeDefaultConfigIfAbsent(paths);
    const config = { ...loadConfig(paths, console.warn), ...opts.config };
    if (opts.config?.mesh && !opts.config.meshes)
      config.meshes = {
        principal: { ...config.mesh, home: config.mesh.home ?? process.env.HOME ?? homedir() },
      };
    const bwrap = config.agents.isolation === 'bwrap' ? sonderBwrap(opts.sondeBwrap) : undefined;
    purgeOldLogs(paths, config.terminal.logRetentionDays);
    const opened = openDb(paths.db);
    db = opened;
    const store = new EventStore(opened);
    reconcile(opened, store);
    // après la réconciliation : un statut d'un agent d'avant le redémarrage est journalisé, sans le ressusciter
    const spool = replaySpool(paths.spool, opened, store);
    if (spool.rejected > 0)
      console.error(
        `spool : ${spool.rejected} événement(s) refusé(s), gardés dans ${paths.spool}/rejet`,
      );
    reconcileNamespaces(opened, (l) => console.error(l));
    await ptyPreflight();
    const log = (l: string) => console.error(l);
    const mirror = new MemoryMirror(paths.memory);
    mirror.push = config.memory.git.push;
    await mirror.init();
    const memStore = new MemoryStore(opened);
    memStore.rebuildDerived(log);
    const jobs = new MemoryJobs(opened);
    jobs.resetRunning();
    const proposals = new MemoryProposals(opened);
    const embCfg = config.memory.embeddings;
    const embedder =
      opts.memory?.embedder ??
      (embCfg.provider === 'ollama' ? ollamaEmbedder(embCfg.url, embCfg.model, log) : null);
    const vectors = embedder ? VectorIndex.load(opened, log) : null;
    const maintCfg = config.memory.maintenance;
    const chatModel =
      opts.memory?.chatModel ??
      (maintCfg.enabled ? ollamaChatModel(embCfg.url, maintCfg.model) : null);
    let hybridOn = false;
    let availabilityChecked = false;
    const sonderEmbedder = async (): Promise<boolean> => {
      let délai: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          Promise.resolve().then(() => embedder?.ready() ?? false),
          new Promise<boolean>((resolve) => {
            délai = setTimeout(() => resolve(false), opts.memory?.readyTimeoutMs ?? 3000);
          }),
        ]);
      } catch {
        return false;
      } finally {
        clearTimeout(délai);
      }
    };
    const worker =
      (embedder && vectors) || chatModel
        ? new MemoryWorker({
            jobs,
            store: memStore,
            vectors: vectors ?? undefined,
            embedder: embedder ?? undefined,
            embedReady: () => hybridOn,
            probeEmbedReady: sonderEmbedder,
            onEmbedUnavailable: () => {
              hybridOn = false;
              log('ollama injoignable : recherche FTS5 seule');
            },
            log,
            backoffMs: opts.memory?.backoffMs,
            pollMs: opts.memory?.pollMs,
            faits: chatModel
              ? async (job) => {
                  await runFaitsJob(job, {
                    memory,
                    events: store,
                    model: chatModel,
                    hotesPrives: maintCfg.hotesPrives,
                    log,
                  });
                }
              : undefined,
            retro: chatModel
              ? (job) =>
                  runRetroJob(job, {
                    db: opened,
                    memory: memStore,
                    events: store,
                    proposals,
                    model: chatModel,
                    hotesPrives: maintCfg.hotesPrives,
                    duplicateDistance: maintCfg.duplicateDistance,
                    vectors: vectors ?? undefined,
                    embedder: hybridOn ? (embedder ?? undefined) : undefined,
                    log,
                  })
              : undefined,
            maintain: chatModel
              ? (job) =>
                  runMaintainJob(job, {
                    store: memStore,
                    proposals,
                    model: chatModel,
                    log,
                    vectors: vectors ?? undefined,
                    duplicateDistance: maintCfg.duplicateDistance,
                    splitLines: maintCfg.splitLines,
                  })
              : undefined,
          })
        : null;
    const memory = new MemoryService({
      capture: { config: config.memory.capture, jobs },
      store: memStore,
      mirror,
      events: store,
      queue: new WorkspaceQueue(),
      log,
      ...(embedder && vectors && { hybrid: { index: vectors, embedder, enabled: () => hybridOn } }),
      onWrite: (slug) => {
        if (!embedder || !vectors) return;
        jobs.enqueue('embed', slug, true);
        worker?.notify();
      },
      onRemove: (slug) => vectors?.remove(slug),
    });
    mirror.synchronize = (action) => memory.synchronizeMirror(action);
    await memory.synchronizeMirror(async () => {});
    let maintenanceTimer: NodeJS.Timeout | null = null;
    let maintenanceTick: Promise<void> | null = null;
    const planifierMaintenance = (pendantAttente = false) => {
      if (!worker) return;
      const n = scheduleMaintenance(
        new Date(),
        {
          db: opened,
          vectors: vectors ?? undefined,
          store: memStore,
          jobs,
          proposals,
          enabled: !!chatModel && maintCfg.enabled,
          window: maintCfg.window,
          maxPerNight: maintCfg.maxPerNight,
          duplicateDistance: maintCfg.duplicateDistance,
          splitLines: maintCfg.splitLines,
        },
        pendantAttente,
      );
      if (n > 0) worker.notify();
    };
    if (worker) {
      const tick = (): Promise<void> => {
        // DM16 : un seul sondage en vol, partagé avec la disponibilité du worker.
        if (maintenanceTick) return maintenanceTick;
        maintenanceTick = (async () => {
          if (embedder && vectors) {
            const ready = await sonderEmbedder();
            const wasReady = hybridOn;
            hybridOn = ready;
            if (hybridOn) {
              const enqueued = jobs.enqueueMissingEmbeddings(!wasReady);
              if (enqueued > 0 || !wasReady) worker.notify();
            } else if (!availabilityChecked || wasReady) {
              log('ollama injoignable : recherche FTS5 seule');
            }
            availabilityChecked = true;
          }
          planifierMaintenance();
        })()
          .catch((err: unknown) => {
            log(`mémoire : planificateur : ${String(err)}`);
          })
          .finally(() => {
            maintenanceTick = null;
          });
        return maintenanceTick;
      };
      await tick();
      worker.start();
      maintenanceTimer = setInterval(
        () => void tick(),
        opts.memory?.maintenanceScheduleMs ?? 15 * 60_000,
      );
      maintenanceTimer.unref();
    }
    let livePort = config.port;
    const auth = createAuthState(loadSessionToken(paths.sessionSecret));
    const agents = new AgentManager({
      bwrapBin: bwrap?.bin,
      store,
      db: opened,
      paths,
      config,
      auth,
      port: () => livePort,
      meshes: () => meshes,
    });
    const journalBoucle = () => log('Événement de boucle non traité');
    const boucle = new ServiceBoucle({
      isolationGate: (sujetId, agentId) => agents.isolationGate(sujetId, agentId),
      db: opened,
      memory,
      hotesPrives: config.hotesPrives,
      // 77.6.1 (D77.6-e) : un dépôt absent de github.depots reste en gh. Sans aucun dépôt en
      // vps, modeCi n'est pas injecté : aucun appel git de plus en mode gh.
      ...(Object.values(config.github.depots).some(({ ci }) => ci === 'vps') && {
        modeCi: (depotGitHub: string | null): ModeCiFige => {
          // Comparaison en minuscules des deux côtés, comme GitHub.
          const entree = Object.entries(config.github.depots).find(
            ([cle]) => cle.toLowerCase() === depotGitHub?.toLowerCase(),
          )?.[1];
          // 77.6.3a : la configuration exige github.signataires dès qu'un dépôt est en vps.
          return entree?.ci === 'vps' && entree.id
            ? {
                ci: 'vps',
                id: entree.id,
                signataires: config.github.signataires ?? '',
                // D77.6-bd : l'empreinte lue au chargement, comparée à chaque vérification ;
                // absente, aucune clé ne peut lui être égale.
                empreinteCle: config.github.empreinteCle ?? '',
                ...(entree.garde && { garde: entree.garde }),
              }
            : { ci: 'gh' };
        },
      }),
      planifierMemoireEnAttente: () => {
        try {
          planifierMaintenance(true);
        } catch (err) {
          log(`mémoire : planificateur : ${String(err)}`);
        }
      },
      preparation: {
        refus: () => agents.refusPreparation(),
        lancer(sujetId, genre, depot, copie) {
          const agent = agents.lancerPreparation(sujetId, genre, { depot, copie });
          agents.observerBoucle(agent.id, (evenement) => {
            if (evenement.type === 'turn_end') {
              const texte = evenement.texteFinal;
              void boucle
                .traiterEvenementAgent(agent.id, evenement, {
                  texteFinal:
                    evenement.ok && texte && Buffer.byteLength(texte) <= TAILLE_MAX_REPONSE_BOUCLE
                      ? texte
                      : null,
                })
                .catch(journalBoucle);
            } else if (evenement.type === 'quota' || evenement.type === 'exit') {
              void boucle.traiterEvenementAgent(agent.id, evenement).catch(journalBoucle);
            } else if (evenement.type === 'request') {
              void boucle
                .traiterEvenementAgent(agent.id, {
                  type: 'needs_input',
                  question: evenement.request.question,
                })
                .catch(journalBoucle);
            }
          });
          return agent.id;
        },
        arreter: (agentId) => agents.arreterPreparation(agentId),
      },
      agents: {
        disponible: (genre) => Boolean(resolveOnPath(genre, process.env.PATH ?? '')),
        async lancer({ sujetId, genre, role, modele, consignerGroupe }) {
          const agent = agents.spawn({
            topicId: sujetId,
            kind: genre,
            roleBoucle: role,
            modele,
            consignerGroupe,
          });
          if (genre === 'claude') {
            // Le gestionnaire réserve les relevés allowed à la mesure du compte.
            agents.getStream(agent.id)?.driver.onEvent((evenement) => {
              if (evenement.type === 'quota' && evenement.statut === 'allowed')
                void boucle.traiterEvenementAgent(agent.id, evenement).catch(journalBoucle);
            });
          }
          const rendPage = role === 'plan' || role === 'decouverte';
          const lectureSeule = rendPage || role === 'review';
          let texteFinal: string | null | undefined;
          agents.observerBoucle(agent.id, (evenement) => {
            if (rendPage && evenement.type === 'message' && evenement.role === 'assistant') {
              texteFinal =
                Buffer.byteLength(evenement.text) <= TAILLE_MAX_REPONSE_BOUCLE
                  ? evenement.text
                  : null;
            }
            if (lectureSeule && evenement.type === 'turn_end') {
              const reponse = evenement.texteFinal ?? (rendPage ? texteFinal : undefined);
              const texte =
                !evenement.ok ||
                (typeof reponse === 'string' &&
                  Buffer.byteLength(reponse) > TAILLE_MAX_REPONSE_BOUCLE)
                  ? null
                  : reponse;
              texteFinal = undefined;
              void boucle
                .traiterEvenementAgent(agent.id, evenement, { texteFinal: texte })
                .catch(journalBoucle);
              return;
            }
            const normalise =
              evenement.type === 'request'
                ? { type: 'needs_input' as const, question: evenement.request.question }
                : evenement;
            if (
              normalise.type === 'needs_input' ||
              normalise.type === 'turn_end' ||
              normalise.type === 'quota' ||
              normalise.type === 'quota_compte' ||
              normalise.type === 'exit' ||
              normalise.type === 'session'
            ) {
              void boucle.traiterEvenementAgent(agent.id, normalise).catch(journalBoucle);
            }
          });
          return { genre, modele: agent.model ?? 'défaut', sessionId: agent.id };
        },
        async ecrire(agentId, texte) {
          agents.ecrireBoucle(agentId, texte);
        },
        async arreter(agentId) {
          await agents.arreterBoucle(agentId);
        },
      },
    });
    agents.releverQuotaCompte = (genre, valeur) => boucle.releverQuotaPreparation(genre, valeur);
    await boucle.reprendre();
    const devOrigin = process.env.AID_DEV_ORIGIN;
    if (devOrigin) console.error(`AID_DEV_ORIGIN actif : ${devOrigin} accepté comme origine`);
    // 13.2 (DR5) : lu une fois, le build ne bouge pas sous un daemon qui tourne
    const install = {
      mode: installMode(dirname(fileURLToPath(import.meta.url)), paths.home),
      version: readVersion(),
    };
    // 13.4 : la stratégie de vérification suit le mode (git ls-remote ou releases GitHub)
    const updates =
      opts.checkUpdates === false
        ? null
        : new UpdateWatcher({
            mode: install.mode,
            from: dirname(fileURLToPath(import.meta.url)),
            version: install.version,
          });
    // config.structural est la source par défaut (08.3) ; codegraphBin/structuralEngine
    // restent des surcharges directes de startDaemon pour les tests (comme codegraphBin
    // le faisait déjà avant que la clé de config existe).
    const structural = new StructuralService({
      engine: opts.structuralEngine ?? config.structural.engine,
      bin: opts.codegraphBin ?? config.structural.bin,
      timeoutMs: config.structural.timeoutMs,
      exclude: config.structural.exclude,
      db: opened,
    });
    // 12.3 : le service mesh existe seulement si une cell est configurée (D39) ; jamais de connexion automatique
    const meshes = new MeshRegistry({ config, db: opened, store, log });
    // 46.6 : attend les identités et --version ; les monitors sont relus en arrière-plan
    await meshes.init();
    const mesh = meshes.principal?.mesh ?? null;
    const board = meshes.principal?.board ?? null;
    const swarph = meshes.principal?.swarph ?? null;
    // 08.8 : construit ici, et non dans buildServer, pour lancer le rattrapage après `listen`
    const indexer = new Indexer({ store, paths, engine: structural });
    // chantier 30 (D162) : le second port s'ouvre après le principal (son CSP cite le port
    // du daemon) ; d'ici là, les artefacts sont indisponibles
    const jetonsArtefacts = new JetonsArtefacts();
    let serveurArtefacts: ServeurArtefacts | null = null;
    const etatArtefacts = (): EtatArtefacts => {
      if (!serveurArtefacts) return { disponible: false, port: null, raison: 'non démarré' };
      return serveurArtefacts.disponible
        ? { disponible: true, port: serveurArtefacts.port }
        : { disponible: false, port: serveurArtefacts.port, raison: serveurArtefacts.raison };
    };
    // chantier 31 (D171, D172) : le port des appareils, ouvert après le principal et celui des
    // artefacts, dont il refuse les ports ; seulement si `modeHost.actif`
    const webRoot = opts.webRoot === undefined ? defaultWebRoot() : opts.webRoot;
    const fournisseurPda = creerFournisseurClePda(paths.home);
    const commandant: ServiceCommandant = new ServiceCommandant({
      home: paths.home,
      meshes: () => config.meshes,
      notifier: (id) =>
        notifierCommandant(id, {
          db: opened,
          store,
          actif: () => config.modeHost.actif && config.modeHost.push,
          envoi: () => ({ clesVapid: modeHost.fournisseurPush!.obtenir() }),
        }),
    });
    const modeHost = new ModeHost({
      commandant,
      config,
      port: () => portAppareils(config),
      interdits: () => [
        { port: livePort, nom: 'daemon' },
        { port: PORT_PONT_TAURI, nom: "pont de l'app" },
        { port: serveurArtefacts?.port ?? portArtefacts(config), nom: 'artefacts' },
      ],
      livraison: (id) => livraisonPourAppareil(opened, memory, id),
      pda: { db: opened, actif: () => config.modeHost.pda },
      clePda: fournisseurPda,
      code: { db: opened, actif: () => config.modeHost.code },
      tours: { db: opened, store },
      push: { db: opened, dossierEtat: paths.home, actif: () => config.modeHost.push },
      reponses: { db: opened, store, agents },
      registre: new RegistreAppareils(opened),
      appairages: new Appairages(),
      webRoot,
      // D175 : l'état sans relire les branches (syncTopicBranches reste au Mac), puis masqué
      etat: () => buildSnapshot(opened, structural, false, meshes.principal?.mesh ?? null),
      signal: store,
      // D178 : un lecteur à part, 60 s ; les appareils partagent ses lectures, le Mac garde ses 5 s
      board: meshes.principal?.boardHost ?? null,
      tailscaleExec: opts.tailscaleExec,
      relectureHostMs: opts.relectureHostMs,
      logger: opts.logger,
      log,
    });
    let filePda: FilePda | null = null;
    let derniereFilePda: FilePda | null = null;
    let preparerConsommation: ((ligne: LigneDemande) => Promise<() => void>) | undefined;
    let executerConfirmation: ((ligne: LigneDemande) => Promise<void>) | undefined;
    let relaisPda: string | null = null;
    let signalerPda = () => {};
    let basculePda: Promise<void> = Promise.resolve();
    const pda = {
      lierExecuteur: (
        executer: (ligne: LigneDemande) => Promise<void>,
        preparer: (ligne: LigneDemande) => Promise<() => void>,
      ) => {
        preparerConsommation = preparer;
        executerConfirmation = executer;
      },
      obtenir: () => filePda,
      pourAnnulation: () => filePda ?? derniereFilePda,
      synchroniser: () => {
        basculePda = basculePda.then(async () => {
          const actif = () =>
            config.modeHost.actif && config.modeHost.pda && !!config.modeHost.relais;
          if (filePda && (!actif() || relaisPda !== config.modeHost.relais)) {
            await filePda.arreter();
            filePda = null;
          }
          if (!filePda && actif()) {
            relaisPda = config.modeHost.relais;
            filePda = new FilePda({
              db: opened,
              registre: new RegistrePda(opened, (type, donnees) =>
                log(`${type} ${JSON.stringify(donnees)}`),
              ),
              fournisseur: fournisseurPda,
              relais: new ClientRelais({
                relais: relaisPda!,
                fournisseur: fournisseurPda,
                journal: log,
              }),
              actif,
              contexte: () => {
                const nom = modeHost.nomLu();
                // D176 : Serve expose le port local des appareils en HTTPS public 443.
                return nom?.endsWith('.ts.net') ? { origine: `https://${nom}`, rpId: nom } : null;
              },
              journal: (type, donnees) => log(`${type} ${JSON.stringify(donnees)}`),
              signaler: () => signalerPda(),
              executer: (ligne) => executerConfirmation!(ligne),
              preparerConsommation: (ligne) => preparerConsommation!(ligne),
            });
            derniereFilePda = filePda;
          }
        });
        return basculePda;
      },
    };
    const app = await buildServer({
      bwrapVersion: bwrap?.version ?? 'off',
      commandant,
      clePda: fournisseurPda,
      pda,
      webRoot,
      modeHost,
      onRoute: opts.onRoute,
      hotesPrives: config.hotesPrives,
      config,
      auth,
      db: opened,
      store,
      agents,
      memory,
      boucle,
      memoryProposals: proposals,
      paths,
      structural,
      indexer,
      mesh,
      meshes,
      board,
      swarph,
      requestStop: opts.onStopRequested,
      requestUpdate: opts.onUpdateRequested,
      requestCycle: opts.onCycleRequested,
      updates: () => updates?.status() ?? null,
      updateError: opts.updateError,
      install: () => install,
      devOrigin,
      remote: opts.remote,
      remoteBins: opts.remoteBins,
      logger: opts.logger,
      artefacts: { jetons: jetonsArtefacts, etat: etatArtefacts },
      tailscaleExec: opts.tailscaleExec,
    });
    try {
      await app.listen({ host: config.host, port: config.port });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new AidPortInUse(config.port);
      throw err;
    }
    const horlogeBoucle = setInterval(() => void boucle.tic().catch(journalBoucle), 1_000);
    horlogeBoucle.unref();
    const port = (app.server.address() as AddressInfo).port;
    livePort = port;
    // un port occupé n'empêche pas le daemon de démarrer : l'onglet et `aid doctor` le disent
    serveurArtefacts = await ouvrirServeurArtefacts({
      port: portArtefacts(config),
      portDaemon: () => livePort,
      jetons: jetonsArtefacts,
      logger: opts.logger,
    });
    if (!serveurArtefacts.disponible) log(`artefacts indisponibles : ${serveurArtefacts.raison}`);
    // un port occupé n'empêche pas non plus le daemon de démarrer : GET /api/host et doctor le disent
    if (config.modeHost.actif) await modeHost.demarrer();
    await commandant.demarrer();
    writeFileSync(
      paths.daemonJson,
      JSON.stringify({
        pid: process.pid,
        port,
        token: auth.adminToken,
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    // en tâche de fond : ne bloque jamais le démarrage (même esprit que UpdateWatcher ci-dessus).
    void resumeFromManifest(agents, paths);
    // 08.8 : même esprit — le moteur rattrape chaque sujet en tâche de fond, un à la fois
    void rattraperIndex({ db: opened, store, engine: structural, indexer, log });
    const declencheurPush = creerDeclencheur({
      compterPda: () =>
        config.modeHost.actif && config.modeHost.pda
          ? (
              opened
                .prepare("SELECT COUNT(*) AS n FROM pda_demandes WHERE etat = 'ouverte'")
                .get() as { n: number }
            ).n
          : 0,
      db: opened,
      store,
      actif: () => config.modeHost.actif && config.modeHost.push,
      log,
      envoi: () => ({ clesVapid: modeHost.fournisseurPush!.obtenir() }),
    });
    signalerPda = declencheurPush.signaler;
    await pda.synchroniser();
    if (config.memory.capture.enabled && !chatModel) {
      log("capture allumée sans modèle d'entretien");
    }
    const observerCapture = (event: StoredEvent) => {
      if (chatModel) onMemoryEvent(event, { config: config.memory.capture, jobs, log });
    };
    store.on('event', observerCapture);
    return {
      app,
      port,
      auth,
      db: opened,
      store,
      agents,
      memory,
      get mesh() {
        return meshes.principal?.mesh ?? null;
      },
      updates: () => updates?.status() ?? null,
      modeHost,
      async stop() {
        await commandant.arreter();
        await basculePda;
        await filePda?.arreter();
        store.off('event', observerCapture);
        await declencheurPush.arreter();
        await meshes.arreter();
        clearInterval(horlogeBoucle);
        await boucle.fermer();
        await agents.stopAll('daemon_stop', 5000);
        agents.dispose();
        updates?.dispose();
        if (maintenanceTimer) clearInterval(maintenanceTimer);
        await maintenanceTick;
        await worker?.stop();
        await mirror.flush();
        if (serveurArtefacts?.disponible) await serveurArtefacts.app.close();
        // l'arrêt du daemon ferme le port, sans couper les accès : ils sont en base, 8 h au plus
        await modeHost.arreter({ couper: false });
        await app.close();
        opened.close();
        rmSync(paths.daemonJson, { force: true });
        lock.release();
      },
    };
  } catch (err) {
    db?.close();
    lock.release();
    throw err;
  }
}
