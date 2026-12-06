# Chantier 73 : éclater Swairm, A-I-D garde l'échelle de modèles et le report sur quota

| Champ | Valeur |
|---|---|
| État | **Révision 8, 6 décembre 2026 : la relecture du lab sur #221 (DM 117119) en DM113, toujours au point 73.10.** Révision 7, 6 décembre 2026 : les restes non bloquants de la dernière relecture du lab (DM 116926) en DM112, point 73.10, après le merge de #220 (oui de Julien).** Révision 6, 6 décembre 2026 : la relecture du lab sur 73.4 et 73.5 (DM 116880), six corrections en DM111, point 73.9. Révision 5, 6 décembre 2026 : DM110 met la revue chez le seul fournisseur installé dans la preuve (lab, DM 116858), point 73.8. Révision 4, 5 décembre 2026 : DM103 garde l'archivage d'un mesh sur les tables Swairm. Révision 3, 5 décembre 2026 : DM107 borne le modèle et les plafonds venus du dépôt.** Révision 2, 5 décembre 2026 : DM105 précise ce que fait chaque échec d'environnement. Révision 1, 5 décembre 2026 : les quatre contraintes du lab (DM 116696) reprises en DM105, DM106, DM108 et DM110.** Révision 0 : sujet de la note d'idéation du 17 novembre (§1 et §6.5), choisi par Julien le 5 décembre. Ses réponses sont en §5. Le lab a été prévenu avant le premier point (DM 116695). |
| Emplacement final | `docs/chantiers/73-eclatement-swairm.md` sur `main` |
| Base | `main` |
| Organisation | Comme au 72. cell-gestion gère le chantier, et Codex CLI écrit les tests et le code. Chaque point testable passe d'abord par un testeur, puis par un dev distinct. |
| Dépend de | 66 (les avis), 67 (le testeur), 69 (la boucle), 70 (la mesure) et 72, tous mergés. |
| Validation | Le gate à chaque point, puis des e2e de scénario avec le faux agent de la boucle. Pas de recette manuelle (Julien, 26 novembre). Merge sur le oui de Julien et CI verte. Le lab relit l'échelle et le report sur quota, qui changent le fournisseur qui reçoit le code d'un sujet. |

## 1. Pourquoi

La note le dit : « laisser mourir Swairm et ne récupérer que les bouts de code utiles ». Une partie est déjà reprise : les avis multi-fournisseurs (66), la preuve rouge puis vert du testeur (67), le filtrage des secrets.

Le relevé du code (5 décembre) montre ce qui reste.
- **A-I-D dépend encore du binaire `swairm`** : le statut des cartes (`swairm status --json`, `/api/swairm/board`), le terminal « cell Swairm », et `aid doctor`. Sans le binaire, tout se dégrade sans casser, sauf un piège : l'écran des avis, natif d'A-I-D, est caché quand `swairm.bin` est vide (`web/src/ecrans/Swarph.tsx:57`).
- **Les avis d'A-I-D portent encore des noms Swairm** : formats `swairm-ask/1` et `swairm-asks/1`, routes `/api/swairm/ask*`.
- **Des valeurs mortes** : `RunMode 'swairm'`, `AgentKind 'swairm-drone'` et `'swairm-queen'`, `EventSource 'swairm'`, la section `swairm` de `config.yaml`, l'adaptateur `kernel/adapters/swairm.md` qu'aucun `agent.yml` n'utilise.
- **Deux mécanismes de Swairm n'ont pas d'équivalent dans la boucle.**
  - L'échelle de modèles (`overmind/ladder.py`) : après deux échecs de fond sur un échelon, Swairm monte d'un échelon. Un échec d'environnement ne compte jamais. Dans A-I-D, après `redev_cap` échecs, la boucle appelle l'humain avec le même agent.
  - Le report sur quota (`spawning_pool/quota.py`) : un pas bloqué par le quota est relancé une fois chez un autre fournisseur. Dans A-I-D, le quota est mesuré (70), mais un pas bloqué finit en escalade.
- **Des barrières de preuve manquent** par rapport à `spawning_pool/proof.py` : tests supprimés ou sautés, tests sans assertion, liens symboliques, et le classement environnement contre fond.

## 2. Cible et hors-périmètre

**Cible.**
- A-I-D ne lance plus jamais le binaire `swairm` et ne l'exige nulle part.
- Les avis ont des noms A-I-D. Les anciens formats et les anciens avis restent lisibles.
- La boucle monte d'un échelon après des échecs de fond, avant d'appeler l'humain : modèle supérieur, puis l'autre fournisseur.
- Un pas bloqué par le quota repart une fois chez l'autre fournisseur, sans compter d'échec.
- Les barrières de preuve manquantes sont ajoutées, et un contrôle qui n'a pas pu tourner est un échec d'environnement.
- Le dépôt Swairm est marqué archivé.

