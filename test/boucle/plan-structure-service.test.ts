import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { releverDiff } from '../../src/daemon/boucle/controles.js';
import { verifierPlan, type PasPlan } from '../../src/daemon/boucle/plan-structure.js';
import { AgentManager } from '../../src/daemon/pty/manager.js';
import { blocHandoff } from '../helpers/handoff-boucle.js';
import { commitFile, sh } from '../helpers/git.js';
import { courant, preparer } from './temoin-preparation.js';

const pagePlan = 'aid/plan/s';
const ancienPlan = '# Plan fictif\n\n```perimetre\n["note.md"]\n```';
const reprise = 'Ton plan est refusé :';
const rolePlan = new URL('../../kernel/roles/plan.md', import.meta.url);

function code(champs: Record<string, unknown> = {}) {
  return {
    id: '76.2',
    titre: 'Préparer la note',
    type: 'code',
    critere: 'La note contient son titre.',
    effort: 'standard',
    apres: [],
    perimetre: ['note.md'],
    ...champs,
  };
}

function echafaudage(champs: Record<string, unknown> = {}) {
  return {
    id: '76.3',
    titre: 'Préparer le carnet',
    type: 'echafaudage',
    apres: [],
    perimetre: ['note.md'],
    commande: 'npm run carnet:build_1.0-test',
    effort: 'leger',
    ...champs,
  };
}

function bloc(json: string) {
  return '\n```aid-plan\n' + json + '\n```\n';
}

function plan(pas: unknown = [code()], champs: Record<string, unknown> = {}) {
  return (
    '# Plan fictif\n' +
    bloc(
      JSON.stringify({
        schema: 'aid-plan/1',
        intention: 'Organiser le carnet.',
        pas,
        ...champs,
      }),
    )
  );
}

async function temoin(options?: Parameters<typeof preparer>[0]) {
  const t = await preparer({ ...options, consommerReponses: true });
  const { worktree: depot } = t.db
    .prepare('SELECT worktree FROM topics WHERE id = ?')
    .get(courant) as {
    worktree: string;
  };
  const ecrire = vi.spyOn(AgentManager.prototype, 'ecrireBoucle');
  const tete = () => sh(depot, 'rev-parse', 'HEAD');
  const phase = () => t.etat().etat.phase;
  const tours = () => t.traces().flatMap((trace) => (trace.type === 'tour' ? [trace] : []));

  async function lire() {
    const vue = await t.lireBoucle(courant);
    expect(vue.statusCode).toBe(200);
    return vue.json();
  }

  async function lancer() {
    await t.service.lancer(courant);
    const agent = await t.attendreLancement(0);
    await t.attendreTour(agent.pid);
    return agent.pid;
  }

  async function attendreDecision(nbTours: number) {
    await expect
      .poll(() => phase() !== 'plan' || tours().length > nbTours, {
        timeout: 3500,
        message: 'Le plan doit aboutir à une décision ou à une reprise.',
      })
      .toBe(true);
  }

  async function refuser(pid: number, texte: string) {
    const nbTours = tours().length;
    t.terminer(pid, texte);
    await attendreDecision(nbTours);
    expect(t.etat().etat, 'Un plan refusé doit recevoir une reprise avant le GO.').toMatchObject({
      phase: 'plan',
    });
    const message = ecrire.mock.lastCall?.[1] ?? '';
    const [entete, ...lignes] = message.trimEnd().split('\n');
    expect(entete).toBe(reprise);
    expect(lignes.length).toBeGreaterThan(0);
    expect(lignes.every((ligne) => ligne.trim().length > 0)).toBe(true);
    return { problemes: lignes, pid: tours().at(-1)!.pid };
  }

  async function accepter(texte: string, pas: unknown[], pid?: number) {
    const agent = pid ?? (await lancer());
    const nbTours = tours().length;
    t.terminer(agent, texte);
    await attendreDecision(nbTours);
    expect(phase()).toBe('attente_go');
    expect(t.etat().etat).toHaveProperty('planStructure', pas);
    expect(await lire()).toMatchObject({ phase: 'attente_go', planStructure: pas });
  }

  async function reviser(texte: string) {
    const revision = t.memory.get(pagePlan)?.revision;
    expect(revision).toBeDefined();
    await t.memory.put(
      pagePlan,
      texte,
      { kind: 'replace', expectedRevision: revision! },
      { author: 'admin' },
    );
  }

  function commettre(chemin: string, contenu = 'Contenu fictif.') {
    mkdirSync(dirname(join(depot, chemin)), { recursive: true });
    commitFile(depot, chemin, contenu);
  }

  function scripts(scripts: Record<string, string>) {
    commettre('package.json', JSON.stringify({ scripts }));
  }

  return {
    ...t,
    depot,
    tete,
    phase,
    tours,
    lire,
    lancer,
    attendreDecision,
    refuser,
    accepter,
    reviser,
    commettre,
    scripts,
  };
}

type Temoin = Awaited<ReturnType<typeof temoin>>;

test('une nouvelle boucle fixe son format avant toute réponse du plan', async () => {
  const t = await temoin();
  await t.lancer();
  expect(t.etat().etat).toHaveProperty('formatPlan', 'aid-plan/1');
});

test.each([
  [
    'langage JSON au lieu de aid-plan',
    plan().replace('aid-plan\n', 'json\n'),
    /aid_plan_absent|aid-plan/i,
  ],
  ['bloc ouvert', '```aid-plan\n{}', /aid-plan|bloc/i],
  ['JSON invalide', bloc('{'), /json/i],
  ['schéma inconnu', plan([code()], { schema: 'aid-plan/2' }), /schéma|aid-plan/i],
  ['champ racine inconnu', plan([code()], { surplus: true }), /surplus|champ|schéma/i],
  ['intention non textuelle', plan([code()], { intention: 7 }), /intention/i],
  ['intention vide', plan([code()], { intention: '' }), /intention/i],
  ['intention de 501 caractères', plan([code()], { intention: 'x'.repeat(501) }), /intention/i],
  ['aucun pas', plan([]), /pas/i],
  ['13 pas', plan(Array.from({ length: 13 }, (_, i) => code({ id: '76.' + i }))), /pas|12/i],
  ['deux blocs', plan() + plan(), /aid-plan|bloc/i],
  ['deux formats', ancienPlan + '\n' + plan(), /bloc|format|aid-plan/i],
] as const)('refuse %s', async (_nom, texte, raison) => {
  const t = await temoin();
  const { problemes } = await t.refuser(await t.lancer(), texte);
  expect(problemes.join('\n')).toMatch(raison);
});

