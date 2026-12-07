import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { CODE_PANNE_HOTE, JOBS } from '../../ci/jobs.js';

const metadonnees = [
  ['contrat-cli', 'contrat-cli', 'node22', 'base', false, 1000, 15],
  ['isolation', 'isolation', 'node22', 'proc', false, 1000, 15],
  ['gate-22', 'gate (node 22)', 'node22', 'proc', false, 1000, 30],
  ['gate-24', 'gate (node 24)', 'node24', 'proc', false, 1000, 30],
  ['labo', 'labo serveur', 'labo', 'proc', true, 0, 20],
  ['e2e', 'e2e', 'node22', 'proc', false, 1000, 45],
].map(([cle, nomCheck, image, palier, tun, uidInterne, delaiMinutes]) => ({
  cle,
  nomCheck,
  image,
  palier,
  tun,
  uidInterne,
  delaiMinutes,
}));

describe('table des jobs installée (DM130–DM132)', () => {
  it('reprend les six checks dans leur ordre et avec leurs paramètres', () => {
    expect(JOBS).toMatchObject(metadonnees);
  }, 1000);

  it('commence chaque job par npm ci et ne demande aucun paquet système', () => {
    for (const job of JOBS) {
      expect(job.env, job.cle).toEqual(expect.any(Object));
      expect(job.etapes[0], job.cle).toBe('npm ci');
      expect(job.etapes.join('\n'), job.cle).not.toMatch(/\b(?:apt-get|sudo)\b/);
    }
  }, 1000);

  it('lance les gates, le test d’isolation et le labo', () => {
    const [, isolation, gate22, gate24, labo] = JOBS;
    expect(gate22?.etapes).toContain('npm run gate');
    expect(gate24?.etapes).toContain('npm run gate');
    expect(isolation?.etapes).toContain('npx vitest run test/isolation');
    expect(isolation?.env).toMatchObject({ AID_BWRAP_REQUIS: '1' });
    expect(labo?.etapes).toContain('npm run gate:labo');
  }, 1000);

  it('installe Chromium sans ses dépendances système avant le gate e2e', () => {
    const [, , , , , e2e] = JOBS;
    const etapes: readonly string[] = e2e?.etapes ?? [];
    expect(etapes).toContain('npm run gate:e2e');
    expect(etapes.indexOf('npx playwright install chromium')).toBeGreaterThan(0);
    expect(etapes.indexOf('npx playwright install chromium')).toBeLessThan(
      etapes.indexOf('npm run gate:e2e'),
    );
    expect(etapes.join('\n')).not.toContain('--with-deps');
  }, 1000);

  it('installe les CLI aux versions figées avant le test du contrat', () => {
    const [contrat] = JOBS;
    const etapes: readonly string[] = contrat?.etapes ?? [];
    const commande = 'npx vitest run test/avis-contrat-cli.test.ts';
    expect(etapes).toContain(commande);
    const installations = etapes.slice(1, etapes.indexOf(commande)).join('\n');
    expect(installations).toMatch(/\bnpm (?:install|i) [^\n]*@openai\/codex@0\.172\.0(?=["'\s]|$)/);
    expect(installations).toMatch(/\binstall [^\n]*uv==0\.12\.19(?=["'\s]|$)/);
    expect(installations).toMatch(/\btool install [^\n]*mistral-vibe==3\.1\.5(?=["'\s]|$)/);
    expect(contrat?.env).toMatchObject({ AID_CONTRAT_CLI: '1' });
  }, 1000);

  it('réserve le code 86 aux pannes de l’hôte', () => {
    expect(CODE_PANNE_HOTE).toBe(86);
  }, 1000);
});

it('déclare exactement les noms des jobs dans agent.yml (DM139)', async () => {
  const manifeste = parse(await readFile(new URL('../../agent.yml', import.meta.url), 'utf8'));
  expect(manifeste.boucle?.checks_attendus).toEqual(JOBS.map(({ nomCheck }) => nomCheck));
});