**Hors-périmètre.**
- Le planificateur de Swairm (plan structuré, contrôle de faisabilité, bornes par pas, relances) : chantier à part (Julien, §5).
- La ligne `Swairm: projet#id` des cartes du board. C'est un format du mesh (D285), partagé avec le lab : on n'y touche pas ici.
- Toute suppression de données existantes (Julien, §5).
- Le choix d'un échelon par la difficulté du sujet. L'échelle ne monte que sur échec.

## 3. Décisions

### DM102. Les avis sans Swairm

- Les formats écrits deviennent `aid-avis/1` et `aid-avis-liste/1`. La lecture accepte aussi `swairm-ask/1` et `swairm-asks/1`, et les avis de `~/.swairm/asks` restent lus.
- Les routes deviennent `/api/avis*`. Les routes `/api/swairm/ask*` restent des alias de lecture et d'écriture, marqués obsolètes dans la réponse. `aid avis` appelle les nouvelles routes.
- L'écran des avis s'affiche quand les avis sont disponibles, que Swairm soit configuré ou non. Le test qui assure le contraire est réécrit.
- `src/shared/swairm-ask.ts` devient `src/shared/avis.ts`. La référence au fichier d'origine de Swairm reste en commentaire.

### DM103. Plus de binaire `swairm`

- Retirés : `src/daemon/swairm/statut.ts` et `/api/swairm/board`, le badge Swairm des cartes, la liste « sans carte », les propositions Swairm de la Boîte, le terminal `swairm cell` et son bouton, la vérification de `aid doctor`.
- Les tables `swairm_etats` et `swairm_propositions` restent en base, sans lecture ni écriture par une fonction d'A-I-D. Aucune migration ne les supprime (Julien, §5). Seule exception : l'archivage d'un mesh (`src/daemon/mesh/identite.ts`) continue de renommer la colonne `mesh` de leurs lignes, comme pour toutes les tables par mesh, pour que l'historique reste rattaché au bon mesh (révision 4, après l'arrêt du dev du 73.3).
- Les trailers `Swairm-*` restent lus dans la chronologie d'une carte : c'est de l'historique git.
- Une section `swairm` encore présente dans `config.yaml` est ignorée, avec un avertissement unique au démarrage et dans `aid doctor`.
- `kernel/adapters/swairm.md` est retiré. `dev_agent: swairm` dans un `agent.yml` est refusé avec un message clair.
- Les valeurs de type mortes sont retirées. Un événement ancien de source `swairm` reste lisible.

### DM104. Ce qui reste nommé Swairm

- La ligne `Swairm: projet#id`, la colonne `cartes_en_vol.ligne_swairm` et `src/shared/swairm-board.ts` gardent leur nom : ils suivent le format du board du mesh (D285).
- `test/noms-neutres.test.ts` n'est pas concerné : Swairm est le nom d'un composant, pas d'une cell ni d'un hôte.

### DM105. L'échelle de modèles (Julien, §5)

- Une échelle est une liste ordonnée d'échelons `{ fournisseur, modele }`. Elle se règle dans `agent.yml` sous `boucle.echelle`, avec une valeur par défaut dans `kernel/defaults.yml` :
  - dev Claude : `claude/sonnet`, puis `claude/opus`, puis `codex` (son modèle par défaut) ;
  - dev Codex : `codex`, puis `claude/opus`.
- L'échelle s'applique aux étapes `dev` et `acceptation`. Le plan et la revue ne montent pas.
- Chaque échelon a droit à `redev_cap` échecs de fond. Au-delà, la boucle passe à l'échelon suivant et remet le compteur à zéro. Après le dernier échelon, elle escalade vers l'humain avec la raison `echelle_epuisee`.
- **Un échec d'environnement ne compte jamais et ne fait jamais monter** : quota, délai dépassé, agent perdu, contrôle qui n'a pas pu tourner (DM108). Il garde son comportement actuel, ou le report de DM106.
- **Ce que fait chaque échec d'environnement** (révision 2, après l'arrêt du dev du 73.4 sur deux tests contradictoires) :
  - le délai dépassé, l'agent perdu et le contrôle qui n'a pas pu tourner gardent leur comportement actuel : escalade immédiate vers l'humain, avec leur raison actuelle (`delai_depasse`, `cannot_evaluate`) ou `controle_impossible` (DM108). Une relance automatique après 90 minutes de dev perdues coûterait trop de quota sans humain devant ;
  - la sortie de l'agent par un signal relance l'étape sur le même échelon, sans compter d'échec de fond ;
  - le report sur quota de DM106 relance l'étape chez l'autre fournisseur.
