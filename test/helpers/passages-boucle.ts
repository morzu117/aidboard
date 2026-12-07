import type { AidPassage } from '../../src/shared/aid-passage.js';

const teteA = 'a'.repeat(40);
const teteB = 'b'.repeat(40);
const commun = { schema: 'aid-passage/1', tache: 'aid/sujet-fictif', tentative: 1 } as const;

export const passagePlan = {
  ...commun,
  id: '00000000-0000-4000-8000-000000000001',
  action: 'aid.plan.rendre',
  etape: 'plan',
  outcome: 'pass',
  tete: teteA,
  evidence: 'plan enregistré',
  artefacts: [{ type: 'page', ref: 'aid/plan/sujet-fictif', revision: 1 }],
  aid: {},
} satisfies AidPassage;

export const passageEscalade = {
  ...commun,
  id: '00000000-0000-4000-8000-000000000002',
  action: 'aid.boucle.escalader',
  etape: 'escalade',
  outcome: 'cannot_evaluate',
  tete: teteA,
  evidence: `head=${teteA}`,
  artefacts: [],
  aid: { issue: 'needs_input', question: 'Quel contenu écrire ?' },
} satisfies AidPassage;

export const passageDev = {
  ...commun,
  id: '00000000-0000-4000-8000-000000000003',
  action: 'aid.dev.livrer',
  etape: 'dev',
  outcome: 'pass',
  tete: teteB,
  evidence: `built-head=${teteB} fichiers=1`,
  artefacts: [{ type: 'commit', ref: teteB }],
  aid: {},
} satisfies AidPassage;