test.each([
  ['id mal formé', { id: '76-2' }, /id/i],
  ['titre vide', { titre: '' }, /titre/i],
  ['titre de 201 caractères', { titre: 'x'.repeat(201) }, /titre/i],
  ['type inconnu', { type: 'documentation' }, /type/i],
  ['critère absent', { critere: undefined }, /crit[èe]re/i],
  ['critère vide', { critere: '' }, /crit[èe]re/i],
  ['critère de 1001 caractères', { critere: 'x'.repeat(1001) }, /crit[èe]re/i],
  ['commande dans un pas code', { commande: 'npm run build' }, /commande/i],
  ['effort inconnu', { effort: 'moyen' }, /effort/i],
  ['effort fort sans justification', { effort: 'fort' }, /justification/i],
  ['justification vide', { effort: 'fort', justification: '' }, /justification/i],
  [
    'justification de 301 caractères',
    { effort: 'fort', justification: 'x'.repeat(301) },
    /justification/i,
  ],
  ['dépendance inconnue', { apres: ['76.99'] }, /apres|dépend|76\.99/i],
  ['auto-dépendance', { apres: ['76.2'] }, /apres|dépend|cycle/i],
  ['champ inconnu', { surplus: true }, /champ|surplus/i],
  ['périmètre vide', { perimetre: [] }, /périmètre|perimetre|glob/i],
  ['périmètre global', { perimetre: ['**'] }, /périmètre|perimetre|glob/i],
  ['glob absolu', { perimetre: ['/src/**'] }, /périmètre|perimetre|glob|absolu/i],
  ['glob remontant', { perimetre: ['src/../note.md'] }, /périmètre|perimetre|glob/i],
  ['glob non textuel', { perimetre: [7] }, /périmètre|perimetre|glob|motif/i],
  ['lit non tableau', { lit: 'README.md' }, /lit|chemin/i],
  ['21 fichiers lus', { lit: Array.from({ length: 21 }, () => 'README.md') }, /lit|20/i],
] as const)('attribue au pas le refus pour %s', async (_nom, champs, raison) => {
  const t = await temoin();
  const { problemes } = await t.refuser(await t.lancer(), plan([code(champs)]));
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas (?:76[.-]2|[1-9]\d*)\s*:/i);
  expect(problemes[0]).toMatch(raison);
});

test.each([
  ['id répété', [code(), code()], /id|unique|doublon/i],
  ['cycle', [code({ apres: ['76.3'] }), code({ id: '76.3', apres: ['76.2'] })], /cycle/i],
] as const)('refuse un graphe avec %s', async (_nom, pas, raison) => {
  const t = await temoin();
  const { problemes } = await t.refuser(await t.lancer(), plan(pas));
  expect(
    problemes.some((probleme) => /^pas 76\.[23]\s*:/i.test(probleme) && raison.test(probleme)),
  ).toBe(true);
});

test.each(['intention', 'titre', 'critere', 'justification', 'perimetre', 'lit'])(
  'applique nettoyer au champ %s',
  async (champ) => {
    const t = await temoin();
    const fichier = 'carnet.aid-e2e.ts.net';
    t.commettre(fichier);
    const pas = code({
      effort: 'fort',
      justification: 'Le carnet est composé de plusieurs sources.',
      ...(champ !== 'intention' && {
        [champ]: ['perimetre', 'lit'].includes(champ) ? [fichier] : fichier,
      }),
    });
    const texte = plan([pas], champ === 'intention' ? { intention: fichier } : {});
    const { problemes } = await t.refuser(await t.lancer(), texte);
    expect(problemes.join('\n')).toMatch(/hôte privé|nettoyage|texte refusé/i);
  },
);

test('accepte les bornes inclusives et renvoie un ordre topologique stable', async () => {
  const t = await temoin();
  const lectures = Array.from({ length: 20 }, (_, i) => 'lectures/note-' + i);
  mkdirSync(join(t.depot, 'lectures'));
  for (const chemin of lectures) writeFileSync(join(t.depot, chemin), 'Note fictive.');
  sh(t.depot, 'add', 'lectures');
  sh(t.depot, 'commit', '-qm', 'Ajouter les lectures');
  const premier = code({
    id: '76.9',
    titre: 'x'.repeat(200),
    critere: 'x'.repeat(1000),
    effort: 'fort',
    justification: 'x'.repeat(300),
    lit: lectures,
  });
  const libre = code({ id: '76.4', titre: 'L', critere: 'C', effort: 'leger' });
  const dependant = code({ apres: ['76.9'] });
  const suite = Array.from({ length: 9 }, (_, i) => code({ id: '77.' + i }));
  await t.accepter(plan([premier, libre, dependant, ...suite], { intention: 'x'.repeat(500) }), [
    premier,
    dependant,
    libre,
    ...suite,
  ]);
});

test.each([false, true])(
  'un dossier annoncé par un pas indépendant ne rend pas le plan faisable (ordre inversé : %s)',
  async (inverser) => {
    const t = await temoin();
    t.commettre('src/base.ts');
    const a = code({ perimetre: ['src/nouveau/**'] });
    const b = code({ id: '76.3', perimetre: ['src/nouveau/sous/x.ts'] });
    const { problemes } = await t.refuser(await t.lancer(), plan(inverser ? [b, a] : [a, b]));
    expect(problemes).toHaveLength(1);
    expect(problemes[0]).toMatch(/^pas 76\.3\s*:.*src\/nouveau/i);
  },
);

