# Chantier 74 : l'échange agent-à-agent dans la boucle

| Champ | Valeur |
|---|---|
| État | **Révision 2, 6 décembre 2026 : la relecture du plan par le lab (DM 117146), trois précisions en §2, DM114 et DM117, et un plafond du texte transmis en DM118. Oui de Julien sur le plan.** Révision 1, 6 décembre 2026 : les contraintes de nommage du lab (DM 117144) reprises en DM114 et DM117. Révision 0, 6 décembre 2026. Sujet de la note d'idéation du 17 novembre (§2, §3 ter, §6.2 et §7.3), choisi par Julien le 6 décembre, après la clôture du 73. Ses réponses sont en §5. Le lab a été prévenu avant le plan (DM 117143). **Le plan est soumis à Julien et au lab avant tout code.** |
| Emplacement final | `docs/chantiers/74-echange-agents.md` sur `main` |
| Base | `main` |
| Organisation | Comme au 73. cell-gestion gère le chantier, et Codex CLI écrit les tests et le code. Chaque point testable passe d'abord par un testeur, puis par un dev distinct. |
| Dépend de | 67 (le testeur), 69 (la boucle), 71 (les preuves) et 73, tous mergés. |
| Validation | Le gate à chaque point, puis des e2e de scénario avec le faux agent de la boucle. Pas de recette manuelle (Julien, 26 novembre). Merge sur le oui de Julien, avec la CI verte. Le lab relit les noms de champs, qui doivent rester compatibles avec l'obligation swarph. |

## 1. Pourquoi

La note du 17 novembre part d'un constat : les agents se parlent en texte libre, ce qui coûte cher et casse facilement. Sa confrontation aux dépôts (§6.2, §7.3) conclut qu'il ne faut pas adopter A2A, qui ajouterait un quatrième format. Le format existe déjà : c'est l'obligation swarph, avec `outcome`, `evidence` et l'enveloppe du proxy (verbe d'un vocabulaire fermé, args, `request_id`, état attendu). Il manque un schéma commun du handoff et de la preuve.

Le relevé du code (6 décembre) montre où en est la boucle.
- **Déjà structuré.** La revue rend un bloc JSON vérifié par le daemon (`src/daemon/boucle/revue.ts`) : tête, verdicts par fichier et par point, findings catégorisés. Le merge porte `aid-preuve/1`, avec les noms du comité #1737 (71).
- **Encore en prose.** La page `dev-handoff` du dev (`kernel/roles/dev.md`) : écarts, tests touchés, ce qui a été laissé de côté. La boucle vérifie seulement qu'elle n'est pas vide (`conducteur.ts`, `artefactPresent`). Le testeur ne rend aucun compte rendu lisible par le daemon, seulement des commits marqués `Acceptation:`.
- **Les consignes envoyées aux agents** (`messages.ts`) mêlent les consignes du rôle, le plan, la tête, les findings et le rapport du gate, en prose. L'agent qui reçoit la main ne voit pas, sous une forme fixe, ce que l'étape d'avant a rendu.
- **Les faits du handoff reposent sur la parole de l'agent.** La tête, le gate et les tests touchés sont déclarés, pas mesurés.

## 2. Cible et hors-périmètre

**Cible.**
- Un schéma `aid-handoff/1`, rendu par le dev et par le testeur et vérifié par le daemon, comme la revue. Un bloc invalide vaut un handoff absent.
- Le daemon remplit lui-même ce qu'il mesure. L'agent n'écrit que ce que lui seul sait.
- Une enveloppe `aid-passage/1`, construite par le daemon à chaque passage de main de la boucle. Elle est enregistrée avec l'étape, exposée par l'API et la CLI, puis donnée à l'agent suivant comme donnée.
- Les noms reprennent ceux de l'obligation swarph quand ils existent. Le **champ** `evidence` d'une enveloppe doit pouvoir servir un jour d'`evidence` d'obligation sans traduction. L'enveloppe elle-même est un objet JSON, et ne le peut pas (lab, DM 117146).

