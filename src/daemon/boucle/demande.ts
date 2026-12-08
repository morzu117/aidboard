import {
  contientCaractereInvisible,
  REFUS_CARACTERE_INVISIBLE,
} from '../../shared/demande-boucle.js';
import { nettoyer } from '../../shared/nettoyage.js';
import { AidHttpError } from '../errors.js';

export function verifierDemande(valeur: unknown): string {
  if (typeof valeur === 'string' && contientCaractereInvisible(valeur))
    throw new AidHttpError(400, REFUS_CARACTERE_INVISIBLE.erreur, REFUS_CARACTERE_INVISIBLE);
  const texte = typeof valeur === 'string' ? valeur.trim() : '';
  if (!texte || [...texte].length > 4000)
    throw new AidHttpError(400, 'demande_invalide', { erreur: 'demande_invalide' });
  const filtre = nettoyer(texte);
  if (!filtre.ok)
    throw new AidHttpError(400, 'demande_refusee', {
      erreur: 'demande_refusee',
      classe: filtre.classe,
    });
  return texte;
}

export function verifierReponseAgent(reponse: unknown): string {
  if (typeof reponse !== 'string' || !reponse.trim() || reponse.length > 4096)
    throw new AidHttpError(400, 'Réponse invalide');
  return reponse;
}
