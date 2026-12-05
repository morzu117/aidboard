import type { RaisonRefusAcceptation } from '../shared/refus-acceptation.js';

const nomsTests = /^(test|it|describe|suite|xit|xtest|xdescribe|fit|fdescribe)$/;
const suites = /^(describe|suite|xdescribe|fdescribe)$/;
const chaine = /^(['"])([\s\S]*)\1$/;

// Les données littérales et les commentaires restent opaques. Le contrôle
// ne cherche que des appels directs dans les formes usuelles des recettes JS/TS.
function decouper(texte: string) {
  const jetons: string[] = [];
  const lexique =
    /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^[/\\\r\n])+\/[a-z]*|[\w$]+|=>|./gy;
  while (lexique.lastIndex < texte.length) {
    const position = lexique.lastIndex;
    const resultat = lexique.exec(texte);
    if (!resultat) return [];
    const [jeton] = resultat;
    if (/^\s|^\/\/|^\/\*/.test(jeton)) continue;
    // Une barre après une valeur peut être une division.
    if (
      jeton.startsWith('/') &&
      jeton.length > 1 &&
      /^(?:[\w$]+|[)\]]|['"`])/.test(jetons.at(-1) ?? '') &&
      !/^(return|throw|yield)$/.test(jetons.at(-1) ?? '')
    ) {
      jetons.push('/');
      lexique.lastIndex = position + 1;
    } else {
      jetons.push(jeton);
    }
  }
  return jetons;
}

function delimitations(jetons: string[]) {
  const fermetures = new Map<number, number>();
  const ouverts: number[] = [];
  const paires: Record<string, string> = { ')': '(', '}': '{', ']': '[' };
  for (const [indice, jeton] of jetons.entries()) {
    if (/^[({[]$/.test(jeton)) ouverts.push(indice);
    if (/^[)}\]]$/.test(jeton)) {
      const debut = ouverts.pop();
      if (debut === undefined || jetons[debut] !== paires[jeton]) return new Map<number, number>();
      fermetures.set(debut, indice);
    }
  }
  return ouverts.length ? new Map<number, number>() : fermetures;
}

function argumentsAppel(jetons: string[], fermetures: Map<number, number>, ouverture: number) {
  const fin = fermetures.get(ouverture);
  if (fin === undefined) return [];
  const argumentsLus: string[][] = [];
  let debut = ouverture + 1;
  for (let i = debut; i < fin; i++) {
    if (jetons[i] === ',') {
      argumentsLus.push(jetons.slice(debut, i));
      debut = i + 1;
    }
    i = fermetures.get(i) ?? i;
  }
  if (debut < fin) argumentsLus.push(jetons.slice(debut, fin));
  return argumentsLus;
}

function assertionTautologique(corps: string[]) {
  const fermetures = delimitations(corps);
  for (const [i, nom] of corps.entries()) {
    if (corps[i - 1] === '.') continue;
    let gauche: string[] | undefined;
    let droite: string[] | undefined;
    if (
      nom === 'assert' &&
      corps[i + 1] === '.' &&
      /^(equal|strictEqual|deepEqual|deepStrictEqual)$/.test(corps[i + 2] ?? '') &&
      corps[i + 3] === '('
    ) {
      [gauche, droite] = argumentsAppel(corps, fermetures, i + 3);
    }
    const finExpect = nom === 'expect' && corps[i + 1] === '(' && fermetures.get(i + 1);
    if (
      typeof finExpect === 'number' &&
      corps[finExpect + 1] === '.' &&
      /^(toBe|toEqual|toStrictEqual)$/.test(corps[finExpect + 2] ?? '') &&
      corps[finExpect + 3] === '('
    ) {
      [gauche] = argumentsAppel(corps, fermetures, i + 1);
      [droite] = argumentsAppel(corps, fermetures, finExpect + 3);
    }
    if (gauche?.length && gauche.join('\0') === droite?.join('\0')) return true;
  }
  return false;
}

function examinerArguments(args: string[][]): RaisonRefusAcceptation | undefined {
  const options = args.find(([premier]) => premier === '{');
  if (options) {
    const proprietes = argumentsAppel(options, delimitations(options), 0);
    const saut = proprietes.find(
      ([nom, deuxPoints]) => deuxPoints === ':' && /^(skip|'skip'|"skip")$/.test(nom ?? ''),
    );
    if (saut?.length === 3 && (saut[2] === 'true' || /^(['"])\s*\1$/.test(saut[2]!)))
      return 'test_sans_raison';
    if (saut && (saut.length !== 3 || saut[2] !== 'false')) return;
  }

  const rappel = args.at(-1);
  if (!rappel) return;
  const debut = rappel[0] === 'async' ? 1 : 0;
  const fermetures = delimitations(rappel);
  const finParametres = fermetures.get(debut);
  let corps: string[];
  if (rappel[debut] === '(' && finParametres !== undefined && rappel[finParametres + 1] === '=>') {
    corps = rappel.slice(finParametres + 2);
  } else if (rappel[debut] === 'function') {
    const fin = fermetures.get(rappel.indexOf('(', debut + 1));
    if (fin === undefined || rappel[fin + 1] !== '{') return;
    corps = rappel.slice(fin + 1);
  } else {
    return;
  }
  if (assertionTautologique(corps)) return 'assertion_tautologique';

  // Un appel inconnu peut déléguer l'assertion. Seules les opérations
  // manifestement sans vérification sont retenues ici.
  const bloc = corps[0] === '{' && delimitations(corps).get(0) === corps.length - 1;
  const instructions = bloc ? corps.slice(1, -1) : corps;
  const finLecture =
    instructions[0] === 'readFileSync' &&
    instructions[1] === '(' &&
    delimitations(instructions).get(1);
  if (
    (bloc && instructions.every((jeton) => jeton === ';')) ||
    (typeof finLecture === 'number' &&
      instructions.slice(finLecture + 1).every((jeton) => jeton === ';'))
  )
    return 'test_sans_assertion';
}

export function analyserSource(texte: string) {
  const jetons = decouper(texte);
  const fermetures = delimitations(jetons);
  const cas = new Map<string, number>();
  let raison: RaisonRefusAcceptation | undefined;

  for (const [i, nom] of jetons.entries()) {
    if (!nomsTests.test(nom) || jetons[i - 1] === '.') continue;
    const marque = jetons[i + 1] === '.' ? jetons[i + 2] : undefined;
    const ouverture = i + (marque ? 3 : 1);
    if (jetons[ouverture] !== '(' || !fermetures.has(ouverture)) continue;
    const args = argumentsAppel(jetons, fermetures, ouverture);
    const titre = args[0]?.length === 1 ? chaine.exec(args[0][0]!)?.[2] : undefined;
    if (titre !== undefined && !suites.test(nom)) cas.set(titre, (cas.get(titre) ?? 0) + 1);
    if (/^(skip|only|todo)$/.test(marque ?? '') || /^[xf]/.test(nom)) raison ??= 'test_inoperant';
    if (marque === 'fails') raison ??= 'test_echec_attendu';
    if (!marque && /^(test|it)$/.test(nom)) raison ??= examinerArguments(args);
  }

  return { cas, raison };
}
