import { blocPlanAid } from '../test/boucle/plan-aid.js';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { makeOriginAndClone } from '../test/helpers/git.js';
import type { EtatBoucle } from '../src/daemon/boucle/etat.js';
import { poserOrigineBoucle, poserTemoinGitBoucle } from '../test/boucle/temoin-git.js';
import { capturerBoutons } from './captures-boutons.js';
import { createTopic, registerWorkspace, state } from './helpers.js';
import { expect, type Browser, type Page, test } from './test.js';

const cli = join(import.meta.dirname, '../dist/cli/aid.js');
const faux = join(import.meta.dirname, '../test/fixtures/faux-agent-boucle.mjs');
const port = Number(
  process.env.AID_E2E_BOUCLE_PORT ?? Number(process.env.AID_E2E_PORT ?? 4871) + 12,
);

async function commande(
  page: Page,
  url: string,
  corps: Record<string, string> = {},
  methode = 'POST',
) {
  return page.evaluate(
    async ({ url, corps, methode }) =>
      (
        await fetch(url, {
          method: methode,
          headers: { 'content-type': 'application/json', 'x-aid-cockpit': '1' },
          body: JSON.stringify(corps),
        })
      ).status,
    { url, corps, methode },
  );
}

async function verifierVueBoucle(
  browser: Browser,
  demande?: string,
  decouverte = false,
  validation?: 'directe' | 'avec-correction',
) {
  const dossier = realpathSync(mkdtempSync(join(tmpdir(), 'aid-e2e-boucle-')));
  const env = {
    ...process.env,
    AID_HOME: dossier,
    HOME: dossier,
    AID_NO_BROWSER: '1',
    SHELL: '/bin/sh',
    PATH: `${dossier}${delimiter}${process.env.PATH ?? ''}`,
  };
  const contexte = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await contexte.newPage();
  let demarre = false;

  try {
    writeFileSync(
      join(dossier, 'config.yaml'),
      `port: ${port}\nagents:\n  transport: stream\nmemory:\n  embeddings:\n    provider: off\nstructural:\n  engine: off\n`,
    );
    for (const nom of ['claude', 'codex']) {
      writeFileSync(
        join(dossier, nom),
        `#!/bin/sh\nexec "${process.execPath}" "${faux}" "${dossier}" "$@"\n`,
        { mode: 0o700 },
      );
    }
    const { clone: depot } = makeOriginAndClone(dossier, { name: 'depot-boucle-fictif' });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: depot });
    writeFileSync(
      join(depot, 'agent.yml'),
      'project: { namespace: aid }\nphases: [plan, dev, review]\ncapabilities: { dev_agent: claude, review_agent: claude }\ngates: { gate: "exit 0" }\n',
    );
    git('add', 'agent.yml');
    git(
      '-c',
      'user.name=Auteur fictif',
      '-c',
      'user.email=auteur@example.com',
      'commit',
      '-qm',
      'Manifeste',
    );
    git('push', '-q', 'origin', 'HEAD');

    env.PATH = poserTemoinGitBoucle(dossier, depot, undefined, env.PATH).chemin;
    execFileSync(process.execPath, [cli], { env, timeout: 40_000 });
    demarre = true;
    const info = JSON.parse(readFileSync(join(dossier, 'daemon.json'), 'utf8')) as {
      token: string;
    };
    await page.goto(`http://127.0.0.1:${port}/?token=${encodeURIComponent(info.token)}`);

    await registerWorkspace(page, depot);
    const sujetId = await createTopic(page, 'Sujet boucle fictif');
    poserOrigineBoucle(depot);
    const sujet = (await state(page)).topics.find(({ id }) => id === sujetId);
    if (!sujet || !('slug' in sujet) || typeof sujet.slug !== 'string') {
      throw new Error('Slug du sujet fictif absent');
    }
    const url = `/api/topics/${sujetId}/boucle`;
    const bouton = (id: string, libelle: string) =>
      page
        .getByRole('button', { name: libelle, exact: true })
        .and(page.getByTestId(`boucle-${id}`));
    const phase = page.getByTestId('boucle-phase');
    const verifierPhase = async (valeur: EtatBoucle['phase'], libelle: string) => {
      await expect(phase).toHaveText(libelle);
      const resultat = await page.request.get(new URL(url, page.url()).href, {
        headers: { 'x-aid-cockpit': '1' },
      });
      expect(resultat.ok()).toBe(true);
      expect(await resultat.json()).toMatchObject({ phase: valeur });
    };

    async function refuserPuisCliquer(id: string, libelle: string, suffixe: string) {
      const cible = bouton(id, libelle);
      await expect(cible).toHaveAttribute('data-node', `boucle-${id}`);
      await expect(cible).toBeEnabled();
      expect(await commande(page, '/api/confirmations/armer')).toBe(200);
      const refus = page.waitForResponse(
        (r) => new URL(r.url()).pathname === url + suffixe && r.request().method() === 'POST',
      );
      await cible.click();
      expect((await refus).status()).toBe(409);
      await expect(page.getByText(/confirmation_impossible|Allume le PDA/)).toBeVisible();
      expect(await commande(page, '/api/confirmations/desarmer', { phrase: 'DÉSARMER' })).toBe(200);
      await expect(cible).toBeEnabled();
      await cible.click();
    }

    const onglet = bouton('ouvrir', 'Boucle');
    await expect(onglet).toHaveAttribute('data-node', 'boucle-ouvrir');
    await onglet.click();
    await capturerBoutons(
      page,
      demande === undefined ? 'boucle-vide' : 'boucle-demande-lancement',
      bouton('lancer', 'Lancer'),
    );
    if (demande !== undefined) {
      const champ = page.getByRole('textbox', { name: 'Demande' });
      await expect(champ).toHaveAttribute('data-node', /.+/);
      await champ.click();
      const demandeRefusee = 'Consulter note-privee.aid-e2e.ts.net.';
      await champ.fill(demandeRefusee);
      const lancer = bouton('lancer', 'Lancer');
      await expect(lancer).toBeEnabled();
      const reponse = page.waitForResponse(
        (r) => new URL(r.url()).pathname === url && r.request().method() === 'POST',
      );
      await lancer.click();
      const refus = await reponse;
      expect(refus.status()).toBe(400);
      expect(await refus.json()).toMatchObject({ erreur: 'demande_refusee', classe: 'hôte privé' });
      const alerte = page.getByRole('alert').filter({ hasText: 'Demande refusée : hôte privé' });
      await expect(alerte).toBeVisible();
      await expect(champ).toHaveValue(demandeRefusee);
      const lecture = await page.request.get(new URL(url, page.url()).href, {
        headers: { 'x-aid-cockpit': '1' },
      });
      expect(lecture.ok()).toBe(true);
      expect(await lecture.json()).toMatchObject({ phase: null });
      await capturerBoutons(page, 'boucle-demande-refusee', alerte);
      await champ.fill(demande);
    }
    await refuserPuisCliquer('lancer', 'Lancer', '');
    if (validation) {
      const texte = '# Carnet fictif\n<b>Découverte brute</b> et **détails**\n';
      const bloc = {
        schema: 'aid-decouverte/1',
        integration: [],
        reutilisable: [],
        decisions: [],
        incertitudes: [],
        questions: [],
      };
      const assembler = (champs: object) =>
        texte + '```aid-decouverte\n' + JSON.stringify({ ...bloc, ...champs }) + '\n```';
      const initiale = assembler({});
      const lire = async () => {
        const resultat = await page.request.get(new URL(url, page.url()).href, {
          headers: { 'x-aid-cockpit': '1' },
        });
        expect(resultat.ok()).toBe(true);
        return resultat.json();
      };
      await expect.poll(async () => (await lire()).phase).toBe('decouverte');
      writeFileSync(join(dossier, 'decouverte-a-rendre.json'), initiale);
      await expect.poll(async () => (await lire()).phase).not.toBe('decouverte');
      const vue = await lire();
      if (vue.phase === 'plan') {
        await expect(phase).toHaveText('Plan');
        await capturerBoutons(page, `boucle-${validation}-plan-sans-arret`, phase);
      }
      expect(vue).toMatchObject({ phase: 'attente_decouverte', decouverte: initiale, plan: null });
      await expect(phase).toHaveText('Découverte à valider');

      const contenu = page.getByText(initiale.replace(/\s+/g, ' '), { exact: true });
      await expect(contenu).toBeVisible();
      await expect(contenu.locator('b, strong')).toHaveCount(0);
      const libelle = 'Valider la découverte';
      const cible = page
        .getByRole('button', { name: libelle, exact: true })
        .and(page.locator('[data-node="boucle-valider-decouverte"]'));
      await expect(cible).toBeEnabled();
      await capturerBoutons(page, 'boucle-attente-decouverte', cible);

      const suffixe = '/valider-decouverte';
      const cliquer = async () => {
        const reponse = page.waitForResponse(
          (r) => new URL(r.url()).pathname === url + suffixe && r.request().method() === 'POST',
        );
        await cible.click();
        return reponse;
      };

      let attendue = initiale;
      if (validation === 'avec-correction') {
        const routeMemoire = `/api/memory/pages/aid/decouverte/${sujet.slug}`;
        const corriger = async (text: string) => {
          expect(await commande(page, routeMemoire, { text, mode: 'force' }, 'PUT')).toBe(200);
        };
        await corriger(assembler({ integration: [{ texte: 'Une note sans source.' }] }));
        const refus = await cliquer();
        expect(refus.status()).toBe(409);
        const probleme = 'integration[1] : source absente ou invalide.';
        expect(await refus.text()).toContain(probleme);
        const alerte = page.getByRole('alert').filter({ hasText: probleme });
        await expect(alerte).toBeVisible();
        const [positionAlerte, positionBouton] = await Promise.all([
          alerte.boundingBox(),
          cible.boundingBox(),
        ]);
        expect(positionAlerte).not.toBeNull();
        expect(positionBouton).not.toBeNull();
        const ecartVertical = Math.max(
          positionBouton!.y - positionAlerte!.y - positionAlerte!.height,
          positionAlerte!.y - positionBouton!.y - positionBouton!.height,
        );
        expect(ecartVertical).toBeLessThanOrEqual(160);
        await expect(phase).toHaveText('Découverte à valider');
        expect(await lire()).toMatchObject({ phase: 'attente_decouverte', plan: null });
        await capturerBoutons(page, 'boucle-validation-decouverte-refusee', cible);
        attendue = assembler({
          integration: [
            { texte: 'Manifeste fictif.', source: { type: 'chemin', ref: 'agent.yml' } },
          ],
        });
        await corriger(attendue);
      } else {
        expect(await commande(page, '/api/confirmations/armer')).toBe(200);
        const refus = await cliquer();
        expect(refus.status()).toBe(409);
        expect(await refus.json()).toMatchObject({ error: 'confirmation_impossible' });
        expect(await lire()).toMatchObject({ phase: 'attente_decouverte', plan: null });
        expect(await commande(page, '/api/confirmations/desarmer', { phrase: 'DÉSARMER' })).toBe(
          200,
        );
      }

      await expect(cible).toBeEnabled();
      expect((await cliquer()).status()).toBe(200);
      await verifierPhase('plan', 'Plan');
      expect(await lire()).toMatchObject({
        decouverte: attendue,
        etapeCourante: { type: 'plan' },
        mesures: { interventionsHumaines: 1 },
      });
      await capturerBoutons(page, 'boucle-plan-apres-validation', phase);
      return;
    }
    if (decouverte) {
      const lire = async () => {
        const resultat = await page.request.get(new URL(url, page.url()).href, {
          headers: { 'x-aid-cockpit': '1' },
        });
        expect(resultat.ok()).toBe(true);
        return resultat.json();
      };
      await expect.poll(async () => (await lire()).phase).toBe('decouverte');
      await expect(phase).toHaveText('Découverte');
      await capturerBoutons(page, 'boucle-decouverte', phase);
      const questions = ['Quel format faut-il ?', 'Quel public doit lire le carnet ?'];
      const schema = {
        schema: 'aid-decouverte/1',
        integration: [],
        reutilisable: [],
        decisions: [],
        incertitudes: [],
        questions: questions.map((texte) => ({ texte })),
      };
      const resultat = [
        '# Découverte du carnet',
        '```aid-decouverte',
        JSON.stringify(schema),
        '```',
      ].join('\n');
      writeFileSync(join(dossier, 'decouverte-a-rendre.json'), resultat);
      await verifierPhase('escalade', 'Escalade');
      expect(await lire()).toMatchObject({
        decouverte: resultat,
        escalade: { raison: 'questions_decouverte', constats: questions },
        mesures: { interventionsHumaines: 0 },
      });
      for (const question of questions)
        await expect(page.getByText(question, { exact: true })).toBeVisible();

      const champ = page.getByRole('textbox', { name: 'Réponse' });
      const envoyer = bouton('envoyer-reponse', 'Envoyer la réponse');
      await expect(champ).toHaveAttribute('data-node', 'boucle-reponse');
      await expect(envoyer).toHaveAttribute('data-node', 'boucle-envoyer-reponse');
      await expect(envoyer).toBeDisabled();
      await champ.click();
      const reponsePrivee = 'Consulter carnet-prive.aid-e2e.ts.net.';
      await champ.fill(reponsePrivee);
      await expect(envoyer).toBeEnabled();
      await capturerBoutons(page, 'boucle-decouverte-questions', envoyer);
      const attendreReponse = () =>
        page.waitForResponse(
          (r) => new URL(r.url()).pathname === url + '/reponse' && r.request().method() === 'POST',
        );
      const refus = attendreReponse();
      await envoyer.click();
      const rejet = await refus;
      expect(rejet.status()).toBe(400);
      expect(await rejet.json()).toMatchObject({ erreur: 'demande_refusee', classe: 'hôte privé' });
      const erreur = page.getByText(/demande[_ ]refus[ée]e|hôte privé/i);
      await expect(erreur).toBeVisible();
      await expect(champ).toHaveValue(reponsePrivee);
      expect(await lire()).toMatchObject({
        phase: 'escalade',
        escalade: { raison: 'questions_decouverte', constats: questions },
        mesures: { interventionsHumaines: 0 },
      });
      await capturerBoutons(page, 'boucle-decouverte-reponse-refusee', erreur);

      // Libère le prochain tour seulement après avoir observé l’état de reprise.
      unlinkSync(join(dossier, 'decouverte-a-rendre.json'));
      await champ.fill('Un tableau pour les lecteurs.');
      await expect(envoyer).toBeEnabled();
      const succes = attendreReponse();
      await envoyer.click();
      expect((await succes).status()).toBe(200);
      await expect(phase).toHaveText('Découverte');
      expect(await lire()).toMatchObject({
        phase: 'decouverte',
        escalade: null,
        etapeCourante: { type: 'decouverte', tentative: 2 },
        mesures: { interventionsHumaines: 1 },
      });
      await expect(champ).toHaveCount(0);
      return;
    }
    if (demande !== undefined) {
      writeFileSync(
        join(dossier, 'decouverte-a-rendre.json'),
        '```aid-decouverte\n{"schema":"aid-decouverte/1","integration":[],"reutilisable":[],"decisions":[],"incertitudes":[],"questions":[]}\n```',
      );
      await verifierPhase('attente_decouverte', 'Découverte à valider');
      expect(await commande(page, url + '/valider-decouverte')).toBe(200);
    }
    await verifierPhase('plan', 'Plan');

    if (demande !== undefined) {
      const texteDemande = page.getByText(demande, { exact: true });
      await expect(texteDemande).toBeVisible();
      await expect(texteDemande.locator('b, strong')).toHaveCount(0);
      const lecture = await page.request.get(new URL(url, page.url()).href, {
        headers: { 'x-aid-cockpit': '1' },
      });
      expect(lecture.ok()).toBe(true);
      expect(await lecture.json()).toMatchObject({ demande });
      await capturerBoutons(page, 'boucle-demande-affichee', texteDemande);
      return;
    }
    expect(await commande(page, url)).toBe(409);

    expect([200, 201]).toContain(
      await commande(
        page,
        `/api/memory/pages/aid/plan/${sujet.slug}`,
        {
          text: '## Point exemple\nPréparer une note.' + blocPlanAid(['note.txt']),
        },
        'PUT',
      ),
    );
    writeFileSync(join(dossier, 'plan-ecrit'), '');
    await verifierPhase('attente_go', 'En attente du GO');
    await capturerBoutons(page, 'boucle-attente-go', bouton('go', 'GO'));
    const resumeBloc = page.getByText('Bloc aid-plan', { exact: true });
    const jsonPlan = page
      .locator('details')
      .filter({ has: resumeBloc })
      .getByText(/"schema"/);
    await expect(jsonPlan).toBeHidden();
    await resumeBloc.click();
    await expect(jsonPlan).toBeVisible();
    await capturerBoutons(page, 'boucle-bloc-aid-plan-ouvert', resumeBloc);
    await resumeBloc.click();
    await expect(jsonPlan).toBeHidden();
    await verifierPhase('attente_go', 'En attente du GO');
    await refuserPuisCliquer('go', 'GO', '/go');
    await verifierPhase('escalade', 'Escalade');
    expect(await commande(page, `${url}/go`)).toBe(409);

    const reponse = page.getByLabel('Réponse').and(page.getByTestId('boucle-reponse'));
    await expect(reponse).toHaveAttribute('data-node', 'boucle-reponse');
    const envoyer = bouton('envoyer-reponse', 'Envoyer la réponse');
    await expect(envoyer).toBeDisabled();
    await reponse.click();
    await reponse.fill('Texte');
    await expect(page.getByText('Quel format ?')).toBeVisible();
    await capturerBoutons(page, 'boucle-escalade', envoyer);
    await refuserPuisCliquer('envoyer-reponse', 'Envoyer la réponse', '/reponse');
    await verifierPhase('dev', 'Dev');
    await expect.poll(() => existsSync(join(dossier, 'reponse-recue'))).toBe(true);
    await capturerBoutons(page, 'boucle-dev', bouton('arreter', 'Arrêter'));

    const pid = Number(readFileSync(join(dossier, 'dev-pid'), 'utf8'));
    await refuserPuisCliquer('arreter', 'Arrêter', '/arreter');
    await verifierPhase('arretee', 'Arrêtée');
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (erreur) {
          if ((erreur as NodeJS.ErrnoException).code !== 'ESRCH') throw erreur;
          return false;
        }
      })
      .toBe(false);
    await capturerBoutons(page, 'boucle-arretee', phase);
  } finally {
    try {
      await contexte.close();
      if (demarre)
        execFileSync(process.execPath, [cli, 'stop', '--force'], { env, timeout: 30_000 });
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  }
}

test('vue Boucle : chaque commande est active, affiche le refus du daemon, puis réussit', async ({
  browser,
}) => {
  await verifierVueBoucle(browser);
});

test('vue Boucle : lance avec une demande, puis affiche son texte brut', async ({ browser }) => {
  await verifierVueBoucle(browser, '<b>x</b> et **y**');
});

test('vue Boucle : affiche les questions de découverte, puis refuse et accepte la réponse de l’humain', async ({
  browser,
}) => {
  await verifierVueBoucle(browser, 'Recenser les notes fictives.', true);
});

test('vue Boucle : la validation de découverte demande confirmation puis lance le plan', async ({
  browser,
}) => {
  await verifierVueBoucle(browser, 'Recenser les notes fictives.', false, 'directe');
});

test('vue Boucle : une découverte modifiée en mémoire est refusée puis validée après correction', async ({
  browser,
}) => {
  await verifierVueBoucle(browser, 'Recenser les notes fictives.', false, 'avec-correction');
});
