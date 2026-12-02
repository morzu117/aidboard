# Chantier 71 : le merge sur preuves, le daemon merge quand chaque condition mécanique est vraie sur la tête exacte

| Champ | Valeur |
|---|---|
| État | **Révision 0, 2 décembre 2026.** Sujet de la note d'idéation du 17 novembre (§13.3, « le mécanique décide, le modèle éclaire »), demandé par Julien le 2 décembre. Le lab a été prévenu avant le plan (DM 112743). Sa réponse (DM 112747) est reprise en DM83 et en DM84. **Le plan est soumis à Julien avant tout code.** |
| Emplacement final | `docs/chantiers/71-merge-sur-preuves.md` sur `main` |
| Base | `main` |
| Organisation | Comme au 70. cell-gestion gère le chantier, et Codex CLI écrit les tests et le code. Chaque point testable passe d'abord par un testeur, puis par un dev distinct. |
| Dépend de | 69 (la boucle), 67 (le testeur d'acceptation), 65 (l'isolation), 27 (la livraison), 34 (la porte des confirmations) et 70 (la mesure), tous mergés. |
| Validation | Le gate à chaque point, puis des e2e de scénario avec un faux `gh`, sans dépôt GitHub réel. Pas de recette manuelle (Julien, 26 novembre). Merge sur le oui de Julien, CI verte, et relecture du lab, parce que le chantier touche au merge. |

## 1. Pourquoi

La boucle du 69 s'arrête à « livraison prête ». Ensuite, l'humain pousse, ouvre la PR, attend la CI et merge depuis l'écran Livraison. La note veut que ce dernier pas soit mécanique : « celui qui juge ne décide pas, et celui qui décide ne juge pas, il vérifie ». Toutes les pièces existent :
- le testeur écrit les tests avant le code (67) ;
- le dev ne peut pas les toucher (67) ;
- le gate tourne dans le bac, sur la tête exacte (65) ;
- le relecteur rend des findings catégorisés, et le triage les route sans modèle (69).

Il manque le mergeur : une fonction qui vérifie, et ne juge pas.

Le relevé du code (2 décembre) montre aussi ce qui n'existe pas encore :
- la boucle ne pousse pas et n'ouvre pas de PR ;
- rien ne déclare le périmètre d'un sujet ;
- le serveur ne lit ni la CI ni la fraîcheur de la base au moment du merge humain. L'écran les cite, sans bloquer (D127).

## 2. Cible et hors-périmètre

**Cible.**
- Un mode de livraison par dépôt, `boucle.livraison: humain | preuves`. Il vaut `humain` par défaut, et rien ne change alors.
- En mode `preuves`, après « livraison prête », le daemon fait la suite :
  1. il pousse la branche ;
  2. il ouvre la PR, ou réutilise celle du sujet ;
  3. il attend la CI ;
  4. il évalue les conditions sur la tête exacte ;
  5. il merge avec `--match-head-commit`. Sinon, il refuse en nommant chaque condition fausse.
- Le corps du merge porte les preuves, dans un format A-I-D versionné.
- La vue Boucle montre les conditions une à une, l'attente avant le merge et le résultat. Le bouton Arrêter reste actif jusqu'au merge.
- Le plan déclare le périmètre du sujet, et le GO l'approuve avec le plan.

**Hors-périmètre.**
- Le rebase automatique d'une branche en retard sur la base. La v1 refuse et nomme la condition.
- Le parallélisme et l'arbitrage des périmètres entre deux sujets. La note le repousse.
- La note sur la carte swarph du sujet après un merge. Le lab la recommande (DM 112747) : elle viendra en suivi, par l'envoi sous confirmation du 35 bis.
- Toute machine du lab. Le code A-I-D ne tourne que sur les machines de Julien.

## 3. Décisions

### DM81. Le mode de livraison

