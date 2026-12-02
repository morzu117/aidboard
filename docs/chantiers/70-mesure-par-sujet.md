# Chantier 70 : la mesure par sujet, le temps de cycle et la consommation des agents

| Champ | Valeur |
|---|---|
| État | **Révision 0, 30 novembre 2026.** Sujet de la note d'idéation du 17 novembre (§10.3 et risque 4 de §14), choisi par Julien le 30 novembre. Le lab a été prévenu avant le plan (DM 109347), et il n'y voit aucune contrainte de mesh ni de board (DM 109348). |
| Emplacement final | `docs/chantiers/70-mesure-par-sujet.md` sur `main` |
| Base | `main` |
| Organisation | Comme au 69. cell-gestion gère le chantier, et Codex CLI écrit les tests et le code. Chaque point testable passe d'abord par un testeur, puis par un dev distinct. |
| Dépend de | 69 (la boucle) et 65 (l'isolation), mergés. |
| Validation | Le gate à chaque point, puis l'e2e de la boucle. Pas de recette manuelle (Julien, 26 novembre) : un e2e joue la vue. Merge sur le oui de Julien, CI verte. |

## 1. Pourquoi

La note veut que le coût d'un sujet soit vu, pas subi. Sur abonnement, ce coût se paie en quota, donc en arrêt. Julien l'assume, car c'est une recherche de qualité (risque 4). La note demande aussi de mesurer le temps de cycle dès le premier sujet (§10.3).

La boucle v1 (chantier 69) mesure déjà trois choses, pour la boucle en cours seulement : le temps par étape, les interventions humaines et les re-dev. Il manque :
- ce que consomment les agents ;
- la part du temps passée à attendre l'humain ;
- les quotas touchés ;
- le cumul sur toutes les boucles d'un sujet.

## 2. Cible et hors-périmètre

**Cible.**
- Pour chaque étape de la boucle : sa durée, le nombre de tours de l'agent et son temps actif, les jetons rapportés par la CLI, et les quotas touchés.
- Pour chaque boucle : le temps total, le temps machine, l'attente humaine et les reprises par type d'étape.
- Pour chaque sujet : le cumul de ses boucles.
- Le tout se lit dans la vue Boucle, par l'API et par une commande CLI.

**Hors-périmètre.**
- La bascule automatique sur un autre fournisseur quand un quota est atteint. La note la veut, mais elle relève du routage (§3 quinquies). Ici, on mesure et on montre.
- Les sessions hors boucle : les terminaux et les agents lancés à la main. Elles pourront suivre plus tard.
- Toute remontée vers le board ou le mesh. Les mesures restent sur la machine.

## 3. Décisions

### DM76. Ce qu'on enregistre, et ce qu'on n'enregistre jamais

- **Des nombres seulement.** Les durées, les compteurs de tours, les jetons, le coût en USD quand la CLI le donne, et les événements de quota. Le texte des prompts, des réponses et des erreurs n'est jamais gardé.
- **Les jetons**, par étape : entrée, sortie, lecture du cache et écriture du cache, quand la CLI les rapporte. Claude les donne dans `usage`, à l'événement `result` du flux `stream-json`. Codex les donne par la notification `thread/tokenUsage/updated` de son app-server. Si une CLI ne donne pas un champ, il vaut `null`, jamais `0`.
- **Le coût en USD** (`total_cost_usd` de claude) est affiché comme un « équivalent API ». Sur abonnement, ce n'est pas une facture, et l'écran le dit.
- **Les quotas** : chaque signal de limite de la CLI est compté par étape, avec son type et son heure de remise à zéro quand elle est fournie. Pour claude, ce sont les `rate_limit_event` dont le statut n'est pas « allowed ». Pour codex, ce sont les notifications de limites de compte et les erreurs de limite. Les noms exacts des champs se lisent dans le schéma de chaque CLI : `codex app-server generate-json-schema` pour codex, et la sortie réelle de claude. Ils ne se devinent pas.
- **L'heure de remise à zéro est facultative.** Elle n'est gardée que si le signal la porte. Le lab a lu les CLI installées (DM 109348). Le hook `StopFailure` de Claude Code n'en donne aucune, et son champ se nomme `error`, pas `error_type`. Codex n'a pas de hook de limite. La boucle lit donc le flux de l'agent, pas les hooks.
- **Le daemon n'interroge aucun endpoint de quota.** Il lit seulement ce que l'agent émet déjà pendant l'étape.
- **Le temps actif** d'un agent est la somme des durées de ses tours. On prend `duration_ms` de claude quand il existe, sinon la mesure du daemon entre le début et la fin du tour.
- Les mesures vivent dans `boucle_etapes.donnees`, dans un champ `mesures`. Les CHECK de la migration 040 ne changent pas.

- **Remarques du lab sur le plan (DM 109350), reprises ici :**
  - **Codex : un total ou un delta.** Le schéma dit si `thread/tokenUsage/updated` porte le total cumulé du thread ou un delta. Si c'est un total, on garde la dernière valeur de l'étape, ou la différence avec la valeur du début de l'étape, sans additionner les notifications. Un test avec au moins deux notifications successives tranche.
  - **Le cache de claude.** `cache_creation` peut se subdiviser selon la durée du cache. On additionne les champs que le schéma donne, sans supposer qu'il n'y en a qu'un.
  - **Le statut du quota reste tel quel.** Un avertissement et un refus ne pèsent pas pareil : on les compte séparément, par statut, sans les réduire à « pas allowed ».
  - **La source du temps actif.** Chaque durée porte sa source : `cli` pour le `duration_ms` de claude, qui est un temps mural, et `daemon` pour la mesure du daemon. Le `duration_api_ms` de claude n'est pas retenu. Un cumul ne mélange pas deux sources en silence : il les additionne à part.
  - **Les horloges.** Les durées mesurées par le daemon utilisent une horloge monotone. L'attente humaine se calcule à partir des horodatages de la base. Un changement d'heure ou un réglage NTP ne doit jamais donner une durée négative.

### DM77. Le temps de cycle d'une boucle

- **Le temps total** va du lancement de la boucle à son dernier état : livraison prête, escalade ou arrêt.
- **L'attente humaine** est le temps passé en `attente_go` et en `escalade`, jusqu'au GO, à la réponse ou à l'arrêt.
- **Le temps machine** est la somme des durées d'étapes.
- **Les reprises** sont comptées par type d'étape : re-dev, revues relancées, triages.
- Les trois mesures du 69 restent, avec le même sens.

### DM78. Le cumul par sujet

- Un sujet peut avoir plusieurs boucles successives (arrêtées, livrées, relancées). Le cumul additionne leurs mesures. Il dit aussi combien de boucles ont été livrées, arrêtées ou laissées en escalade.
- Le cumul se calcule à la lecture, à partir des boucles en base. Il n'est pas stocké.

- **Un cumul avec des valeurs inconnues** n'est ni `0` ni `null` en bloc. Il rend la somme des valeurs connues et le nombre de valeurs inconnues, et il s'affiche « ≥ X (n inconnues) » (lab, DM 109350). Un seul `null` ne doit ni effacer le cumul ni le fausser.
- **Le gate et le triage sont exclus des jetons et du coût**, parce qu'ils ne consomment rien. Le gate n'appelle aucun modèle. Le triage est fait par le daemon, sans agent, et sa durée vaut 0 (lab, DM 109455).
- **Une somme vide** s'affiche « — », et non « 0 ». Elle n'arrive que si le sujet n'a aucune étape d'agent mesurée : rien n'est connu, et un 0 affirmerait une mesure qui n'a pas eu lieu.

### DM79. Où on le lit

- **API.** `GET /api/topics/:id/boucle` garde sa forme. Son champ `mesures` gagne les nouveaux compteurs de la boucle en cours. `GET /api/topics/:id/boucle/mesures` rend le cumul du sujet et le détail par boucle et par étape.
- **Vue Boucle.** Chaque étape de l'historique montre sa durée, ses tours, ses jetons et ses quotas touchés. Un bloc « Ce sujet » montre le cumul, et l'équivalent API y est libellé comme tel.
- **CLI.** `aid boucle mesures <sujet>` affiche le cumul et le détail, avec `--json` pour une sortie machine.
- Une valeur inconnue s'affiche « — », jamais « 0 ».

### DM80. Pas de régression de la boucle

- Collecter une mesure ne doit jamais changer une transition de la boucle. Une erreur de mesure est journalisée, et la mesure reste à `null`.
- Les événements de jetons et de quota passent par le flux normalisé (`ConversationEvent`) : un nouvel événement `usage`, ou des champs ajoutés à `turn_end`. Les pilotes ne remontent rien d'autre de la CLI.
- Sous isolation (65), rien ne change : les événements viennent du flux de l'agent, déjà lu par le daemon.

## 4. Points

### 70.1 Le plan

Ce document, et une ligne dans `docs/chantiers/README.md`.

### 70.2 Les jetons, le coût et les quotas dans les pilotes (DM76, DM80)

- Les pilotes claude et codex lisent `usage`, `total_cost_usd` et les signaux de quota, et les rendent dans le flux normalisé.
- Les tests utilisent des sorties enregistrées de chaque CLI, réduites au strict nécessaire et sans aucune donnée réelle.
- _Acceptation._ Couvert par `test/conversation-mesures.test.ts` (48a45c1, 10 cas), écrit par le testeur depuis DM76 et DM80, avec des sorties factices de CLI. Les champs sont établis dans le schéma de codex 0.167.0 (`thread/tokenUsage/updated` : `tokenUsage.{last,total}` ; `account/rateLimits/updated` : `rateLimitReachedType`, `resetsAt` ; erreurs `usageLimitExceeded` et `rateLimitExceeded`) et dans le paquet de Claude Code 2.1.332 (`rate_limit_event.rate_limit_info.{status,rateLimitType,resetsAt}` ; `result.usage`, dont `cache_creation_input_tokens`, déjà total des sous-champs du cache). Interface : `turn_end` gagne `usage: { inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens } | null`. Un nouvel événement `{ type: 'quota', statut, kind, resetsAt }` apparaît. L'usage codex d'un tour est la différence des `total`. Codex n'a aucun signal structuré d'avertissement : ses quotas sont tous `rejected`.
- _Révision._ Fait par le dev, avec une retouche demandée en relecture. `ConversationEvent` gagne `usage` sur `turn_end` et l'événement `quota`. `mesureNumerique` rend `null` pour une valeur absente ou invalide, jamais `0`. Claude lit `result.usage`, `total_cost_usd`, `duration_ms` et `rate_limit_event`. Le type de quota n'est gardé que s'il appartient à une liste connue, sinon il vaut `null`. Codex calcule l'usage d'un tour par différence des `total` de la session. Il émet `quota` sur `account/rateLimits/updated` et sur les erreurs `usageLimitExceeded` et `rateLimitExceeded`. Le pilote distant relaie `quota`. Le fil web l'ignore jusqu'au 70.4. La relecture a retiré trois changements de comportement, contraires à DM80 : le message de limite de claude reste au fil, et les erreurs de tour de claude et de codex restent celles de la CLI.

### 70.3 Les mesures d'étape et de boucle (DM76, DM77)

- Le daemon agrège, par étape, les tours, le temps actif, les jetons, le coût et les quotas. Par boucle, il calcule le temps total, l'attente humaine, le temps machine et les reprises.
- Une erreur de mesure ne change aucune transition.
- _Acceptation._ Couvert par `test/boucle/mesures-acceptation.test.ts` (dd1861a, 11 cas), écrit par le testeur depuis DM76, DM77 et DM80. Les tests injectent les événements normalisés du 70.2 dans `traiterEvenementAgent`. Une étape a `mesures` : `dureeMs`, `tours`, `tempsActifMs: { cli, daemon }`, `jetons` (quatre compteurs en `{ somme, inconnues }`), `coutUsd` (`{ somme, inconnues }`) et `quotas` (par statut puis par type, `{ nombre, resetsAt }`). Au gate, tout vaut `null`, sauf `dureeMs`. La boucle a `tempsTotalMs`, `attenteHumaineMs`, `tempsMachineMs` et `reprisesParEtape`, en plus des trois mesures du 69. Le temps machine exclut les suspensions humaines. Une horloge murale qui recule ne donne aucune durée négative. Une mesure invalide ne change aucune transition. Aucun texte libre n'arrive en base.
- _Révision._ Fait par le dev. Le nouveau module `src/daemon/boucle/mesures.ts` additionne les tours, les jetons et le coût en `{ somme, inconnues }`. Il compte les quotas par statut et par type, et garde le type seulement s'il appartient à une liste connue. Toute la collecte passe par `collecter()`, qui attrape et journalise une erreur sans toucher à la transition (DM80). Le service tient en mémoire une horloge monotone par boucle et par étape. Les attentes humaines (`attente_go` et `escalade`) sont rangées dans `etat.chronologie`, avec les horodatages de la base. `lire()` calcule le temps total, l'attente humaine, le temps machine et les reprises par type. `tempsParEtapeMs` du 69 ne change que si l'horloge murale recule : il prend alors la durée monotone. Limite connue : après un redémarrage du daemon, la durée de l'étape en cours est inconnue (`null`), puisque l'horloge monotone n'est pas persistée.

### 70.4 Le cumul, l'API, la vue et la CLI (DM78, DM79)

- La route `mesures`, le bloc de la vue Boucle et `aid boucle mesures`.
- Un e2e de scénario : une boucle jouée de bout en bout avec de faux agents qui rapportent des jetons et un quota. Il vérifie les chiffres affichés, le « — » des valeurs inconnues et le libellé de l'équivalent API.
- _Acceptation._ Couvert par `test/boucle/mesures-sujet.test.ts`, `test/web/boucle-mesures.test.tsx` et `e2e/boucle-mesures.spec.ts` (74d724a), écrits par le testeur depuis DM78 et DM79. `GET /api/topics/:id/boucle/mesures` rend `{ cumul, etats: { livrees, arretees, escalades }, boucles: [{ id, phase, mesures, etapes }] }`. Les compteurs du cumul sont en `{ somme, inconnues }`. Un sujet sans boucle rend un cumul vide. Un sujet inconnu rend 404, et la route est protégée. La vue montre les mesures de chaque étape et le bloc « Ce sujet », avec « — », « ≥ X (n inconnues) » et le coût en « équivalent API ». `aid boucle mesures <sujet>` affiche le cumul et le détail, et `--json` rend le même objet que l'API. L'e2e joue une boucle jusqu'à « Livraison prête » avec de vrais clics, puis vérifie les chiffres affichés.
- _Révision._ Fait par le dev. Le cumul est calculé à la lecture dans `src/daemon/boucle/mesures-sujet.ts`, à partir de toutes les boucles du sujet (`depot.lirePourSujet`), sans rien stocker de plus. La route `GET /api/topics/:id/boucle/mesures` est déclarée à côté de la route de la boucle, donc protégée comme elle. La vue et la CLI partagent `src/shared/affichage-mesures-boucle.ts`, qui produit « — », « ≥ X (n inconnues) » et le libellé « équivalent API ». La vue Boucle montre les mesures de chaque étape de l'historique et le bloc « Ce sujet ». `aid boucle mesures <sujet> [--json]` lit la route du daemon. Le README a gagné une section « Mesures d'un sujet ». Aucune ligne existante modifiée, et les captures aux deux formats ont été relues.

### 70.5 Retouche après la relecture du lab

La relecture de la PR #217 par le lab (DM 109455) a relevé trois défauts :

- **La reprise codex.** Après `thread/resume`, le premier tour n'a pas de référence. Son usage vaut donc `null`, au lieu du total de tout le thread.
- **Les quotas répétés.** Dans une étape, un même (statut, type, `resetsAt`) ne compte qu'une fois.
- **L'unité de `resetsAt`.** Les deux CLI l'émettent en secondes Unix, et ce test le fige.

- _Acceptation._ Couvert par `test/conversation-mesures-reprise.test.ts` et `test/boucle/mesures-quotas.test.ts` (308da6d, 7 cas), écrits par le testeur avant le code. Unité établie : claude 2.1.332 compare `resetsAt` à `Date.now()/1000`. Le protocole de codex 0.167.0 documente des secondes, que l'app-server recopie telles quelles.
- _Révision._ Fait par le dev. Après un `thread/resume`, codex part sans référence (`cumulPrecedent = null`) : le premier tour vaut `null`, et son total sert de référence au suivant. `ajouterQuota` garde les échéances déjà vues dans un champ interne de l'étape, `echeancesQuotaVues`, qui ne contient que des nombres. `-1` y note un signal sans échéance. `mesuresPubliques` retire ce champ des réponses de l'API et de la CLI. Pour une étape enregistrée avant cette retouche, seule la dernière échéance est connue.

## 5. Pièges

- **Ne jamais deviner un champ de CLI.** Un nom faux donne des zéros silencieux. On ne lit que des champs vus dans le schéma ou dans une sortie réelle.
- **`null` n'est pas `0`.** Un compteur absent s'affiche « — ». Un cumul partiel s'affiche « ≥ X (n inconnues) ».
- **Pas de texte.** Une erreur de quota peut contenir un message long ; on n'en garde que le type et l'heure de remise à zéro.
- **Ne pas confondre attente et travail.** L'escalade est du temps humain, pas du temps machine.
- **L'ordre des notifications codex.** Si `thread/tokenUsage/updated` arrivait après `turn/completed`, le total de ce tour serait perdu, et le delta du tour suivant deviendrait inconnu. La valeur serait `null`, jamais fausse. Le schéma de codex 0.167.0 ne fixe pas cet ordre. Aucune trace ne le contredit pour l'instant (lab, DM 109455).

## 6. Fini quand

- Pour un sujet joué par la boucle, Julien voit son temps de cycle, son attente, sa consommation et ses quotas touchés, étape par étape et en cumul.
- La même information se lit par l'API et par `aid boucle mesures`.
