import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

const racine = join(import.meta.dirname, '..');
const serviceBoucle = 'src/daemon/boucle/service.ts';

function fichiersSources(dossier: string): string[] {
  return readdirSync(dossier, { withFileTypes: true }).flatMap((entree) => {
    const chemin = join(dossier, entree.name);
    if (entree.isDirectory()) return fichiersSources(chemin);
    return /\.[cm]?[jt]sx?$/.test(entree.name) ? [chemin] : [];
  });
}

function estIdentifiant(expression: ts.Node | undefined, nom: string): boolean {
  return expression !== undefined && ts.isIdentifier(expression) && expression.text === nom;
}

function receveurPorte(expression: ts.Expression): 'interne' | 'route' | undefined {
  const receveur = ts.isNonNullExpression(expression) ? expression.expression : expression;
  if (estIdentifiant(receveur, 'porte')) return 'route';
  if (!ts.isPropertyAccessExpression(receveur) || receveur.name.text !== 'porte') return;
  const deps = receveur.expression;
  if (estIdentifiant(deps, 'deps')) return 'route';
  if (
    ts.isPropertyAccessExpression(deps) &&
    deps.name.text === 'deps' &&
    deps.expression.kind === ts.SyntaxKind.ThisKeyword
  )
    return 'interne';
}

function appelsSansRequete(nom: string, source: string): string[] {
  const arbre = ts.createSourceFile(nom, source, ts.ScriptTarget.Latest, true);
  const erreurs: string[] = [];

  function visiter(noeud: ts.Node) {
    if (
      ts.isCallExpression(noeud) &&
      ts.isPropertyAccessExpression(noeud.expression) &&
      noeud.expression.name.text === 'demander'
    ) {
      const receveur = receveurPorte(noeud.expression.expression);
      const requete = noeud.arguments[2];
      const action = noeud.arguments[0];
      const appelInterne =
        nom === serviceBoucle &&
        receveur === 'interne' &&
        noeud.arguments.length === 2 &&
        action !== undefined &&
        ts.isStringLiteral(action) &&
        action.text === 'merge';
      if (receveur && !appelInterne && !estIdentifiant(requete, 'req')) {
        const { line } = arbre.getLineAndCharacterOfPosition(noeud.getStart(arbre));
        erreurs.push(
          `${nom}:${line + 1} — ${noeud.expression.getText(arbre)} attend req en troisième argument`,
        );
      }
    }
    ts.forEachChild(noeud, visiter);
  }

  visiter(arbre);
  return erreurs;
}

test('chaque appel HTTP à demander transmet req à la porte', () => {
  const fichiers = [
    ...fichiersSources(join(racine, 'src/daemon/routes')),
    join(racine, 'src/daemon/server.ts'),
    join(racine, serviceBoucle),
  ];
  expect(
    fichiers.flatMap((fichier) =>
      appelsSansRequete(relative(racine, fichier), readFileSync(fichier, 'utf8')),
    ),
  ).toEqual([]);
});

test('le garde signale un appel multiligne sans req malgré les virgules dans ses paramètres', () => {
  const nom = 'src/daemon/routes/exemple.ts';
  const source = `porte.demander(
    'merge',
    { topicId: 'sujet-fictif', params: construire('a', 'b') },
  );`;
  expect(appelsSansRequete(nom, source)).toEqual([
    `${nom}:1 — porte.demander attend req en troisième argument`,
  ]);
  expect(appelsSansRequete(nom, source.replace(');', 'req, );'))).toEqual([]);
  expect(appelsSansRequete(nom, source.replace(');', 'undefined, );'))).toHaveLength(1);
});

test.each([
  'porte . demander',
  'porte! . demander',
  'deps\n  . porte . demander',
  'deps\n  . porte! . demander',
  'deps\n  . porte\n  ?. demander',
])('le garde reconnaît le receveur de %s', (appel) => {
  const nom = 'src/daemon/routes/exemple.ts';
  expect(appelsSansRequete(nom, `${appel}\n('merge', entree);`)).toHaveLength(1);
  expect(appelsSansRequete(nom, `${appel}\n('merge', entree, req);`)).toEqual([]);
});

test('le garde ignore une demande Swairm sans req', () => {
  const source = 'swairm.demander(x);';
  expect(appelsSansRequete('src/daemon/routes/exemple.ts', source)).toEqual([]);
});

test('le seul appel interne admis est le merge du ServiceBoucle', () => {
  const source = "this.deps.porte.demander('merge', entree);";
  expect(appelsSansRequete(serviceBoucle, source)).toEqual([]);
  expect(appelsSansRequete('src/daemon/server.ts', source)).toHaveLength(1);
  expect(appelsSansRequete(serviceBoucle, source.replace("'merge'", "'boucle'"))).toHaveLength(1);
});