- **Les échecs d'environnement relancés ont leur propre plafond** (lab, DM 116696, contrainte 2) : sorties par signal et reports sur quota comptent ensemble, 3 par étape, réglable sous `guardrails.env_cap`. Au-delà, la boucle escalade vers l'humain avec la raison `environnement_repete`.
- **Le daemon classe l'échec, jamais l'agent** (même contrainte) : code de sortie, signal, délai, mesure de quota, résultat d'exécution d'un contrôle. Ce que l'agent écrit sur son propre échec n'entre pas dans le classement.
- Le lancement passe le modèle à l'agent (`--model` pour Claude, `-m` pour Codex). Un échelon sans modèle laisse celui de l'agent.
- **La revue reste chez un autre fournisseur que le dev.** Si l'échelon du dev passe chez le fournisseur de la revue, la revue passe chez l'autre. Si un seul fournisseur est installé, la revue reste où elle est, et la vue le signale.
- Un échelon dont l'agent n'est pas installé est sauté, et la vue le signale. Une échelle qui ne contient aucun échelon installé est refusée au lancement de la boucle.
- La vue Boucle, `aid boucle statut` et la mesure du 70 montrent l'échelon de chaque étape. Le modèle servi reste celui relevé par la mesure.

### DM106. Le report sur quota (Julien, §5)

- Une étape de boucle (plan, acceptation, dev, revue) est bloquée par le quota quand son agent s'arrête et que la mesure relevée pendant l'étape dit `rejected` pour Claude, ou une fenêtre de Codex à 100 %. Le testeur fixe aussi le motif de fin de session de chaque pilote.
- Une étape bloquée repart une fois chez l'autre fournisseur, dans le même worktree, avec la même consigne. Ce report ne compte pas d'échec et ne fait pas monter l'échelle.
- Si l'autre fournisseur est aussi bloqué, absent, ou déjà utilisé comme report dans cette étape, la boucle escalade avec la raison `quota`.
- **La revue n'est jamais chez le fournisseur du dernier dev effectif** (lab, DM 116696, contrainte 1). Le daemon le vérifie au moment de lancer chaque revue, après une montée comme après un report, et pas seulement par construction. Si aucun fournisseur valide n'est disponible, la boucle escalade avec la raison `revue_sans_fournisseur`. Un test couvre le cas d'une revue bloquée par le quota alors que le dev a déjà basculé chez l'autre fournisseur.
- Le report est un événement de la boucle, visible dans la vue et dans la mesure du sujet.

### DM111. Les corrections de la relecture du lab (DM 116880, révision 6)

Le lab a relu 73.4 et 73.5 à 02575e8 : aucun constat bloquant, six corrections, toutes reprises.

1. **Une sortie de l'agent avant tout tour réussi est un échec d'environnement**, `erreur_lancement` (bwrap qui échoue, CLI qui plante, authentification refusée au démarrage), comme dans la préparation. La tentative se clôt avec l'issue existante `cannot_evaluate`, comme une sortie par signal, et porte le motif `environnement: 'erreur_lancement'` : la contrainte de la table des étapes (migration 041) ne connaît pas d'autre issue, et le point ne justifie pas une migration. Elle est relancée sur le même échelon, compte sous `guardrails.env_cap`, ne compte jamais comme échec de fond et ne fait jamais monter l'échelle. Une sortie non nulle après au moins un tour réussi reste un échec de fond. Le test `echelle-service.test.ts:207`, qui faisait le choix inverse, est aligné.
2. **Un relevé de quota ne vaut que tant qu'il est actuel.** Le drapeau de quota d'une tentative est effacé par un relevé `allowed` du même fournisseur et après un tour réussi. Un `rejected` passager suivi d'un vrai échec de fond reste un échec de fond.
3. **`rateLimitExceeded` ne déclenche pas le report.** Seuls le statut `rejected` de Claude, une fenêtre Codex à 100 % et le refus `usageLimitExceeded` le font. Une rafale brève ne consomme pas le seul report.
4. **La revue à fournisseur unique est enregistrée dans l'étape de revue** et dans `etat.changements` (raison `fournisseur_unique`), pour qu'une revue indépendante ultérieure ne l'efface pas. Le champ de la preuve (73.8) reste.
5. **L'ensemble des fournisseurs installés est figé au GO.** Si un fournisseur présent au GO manque au lancement d'une étape, la boucle escalade (`fournisseur_absent`) au lieu de replier la revue sur le fournisseur du dev. L'exception à fournisseur unique ne vaut que si l'ensemble figé au GO n'a qu'un fournisseur.
6. **Le fournisseur de report suit les tentatives suivantes de la même étape** (relance après un gate rouge, par exemple), jusqu'à la prochaine montée d'échelle. La montée applique l'échelon suivant et écrit son changement comme d'habitude. Les échecs de fond pendant le report comptent sur l'échelon courant, dont le rang ne change pas.

