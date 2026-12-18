import { execFileSync } from 'node:child_process';
import { nomInstanceDepot, nomUniteDepot } from '../../ci/instance.js';
// Importé pour son effet : identité git et config globale hermétiques.
import './git.js';

/** Marqueur du journal : il ne doit jamais sortir de `verdict.json` côté AID. */
export const JOURNAL_SECRET = 'journal-du-job-a-ne-jamais-persister';

export type ConclusionVerdictTest = 'success' | 'failure' | 'action_required';

/** Un verdict `aid-ci-verdict/1` conforme au validateur actuel de `ci/verdict-depot.ts`. */
export function verdictValide(identite: {
  depot: string;
  tete: string;
  main: string;
  empreinte: string;
  conclusion?: ConclusionVerdictTest;
}) {
  const { depot, tete, main, empreinte, conclusion = 'success' } = identite;
  const nom = 'gate-24';
  return {
    schema: 'aid-ci-verdict/1' as const,
    depot,
    tete,
    main,
    empreinte,
    conclusion,
    jobs: [
      {
        nom,
        unite: nomUniteDepot(nomInstanceDepot({ depot, tete, main, job: nom })),
        conclusion,
        raison: conclusion === 'success' ? 'sortie 0' : 'sortie 1',
        debut: '2026-12-18T10:00:00.000Z',
        fin: '2026-12-18T10:01:00.000Z',
        invocation: 'd'.repeat(32),
        journal: JOURNAL_SECRET,
      },
    ],
    juge_le: '2026-12-18T10:02:00.000Z',
    juge_par: 'aid-ci-locale-morzu' as const,
  };
}

/** Le résumé attendu côté AID : ni journal, ni unité, ni invocation, ni dates de job. */
export function resumeAttendu(verdict: ReturnType<typeof verdictValide>) {
  return {
    depot: verdict.depot,
    tete: verdict.tete,
    main: verdict.main,
    empreinte: verdict.empreinte,
    conclusion: verdict.conclusion,
    juge_le: verdict.juge_le,
    jobs: verdict.jobs.map(({ nom, conclusion, raison }) => ({ nom, conclusion, raison })),
  };
}

function git(depot: string, args: string[], entree?: string | Buffer): string {
  return execFileSync('git', args, {
    cwd: depot,
    encoding: 'utf8',
    input: entree,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

export interface OptionsPublication {
  /** Commit parent du commit de verdict (le VPS publie un commit sans parent). */
  parent?: string;
  /** Mode de l'entrée `verdict.json` dans l'arbre (le VPS publie `100644`). */
  mode?: string;
  /** Nom de l'entrée (le VPS publie `verdict.json`). */
  nom?: string;
  /** Entrées supplémentaires de l'arbre. */
  enPlus?: Record<string, string>;
}

/** Écrit un commit de verdict dans le dépôt nu et le rend sans créer de ref. */
export function commitVerdict(
  depotNu: string,
  contenu: string | Buffer,
  options: OptionsPublication = {},
): string {
  const blob = git(depotNu, ['hash-object', '-w', '--stdin'], contenu);
  const lignes = [`${options.mode ?? '100644'} blob ${blob}\t${options.nom ?? 'verdict.json'}`];
  for (const [nom, texte] of Object.entries(options.enPlus ?? {})) {
    const autre = git(depotNu, ['hash-object', '-w', '--stdin'], texte);
    lignes.push(`100644 blob ${autre}\t${nom}`);
  }
  const arbre = git(depotNu, ['mktree'], lignes.join('\n') + '\n');
  const parents = options.parent ? ['-p', options.parent] : [];
  return git(depotNu, ['commit-tree', arbre, ...parents, '-m', 'verdict']);
}

/** Publie un verdict dans `refs/aid-ci/<tete>` du dépôt nu, comme le VPS. */
export function publierVerdict(
  depotNu: string,
  tete: string,
  contenu: string | Buffer,
  options: OptionsPublication = {},
): string {
  const commit = commitVerdict(depotNu, contenu, options);
  git(depotNu, ['update-ref', `refs/aid-ci/${tete}`, commit]);
  return commit;
}
