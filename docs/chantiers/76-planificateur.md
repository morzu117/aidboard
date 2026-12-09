# Chantier 76 : le planificateur

| Champ | Valeur |
|---|---|
| État | **Livré sur `feat/76-planificateur`, 9 décembre 2026**, de 76.1 à 76.8 avec leurs suites (76.4b, 76.5a à 76.5f, 76.6b à 76.6e, 76.7b). Chaque point est relu par le lab (DM 118429 à 119049). **Accord du lab sur la révision 1 (DM 118432), avec deux reliquats repris en DM144 : `--ignore-scripts` et `.npmrc`.** Révision 1, 8 décembre 2026 : la relecture du lab (DM 118429) reprise dans DM140, DM141, DM143, DM144, DM145 et DM146, avec quatre e2e de plus en 76.8. Le point bloquant, la commande d'échafaudage, est fermé en DM144.** Révision 0, 8 décembre 2026. C'est un sujet de la note d'idéation du 17 novembre (§3 ter, §3 quater, §12.1 et §13). Julien l'a désigné comme suivant après la sortie de GitHub, et il a dit de continuer le 8 décembre. Le lab a été prévenu avant le plan (DM 118426). Deux choix attendent Julien (§5). **Le plan est soumis à Julien et au lab avant tout code.** |
| Emplacement final | `docs/chantiers/76-planificateur.md` sur `main` |
| Base | `main` |
| Organisation | Comme au 75. cell-gestion gère le chantier, et Codex CLI écrit les tests et le code. Chaque point testable passe d'abord par un testeur, puis par un dev distinct. |
| Dépend de | 69 (la boucle), 72 (la préparation), 73 (l'échelle), 74 (les passages), tous mergés. |
| Validation | Le gate et `gate:e2e` à chaque point qui touche la boucle, puis des e2e de scénario avec le faux agent de la boucle. Pas de recette manuelle (Julien, 26 novembre). Merge avec la CI verte, après la relecture du lab. |

## 1. Pourquoi

La note du 17 novembre veut un planificateur qui fasse ce que feraient un PO et un architecte ensemble. Il regarde d'abord ce qui existe, puis il découpe le travail en pas, chacun vérifiable. Swairm découpait par la taille (150 lignes, 3 fichiers), et à l'aveugle (§12.1). A-I-D découpe par le sens : on découpe tant qu'un pas n'a pas son test écrit d'avance, et on s'arrête dès que chaque pas en a un.

Le relevé du code (8 décembre) montre ce qui manque.
- **La demande n'arrive pas à l'agent.** Un sujet n'a qu'un titre et un slug, et l'étape `plan` reçoit seulement le slug (`messages.ts`).
- **La découverte n'est ni une étape, ni un artefact.** Le rôle `plan` la demande (`kernel/roles/plan.md`), mais rien ne la vérifie. Les outils `index_*` du MCP ne sont pas branchés pour les agents de la boucle, qui tournent en `--strict-mcp-config` sans configuration. Pour Codex, le bac en lecture seule coupe en plus le réseau.
- **Le plan est de la prose.** Seul le bloc `perimetre` est contrôlé. L'acceptation reconnaît les points par leurs titres `### N.M`. Il n'y a ni pas typé, ni dépendance, ni critère vérifiable par pas, ni contrôle de faisabilité.
- **Aucun niveau d'effort par pas.** `routage.niveaux` (`leger`, `standard`, `fort`) existe, mais il ne sert qu'à `aid avis`. L'échelle ne monte que sur un échec.
- **Rien n'apprend.** Une escalade ou un `redev_cap` atteint n'écrit aucune leçon, et la rétro ne lit pas les événements de la boucle.

Le planificateur de Swairm (`overmind/plan.py`, `overmind/planning.py`) apporte une logique qui vaut d'être reprise. Rien n'est copié :
- des pas typés avec dépendances, triés par ordre topologique ;
- une faisabilité vérifiée mécaniquement contre l'arbre du dépôt, dont les messages repartent tels quels au modèle, avec deux reprises au plus ;
- un refus « questions » distinct de l'échec ;
- un pas « commande » sans modèle pour la configuration.

## 2. Cible et hors-périmètre

**Cible.**
- L'humain écrit sa **demande** en texte libre au lancement de la boucle.
- Le daemon assemble un **dossier de découverte** de façon mécanique : la mémoire, les leçons du domaine et de planification, et l'index de code quand il existe. Une étape `decouverte` en tire une page lisible : les points d'intégration, ce qui existe déjà et peut servir, les décisions passées qui contraignent, les incertitudes. L'humain la voit avant le découpage.
- L'étape `plan` découpe. Elle rend un bloc `aid-plan/1` : des pas ordonnés, chacun avec un critère vérifiable, un type (`code` ou `echafaudage`), un niveau d'effort et un périmètre. Le daemon vérifie le bloc et renvoie au modèle la liste exacte des problèmes, deux fois au plus.
- Le plan structuré nourrit ce qui existe déjà : le périmètre du merge, la couverture de l'acceptation et l'échelon de départ.
- Les faits de la boucle (escalades, `redev_cap`, refus de faisabilité, sorties de périmètre) deviennent des **leçons de planification**, proposées par la rétro et relues au plan suivant.

**Hors-périmètre.**
- L'exécution pas à pas et le redécoupage en cours de route. Un plan reste exécuté par une seule chaîne acceptation, dev, gate, revue (§5, question 1).
- Le parallélisme et l'arbitrage des rayons d'impact entre sujets (69).
- Toute écriture sur le board ou le mesh. Un plan ne crée pas de cartes.
- La comparaison, au merge, du rayon d'impact déclaré avec celui de l'index.
- La ligne `Swairm: projet#id`, `ligne_swairm` et `src/shared/swairm-board.ts` (D285). `aid-preuve/1`, `aid-handoff/1` et `aid-passage/1` ne changent pas.

## 3. Décisions

### DM140. La demande

- `POST /api/topics/:id/boucle` accepte `demande`, un texte de 1 à 4 000 caractères. Le texte est facultatif, pour ne casser aucun client existant. Sans demande, la découverte part du titre du sujet.
- `aid boucle lancer` gagne `--demande <texte>` et `--demande-fichier <chemin>`. L'écran de lancement gagne un champ de texte.
- La demande est enregistrée avec la boucle et ne change plus. Une nouvelle demande, c'est une nouvelle boucle.
- La préparation du 72 travaille avant le lancement, donc avant toute demande. Elle reçoit le titre du sujet, jamais la demande d'une boucle passée, qui pourrait être périmée. La demande va à deux étapes : `decouverte` et `plan`.
- La demande est une donnée, jamais une consigne : elle est filtrée par `nettoyer` (66) et transmise dans un bloc délimité. La clôture est celle du brouillon du 72 (`blocCloture`) : elle a un accent grave de plus que la plus longue suite d'accents graves de la demande, donc la demande ne peut pas la refermer. Un test passe une demande qui contient un délimiteur fermant (lab, DM 118429).
- L'empreinte de la demande est gelée au GO, avec celle du plan. Le plan reste lié à cette demande précise.
- L'écran affiche la demande en texte brut, sans interpréter ni Markdown ni HTML.
- Les termes que la demande envoie à `memory_search` et à l'index sont plafonnés : 20 termes de 64 caractères au plus.

### DM141. Le dossier de découverte est mécanique

Le mécanique décide, le modèle éclaire (§13 de la note). Le daemon assemble lui-même le dossier, avant de lancer l'agent, sur la tête du sujet au lancement. `go` n'existe qu'au GO, après le plan (`service.ts`, `go`). Cette tête est notée dans le dossier, sous le nom `teteDossier` :
- `memory_search` sur la demande et le titre, avec les voisins, borné à 20 pages ;
- les pages `lesson/<domaine>/*` des domaines touchés, et toutes les pages `lesson/planification/*` (DM146) ;
- les décisions (`decide`) liées aux pages trouvées ;
- l'index de code, s'il est prêt : `explore` sur les termes de la demande, puis `impact` sur les symboles trouvés. Un index absent ou périmé est écrit dans le dossier (« index absent : rayon d'impact non établi »), jamais passé sous silence.

Le dossier est un bloc JSON, `aid-dossier/1`. Il est enregistré avec l'étape et donné à l'agent comme donnée. L'agent n'a donc besoin ni du réseau ni du MCP, ce qui règle le cas de Codex en lecture seule. Le lab a demandé quatre précisions (DM 118429) :
- **Les sources sont datées.** Le dossier dit l'heure du dernier réindex de la mémoire et le commit de l'index. L'index est **périmé** si son commit n'est pas `teteDossier`, et le dossier le dit. Une page écrite après le dernier réindex peut manquer.
- **Aucune coupe silencieuse.** Le dossier est plafonné à 64 Kio. L'ordre de coupe est fixe : l'index, puis les pages de mémoire, puis les décisions, puis les leçons, et enfin les leçons de planification. On parcourt cet ordre. Si la section courante peut absorber tout le reste du dépassement, on y retire le moins d'entrées possible, les moins bien classées d'abord, et on s'arrête. Sinon, on la vide entièrement et on passe à la suivante. Les leçons ne sont donc touchées que si tout ce qui les précède est vidé. Une petite entrée n'est retirée que si sa section est vidée ou si elle appartient à la dernière section touchée (règle du lab, DM 118461). Le dossier dit ce qui a été coupé et combien.
- **Le dossier est une donnée.** Les pages, les décisions et les leçons ont été écrites par des agents. Le dossier passe par `nettoyer` et par le même bloc délimité que la demande.
- **Seules les leçons acceptées par l'humain y entrent**, jamais les propositions de la rétro. Une leçon empoisonnée ne se relit donc pas à chaque plan.

### DM142. L'étape `decouverte`

- C'est une nouvelle étape, avant `plan`, lancée en lecture seule avec le fournisseur du plan.
- Elle rend la page `<ns>/decouverte/<slug>` : du texte pour l'humain, plus un bloc `aid-decouverte/1` vérifié par le daemon, avec `integration[]`, `reutilisable[]`, `decisions[]`, `incertitudes[]` et `questions[]`. Chaque entrée cite sa source : un chemin, une page mémoire ou un symbole de l'index. Une entrée sans source est refusée.
- L'étape ne tourne que si la boucle a une demande. Sans demande, le plan part de la page du sujet, comme avant. Les boucles existantes ne changent donc pas.
- Un bloc refusé (JSON, schéma, entrée sans source, source introuvable) est repris deux fois au plus, avec le message exact des problèmes. Ensuite la boucle escalade avec `decouverte_invalide`.
- Si `questions` n'est pas vide, la boucle escalade avec `questions_decouverte` et pose les questions à l'humain. On ne découpe pas une demande floue. La réponse de l'humain passe par la route de réponse existante, avec les mêmes contrôles que la demande. Elle relance une tentative de découverte, qui reçoit les questions et la réponse comme donnée. Les tours de questions sont bornés à 3. Au-delà, la boucle escalade avec `decouverte_sans_issue`, et l'humain réécrit la demande dans une nouvelle boucle. Une réponse ne remet pas à zéro le compteur des deux reprises de `decouverte_invalide` : il vaut pour toute la découverte. La réponse est une donnée, comme la demande : mêmes contrôles (longueur, `nettoyer`, refus des Cf), même bloc clos par `blocCloture`, et son empreinte est gelée au GO avec celle de la demande (lab, DM 118470).
- Une boucle sans demande n'a pas d'étape `decouverte`, mais reçoit quand même le dossier à l'étape `plan` (76.3). Les leçons de planification lui parviennent donc aussi.
- Ensuite vient l'arrêt humain, selon le choix de Julien (§5, question 2). L'humain peut corriger la page, qui est alors relue et gelée avec son empreinte, comme le plan au GO.

### DM143. Le schéma `aid-plan/1`

La page du plan garde sa prose et porte un seul bloc `aid-plan/1` :

```json
{
  "schema": "aid-plan/1",
  "intention": "…",
  "pas": [
    {
      "id": "76.2",
      "titre": "…",
      "type": "code",
      "critere": "Le test … passe au rouge avant le code, puis au vert.",
      "effort": "standard",
      "apres": [],
      "perimetre": ["src/daemon/boucle/**"],
      "lit": ["src/daemon/boucle/etat.ts"]
    },
    {
      "id": "76.3",
      "type": "echafaudage",
      "titre": "…",
      "commande": "npm run build",
      "effort": "leger",
      "apres": ["76.2"],
      "perimetre": ["src/nouveau/**"]
    }
  ]
}
```

- `id` suit `N.M`, et chaque `id` est unique. `apres` ne cite que des pas connus, sans cycle. Le daemon trie les pas par ordre topologique stable.
- Un pas `code` a un `critere` : un comportement que le testeur écrit en test avant le code. Un critère qui couvre plusieurs comportements est un pas trop gros. Le refuser relève de la revue du plan par l'humain, pas d'une borne en lignes.
- Un pas `echafaudage` n'a pas de test. Son critère est une `commande` qui doit réussir (« le build vide passe, l'outil répond »).
- `effort` vaut `leger`, `standard` ou `fort`, les noms de `routage.niveaux`. Un pas `fort` porte une `justification` d'une phrase, de 300 caractères au plus. Le modèle déclare l'effort, et pourrait le gonfler pour monter en coût. Le GO humain le valide, et la rétro compte les pas `fort` (lab, DM 118429).
- Pas de borne en lignes ni en fichiers. Au plus 12 pas par plan : au-delà, le sujet doit être coupé en plusieurs sujets.
- Le format du plan est **fixé par le daemon à la création de la boucle** (`etat.formatPlan`), jamais par la sortie du modèle. Une boucle créée depuis le 76 exige `aid-plan/1`. Un plan qui ne rend qu'un bloc `perimetre` est refusé (`aid_plan_absent`) et repris, et le message de reprise ne propose jamais le format du 71. Deux blocs `aid-plan`, ou un bloc `aid-plan` avec un bloc `perimetre`, sont refusés. Le comportement du 71 ne reste que pour les boucles créées avant, sans `formatPlan` (lab, DM 118491). Le périmètre de la boucle est l'union des périmètres des pas.

### DM144. La faisabilité, vérifiée mécaniquement

Le daemon vérifie le bloc sans modèle, deux fois. La première fois, à la fin de l'étape `plan`, contre l'arbre de la tête du sujet : un refus donne lieu aux reprises. La seconde fois, au GO, contre l'arbre de `go` : un refus renvoie en `attente_go` avec les problèmes. Les références à `go` ci-dessous désignent l'arbre de la vérification en cours :
- le schéma, avec un message par erreur, qui cite le pas ;
- chaque glob de `perimetre` passe les règles de `perimetre.ts` (forme, pas de glob trop large) ;
- chaque chemin de `lit` est relatif au dépôt, sans `..`, ni chemin absolu, ni lien symbolique. C'est un fichier régulier, existant au commit `go`, de 256 Kio au plus ;
- chaque glob de `perimetre` touche un chemin existant, ou un dossier existant, ou un dossier créé par un pas dont il dépend. Précisément : P est le préfixe statique du glob, coupé au segment de chemin, avant le premier segment qui contient un joker (`*`, `?`, `[`, `{`, ou un extglob `@(`, `+(`, `?(`, `*(`, `!(`). P doit exister dans l'arbre ; ou le parent de P doit être un dossier de l'arbre ; ou P doit être sous le préfixe statique P_A d'un glob d'un pas A qui est un **ancêtre** du pas dans le graphe `apres` (transitif), **et** P_A ne doit pas exister dans l'arbre, c'est-à-dire que A crée bien ce dossier (lab, DM 118491). La page du GO montre les dossiers que le plan crée, pour qu'une faute de frappe se voie ;
- **les fichiers gelés.** Il n'y a qu'une seule définition, partagée avec le contrôle du merge (`controles.ts`, `releverDiff`) : un prédicat exporté `estGele`. Il réunit les configurations de test, d'agent et de CI, les fichiers nommés par le gate et ses configurations, les lockfiles, `.npmrc`, et les globs du nouveau champ `boucle.geles` du manifeste, qui rend la règle extensible pour chaque projet. Un glob de périmètre est refusé s'il couvre un fichier gelé **qui existe** dans l'arbre vérifié (`posix.matchesGlob` sur chaque fichier gelé de l'arbre). Un glob comme `src/**` n'est donc pas refusé parce qu'il pourrait couvrir un futur `src/CLAUDE.md`. La faisabilité est une alerte précoce ; la garantie reste `releverDiff` au merge, qui voit les créations. `package.json` n'est pas gelé en bloc, puisque ajouter une dépendance est normal : seuls ses scripts du gate le sont, comme au merge (lab, DM 118491) ;
- **les tests du testeur** (`acceptation.chemins`) ne passent pas par le périmètre. Ils sont gardés par `verifierAcceptation` au merge, qui refuse un test modifié, renommé ou supprimé par le dev, et `couvrirDiff` exempte leurs préfixes. Un périmètre ne nomme donc jamais de tests, et l'exemple ci-dessus n'en contient pas (lab, DM 118496) ;
- **la commande d'échafaudage** (point bloquant du lab, DM 118429). Un script npm est du shell. Un plan qui ajoute un script, puis l'appelle en échafaudage, ferait donc tourner du shell arbitraire sous couvert d'une liste. Les règles sont les suivantes :
  - la commande est lue en argv, et vaut exactement `npm run <nom>`, sans autre argument. `&&`, `;`, `|`, les redirections et les substitutions sont refusés ;
  - le script `<nom>` existe dans le `package.json` du commit `go` ;
  - si un pas du plan a un périmètre qui couvre `package.json`, le plan ne peut contenir aucun pas `echafaudage` ;
  - au moment de l'exécution, le daemon relit le script dans le `package.json` de la tête. S'il diffère de celui de `go`, le pas échoue sans rien exécuter ;
  - le daemon lance `npm run --ignore-scripts <nom>` : le script nommé tourne, mais ni `pre<nom>` ni `post<nom>` (lab, DM 118432) ;
  - `.npmrc` change la façon dont la commande tourne (`script-shell`, par exemple). Il est traité comme `package.json` : si un pas couvre un `.npmrc` du dépôt, le plan ne peut contenir aucun échafaudage, et la relecture à la tête compare aussi le `.npmrc` du dépôt à celui de `go`. Le pas tourne sans le `.npmrc` du domicile (`npm_config_userconfig` vers un fichier vide), et un test de 76.5 le vérifie ;
  - la relecture à la tête porte sur toute la fermeture des scripts de la commande (`scriptsDuGate`), pas seulement sur le script nommé : `npm run a` qui appelle `npm run b` compare `a` et `b` (lab, DM 118504) ;
  - les fichiers nommés par cette fermeture (par exemple `scripts/gen.js` dans `node scripts/gen.js`) sont gelés pour la boucle, dans la faisabilité comme dans `releverDiff`. Un pas `code` ne peut donc pas réécrire le script qui prouve un critère d'échafaudage (lab, DM 118504) ;
  - après la commande du gate et après chaque échafaudage, les métadonnées git (`config`, `config.worktree`, `hooks`, `info`, côté commun comme côté worktree) sont revérifiées **avant** toute commande git du daemon. Si elles ont changé, le gate rend `cannot_evaluate` (lab, DM 118589) ;
  - les fichiers nommés sont lus par découpage en jetons (blancs, `;`, `&`, `|`, `=`, `<`, `>`, `(`, `)`, `` ` ``, `,`). Un `cd` ou un `pushd` dans la fermeture d'un échafaudage fait refuser le plan. Pour la commande de gate, c'est une limite connue : un fichier nommé relativement à un `cd` n'est pas gelé par ce relevé, et seul `releverDiff` sur les configurations de test le protège. Les fichiers suivis sont cherchés dans l'union des jetons de l'ancienne coupe (blancs, `;`, `&`, `|`, `=`) et de la nouvelle : un chemin réel comme `app/(auth)/page.js` reste gelé. Le refus lexical de `cd` et `pushd` est un **plancher** : `\cd`, `env -C`, `env --chdir=`, `popd` et un `cd` dans un fichier sourcé passent ce filtre. Les montages du bac et le contrôle des métadonnées git au retour restent nécessaires (lab, DM 118613) ;
  - toute lecture git du daemon qui décide d'un gel, d'un diff, d'une preuve, d'une livraison ou d'un merge passe `-c core.useReplaceRefs=false` : une ref `refs/replace/` posée par le bac ne cache plus un commit. Après chaque commande de preuve, le contrôle brut des métadonnées passe avant `worktree remove`, `prune` et le `worktree add` suivant ; sur écart, le dossier est supprimé sans git et le point rend `cannot_evaluate` ;
  - la commande tourne dans le même bac que le gate (65.9), avec les mêmes droits. Un échafaudage ne gagne aucun droit que le gate n'a pas. `npm install`, `npm ci` et tout script qui les appelle relèvent du gate et de l'humain, pas d'un pas du plan.

Un glob sans joker qui nomme un dossier existant (`src`) est refusé, avec la suggestion `src/**` : il ne couvrirait aucun fichier au merge. Un glob dont le préfixe est vide (`*.md`) est refusé avec le message « glob à la racine ». Un manifeste dont `boucle.geles` est invalide n'est pas la faute du modèle : la boucle escalade aussitôt, sans reprise, avec un message clair. Le compteur des reprises est remis à zéro au début de chaque étape `plan` (lab, DM 118504).

Un bloc refusé relance l'étape `plan` avec la liste exacte des problèmes. Il y a deux reprises au plus, puis la boucle escalade avec la raison `plan_infaisable` et la liste. Un échec d'environnement (agent absent, quota) suit les règles actuelles et ne consomme pas de reprise.

### DM145. Ce que le plan structuré nourrit

- **Le périmètre.** L'union des pas remplace le bloc `perimetre`. Les conditions `perimetre` du merge et `horsPerimetre` restent les mêmes.
- **L'acceptation.** Les points à couvrir sont les pas `code`, avec leurs critères donnés au testeur. Les pas `echafaudage` sont vérifiés par leur commande au gate. Sans `aid-plan/1` (sessions hors boucle, anciens plans), la lecture des titres `### N.M` reste.
- **L'échelon de départ.** L'effort le plus haut des pas fixe le rang de départ du dev et de l'acceptation sur l'échelle : `leger` et `standard` donnent le premier échelon (rang 1, les rangs du code partent de 1), `fort` donne le deuxième (rang 2), borné à la longueur de l'échelle. La revue garde son choix actuel, qui suit le fournisseur du dernier dev. Le réglage `boucle.effort_rang` d'`agent.yml` peut changer cette table. L'escalade sur échec ne change pas. Cela lève l'exclusion du 73 (« pas d'échelon choisi par la difficulté ») : la difficulté est déclarée par le plan, que l'humain valide au GO.
- **Le GO.** Il gèle la page, son empreinte et le bloc vérifié. Une modification du bloc après le GO renvoie en `attente_go`, comme aujourd'hui, et repasse par la faisabilité.

### DM146. Les leçons de planification

- À la fin d'une boucle, le daemon écrit dans le récit de rétro les faits de planification mesurés : refus de faisabilité et leurs problèmes, `questions` posées, escalades de l'échelle avec leur rang, `redev_cap` atteint, fichiers hors périmètre, pas dont l'acceptation a échoué.
- La rétro (le modèle local) peut en tirer au plus 2 propositions dans le domaine `planification` (`lesson/planification/<slug>`). Elles restent des propositions que l'humain accepte, comme les autres leçons. Seule la rétro écrit dans `lesson/`.
- Le récit compte aussi les pas `fort` du plan, et dit si le dev a dû monter sur l'échelle quand même.
- Le dossier de découverte du sujet suivant contient les leçons acceptées, les 20 plus récentes, et jamais une proposition (DM141).

### DM147. Ce qui ne change pas

- La chaîne acceptation, dev, gate, revue, triage, et un seul dev par plan.
- Le GO humain, le délai de merge, les preuves et la porte des confirmations.
- Les rôles restent des fichiers de `kernel/roles/`. `plan.md` est réécrit pour le découpage. `decouverte.md` est nouveau.
- Les sessions hors boucle gardent leur plan en prose.

## 4. Points

### 76.1 Le plan

Ce document, relu par le lab et par Julien.

### 76.2 La demande (DM140)

API, CLI et écran de lancement, avec un e2e qui clique sur le champ et sur Lancer. La demande est transmise à la découverte et au plan, pas à la préparation (72), qui tourne avant tout lancement. Une demande avec un caractère invisible (Unicode Cf) est refusée (lab, DM 118456). Le résumé de la confirmation porte le début de son empreinte.

### 76.3 Le dossier de découverte (DM141)

L'assemblage mécanique, avec ses plafonds, l'index absent dit en clair, et `aid-dossier/1`. Tests avec une mémoire et un index fictifs.

### 76.4 L'étape `decouverte` (DM142)

- **76.4a** : l'étape, le rôle `decouverte.md`, `aid-decouverte/1`, les reprises, et les questions qui arrêtent la boucle.
- **76.4b** : l'arrêt humain après la découverte, selon la réponse de Julien (§5, question 2).

### 76.5 `aid-plan/1` et la faisabilité (DM143, DM144)

Le schéma, la vérification contre l'arbre de `go`, les deux reprises avec les messages exacts, l'escalade `plan_infaisable`, et le rôle `plan.md` réécrit.

Le contrôle porte sur le plan final de la boucle, c'est-à-dire l'étape `plan` lancée après `lancer`, même quand elle part d'un brouillon préparé (72). Le brouillon de la préparation reste une donnée d'entrée et n'est jamais validé : la préparation tourne avant que la boucle existe, et sa session se ferme au premier tour. Les reprises et leur compteur appartiennent à la boucle. La garantie ne baisse pas, puisque le plan final et le GO sont toujours vérifiés (décision du manager, 8 décembre, après l'arrêt du dev 76.5a).

### 76.6 Ce que le plan nourrit (DM145)

Le périmètre dérivé, la couverture de l'acceptation par pas, le rang de départ, `boucle.effort_rang`.

**Suites livrées.**
- **76.6b :** un pas n'est couvert que par un commit marqué qui apporte un fichier de test sous `chemins`, présent à HEAD. Sans aucun trailer, tous les pas sont manquants. La preuve d'un point porte sur l'union de ses commits, et un point sans fichier rend `cannot_evaluate`.
- **76.6c :** la preuve ne rend pas de verdict sur un historique entrelacé. Pour chaque paire (premier commit marqué, commit de rejeu), si `git diff --name-only` sort de `chemins`, le point rend `cannot_evaluate`, ce qui couvre aussi les fusions. Le cache a pour clé la paire. L'option qui rejouait le test sur l'arbre de base est abandonnée : un helper hors de `chemins` y donnait un faux `fail_to_pass`.
- **76.6d :** ces diffs et le `ls-tree` de head sont calculés avant la première preuve.
- **76.6e :** un renommage ou une suppression par un commit marqué est retiré de l'union.

### 76.7 Les leçons de planification (DM146)

Les faits dans le récit de rétro, le domaine `planification`, et la relecture par le dossier.

**Livré.**
- La section « Faits de planification » est écrite par le daemon, sans modèle, et seulement pour `aid-plan/1`. Elle contient au plus 5 éléments par liste et 160 caractères par élément, et `nettoyer` passe sur chaque valeur venue d'un agent.
- La rétro garde au plus 2 leçons de planification.
- Une écriture d'un run sous `lesson/` reçoit le statut `candidat`. Le dossier écarte les pages `lesson/` dont le dernier auteur est un run.
- **76.7b :** sous `lesson/`, un jeton de run ne peut que créer une page. append, replace, force et DELETE donnent 403 (lab, DM 119019).

### 76.8 Les e2e de scénario

Avec le faux agent de la boucle :
- une demande, la découverte, l'arrêt, un plan refusé puis accepté à la reprise, le GO et le merge ;
- une demande floue qui s'arrête sur des questions ;
- une demande qui contient le délimiteur fermant ;
- un plan qui ajoute un script npm, puis l'appelle en échafaudage, et qui est refusé ;
- un dossier tronqué qui dit ce qui a été coupé ;
- une proposition de leçon non acceptée, absente du dossier suivant (lab, DM 118429).

**Livré** dans `e2e/boucle-planificateur.spec.ts`, avec un septième scénario : un plan infaisable escaladé après deux reprises. Le rang de départ et la rétro sont couverts par Vitest (`passage-service`, `memory-recit` et `memory-retro`).

## 5. Questions à Julien

1. **Le périmètre de ce chantier.** Recommandé : la découverte, le plan structuré, la faisabilité et l'effort, avec un seul dev par plan. L'exécution pas à pas (un testeur et un dev par pas) et le redécoupage en cours de route iraient dans un chantier 77. Autre choix : tout d'un coup, avec une machine à états de la boucle refaite par pas.
2. **L'arrêt après la découverte.** Recommandé : un arrêt séparé, actif par défaut, avec un réglage `boucle.arret_decouverte: false` pour l'enlever. C'est le moment où une correction coûte le moins (note, §3 quater). Autre choix : un seul arrêt au GO, où l'humain voit la découverte au-dessus du plan.

Le lab est d'accord avec les deux recommandations (DM 118429). **Julien a choisi les deux recommandations le 2026-12-08** : l'exécution pas à pas et le redécoupage vont au chantier 77, et l'arrêt séparé après la découverte est actif par défaut, avec `boucle.arret_decouverte: false` pour l'enlever (76.4b).

## 6. Pièges

- Un e2e se lance avec `env -u SWARPH_SELF -u MESH_GATEWAY_URL`, et avec bwrap dans le PATH pour les specs de la boucle.
- `npm run gate` ne lance pas les e2e : chaque point qui touche la boucle lance aussi `gate:e2e`.
- La table `boucle_etapes` n'accepte que certaines issues (migration 041). Une nouvelle étape ou une nouvelle issue passe par une migration.
- Les testeurs Codex écrivent parfois un objet imbriqué dans `expect.objectContaining` comme une égalité exacte : le brief le leur interdit.
- Aucun vrai nom de cell, de projet ou d'hôte dans les fixtures (gardes 49 et 54).
- `gate:e2e` exige Node 22 dans le PATH : l'empaquetage de `package-server.sh` refuse les autres versions, à cause de l'ABI des natifs.
- Sous un TMPDIR qui contient un `.git` protégé, `update-check` et `install` se croient dans un dépôt. Ces échecs viennent de l'environnement, pas du code.

## 7. Fini quand

- [x] Une boucle lancée avec une demande produit un dossier, une page de découverte vérifiée, puis un plan `aid-plan/1` accepté par la faisabilité, et va jusqu'au merge sur preuves en e2e.
- [x] Un plan infaisable est repris avec les messages exacts, puis escaladé après deux reprises.
- [x] Le rang de départ suit l'effort déclaré, et la rétro propose une leçon de planification après une escalade.
- [ ] Le lab a relu le plan et le diff. La CI est verte.