**Hors-périmètre.**
- Toute écriture sur le board ou le mesh. Tout reste local (Julien, §5).
- A2A et JSON-RPC.
- La ligne `Swairm: projet#id` des cartes et `src/shared/swairm-board.ts` (D285).
- Les sessions hors boucle (noyau appliqué par une session) : leur handoff reste en prose. Le bloc n'est exigé que pour un agent lancé par la boucle, comme pour la revue.
- L'affichage des passages dans l'interface web. La CLI suffit pour ce chantier.

## 3. Décisions

### DM114. Pas d'A2A, les noms de l'obligation swarph

- Les issues sont celles de l'obligation et de `boucle_etapes` : `outcome` vaut `pass`, `fail`, `cannot_evaluate` ou `skipped`.
- `outcome` ne prend jamais d'autre valeur que `pass`, `fail`, `cannot_evaluate` et `skipped`. Les nuances (arrêt, délai dépassé, escalade) vont sous `aid`. `delai_depasse` de `boucle_etapes` devient `cannot_evaluate`, avec `aid.issue` égal à `delai_depasse`. `skipped` ne sert que pour une étape facultative, avec sa raison, jamais pour une étape obligatoire (lab, DM 117144).
- La preuve courte est `evidence` : un texte de 4 000 caractères au plus, que le daemon compose à partir de faits mesurés, jamais à partir du texte de l'agent. Il garde les jetons exacts que lisent le juge et le robot de fusion du lab : `built-head=<40 hex>` pour une étape qui construit (dev, acceptation), `validated-head=<40 hex>` pour une étape qui valide (gate, revue).
- Les noms `outcome`, `evidence`, `evidence_json`, `request_id`, `verb`, `args` et `expect_*` ne sont jamais employés dans un autre sens que celui du proxy. L'enveloppe d'A-I-D n'est pas une requête du proxy, dont le haut niveau a exactement les clés `request_id`, `verb` et `args`. Elle n'emploie donc ni `verb`, ni `args`, ni `request_id`. Son identifiant est `id` et son action est `action`.
- Les actions de la boucle ont leur propre espace, `aid.*`, pour ne jamais ressembler à un verbe du proxy (`board.*`, `mesh.*`, `memory.*`…).
- L'identifiant `id` est un UUID canonique en minuscules. Une requête du proxy pourra ainsi un jour le reprendre comme `request_id`.
- Un nom qui existe dans swarph garde son sens swarph. Un nom nouveau (`tache`, `etape`, `tentative`, `tete`, `artefacts`) peut vivre au haut niveau d'`aid-passage/1`. Le contenu propre à une étape (le handoff, les verdicts, la raison d'une escalade) va sous `aid` (lab, DM 117146). Aucun champ d'`aid-preuve/1` n'est renommé. Un changement de forme passerait par `aid-preuve/2`.
- Aucun secret ni aucune longue chaîne aléatoire dans un texte libre : le gateway masque les chaînes à haute entropie.
- La projection d'une enveloppe vers `evidence_json` (un objet `{critère: texte}`) n'est pas faite ici, puisque rien n'est écrit sur le board.

### DM115. Le schéma `aid-handoff/1`

Le dev et le testeur rendent, dans leur page de handoff, un seul bloc balisé `json`. Il ne contient que ce que l'agent est seul à savoir :

```json
{
  "schema": "aid-handoff/1",
  "outcome": "pass",
  "ecarts": [{ "point": "74.3", "description": "…", "justification": "…" }],
  "laisse_de_cote": ["…"],
  "arret": { "categorie": "test_faux", "question": "…" },
  "raisonnement": "…"
}
```

