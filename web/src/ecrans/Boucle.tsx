import { libellesRefusAcceptation } from '../../../src/shared/refus-acceptation.js';
import { Link } from 'react-router';
import type { MesuresSujet } from '../../../src/daemon/boucle/mesures-sujet.js';
import { lignesEtape, lignesSujet } from '../../../src/shared/affichage-mesures-boucle.js';
import { limitesBoucle } from '../../../src/shared/limites-boucle.js';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ServiceBoucle } from '../../../src/daemon/boucle/service.js';
import { AidApiError } from '../data/api.js';
import { useAidClient } from '../data/useAidState.js';
import { EcartBrouillon, PanneauPreparation, type VuePreparation } from './PreparationBoucle.js';
import { useConfirmation } from '../ui/AttenteConfirmation.js';

type VueBoucle = ReturnType<ServiceBoucle['lire']>;

function libelleEchelon(echelon: NonNullable<VueBoucle['historique'][number]['echelle']>) {
  return [`Échelon ${echelon.rang}`, echelon.fournisseur, echelon.modele]
    .filter(Boolean)
    .join(' · ');
}
const LIBELLES = {
  decouverte: 'Découverte',
  attente_decouverte: 'Découverte à valider',
  plan: 'Plan',
  attente_go: 'En attente du GO',
  acceptation: 'Acceptation',
  dev: 'Dev',
  gate: 'Gate',
  revue: 'Revue',
  triage: 'Triage',
  livraison_prete: 'Livraison prête',
  merge: 'Merge',
  merge_en_cours: 'Merge en cours',
  mergee: 'Mergée',
  escalade: 'Escalade',
  arretee: 'Arrêtée',
};

const SOUS_ETATS = {
  pousser: 'Poussée de la branche',
  pr: 'Ouverture de la PR',
  ci: 'Vérification de la CI',
  attente: 'Délai avant le merge',
  merger: 'Fusion',
};

const CONDITIONS: Record<string, string> = {
  livraison: 'Livraison prête',
  gate: 'Gate sur la tête',
  acceptation: 'Tests d’acceptation intacts',
  revue: 'Revue sans finding',
  fournisseurs: 'Fournisseurs distincts',
  perimetre: 'Périmètre respecté',
  controles: 'Contrôles du dépôt',
  tetes: 'Têtes identiques',
  base: 'Base à jour',
  ci: 'CI verte',
  sources: 'Sources des checks requis',
  arret: 'Boucle toujours active',
  pr: 'PR conforme',
  protection: 'Protection stricte de la branche',
  isolation: 'Isolation des agents',
  github: 'Opération GitHub',
  preuve: 'Bloc de preuves',
};

