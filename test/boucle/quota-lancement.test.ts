import { blocPlanAid } from './plan-aid.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { seedTopic, startTestDaemon, waitFor } from '../helpers/daemon.js';
import { commitFile, makeOriginAndClone, sh } from '../helpers/git.js';
import { citer, utiliserBac } from '../isolation-acceptation-temoins.js';
import { poserOrigineBoucle, poserTemoinGitBoucle } from './temoin-git.js';

const bac = utiliserBac();
const sujet = 'tp_1';

interface Lancement {
  agentId: string;
  argv: string[];
  env: Record<string, string>;
}

test.each([
  { premier: 'claude', report: 'codex', motif: 'rejected et sortie', etape: 'plan' },
  { premier: 'claude', report: 'codex', motif: 'rejected et résultat en erreur', etape: 'plan' },
  {
    premier: 'codex',
    report: 'claude',
    motif: 'fenêtre primaire à 100 % et sortie',
    etape: 'plan',
  },
  {
    premier: 'codex',
    report: 'claude',
    motif: 'fenêtre secondaire à 100 % et tour failed',
    etape: 'plan',
  },
  { premier: 'codex', report: 'claude', motif: 'refus RPC structuré', etape: 'plan' },
  { premier: 'claude', report: 'codex', motif: 'rejected et sortie', etape: 'dev' },
  { premier: 'codex', report: 'claude', motif: 'fenêtre primaire à 100 % et sortie', etape: 'dev' },
  {
    premier: 'claude',
    report: null,
    motif: 'rejected puis allowed sur la même fenêtre et sortie',
    etape: 'dev',
  },
] as const)(
  '$premier ($motif) : le daemon lance la seconde tentative de $etape avec la décision de quota attendue',
  async ({ premier, report, motif, etape }) => {
    const { racine } = bac();
    const { clone } = makeOriginAndClone(racine);
    commitFile(
      clone,
      'agent.yml',
      `project: { namespace: aid }
phases: [plan, dev, review]
capabilities: { dev_agent: ${premier}, review_agent: ${report ?? 'codex'} }
boucle: { echelle: [{ fournisseur: ${premier} }, { fournisseur: ${report ?? 'codex'} }] }
`,
    );
    sh(clone, 'push', '-q', 'origin', 'main');
    const worktree = join(racine, 'sujet');
    sh(clone, 'worktree', 'add', '-qb', 'feat/s', worktree, 'main');
    poserOrigineBoucle(worktree);
    const cheminGit = poserTemoinGitBoucle(racine, worktree).chemin;
    const journal = join(racine, 'lancements.jsonl');
    const temoin = join(racine, 'temoin.mjs');
    writeFileSync(
      temoin,
      `import { appendFileSync } from 'node:fs';
const env = { ...process.env };
const agentId = env.AID_AGENT;
for (const cle of ['AID_AGENT', 'AID_TOKEN', 'AID_RUN']) {
  if (cle in env) env[cle] = '<valeur par lancement>';
}
appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ agentId, argv: process.argv.slice(2), env }) + '\\n');
`,
    );
    writeFileSync(
      join(racine, 'bwrap'),
      `#!/bin/sh
if [ "$1" = --version ]; then echo 'bubblewrap test'; exit 0; fi
if [ "$#" -eq 9 ] && [ "$9" = /bin/true ]; then exit 0; fi
${citer(process.execPath)} ${citer(temoin)} "$@"
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$#" -gt 1 ] || exit 1
shift
exec "$@"
`,
      { mode: 0o700 },
    );

    const pilote = join(racine, 'pilote.mjs');
    writeFileSync(
      pilote,
      `import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [genre, ...args] = process.argv.slice(2);
if (args.includes('--version')) {
  console.log(genre === 'claude' ? '2.1.0' : 'codex-cli 0.166.0');
  process.exit(0);
}
const bloquer = genre === ${JSON.stringify(premier)};
const motif = ${JSON.stringify(motif)};
const retablirQuota = ${report === null};
const terminerPlan = ${JSON.stringify(etape === 'dev')} &&
  JSON.parse(readFileSync(${JSON.stringify(journal)}, 'utf8').split('\\n')[0]).agentId === process.env.AID_AGENT;
const plan = ${JSON.stringify('## 73.9 — Note fictive\nModifier la note.' + blocPlanAid(['note.md']))};
const fil = terminerPlan ? 'fil-plan-fictif' : 'fil-fictif';
let signale = false;
const envoyer = (message) => console.log(JSON.stringify(message));
const sortir = () => process.stdout.write('', () => process.exit(1));
for await (const ligne of createInterface({ input: process.stdin })) {
  const message = JSON.parse(ligne);
  if (genre === 'claude') {
    if (message.type !== 'user' || !bloquer || signale) continue;
    signale = true;
    if (terminerPlan) {
      envoyer({ type: 'result', subtype: 'success', result: plan });
      continue;
    }
    if (retablirQuota) {
      const lancements = readFileSync(${JSON.stringify(journal)}, 'utf8').trim().split('\\n');
      if (JSON.parse(lancements[1]).agentId !== process.env.AID_AGENT) continue;
    }
    envoyer({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
    });
    if (retablirQuota) {
      envoyer({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' },
      });
    }
    if (motif.endsWith('sortie')) sortir();
    else envoyer({ type: 'result', subtype: 'error_during_execution', is_error: true });
  } else if (message.id !== undefined) {
    const repondre = (result) => envoyer({ jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'thread/start') repondre({ thread: { id: fil } });
    else if (message.method === 'turn/start' && bloquer && !signale) {
      signale = true;
      if (terminerPlan) {
        const turn = { id: 'tour-plan-fictif', status: 'completed' };
        repondre({ turn });
        envoyer({
          method: 'item/completed',
          params: { threadId: fil, turnId: turn.id, item: { id: 'reponse-fictive', type: 'agentMessage', text: plan, phase: 'final_answer' } },
        });
        envoyer({ method: 'turn/completed', params: { threadId: fil, turn } });
        continue;
      }
      if (motif === 'refus RPC structuré') {
        envoyer({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: 'Erreur fictive', data: { codexErrorInfo: 'usageLimitExceeded' } },
        });
        continue;
      }
      const turn = { id: 'tour-fictif', status: 'failed', error: 'Erreur fictive' };
      repondre({ turn });
      const sortie = motif.endsWith('sortie');
      envoyer({
        method: 'account/rateLimits/updated',
        params: { rateLimits: { primary: { usedPercent: sortie ? 100 : 23 }, secondary: { usedPercent: sortie ? 23 : 100 } } },
      });
      if (sortie) sortir();
      else envoyer({ method: 'turn/completed', params: { threadId: fil, turn } });
    } else repondre({});
  }
}
`,
    );
    for (const genre of ['claude', 'codex']) {
      writeFileSync(
        join(racine, genre),
        `#!/bin/sh\nexec ${citer(process.execPath)} ${citer(pilote)} ${genre} "$@"\n`,
        { mode: 0o700 },
      );
    }
    vi.stubEnv('PATH', [racine, cheminGit].join(delimiter));
    vi.stubEnv('ANTHROPIC_API_KEY', 'cle-fictive');
    const daemon = await startTestDaemon(join(racine, 'aid'), {
      config: { agents: { isolation: 'bwrap', transport: 'stream' } },
      sondeBwrap: { platform: 'linux' },
    });

    try {
      seedTopic(daemon.db);
      daemon.db.prepare('DELETE FROM agents').run();
      daemon.db.prepare('UPDATE workspaces SET root = ?, worktrees_dir = ?').run(clone, racine);
      daemon.db.prepare('UPDATE topics SET worktree = ?').run(worktree);
      const lire = (): Lancement[] =>
        existsSync(journal)
          ? readFileSync(journal, 'utf8')
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((ligne) => JSON.parse(ligne) as Lancement)
          : [];
      const route = { url: `/api/topics/${sujet}/boucle`, headers: daemon.headers };
      const lancement = await daemon.d.app.inject({ ...route, method: 'POST' });
      expect(lancement.statusCode).toBe(200);
      expect(lancement.json(), JSON.stringify(lancement.json().escalade)).toMatchObject({
        phase: 'plan',
      });
      await vi.waitFor(
        () => expect(lire().length, 'Le plan doit passer par le témoin bwrap').toBeGreaterThan(0),
        { timeout: 2_000, interval: 100 },
      );
      if (etape === 'dev') {
        await vi.waitFor(
          async () => {
            const vue = await daemon.d.app.inject(route);
            expect(vue.json()).toMatchObject({ phase: 'attente_go' });
          },
          { timeout: 4_000, interval: 100 },
        );
        const go = await daemon.d.app.inject({ ...route, url: route.url + '/go', method: 'POST' });
        expect(go.statusCode).toBe(200);
      }
      if (report === null) {
        await vi.waitFor(
          async () => {
            const reponse = await daemon.d.app.inject(route);
            const vue = reponse.json();
            expect(vue).toMatchObject({
              phase: 'dev',
              etapeCourante: { tentative: 2, acteur: { genre: 'claude' } },
              changements: [],
            });
            expect(vue.historique.at(-1)).toMatchObject({
              type: 'dev',
              tentative: 1,
              issue: 'cannot_evaluate',
              environnement: 'erreur_lancement',
            });
          },
          { timeout: 4_000, interval: 100 },
        );
        return;
      }

      await vi.waitFor(
        async () => {
          const vue = await daemon.d.app.inject(route);
          expect(vue.json(), JSON.stringify(vue.json().escalade)).toMatchObject({
            phase: etape,
            etapeCourante: { tentative: 2, acteur: { genre: report } },
            changements: [{ etape, raison: 'quota', fournisseur: report }],
          });
        },
        { timeout: 4_000, interval: 100 },
      );

      const agentNormal = daemon.d.agents.spawn({
        topicId: sujet,
        kind: report,
        roleBoucle: etape,
      });
      const vue = (await daemon.d.app.inject(route)).json();
      const agentReporte = vue.etapeCourante.agentId;
      const { lancementReporte, lancementNormal } = await waitFor(
        () => {
          const lancements = lire();
          const lancementReporte = lancements.find(({ agentId }) => agentId === agentReporte);
          const lancementNormal = lancements.find(({ agentId }) => agentId === agentNormal.id);
          if (
            lancements.length === (etape === 'plan' ? 3 : 4) &&
            lancementReporte &&
            lancementNormal
          ) {
            return { lancementReporte, lancementNormal };
          }
        },
        4_000,
        'les entrées bwrap du report et du lancement normal',
      );
      const profil = ({ argv }: Lancement, agentId: string) => {
        const separateur = argv.indexOf('--');
        expect(separateur).toBeGreaterThan(0);
        const args = argv.slice(0, separateur);
        expect(args).toContain('--ro-bind');
        expect(args).toContain(worktree);
        if (etape === 'dev') {
          expect(
            args.some(
              (arg, index) =>
                arg === '--bind' && args[index + 1] === worktree && args[index + 2] === worktree,
            ),
          ).toBe(true);
        }
        expect(argv[separateur + 1]).toBe(join(racine, report));
        return args.map((argument) => argument.replaceAll(agentId, '<agent>'));
      };
      expect(agentNormal.isole).toBe(true);
      expect(profil(lancementReporte, agentReporte)).toEqual(
        profil(lancementNormal, agentNormal.id),
      );
      expect(lancementNormal.env).toMatchObject({ HOME: process.env.HOME, AID_TOPIC: sujet });
      expect(lancementNormal.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(lancementReporte.env).toEqual(lancementNormal.env);
    } finally {
      await daemon.d.stop();
    }
  },
  20_000,
);
