import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nomInstanceDepot } from '../../ci/instance.js';

const { lancer, superviser, publieur } = vi.hoisted(() => ({
  lancer: vi.fn(),
  superviser: vi.fn(),
  publieur: vi.fn(),
}));
vi.mock('../../ci/lanceur.js', () => ({ lancer }));
vi.mock('../../ci/superviseur.js', () => ({ superviser }));
vi.mock('../../ci/publieur.js', () => ({ publieur }));

const modules = import.meta.glob('../../ci/entree-*.ts');
const instance = `${'a'.repeat(40)}-gate-22`;
let dossier: string;
let configuration: Record<string, string | number>;
let ecouteurs: NodeJS.SignalsListener[];
let codeInitial: typeof process.exitCode;

function charger(entree: string) {
  const chemin = `../../ci/entree-${entree}.ts`;
  const importer = modules[chemin];
  expect(importer, `Point d’entrée attendu dans ${chemin}`).toBeTypeOf('function');
  return importer!();
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  ecouteurs = process.listeners('SIGTERM');
  codeInitial = process.exitCode;
  dossier = await mkdtemp(join(tmpdir(), 'aid-ci-entree-'));
  configuration = {
    depot: 'https://example.com/exemple/projet.git',
    api: 'https://example.com/api/',
    appId: 982341,
    installationId: 982342,
    cle: join(dossier, 'cle-fictive.pem'),
    travail: join(dossier, 'travail'),
    resultats: join(dossier, 'resultats'),
  };
  vi.stubEnv('AID_CI_CONFIG', join(dossier, 'config.json'));
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    process.exitCode = code;
    return undefined as never;
  });
});

afterEach(async () => {
  for (const ecouteur of process.listeners('SIGTERM')) {
    if (!ecouteurs.includes(ecouteur)) process.removeListener('SIGTERM', ecouteur);
  }
  process.exitCode = codeInitial;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dossier, { recursive: true, force: true });
});

async function ecrireConfig() {
  await writeFile(join(dossier, 'config.json'), JSON.stringify(configuration));
}

it('transmet la seule instance au lanceur et reprend son code de sortie', async () => {
  const argv = process.argv;
  process.argv = [process.execPath, 'lanceur.mjs', instance];
  lancer.mockResolvedValue(17);
  try {
    await ecrireConfig();
    await charger('lanceur');
    await vi.waitFor(() => expect(process.exitCode).toBe(17));
    expect(lancer).toHaveBeenCalledExactlyOnceWith(
      instance,
      expect.objectContaining({ depot: configuration.depot, travail: configuration.travail }),
    );
  } finally {
    process.argv = argv;
  }
});

it('transmet au lanceur une instance de dépôt inscrit avec les dépôts de la configuration, sans la rejeter à l’entrée (77.4.2)', async () => {
  const argv = process.argv;
  const instanceDepot = nomInstanceDepot({
    depot: 'depot-test',
    tete: 'c'.repeat(40),
    main: 'd'.repeat(40),
    job: 'depot-job',
  });
  process.argv = [process.execPath, 'lanceur.mjs', instanceDepot];
  const erreur = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  lancer.mockResolvedValue(86);
  try {
    await writeFile(
      join(dossier, 'config.json'),
      JSON.stringify({
        ...configuration,
        depots: [{ id: 'depot-test', url: 'https://example.com/exemple/depot-test.git' }],
      }),
    );
    await charger('lanceur');
    await vi.waitFor(() => expect(process.exitCode).toBe(86));
    expect(lancer).toHaveBeenCalledExactlyOnceWith(
      instanceDepot,
      expect.objectContaining({
        depots: expect.arrayContaining([expect.objectContaining({ id: 'depot-test' })]),
      }),
    );
    expect(erreur).not.toHaveBeenCalledWith('Instance de CI invalide');
  } finally {
    process.argv = argv;
  }
});

it('déduit les chemins du compte et ignore le répertoire fourni par l’environnement', async () => {
  const argv = process.argv;
  process.argv = [process.execPath, 'lanceur.mjs', instance];
  const temoin = join(dossier, 'repertoire-fictif');
  vi.stubEnv('XDG_RUNTIME_DIR', temoin);
  vi.stubEnv('HOME', temoin);
  lancer.mockResolvedValue(0);
  try {
    await ecrireConfig();
    await charger('lanceur');
    await vi.waitFor(() => expect(lancer).toHaveBeenCalledOnce());
    const options = lancer.mock.calls[0]![1];
    expect(options.repertoireExecution).toBe(`/run/user/${process.getuid!()}`);
    expect(options.repertoireExecution).not.toBe(temoin);
    expect(isAbsolute(options.domicile)).toBe(true);
    expect(options.domicile).toBe(userInfo().homedir);
  } finally {
    process.argv = argv;
  }
});

it('refuse un argument excédentaire avant de lancer le job', async () => {
  const argv = process.argv;
  process.argv = [process.execPath, 'lanceur.mjs', instance, 'en-trop'];
  try {
    await ecrireConfig();
    await charger('lanceur');
    await vi.waitFor(() => expect(process.exitCode).toBe(86));
    expect(lancer).not.toHaveBeenCalled();
  } finally {
    process.argv = argv;
  }
});

it('démarre les deux boucles et attend leur arrêt après SIGTERM', async () => {
  await ecrireConfig();
  const signaux: AbortSignal[] = [];
  const arrets: Array<() => void> = [];
  const boucle = (_config: unknown, signal: AbortSignal) => {
    signaux.push(signal);
    return new Promise<void>((resoudre) => arrets.push(resoudre));
  };
  superviser.mockImplementation(boucle);
  publieur.mockImplementation(boucle);

  const chargement = charger('statut');
  try {
    await vi.waitFor(() => expect(signaux).toHaveLength(2));
    expect(signaux[0]).toBeInstanceOf(AbortSignal);
    expect(signaux[0]).toBe(signaux[1]);
    expect(signaux[0]!.aborted).toBe(false);
    expect(superviser).toHaveBeenCalledOnce();
    expect(publieur).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        api: configuration.api,
        appId: configuration.appId,
        installationId: configuration.installationId,
        cle: configuration.cle,
        resultats: configuration.resultats,
      }),
      signaux[0],
    );

    const nouveaux = process.listeners('SIGTERM').filter((fn) => !ecouteurs.includes(fn));
    expect(nouveaux).toHaveLength(1);
    // Appelle le gestionnaire du point d’entrée sans signaler le worker Vitest.
    nouveaux[0]!('SIGTERM');
    expect(signaux.every((signal) => signal.aborted)).toBe(true);
    expect(process.exit).not.toHaveBeenCalled();
  } finally {
    for (const arreter of arrets) arreter();
    await chargement;
  }
  expect(process.exitCode ?? 0).toBe(0);
});

it.each([true, false])('transmet essai=%s au publieur', async (essai) => {
  await writeFile(join(dossier, 'config.json'), JSON.stringify({ ...configuration, essai }));
  await charger('statut');

  expect(publieur).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ essai }),
    expect.any(AbortSignal),
  );
});

it.each([{ essai: 'true' }, { essai: null }, { essai: true, inconnu: true }])(
  'refuse les champs facultatifs invalides : %j',
  async (champs) => {
    await writeFile(join(dossier, 'config.json'), JSON.stringify({ ...configuration, ...champs }));
    await charger('statut');

    expect(process.exitCode).toBe(1);
    expect(publieur).not.toHaveBeenCalled();
  },
);
