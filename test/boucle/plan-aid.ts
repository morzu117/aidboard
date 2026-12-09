import type { Db } from '../../src/daemon/db.js';

import type { PasPlan } from '../../src/daemon/boucle/plan-structure.js';

export function blocPlanAid(perimetre: string[], pas?: PasPlan[], id = '69.7') {
  const plan = {
    schema: 'aid-plan/1',
    intention: 'Préparer la note.',
    pas: pas ?? [
      {
        id,
        titre: 'Préparer la note',
        type: 'code',
        critere: 'La note contient le texte attendu.',
        effort: 'standard',
        apres: [],
        perimetre,
      },
    ],
  };
  return '\n\n```aid-plan\n' + JSON.stringify(plan) + '\n```';
}

export function retirerFormatPlan(db: Db, sujet: string) {
  db.prepare(
    "UPDATE boucles SET donnees = json_remove(donnees, '$.formatPlan') WHERE sujet_id = ?",
  ).run(sujet);
}