Les règles :
- `outcome` vaut `pass` si l'agent pense avoir livré. Il vaut `fail` s'il s'arrête, et `arret` est alors exigé.
- Les catégories d'`arret` forment un vocabulaire fermé : `test_faux`, `conception`, `perimetre`, `environnement`.
- `raisonnement` est libre et facultatif.
- Une clé inconnue, un type faux ou une catégorie inconnue rendent le bloc invalide. Une taille au-delà de 256 Kio ou une clé interdite (`__proto__`, `constructor`, `prototype`) aussi, comme dans `revue.ts`.
- Un bloc absent ou invalide vaut un artefact absent. La boucle suit alors son chemin actuel de l'artefact manquant.

Le testeur rend le même schéma dans une page `acceptation-handoff`. Il y ajoute `points`, une liste d'objets `{ "point": "74.3", "etat": "couvert" | "non_testable", "raison"?: "…" }`, où la raison est exigée pour `non_testable`. Le dev peut ainsi s'arrêter sur un test jugé faux, avec une catégorie que le triage sait router.

### DM116. Ce que le daemon remplit

À la fin d'une étape dev ou acceptation, le daemon ajoute au handoff validé les faits qu'il mesure lui-même :
- la tête exacte (`git rev-parse HEAD` du worktree) ;
- les fichiers touchés (`git diff --name-status --no-renames` depuis la tête de départ) ;
- pour le dev, le code de sortie et le nombre de tests du gate quand il a tourné ;
- les commits marqués `Acceptation:` du testeur ;
- la durée de l'étape, sur l'horloge monotone ;
- l'agent : fournisseur, modèle et échelon.

Le daemon ne lit jamais ces faits dans le bloc de l'agent. Si l'agent en écrit un, le bloc est invalide (clé inconnue).

### DM117. L'enveloppe `aid-passage/1`

À chaque fin d'étape (plan, acceptation, dev, gate, revue, triage, merge, escalade), le daemon construit une enveloppe et l'enregistre dans les données de l'étape :

```json
{
  "schema": "aid-passage/1",
  "id": "<uuid canonique en minuscules>",
  "action": "aid.dev.livrer",
  "tache": "<namespace>/<slug>",
  "etape": "dev",
  "tentative": 2,
  "outcome": "pass",
  "tete": "<40 caractères>",
  "evidence": "built-head=<40 caractères> gate=0 tests=5799 fichiers=3",
  "artefacts": [{ "type": "page", "ref": "aid/dev-handoff/<slug>", "revision": 4 }],
  "aid": { "handoff": { "…": "…" } }
}
```

Les règles :
- Les actions forment un vocabulaire fermé : `aid.plan.rendre`, `aid.acceptation.livrer`, `aid.acceptation.arreter`, `aid.dev.livrer`, `aid.dev.arreter`, `aid.gate.rendre`, `aid.revue.rendre`, `aid.triage.router`, `aid.merge.fusionner` et `aid.boucle.escalader`.
- Une action inconnue ou une clé inconnue est refusé à la construction, et c'est une erreur du daemon, testée.
- **L'`outcome` de l'enveloppe vient du daemon, jamais de la seule parole de l'agent** (lab, DM 117146) :
  - gate : `pass` si le code de sortie vaut 0, sinon `fail` ;
  - revue : le verdict vérifié par `revue.ts` (`pass` si tous les verdicts sont `pass` et `findings` est vide, sinon `fail`). Une revue invalide donne `cannot_evaluate` ;
  - triage : `pass` quand il route, avec la route sous `aid` ;
  - merge : `pass` si le merge a eu lieu, sinon `fail` ;
  - escalade : toujours `cannot_evaluate`, avec la raison dans `aid.issue` ;
  - plan : `pass` si la page est enregistrée, sinon `cannot_evaluate` ;
  - dev et acceptation : l'`outcome` du handoff, seulement si les faits du daemon le confirment. Il faut un bloc valide et une tête qui a avancé depuis la tête de départ. Pour le testeur, il faut aussi les commits `Acceptation:` présents. Sinon, `cannot_evaluate`. Un `fail` déclaré avec un `arret` reste `fail`.
