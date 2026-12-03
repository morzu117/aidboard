# Chantier 71 : le merge sur preuves, le daemon merge quand chaque condition mécanique est vraie sur la tête exacte

| Champ | Valeur |
|---|---|
| État | **Révision 1, 2 décembre 2026.** Réponses de Julien en §5, relecture du lab (DM 112752) reprise en DM82, DM86 et DM87. Révision 0 : Sujet de la note d'idéation du 17 novembre (§13.3, « le mécanique décide, le modèle éclaire »), demandé par Julien le 2 décembre. Le lab a été prévenu avant le plan (DM 112743). Sa réponse (DM 112747) est reprise en DM83 et en DM84. **Le plan est soumis à Julien avant tout code.** |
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
5. **Le relecteur et le dev sont de deux fournisseurs différents** (§13.3). On lit le fournisseur réellement servi : le modèle annoncé par l'événement `session` de l'étape dev et de l'étape revue. Les réglages du GO ne suffisent pas, car un modèle retiré peut être remplacé en silence (lab, DM 112752). Un modèle absent ou inconnu rend la condition fausse.
6. **Le diff reste dans le périmètre déclaré** (DM85). La liste vient de `git diff --name-status --no-renames go..T`. Elle contient donc l'ancien et le nouveau chemin d'un renommage, ainsi que les suppressions (lab, DM 112752). Chaque chemin doit être couvert par le périmètre approuvé au GO.
7. **Les contrôles du 69 sont propres sur `T`.** Ce sont `releverDiff` (aucun fichier bloquant), l'empreinte de l'environnement et l'empreinte des métadonnées git.
8. **La tête locale, la tête poussée et la tête de la PR sont toutes `T`.** Le worktree est propre.
9. **La branche est à jour.** `T` contient la tête exacte de `origin/<base>`, relue juste avant le merge, et comparée par SHA (DM84).
10. **La CI est verte sur `T`.** `statusCheckRollup` n'est pas vide, et tous ses checks sont terminés et en succès sur `headRefOid = T`. Un rollup vide est faux : ce n'est pas une CI verte. Un check `SKIPPED`, `NEUTRAL` ou `CANCELLED` est faux lui aussi (lab, DM 112752). Un check en attente fait attendre, un check en échec fait refuser. `mergeable` vaut `MERGEABLE`.
11. **Personne n'a arrêté la boucle** pendant le délai d'attente (DM86).
12. **La PR est la bonne.** Elle n'est pas un brouillon, sa base est bien `<base>` (une PR peut avoir été reciblée), et sa tête vient du même dépôt, pas d'un fork (lab, DM 112752).
13. **La base est protégée en mode strict.** `gh api` lit la protection de `<base>`, qui doit exiger une branche à jour (`required_status_checks.strict`). `--match-head-commit` fige la tête, mais pas la base. Sans le mode strict, GitHub pourrait merger sur une base avancée entre la relecture et le merge, donc un résultat jamais testé (lab, DM 112752). Une protection illisible rend la condition fausse.
14. **L'isolation du 65 est active** pour les agents de la boucle (DM87).

Aucune condition ne lit un avis de modèle. Une condition qui ne peut pas être évaluée est fausse, avec la raison `illisible`. Le lab confirme la règle : chez lui, des lectures en 403 changées en refus silencieux ont duré une semaine (DM 112752). Chaque refus est donc nommé et visible.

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
- **Après le merge**, le daemon relit le commit produit. Son premier parent doit être la base lue avant le merge, et son arbre doit être celui de `T` fusionné sur cette base. Sinon, la boucle passe en `mergee` avec un écart signalé (`base_ecart`), qui reste visible dans la vue et dans la CLI. Le merge est fait, et le cacher serait pire.

### DM85. Le périmètre déclaré

- Le plan finit par un bloc `perimetre` : une liste de motifs de chemins (glob), relus et validés par le daemon comme le bloc JSON de la revue. Un plan sans bloc `perimetre` est accepté en mode `humain`. En mode `preuves`, il fait escalader la boucle avant le GO.
- Le GO approuve le plan et son périmètre ensemble. Le périmètre est enregistré au GO, avec l'empreinte du plan.
- Les chemins d'acceptation (`acceptation.chemins`) sont toujours dans le périmètre.
- Un motif trop large (`**`, `*` seul, ou la racine) est refusé.
- En mode `humain`, un diff hors du périmètre n'est qu'un avertissement dans la Livraison.

