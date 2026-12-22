import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/*
 * Acceptation du 77.5.2 : le service de statut transmet `signature` de la configuration au
 * publieur des dépôts inscrits (D77.5-ae, D77.5-af). Sans `signature`, le publieur ne reçoit
 * aucune clé de signature et publie comme aujourd'hui.
 */

const { superviser, publieur, publieurDepots } = vi.hoisted(() => ({
  superviser: vi.fn(),
  publieur: vi.fn(),
  publieurDepots: vi.fn(),
}));
vi.mock('../../ci/superviseur.js', () => ({ superviser }));
vi.mock('../../ci/publieur.js', () => ({ publieur }));
vi.mock('../../ci/publieur-depots.js', () => ({ publieurDepots }));

const modules = import.meta.glob('../../ci/entree-*.ts');
let dossier: string;
let ecouteurs: NodeJS.SignalsListener[];
let codeInitial: typeof process.exitCode;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  ecouteurs = process.listeners('SIGTERM');
  codeInitial = process.exitCode;
  dossier = await mkdtemp(join(tmpdir(), 'aid-ci-entree-signature-'));
  vi.stubEnv('AID_CI_CONFIG', join(dossier, 'config.json'));
  for (const boucle of [superviser, publieur, publieurDepots]) {
    boucle.mockResolvedValue(undefined);
  }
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

async function demarrer(champs: Record<string, unknown>) {
  await writeFile(
    join(dossier, 'config.json'),
    JSON.stringify({
      depot: 'https://example.com/exemple/projet.git',
      api: 'https://example.com/api/',
      appId: 982341,
      installationId: 982342,
      cle: join(dossier, 'cle-fictive.pem'),
      travail: join(dossier, 'travail'),
      resultats: join(dossier, 'resultats'),
      depots: [{ id: 'depot-test', url: 'https://example.com/exemple/depot-test.git' }],
      ...champs,
    }),
  );
  const importer = modules['../../ci/entree-statut.ts'];
  expect(importer).toBeTypeOf('function');
  await importer!();
  await vi.waitFor(() => expect(publieurDepots).toHaveBeenCalledOnce());
  return publieurDepots.mock.calls[0]![0] as Record<string, unknown>;
}

it('transmet signature au publieur des dépôts inscrits', async () => {
  const recu = await demarrer({ signature: '/etc/aid-ci/verdict_ed25519' });
  expect(recu.signature).toBe('/etc/aid-ci/verdict_ed25519');
  expect(recu.cle).toBe(join(dossier, 'cle-fictive.pem'));
});

it('sans signature, le publieur des dépôts inscrits ne reçoit aucune clé de signature', async () => {
  const recu = await demarrer({});
  expect(recu.signature).toBeUndefined();
});
