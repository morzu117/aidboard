import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { creer } from '../../src/daemon/boucle/depot.js';
import { citer, utiliserBac } from '../isolation-acceptation-temoins.js';
import { seedTopic, startTestDaemon, waitFor } from '../helpers/daemon.js';
import { makeOriginAndClone, sh } from '../helpers/git.js';

const bac = utiliserBac();
const sujet = 'tp_1';

interface Lancement {
  argv: string[];
  env: Record<string, string>;
}

test.each([
  ['claude', '--model'],
  ['codex', '-m'],
] as const)(
  '%s conserve le profil bwrap, les montages et l’environnement avec un modèle',
  async (genre, option) => {
    const { racine } = bac();
    const { clone } = makeOriginAndClone(racine, { local: true });
    const tete = sh(clone, 'rev-parse', 'HEAD');
    const temoin = join(racine, 'lancements.jsonl');
    const bwrap = join(racine, 'bwrap');
    const script = join(racine, 'temoin.mjs');

    // Le témoin reçoit les options exactement là où le vrai bwrap les recevrait.
    writeFileSync(
      script,
      `import { appendFileSync } from 'node:fs';
const env = { ...process.env };
for (const cle of ['AID_AGENT', 'AID_TOKEN']) {
  if (cle in env) env[cle] = '<valeur par lancement>';
}
appendFileSync(${JSON.stringify(temoin)}, JSON.stringify({ argv: process.argv.slice(2), env }) + '\\n');
process.stdin.resume();
`,
    );
    writeFileSync(
      bwrap,
      `#!/bin/sh
case "$1" in
  --version) echo 'bubblewrap test'; exit 0 ;;
esac
if [ "$#" -eq 9 ] && [ "$9" = /bin/true ]; then exit 0; fi
exec ${citer(process.execPath)} ${citer(script)} "$@"
`,
      { mode: 0o700 },
    );
    writeFileSync(join(racine, genre), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    vi.stubEnv('PATH', [racine, process.env.PATH].join(delimiter));
    vi.stubEnv('ANTHROPIC_API_KEY', 'cle-fictive');
    const daemon = await startTestDaemon(join(racine, 'aid'), {
      config: { agents: { isolation: 'bwrap', transport: 'stream' } },
      sondeBwrap: { platform: 'linux' },
    });

    try {
      seedTopic(daemon.db);
      daemon.db.prepare('UPDATE workspaces SET root = ?').run(clone);
      daemon.db.prepare('UPDATE topics SET worktree = ?').run(clone);
      creer(daemon.db, {
        id: 'boucle-fictive',
        sujetId: sujet,
        etat: {
          phase: 'dev',
          acceptation: false,
          redevCap: 1,
          redevs: 0,
          tete,
          empreintePlan: null,
          gate: null,
          revue: null,
          etapes: [],
        },
      });

      const lire = (): Lancement[] =>
        existsSync(temoin)
          ? readFileSync(temoin, 'utf8')
              .trimEnd()
              .split('\n')
              .filter(Boolean)
              .map((ligne) => JSON.parse(ligne) as Lancement)
          : [];
      const options = { topicId: sujet, kind: genre, roleBoucle: 'dev' } as const;
      const modele = 'org/modele:tag';
      const normal = daemon.d.agents.spawn(options);
      await waitFor(() => lire().length === 1);
      const choix = { ...options, modele };
      const avecModele = daemon.d.agents.spawn(choix);
      await waitFor(() => lire().length === 2);
      const [ordinaire, modeleChoisi] = lire() as [Lancement, Lancement];
      const couper = ({ argv }: Lancement) => {
        const separateur = argv.indexOf('--');
        expect(separateur).toBeGreaterThan(0);
        return { profil: argv.slice(0, separateur), commande: argv.slice(separateur + 1) };
      };
      const avant = couper(ordinaire);
      const apres = couper(modeleChoisi);
      const normaliser = (argumentsLancement: string[], id: string) =>
        argumentsLancement.map((argument) => argument.replaceAll(id, '<agent>'));

      expect(normal.isole).toBe(true);
      expect(avecModele.isole).toBe(true);
      expect(avant.profil).toContain('--ro-bind');
      expect(avant.profil).toContain(clone);
      expect(normaliser(apres.profil, avecModele.id)).toEqual(normaliser(avant.profil, normal.id));
      expect(ordinaire.env).toMatchObject({ HOME: process.env.HOME, AID_TOPIC: sujet });
      expect(ordinaire.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(modeleChoisi.env).toEqual(ordinaire.env);
      expect(avant.commande).not.toContain(option);
      expect(apres.commande.filter((argument) => argument === option)).toHaveLength(1);
      expect(apres.commande[apres.commande.indexOf(option) + 1]).toBe(modele);
      const position = apres.commande.indexOf(option);
      const sansModele = [
        ...apres.commande.slice(0, position),
        ...apres.commande.slice(position + 2),
      ];
      const normaliserCommande = (commande: string[], agent: typeof normal) =>
        normaliser(commande, agent.id).map((argument) =>
          argument === agent.sessionId ? '<session>' : argument,
        );
      expect(normaliserCommande(sansModele, avecModele)).toEqual(
        normaliserCommande(avant.commande, normal),
      );
    } finally {
      await daemon.d.stop();
    }
  },
  20_000,
);