function CompteARebours({ echeance }: { echeance: number }) {
  const [maintenant, setMaintenant] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setMaintenant(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const secondes = Math.max(0, Math.ceil((echeance - maintenant) / 1000));
  return (
    <p role="timer">
      Temps restant : {Math.floor(secondes / 60)} min {secondes % 60} s
    </p>
  );
}

export function Boucle({ sujetId }: { sujetId: string }) {
  const client = useAidClient();
  const [preparation, setPreparation] = useState<VuePreparation>();
  const chemin = `/api/topics/${encodeURIComponent(sujetId)}/boucle`;
  const [vue, setVue] = useState<VueBoucle>();
  const [mesures, setMesures] = useState<{ chemin: string; sujet: MesuresSujet }>();
  const [erreur, setErreur] = useState('');
  const [enCours, setEnCours] = useState(false);
  const [reponse, setReponse] = useState('');
  const [demande, setDemande] = useState('');
  const [refusPlan, setRefusPlan] = useState<string[]>([]);
  const [refusDecouverte, setRefusDecouverte] = useState<string[]>([]);
  const [refusDemande, setRefusDemande] = useState('');
  const actualiser = useCallback(async () => {
    setVue(await client.request<VueBoucle>('GET', chemin));
  }, [client, chemin]);
  const confirmation = useConfirmation(async () => {
    setDemande('');
    await actualiser();
  }, true);
  const occupée = enCours || Boolean(confirmation.id && !confirmation.terminee);

  useEffect(() => {
    let monte = true;
    let lecture = false;
    async function lire() {
      if (lecture) return;
      lecture = true;
      try {
        const projection = await client.request<VueBoucle>('GET', chemin);
        if (monte) setVue(projection);
      } catch (e) {
        if (monte) setErreur(e instanceof Error ? e.message : String(e));
      } finally {
        lecture = false;
      }
    }
    let lectureMesures = false;
    async function lireMesures() {
      if (lectureMesures) return;
      lectureMesures = true;
      try {
        const sujet = await client.request<MesuresSujet>('GET', chemin + '/mesures');
        if (monte) setMesures(sujet?.cumul && sujet.etats ? { chemin, sujet } : undefined);
      } catch {
        if (monte) setMesures(undefined);
      } finally {
        lectureMesures = false;
      }
    }
    let lecturePreparation = false;
    async function lirePreparation() {
      if (lecturePreparation) return;
      lecturePreparation = true;
      try {
        const bilan = await client.request<VuePreparation>('GET', '/api/boucle/preparation');
        if (monte) setPreparation(Array.isArray(bilan?.mesures) ? bilan : undefined);
      } catch {
        if (monte) setPreparation(undefined);
      } finally {
        lecturePreparation = false;
      }
    }
    void lirePreparation();
    const timerPreparation = setInterval(() => void lirePreparation(), 700);
    void lireMesures();
    const timerMesures = setInterval(() => void lireMesures(), 700);
    void lire();
    const timer = setInterval(() => void lire(), 700);
    return () => {
      monte = false;
      clearInterval(timer);
      clearInterval(timerMesures);
      clearInterval(timerPreparation);
    };
  }, [client, chemin]);

  async function envoyer(suffixe: string, corps = {}) {
    setEnCours(true);
    setErreur('');
    if (suffixe === '') setRefusDemande('');
    if (suffixe === '/go') setRefusPlan([]);
    if (suffixe === '/valider-decouverte') setRefusDecouverte([]);
    try {
      const resultat = await client.request<{ confirmation?: string }>(
        'POST',
        chemin + suffixe,
        corps,
      );
      if (confirmation.recevoir(resultat)) return;
      if (suffixe === '') setDemande('');
      if (suffixe === '/reponse') setReponse('');
      await actualiser();
    } catch (e) {
      if (suffixe === '' && e instanceof AidApiError && e.body.erreur === 'demande_refusee') {
        const classe = e.body.classe;
        setRefusDemande(
          typeof classe === 'string' ? `Demande refusée : ${classe}` : 'Demande refusée',
        );
      } else if (
        suffixe === '/go' &&
        e instanceof AidApiError &&
        e.body.error === 'plan_infaisable'
      ) {
        const problemes = e.body.problemes;
        setRefusPlan(
          Array.isArray(problemes)
            ? problemes.filter((probleme): probleme is string => typeof probleme === 'string')
            : [],
        );
      } else if (suffixe === '/valider-decouverte') {
        const problemes = e instanceof AidApiError ? e.body.problemes : undefined;
        setRefusDecouverte([
          e instanceof Error ? e.message : String(e),
          ...(Array.isArray(problemes)
            ? problemes.filter((probleme): probleme is string => typeof probleme === 'string')
            : []),
        ]);
      } else {
        setErreur(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setEnCours(false);
    }
  }

  function repondre(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void envoyer('/reponse', {
      reponse: vue?.escalade?.raison === 'questions_decouverte' ? reponse : reponse.trim(),
    });
  }

  const sousEtat = vue?.etapeCourante?.sousEtat;
  const echeance = vue?.etapeCourante?.echeance;
  const conditions = vue?.conditions?.length ? vue.conditions : vue?.escalade?.conditions;

  const blocPlan =
    vue?.phase === 'attente_go' && vue.planStructure
      ? vue.plan?.match(/^ {0,3}(`{3,})[ \t]*aid-plan[ \t]*\r?$[\s\S]*?^ {0,3}\1`*[ \t]*\r?$/m)?.[0]
      : undefined;
  const planProse = blocPlan ? vue?.plan?.replace(blocPlan, '').trim() : vue?.plan;
  return (
    <section className="sujet-boucle" aria-label="Boucle">
      <p>{limitesBoucle}</p>
      {erreur && (
        <p role="alert" className="bandeau-erreur">
          {erreur}
        </p>
      )}
      {confirmation.attente}
      {preparation && <PanneauPreparation bilan={preparation} />}
      {vue && (
        <>
          <h2 className="titre-panneau" data-testid="boucle-phase" aria-live="polite">
            {vue.phase ? LIBELLES[vue.phase] : 'Aucune boucle'}
          </h2>
          {vue.phase && vue.livraison && <p>Livraison en mode {vue.livraison}</p>}
          {vue.livraisonRepli === 'isolation_inactive' && (
            <p>Isolation inactive au lancement de la boucle.</p>
          )}
          {sousEtat && <p data-testid="boucle-merge-sous-etat">{SOUS_ETATS[sousEtat]}</p>}
          {sousEtat === 'attente' && echeance != null && <CompteARebours echeance={echeance} />}
          {vue.phase === 'mergee' && (
            <p>
              {vue.shaMerge && (
                <code style={{ display: 'block', fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                  {vue.shaMerge}
                </code>
              )}
              <Link
                to={`/sujets/${encodeURIComponent(sujetId)}/livraison#preuves`}
                data-node="boucle-preuves"
              >
                Voir les preuves
              </Link>
            </p>
          )}
          {vue.ecart === 'base_ecart' && <p role="alert">Écart de base après le merge.</p>}
          {conditions?.length ? (
            <ul aria-label="Conditions du merge">
              {conditions.map(({ nom, vraie, raison }) => (
                <li key={nom} data-testid={`boucle-condition-${nom}`}>
                  {CONDITIONS[nom] ?? 'Condition du merge'} ·{' '}
                  {raison === 'attendre' ? 'En attente' : vraie ? 'Vraie' : 'Fausse'}
                </li>
              ))}
            </ul>
          ) : null}
          {(!vue.phase || vue.phase === 'arretee' || vue.phase === 'livraison_prete') && (
            <div className="sujet-boucle-lancement">
              <label>
                Demande
                <textarea
                  data-node="boucle-demande"
                  rows={3}
                  aria-invalid={Boolean(refusDemande)}
                  value={demande}
                  onChange={(event) => setDemande(event.target.value)}
                />
              </label>
              <small>{[...demande.trim()].length} / 4 000 caractères</small>
              {refusDemande && (
                <p role="alert" className="bandeau-erreur">
                  {refusDemande}
                </p>
              )}
              <button
                type="button"
                className="bouton bouton--primaire"
                data-testid="boucle-lancer"
                data-node="boucle-lancer"
                disabled={occupée}
                onClick={() => void envoyer('', demande.trim() ? { demande } : {})}
              >
                Lancer
              </button>
            </div>
          )}
          {vue.demande && (
            <div>
              <h3 className="titre-panneau">Demande</h3>
              <p className="sujet-boucle-demande">{vue.demande}</p>
            </div>
          )}
          {vue.phase === 'attente_decouverte' && (
            <div>
              <p className="sujet-boucle-demande">{vue.decouverte}</p>
              <button
                type="button"
                className="bouton bouton--primaire"
                data-node="boucle-valider-decouverte"
                disabled={occupée}
                onClick={() => void envoyer('/valider-decouverte')}
              >
                Valider la découverte
              </button>
              {refusDecouverte.length > 0 && (
                <p role="alert" className="bandeau-erreur sujet-boucle-demande">
                  {refusDecouverte.join('\n')}
                </p>
              )}
            </div>
          )}
          {planProse && <p className="sujet-boucle-plan">{planProse}</p>}
          {blocPlan && (
            <details>
              <summary data-node="boucle-bloc-aid-plan">Bloc aid-plan</summary>
              <p className="sujet-boucle-plan">{blocPlan}</p>
            </details>
          )}
          {vue.phase === 'attente_go' && vue.brouillonInitial != null && vue.plan != null && (
            <EcartBrouillon brouillon={vue.brouillonInitial} plan={planProse ?? ''} />
          )}
          {vue.phase === 'attente_go' && vue.planStructure && (
            <div>
              <h3 className="titre-panneau">Pas du plan</h3>
              <ol>
                {vue.planStructure.map((pas) => (
                  <li key={pas.id}>
                    <strong>
                      <span>{pas.id}</span> <span>{pas.titre}</span>
                    </strong>
                    <div>
                      <span>{pas.type === 'code' ? 'Code' : 'Échafaudage'}</span> ·{' '}
                      <span>{pas.effort === 'leger' ? 'Léger' : pas.effort}</span>
                    </div>
                    {pas.justification && <div>{pas.justification}</div>}
                    <div>{pas.type === 'code' ? pas.critere : <code>{pas.commande}</code>}</div>
                  </li>
                ))}
              </ol>
              {!!vue.dossiersCrees?.length && (
                <>
                  <h3 className="titre-panneau">Dossiers à créer</h3>
                  <ul>
                    {vue.dossiersCrees.map((dossier) => (
                      <li key={dossier}>{dossier}</li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}
          {vue.phase === 'attente_go' && (
            <button
              type="button"
              className="bouton bouton--primaire"
              data-testid="boucle-go"
              data-node="boucle-go"
              disabled={occupée}
              onClick={() => void envoyer('/go')}
            >
              GO
            </button>
          )}
          {vue.phase === 'attente_go' && refusPlan.length > 0 && (
            <div role="alert" className="bandeau-erreur">
              <p>Plan infaisable</p>
              <ul>
                {refusPlan.map((probleme, indice) => (
                  <li key={indice}>{probleme}</li>
                ))}
              </ul>
            </div>
          )}
          {(vue.escalade?.question || vue.escalade?.raison === 'questions_decouverte') && (
            <form className="sujet-boucle-reponse" onSubmit={repondre}>
              {vue.escalade.raison === 'questions_decouverte' && (
                <div>
                  <h3 className="titre-panneau">Questions de la découverte</h3>
                  <ul>
                    {vue.escalade.constats?.map((question) => (
                      <li key={question}>{question}</li>
                    ))}
                  </ul>
                </div>
              )}
              {vue.escalade.question && <p>{vue.escalade.question}</p>}
              <label>
                Réponse
                <input
                  className="champ"
                  data-testid="boucle-reponse"
                  data-node="boucle-reponse"
                  value={reponse}
                  onChange={(event) => setReponse(event.target.value)}
                  maxLength={4096}
                  disabled={occupée}
                />
              </label>
              <button
                type="submit"
                className="bouton bouton--primaire"
                data-testid="boucle-envoyer-reponse"
                data-node="boucle-envoyer-reponse"
                disabled={occupée || !reponse.trim()}
              >
                Envoyer la réponse
              </button>
            </form>
          )}
          {vue.escalade &&
            !vue.escalade.question &&
            vue.escalade.raison !== 'questions_decouverte' && <p>{vue.escalade.raison}</p>}
          {vue.escalade?.raison !== 'merge_refuse' &&
          vue.escalade?.raison !== 'questions_decouverte' &&
          vue.escalade?.constats?.length ? (
            <ul>
              {vue.escalade.constats.map((constat) => (
                <li key={constat}>{constat}</li>
              ))}
            </ul>
          ) : null}
          {vue.changements?.map((changement, index) =>
            changement.raison === 'agent_absent' ? (
              <p key={index}>
                Échelon {changement.rang} · {changement.fournisseur} indisponible
              </p>
            ) : null,
          )}
          {vue.revueFournisseurUnique && <p>Revue chez le seul fournisseur installé.</p>}
          {vue.etapeCourante && (
            <div>
              <p>
                Tentative {vue.etapeCourante.tentative}{' '}
                {vue.etapeCourante.teteDepart && (
                  <code title={vue.etapeCourante.teteDepart}>
                    {vue.etapeCourante.teteDepart.slice(0, 12)}
                  </code>
                )}
              </p>
              {vue.etapeCourante.echelle && (
                <p data-testid="boucle-echelon-courant">
                  {libelleEchelon(vue.etapeCourante.echelle)}
                </p>
              )}
              {vue.etapeCourante.acteur && (
                <p>
                  {vue.etapeCourante.acteur.genre} · {vue.etapeCourante.acteur.modele}
                </p>
              )}
              <button
                type="button"
                className="bouton bouton--danger"
                data-testid="boucle-arreter"
                data-node="boucle-arreter"
                disabled={occupée}
                onClick={() => void envoyer('/arreter')}
              >
                Arrêter
              </button>
            </div>
          )}
          {vue.historique.length > 0 && (
            <div data-testid="boucle-historique">
              <h3 className="titre-panneau">Historique</h3>
              {vue.changements?.map((changement, index) =>
                changement.raison === 'quota' ? (
                  <p key={index}>
                    {LIBELLES[changement.etape]} · Report sur quota vers {changement.fournisseur}
                  </p>
                ) : null,
              )}
              <ul>
                {vue.historique.map((etape) => {
                  const tete = etape.teteArrivee ?? etape.teteDepart;
                  return (
                    <li key={`${etape.type}-${etape.tentative}`}>
                      {LIBELLES[etape.type]} · tentative {etape.tentative} · {etape.issue}{' '}
                      {etape.echelle && <>· {libelleEchelon(etape.echelle)} </>}
                      {etape.acteur && (
                        <>
                          · {etape.acteur.genre} · {etape.acteur.modele}{' '}
                        </>
                      )}
                      {etape.route && <>· {etape.route} </>}
                      {tete && <code title={tete}>{tete.slice(0, 12)}</code>}
                      {etape.refus && (
                        <div>
                          Refus · {libellesRefusAcceptation[etape.refus.raison]} ·{' '}
                          <code>{etape.refus.fichier}</code>
                        </div>
                      )}
                      <dl className="sujet-boucle-mesures-etape">
                        {lignesEtape(etape.mesures).map(([libelle, valeur]) => (
                          <div key={libelle}>
                            <dt>{libelle}</dt>
                            <dd> {valeur} </dd>
                          </div>
                        ))}
                      </dl>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {vue.phase && (
            <div>
              <h3 className="titre-panneau">Mesures</h3>
              <dl className="sujet-boucle-mesures">
                <dt>Interventions humaines</dt>
                <dd>{vue.mesures.interventionsHumaines}</dd>
                <dt>Re-dev</dt>
                <dd>{vue.mesures.redevs}</dd>
                {Object.entries(vue.mesures.tempsParEtapeMs).map(([etape, duree]) => (
                  <div key={etape}>
                    <dt>{LIBELLES[etape as keyof typeof LIBELLES]}</dt>
                    <dd>{Math.round(duree)} ms</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </>
      )}
      {vue && mesures?.chemin === chemin && (
        <section>
          <h3 className="titre-panneau">Ce sujet</h3>
          <dl className="sujet-boucle-cumul">
            {lignesSujet(mesures.sujet).map(([libelle, valeur]) => (
              <div key={libelle}>
                <dt>{libelle}</dt>
                <dd> {valeur} </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
    </section>
  );
}
