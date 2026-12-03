/// <reference types="vite/client" />
import { beforeAll, expect, test } from 'vitest';

type LirePerimetre = (
  plan: string,
) => { ok: true; motifs: string[] } | { ok: false; raison: string };

// Le module sera livré par le dev. Son absence doit échouer dans une assertion.
const modules = import.meta.glob<{ lirePerimetre: LirePerimetre }>(
  '../../src/daemon/boucle/perimetre.ts',
);
let lirePerimetre: LirePerimetre | undefined;

beforeAll(async () => {
  lirePerimetre = (await modules['../../src/daemon/boucle/perimetre.ts']?.())?.lirePerimetre;
});

const plan = '## Plan\nAjouter une note.\n\n';
const bloc = (contenu: string) => plan + '```perimetre\n' + contenu + '\n```\n';

test('lit les motifs dans le bloc perimetre du plan', () => {
  expect(lirePerimetre?.(bloc('["src/**", "note.md"]'))).toEqual({
    ok: true,
    motifs: ['src/**', 'note.md'],
  });
});

test.each([
  ['bloc absent', plan, 'perimetre_absent'],
  ['JSON invalide', bloc('["note.md"'), 'perimetre_malforme'],
  ['objet au lieu d’une liste', bloc('{"motifs":["note.md"]}'), 'perimetre_malforme'],
  ['élément non textuel', bloc('["note.md", 12]'), 'perimetre_malforme'],
  ['clôture manquante', plan + '```perimetre\n["note.md"]', 'perimetre_malforme'],
  ['liste vide', bloc('[]'), 'perimetre_vide'],
])('refuse un périmètre avec %s', (_cas, texte, raison) => {
  expect(lirePerimetre?.(texte)).toEqual({ ok: false, raison });
});

test.each(['**', '*', '/', '.', './**'])('refuse le motif trop large %s', (motif) => {
  expect(lirePerimetre?.(bloc(JSON.stringify(['note.md', motif])))).toEqual({
    ok: false,
    raison: 'perimetre_trop_large',
  });
});