test.each([false, true])(
  'un ancêtre peut autoriser un sous-dossier qu’il crée (dépendance transitive : %s)',
  async (transitif) => {
    const t = await temoin();
    t.commettre('src/base.ts');
    const a = code({ perimetre: ['src/nouveau/**'] });
    const intermediaire = code({ id: '76.4', apres: ['76.2'] });
    const b = code({
      id: '76.3',
      apres: [transitif ? '76.4' : '76.2'],
      perimetre: ['src/nouveau/sous/x.ts'],
    });
    const ordre = transitif ? [a, intermediaire, b] : [a, b];
    await t.accepter(plan([...ordre].reverse()), ordre);
  },
);

test('un dossier seulement local ne rend pas faisable le préfixe du glob', async () => {
  const t = await temoin();
  t.commettre('src/base.ts');
  t.commettre('.gitignore', 'src/local/\n');
  mkdirSync(join(t.depot, 'src/local/sous'), { recursive: true });
  writeFileSync(join(t.depot, 'src/local/sous/base.ts'), 'Note locale.');
  const { problemes } = await t.refuser(
    await t.lancer(),
    plan([code({ perimetre: ['src/local/sous/**'] })]),
  );
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.2\s*:.*src\/local\/sous/i);
});

test('la vue du GO liste le dossier à créer et omet le dossier existant', async () => {
  const t = await temoin();
  t.commettre('src/base.ts');
  const pas = [code({ perimetre: ['src/nouveau/**', 'src/base.ts'] })];
  await t.accepter(plan(pas), pas);
  expect(await t.lire()).toHaveProperty('dossiersCrees', ['src/nouveau']);
});

test('le préfixe existant d’un ancêtre n’autorise pas de nouveaux sous-dossiers profonds', async () => {
  const t = await temoin();
  t.commettre('src/base.ts');
  const a = code({ perimetre: ['src/*.ts'] });
  const b = code({ id: '76.3', apres: ['76.2'], perimetre: ['src/x/y/z/w.ts'] });
  const { problemes } = await t.refuser(await t.lancer(), plan([a, b]));
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.3\s*:.*src\/x/i);
});

test.each(['{a,b}', '@(a|b)', '+(a|b)', '?(a|b)', '*(a|b)', '!(a|b)', '[ab]', 'a?', 'a*'])(
  'coupe le préfixe avant le segment %s',
  async (segment) => {
    const t = await temoin();
    t.commettre('src/base.ts');
    const pas = [code({ perimetre: [`src/${segment}/*.ts`] })];
    await t.accepter(plan(pas), pas);
    expect(await t.lire()).toHaveProperty('dossiersCrees', []);
  },
);

test.each([
  ['fichier local non commité', 'src/local.ts'],
  ['dossier de l’arbre', 'src'],
  ['lien symbolique de l’arbre', 'src/lien.ts'],
  ['chemin avec remontée', 'src/../README.md'],
  ['fichier de 256 Kio + 1', 'src/trop-grand.ts'],
  ['chemin absolu', '/src/base.ts'],
] as const)('refuse dans lit un %s', async (_nom, chemin) => {
  const t = await temoin();
  t.commettre('src/base.ts');
  t.commettre('.gitignore', 'src/local.ts\n');
  writeFileSync(join(t.depot, 'src/local.ts'), 'Note locale.');
  symlinkSync('base.ts', join(t.depot, 'src/lien.ts'));
  sh(t.depot, 'add', 'src/lien.ts');
  sh(t.depot, 'commit', '-qm', 'Ajouter le lien');
  t.commettre('src/trop-grand.ts', 'x'.repeat(256 * 1024 + 1));
  const { problemes } = await t.refuser(await t.lancer(), plan([code({ lit: [chemin] })]));
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.2\s*:/i);
  expect(problemes[0]).toContain(chemin);
});

test('lit un fichier de 256 Kio au commit même si le disque ne le contient plus', async () => {
  const t = await temoin();
  t.commettre('src/limite.ts', 'x'.repeat(256 * 1024));
  sh(t.depot, 'update-index', '--skip-worktree', 'src/limite.ts');
  rmSync(join(t.depot, 'src/limite.ts'));
  const pas = [code({ lit: ['src/limite.ts'] })];
  await t.accepter(plan(pas), pas);
});

test('un glob large est faisable si les fichiers gelés qu’il pourrait couvrir sont seulement sur le disque', async () => {
  const t = await temoin();
  t.commettre('src/base.ts');
  t.commettre('.gitignore', 'src/CLAUDE.md\n');
  writeFileSync(join(t.depot, 'src/CLAUDE.md'), 'Note locale.');
  const pas = [code({ perimetre: ['src/**'] })];
  await t.accepter(plan(pas), pas);
});

test.each(['vite.config.ts', 'CLAUDE.md'])(
  'src/** recouvre le fichier gelé suivi src/%s',
  async (fichier) => {
    const t = await temoin();
    t.commettre('src/' + fichier);
    const { problemes } = await t.refuser(
      await t.lancer(),
      plan([code({ perimetre: ['src/**'] })]),
    );
    expect(problemes).toHaveLength(1);
    expect(problemes[0]).toMatch(/^pas 76\.2\s*:/i);
    expect(problemes[0]).toContain('src/' + fichier);
  },
);

test('un .npmrc suivi fait partie des fichiers gelés même sans échafaudage', async () => {
  const t = await temoin();
  t.commettre('src/.npmrc', 'audit=false\n');
  const { problemes } = await t.refuser(
    await t.lancer(),
    plan([code({ perimetre: ['src/.npmr?'] })]),
  );
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.2\s*:.*src\/\.npmrc/i);
});