- `boucle.livraison` se lit dans `agent.yml`, au commit du GO, comme les autres réglages de la boucle (`lireReglagesBoucle`). `agent.yml` est une entrée gelée du gate (`controles.ts`) : un dev qui le modifie fait escalader la boucle en `scope`. Le dev ne peut donc pas s'accorder le merge automatique.
- La valeur par défaut est `humain` dans `kernel/defaults.yml`. Une valeur inconnue vaut `humain`, et `aid doctor` le signale.
- `boucle.strategie_merge` vaut `merge` par défaut, comme le dialogue de la Livraison (D128). `squash` est admis. `rebase` est refusé, parce qu'il change la tête qui a été prouvée.
- Le mode est montré dans la vue Boucle dès le lancement. Il est aussi rappelé dans la page du plan soumise au GO, pour que l'humain sache, au moment du GO, que le daemon mergera.

### DM82. Les conditions du merge

Toutes sont évaluées par une fonction pure, `conditionsMerge(faits)`. Elle rend la liste des conditions, chacune avec son nom, `vraie` ou `fausse`, et la valeur lue. Toutes portent sur une seule tête `T`, la tête de la revue qui a mené à « livraison prête ».

1. **La boucle est livrée.** Sa phase est `livraison_prete`, atteinte par un triage sans aucune catégorie, et l'empreinte du plan n'a pas changé depuis le GO.
2. **Le gate est vert sur `T`.** Le gate du 65 inclut la vérification d'acceptation et les preuves rouge puis vert du 67.
3. **Les tests d'acceptation sont intacts.** `verifierAcceptation` est relancé sur `go..T` au moment du merge, et il rend `ok` avec au moins un point.
4. **La revue est passée sur `T`.** Tous les verdicts sont `pass`, et la revue n'a aucun finding. Un `nit` ouvert suffit à refuser, puisque le triage l'aurait renvoyé au dev.
5. **Le relecteur et le dev sont de deux fournisseurs différents** (§13.3), d'après `genres` dans les réglages du GO.
6. **Le diff reste dans le périmètre déclaré** (DM85). Chaque fichier de `git diff --name-only go..T` est couvert par le périmètre approuvé au GO.
7. **Les contrôles du 69 sont propres sur `T`.** Ce sont `releverDiff` (aucun fichier bloquant), l'empreinte de l'environnement et l'empreinte des métadonnées git.
8. **La tête locale, la tête poussée et la tête de la PR sont toutes `T`.** Le worktree est propre.
9. **La branche est à jour.** `T` contient la tête exacte de `origin/<base>`, relue juste avant le merge, et comparée par SHA (DM84).
10. **La CI est verte sur `T`.** Tous les checks de `statusCheckRollup` sont terminés et en succès sur `headRefOid = T`. Un check en attente fait attendre, et un check en échec fait refuser. `mergeable` vaut `MERGEABLE`.
11. **Personne n'a arrêté la boucle** pendant le délai d'attente (DM86).

Aucune condition ne lit un avis de modèle. Une condition qui ne peut pas être évaluée est fausse, avec la raison `illisible`.

### DM83. Les preuves dans le corps du merge

- Le corps du merge porte un bloc `aid-preuve/1` en JSON, que le daemon enregistre aussi dans l'étape `merge` de la boucle.
- Le lab conseille de reprendre les noms de champs de la déclaration d'approbation ratifiée par le comité #1737 (DM 112747), pour que l'alignement futur soit un renommage nul. Le bloc a donc :
  - `repo` : le nom du dépôt, sans hôte ;
  - `head` : `T` ;
  - `base` : la tête exacte de `origin/<base>` ;
  - `patch_id` : la sortie de `git patch-id --stable` sur `base..T` ;
  - `rows` et `outcomes` : deux listes parallèles, une ligne par condition de DM82 avec son issue ;
  - `closers` : qui a fermé chaque étape, au sens de « quel acteur » (agent de plan, testeur, dev, gate, relecteur, daemon) ;
  - `relationship` : `not-author` quand le relecteur n'est pas le dev, ce que la condition 5 garantit.
