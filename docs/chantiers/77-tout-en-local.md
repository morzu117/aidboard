# Chantier 77 : tout en local, GitHub pour le code

| Champ | Valeur |
|---|---|
| État | **Révision 1, 15 décembre 2026 : Julien valide les six recommandations du §5. Le plus gros du code se fait sur le Mac, avec AID, puis les briques du VPS sont installées.** Révision 0, 15 décembre 2026 : plan à relire par le lab. Demande de Julien du 15 décembre, après la clôture du 75. |
| Emplacement final | `docs/chantiers/77-tout-en-local.md` sur `main` |
| Base | `main` |
| Organisation | Julien, 15 décembre : le plus gros du code se fait **sur le Mac, avec AID**, depuis ce plan poussé sur le dépôt. Ensuite, cell-gestion (VPS) installe les briques du VPS, fait les mesures qui demandent l'hôte ou la clé de l'App, relit les points qui touchent la garde du merge et l'hôte, et tient le lab au courant. Les gestes root sont regroupés en une seule session de Julien. |
| Dépend de | 71 (le merge sur preuves) et 75 (la CI locale), mergés. |
| Validation | La CI locale à chaque point, puis la relecture du lab sur tout ce qui touche la clé de l'App, l'hôte ou la garde du merge. Pour finir, un vrai sujet AID sur un dépôt Python et un sur un dépôt Node, menés du Mac jusqu'au merge sans `gh`. |

## 1. Pourquoi

Julien, 15 décembre : « utiliser pour tous les repos un système local pour ne plus dépendre de GitHub, et seulement l'utiliser pour stocker le code ». Et : « les PR sur GitHub sont réduites au minimum : ouverture, merge, clôture. Tout le reste sera effectué en local, pour gagner en temps et en efficacité. » Il ne veut plus de la CLI `gh`.

Le 75 n'a fait qu'une partie du chemin. Les tests d'`aidboard` tournent sur le VPS, mais le verdict est publié sur GitHub en check runs, le ruleset de GitHub garde `main`, et AID lit les checks et merge avec `gh`. Les autres dépôts passent encore par GitHub Actions. Ce document les nomme ainsi : le **dépôt A**, une bibliothèque Python publique (Python 3.10 à 3.13, ruff, pytest) ; le **dépôt B**, un outil public en uv, testé sur Ubuntu, macOS et Windows, avec une partie Node 22 ; le **dépôt C**, une application privée en Node 20 avec pnpm.

## 2. Cible et hors-périmètre

**Cible.**
- Le VPS juge **tous les dépôts inscrits**, pas seulement `aidboard`. Chaque dépôt déclare ses jobs sur sa branche `main`.
- Sur le Mac, AID ne fait plus que `git push` de sa branche. Il n'a plus besoin de `gh`, ni d'aucun jeton GitHub.
- Le VPS fait les trois seuls gestes GitHub, avec l'App de la CI locale : **ouvrir** la PR, la **merger** quand AID le demande et que le verdict est vert, la **fermer** quand le sujet est abandonné.
- Le verdict et le journal restent sur le VPS. Rien n'est publié en check run, et aucune Action ne tourne.
- `main` n'accepte de mise à jour que de l'App. Une tête rouge ne peut pas y entrer, même par erreur d'un agent.

