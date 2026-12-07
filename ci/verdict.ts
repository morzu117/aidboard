import { CODE_PANNE_HOTE } from './jobs.js';

export const INVOCATION_RE = /^[0-9a-f]{32}$/;

export interface Verdict {
  conclusion: 'success' | 'failure' | 'action_required';
  raison: string;
}

function echec(raison: string): Verdict {
  return { conclusion: 'failure', raison };
}

export function verdictUnite(
  proprietes: Readonly<Record<string, string>>,
  invocationAttendue: string,
): Verdict {
  const { Result, ExecMainCode, ExecMainStatus, InvocationID } = proprietes;
  if (!INVOCATION_RE.test(invocationAttendue) || InvocationID !== invocationAttendue) {
    return echec('Invocation absente, invalide ou différente');
  }
  if (Result === 'timeout') return echec('Délai dépassé');
  if (ExecMainCode === '2' || ExecMainCode === '3') return echec('Arrêt par signal');
  if (ExecMainCode === '0') return echec('Exécution introuvable');
  if (ExecMainCode !== '1' || !ExecMainStatus || !/^(0|[1-9][0-9]{0,2})$/.test(ExecMainStatus)) {
    return echec('Code ou statut de sortie illisible');
  }
  const statut = Number(ExecMainStatus);
  if (statut === 0 && Result === 'success') return { conclusion: 'success', raison: 'Sortie 0' };
  if (statut > 0 && statut <= 255 && Result === 'exit-code') {
    if (statut === CODE_PANNE_HOTE) {
      return { conclusion: 'action_required', raison: 'Panne de l’hôte' };
    }
    return echec(`Sortie ${statut}`);
  }
  return echec('Résultat systemd absent ou incohérent avec la sortie');
}
