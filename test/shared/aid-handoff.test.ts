import { describe, expect, it } from 'vitest';
import { lireHandoff } from '../../src/shared/aid-handoff.js';

const HANDOFF = { schema: 'aid-handoff/1', outcome: 'pass' };
const ECART = { point: '74.2', description: 'Cas ajouté', justification: 'Couvre la limite' };
const ARRET = { categorie: 'test_faux', question: 'Quel résultat faut-il attendre ?' };
const POINT = { point: '74.2', etat: 'couvert' };
const POINT_NON_TESTABLE = {
  point: '74.3',
  etat: 'non_testable',
  raison: 'Cette étape dépend de la boucle.',
};

function blocJson(texte: string): string {
  return `\`\`\`json\n${texte}\n\`\`\``;
}

function bloc(donnees: object): string {
  return blocJson(JSON.stringify(donnees));
}

const TAILLE_MAX_PAGE = 256 * 1024;
const BLOC_VALIDE = bloc(HANDOFF);
const OCTETS_PROSE = TAILLE_MAX_PAGE - Buffer.byteLength(BLOC_VALIDE) - 1;
const PAGE_LIMITE = `${'é'.repeat(Math.floor(OCTETS_PROSE / 2))}${' '.repeat(OCTETS_PROSE % 2)}\n${BLOC_VALIDE}`;

describe('lecture du handoff', () => {
  it('extrait le bloc du dev dans une page de prose', () => {
    const handoff = {
      ...HANDOFF,
      ecarts: [ECART],
      laisse_de_cote: ['Intégration à la boucle'],
      raisonnement: 'Les schémas sont indépendants de la boucle.',
    };
    expect(lireHandoff(`## Livraison\n\n${bloc(handoff)}\n\nFin de page.`)).toEqual({
      ok: true,
      handoff,
    });
  });

  it.each(['test_faux', 'conception', 'perimetre', 'environnement'])(
    'accepte un fail du dev avec un arrêt de catégorie %s',
    (categorie) => {
      const handoff = { ...HANDOFF, outcome: 'fail', arret: { ...ARRET, categorie } };
      expect(lireHandoff(bloc(handoff))).toEqual({ ok: true, handoff });
    },
  );

  it('conserve les points couverts et la raison des points non testables', () => {
    const handoff = { ...HANDOFF, points: [POINT, POINT_NON_TESTABLE] };
    expect(lireHandoff(bloc(handoff))).toEqual({ ok: true, handoff });
  });

  it.each(['cannot_evaluate', 'skipped'])(
    'accepte l’outcome %s du vocabulaire commun',
    (outcome) => {
      const handoff = { ...HANDOFF, outcome };
      expect(lireHandoff(bloc(handoff))).toEqual({ ok: true, handoff });
    },
  );

  it('accepte une page de 256 Kio exactement', () => {
    expect(lireHandoff(PAGE_LIMITE)).toEqual({ ok: true, handoff: HANDOFF });
  });

  it.each([
    ['une page sans bloc', 'Livraison terminée.'],
    ['deux blocs JSON', `${BLOC_VALIDE}\n\n${BLOC_VALIDE}`],
    ['un bloc JSON non fermé', BLOC_VALIDE.slice(0, -3)],
    ['du JSON mal formé', blocJson('{"schema":')],
    ['une clé inconnue', bloc({ ...HANDOFF, supplement: 'Texte' })],
    ['une tête réservée au daemon', bloc({ ...HANDOFF, tete: 'a'.repeat(40) })],
    ['un gate réservé au daemon', bloc({ ...HANDOFF, gate: 0 })],
    ['un schéma inconnu', bloc({ ...HANDOFF, schema: 'aid-handoff/2' })],
    ['un outcome inconnu', bloc({ ...HANDOFF, outcome: 'delai_depasse' })],
    ['un fail sans arrêt', bloc({ ...HANDOFF, outcome: 'fail' })],
    [
      'une catégorie d’arrêt inconnue',
      bloc({ ...HANDOFF, outcome: 'fail', arret: { ...ARRET, categorie: 'autre' } }),
    ],
    [
      'un point non testable sans raison',
      bloc({ ...HANDOFF, points: [{ point: '74.3', etat: 'non_testable' }] }),
    ],
    ['un état de point inconnu', bloc({ ...HANDOFF, points: [{ ...POINT, etat: 'autre' }] })],
    ['un mauvais type', bloc({ ...HANDOFF, laisse_de_cote: [42] })],
    ['une page de 256 Kio plus un octet', ` ${PAGE_LIMITE}`],
  ])('refuse %s', (_cas, page) => {
    expect(lireHandoff(page)).toEqual({ ok: false, raison: expect.stringMatching(/\S/) });
  });

  describe.each(['__proto__', 'constructor', 'prototype'])('clé interdite %s', (cle) => {
    it.each([
      ['à la racine', { ...HANDOFF, [cle]: {} }],
      ['dans un écart', { ...HANDOFF, ecarts: [{ ...ECART, [cle]: {} }] }],
      ['dans un arrêt', { ...HANDOFF, outcome: 'fail', arret: { ...ARRET, [cle]: {} } }],
      ['dans un point', { ...HANDOFF, points: [{ ...POINT, [cle]: {} }] }],
    ])('la refuse %s', (_cas, handoff) => {
      expect(lireHandoff(bloc(handoff))).toEqual({
        ok: false,
        raison: expect.stringMatching(/\S/),
      });
    });
  });
});