function poserGel(t: Temoin) {
  const manifeste = readFileSync(join(t.depot, 'agent.yml'), 'utf8');
  t.commettre('agent.yml', manifeste.replace('boucle:\n', 'boucle:\n  geles: ["src/*.donnees"]\n'));
  t.commettre('src/carnet.donnees');
}

test('la faisabilité applique boucle.geles du manifeste commité', async () => {
  const t = await temoin();
  poserGel(t);
  sh(t.depot, 'update-index', '--skip-worktree', 'agent.yml');
  const cheminManifeste = join(t.depot, 'agent.yml');
  writeFileSync(
    cheminManifeste,
    readFileSync(cheminManifeste, 'utf8').replace(/^ {2}geles:.*\n/m, ''),
  );
  const { problemes } = await t.refuser(await t.lancer(), plan([code({ perimetre: ['src/**'] })]));
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.2\s*:.*src\/carnet\.donnees/i);
});

test('releverDiff applique le même boucle.geles à la base, y compris pour une création', async () => {
  const t = await temoin();
  poserGel(t);
  const go = t.tete();
  t.commettre('src/carnet.donnees', 'Contenu modifié.');
  t.commettre('src/nouveau.donnees');
  t.commettre('src/libre.ts');
  const diff = await releverDiff(t.depot, go, t.tete());
  expect(diff.entrees.map(({ fichier }) => fichier).sort()).toEqual([
    'src/carnet.donnees',
    'src/nouveau.donnees',
  ]);
});

test('package.json reste faisable pour un pas code qui ajoute une dépendance', async () => {
  const t = await temoin();
  t.scripts({ build: 'exit 0' });
  const pas = [
    code({ perimetre: ['package.json'], critere: 'La dépendance fictive est déclarée.' }),
  ];
  await t.accepter(plan(pas), pas);
});

test.each([
  ['commande absente', undefined],
  ['autre sous-commande', 'npm test'],
  ['argument supplémentaire', 'npm run build extra'],
  ['opérateur &&', 'npm run build && echo fictif'],
  ['point-virgule', 'npm run build; echo fictif'],
  ['tube', 'npm run build | echo fictif'],
  ['redirection', 'npm run build > note.txt'],
  ['substitution', 'npm run $(echo build)'],
  ['nom non admis', 'npm run build/fictif'],
  ['script absent', 'npm run absent'],
] as const)('échafaudage refusé : %s', async (_nom, commande) => {
  const t = await temoin();
  t.scripts({ build: 'exit 0', 'build/fictif': 'exit 0' });
  if (commande === 'npm run absent') {
    sh(t.depot, 'update-index', '--skip-worktree', 'package.json');
    writeFileSync(
      join(t.depot, 'package.json'),
      '{"scripts":{"build":"exit 0","absent":"exit 0"}}',
    );
  }
  const { problemes } = await t.refuser(await t.lancer(), plan([echafaudage({ commande })]));
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.3\s*:.*(?:commande|script|npm)/i);
});

test('nettoyer contrôle la commande même quand son nom de script est valide et existe', async () => {
  const t = await temoin();
  const nom = 'carnet.aid-e2e.ts.net';
  t.scripts({ [nom]: 'exit 0' });
  const { problemes } = await t.refuser(
    await t.lancer(),
    plan([echafaudage({ commande: 'npm run ' + nom })]),
  );
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.3\s*:.*(?:hôte privé|nettoyage|texte refusé)/i);
});

test('un pas échafaudage ne peut pas porter un critère', async () => {
  const t = await temoin();
  t.scripts({ 'carnet:build_1.0-test': 'exit 0' });
  const { problemes } = await t.refuser(
    await t.lancer(),
    plan([echafaudage({ critere: 'Le carnet est prêt.' })]),
  );
  expect(problemes).toHaveLength(1);
  expect(problemes[0]).toMatch(/^pas 76\.3\s*:.*crit[èe]re/i);
});

test('accepte une commande dont le script existe au commit même si le disque le retire', async () => {
  const t = await temoin();
  t.scripts({ 'carnet:build_1.0-test': 'exit 0' });
  sh(t.depot, 'update-index', '--skip-worktree', 'package.json');
  writeFileSync(join(t.depot, 'package.json'), '{"scripts":{}}');
  const pas = [echafaudage()];
  await t.accepter(plan(pas), pas);
});

test.each(['package.json', 'outils/.npmrc'])(
  'interdit de combiner un échafaudage et un périmètre qui couvre %s',
  async (fichier) => {
    const t = await temoin();
    t.scripts({ 'carnet:build_1.0-test': 'exit 0' });
    t.commettre('outils/base.md');
    const glob = fichier === 'package.json' ? 'package.*' : 'outils/.npmr?';
    const { problemes } = await t.refuser(
      await t.lancer(),
      plan([code({ perimetre: [glob] }), echafaudage()]),
    );
    expect(problemes).toHaveLength(1);
    expect(problemes[0]).toMatch(/^pas 76\.[23]\s*:/i);
    expect(problemes[0]).toContain(fichier);
  },
);

test.each([
  ['format hérité seul', ancienPlan, [/aid_plan_absent/]],
  [
    'deux pas infaisables',
    plan([
      code({ lit: ['introuvable.md'] }),
      code({ id: '76.3', perimetre: ['inconnu/sous/x.ts'] }),
    ]),
    [/^pas 76\.2\s*:.*introuvable\.md/i, /^pas 76\.3\s*:.*inconnu\/sous/i],
  ],
] as const)('deux reprises puis escalade pour %s', async (_nom, texte, raisons) => {
  const t = await temoin();
  const premiere = await t.refuser(await t.lancer(), texte);
  expect(premiere.problemes).toHaveLength(raisons.length);
  for (const raison of raisons)
    expect(premiere.problemes.some((ligne) => raison.test(ligne))).toBe(true);
  if (texte === ancienPlan) expect(premiere.problemes.join('\n')).not.toMatch(/\bperimetre\b/i);
  const seconde = await t.refuser(premiere.pid, texte);
  expect(seconde.problemes).toEqual(premiere.problemes);
  t.terminer(seconde.pid, texte);
  await t.attendreDecision(3);
  expect(t.tours()).toHaveLength(3);
  expect(await t.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'plan_infaisable', constats: seconde.problemes },
  });
});

