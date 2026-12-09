import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { expect, test } from 'vitest';
import type { CorpsDemandeV2 } from '../../src/shared/confirmations.js';
import { CONTEXTE_DEMANDE } from '../../src/shared/pda.js';
import { lireDemandes } from '../../web/src/data/pda.js';

test('le PDA web recalcule l’empreinte de la demande dans le résumé signé', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const cle = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x!, 'base64url'),
    Buffer.from(y!, 'base64url'),
  ]).toString('base64url');
  const demande = 'Préparer\r\nla note 📚';
  const empreinte = createHash('sha256').update(demande).digest('hex').slice(0, 8);
  const emise = Date.now();
  const corps: CorpsDemandeV2 = {
    v: 2,
    id: Buffer.alloc(16).toString('base64url'),
    action: 'boucle',
    classe: 'toujours',
    params: { topicId: 'sujet-1', commande: 'lancer', reponse: null, demande },
    resume: `Boucle du sujet sujet-1 : lancer — demande ${empreinte} « Préparer la note 📚 »`,
    numero: null,
    emise,
    echeance: emise + 60_000,
  };

  function signer(corpsDemande: CorpsDemandeV2) {
    const octets = Buffer.from(JSON.stringify(corpsDemande));
    return {
      corps: octets.toString('base64url'),
      sig: sign('sha256', Buffer.concat([Buffer.from(CONTEXTE_DEMANDE), octets]), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    };
  }

  const valide = signer(corps);
  // L’aperçu est identique après normalisation, mais l’empreinte doit changer.
  const resumePerime = signer({
    ...corps,
    params: { ...corps.params, demande: 'Préparer\nla note 📚' },
  });
  const reponse = new Response(JSON.stringify([valide, resumePerime]));
  expect(await lireDemandes(reponse, cle)).toEqual({
    demandes: [{ demande: corps, corps: valide.corps }],
    illisibles: 1,
  });
});