- Le bloc ajoute un champ propre à A-I-D, `aid` : le GO (commit et heure), les points d'acceptation, le résultat du gate (code de sortie et comptes) et les interventions humaines de la boucle.
- Des nombres, des SHA, des noms de conditions et des noms d'étapes seulement. Aucun texte d'agent, aucun chemin absolu, aucun nom d'hôte.

### DM84. La base exacte et la tête exacte

- La branche est jugée à jour par le SHA de la base, relu par `git ls-remote origin refs/heads/<base>` juste avant le merge, et non par l'état `mergeable` de GitHub. Le lab a vu ces deux sources diverger (DM 112747).
- Le merge passe toujours par `gh pr merge <N> --merge|--squash --match-head-commit T`, sans `--admin`, sans `--auto` et sans `--delete-branch`. La branche est gardée, et le nettoyage reste un geste humain.
- Un refus de GitHub (protection de branche, check requis absent…) est rendu tel quel. La boucle escalade alors avec la raison `merge_refuse`.

### DM85. Le périmètre déclaré

- Le plan finit par un bloc `perimetre` : une liste de motifs de chemins (glob), relus et validés par le daemon comme le bloc JSON de la revue. Un plan sans bloc `perimetre` est accepté en mode `humain`. En mode `preuves`, il fait escalader la boucle avant le GO.
- Le GO approuve le plan et son périmètre ensemble. Le périmètre est enregistré au GO, avec l'empreinte du plan.
- Les chemins d'acceptation (`acceptation.chemins`) sont toujours dans le périmètre.
- Un motif trop large (`**`, `*` seul, ou la racine) est refusé.
- En mode `humain`, un diff hors du périmètre n'est qu'un avertissement dans la Livraison.

### DM86. Le délai d'attente avant le merge

- Quand toutes les conditions sont vraies sauf la 11, le daemon attend `boucle.delais.merge` minutes, 10 par défaut. Il les montre dans la vue Boucle comme un compte à rebours.
- Pendant ce délai, Arrêter annule le merge. La boucle passe en `arretee`, et la livraison redevient humaine.
- À la fin du délai, le daemon réévalue toutes les conditions, puis il merge. Si la tête, la base ou la CI ont bougé, il recommence l'attente de la CI, ou il refuse.
- `0` supprime le délai.

### DM87. La porte des confirmations reste l'autorité

- Le daemon ne contourne pas la porte du 34. Le merge passe par `porte.demander('merge', …)`, avec un acteur système : `daemon`, la boucle et la tête.
- Si la porte exige une confirmation pour `merge`, la demande part sur le téléphone. Le merge n'a lieu qu'après la confirmation, et la porte refait elle-même ses contrôles sur les paramètres signés.
- Sinon, le daemon merge directement.
- La porte accepte cet acteur seulement pour l'action `merge`, et seulement quand la boucle du sujet est en mode `preuves` à la tête `T`.

### DM88. Les nouvelles étapes de la boucle

- Une étape `merge` s'ajoute après `livraison_prete`, avec les sous-états `pousser`, `pr`, `ci`, `attente` et `merger`.
- Deux phases s'ajoutent : `merge_en_cours` et `mergee`. `mergee` est terminale.
- Une migration élargit les CHECK de la migration 040 (`phase` et `type`), sans toucher aux lignes existantes.
- La poussée reprend `scripts/git/topic-push.sh`, avec `--force-with-lease` sur la tête distante lue juste avant. Elle ne force jamais sans bail. La PR reprend `scripts/git/topic-pr.sh` si le sujet n'en a pas, et elle porte le titre et le résumé du plan.
- Le daemon attend la CI sur le `tic` existant, en relisant `pr.rafraichir` au plus une fois par minute. `boucle.delais.ci` vaut 60 minutes par défaut. Au-delà, la boucle escalade avec la raison `ci_delai`.
- Chaque refus escalade la boucle avec la raison `merge_refuse` et la liste des conditions fausses. L'humain garde alors l'écran Livraison, comme aujourd'hui.
- Un redémarrage du daemon reprend l'étape `merge` à son sous-état. Avant d'agir, il relit toujours la tête, la base et la CI.

### DM89. Ce qui ne change pas