Ajouts de tests demandés en note par le lab : une preuve construite par la boucle après une montée et après un report (et non une trace fabriquée), et l'isolation du report pour le rôle dev (lecture-écriture), en plus du rôle plan.

### DM112. Les restes de la relecture du lab (DM 116926, révision 7)

Le lab a relu 02575e8..fc94545 sans constat bloquant, et #220 a été mergée. Julien a dit oui pour corriger ses restes dans un point de suite.

1. **La fenêtre Codex à 100 % est un niveau, pas un drapeau.** Seule une nouvelle lecture `account/rateLimits/updated` la met à jour. Un tour réussi ne l'efface plus. Une fenêtre à 100 % suivie d'un échec reste un quota, même sans le code `usageLimitExceeded`. Le test « un tour réussi rend le quota précédent caduc » est aligné pour Codex. Pour Claude, le statut `rejected` reste effacé par un tour réussi.
2. **Un `allowed` n'efface que le refus de sa propre fenêtre.** La tentative garde l'ensemble des fenêtres refusées (`five_hour`, `seven_day`…). Un `allowed` d'une fenêtre retire seulement celle-là. Le quota bloque tant qu'une fenêtre reste refusée. Un `allowed` sans type de fenêtre, ou d'un type inconnu, ne retire rien (lab, DM 117071).
3. **Une sortie précoce a une borne de durée.** Une sortie sans tour réussi plus de 10 minutes après le début de la tentative n'est plus une `erreur_lancement` : elle suit le chemin de l'agent perdu, une escalade immédiate. Une panne de lancement survient en secondes. Un plantage tardif ne doit pas coûter jusqu'à `env_cap` délais neufs. Les 10 minutes se mesurent avec l'horloge monotone du daemon, depuis le lancement de la tentative, jamais depuis un horodatage de l'agent. Le seuil est une constante nommée, et les deux bords sont testés : 9 min 59 s donne `erreur_lancement`, 10 min 01 s donne l'agent perdu (lab, DM 117071).
4. **Le fournisseur de report survit à un re-GO s'il est encore là.** Chaque GO, re-GO compris, refige l'ensemble des fournisseurs. Le lancement qui suit un changement de plan reprend `fournisseurReport` comme une relance, jusqu'à la prochaine montée, à condition que ce fournisseur appartienne au nouvel ensemble figé. Sinon, la boucle escalade `fournisseur_absent`. Elle ne revient jamais en silence au fournisseur d'origine (lab, DM 117071).
5. **Le relais des `allowed` de Claude vers la boucle** (`src/daemon/main.ts`) a un test qui passe par le daemon, pas par une injection directe dans `traiterEvenementAgent`.
6. **La décision de report s'appuie sur l'ensemble figé au GO.** Un fournisseur du GO absent au moment du quota escalade `fournisseur_absent`, et non `quota`. La cible du report doit appartenir à l'ensemble figé au GO **et** être présente au moment du report. Un fournisseur apparu après le GO ne sert jamais de report (lab, DM 117071). La règle vaut pour toutes les étapes, revue comprise, sans exception. Une revue chez Claude seul, bloquée par le quota alors que Codex est apparu après le GO, escalade `quota`. Une revue bloquée alors qu'un fournisseur du GO manque escalade `fournisseur_absent`.

### DM113. La relecture du lab sur #221 (DM 117119, révision 8)

1. **Un signal n'est jamais une sortie tardive.** Une sortie par signal (un SIGKILL pour manque de mémoire, par exemple) suit toujours DM105 : relance sur le même échelon sous `env_cap`, quelle que soit sa durée. La règle des 10 minutes ne vaut que pour une sortie par code, sans signal. Un test couvre un signal après le seuil.
2. **Une revue ne se reporte jamais.** Avec l'ensemble figé au GO, une revue n'a plus de cible de report possible. Avec deux fournisseurs, la seule autre cible est le fournisseur du dernier dev. Avec un seul fournisseur, l'autre est hors de l'ensemble. Une revue bloquée par le quota escalade donc `quota`, ou `fournisseur_absent` d'après DM112 point 6. DM106 est lu ainsi : seuls le plan, l'acceptation et le dev se reportent. La branche de revue sous `fournisseurReport` est retirée du service. Le test de la revue unique perd ses assertions qui comparaient le premier lancement à lui-même.
3. **Le re-GO qui suit une escalade `fournisseur_absent` lâche le report.** La boucle escalade une fois quand le fournisseur de report manque. Le re-GO suivant est la décision humaine. La tentative relancée part alors sans `fournisseurReport`, chez le fournisseur que donne l'échelle, et `changements` inscrit l'abandon du report (raison `fournisseur_absent`). Ce n'est pas un retour silencieux : l'escalade a eu lieu, et la trace reste.
4. **L'ensemble figé ne borne que les reports.** Le choix d'un échelon et celui du relecteur indépendant suivent la présence en direct des fournisseurs. Un fournisseur apparu après le GO peut donc servir un échelon ou relire, mais jamais recevoir un report. L'asymétrie est voulue : le report est une décision automatique prise sous contrainte, l'échelle et la revue suivent la sonde comme avant.

