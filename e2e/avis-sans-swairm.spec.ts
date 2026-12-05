import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { node } from './helpers.js';
import { expect, test, type Page } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');
const fournisseurs = join(import.meta.dirname, '../test/fixtures/fake-avis');
const question = '1. Faut-il vérifier les tests ?\n2. Faut-il livrer maintenant ?';

async function capturer(page: Page, ecran: string) {
  const dossier = process.env.AID_E2E_CAPTURES;
  if (!dossier) return;
  const taille = page.viewportSize()!;
  try {
    for (const [width, height] of [
      [1280, 800],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.screenshot({
        path: join(dossier, `avis-sans-swairm-${ecran}-${width}x${height}.png`),
      });
    }
  } finally {
    await page.setViewportSize(taille);
  }
}

test('sans binaire Swairm, le formulaire permet de retenter après un refus et affiche l’accord', async ({
  browser,
}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aid-e2e-avis-')));
  const port = Number(process.env.AID_E2E_PORT ?? 4871) + 25;
  const env = {
    ...process.env,
    HOME: home,
    AID_HOME: home,
    AID_NO_BROWSER: '1',
    SHELL: '/bin/sh',
    PATH: `${fournisseurs}${delimiter}${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: home,
  };
  const contexte = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let demarre = false;
  try {
    writeFileSync(
      join(home, 'config.yaml'),
      `port: ${port}\nhotesPrives: [example.com]\nmemory:\n  embeddings:\n    provider: off\n`,
      { mode: 0o600 },
    );
    writeFileSync(join(home, 'avis-mode'), 'partage');
    execFileSync(process.execPath, [cli], { env, timeout: 40_000 });
    demarre = true;
    const { token } = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8'));
    const page = await contexte.newPage();
    await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
    await expect(node(page, '1-1.barre.marque')).toBeVisible();
    await page.goto(`http://127.0.0.1:${port}/swarph`);
    await expect(page.getByRole('heading', { name: 'Connecter cet A-I-D à swarph' })).toBeVisible();
    await capturer(page, 'ecran');

    const ouvrir = node(page, 'swarph.ask');
    await expect(ouvrir).toBeEnabled();
    await ouvrir.click();
    const boite = page.getByRole('dialog', { name: 'Demander N avis' });
    const champ = boite.getByRole('textbox', { name: 'Question', exact: true });
    const envoyer = boite.getByRole('button', { name: 'Envoyer' });
    const fermer = boite.getByRole('button', { name: 'Fermer', exact: true });
    const retourDemande = () =>
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === '/api/avis' && r.request().method() === 'POST',
      );
    const lireListe = () =>
      page.evaluate(async () => {
        const reponse = await fetch('/api/avis');
        return { statut: reponse.status, ...(await reponse.json()) };
      });

    await expect(envoyer).toBeDisabled();
    await champ.fill('Faut-il vérifier example.com ?');
    await expect(envoyer).toBeEnabled();
    const refus = retourDemande();
    await envoyer.click();
    expect(await (await refus).json()).toMatchObject({ ok: false, kind: 'refusee' });
    await expect(boite.getByRole('status')).toHaveText('Question refusée : hôte privé');
    expect(await lireListe()).toMatchObject({
      statut: 200,
      ok: true,
      data: { format: 'aid-avis-liste/1', demandes: [] },
    });
    await capturer(page, 'refus');

    await fermer.click();
    await expect(ouvrir).toBeEnabled();
    await ouvrir.click();
    await boite.getByRole('combobox', { name: 'N', exact: true }).selectOption('2');
    await champ.fill(question);
    await expect(envoyer).toBeEnabled();
    await capturer(page, 'formulaire');
    const retour = retourDemande();
    await envoyer.click();
    const resultat = await (await retour).json();
    expect(resultat).toMatchObject({ ok: true, data: { format: 'aid-avis/1', question } });

    const tableau = boite.getByRole('region', { name: 'Tableau des avis' });
    await expect(tableau.locator('tbody th')).toHaveText([
      '2. Faut-il livrer maintenant ?',
      '1. Faut-il vérifier les tests ?',
    ]);
    await expect(tableau.locator('tbody td:last-child')).toHaveText(['partage', 'unanime']);
    expect(await lireListe()).toMatchObject({
      statut: 200,
      ok: true,
      data: { demandes: [{ id: resultat.data.id, question }] },
    });
    await capturer(page, 'accord');

    await fermer.click();
    await node(page, `swarph.avis.ouvrir-${resultat.data.id}`).click();
    const archive = page.getByRole('dialog', { name: 'Avis archivés' });
    await expect(archive.locator('tbody td:last-child')).toHaveText(['partage', 'unanime']);
    await capturer(page, 'archive');
    await archive.getByRole('button', { name: 'Fermer', exact: true }).click();
    await expect(archive).toBeHidden();
  } finally {
    try {
      await contexte.close();
    } finally {
      try {
        if (demarre)
          execFileSync(process.execPath, [cli, 'stop', '--force'], { env, timeout: 30_000 });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  }
});