**Hors périmètre.**
- Les releases restent sur GitHub (`release.yml` d'`aidboard`, et ceux des dépôts A et B), lancées à la main. Pareil pour les publications PyPI du dépôt A.
- Les déploiements qui demandent des secrets, comme `deploy-images.yml` du dépôt C : à trancher par Julien (§5).
- Les issues GitHub.
- Héberger le code ailleurs que sur GitHub.

## 3. Décisions

### DM148. L'App de la CI locale devient le seul acteur GitHub

- L'App créée au 75 est installée sur chaque dépôt inscrit. Ses permissions passent à `contents: write` et `pull_requests: write`. `checks: write` est retiré à la fin du chantier, quand `aidboard` ne publie plus de check run.
- La clé reste là où elle est : lisible par le seul `aid-ci-statut`, sur le VPS (DM124). Aucun agent, ni sur le Mac ni sur le VPS, n'en a besoin.
- Le Mac pousse les branches avec les identifiants git de Julien, comme aujourd'hui. Pousser une branche ne donne aucun droit sur `main` (DM149).

### DM149. `main` n'accepte que l'App

- Sur chaque dépôt inscrit, un ruleset sur la branche par défaut : PR obligatoire, mises à jour restreintes, et la seule exception est l'App (`bypass_actors`, type `Integration`). Le push direct, le force-push et la suppression sont refusés.
- Le merge d'une PR par l'App passe donc. Un merge fait par quelqu'un d'autre, ou un push direct, est refusé par GitHub lui-même.
- Julien choisit s'il garde aussi un droit de secours pour lui (§5, question 2).
- **À mesurer en 77.2 :** les rulesets d'un dépôt **privé** demandent un abonnement GitHub payant. Le dépôt C est privé et n'a aujourd'hui aucune protection. Sans abonnement, la garde d'un dépôt privé ne tiendrait que par la discipline d'AID.

### DM150. AID parle au VPS par git seul

Aucun nouveau port ni service réseau sur le VPS (`aid-ci-statut` n'écoute rien aujourd'hui, et cela ne change pas).
- **Juger.** Le VPS juge chaque branche poussée qui porte le préfixe d'AID (aujourd'hui `aid/`, à confirmer en 77.2), comme le 75 juge les têtes de PR. Seule la tête la plus récente d'une branche est jugée, et un nouveau push annule le jugement en cours.
- **Le verdict revient par git.** Le VPS écrit le verdict (conclusion, raison, journal masqué et tronqué) dans une ref de verdicts du dépôt, avec l'App. AID le lit avec `git fetch`. Le format exact est fixé en 77.2, après la mesure de ce que GitHub accepte comme refs. Les candidats sont `refs/notes/aid-ci` et `refs/aid-ci/<sha>`.
- **Demander le merge.** Quand la porte des confirmations d'AID a dit oui (71), AID pousse une ref de demande qui pointe sur la tête exacte. Le VPS merge seulement si cette tête est la tête courante de la branche, si son verdict est vert, et si elle contient le `main` courant. Sinon, il refuse et écrit la raison dans la ref de verdicts.
- **Fermer.** AID supprime la branche, ou pousse une demande de fermeture. Le VPS ferme la PR.

### DM151. La PR est une enveloppe