### DM107. Le fournisseur qui reçoit le code

- Monter l'échelle ou reporter sur quota envoie le code du sujet à un autre fournisseur. Les deux fournisseurs sont déjà ceux que Julien utilise pour le dev et la revue : rien de neuf ne sort de la machine.
- Un agent lancé par l'échelle ou par le report a exactement la même isolation, le même environnement et les mêmes montages qu'un agent lancé normalement. Un test le vérifie pour chaque genre.
- `boucle.echelle` ne peut nommer que des fournisseurs connus d'A-I-D (`claude`, `codex`). Une valeur inconnue est refusée à la lecture de `agent.yml`.
- **Le modèle d'un échelon vient du dépôt du sujet, donc il n'est pas fiable** (relecture du code du 73.4). Il est refusé à la lecture de `agent.yml` s'il ne suit pas `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$` : il ne peut ni commencer par un tiret ni porter d'espace, pour qu'il ne devienne jamais une option de la CLI de l'agent.
- Les plafonds venus du dépôt sont bornés : au plus 6 échelons, et `guardrails.env_cap` entre 1 et 10. Au-delà, la lecture est refusée.

### DM108. Les barrières de preuve manquantes

- Après le dev, le daemon refuse comme échec de fond :
  - un test d'acceptation supprimé ou rendu inopérant (`.skip`, `.only`, `xit`, `xdescribe`, `todo`) ;
  - un test d'acceptation sans assertion ;
  - un lien symbolique ajouté ou modifié dont la cible sort du worktree ;
- un test d'acceptation marqué attendu en échec (`.fails`, `xfail`) ou sauté sans raison écrite (lab, DM 116696, contrainte 4) ;
- une assertion toujours vraie : une constante comparée à elle-même, ou une expression comparée à elle-même (même contrainte) ;
- un fichier d'acceptation dont l'empreinte change pendant l'étape dev (même contrainte). L'événement actuel « test d'acceptation modifié » devient un refus.
- Un contrôle qui n'a pas pu tourner (outil absent, délai, erreur d'exécution) est un échec d'environnement : il ne compte pas, ne fait pas monter l'échelle, et escalade avec la raison `controle_impossible`.
- Les bornes de taille par pas ne sont pas reprises ici : elles dépendent du planificateur (hors-périmètre).

### DM110. La traçabilité de chaque étape (lab, DM 116696, contrainte 3)

- Chaque étape de boucle enregistre le fournisseur et le modèle effectifs, et la raison d'un changement : `echelle` avec le rang de l'échelon, ou `quota`.
- La preuve de livraison (`aid-preuve/1`, chantier 71) nomme le fournisseur et le modèle du dernier dev et de la dernière revue, et la liste des changements.
- Révision 5 (lab, DM 116858) : quand la revue a lieu chez le fournisseur du dev parce qu'il est le seul installé, la preuve le dit (`revueFournisseurUnique: true`). L'exception ne dépend que des fournisseurs installés, jamais d'un quota ni d'une panne.
- Un avis (`aid-avis/1`) enregistre le fournisseur et le modèle qui ont répondu, comme aujourd'hui.

### DM109. L'archive de Swairm

- Le dépôt Swairm est propre et tout est poussé (relevé du 5 décembre).
- Ses quatre worktrees locaux sous `~/work/aid-wt/` sont retirés, après vérification qu'ils sont propres.
- Son README dit qu'il est archivé et renvoie vers A-I-D. Julien archive le dépôt sur GitHub lui-même.
- Rien de Swairm n'est copié dans aidboard au-delà de ce que DM105 et DM108 réécrivent.

## 4. Points

### 73.1 Le plan

Ce document.

### 73.2 Les avis sans Swairm (DM102)

Formats, routes, CLI, écran visible sans Swairm. Les anciens formats et les anciens avis restent lus.

