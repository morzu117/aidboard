import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { liensSwairm, parseRechercheCartes } from '../src/shared/swairm-board.js';
import { chargerContratAvis } from './helpers/avis.js';

const dossier = join(import.meta.dirname, 'fixtures', 'swairm');

test.each(readdirSync(dossier).filter((fichier) => fichier.endsWith('.json')))(
  'lit %s avec son format historique et le format courant',
  async (fichier) => {
    const { parseAsk, parseAsks } = await chargerContratAvis();
    const brut = JSON.parse(readFileSync(join(dossier, fichier), 'utf8'));
    const liste = brut.format === 'swairm-asks/1';
    const lire = liste ? parseAsks : parseAsk;
    const format = liste ? 'aid-avis-liste/1' : 'aid-avis/1';
    const contenu = liste
      ? { demandes: brut.demandes, erreurs: brut.erreurs }
      : { id: brut.id, question: brut.question, accord: brut.accord };
    expect(lire(brut)).toMatchObject(contenu);
    expect(lire({ ...brut, format })).toMatchObject({ ...contenu, format });
  },
);

test('DM104 : une carte du board conserve son lien Swairm', () => {
  const recherche = JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures', 'board', 'cards-search.json'), 'utf8'),
  );
  const carte = parseRechercheCartes(recherche)?.value.cards[0];
  expect(carte?.body).toBe('Swairm: exemple/depot#12');
  expect(liensSwairm(carte?.body ?? '')).toEqual([{ projet: 'exemple/depot', id: '12' }]);
});