test('un report de quota au plan laisse disponibles les deux reprises de faisabilité', async () => {
  const t = await temoin({ quotaClaude: 'allowed' });
  await t.lancer();
  const agent = t.etat().etat.etapes.at(-1)?.agentId;
  expect(agent).toEqual(expect.any(String));
  await t.service.traiterEvenementAgent(agent!, {
    type: 'quota',
    statut: 'rejected',
    kind: 'five_hour',
    resetsAt: null,
  });
  await t.service.traiterEvenementAgent(agent!, { type: 'exit', code: 1, signal: null });
  const report = await t.attendreLancement(1);
  await t.attendreTour(report.pid);
  expect(report.genre).toBe('codex');
  expect(await t.lire()).toMatchObject({
    phase: 'plan',
    changements: [{ etape: 'plan', raison: 'quota', fournisseur: 'codex' }],
  });
  const premiere = await t.refuser(report.pid, ancienPlan);
  const seconde = await t.refuser(premiere.pid, ancienPlan);
  await t.accepter(plan(), [code()], seconde.pid);
});

test('le GO relit la page, refuse un fichier seulement local, puis gèle la correction et l’union triée', async () => {
  const t = await temoin();
  t.commettre('src/base.ts');
  const a = code({ perimetre: ['src/nouveau/**', 'README.md'] });
  const b = code({ id: '76.3', apres: ['76.2'], perimetre: ['src/nouveau/**', 'note.md'] });
  t.commettre('.gitignore', 'src/local.ts\n');
  const pid = await t.lancer();
  t.terminer(pid, plan([b, a]));
  await t.attendreDecision(1);
  expect(t.phase()).toBe('attente_go');
  const avant = t.etat().etat;
  writeFileSync(join(t.depot, 'src/local.ts'), 'Note locale.');
  await t.reviser(plan([b, { ...a, lit: ['src/local.ts'] }]));
  const refus = await t.commanderBoucle(courant, 'go');
  expect(refus.statusCode).toBe(409);
  expect(refus.json()).toMatchObject({
    error: 'plan_infaisable',
    problemes: [expect.stringMatching(/^pas 76\.2\s*:.*src\/local\.ts/i)],
  });
  expect(t.etat().etat).toEqual(avant);
  expect(await t.lire()).toMatchObject({ phase: 'attente_go', escalade: null });
  expect(t.lancements()).toHaveLength(1);
  const corrige = {
    ...a,
    lit: ['src/base.ts'],
    perimetre: ['src/nouveau/**', 'src/base.ts', 'README.md'],
  };
  const correction = plan([b, corrige]);
  await t.reviser(correction);
  expect((await t.commanderBoucle(courant, 'go')).statusCode).toBe(200);
  expect(t.etat().etat).toMatchObject({
    go: t.tete(),
    plan: correction.trimEnd(),
    empreintePlan: expect.any(String),
    planStructure: [corrige, b],
    perimetre: ['README.md', 'note.md', 'src/base.ts', 'src/nouveau/**'],
  });
});

test('le contrôle du diff prend l’union des pas et garde l’exception des chemins d’acceptation', async () => {
  const t = await temoin();
  const manifeste = readFileSync(join(t.depot, 'agent.yml'), 'utf8');
  t.commettre(
    'agent.yml',
    manifeste.replace('phases: [plan, dev, review]', 'phases: [plan, acceptation, dev, review]') +
      'acceptation: { chemins: ["tests/"], lancer: { "tests/": "node --test {fichiers}" } }\n',
  );
  const a = code();
  const b = code({ id: '76.3', perimetre: ['annexe.md'] });
  const pid = await t.lancer();
  t.terminer(pid, plan([a, b]));
  await t.attendreDecision(1);
  expect(t.phase()).toBe('attente_go');
  expect((await t.commanderBoucle(courant, 'go')).statusCode).toBe(200);
  t.commettre('note.md');
  t.commettre('annexe.md');
  t.commettre('tests/note.test.ts');
  t.commettre('tests-autres/note.test.ts');
  expect(await t.service.horsPerimetre(courant, t.tete())).toEqual(['tests-autres/note.test.ts']);
});

test('une boucle insérée en base sans format conserve le GO du 71', async () => {
  const t = await temoin();
  t.poserEtat('attente_go', {
    type: 'plan',
    tentative: 1,
    agentId: null,
    debut: t.heure(),
    echeance: t.heure() + 1000,
    fin: t.heure(),
    issue: 'pass',
    teteDepart: t.tete(),
    teteArrivee: t.tete(),
  });
  expect(t.etat().etat).not.toHaveProperty('formatPlan');
  await t.memory.put(pagePlan, ancienPlan, { kind: 'create' }, { author: 'plan' });
  expect((await t.commanderBoucle(courant, 'go')).statusCode).toBe(200);
  expect(t.etat().etat).toMatchObject({ go: t.tete(), perimetre: ['note.md'] });
  expect(t.etat().etat).not.toHaveProperty('planStructure');
});

