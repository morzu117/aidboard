import { Fragment, useEffect, useMemo, useState } from 'react';
import type { ServiceBoucle } from '../../../src/daemon/boucle/service.js';
import { afficherTempsAgent, lignesEtape } from '../../../src/shared/affichage-mesures-boucle.js';
import { useAid, useAidClient } from '../data/useAidState.js';

export type VuePreparation = ReturnType<ServiceBoucle['lirePreparation']>;
const routePreparation = '/api/boucle/preparation';
const routeSuivant = '/api/boucle/suivant';

const RAISONS: Record<string, string> = {
  isolation_inactive: 'Isolation inactive',
  quota_depasse: 'Quota dépassé',
  quota_inconnu: 'Quota inconnu',
  cle_api: 'Clé d’API détectée',
  budget_epuise: 'Budget épuisé',
};

export function BoutonPreparation({ sujetId }: { sujetId: string }) {
  const client = useAidClient();
  const [suivant, setSuivant] = useState<string | null>();
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState('');
  useEffect(() => {
    let monte = true;
    void client.request<VuePreparation>('GET', routePreparation).then(
      (vue) => {
        if (monte && vue?.sujetId !== undefined) setSuivant(vue.sujetId);
      },
      () => {},
    );
    return () => {
      monte = false;
    };
  }, [client, sujetId]);

  const designe = suivant === sujetId;
  async function envoyer() {
    setEnCours(true);
    setErreur('');
    try {
      const vue = await client.request<Pick<VuePreparation, 'sujetId'>>('POST', routeSuivant, {
        sujetId: designe ? null : sujetId,
      });
      setSuivant(vue.sujetId);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : String(e));
    } finally {
      setEnCours(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="bouton"
        data-node={designe ? 'sujet-ne-plus-preparer' : 'sujet-preparer-ensuite'}
        onClick={() => void envoyer()}
        disabled={enCours || suivant === undefined}
      >
        {designe ? 'Ne plus préparer' : 'Préparer ensuite'}
      </button>
      {erreur && (
        <p role="alert" className="bandeau-erreur">
          {erreur}
        </p>
      )}
    </>
  );
}

export function PanneauPreparation({ bilan }: { bilan: VuePreparation }) {
  const { state } = useAid();
  const { sujetId, enCours, tentatives, raisonArret, brouillon, mesures, dernierePreemptionMs } =
    bilan;
  const titre = state?.topics.find(({ id }) => id === sujetId)?.title;
  return (
    <section aria-label="Préparation">
      <h2 className="titre-panneau">Préparation</h2>
      {sujetId === null ? (
        <p>Aucun sujet désigné.</p>
      ) : (
        <>
          <p>{titre ?? sujetId}</p>
          <p>
            {enCours
              ? 'En cours'
              : raisonArret
                ? 'Arrêtée'
                : brouillon !== null
                  ? 'Brouillon prêt'
                  : 'En attente'}
          </p>
          {raisonArret && <p>{RAISONS[raisonArret] ?? raisonArret}</p>}
          <p>Tentatives : {tentatives}</p>
          <p>
            Temps d’agent : {afficherTempsAgent(bilan.tempsAgentMs)} /{' '}
            {afficherTempsAgent(bilan.budgetAgentMs)}
          </p>
          {dernierePreemptionMs != null && (
            <p>Dernière préemption : {Math.round(dernierePreemptionMs)} ms</p>
          )}
          {mesures.map((tentative, index) => (
            <div key={index}>
              <h3>Tentative {index + 1}</h3>
              <dl>
                {lignesEtape(tentative).map(([libelle, valeur]) => (
                  <Fragment key={libelle}>
                    <dt>{libelle}</dt>
                    <dd>{valeur}</dd>
                  </Fragment>
                ))}
              </dl>
            </div>
          ))}
          {brouillon !== null && <p className="sujet-boucle-plan">{brouillon}</p>}
        </>
      )}
    </section>
  );
}

function lignesEcart(brouillon: string, plan: string): string[] {
  const avant = brouillon.split('\n');
  const apres = plan.split('\n');
  let debut = 0;
  while (debut < avant.length && debut < apres.length && avant[debut] === apres[debut]) debut++;
  while (avant.length > debut && apres.length > debut && avant.at(-1) === apres.at(-1)) {
    avant.pop();
    apres.pop();
  }

  const largeur = apres.length - debut + 1;
  const hauteur = avant.length - debut + 1;
  // Borner la comparaison pour garder l'écran réactif même avec deux longues sorties.
  if (largeur * hauteur > 1_000_000) {
    return [
      ...avant.slice(debut).map((ligne) => '- ' + ligne),
      ...apres.slice(debut).map((ligne) => '+ ' + ligne),
    ];
  }

  const longueurs = new Uint32Array(largeur * hauteur);
  for (let i = hauteur - 2; i >= 0; i--) {
    for (let j = largeur - 2; j >= 0; j--) {
      const caseCourante = i * largeur + j;
      longueurs[caseCourante] =
        avant[debut + i] === apres[debut + j]
          ? 1 + longueurs[caseCourante + largeur + 1]!
          : Math.max(longueurs[caseCourante + largeur]!, longueurs[caseCourante + 1]!);
    }
  }

  const lignes = [];
  let i = 0;
  let j = 0;
  while (i < hauteur - 1 || j < largeur - 1) {
    if (i < hauteur - 1 && j < largeur - 1 && avant[debut + i] === apres[debut + j]) {
      i++;
      j++;
    } else if (
      i < hauteur - 1 &&
      (j === largeur - 1 || longueurs[(i + 1) * largeur + j]! >= longueurs[i * largeur + j + 1]!)
    ) {
      lignes.push('- ' + avant[debut + i++]);
    } else {
      lignes.push('+ ' + apres[debut + j++]);
    }
  }
  return lignes;
}

export function EcartBrouillon({ brouillon, plan }: { brouillon: string; plan: string }) {
  const lignes = useMemo(() => lignesEcart(brouillon, plan), [brouillon, plan]);
  return (
    <section aria-label="Écart avec le brouillon">
      <h2 className="titre-panneau">Écart avec le brouillon</h2>
      {lignes.length ? (
        <div className="sujet-boucle-plan">
          {lignes.map((ligne, index) => (
            <div key={index}>{ligne}</div>
          ))}
        </div>
      ) : (
        <p>Le plan est identique au brouillon.</p>
      )}
    </section>
  );
}