_Acceptation._ Tests écrits par un testeur Codex (session distincte) : `test/avis-formats.test.ts` (nouveau), `e2e/avis-sans-swairm.spec.ts` (nouveau), et des alignements dans `test/swairm-routes.test.ts`, `test/avis-demande.test.ts`, `test/cli-avis.test.ts`, `test/web/demander-avis.test.tsx` (le cas « bouton absent sans swairm » devient son contraire), `test/web/swarph-sans-mesh.test.tsx`, `test/web/tableau-avis.test.tsx` et `e2e/swairm-ask.spec.ts`. 22 cas rouges attendus avant le code.

_Révision._ Code écrit par un dev Codex distinct du testeur, 5611e82 : `src/shared/swairm-ask.ts` renommé en `src/shared/avis.ts`, routes `/api/avis*` et alias obsolètes, CLI et web sur les routes canoniques, écran des avis sans condition sur Swairm. `e2e/audit-essai.spec.ts` aligné par un second testeur (a667eea). Gate complet vert (5 744 tests).

### 73.3 Plus de binaire `swairm` (DM103, DM104)

Retrait du statut, du terminal, de la vérification doctor, des valeurs mortes et de l'adaptateur. Les fixtures `fake-swairm` qui ne servent plus sont retirées. Le gate et les e2e passent sans binaire `swairm` sur la machine.

_Acceptation._ Tests écrits par un testeur Codex (session distincte) : `test/acceptation-sans-swairm.test.ts` et `e2e/sans-swairm.spec.ts` (nouveaux), avec un témoin qui laisse une trace s'il est lancé. Sont supprimés, parce qu'ils ne testaient que les fonctions retirées : `e2e/board-swairm.spec.ts`, `e2e/cell-swairm.spec.ts`, `test/web/swairm-board.test.tsx`, `test/web/swairm-propositions.test.tsx` et `test/fixtures/fake-swairm.sh`, ainsi que des cas de `test/config.test.ts`, `doctor.test.ts`, `agents-routes.test.ts`, `pty-spawn.test.ts`, `reprise.test.ts`, `state.test.ts`, `swairm-board.test.ts` et `swairm-propositions.test.ts`. Le rapport du testeur liste ce que chacun vérifiait. Les garanties encore utiles sont reprises : chronologie des commits d'une carte, création de carte et ligne D285, alias d'avis, tables et événements anciens lisibles, refus du port des appareils.

_Révision._ Code écrit par un dev Codex en trois sessions. La première s'est arrêtée sur l'archivage d'un mesh, tranché par la révision 4. La deuxième s'est arrêtée sur un test qui exigeait une table d'agents vide, alors que sa préparation crée un agent : un testeur l'a corrigé pour comparer avant et après. Le même testeur a retiré des fixtures l'ancien champ `swairm`, la sonde de doctor et l'argument booléen de `buildSnapshot`, et la troisième session a retiré du code les tolérances correspondantes. Résultat : 28 fichiers, 928 lignes retirées, 26 ajoutées, aucune ligne hors du chantier. Vérifié par le manager : gate 5 710 verts (un délai intermittent de `echelle-service.test.ts:172` sous charge, vert seul), e2e complets 206 sur 206.

### 73.4 L'échelle de modèles (DM105, DM107, DM110)

Lancement avec modèle, échelons, revue chez l'autre fournisseur, vue, CLI et mesure. Un e2e mène deux échecs de fond, la montée, puis le succès sur l'échelon suivant.

_Acceptation._ Tests écrits par un testeur Codex (session distincte) : `test/boucle/echelle-reglages.test.ts`, `echelle-service.test.ts`, `echelle-lancement.test.ts`, `echelle-preuve.test.ts`, `echelle-projections.test.ts`, `test/web/boucle-echelle.test.tsx` et `e2e/boucle-echelle.spec.ts` (nouveaux), avec des alignements dans `test/boucle/reglages.test.ts`, `test/boucle/mergeur-acceptation.test.ts` et `e2e/boucle-scenario.spec.ts` (une échelle à un échelon y donne `echelle_epuisee`). La règle de revue de DM106 change le défaut : un dev et une revue tous deux chez Claude font passer la revue chez Codex quand il est installé.

_Révision._ Code écrit par des devs Codex distincts des testeurs, 08d85ed. Une première session s'est arrêtée sur deux tests contradictoires, d'où la révision 2 de DM105 et l'alignement des tests (4dbed05). La relecture du code a trouvé qu'un modèle lu dans `agent.yml` pouvait devenir une option de la CLI de l'agent, d'où la révision 3 de DM107, ses tests et ses bornes. Les cas de service ont un délai explicite de 20 s, comme `test/boucle/service.test.ts`. Gate complet vert (5 786 tests), e2e Boucle et Livraison 19/19.