- Le VPS ouvre la PR au premier verdict d'une branche, pour que le travail en cours se voie sur GitHub. Le titre et la description viennent du dernier commit et du plan, comme `ouvrirPr` aujourd'hui.
- Le merge se fait en squash, avec `sha` (le paramètre `sha` de l'API de merge) égal à la tête jugée : GitHub refuse le merge si la tête a bougé entre-temps.
- Rien d'autre n'est écrit sur la PR. Pas de commentaire de journal, pas de check run.

### DM152. Chaque dépôt déclare ses jobs, lus sur `main`

- Un fichier versionné, par exemple `.aid/ci.json`, liste les jobs : nom, image, étapes, délai. Il est validé par un schéma.
- **Il est toujours lu sur `main`, jamais sur la branche jugée** (DM131). Une branche ne peut pas changer la façon dont elle est jugée. Une modification de ce fichier entre en vigueur après son merge.
- Les images viennent d'une **liste fermée**, construite par le VPS depuis `aidboard` : Node 20, 22 et 24 avec pnpm (par corepack), Python 3.10 à 3.14 avec `uv` (3.14 ajouté le 16 décembre, à la demande du lab, accord de Julien). Un dépôt ne fournit pas son propre `Containerfile`. Ses dépendances sont installées dans les étapes.
- `aidboard` garde sa table actuelle (`ci/jobs.ts`), qui devient sa déclaration.

### DM153. Ce qui ne change pas du 75

L'isolation des jobs (conteneur rootless jetable, seccomp, plafonds, pas de secret, un job à la fois), le verdict lié à l'`InvocationID`, la garde disque, la purge et le déploiement depuis `main` d'`aidboard` restent tels quels. Plusieurs dépôts se partagent la même file : un job à la fois, du plus ancien au plus récent.

### DM154. Ce qui ne peut pas tourner en local

- Les jobs macOS et Windows du dépôt B ne peuvent pas tourner sur le VPS. Ils ne sont pas repris, ce qui est une perte de couverture assumée (§5, question 3).
- Les tests qui demandent un service extérieur ou un secret (MLflow réel, Snowflake, Fabric) ne sont pas repris en CI. Ils restent lancés à la main, ou ils sont sautés quand le secret manque.

### DM155. AID sans `gh`

- Dans AID, les lectures et les gestes de `mergeur.ts` et de `swairm/pr.ts` passent par le client du VPS (DM150) et non plus par `gh`. La condition `ci` lit le verdict du VPS. Les conditions `sources` et `protection` (DM134, DM135) deviennent : le verdict vient de la ref de verdicts, écrite par l'App, et `main` est gardé par le ruleset de DM149.
- `aid doctor` ne demande plus `gh`.
- Les anciens chemins par `gh` restent derrière un réglage par dépôt, le temps de la migration. Ils sont retirés à la fin du chantier.

### DM156. L'ordre de la migration

Un dépôt à la fois, réversible tant que ses workflows de test ne sont pas retirés :
1. le dépôt déclare ses jobs, et le VPS le juge à blanc, sans merger, à côté de GitHub Actions ;
2. après une comparaison sur de vraies branches, le ruleset de DM149 est posé, AID passe en mode VPS pour ce dépôt, et les workflows de test sont retirés ;
3. `aidboard` passe en dernier, puis ses check runs et son ancien ruleset sont retirés.

### DM157. Le lanceur juge avec la déclaration lue par le superviseur

Acté par Julien le 15 décembre 2026. Le lab en est averti, sans relecture préalable : il adapte de son côté ce qui le concerne.

- **Le problème.** Le superviseur lit `.aid/ci.json` sur `main` pour savoir quels jobs lancer, mais le lanceur ne reçoit que le nom de l'unité. Si un merge modifie la déclaration entre les deux lectures, on juge avec un mélange de deux versions. Ce n'est pas une faille, puisque les deux lisent `main` et jamais la branche jugée. C'est une incohérence.
- **Le SHA de `main` entre dans le nom de l'unité.** L'instance devient `<dépôt>-<sha de la tête>-<sha de main>-<job>`. Le dépôt y entre de toute façon pour le multi-dépôts (77.4). La règle polkit et `UNITE_RE` suivent ce format.
- **Le lanceur lit la déclaration à ce commit précis.** Dans le clone qu'il fait déjà, il vérifie que ce commit appartient à `main` (ancêtre de la tête de `main`), puis il y lit `.aid/ci.json`, jamais dans le checkout jugé. Aucun fichier ne passe du compte `aid-ci-statut` au compte `aid-ci`.
- **Le verdict note l'empreinte de la déclaration** (le blob de `.aid/ci.json`). Au merge, le VPS refuse si la déclaration du `main` courant n'a plus la même empreinte. Une branche jugée avant l'ajout d'un job est donc jugée de nouveau avant d'entrer.
- `aidboard` garde sa table `ci/jobs.ts` (DM152). Pour lui, l'empreinte est celle de la table installée.

### DM158. Le VPS juge toutes les branches d'un dépôt inscrit, sauf `main`

Acté par Julien le 16 décembre 2026, sur la mesure faite au 77.2. Elle révise le préfixe `aid/` de DM150.

- **La mesure.** AID ne nomme pas ses branches `aid/…` mais `<type>/<slug>`, avec un type parmi `feat`, `fix`, `chore` et `spike` (`src/daemon/routes/topics.ts`).
- **La règle.** Avec le ruleset de DM149, toute personne qui veut merger passe par le VPS, y compris Julien, le lab ou le commandant sur le dépôt A. Le VPS juge donc toute branche du dépôt, quel que soit son auteur, sauf `main`. Un dépôt peut encore restreindre la découverte à un préfixe dans sa configuration d'inscription. Par défaut, il n'y en a aucun.
- **Le plafond.** Au plus 50 branches par dépôt, dans l'ordre des noms, avec un avertissement au-delà. À l'inscription d'un dépôt, cell-gestion fait relever ses branches mortes, sans quoi elles passeraient toutes une première fois dans la file commune.

## 4. Points

### 77.1 Le plan

Ce document, relu par le lab et validé par Julien.

### 77.2 Les mesures

Sans code : les refs que GitHub accepte d'un push par l'App (notes, espace de noms propre) ; le ruleset avec l'App en exception, sur un dépôt d'essai ; le merge par l'API avec `sha` ; l'abonnement nécessaire pour un dépôt privé ; le préfixe de branche qu'AID utilise.

### 77.3 La déclaration des jobs et les images

Le schéma de `.aid/ci.json`, sa lecture sur `main` par le VPS, et les images de la liste fermée.

### 77.4 Le superviseur multi-dépôts

La découverte des branches de chaque dépôt inscrit, la file commune, le jugement, et l'écriture du verdict dans la ref de verdicts.

### 77.5 Les gestes de l'App

Ouvrir, merger (avec `sha` et le contrôle du `main` courant) et fermer, sur demande d'AID. Relecture du lab obligatoire.

### 77.6 AID sans `gh`

Le client git du VPS dans AID, les conditions de merge, `aid doctor`, et le réglage par dépôt.

Suite au 77.6.4, reportée du 77.6.3a (limites L1 et L2 de `docs/ci-locale.md`) : faire passer par le git fixe toute lecture de la base en mode `vps` (SHA de `main`, contrôles d'ascendance, parents après le merge), et rendre la reprise PDA consciente d'une exécution de `gh pr merge` encore en vol.

### 77.7 La migration

Dépôt par dépôt, selon DM156, puis `aidboard`. Retrait des workflows de test, des check runs et de la permission `checks`.

### Qui fait quoi

- **Sur le Mac, avec AID :** 77.3 (le schéma et la lecture de la déclaration), 77.4 (le superviseur multi-dépôts), 77.5 (les gestes de l'App, contre un faux serveur GitHub) et 77.6 (AID sans `gh`). Ce sont du code et des tests dans `aidboard`, comme au 75 : `ci/` pour le VPS, `src/daemon/boucle/` pour AID. Chaque point passe par la CI locale, et la relecture du lab est requise pour 77.5 et 77.6.
- **Sur le VPS, par cell-gestion :** 77.2 (les mesures avec la vraie App), la construction des images, l'inscription des dépôts, et 77.7 (la migration), avec la session root de Julien.

### 4 bis. Gestes d'administration

- **Julien sur GitHub :** installer l'App sur les dépôts inscrits et accepter ses nouvelles permissions.
- **Julien en root sur le VPS :** une seule session, si les nouvelles images ou l'inscription des dépôts touchent la configuration root.
- **cell-gestion :** les rulesets, avec le oui de Julien pour chaque dépôt.

## 5. Questions pour Julien

**Réponse de Julien, 15 décembre : « ok pour tes recommandations ».** Les six choix ci-dessous sont donc retenus tels que recommandés : l'ordre B, C, A, puis `aidboard` ; le droit de secours gardé ; les jobs macOS et Windows abandonnés ; le déploiement du dépôt C laissé sur GitHub, à la main ; le dépôt A migré seulement après accord du lab et du commandant ; pour le dépôt C, la mesure d'abord, puis le choix de Julien.

1. **Quels dépôts ?** Je propose, dans l'ordre : le dépôt B, le dépôt C, le dépôt A, puis `aidboard`. Les autres dépôts sans activité récente restent hors du chantier.
2. **Ton droit de secours sur `main` :** recommandé, tu gardes une exception dans le ruleset, pour réparer `main` à la main en cas de panne du VPS. Sans elle, seule l'App peut écrire sur `main`.
3. **Les jobs macOS et Windows du dépôt B :** recommandé, on les abandonne (DM154). L'autre choix serait de les lancer sur le Mac.
4. **Le déploiement d'images du dépôt C** (`deploy-images.yml`, avec des secrets Scaleway) : recommandé, il reste sur GitHub, lancé à la main, comme les releases. Ce n'est pas de la CI.
5. **Le dépôt A avec le lab et le commandant :** ils y ouvrent des issues et y suivent des PR. Avec le ruleset de DM149, eux aussi devront passer par le VPS pour merger. Je leur en parle avant de migrer le dépôt A.
6. **Un dépôt privé sans abonnement payant :** si la mesure de 77.2 confirme qu'il faut un abonnement pour protéger le dépôt C, tu choisis entre l'abonnement et une garde par la seule discipline d'AID.

## 6. Pièges

- **Ne jamais lire la déclaration des jobs sur la branche jugée.** Toujours sur `main` (DM152).
- **Ne jamais merger une tête qui n'est pas exactement celle qui a été jugée**, ni une tête qui ne contient pas le `main` courant.
- **Ne jamais donner la clé de l'App à un agent**, ni la mettre dans un dépôt, sur le Mac ou dans le mesh.
- **Ne jamais retirer les workflows de test d'un dépôt avant que son ruleset n'exige l'App.** Sinon, son `main` resterait un temps sans filet.
  - **Exception écrite, décision de Julien du 22 décembre 2026 (77.6.3a).** Pendant la transition, un dépôt en mode `vps` peut retirer ses workflows de test dès que son ruleset de transition est posé (`deletion`, `non_fast_forward` et `pull_request` sur `main`) et que les verdicts signés sont vérifiés par AID. L'exception prend fin au premier des deux termes : le merge du 77.5.4, ou le vendredi 8 janvier 2027.
- **Ne jamais exposer `aid-ci-statut` sur le réseau.** Tout passe par git (DM150).
- **Ne jamais mettre un secret dans un job.**

## 7. Fini quand

- Sur chaque dépôt inscrit, un sujet AID va du Mac jusqu'au merge sans `gh`, jugé par le VPS.
- `main` de chaque dépôt inscrit n'accepte que l'App (avec, si Julien le choisit, son droit de secours).
- Aucun workflow de test ne tourne plus sur GitHub, et `aidboard` ne publie plus de check run.
- `aid doctor` ne demande plus `gh`.
- Le lab a relu les gestes de l'App et la garde du merge.