test('le rôle Plan définit les champs et décrit les contraintes et les données d’entrée', () => {
  const role = readFileSync(rolePlan, 'utf8');
  const consignes = role.replace(/```aid-plan[^\n]*\n[\s\S]*?\n```/g, '').replace(/\s+/g, ' ');
  expect.soft(consignes).toMatch(/bloc[^.]{0,100}`aid-plan`/i);
  expect.soft(consignes).not.toMatch(/bloc[^.]{0,70}`perimetre`/i);
  for (const champ of [
    'schema',
    'intention',
    'pas',
    'id',
    'titre',
    'type',
    'critere',
    'commande',
    'effort',
    'justification',
    'apres',
    'perimetre',
    'lit',
  ]) {
    expect.soft(consignes).toContain(champ);
  }
  expect.soft(consignes).toMatch(/12 pas/i);
  expect.soft(consignes).toMatch(/(?:coupe|découpe|scinde|divise)[^.]{0,80}sujet/i);
  expect
    .soft(consignes)
    .toMatch(
      /un (?:seul )?comportement[^.]{0,50}critère|critère[^.]{0,50}un (?:seul )?comportement/i,
    );
  expect.soft(consignes).toMatch(/fort[^.]{0,90}justifi|justifi[^.]{0,90}fort/i);
  expect.soft(consignes).toMatch(/npm run <nom>/);
  expect.soft(consignes).toMatch(/script[^.]{0,80}(?:existant|existe|déjà)/i);
  expect(consignes).toMatch(/demande[^.]{0,100}dossier[^.]{0,100}découverte[^.]{0,80}données/i);
});