### 73.5 Le report sur quota (DM106, DM107, DM110)

Détection, report unique, escalade `quota`. Un e2e mène un dev bloqué par le quota et repris chez l'autre fournisseur.

_Acceptation._ Tests écrits par un testeur Codex (session distincte) : `test/boucle/quota-service.test.ts`, `quota-lancement.test.ts`, `quota-preuve.test.ts` et `e2e/boucle-quota.spec.ts` (nouveaux), sans ligne existante modifiée. Le relevé qui qualifie un quota : pour Claude, `rate_limit_event` au statut `rejected` ; pour Codex, une fenêtre à 100 % ou le refus structuré `usageLimitExceeded`, suivis d'une fin de session ou d'un tour en échec. Le texte de l'agent ne qualifie jamais un quota. Sur la base, un dev Claude bloqué par le quota comptait deux échecs de fond et montait l'échelle : c'est ce que le point corrige.

_Révision._ Code écrit par un dev Codex distinct du testeur (8d04b04). Le relevé de quota de la tentative (statut `rejected` de Claude, fenêtre Codex à 100 %, refus `usageLimitExceeded`) suivi d'une sortie ou d'un tour en échec ouvre une nouvelle tentative de la même étape chez l'autre fournisseur, par le même chemin de lancement, avec son modèle par défaut. Le dev s'est arrêté sur un test qui lisait les traces de lancement dans leur ordre d'arrivée : un testeur l'a corrigé pour les retrouver par identifiant (10 sur 10). L'e2e comparait l'historique à l'identique : un testeur l'a aligné en comparaison partielle (db505cb). 6 fichiers, 140 lignes ajoutées, 19 modifiées, aucune hors du chantier.

### 73.6 Les barrières de preuve (DM108)

Les refus et le classement environnement contre fond.

_Acceptation._ Tests écrits par un testeur Codex (session distincte) : 25 cas dans `test/boucle/echelle-service.test.ts` sur de vrais diffs Git, `e2e/boucle-barrieres.spec.ts` (nouveau), et des alignements dans `test/boucle/etat.test.ts` et `revue-conducteur.test.ts` : l'ancien « test d'acceptation modifié » renvoyait en acceptation, il devient un refus. Le refus clôt le dev en échec et porte `refus: { raison, fichier }`, avec les raisons `test_supprime`, `test_inoperant`, `test_echec_attendu`, `test_sans_raison`, `test_sans_assertion`, `assertion_tautologique`, `tests_modifies` et `lien_hors_worktree`. La lecture du diff en panne donne `controle_impossible`. Les lanceurs couverts sont Vitest, Jest et `node --test`. L'acceptation ne lance pas pytest aujourd'hui : `xfail` n'a donc pas de cas.

_Révision._ Code écrit par un dev Codex distinct du testeur (0c62366) : `src/acceptation/barrieres.ts` et `sources.ts`. Le contrôle est statique : il lit le diff et les fichiers dans Git, sans exécuter le code de l'agent, et préfère un faux négatif rare à un refus de bon travail. Les appels qui peuvent déléguer une assertion ne sont pas jugés. Le dev s'est arrêté sur une assertion qui comparait l'échelon à l'identique : un testeur l'a alignée sur le rang. Gate du dev vert sous Node 22 et 24. Vérifié par le manager sur 73.5 et 73.6 réunis : gate 5 768 verts, e2e complets 208 sur 208.

### 73.7 L'archive de Swairm (DM109)

Hors du dépôt aidboard : worktrees retirés, README du dépôt Swairm. Julien archive.

_Révision._ Les quatre worktrees locaux de Swairm sont retirés : ils étaient propres, et leurs commits sont sur le dépôt distant. Le README du dépôt Swairm annonce l'archive et renvoie vers A-I-D (PR #186 du dépôt Swairm). Julien merge cette PR puis archive le dépôt sur GitHub.

### 73.8 La revue à fournisseur unique dans la preuve (DM110, révision 5)

Le drapeau `revueFournisseurUnique` entre dans `aid-preuve/1`.

_Acceptation._ Tests écrits par un testeur Codex (session distincte) dans `test/boucle/mergeur-acceptation.test.ts` : `aid.revueFournisseurUnique` est un booléen explicite de la preuve, `true` quand la revue a eu lieu chez le seul fournisseur installé, `false` pour une revue indépendante ou après un report. Le testeur note que la condition de merge « fournisseurs » exige déjà deux fournisseurs différents : une boucle à fournisseur unique ne fusionne pas seule, et le drapeau sert de trace.

_Révision._ Code écrit par un dev Codex distinct (df59477) : 3 lignes ajoutées, aucune modifiée. Un état ancien donne `false`. Gate du dev vert, e2e de merge et de quota verts.