- **`skipped` n'est jamais produit par la boucle.** Aucune étape de la boucle n'est facultative au sens du board. Une phase absente des réglages n'a simplement pas d'enveloppe.
- Les types d'artefacts forment aussi un vocabulaire fermé : `page`, `commit`, `diff` (entre deux têtes), `rapport_gate` et `preuve`.

### DM121. Où vit l'enveloppe d'une escalade

Une escalade n'est pas une étape : la contrainte CHECK de la migration 041 refuse le type `escalade` dans `boucle_etapes`. Aucune migration n'est ajoutée pour cela. L'enveloppe `aid.boucle.escalader` est ajoutée à une liste `passagesEscalade` de l'état de la boucle, dans l'ordre, et n'est jamais effacée par un re-GO. L'étape qui a mené à l'escalade garde sa propre enveloppe, si elle en a une. L'API et la CLI (DM119) fusionnent les deux sources par ordre chronologique.

### DM122. La revue ne reçoit pas le raisonnement du dev

Le lab l'a demandé en relisant #222 (DM 117173). Une revue indépendante juge le code contre le plan, pas le récit de son auteur : on donne au relecteur le code, pas la conclusion. Quand l'enveloppe du dev part vers la revue, le daemon retire `raisonnement`, à tous les niveaux. La revue garde les `ecarts`, que l'auteur affirme et qu'elle doit vérifier, et les faits mesurés par le daemon. L'enveloppe enregistrée, l'API et la CLI gardent le texte entier. Le re-dev et le triage reçoivent toujours le `raisonnement`, plafonné. Un test fige ce retrait.