### DM86. Le délai d'attente avant le merge

- Quand toutes les conditions sont vraies sauf la 11, le daemon attend `boucle.delais.merge` minutes, 10 par défaut. Il les montre dans la vue Boucle comme un compte à rebours.
- Pendant ce délai, Arrêter annule le merge. La boucle passe en `arretee`, et la livraison redevient humaine.
- À la fin du délai, le daemon réévalue toutes les conditions, y compris la 3 (les tests d'acceptation), puis il merge (lab, DM 112752). Si la tête, la base ou la CI ont bougé, il recommence l'attente de la CI, ou il refuse.
- `0` supprime le délai.

### DM87. La porte des confirmations reste l'autorité

- Le daemon ne contourne pas la porte du 34. Le merge passe par `porte.demander('merge', …)`, avec un acteur système : `daemon`, la boucle et la tête.
- **Un agent ne peut pas se faire passer pour le daemon.** Le lab rappelle sa faille #20 : sous un même uid, un processus qui lit le secret d'un acteur peut forger ses demandes (DM 112752). D'où trois règles :
  - l'acteur `daemon` n'existe que par un appel interne au processus du daemon. Il n'a ni jeton ni secret, et aucune route HTTP ne l'accepte : une requête HTTP qui s'en réclame est refusée ;
  - le mode `preuves` exige l'isolation du 65 pour les agents de la boucle. Sans elle, le lancement refuse le mode `preuves`, et la boucle reste en `humain`. Isolés, les agents ne lisent ni le jeton du daemon ni sa base ;
  - la porte relit elle-même le mode, dans `agent.yml` au commit du GO enregistré en base, et pas dans la mémoire du daemon ni dans le worktree. Au moment d'exécuter, elle revérifie que la tête de la PR vaut `T`.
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
- _Acceptation._ Couvert par `test/boucle/perimetre-lecture.test.ts`, `perimetre-couverture.test.ts` et `perimetre-service.test.ts` (3f3a2e7, 22 cas), écrits par le testeur depuis DM85. Interface : `src/daemon/boucle/perimetre.ts` exporte `lirePerimetre(plan)`, qui rend `{ ok: true, motifs }` ou `{ ok: false, raison }`. Les raisons sont `perimetre_absent`, `perimetre_malforme`, `perimetre_vide` et `perimetre_trop_large`. Le plan finit par un bloc de code étiqueté `perimetre`, qui contient un tableau JSON de motifs. `couvrirDiff(diff, perimetre, cheminsAcceptation)` lit la sortie de `git diff --name-status --no-renames` et rend les chemins hors du périmètre. Les chemins d'acceptation sont des préfixes de répertoire.
- _Révision._ Le code (68c15b7) suit DM85. `lirePerimetre` refuse aussi les chemins absolus et les remontées, et `couvrirDiff` lit les chemins que git cite entre guillemets. En mode `preuves` effectif, un plan sans périmètre valide escalade dès la fin du plan, et le GO est refusé. Le rôle plan demande de finir la page par ce bloc. Deux points ont été repris. Le testeur a donné une isolation factice aux scénarios en mode `preuves`, que le repli du 71.3 faisait retomber en `humain` (3dee5c3). Le dev a remis le contrôle du plan absent avant la relecture des métadonnées, pour que le GO humain ne change pas. Aucune ligne existante modifiée. Gate : les seuls échecs, 34, sont les tests du 71.4 et du 71.5, qui attendent leur code.

### 71.3 Le mode, les conditions et la machine d'état (DM81, DM82, DM88)

- `boucle.livraison`, `boucle.strategie_merge`, `boucle.delais.merge` et `boucle.delais.ci` dans les réglages, avec leurs défauts.
- La fonction pure `conditionsMerge`.
- Les phases `merge_en_cours` et `mergee`, l'étape `merge` et sa migration. Les transitions sont testées sans réseau.
- _Acceptation._ Couvert par `test/boucle/merge-reglages.test.ts`, `merge-conditions.test.ts`, `merge-etat.test.ts`, `merge-isolation.test.ts` et `merge-migration.test.ts` (e30393f, 52 cas), écrits par le testeur depuis DM81, DM82, DM87 et DM88. Interface : `reglages.ts` expose `livraison`, `strategieMerge`, `delais.merge` et `delais.ci`, et `rebase` fait rejeter la lecture. `conditions-merge.ts` exporte `conditionsMerge(faits)`. Les faits sont groupés par condition, et un groupe `null` est illisible. Le résultat est une liste `{ nom, vraie, valeur, raison? }` dans l'ordre de DM82. Une CI en cours rend `raison: 'attendre'`. `EtatBoucle.livraison` porte le mode, et `Tentative.sousEtat` la progression. Les événements sont `merge_demarre`, `merge_avance`, `merge_termine` et `merge_refuse { conditions }`. `ServiceBoucle.lire` expose le mode effectif.
- _Révision._ Le code (dab5d93) suit DM81 à DM88 pour sa part : `conditionsMerge` reste pure, et un fait illisible rend sa condition fausse. Sans isolation, le mode `preuves` retombe en `humain`. En mode humain, rien ne change, et rien ne déclenche encore le merge en production. Deux retouches ont été demandées. Un paramètre qui cachait `livraison` dans l'API pour épargner d'anciens tests est retiré : la vue doit pouvoir dire le repli. `EtatBoucle.livraison` est devenu facultatif pour les boucles enregistrées avant le 71. Onze assertions existantes sont alignées par le testeur (defc0b7) : la migration 41 et les nouveaux réglages par défaut. Gate vert : 5 509 tests.

### 71.4 Le mergeur (DM83, DM84, DM86, DM87)

- La poussée, la PR, l'attente de la CI, le délai, la réévaluation, puis le merge par la porte.
- Le bloc `aid-preuve/1` dans le corps du merge et dans l'étape.
- Les refus nommés et la reprise après un redémarrage.
- Les tests utilisent un faux `gh` et un dépôt distant local (`file://`), sans GitHub.
- _Acceptation._ Couvert par `test/boucle/mergeur-acceptation.test.ts` (ad3f87e, 18 scénarios), écrit par le testeur depuis DM82 à DM88. Le faux `gh` étend celui de la Livraison avec la CI, la protection stricte et le commit produit. Le dépôt distant est local, en `file://`. Interface : `src/daemon/boucle/mergeur.ts` est piloté depuis `ServiceBoucle`. L'horloge est injectée par `maintenant`, `gh` par `AID_GH_BIN` et la porte par `ServiceBoucle({ porte })`. L'appel interne est `porte.demander('merge', { …, acteur: { type: 'daemon', boucleId, tete } })`, et la route HTTP refuse cet acteur. `rows` reprend les 14 noms de conditions du 71.3, et `outcomes` les booléens correspondants. `lire()` expose `etapeCourante.sousEtat`, `historique[].preuve`, `escalade.conditions` et `ecart: 'base_ecart'`.
- _Révision._ Le code (8759fb5) suit DM82 à DM88. L'acteur `daemon` n'existe qu'en appel interne : la porte le refuse dès qu'une requête HTTP est présente. La porte relit le mode au commit du GO enregistré en base, la tête de la PR, la protection stricte et la base, puis lance `gh pr merge --match-head-commit`, sans `--admin`, `--auto` ni `--delete-branch`. Chaque champ de la preuve a une forme vérifiée avant l'écriture. Une valeur hors de sa forme refuse le merge. Le dev s'est arrêté sur une consigne trop étroite de mon brief, qui excluait `repo` et `relationship` de la preuve. DM83 et le test font foi, et la consigne a été corrigée. Écart assumé par rapport à DM88 : la poussée et la PR passent par `git` et `gh` depuis TypeScript, et non par `topic-push.sh` et `topic-pr.sh`. Le bail porte ainsi sur la tête lue juste avant, et il n'y a pas de seconde poussée. Le titre et le résumé de la PR viennent du titre et du premier paragraphe du plan approuvé au GO, et le reste du plan n'est pas transmis. Lignes existantes modifiées : 18. Gate : les seuls échecs, 17, sont les tests du 71.5.

### 71.5 La vue, la CLI et les e2e (DM82, DM86)

- La vue Boucle montre le mode, les conditions une à une, le compte à rebours, Arrêter et le résultat. La Livraison dit « mergé par le daemon » et montre le bloc de preuves.
- `aid boucle preuves <sujet> [--json]` affiche les conditions et le bloc.
- Les e2e de scénario, avec le faux `gh` des e2e de la Livraison :
  - une boucle qui va jusqu'à `mergee` ;
  - un refus par condition clé : CI rouge, base avancée, diff hors du périmètre, finding ouvert ;
  - Arrêter pendant le délai ;
  - la confirmation par la porte armée.
- _Acceptation._ Couvert par `test/web/boucle-merge.test.tsx`, `test/web/livraison-merge.test.tsx`, `test/boucle/preuves-cli.test.ts` et `e2e/boucle-merge.spec.ts` (53caabe, 17 cas et 2 scénarios), écrits par le testeur depuis DM82, DM86 et DM87. Interface : `GET /api/topics/:id/boucle` expose `livraison`, `livraisonRepli: 'isolation_inactive'` (le repli faute d'isolation), `etapeCourante.sousEtat` et `etapeCourante.echeance` (en millisecondes), `conditions` à la racine, `escalade.conditions`, `historique[].preuve`, `shaMerge` (le commit produit) et `ecart`. `GET /api/topics/:id/git/livraison` expose `horsPerimetre`. `GET /api/topics/:id/boucle/preuves` rend `{ conditions, preuve, shaMerge, ecart? }`, ou 404 sans étape `merge`. La CLI `--json` relaie cette réponse telle quelle. Les e2e règlent `boucle.delais.merge` à 0 minute pour le merge et à 1 minute pour Arrêter.
- _Révision._ Le code (a2167ec) suit la section Acceptation du 71.5. Les e2e ont fait corriger deux défauts du 71.4 et du 71.3. Avec un délai nul, la transition comparait deux horloges par égalité, et le merge attendait le contrôle CI suivant. Arrêter pendant le merge laissait le mode à `preuves`, alors que DM86 veut une livraison humaine après l'annulation. Deux contournements ont été refusés. Le dev avait réécrit le texte des limites de la boucle pour éviter un doublon dans un test : le testeur a ciblé la recherche, et le texte d'origine est rétabli. Les tests du 71.2 attendaient `livraisonRepli: true`, alors que le contrat du 71.5 fixe `'isolation_inactive'` : le testeur les a alignés (73652be). Le job e2e installe bubblewrap, car le mode `preuves` exige la vraie isolation. Captures relues aux deux formats, sans chemin ni nom d'hôte. Gate vert : 5 567 tests. e2e Boucle et Livraison : 17 sur 17.

### 71.6 Le durcissement après la relecture du lab (DM 113905)

Le lab a relu la porte, le mergeur, les conditions et les réglages à la tête 2732529, sans trouver de bloquant. Ses remarques sont reprises ici.

- La stratégie est revérifiée (`merge` ou `squash`) dans `executerMergeDaemon`, juste avant de construire `--${strategie}`. Elle ne dépend plus du seul contrôle des réglages.
- `gh pr create` reçoit `--title=<titre>` et `--body=<corps>`. Un titre qui commence par « - » n'est jamais lu comme une option.
- Un garde vérifie que chaque appel à la porte, dans les routes et le serveur, passe la requête. Seul le `ServiceBoucle` appelle la porte sans requête, avec l'acteur `daemon`.
- Les statuts de commit classiques (`StatusContext`) sont lus : `SUCCESS` est vert, `PENDING` et `EXPECTED` font attendre, `FAILURE` et `ERROR` sont rouges. La lecture existait déjà, et un test la fixe.
- Limite voulue de la condition 5 : seuls les modèles `claude-*` et `codex-*` ou `gpt-N` sont reconnus. Tout autre modèle rend la condition illisible, donc fausse, et le merge sur preuves refuse.
- La relecture du premier parent et de l'arbre après le merge se trouve dans `service.ts`, et le lab ne l'a pas lue. Elle est couverte par les scénarios du 71.4.
- _Acceptation._ Couvert par `test/boucle/merge-durcissement.test.ts` et `test/porte-requete-http.test.ts` (d8493b0), écrits par le testeur depuis la relecture du lab. L'alignement de `mergeur-acceptation.test.ts` vérifie la forme `--title=`.
- _Révision._ Le code (9796d96) touche seulement `mergeur.ts`, avec 7 lignes existantes modifiées.

## 5. Réponses de Julien (2 décembre)

- **La porte décide (DM87).** Si elle est armée et exige le merge, Julien confirme sur le téléphone. Sinon, le daemon merge seul.
- **Le délai est de 10 minutes par défaut (DM86)**, réglable par dépôt.
- **Le périmètre est exigé en mode `preuves` (DM85).** En mode `humain`, il n'est qu'un avertissement.
- **Le daemon fait tout, de bout en bout (DM88)** : la poussée avec bail, la PR, l'attente de la CI et le merge.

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