### 73.9 Les corrections de la relecture du lab (DM111, révision 6)

Les six corrections de DM111 et les deux ajouts de tests.

_Acceptation._ Tests écrits par un testeur Codex (session distincte) dans `test/boucle/echelle-service.test.ts`, `quota-service.test.ts`, `quota-lancement.test.ts` et `mergeur-acceptation.test.ts` : 13 cas rouges sur la base, un ou plusieurs par correction. Les tests qui faisaient le choix inverse sont alignés, dont `echelle-service.test.ts:207`. Une sortie avant tout tour réussi clôt la tentative en `erreur_lancement`. Les deux preuves construites par la boucle et l'isolation du report pour le rôle dev passaient déjà sur la base.

_Révision._ Code écrit par un dev Codex distinct (7b94dd0) : 65 lignes ajoutées, 8 modifiées, dans `etat.ts`, `service.ts` et `main.ts`. Il s'est arrêté deux fois, à raison. La première fois, l'issue `erreur_lancement` était refusée par la contrainte de la migration 041 : tranché en DM111 point 1 (`cannot_evaluate` avec un motif). La seconde, une assertion comparait l'acteur à l'identique : alignée par un testeur. Vérifié par le manager sur la branche entière : gate 5 784 verts, e2e complets 208 sur 208.

### 73.10 Les restes de la relecture du lab (DM112, révision 7 ; DM113, révision 8)

Les six points de DM112, puis les trois corrections de DM113 (points 1 à 3 ; le point 4 n'est qu'une note).

_Acceptation._ Tests écrits par deux testeurs Codex (sessions distinctes) dans `test/boucle/quota-service.test.ts` et `quota-lancement.test.ts`, avec un ou plusieurs cas par point et par précision du lab (DM 117071). Le seuil est la constante exportée `SEUIL_SORTIE_PRECOCE_MS`, de `src/daemon/boucle/service.ts`, testée à ses deux bords. Le relais des `allowed` passe par un faux processus Claude et le vrai daemon. Le test « un tour réussi rend le quota précédent caduc » est aligné : il ne vaut plus que pour Claude.

_Révision._ Code écrit par le dev Codex (deuxième session ; la première s'est arrêtée sur deux tests anciens de la revue, alignés après décision du manager), puis un dernier test ancien aligné (`mergeur-acceptation.test.ts`, une revue unique bloquée par le quota escalade sans preuve). 29 lignes existantes touchées, toutes dans le périmètre du point. Gate du manager : 5 797 réussites. Un seul échec, `echelle-service.test.ts`, vient de l'environnement : un fichier écrit dans le vrai HOME par la session du manager pendant le test. Le fichier relancé seul passe (44/44). e2e : 208/208.

_Révision DM113._ Après la relecture du lab sur #221, un testeur ajoute trois cas : un signal tardif relance au même échelon, une revue n'est jamais reportée, et le second re-GO lâche le report en inscrivant l'abandon. Le dev écrit le code en touchant 8 lignes existantes. Gate du manager : 5 799 réussites, sans échec. e2e : 208/208.

## 5. Réponses de Julien (5 décembre)

- **Périmètre : retrait, échelle, quota.** Le planificateur devient un chantier à part.
- **L'échelle (DM105) :** modèle supérieur, puis l'autre fournisseur, puis l'humain.
- **Les données (DM103) :** lire l'ancien, écrire le neuf. Rien n'est supprimé.
- **Swairm est archivé à la fin (DM109).**
- **Pas d'observation strace** du vrai CLI Claude dans le bac (suite du 72) pour l'instant.

## 6. Pièges

- **Ne jamais faire monter l'échelle sur un échec d'environnement.** C'est la règle de Swairm, et c'est ce qui évite de brûler opus sur une panne de réseau.
- **Ne jamais faire relire un dev par son propre fournisseur** après une montée ou un report. Le contrôle se fait au lancement de la revue.
- **Ne jamais laisser un échec d'environnement tourner sans fin.** Il a son propre plafond.
- **Ne pas casser les cartes du board.** La ligne `Swairm: projet#id` est un format du mesh.
- **Ne rien effacer.** Les tables et les anciens avis restent.
- **Un échelon absent n'est pas un échec.** Il est sauté, pas compté.

## 7. Fini quand

- Le gate et les e2e passent sur une machine sans binaire `swairm`.
- L'écran des avis s'affiche sans Swairm.
- Un e2e mène la montée de l'échelle, et un autre le report sur quota, avec de vrais clics.
- Chaque échec d'environnement a un test qui montre qu'il ne fait pas monter l'échelle.
- Le lab a relu l'échelle et le report.