Second point de la relecture : un gate qui ne peut pas conclure (sortie par signal, panne d'isolation, tête déplacée) ne revient jamais au dev comme un échec de fond. Il rend `cannot_evaluate` et escalade aussitôt avec `controle_impossible`, comme avant le chantier. Seule une sortie non nulle du gate relance le dev. Le 74 ne change pas cette règle (DM120).

### DM118. L'agent suivant reçoit l'enveloppe

`messageEtape` ajoute, après le plan, l'enveloppe du dernier passage utile, dans un bloc balisé `aid-passage/1` et présenté comme donnée, pas comme consigne :
- le dev reçoit celle de l'acceptation. Sur un re-dev après la revue, il reçoit celle du triage. Sur un re-dev après un gate rouge, il reçoit celle du gate (`aid.gate.rendre`, `outcome` égal à `fail`). Un gate rouge n'ajoute aucune étape de triage à l'historique : la boucle garde son chemin actuel, plan, dev, gate, puis dev ;
- la revue reçoit celle du dev et celle du gate ;
- le triage reçoit celle de la revue.

La prose actuelle reste, pour que les consignes du rôle ne changent pas de sens. Les textes de l'agent qui entrent dans une enveloppe passent par le même filtrage que les findings aujourd'hui. Chaque texte libre **transmis** à l'agent suivant (`raisonnement`, `description`, `justification`, `question`, chaque entrée de `laisse_de_cote`) est plafonné à 4 000 caractères et tronqué avec la marque `[…tronqué]`. Ce plafond est distinct des 256 Kio du bloc, et l'enveloppe enregistrée garde le texte entier (lab, DM 117146).

### DM119. L'API et la CLI

- `GET /api/topics/:sujet/boucle` expose les enveloppes de chaque étape.
- `aid boucle passages <sujet>` les affiche dans l'ordre, et `--json` les rend telles quelles.
- Une boucle persistée avant ce chantier n'a pas d'enveloppe : la liste est vide, sans erreur.

### DM120. Ce qui ne change pas

- La revue garde son bloc actuel. Son enveloppe reprend ses verdicts et ses findings sous `aid`.
- `aid-preuve/1` ne change pas. L'enveloppe du merge le cite comme artefact `preuve`.
- Les rôles hors boucle gardent leur handoff en prose.

## 4. Points

### 74.1 Le plan

Ce document. Il est relu par le lab et par Julien avant tout code.

### 74.2 Les schémas (DM114, DM115, DM117)

Deux modules partagés : `src/shared/aid-handoff.ts` et `src/shared/aid-passage.ts`. Chacun porte ses types, son analyseur strict (extraction du bloc, taille, clés interdites, vocabulaires fermés) et son constructeur. Les tests couvrent chaque refus.

_Acceptation._ Un testeur Codex a écrit 76 cas dans `test/shared/aid-handoff.test.ts` et `aid-passage.test.ts`. Ils fixent `lireHandoff(page)`, `construirePassage(donnees)` et `lirePassage(texte)`, qui rendent `{ ok: true, … } | { ok: false, raison }`. Chaque refus de DM115 et DM117 a son cas : clés de fait réservées au daemon, frontière de 256 Kio, clés interdites à chaque niveau, les dix actions `aid.*`, UUID canonique, `evidence` à 4 000 et 4 001 caractères, jetons `built-head=` et `validated-head=`. Les tests sont rouges à l'import sur la base.

_Révision._ Le code (`src/shared/aid-handoff.ts`, `aid-passage.ts`) a été écrit par un dev Codex sans toucher aux tests. Les 76 cas passent.

### 74.3 Le handoff du dev et du testeur dans la boucle (DM115, DM116)

- `artefactPresent` exige un bloc valide pour le dev et pour le testeur lancés par la boucle.
- Le daemon complète le handoff avec ses faits mesurés et l'enregistre dans l'étape.
- Un `arret` du dev passe au triage avec sa catégorie.
- `kernel/roles/dev.md` et `acceptation.md` décrivent le bloc. Le texte vaut seulement dans la boucle, comme pour `review.md`.

_Acceptation._ Un testeur Codex a écrit 14 cas dans `test/boucle/handoff-service.test.ts`, plus un témoin hors boucle (`handoff-hors-boucle.test.ts`). Il a aligné les fixtures qui écrivaient un handoff en prose dans la boucle : 34 lignes existantes dans 16 fichiers de test, dont le faux agent de scénario. Le contrat :
- un bloc invalide, une page en prose ou un fait réservé au daemon suivent le chemin actuel de l'artefact absent : une relance dans la session, puis `cannot_evaluate` et une escalade `ambiguity` ;
- l'étape porte `handoff: { agent, daemon }`. `daemon` contient `tete`, `fichiers`, `dureeMs` et `agent` (genre, modèle, échelon). Il y ajoute `gate` (`codeSortie`, `tests`) pour le dev, et `commitsAcceptation` pour le testeur ;
- `issue` suit la règle de DM117 ;
- un arrêt `test_faux` ou `conception` passe au triage, qui l'inscrit et le route vers l'humain, comme une catégorie de finding de conception.

_Révision._ Le dev a été relu et commité (416975e). Le gate a donné 5 889 réussites. Le seul échec, `relecture-service` (« réglages git neutralisés »), était un délai : il se reproduit sur main sous la même charge, autour de 6 s. Les e2e ont donné 208/208.

### 74.4 L'enveloppe à chaque passage (DM117, DM118)

Le daemon construit et enregistre l'enveloppe de chaque étape. `messageEtape` la transmet à l'agent suivant.

_Acceptation._ Un testeur Codex a écrit 18 cas dans `test/boucle/passage-service.test.ts`, sans toucher aucun test existant.
- L'enveloppe est dans le champ `passage` des données de l'étape. Le handoff y figure sous `aid.handoff`.
- La boucle verte suit cet ordre : `aid.plan.rendre`, `aid.acceptation.livrer`, `aid.dev.livrer`, `aid.gate.rendre`, `aid.revue.rendre`, `aid.triage.router`, `aid.merge.fusionner`. Le triage qui suit la revue a son enveloppe, comme le veut DM117.
- Chaque règle d'`outcome` a son cas. La preuve courte est composée par le daemon, sans le texte de l'agent.
- Le dev et la revue reçoivent l'enveloppe de l'étape d'avant.
- Le plafond de 4 000 caractères est vérifié sur chaque texte libre transmis.
- Une boucle ancienne se relit sans enveloppe.

_Révision._ Le dev s'est arrêté deux fois sur une contradiction, tranchée par DM121 puis DM118. Un testeur a aligné les tests à chaque fois. Les 24 cas des tests de passage et de service passent. Le texte libre transmis est plafonné et balisé comme donnée, mais pas filtré : comme pour les remarques de la revue, il passe tel quel à l'agent suivant.

_Correction._ DM122 : la revue ne reçoit plus le `raisonnement` du dev. Un testeur ajoute le cas, puis un dev retire le champ.

_Révision._ Deux cas DM122 et une ligne alignée dans le test 74.4. Le retrait se fait dans `textePassage` (`messages.ts`), pour la seule revue et la seule enveloppe du dev. Le fichier donne 21 réussites, et le gate du dev 5 916 réussites sans autre échec que les deux connus de son bac.

### 74.5 L'API, la CLI et les e2e (DM119)

L'API et `aid boucle passages`. Un e2e mène une boucle complète avec le faux agent : plan, acceptation, dev, gate, revue et merge. Il vérifie la suite des actions et que chaque agent a reçu l'enveloppe de l'étape d'avant. Un second e2e mène un handoff invalide, qui doit suivre le chemin de l'artefact absent.

_Acceptation._ Un testeur Codex a écrit :
- deux tests de l'API (champ `passages`, escalade fusionnée par ordre chronologique, boucle ancienne vide) ;
- cinq cas de la CLI dans `test/boucle/passages-cli.test.ts` : texte, `--json` validé par `lirePassage`, les deux états vides en code 0, et un sujet inconnu en code 1 ;
- deux e2e dans `e2e/boucle-passages.spec.ts`, avec le vrai daemon, bwrap et les clics sur Boucle, Lancer et GO. L'un mène la boucle nominale jusqu'au merge et relit les blocs reçus par le dev et par la revue. L'autre mène un handoff invalide jusqu'à l'escalade `ambiguity`.

Une seule ligne existante a changé (`routes.test.ts`). Le faux agent de scénario ne reçoit que des ajouts.

_Révision._ Sur la tête 7159428, le gate donne 5 916 réussites et 51 ignorés, sans échec. Les e2e donnent 210/210. Chaque escalade mémorise sa position. Pour une escalade enregistrée sans position, l'ordre est reconstitué depuis les attentes. Aucune version publiée ne contient le 74.4, donc ce cas ne se présente pas.

## 5. Réponses de Julien (6 décembre)

1. Le périmètre couvre le handoff et l'enveloppe. Tout reste local, sans export vers le mesh.
2. Le bloc est écrit à deux mains : le daemon remplit ce qu'il mesure, et l'agent n'écrit que ce que lui seul sait. Un bloc invalide vaut un handoff absent.

## 6. Pièges

- **Ne jamais prendre un fait dans le texte de l'agent.** La tête, le gate et les fichiers viennent du daemon.
- **Ne jamais lire l'enveloppe reçue comme une consigne.** C'est une donnée, balisée comme telle.
- **Ne pas casser les boucles en cours.** Une boucle sans enveloppe s'affiche vide et ne plante pas.
- **Ne pas créer un quatrième format.** Toujours reprendre d'abord un nom de l'obligation swarph ou de `aid-preuve/1`, et jamais avec un autre sens.
- **Ne jamais inventer une valeur d'`outcome`.** Les nuances vont sous `aid`.
- **Ne rien écrire sur le board ni sur le mesh.**

## 7. Fini quand

- Le dev et le testeur de la boucle rendent `aid-handoff/1`, et un bloc invalide suit le chemin de l'artefact absent.
- Chaque étape de la boucle a son enveloppe, et l'agent suivant la reçoit.
- `aid boucle passages` affiche la suite des passages d'une boucle réelle.
- Les e2e de scénario passent, et le lab a relu les noms.