- En mode `humain`, rien ne change : ni la boucle, ni la Livraison, ni la porte.
- Le merge humain depuis la Livraison reste possible dans les deux modes. En mode `preuves`, il l'est dès que la boucle escalade ou s'arrête.
- Une mesure du 70 ne change jamais une transition, et le merge ne fait pas exception.
- Rien ne part vers le mesh ni le board.

## 4. Points

### 71.1 Le plan

Ce document, et une ligne dans `docs/chantiers/README.md`.

### 71.2 Le périmètre déclaré (DM85)

- Le bloc `perimetre` du plan : lecture, validation et refus des motifs trop larges. Il est enregistré au GO, avec l'empreinte du plan.
- La couverture d'un diff par le périmètre, qui sert à la condition 6, et l'avertissement de la Livraison en mode `humain`.
- Le rôle de plan du noyau (`kernel/roles/plan.md`) demande le bloc.

### 71.3 Le mode, les conditions et la machine d'état (DM81, DM82, DM88)

- `boucle.livraison`, `boucle.strategie_merge`, `boucle.delais.merge` et `boucle.delais.ci` dans les réglages, avec leurs défauts.
- La fonction pure `conditionsMerge`.
- Les phases `merge_en_cours` et `mergee`, l'étape `merge` et sa migration. Les transitions sont testées sans réseau.

### 71.4 Le mergeur (DM83, DM84, DM86, DM87)

- La poussée, la PR, l'attente de la CI, le délai, la réévaluation, puis le merge par la porte.
- Le bloc `aid-preuve/1` dans le corps du merge et dans l'étape.
- Les refus nommés et la reprise après un redémarrage.
- Les tests utilisent un faux `gh` et un dépôt distant local (`file://`), sans GitHub.

### 71.5 La vue, la CLI et les e2e (DM82, DM86)

- La vue Boucle montre le mode, les conditions une à une, le compte à rebours, Arrêter et le résultat. La Livraison dit « mergé par le daemon » et montre le bloc de preuves.
- `aid boucle preuves <sujet> [--json]` affiche les conditions et le bloc.
- Les e2e de scénario, avec le faux `gh` des e2e de la Livraison :
  - une boucle qui va jusqu'à `mergee` ;
  - un refus par condition clé : CI rouge, base avancée, diff hors du périmètre, finding ouvert ;
  - Arrêter pendant le délai ;
  - la confirmation par la porte armée.

## 5. Questions à Julien

- La porte des confirmations : faut-il que le téléphone confirme le merge du daemon quand la porte l'exige (DM87) ?
- Le délai avant le merge : 10 minutes par défaut (DM86) ?
- Le périmètre : faut-il l'exiger du plan en mode `preuves` (DM85) ?
- La poussée et la PR : le daemon les fait-il lui-même (DM88), ou l'humain ouvre-t-il la PR et le daemon merge-t-il seulement ?

## 6. Pièges

- **Ne jamais merger « la branche ».** Toujours la tête `T`, avec `--match-head-commit`, et après une relecture de la base par SHA.
- **Ne jamais `--delete-branch`.** Une PR empilée serait fermée.
- **Ne jamais `--admin`.** La protection de main reste l'autorité de GitHub.
- **La CI d'une tête annulée** n'est pas une CI verte. Un check `CANCELLED` ou `SKIPPED` sur un job requis vaut faux.
- **Le dev ne doit pas pouvoir s'accorder le merge.** Le mode se lit au commit du GO, et `agent.yml` est gelé par le gate.
- **Aucun texte d'agent dans le corps du merge.** Le corps est public sur GitHub.

## 7. Fini quand

- En mode `humain`, le gate complet et les e2e existants passent sans changement.
- En mode `preuves`, un e2e mène une boucle du plan à `mergee` avec de vrais clics (Lancer, GO), un faux `gh` et un dépôt distant local. Le corps du merge porte un bloc `aid-preuve/1` valide.
- Chaque condition de DM82 a un test qui la rend fausse et vérifie le refus nommé.
- Le lab a relu le plan et la PR.