test('l’exemple du rôle passe la même vérification qu’une réponse du plan', async () => {
  const role = readFileSync(rolePlan, 'utf8');
  const exemple = role.match(/^```aid-plan[ \t]*\n([\s\S]*?)\n```[ \t]*$/m);
  expect(exemple, 'Le rôle doit fournir un exemple de bloc aid-plan clos.').not.toBeNull();
  const { pas } = JSON.parse(exemple![1]!) as {
    pas: Array<{ id: string; perimetre: string[]; lit?: string[]; commande?: string }>;
  };
  const t = await temoin();
  // Le vérificateur doit recevoir les lectures et scripts que l’exemple suppose présents.
  for (const chemin of new Set(pas.flatMap((etape) => etape.lit ?? []))) t.commettre(chemin);
  for (const glob of pas[0]!.perimetre) {
    const prefixe = glob.split('/').find((segment) => segment.length > 0);
    if (prefixe && glob.includes('/') && !/[*?[{@+!]/.test(prefixe)) {
      t.commettre(prefixe + '/temoin.md');
    }
  }
  const noms = pas.flatMap(({ commande }) => (commande ? [commande.split(' ').at(-1)!] : []));
  if (noms.length) t.scripts(Object.fromEntries(noms.map((nom) => [nom, 'exit 0'])));
  const pid = await t.lancer();
  t.terminer(pid, exemple![0]);
  await t.attendreDecision(1);
  expect(t.phase()).toBe('attente_go');
  expect(await t.lire()).toHaveProperty('planStructure');
});

const configurationsInterdites = [
  ['ScRiPt-ShElL', 'script[-_]shell'],
  ['NoDe-OpTiOnS', 'node[-_]options'],
  ['NpM_CoNfIg_ScRiPt_ShElL', 'script[-_]shell'],
  ['npm_config_node-options', 'node[-_]options'],
  ['WoRkSpAcE', 'workspace'],
  ['WoRkSpAcEs', 'workspaces'],
  ['NpM_CoNfIg_WoRkSpAcE', 'workspace'],
  ['npm_config_WORKSPACES', 'workspaces'],
] as const;

test.each(configurationsInterdites)(
  'refuse la clé .npmrc %s à la fin du plan',
  async (cle, diagnostic) => {
    const t = await temoin();
    t.scripts({ 'carnet:build_1.0-test': 'touch lance' });
    t.commettre('.npmrc', `  ${cle} = temoin\n`);
    const { problemes } = await t.refuser(await t.lancer(), plan([echafaudage()]));
    expect(problemes.join('\n')).toMatch(new RegExp(`^pas 76\\.3\\s*:.*${diagnostic}`, 'im'));
    expect(existsSync(join(t.depot, 'lance'))).toBe(false);
  },
);

test.each(configurationsInterdites)(
  'refuse au GO l’ajout d’un pas avec la clé .npmrc %s',
  async (cle, diagnostic) => {
    const t = await temoin();
    t.scripts({ 'carnet:build_1.0-test': 'touch lance' });
    t.commettre('.npmrc', `${cle}=temoin\n`);
    await t.accepter(plan(), [code()]);
    await t.reviser(plan([code(), echafaudage({ apres: ['76.2'] })]));
    const refus = await t.commanderBoucle(courant, 'go');
    expect(refus.statusCode).toBe(409);
    expect(refus.json()).toMatchObject({
      error: 'plan_infaisable',
      problemes: expect.arrayContaining([
        expect.stringMatching(new RegExp(`^pas 76\\.3\\s*:.*${diagnostic}`, 'i')),
      ]),
    });
    expect(t.phase()).toBe('attente_go');
    expect(existsSync(join(t.depot, 'lance'))).toBe(false);
  },
);

function poserGenerateur(t: Temoin) {
  t.commettre('scripts/gen.js', 'console.log("Carnet");\n');
  t.scripts({ 'carnet:build_1.0-test': 'npm run generer', generer: 'node scripts/gen.js' });
}

test('la faisabilité gèle le générateur nommé par un script npm imbriqué', async () => {
  const t = await temoin();
  poserGenerateur(t);
  const pas = [code({ perimetre: ['scripts/**'] }), echafaudage({ apres: ['76.2'] })];
  const { problemes } = await t.refuser(await t.lancer(), plan(pas));
  expect(problemes.join('\n')).toMatch(/^pas 76\.2\s*:.*scripts\/gen\.js/im);
});

test('releverDiff bloque le générateur de la fermeture gelée au GO', async () => {
  const t = await temoin();
  poserGenerateur(t);
  const pas = [code(), echafaudage({ apres: ['76.2'] })];
  await t.accepter(plan(pas), pas);
  expect((await t.commanderBoucle(courant, 'go')).statusCode).toBe(200);
  const go = t.tete();
  t.commettre('scripts/gen.js', 'console.log("Carnet modifié");\n');
  const sansEchafaudage = await releverDiff(t.depot, go, t.tete());
  expect(sansEchafaudage.entrees).toEqual([]);
  const releverAvecPlan: (
    depot: string,
    go: string,
    tete: string,
    planStructure: PasPlan[],
  ) => ReturnType<typeof releverDiff> = releverDiff;
  const structure = t.etat().etat.planStructure;
  expect(structure).toEqual(pas);
  const avecEchafaudage = await releverAvecPlan(t.depot, go, t.tete(), structure!);
  expect(avecEchafaudage.entrees.map(({ fichier }) => fichier)).toEqual(['scripts/gen.js']);
});

test.each([
  ['src', /src\/\*\*/],
  ['*.md', /glob à la racine/i],
] as const)('refuse le glob %s avec un diagnostic précis', async (motif, diagnostic) => {
  const t = await temoin();
  t.commettre('src/note.ts');
  const { problemes } = await t.refuser(await t.lancer(), plan([code({ perimetre: [motif] })]));
  expect(problemes.join('\n')).toMatch(/^pas 76\.2\s*:/im);
  expect(problemes.join('\n')).toMatch(diagnostic);
});

test('un boucle.geles invalide à la fin du plan escalade sans reprise', async () => {
  const t = await temoin();
  const manifeste = readFileSync(join(t.depot, 'agent.yml'), 'utf8');
  t.commettre('agent.yml', manifeste.replace('boucle:\n', 'boucle:\n  geles: invalide\n'));
  const pid = await t.lancer();
  const agent = t.etat().etat.etapes.at(-1)?.agentId;
  expect(agent).toEqual(expect.any(String));
  await expect(
    t.service.traiterEvenementAgent(agent!, { type: 'turn_end' }, { texteFinal: plan() }),
  ).resolves.toBeUndefined();
  expect(t.tours().map((tour) => tour.pid)).toEqual([pid]);
  expect(await t.lire()).toMatchObject({
    phase: 'escalade',
    escalade: {
      raison: 'manifeste_invalide',
      constats: expect.arrayContaining([expect.stringContaining('boucle.geles')]),
    },
  });
  expect(t.etat().etat.erreursPlan ?? 0).toBe(0);
});

test('une nouvelle étape plan remet le compteur à zéro après un report d’agent', async () => {
  const t = await temoin({ quotaClaude: 'allowed' });
  const premiere = await t.refuser(await t.lancer(), ancienPlan);
  const seconde = await t.refuser(premiere.pid, ancienPlan);
  const agent = t.etat().etat.etapes.at(-1)?.agentId;
  expect(agent).toEqual(expect.any(String));
  await t.service.traiterEvenementAgent(agent!, {
    type: 'quota',
    statut: 'rejected',
    kind: 'five_hour',
    resetsAt: null,
  });
  await t.service.traiterEvenementAgent(agent!, { type: 'exit', code: 1, signal: null });
  const nouveau = await t.attendreLancement(1);
  await t.attendreTour(nouveau.pid);
  expect.soft(t.etat().etat.erreursPlan ?? 0).toBe(0);
  const refus = await t.refuser(nouveau.pid, ancienPlan);
  expect(refus.problemes).toEqual(seconde.problemes);
  expect(t.etat().etat.erreursPlan).toBe(1);
});

test('après une escalade plan_infaisable, un plan relancé reçoit une reprise', async () => {
  const t = await temoin();
  const premiere = await t.refuser(await t.lancer(), ancienPlan);
  const seconde = await t.refuser(premiere.pid, ancienPlan);
  t.terminer(seconde.pid, ancienPlan);
  await t.attendreDecision(3);
  expect(await t.lire()).toMatchObject({
    phase: 'escalade',
    escalade: { raison: 'plan_infaisable' },
  });
  await t.service.arreter(courant);
  await t.service.lancer(courant);
  const nouveau = await t.attendreLancement(1);
  await t.attendreTour(nouveau.pid);
  const refus = await t.refuser(nouveau.pid, ancienPlan);
  expect(refus.problemes).toEqual(premiere.problemes);
  expect(t.etat().etat.erreursPlan).toBe(1);
});

test('le gate réel reçoit les pas triés au GO et l’API expose leurs résultats', async () => {
  const t = await temoin();
  const verifierConfigurations = [
    'test -f "$npm_config_userconfig"',
    'test ! -s "$npm_config_userconfig"',
    'test -f "$npm_config_globalconfig"',
    'test ! -s "$npm_config_globalconfig"',
  ].join(' && ');
  t.scripts({
    'carnet:build_1.0-test': verifierConfigurations + ' && printf "premier\\n" >> trace-gate',
    annexe: 'printf "second\\n" >> trace-gate',
  });
  t.commettre('.gitignore', 'trace-gate\n');
  const a = echafaudage({ id: '76.4' });
  const b = echafaudage({ commande: 'npm run annexe', apres: ['76.4'] });
  await t.accepter(plan([b, a]), [a, b]);
  expect((await t.commanderBoucle(courant, 'go')).statusCode).toBe(200);
  expect(t.etat().etat.planStructure).toEqual([a, b]);
  const dev = await t.attendreLancement(1);
  await t.attendreTour(dev.pid);
  t.commettre('note.md', 'Une note fictive.');
  await t.memory.put(
    'aid/dev-handoff/s',
    blocHandoff('Note ajoutée.'),
    { kind: 'create' },
    { author: 'test' },
  );
  const terminer = t.service.traiterEvenementAgent(t.idAgent(dev.pid), { type: 'turn_end' });
  try {
    await expect.poll(() => existsSync(t.marqueurGate), { timeout: 2500 }).toBe(true);
    expect(existsSync(join(t.depot, 'trace-gate'))).toBe(false);
  } finally {
    t.liberationGate();
    await terminer;
  }
  const trace = join(t.depot, 'trace-gate');
  expect.soft(existsSync(trace) && readFileSync(trace, 'utf8')).toBe('premier\nsecond\n');
  expect(await t.lire()).toMatchObject({
    historique: expect.arrayContaining([expect.objectContaining({ type: 'gate', issue: 'pass' })]),
    resultatGate: {
      issue: 'pass',
      echafaudages: [
        { id: '76.4', codeSortie: 0, dureeMs: expect.any(Number) },
        { id: '76.3', codeSortie: 0, dureeMs: expect.any(Number) },
      ],
    },
  });
}, 15_000);

const commandesGenerateur = [
  ['node --import tsx scripts/gen.ts', ['scripts/gen.ts']],
  ['node --experimental-strip-types scripts/gen.ts', ['scripts/gen.ts']],
  ['node --env-file=.env scripts/x.js', ['.env', 'scripts/x.js']],
  ['tsx scripts/gen.ts', ['scripts/gen.ts']],
  [`"node" 'scripts/a.js'`, ['scripts/a.js']],
  ['outil=./scripts/gen.ts; autre & exemple | suite', ['scripts/gen.ts']],
] as const;

describe.each(['gate', 'echafaudage'] as const)(
  'fichiers nommés par la fermeture du %s',
  (origine) => {
    function preparerCommande(commande: string) {
      const depot = mkdtempSync(join(tmpdir(), 'aid-gel-commande-'));
      onTestFinished(() => rmSync(depot, { recursive: true, force: true }));
      sh(depot, 'init', '-q');
      const commettre = (fichier: string, contenu = 'Contenu fictif.') => {
        mkdirSync(dirname(join(depot, fichier)), { recursive: true });
        commitFile(depot, fichier, contenu);
      };
      const tete = () => sh(depot, 'rev-parse', 'HEAD');
      const nom = 'carnet:build_1.0-test';
      commettre(
        'package.json',
        JSON.stringify({ scripts: { [nom]: 'npm run generer', generer: commande } }),
      );
      if (origine === 'gate') commettre('agent.yml', 'gates: { gate: "npm run ' + nom + '" }');
      commettre('note.md');
      const annexes = origine === 'echafaudage' ? [echafaudage({ apres: ['76.2'] })] : [];
      return { depot, commettre, tete, annexes };
    }

    test.each(commandesGenerateur)('refuse scripts/** pour %s', async (commande, fichiers) => {
      const { depot, commettre, tete, annexes } = preparerCommande(commande);
      for (const fichier of fichiers) commettre(fichier);
      const pas = [code({ perimetre: ['scripts/**'] }), ...annexes];
      const { problemes } = await verifierPlan(plan(pas), depot, tete());
      const script = fichiers.find((fichier) => fichier.startsWith('scripts/'))!;
      expect(
        (problemes ?? []).some(
          (probleme) => /^pas 76\.2\s*:/i.test(probleme) && probleme.includes(script),
        ),
      ).toBe(true);
    });

    test.each(commandesGenerateur)(
      'relève le changement des fichiers nommés dans %s',
      async (commande, fichiers) => {
        const { depot, commettre, tete, annexes } = preparerCommande(commande);
        for (const fichier of fichiers) commettre(fichier);
        const go = tete();
        for (const fichier of fichiers) commettre(fichier, 'contenu modifié');
        const diff = await releverDiff(depot, go, tete(), annexes as PasPlan[]);
        expect(diff.entrees).toEqual(
          expect.arrayContaining(fichiers.map((fichier) => expect.objectContaining({ fichier }))),
        );
      },
    );

    test.each([
      ['node scripts/a.js>out.txt', ['scripts/a.js']],
      ['outil --setup=a.js,b.js', ['a.js', 'b.js']],
    ] as const)('gèle les fichiers nommés dans %s', async (commande, fichiers) => {
      const { depot, commettre, tete, annexes } = preparerCommande(commande);
      for (const fichier of fichiers) commettre(fichier);
      const go = tete();
      for (const fichier of fichiers) commettre(fichier, 'contenu modifié');

      const diff = await releverDiff(depot, go, tete(), annexes as PasPlan[]);
      expect(diff.entrees).toEqual(
        expect.arrayContaining(fichiers.map((fichier) => expect.objectContaining({ fichier }))),
      );
    });

    test.each(['cd', 'pushd'])('contrôle le jeton %s dans un script appelé', async (jeton) => {
      const { depot, tete, annexes } = preparerCommande(`${jeton} scripts && node a.js`);
      const pas = [code(), ...annexes];
      const resultat = await verifierPlan(plan(pas), depot, tete());

      if (origine === 'gate') expect(resultat).toHaveProperty('pas', pas);
      else
        expect(resultat).toHaveProperty(
          'problemes',
          expect.arrayContaining([expect.stringMatching(new RegExp(`pas 76\\.3.*${jeton}`, 'i'))]),
        );
    });

    test('ignore un dossier et un fichier absent de l’arbre du GO', async () => {
      const { depot, commettre, tete, annexes } = preparerCommande(
        'node ./scripts; node ./scripts/nouveau.js',
      );
      commettre('scripts/existant.js');
      const pas = [code({ perimetre: ['scripts/**'] }), ...annexes];
      const go = tete();
      expect(await verifierPlan(plan(pas), depot, go)).toHaveProperty('pas', pas);
      commettre('scripts/existant.js', 'contenu modifié');
      commettre('scripts/nouveau.js');
      expect((await releverDiff(depot, go, tete(), annexes as PasPlan[])).entrees).toEqual([]);
    });
  },
);

test('76.7 : garde dans la boucle les problèmes des reprises après validation du plan', async () => {
  const t = await temoin();
  const premier = await t.refuser(await t.lancer(), ancienPlan);
  const second = await t.refuser(premier.pid, plan([code({ lit: ['introuvable.md'] })]));
  await t.accepter(plan(), [code()], second.pid);
  expect(t.etat().etat).toHaveProperty('refusPlan', {
    total: 2,
    derniers: [premier, second].map(({ problemes }) => ({ problemes, autres: 0 })),
  });
});
