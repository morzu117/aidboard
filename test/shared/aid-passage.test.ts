import { describe, expect, it } from 'vitest';
import { construirePassage, lirePassage } from '../../src/shared/aid-passage.js';

const TETE = 'a'.repeat(40);
const ARTEFACT = { type: 'page', ref: 'exemple/dev-handoff/livraison', revision: 4 };
const PASSAGE = {
  id: '12345678-abcd-4000-8000-123456789abc',
  action: 'aid.dev.livrer',
  tache: 'exemple/livraison',
  etape: 'dev',
  tentative: 2,
  outcome: 'pass',
  tete: TETE,
  evidence: `built-head=${TETE} gate=0 tests=12 fichiers=3`,
  artefacts: [ARTEFACT],
  aid: { handoff: { schema: 'aid-handoff/1', outcome: 'pass' } },
};
const ENVELOPPE = { schema: 'aid-passage/1', ...PASSAGE };
const REFUS = { ok: false, raison: expect.stringMatching(/\S/) };

describe('construction du passage', () => {
  it('construit une enveloppe qui survit à un aller-retour JSON', () => {
    const resultat = construirePassage(PASSAGE);
    expect(resultat).toEqual({ ok: true, passage: ENVELOPPE });
    if (resultat.ok === false) return;
    expect(lirePassage(JSON.stringify(resultat.passage))).toEqual(resultat);
  });

  it.each([
    ['aid.plan.rendre', 'plan', 'pass', 'Plan enregistré'],
    ['aid.acceptation.livrer', 'acceptation', 'pass', `built-head=${TETE}`],
    ['aid.acceptation.arreter', 'acceptation', 'fail', 'Acceptation arrêtée'],
    ['aid.dev.livrer', 'dev', 'pass', `built-head=${TETE}`],
    ['aid.dev.arreter', 'dev', 'fail', 'Développement arrêté'],
    ['aid.gate.rendre', 'gate', 'pass', `validated-head=${TETE}`],
    ['aid.revue.rendre', 'revue', 'pass', `validated-head=${TETE}`],
    ['aid.triage.router', 'triage', 'pass', 'Route enregistrée'],
    ['aid.merge.fusionner', 'merge', 'pass', 'Fusion effectuée'],
    ['aid.boucle.escalader', 'escalade', 'cannot_evaluate', 'Escalade enregistrée'],
  ])('conserve l’action %s dans l’espace aid.', (action, etape, outcome, evidence) => {
    const resultat = construirePassage({ ...PASSAGE, action, etape, outcome, evidence, aid: {} });
    expect(resultat).toMatchObject({ ok: true, passage: { action } });
    if (resultat.ok === false) return;
    expect(resultat.passage.action).toMatch(/^aid\./);
  });

  it('accepte une evidence de 4 000 caractères', () => {
    const evidence = PASSAGE.evidence.padEnd(4000, 'é');
    expect(construirePassage({ ...PASSAGE, evidence })).toEqual({
      ok: true,
      passage: { ...ENVELOPPE, evidence },
    });
  });

  it.each([
    ['un UUID en majuscules', '12345678-ABCD-4000-8000-123456789ABC'],
    ['un UUID sans tirets', '12345678abcd40008000123456789abc'],
    ['un UUID avec accolades', '{12345678-abcd-4000-8000-123456789abc}'],
    ['un UUID suivi d’un saut de ligne', `${PASSAGE.id}\n`],
    ['un identifiant qui n’est pas un UUID', 'identifiant'],
  ])('refuse %s', (_cas, id) => {
    expect(construirePassage({ ...PASSAGE, id })).toEqual(REFUS);
  });

  it.each([
    ['une action aid inconnue', { action: 'aid.dev.inconnue' }],
    ['une action hors de l’espace aid', { action: 'dev.livrer' }],
    ['une clé inconnue', { supplement: true }],
    ['un type d’artefact inconnu', { artefacts: [{ ...ARTEFACT, type: 'inconnu' }] }],
    ['un outcome inconnu', { outcome: 'delai_depasse' }],
    ['une evidence de 4 001 caractères', { evidence: PASSAGE.evidence.padEnd(4001, 'é') }],
  ])('refuse %s', (_cas, ecart) => {
    expect(construirePassage({ ...PASSAGE, ...ecart })).toEqual(REFUS);
  });

  it.each(['verb', 'args', 'request_id'])('refuse la clé du proxy %s', (cle) => {
    expect(construirePassage({ ...PASSAGE, [cle]: 'exemple' })).toEqual(REFUS);
    expect(lirePassage(JSON.stringify({ ...ENVELOPPE, [cle]: 'exemple' }))).toEqual(REFUS);
  });

  it.each([
    ['aid.dev.livrer', 'dev', 'built-head', 'validated-head'],
    ['aid.acceptation.livrer', 'acceptation', 'built-head', 'validated-head'],
    ['aid.gate.rendre', 'gate', 'validated-head', 'built-head'],
    ['aid.revue.rendre', 'revue', 'validated-head', 'built-head'],
  ])('exige la preuve de tête de %s', (action, etape, jeton, autreJeton) => {
    expect(
      construirePassage({ ...PASSAGE, action, etape, evidence: `${autreJeton}=${TETE}` }),
    ).toEqual(REFUS);
    expect(
      construirePassage({ ...PASSAGE, action, etape, evidence: `${jeton}=${TETE.slice(1)}` }),
    ).toEqual(REFUS);
    expect(construirePassage({ ...PASSAGE, action, etape, evidence: `${jeton}=${TETE}a` })).toEqual(
      REFUS,
    );
  });
});

describe('lecture du passage', () => {
  const JSON_VALIDE = JSON.stringify(ENVELOPPE);

  function bloc(texte: string): string {
    return `\`\`\`aid-passage/1\n${texte}\n\`\`\``;
  }

  it('extrait une enveloppe d’un bloc aid-passage/1 dans une page', () => {
    expect(lirePassage(`Données de l’étape\n\n${bloc(JSON_VALIDE)}\n\nFin.`)).toEqual({
      ok: true,
      passage: ENVELOPPE,
    });
  });

  it.each([
    ['un texte sans enveloppe', 'Étape terminée'],
    ['deux blocs balisés', `${bloc(JSON_VALIDE)}\n\n${bloc(JSON_VALIDE)}`],
    ['un JSON mal formé', '{"schema":'],
    ['un mauvais schéma', JSON.stringify({ ...ENVELOPPE, schema: 'aid-passage/2' })],
    ['une action inconnue', JSON.stringify({ ...ENVELOPPE, action: 'aid.dev.inconnue' })],
    ['une page au-delà de 256 Kio', `${'é'.repeat(128 * 1024)}\n${bloc(JSON_VALIDE)}`],
  ])('refuse %s', (_cas, texte) => {
    expect(lirePassage(texte)).toEqual(REFUS);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuse la clé interdite %s dans les données d’étape',
    (cle) => {
      const donnees = { ...PASSAGE, aid: { handoff: { ...PASSAGE.aid.handoff, [cle]: {} } } };
      expect(construirePassage(donnees)).toEqual(REFUS);
      expect(lirePassage(JSON.stringify({ schema: ENVELOPPE.schema, ...donnees }))).toEqual(REFUS);
    },
  );
});
