import { maskSecrets } from '../src/daemon/secrets.js';
import { finJournal } from './journal.js';
import type { ResultatDepot } from './resultat-depot.js';
import { conclusionBilan, RAISON_PLACE_DISQUE, type BilanDepot } from './superviseur.js';
import {
  JUGE_PAR,
  revueVide,
  uniteAttendue,
  validerRevue,
  validerVerdictDepot,
  type JobVerdict,
  type RevueVerdict,
  type VerdictDepot,
} from './verdict-depot-schema.js';

export {
  JUGE_PAR,
  validerVerdictDepot,
  type ConclusionVerdict,
  type JobVerdict,
  type RevueVerdict,
  type VerdictDepot,
} from './verdict-depot-schema.js';

/** Un résultat définitif n'est ni annulé ni en attente de place disque : il peut être publié. */
function resultatPubliable(resultat: ResultatDepot): boolean {
  if (resultat.conclusion === 'cancelled') return false;
  return !(resultat.conclusion === 'action_required' && resultat.raison === RAISON_PLACE_DISQUE);
}

/**
 * Construit le verdict d'une tête à partir de son bilan et des résultats de ses jobs.
 * Rend `null` si un job manque, si un résultat sort de l'identité du bilan, s'il n'est pas
 * définitif, si la conclusion recalculée diffère de celle du bilan, ou si le verdict obtenu
 * n'est pas valide : rien n'est publié dans ce cas.
 *
 * Avec la revue calculée (77.5.1), le verdict est `aid-ci-verdict/2` : sa conclusion est celle
 * du bilan, sauf un bilan `success` dont la revue n'est pas vide, qui devient `action_required`
 * (D77.5-b). Une revue invalide ne donne aucun verdict.
 */
export function construireVerdictDepot(
  bilan: BilanDepot,
  resultats: readonly ResultatDepot[],
  jugeLe: string,
  revue?: RevueVerdict,
): VerdictDepot | null {
  const { depot, tete, main, empreinte } = bilan;
  const retenus: ResultatDepot[] = [];
  const jobs: JobVerdict[] = [];

  for (const nom of bilan.jobs) {
    const resultat = resultats.find((candidat) => candidat.job === nom);
    if (
      !resultat ||
      resultat.depot !== depot ||
      resultat.tete !== tete ||
      resultat.main !== main ||
      resultat.empreinte !== empreinte ||
      !resultatPubliable(resultat)
    ) {
      return null;
    }
    const unite = uniteAttendue({ depot, tete, main, job: nom });
    if (!unite) return null;
    retenus.push(resultat);
    jobs.push({
      nom,
      unite,
      conclusion: resultat.conclusion,
      raison: maskSecrets(resultat.raison),
      debut: resultat.debut,
      fin: resultat.fin,
      invocation: resultat.invocation,
      journal: finJournal(resultat.journal),
    });
  }

  if (conclusionBilan(retenus) !== bilan.conclusion) return null;

  if (revue !== undefined) {
    const lue = validerRevue(revue);
    if (!lue) return null;
    return validerVerdictDepot({
      schema: 'aid-ci-verdict/2',
      depot,
      tete,
      main,
      empreinte,
      conclusion:
        bilan.conclusion === 'success' && !revueVide(lue) ? 'action_required' : bilan.conclusion,
      jobs,
      juge_le: jugeLe,
      juge_par: JUGE_PAR,
      revue: lue,
      refus: null,
      fusion: null,
    });
  }

  return validerVerdictDepot({
    schema: 'aid-ci-verdict/1',
    depot,
    tete,
    main,
    empreinte,
    conclusion: bilan.conclusion,
    jobs,
    juge_le: jugeLe,
    juge_par: JUGE_PAR,
  });
}
