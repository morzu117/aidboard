# Chantier 75 : la CI locale, la PR gardée

| Champ | Valeur |
|---|---|
| État | **Clos le 12 décembre 2026 : bascule faite, `ci.yml` retiré par #235, première PR jugée par la seule CI locale.** Révision 7, 7 décembre 2026 : DM133, le masquage du journal reste linéaire face à un journal hostile.** Révision 6, 7 décembre 2026 : DM132, une panne de l'hôte est close `action_required` et non `failure`, et `clone3` rend `ENOSYS` (lab, DM 117839).** Révision 5, 7 décembre 2026 : DM131, une PR ne change pas la façon dont elle est jugée (runner, profil et table installés depuis `main`, journal par journald), et 75.3 découpé en trois sous-points.** Révision 4, 7 décembre 2026 : la relecture de DM130 par le lab (DM 117714). Un profil seccomp sur mesure remplace `seccomp=unconfined`, les jobs passent du plus court au plus long, et le test lent est à corriger. Mesure refaite : six jobs verts, cinq casses rouges.** Révision 3, 7 décembre 2026 : la mesure 75.2 est faite. Les six jobs passent sous `aid-ci`, code sous test hors root, avec un seul palier d'options (DM130). Un job à la fois, au lieu de deux (DM130 révise DM126). Révision 2, 7 décembre 2026 : trois détails du lab (DM 117529). La règle polkit et l'instance validée, le verdict lié à l'`InvocationID` (DM123), et le compte des agents qui sort du groupe sudo au profit d'un compte d'administration séparé (DM129, choix de Julien).** Révision 1, 7 décembre 2026 : la relecture du lab (DM 117519). L'intégrité du verdict passe par trois rôles (DM123), le labo serveur n'a jamais la socket de l'hôte (DM126), le sudo sans mot de passe est retiré (DM129, révisé en révision 2), et une tête cassée doit être jugée ROUGE avant la bascule (75.6).** Révision 0, 7 décembre 2026. Sujet « sortir de GitHub » de la note d'idéation du 17 novembre (§3 et §6.4), choisi par Julien le 7 décembre après le 74. Ses réponses sont en §5. Le lab a été prévenu avant le plan (DM 117516) et a posé ses conditions (DM 117517). |
| Emplacement final | `docs/chantiers/75-ci-locale.md` sur `main` |
| Base | `main` |
| Organisation | Comme au 74. cell-gestion gère le chantier, et Codex CLI écrit les tests et le code. Chaque point testable passe d'abord par un testeur, puis par un dev distinct. L'installation sur l'hôte et les réglages GitHub sont des gestes d'administration, décrits en §4. |
| Dépend de | 64 (la CI une fois par PR), 65 (l'isolation), 71 (le merge sur preuves), tous mergés. |
| Validation | Le gate à chaque point. Pour finir, une vraie PR jugée par la CI locale, puis la bascule. Merge avec la CI verte (Julien, 7 décembre). Le lab relit le plan et les conditions de confiance (DM123 à DM126, DM129). |

## 1. Pourquoi

La note du 17 novembre veut sortir de GitHub, pour l'indépendance et pour les coûts. Le 24 novembre, le 64 a d'abord réduit la CI : un seul passage par PR, et le gate avant la poussée. Il reste que le jugement d'une PR vit chez GitHub Actions : 6 jobs, environ 36 minutes, sur des machines qu'on ne contrôle pas, avec des relances pour délai.

Le relevé du code (7 décembre) :
- **La CI** : `.github/workflows/ci.yml` lance sur chaque PR les jobs `gate (node 22)`, `gate (node 24)`, `isolation`, `labo serveur` (Docker), `e2e` (Playwright et bwrap) et `contrat-cli` (installe les CLI Codex et Vibe). `app.yml` construit l'app sous Windows et Ubuntu quand `app/` change. `release.yml` publie les versions.
- **Le merge de la boucle** (`src/daemon/boucle/mergeur.ts`, 71) lit `statusCheckRollup` sur la tête de la PR (condition 10 de DM82) et la protection de la base (condition 13), puis fusionne par `gh pr merge --match-head-commit`.
- **La protection de `main`** est un ruleset GitHub : checks requis, branche à jour, sans contournement (64, DM40).
- **Chez le lab** (DM 117517) : son relevé des PR et ses relectures lisent les PR par l'API GitHub. Aucun robot de fusion swarph sur aidboard, aucun nom de check attendu, aucun webhook.

## 2. Cible et hors-périmètre

**Cible.**
- Les six jobs de `ci.yml` tournent sur un hôte de CI à nous, à partir d'un checkout propre de la tête exacte, dans un conteneur jetable sans secret.
- Le résultat est publié sur la tête de la PR par une identité dédiée, qui ne sait rien faire d'autre. Le ruleset exige ce résultat et fixe sa source.
- La PR reste la trace : validation à une tête de commit, fusion par un tiers. Rien ne change pour le lab, ni pour la boucle.
- Bascule directe (Julien, §5) : dès que la CI locale juge une vraie PR, le ruleset l'exige et `ci.yml` est retiré.

**Hors-périmètre.**
- Les releases, la vérification de mise à jour et `release.yml` (Julien, §5).
- `app.yml` : la construction Windows ne tourne pas sur l'hôte. Le workflow reste, déclenché seulement quand `app/` change.
- La suppression de la PR (GitHub comme simple miroir, fast-forward local). Le lab demande de ne pas changer d'accord pour suivre swarph (DM 117517). Si A-I-D va un jour dans ce sens, il partagera le modèle de la carte #1737 plutôt que d'en écrire un second.
- Le board et le mesh.

## 3. Décisions

### DM123. L'hôte de CI et ses trois rôles

- L'hôte de CI est la machine où tournent déjà les agents Codex de cell-gestion (Julien, §5). Son nom n'entre jamais dans le dépôt.
- **Ce qu'on protège, c'est l'intégrité du verdict, pas seulement le secret** (lab, DM 117519). Le code d'une PR peut s'évader de son conteneur. Il ne doit alors rien pouvoir écrire qui devienne un succès.
- Trois rôles, aucun n'étant le compte des agents :
  - **`aid-ci` exécute.** Ses conteneurs Podman rootless font tourner le code de la PR. Il ne détient aucun secret, et il n'écrit **jamais** de résultat.
  - **root lance, par une unité modèle.** `aid-ci-job@.service` appartient à root et se lance avec `User=aid-ci`. Une évasion ne donne que `aid-ci`, qui ne peut modifier ni l'unité, ni le lanceur, ni le runner.
  - **`aid-ci-statut` observe et publie.** Il découvre les têtes, démarre les jobs par l'unité modèle, lit leur code de sortie par systemd (`ExecMainStatus`, et non un fichier écrit par le job), écrit le résultat dans un dossier où `aid-ci` ne peut pas écrire, puis publie. Il détient seul la clé de l'App (DM124), et n'exécute jamais le code d'une PR.
- Le runner et le lanceur sont installés dans un dossier qui appartient à root. `aid-ci` peut le lire, jamais l'écrire.
- `aid-ci-statut` a seulement le droit de démarrer et d'arrêter les unités `aid-ci-job@`, par une **règle polkit** qui vérifie le nom exact de l'unité et le verbe. L'action doit être la gestion d'une unité systemd, le nom complet de l'unité, rendu par `action.lookup("unit")` avec son suffixe, doit suivre `^aid-ci-job@[0-9a-f]{40}-[a-z0-9-]+\.service$`, c'est-à-dire le SHA puis le job (lab, DM 117539). La règle est testée avec un nom valide, un nom avec un espace, un autre suffixe et un autre préfixe. Le verbe doit être `start` ou `stop`. Une règle sudoers avec `*` est exclue : dans sudoers, `*` avale aussi les espaces, et une seconde unité passerait derrière la première (lab, DM 117529).
- Le `ExecStart` de l'unité traite `%i` comme une donnée, jamais comme une commande shell. Le lanceur relit l'instance, la valide par la même expression, et ne la passe jamais à un shell.
- **Le verdict est lié à une exécution** (lab, DM 117529). `aid-ci-statut` note l'`InvocationID` de l'unité qu'il démarre. À la fin, il lit `Result`, `ExecMainCode`, `ExecMainStatus` et `InvocationID`, et exige que l'`InvocationID` soit celui qu'il a noté. Sinon, il pourrait lire l'exécution précédente de la même instance. L'échec est fermé : une unité ramassée par systemd, un statut illisible, un signal, un délai dépassé ou un `InvocationID` différent donnent ROUGE, jamais 0 par défaut. Seuls `Result=success`, `ExecMainCode=1` (CLD_EXITED, la forme que rend `systemctl show`) et `ExecMainStatus=0` donnent VERT.
- La fin du journal est écrite par le code de la PR. C'est une donnée à tronquer et à masquer, jamais un verdict.
- Les agents Codex, le daemon et le compte des agents n'ont accès à aucun de ces rôles. Après l'installation, le compte des agents sort du groupe `sudo` (DM129) : sans cela, un agent pourrait passer root, et la séparation ne protégerait rien (lab, DM 117519).

### DM124. L'identité qui publie

- Une GitHub App dédiée, installée sur le seul dépôt `aidboard`, avec la seule permission **Checks : écriture**, en plus de la lecture des métadonnées, imposée par GitHub. Elle n'a ni `contents`, ni `pull_requests`, ni droit de merge.
- On publie des **check runs**, pas des statuts de commit. Le lab proposait un statut (DM 117517). Le check run donne la même garantie, avec deux avantages : le ruleset sait fixer l'App source d'un check requis, et la sortie du check run porte le journal lui-même (DM126). Seule une GitHub App peut créer un check run : un jeton personnel ne peut pas en forger un (lab, DM 117519). Il n'y a donc aucune page à héberger. Le lab est d'accord (DM 117519).
- Un check run est toujours posé sur le SHA exact de 40 caractères, jamais sur une branche (lab, a).
- Les noms restent ceux d'aujourd'hui : `gate (node 22)`, `gate (node 24)`, `isolation`, `labo serveur`, `e2e`, `contrat-cli`. Le mergeur, les scripts de cell-gestion et l'habitude de lecture ne changent pas.
- La clé privée est créée par Julien sur GitHub et copiée par lui sur l'hôte, dans le dossier de `aid-ci-statut` (mode 600). Elle ne transite jamais par le mesh, un fil de discussion, le dépôt ni un agent.

### DM125. Le ruleset fixe la source

- Le ruleset de `main` exige les six checks **et** fixe leur source à l'App de DM124 (lab, c : « le point le plus important »). Sans cela, quiconque peut écrire sur le dépôt pourrait poser un succès factice.
- Le mode strict reste : une branche doit contenir la tête de `main` (64, DM40 ; 71, condition 13).
- Ce réglage est un geste de Julien sur GitHub, fait à la bascule (75.6).

### DM126. Ce que fait le runner

- **Découverte.** Toutes les 60 secondes, `git ls-remote` lit `refs/pull/*/head` et `refs/heads/*` du dépôt. C'est une lecture publique, sans jeton. Une tête de PR n'est jugée que si elle est **aussi** la tête d'une branche du dépôt lui-même. Une PR venue d'un fork n'est jamais exécutée.
- **Une tête à la fois.** La dernière tête de chaque PR passe dans une file. Une tête déjà jugée ne repasse pas. Si une PR reçoit une tête neuve pendant son jugement, celui en cours est annulé et ses checks sont clos comme `cancelled`, comme le fait `concurrency` aujourd'hui.
- **Checkout propre.** Un clone neuf dans un dossier jetable, `git checkout --detach <SHA>`, puis vérification que `HEAD` vaut exactement ce SHA. Le merge local avec la base n'est pas fait : GitHub juge la tête de PR, et le mode strict garantit qu'elle contient `main`.
- **Conteneur jetable.** Chaque job tourne dans un conteneur Podman neuf, à partir d'une image construite depuis `ci/Containerfile` dans le dépôt (Node 22 ou 24, outils de compilation, bubblewrap, dépendances de Chromium). Le conteneur ne monte que le checkout, sans aucun secret et sans le dossier de résultats. Il est détruit à la fin.
- **Les jobs** reprennent exactement les commandes de `ci.yml`. Le contrat CLI garde l'accès réseau, pour installer les CLI à leurs versions figées. **Le labo serveur ne reçoit jamais la socket de l'hôte** (lab, DM 117519). Il a besoin d'un Docker : il reçoit un moteur Podman imbriqué et jetable, dans son propre conteneur, détruit avec lui. Ce que chaque job exige du conteneur (bwrap imbriqué, moteur imbriqué) est mesuré en 75.2 avant d'être écrit. Si le moteur imbriqué ne tient pas, `labo serveur` sort de la CI locale et des checks requis jusqu'à ce qu'il soit réglé, et le plan le dit.
- **Le journal** est la sortie du check run (lab, d) : la tête, le digest de l'image, la commande, le code de sortie, la durée, puis la fin du journal du job, bornée à la taille admise par GitHub (65 535 caractères), donc seulement sa fin. Les secrets n'y entrent pas, puisque le conteneur n'en a pas. Le texte passe quand même par `maskSecrets` de `src/daemon/secrets.ts`, sur le journal entier, avant la coupe.
- **Concurrence.** Les jobs tournent **un à la fois**, du plus court au plus long (DM130, mesuré en 75.2). Ce nombre est un réglage.
- **Panne.** Un job qui ne peut pas conclure clôt son check avec la raison dans le journal, jamais `success`. Une panne de l'hôte avant les commandes du job donne `action_required`, et tout le reste donne `failure` (DM132). Le runner ne pose jamais `neutral` ni `skipped`, que le mergeur traite déjà comme faux (71, condition 10).

### DM127. Le mergeur ne change pas

- La condition 10 de DM82 lit `statusCheckRollup`, qui contient les check runs de l'App comme ceux d'Actions. Le mergeur relit déjà les checks sur la tête courante juste avant de fusionner, et `--match-head-commit` refuse une tête déplacée (lab, e).
- Une seule garde est ajoutée : chaque check requis doit venir de l'App que le ruleset désigne. Le mergeur lit déjà la protection de la base (condition 13). Il y lit aussi, pour chaque check requis, l'App source fixée, et la compare à l'App qui a publié le check run dans `statusCheckRollup`. Un écart rend la condition fausse, avec son nom. Le ruleset garantit déjà cette règle (DM125). La boucle la vérifie quand même, puisqu'une protection mal réglée ne doit pas passer en silence (71 : « chaque refus est nommé »). Aucun identifiant n'entre dans le dépôt ni dans `agent.yml`. Un check requis sans App fixée rend la condition fausse (DM135). Une règle illisible rend la condition fausse, avec la raison `illisible`, comme les autres.

### DM128. Ce qui ne change pas

- La PR, la relecture du lab sur la tête, la fusion par un tiers, `aid-preuve/1`.
- Le hook `pre-push` du 64 et le gate de cell-gestion avant chaque poussée.
- `release.yml` et `app.yml`.

### DM129. Le compte des agents sort du groupe sudo

- Le compte de l'hôte où tournent les agents Codex et cell-gestion a aujourd'hui `sudo` sans mot de passe (relevé le 7 décembre). Un agent peut donc devenir root et lire la clé de l'App.
- Un mot de passe connu de Julien seul ne suffit pas (lab, DM 117529). Si Julien tape `sudo` dans une session de ce compte, le cache de sudo et le terminal restent à la portée des agents.
- Julien a choisi (§5) :
  1. cell-gestion installe d'abord Podman, les comptes et les unités, avec le sudo actuel ;
  2. cell-gestion crée un **compte d'administration séparé**, membre de `sudo` et joignable en SSH par la seule clé de Julien ;
  3. Julien vérifie qu'il s'y connecte et qu'il y passe root ;
  4. le compte des agents sort du groupe `sudo`, et son entrée `NOPASSWD` est retirée.
- Les gestes d'administration suivants se font depuis ce compte, jamais depuis une session des agents. Le nom du compte n'entre pas dans le dépôt.
- La clé de l'App n'est copiée sur l'hôte qu'**après** l'étape 4.
- On vérifie aussi qu'aucun compte d'agent n'est dans `docker`, `lxd` ou un autre groupe qui donne root (lab, DM 117519). Le relevé du 7 décembre ne trouve que `sudo`. Il est consigné dans `docs/ci-locale.md`.

### DM130. Ce que la mesure 75.2 a fixé

La mesure s'est faite sous `aid-ci`, hors de tout bac d'agent, sur la tête `2e9a30b`, avec un banc écrit par Codex et lancé par cell-gestion. Le banc n'entre pas dans le dépôt. Dix passes ont été nécessaires. La dernière a tout jugé en une fois, avec le profil final. Ce qu'elles ont établi :

- **Le code sous test tourne sous l'UID 1000 du conteneur**, avec `--userns=keep-id:uid=1000,gid=1000`. `aid-ci` sur l'hôte y devient l'UID 1000, et le checkout monté lui appartient. En UID 0, root ignore les droits des fichiers : le test F.1 de `server-files` reçoit 200 au lieu de 403. Seul le labo garde l'UID 0 interne (`--userns=host`), pour son moteur imbriqué. Cet UID 0 reste `aid-ci` sur l'hôte.
- **Rien ne s'installe à l'exécution.** `ci/Containerfile` porte les outils de compilation, python3, bubblewrap, les dépendances de Chromium, et un `/run/user/1000` en mode 700 (deux tests d'isolation posent un témoin dans `/run/user/<uid>`, comme sur le runner GitHub). Seul Chromium se télécharge à l'exécution, sous l'UID 1000.
- **Un seul palier d'options, `proc`**, pour gate 22, gate 24, isolation, e2e et labo : `--security-opt seccomp=ci/seccomp.json --security-opt unmask=/proc/*`, **sans aucune capacité ajoutée**. bwrap et le moteur imbriqué montent un nouveau `proc`, ce que le noyau refuse tant que le `/proc` du conteneur porte les masques de Podman. Ajouter `SYS_ADMIN` fait au contraire refuser bwrap sous un UID non nul. Le contrat CLI tourne au palier de base, avec le filtre par défaut.
- **Le filtre seccomp est sur mesure, jamais retiré** (lab, DM 117714). Sans filtre, le code d'une PR atteint toute la surface du noyau, et une élévation locale donnerait root sur l'hôte, donc la clé de l'App. `ci/seccomp.json` part du profil par défaut du Podman de l'hôte (5.4.2), qui autorise déjà `mount`, `umount2`, `unshare`, `setns`, `pivot_root` et `clone` avec drapeaux d'espace de noms. Le diff, mesuré :
  - **ajoutés sans condition** : `sethostname` et `setdomainname`. Le moteur imbriqué du labo nomme ses conteneurs dans leur propre espace UTS. Sans ces appels, la sonde échoue avec `sethostname: Operation not permitted` ;
  - **retirés** : `clone3` (la libc retombe sur `clone`), `keyctl`, et les autorisations conditionnelles de `bpf`, `perf_event_open`, `init_module`, `finit_module` et `delete_module` ;
  - **toujours bloqués** : `io_uring_*`, `userfaultfd`, `add_key`, `request_key`, `kexec_load` et `kexec_file_load`.
  
  Aucun job n'a besoin de `seccomp=unconfined`. Le profil entre dans le dépôt en 75.3, et chaque changement passe par la relecture du lab.
- **Le labo** reçoit en plus `--device /dev/net/tun`, pour le réseau de son moteur imbriqué (slirp4netns). Son image porte Podman, crun, slirp4netns, uidmap, le stockage vfs, un runroot et un graphroot. Elle donne aussi à son root les UID `1` à `65535` (`/etc/subuid`, `/etc/subgid`), pris dans la plage d'`aid-ci`, pour les comptes de `test/labo/Dockerfile`. **Il ne reçoit jamais la socket de l'hôte.**
- **Ce que ces options ouvrent au code d'une PR**, toujours dans l'espace utilisateur rootless d'`aid-ci` :
  - `sethostname` et `setdomainname`, dans l'espace UTS du conteneur ;
  - les entrées de `/proc` que Podman masquait, et l'écriture des sysctls propres aux espaces de noms du conteneur ;
  - pour le labo, la création d'interfaces TUN dans son propre réseau.
  
  Aucune ne donne de droit de root sur l'hôte, ni d'accès à un secret, puisque `aid-ci` n'en a aucun (DM123). Le noyau devient la dernière barrière : il est tenu à jour, avec des redémarrages planifiés, dont le calendrier est fixé avec Julien en 75.6, puisqu'un redémarrage coupe les agents (lab, DM 117714).
- **Un job à la fois, du plus court au plus long** : contrat CLI (1 min 30), isolation (2 min), gate 22 (8 min 30), gate 24 (8 min 30), labo (2 min 30), puis e2e (38 min). Une tête complète prend une heure environ, et un ROUGE arrive tôt. Si une tête plus récente arrive pendant le jugement, les jobs qui restent sont annulés (DM126) (lab, DM 117714).
- **Le test lent est à corriger, pas la CI.** À deux gates en parallèle, sur 6 processeurs, `relecture-service.test.ts:342` dépasse son délai de 5 s. En série, il passe. Ce test est instable sous charge, comme plusieurs cas de `echelle-service.test.ts` (relevés pendant les gates de 75.3, et qui passent seuls) : on les corrige dans un chantier à part. Ce n'est pas une contrainte de la CI (lab, DM 117714).
- **La place disque.** Une mesure complète a rempli le disque de l'hôte (près de 10 Go de copies et de stockage par tête). Le runner supprime donc la copie et le conteneur de chaque job dès son journal écrit. Avant chaque job, il vérifie qu'il reste au moins 15 Go libres. Sinon, le check est clos `action_required`, avec la raison « place disque » (DM132).
- **Pas de faux vert.** Avec le profil final, cinq casses volontaires, parties du SHA mesuré, sont jugées rouges : une assertion Vitest et une instruction refusée par ESLint, sur chaque gate, et une assertion Playwright sur e2e. La tête cassée de 75.6 reste exigée, et elle couvre le labo.

### DM131. Une PR ne change pas la façon dont elle est jugée

- Le runner, le lanceur, la table des jobs, `ci/Containerfile`, `ci/seccomp.json` et les options Podman sont ceux **installés** dans le dossier de root, depuis `main`. Ce ne sont jamais ceux du checkout de la PR. Sinon, une PR pourrait élargir son propre filtre seccomp, ajouter une capacité, monter la socket de l'hôte ou se donner un job vide, et sortir VERTE.
- Une PR qui modifie `ci/` est donc jugée par le runner en place. Sa version de `ci/` n'est installée qu'après le merge, par un geste d'administration noté dans `docs/ci-locale.md`. Le gate du dépôt couvre quand même les tests de `ci/`.
- Les noms des checks et les commandes de chaque job viennent de la même table installée, jamais du dépôt jugé.
- **Le journal d'un job passe par journald.** L'unité écrit sur sa sortie standard, et `aid-ci-statut` lit `journalctl _SYSTEMD_INVOCATION_ID=<id>` pour l'`InvocationID` qu'il a noté. `aid-ci` n'a aucun dossier de journaux à remplir à la place d'un autre job. Le texte reste une donnée, tronquée et masquée (DM126).

### DM132. Une panne de l'hôte n'est pas un ROUGE de la PR

- Le lab le demande (DM 117839) : un job qui n'a pas pu tourner pour une raison qui tient à l'hôte n'accuse pas l'auteur. Ce sont la place disque, le clone ou le checkout impossible, l'image installée qui ne se construit pas, ou l'unité qui ne démarre pas. Son check est clos `action_required`, avec la raison, et jamais `failure`.
- Ce n'est jamais `neutral` ni `skipped` (DM126). GitHub compte ces deux conclusions comme satisfaisantes pour un check requis. `action_required` ne l'est pas : le ruleset bloque, et le mergeur la traite comme fausse (71, condition 10).
- Dès que les commandes du job ont commencé, toute issue autre qu'une sortie 0 prouvée est `failure` (DM123) : sortie non nulle, signal, délai dépassé, unité ramassée, `InvocationID` différent.
- Le lanceur signale une panne de l'hôte par un code de sortie réservé, 86 (`CODE_PANNE_HOTE`). Seul le lanceur le produit : instance invalide, place disque, clone, checkout, image, ou `podman` qui sort en 125. Si le conteneur, donc le code de la PR, sort en 86, le lanceur rend 1 : une PR en échec ne peut pas se faire passer pour une panne de l'hôte.
- **L'unité modèle est `Type=exec` avec `RemainAfterExit=yes`.** Sinon, systemd peut décharger une unité réussie, et ses propriétés disparaissent avant la lecture. Le superviseur fait `stop` puis `start`, et exige un `InvocationID` neuf. Une unité qui ne démarre pas, ou qui ne donne pas d'`InvocationID` neuf, donne `action_required`.
- Le profil garde `clone3` hors des règles. Il tombe donc sur l'action par défaut, `ENOSYS` (`errnoRet` 38), jamais `EPERM`, pour que la libc se replie sur `clone`. Un test du profil le fixe (lab, DM 117839).

### DM133. Le masquage du journal reste linéaire

- Le journal d'un job est écrit par le code de la PR (DM123). `maskSecrets` doit donc tenir sur un texte hostile. Or l'expression des identifiants d'URL, `[a-z][a-z0-9+.-]*:\/\/`, revient en arrière sur toute une suite de lettres sans `://`, et son coût devient quadratique. Une suite de 65 535 lettres prend près de 4 s, et un journal d'un mégaoctet bloquerait le superviseur, qui juge un job à la fois. C'est un défaut ancien du dépôt, que le 75 rend exploitable.
- Correction : le schéma d'URL est borné à 32 caractères (`[a-z][a-z0-9+.-]{0,31}`). Les schémas réels sont courts, et le masquage des URL ne change pas pour eux. La correction touche une ligne de `src/daemon/secrets.ts`.
- Le profil `ci/seccomp.json` est mis en forme par Prettier, comme le reste du dépôt. La forme change, pas le sens : les règles restent égales, après lecture, à celles du profil mesuré.

### DM134. Un check requis absent n'est pas un check vert

- Le publieur ne poste un check run qu'à la fin du job (75.4). Tant qu'un check requis n'a rien publié, il est **absent** de `statusCheckRollup`, et la condition `ci` peut être vraie sur les seuls autres checks.
- `statusCheckRollup` ne dit pas qui a publié un check. Un statut de commit au même nom, posé par n'importe quel jeton qui écrit sur le dépôt, y compte comme un succès.
- Le ruleset bloque ces deux cas (DM125). La boucle les nomme quand même (DM127), par une condition `sources`. Les exigences sont l'union de la protection classique (`required_status_checks.checks[].app_id`) et des règles de branche (`integration_id`). Les sources sont les check runs de la tête (avec `app.id`) et ses statuts de commit.
- Pour chaque check requis dont l'App est fixée : un homonyme venu d'une autre App, ou d'un statut de commit, donne faux ; l'absence ou un check en cours donne `attendre` ; une conclusion autre que `success` donne faux. `executerMergeDaemon` relit ces faits juste avant de fusionner.


### DM135. Tout check requis a son App épinglée (lab, DM 117953)

- Sans App épinglée, `sources` serait vraie à vide, et un statut forgé au nom d'un check requis repasserait par `ci`.
- Le lab propose de porter le couple attendu (nom, identifiant d'App) dans la configuration du mergeur. Cela contredit DM127 : aucun identifiant dans le dépôt ni dans `agent.yml`.
- Règle retenue : **chaque check requis doit avoir une App épinglée**, par `app_id` dans la protection classique ou par `integration_id` dans les règles de branche. Un check requis sans App épinglée rend `sources` fausse, avec son nom. Le ruleset de 75.6b doit donc épingler l'App de la CI locale sur les six checks.
- La liste `contexts` de la protection classique ne fait que recopier `checks`. Elle n'est pas lue quand `checks` existe.
- La protection actuelle épingle déjà GitHub Actions sur les six checks : la règle tient avant la bascule.
- Le mergeur réunit les exigences de la protection classique et celles des règles. Un check requis sans App dans l'une ou l'autre rend `sources` fausse, même si l'autre l'épingle. En 75.6b, la protection classique est donc épinglée elle aussi, ou ne requiert plus les checks.
- Le merge épingle la tête évaluée : `gh pr merge --match-head-commit` refuse une tête déplacée entre la lecture et la fusion (DM127).

### DM136. Des noms d'essai pendant la comparaison

- Pendant la comparaison de 75.6b, Actions et la CI locale jugent les mêmes têtes. Sous les mêmes noms, le check de l'App locale serait un homonyme d'une autre App, et `sources` resterait fausse (lab, DM 117953).
- Le publieur a donc un réglage `essai`. Quand il est vrai, chaque nom de check reçoit le suffixe ` (local)`. Ces checks ne sont pas requis, et ne gênent ni `ci` ni `sources`.
- À la bascule, `essai` est retiré, puis le ruleset épingle l'App locale, et la PR qui retire `ci.yml` est la première jugée par la seule CI locale.

### DM137. Le journal des jobs dans son propre espace (lab, DM 117953)

- Le groupe `systemd-journal` ouvre tout le journal de l'hôte (authentification, sudo, autres services) au service qui lit la sortie hostile des jobs. Il est retiré.
- L'unité modèle porte `LogNamespace=aid-ci`. Le superviseur lit `journalctl --namespace=aid-ci _SYSTEMD_INVOCATION_ID=<id>`.
- `aid-ci-statut` lit le seul dossier de cet espace, par une ACL de lecture et une ACL par défaut, posées à l'installation.
- `journald@aid-ci.conf` a ses propres plafonds (`SystemMaxUse`, `RateLimitIntervalSec`, `RateLimitBurst`). Une PR qui inonde sa sortie ne fait plus tourner le journal du système et n'en efface plus les traces.

### DM138. L'unité des jobs durcie, mesurée avant le premier job réel (lab, DM 117953)

- `NoNewPrivileges` casserait `newuidmap` et `newgidmap`. Il reste absent, mais une évasion arrive à `aid-ci` avec les binaires setuid de l'hôte à portée.
- On mesure en 75.6b, avec un vrai job sous l'unité installée, puis on garde ce qui tient :
  - `CapabilityBoundingSet=CAP_SETUID CAP_SETGID` et `RestrictSUIDSGID=yes` ;
  - `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, avec `ReadWritePaths` limité au stockage de Podman d'`aid-ci`, à `travail` et à son `XDG_RUNTIME_DIR` ;
  - `InaccessiblePaths=` pour `pkexec`, `sudo`, `su`, `mount`, `umount`, `chsh`, `chfn` et `passwd` ;
  - `MemoryMax=`, `TasksMax=` et `CPUQuota=`, fixés d'après la mesure.
- On vérifie que le lanceur ne dépend d'aucun setuid autre que `newuidmap` et `newgidmap`. Aucun job réel ne tourne avant cette mesure.


### DM139. Le projet nomme les checks qu'il attend (lab, DM 117955)

- DM135 vérifie que chaque check requis a une App épinglée. Elle ne vérifie pas **quels** checks sont requis. Si la protection est affaiblie et qu'un check sort de la liste des requis, le mergeur fusionnerait sans lui.
- Un nom de check n'est pas un identifiant (DM127). Le projet peut donc nommer ses checks dans `agent.yml`, par `boucle.checks_attendus` : une liste de noms, lue comme les autres réglages de la boucle, au commit `go` de la base. Une PR ne change donc pas ce qui la juge.
- Pour chaque nom attendu, `sources` est fausse s'il manque aux exigences de la protection (raison `non requis`) ou s'il y figure sans App épinglée. Sans ce champ, rien ne change par rapport à DM135.
- `agent.yml` d'A-I-D nomme les six checks de `ci/jobs.ts`. Les noms d'essai ` (local)` de DM136 n'y figurent pas : ils ne sont ni requis ni attendus, donc ils ne bloquent rien avant la bascule.

## 4. Points

### 75.1 Le plan

Ce document, relu par le lab.

### 75.2 La faisabilité, mesurée (DM126)

Après l'installation de Podman et des comptes (gestes d'administration, §4 bis), un agent Codex fait tourner chacun des six jobs dans un conteneur rootless de `aid-ci`, sur la tête de `main`, et mesure : réussite, durée, ce que le job exige (bwrap imbriqué, socket Podman, réseau). Aucun code n'entre dans le dépôt. Le rapport fixe le `Containerfile` et les options de lancement de chaque job. Si un job ne tourne pas en rootless, le plan est révisé avant 75.3.

**Fait le 7 décembre (DM130).** Les six jobs passent. Le `Containerfile`, les options et le mappage d'UID retenus sont en DM130. 75.3 les reprend tels quels.

### 75.3 Le runner (DM126, DM130, DM131)

Un module `ci/` dans le dépôt, hors du paquet npm, avec ses tests dans le gate, sous `test/ci/`. Trois sous-points, chacun avec d'abord le testeur, puis le dev.

- **75.3a, le cœur sans effet de bord.** La table des six jobs (nom exact du check, image, palier, délai, commandes et variables, comme dans `ci.yml`, dans l'ordre de DM130). Le nom d'instance `<SHA>-<job>`, construit et validé par l'expression de DM123. La découverte, à partir de la sortie de `git ls-remote`. La file : une tête à la fois, pas de second jugement d'une tête déjà jugée, annulation sur une tête plus récente. Le verdict fermé, tiré des propriétés systemd et de l'`InvocationID` attendu. Le schéma du résultat, avec sa validation stricte. La fin du journal, tronquée et masquée. La garde de place disque.
- **75.3b, le lanceur** (côté `aid-ci`, `ExecStart` de l'unité modèle). Il valide l'instance, fait le clone neuf, le checkout détaché et la vérification du SHA. Il construit l'image depuis le `ci/Containerfile` installé, puis lance le conteneur avec les options de la table et le profil installé. Il nettoie à la fin, et rend le code de sortie du job. Les tests passent par un faux `git` et un faux `podman` dans le `PATH`.
- **75.3c, le superviseur** (côté `aid-ci-statut`). C'est la boucle : découverte, garde disque, démarrage de l'unité, `InvocationID` noté, attente, lecture des propriétés et du journal, verdict, écriture du résultat, annulation. Les tests passent par un faux `systemctl`, un faux `journalctl` et un faux `git`.

### 75.4 Le publieur (DM124)

Le côté `aid-ci-statut` : la lecture d'un résultat validé par schéma, le jeton d'installation obtenu depuis la clé de l'App, la création et la clôture des check runs. Testé contre un faux serveur HTTP. La clé n'est jamais journalisée, et un résultat invalide n'est jamais publié comme succès.

### 75.5 La garde du mergeur (DM127, DM134)

La condition `sources`, testée sur les faits du mergeur, et relue avant la fusion.

### 75.6 L'installation et la bascule (DM125)

- Les unités systemd (le service de `aid-ci-statut`, qui porte le superviseur et le publieur, et l'unité modèle `aid-ci-job@`, `Type=exec` et `RemainAfterExit=yes`). Les images sont construites une première fois à l'installation. Les dossiers de résultats publiés sont purgés après 30 jours, et `docs/ci-locale.md` : l'installation pas à pas, sans nom d'hôte.
- Julien crée l'App, l'installe sur `aidboard` et copie la clé sur l'hôte.
- Une première PR est jugée en parallèle par Actions et par la CI locale, pour comparer les résultats.
- **Une tête volontairement cassée** (un test rouge, un lint rouge, un e2e rouge) est poussée sur une branche d'essai. La CI locale doit répondre ROUGE sur chaque job concerné avant d'être exigée. Un faux VERT est l'échec qui compte (lab, DM 117519).
- Julien règle le ruleset (DM125). La PR qui retire `ci.yml` est la première jugée par la seule CI locale.

### 4 bis. Gestes d'administration sur l'hôte

Faits par cell-gestion, avec l'accord de Julien du 7 décembre : installer Podman, créer `aid-ci` et `aid-ci-statut`, installer le runner et l'unité modèle dans un dossier de root, activer `loginctl enable-linger` pour `aid-ci`, poser la règle polkit qui permet à `aid-ci-statut` de démarrer les seules unités `aid-ci-job@`, et créer le compte d'administration. Puis le compte des agents sort du groupe sudo (DM129), et seulement ensuite Julien copie la clé de l'App. Ils sont notés dans `docs/ci-locale.md`, sans nom d'hôte.

## 5. Réponses de Julien (7 décembre)

1. Le périmètre : CI locale, PR gardée. Gate et e2e tournent en local dans un conteneur jetable. Le résultat est publié sur la tête de la PR, et les workflows sont réduits au minimum.
2. Les releases restent sur GitHub, hors chantier.
3. L'hôte de CI est la machine des agents, sous un compte dédié. Il faut y installer Podman (ou Docker).
4. La bascule est directe : dès que la CI locale marche, le ruleset l'exige et Actions est coupé.
5. Merge avec la CI verte, sans demander à chaque fois.
6. Après l'installation, le compte des agents sort du groupe sudo. L'administration passe par un compte séparé, joignable par la seule clé SSH de Julien (DM129). Ce choix remplace son premier choix, un mot de passe, après la relecture du lab.

## 6. Pièges

- **Ne jamais laisser celui qui exécute écrire le verdict.** Le code de sortie se lit par systemd, et le résultat s'écrit là où `aid-ci` ne peut pas écrire.
- **Ne jamais copier la clé tant que le compte des agents est dans `sudo`.**
- **Ne jamais lire un verdict sans vérifier son `InvocationID`.** Tout ce qui n'est pas une sortie 0 prouvée vaut ROUGE.
- **Ne jamais exécuter le code d'une PR là où vit une clé.** Le compte qui exécute n'a aucun secret, et le compte qui publie n'exécute rien.
- **Ne jamais juger une tête qui n'est pas celle d'une branche du dépôt.** Les PR de fork ne passent pas.
- **Ne jamais publier un succès qu'on n'a pas mesuré.** Une panne vaut `failure`, avec sa raison.
- **Ne jamais poser un check sur un nom de branche.** Toujours le SHA de 40 caractères.
- **Ne jamais écrire un nom d'hôte, une IP, un identifiant d'App ni une clé dans le dépôt.** Le mergeur lit l'App attendue dans le ruleset, et les exemples gardent des valeurs fictives.
- **Ne pas couper Actions avant que le ruleset exige les checks de l'App.** Sinon `main` resterait un temps sans filet.
- **Ne pas affamer les agents.** Un job à la fois (DM130).
- **Ne jamais prendre la façon de juger dans le checkout de la PR.** La table, le profil, le `Containerfile` et les options viennent du runner installé (DM131).
- **Ne jamais lancer un job sans filtre seccomp.** Le profil est `ci/seccomp.json`, et chaque ajout se prouve par un journal (DM130).
- **Ne pas remplir le disque.** Chaque copie est supprimée après son job, et un job ne démarre pas sous 15 Go libres (DM130).
- **Ne jamais faire tourner le code sous test en UID 0 dans le conteneur**, sauf le moteur du labo. Root ignore les droits des fichiers, et un test de droits passe alors à tort (DM130).

## 7. Fini quand

- Une PR est jugée par la CI locale, sur sa tête exacte, avec les six checks publiés par l'App et leur journal.
- Le ruleset exige ces six checks et fixe leur source à l'App.
- `ci.yml` est retiré, et la boucle fusionne une PR jugée par la seule CI locale.
- Une tête cassée a été jugée ROUGE avant la bascule.
- Le compte des agents n'est plus dans le groupe sudo.
- Le lab a relu les conditions de confiance.

Les six conditions sont remplies le 12 décembre 2026 (voir 75.6r).

### 2026-12-10, point 75.6i

Sur `main`, les gates locaux Node 22 et Node 24 échouent à l'arrêt des daemons détachés dans `test/cli.test.ts` et `test/cli-mem.test.ts`, alors qu'Actions est vert.
Bash exécute sa dernière commande avec `exec` et laisse `npm` en PID 1. Le daemon orphelin reste zombie après son arrêt et `process.kill(pid, 0)` le détecte encore.
La reproduction sur l'hôte laisse un zombie sans `--init` et aucun avec cette option. Le lanceur l'active pour tous les jobs.

### 2026-12-11 — 75.6k. Déploiement sur `main` et durcissement du job

Les sondes sous `aid-ci` valident les espaces utilisateur et l'écriture du
runtime avec `ProtectSystem=strict`, `ProtectHome=tmpfs`, `PrivateTmp=yes`,
le runtime remonté et les masques du domicile du superviseur et des exécutables
setuid/setgid. `ProtectHome=yes` masque le runtime même avec `ReadWritePaths`.
Le premier banc a atteint 3,1 Go et 43 tâches sur `gate-24`.

Les sondes de DM138 écartent `CapabilityBoundingSet=CAP_SETUID CAP_SETGID`.
Avec cette restriction, `newuidmap`, setuid avec shadow 4.17 sur Debian, échoue même avec
`CAP_DAC_OVERRIDE` et `CAP_SYS_PTRACE`. `RestrictSUIDSGID` et les options
impliquant `NoNewPrivileges` empêchent aussi le passage setuid requis.

Le merge conserve la frontière root. Le compte de construction exécute les
scripts de `main` dans une unité transitoire non privilégiée. Root traite les
sorties comme des données, par liste fermée de fichiers et de directives
systemd, et génère les chemins propres à l'hôte. Le déployeur et les unités de
base restent installés manuellement depuis un clone vérifié. La version
installée est conservée si la validation ou la sonde échoue.

Le premier passage redéploie une tête déjà inscrite dans `VERSION-main` si
`aid-ci-job@.service.d/60-hote.conf` manque ou date d'avant le socle root.
La bascule utilise `renameat2(RENAME_EXCHANGE)` depuis Python isolé et remplace le dossier
entier des drop-ins du banc pendant que le superviseur est arrêté. L'inventaire
masque les exécutables setuid/setgid de root et annule le passage si un chemin
à masquer est non représentable. Il parcourt chaque montage actif pour setuid
d'après `/proc/self/mountinfo`, avec les exclusions de systèmes de fichiers
spéciaux et de conteneurs décrites dans le guide.
Root fixe dans le 60 `ProtectSystem=strict`, `ProtectHome=tmpfs` et
`PrivateTmp=yes` après le 50, ainsi que `ReadWritePaths=/var/lib/aid-ci`.
L'unité transitoire de construction masque aussi la clé configurée par root.
L'installateur démarre le superviseur après un passage `installé` uniquement si
son unité est activée. Il le laisse arrêté en cas d'échec et affiche son état.

### 2026-12-11 — 75.6l. L'installateur vérifie le refus explicite de sudo sur Debian trixie.

### 2026-12-11 — 75.6m. Le contrôle exige le code 2 de `getent passwd` pour accepter un compte absent, affiche le diagnostic de sudo en cas de refus et précise son périmètre.

### 2026-12-11 — 75.6n. Le déployeur journalise tous les passages et réserve l'historique aux déploiements, premiers refus et annulations. L'installateur affiche le résultat du dernier passage.

### 2026-12-12 — 75.6o. Le lanceur installé applique les plafonds de DM138 à tous les conteneurs, labo compris.

### 2026-12-12 — 75.6p. L’inventaire setuid/setgid ignore les entrées disparues sous un montage et annule le passage si sa racine manque ou si une autre erreur survient.

### 2026-12-12 — 75.6q. La fin du journal masqué tient dans les 65 535 octets UTF-8 du check GitHub, marque de coupe comprise.

### 2026-12-12 — 75.6r. La bascule

- La tête cassée (#230) a été jugée ROUGE par la CI locale pour chaque défaut volontaire : lint, test et e2e. Depuis 75.6q, le journal publié montre le test en échec et son assertion.
- Sur les têtes vertes #231, #232 et #234, les six checks locaux ont donné le même résultat qu'Actions.
- Le timer de déploiement a installé quatre versions de `main` sans geste root.
- Julien a réinstallé le déployeur à la tête de 75.6q et retiré le mode essai (DM136). Le superviseur publie les vrais noms.
- Avec l'accord de Julien (DM125), le ruleset et la protection classique de `main` exigent les six checks, avec la source fixée à l'App de la CI locale, en mode strict.
- #235 retire `ci.yml`. C'est la première PR jugée par la seule CI locale, et elle est fusionnée avec ses six checks verts. `app.yml` et `release.yml` restent.

### 2026-12-14 — 75.6s. L’inventaire setuid/setgid annule le passage si un dossier de root disparaît, si une frontière de périphérique est absente des montages connus ou si un dossier change de périphérique à l’ouverture.
### 2026-12-14 — 75.6t. Le superviseur réessaie après dix minutes les jobs bloqués faute de place disque, en conservant les résultats définitifs de la tête.

### 2026-12-14 — 75.6u. L’inventaire setuid/setgid annule le passage si une entrée disparaît avant son `stat` ou un dossier avant son ouverture sous un parent de root sans bit sticky, et journalise chaque disparition tolérée sur stderr avec le chemin du parent.

### 2026-12-15 — 75.7. Plus de CI sur GitHub

À la demande de Julien, `app.yml` est retiré. Il lançait `cargo test` pour l'app de bureau sous Windows et Ubuntu quand `app/` changeait. Les 18 tests Rust de `app/src-tauri` ne tournent plus en CI. Seul `release.yml` reste sur Actions : lancé à la main, il construit l'app pour chaque système à la publication. Le dossier `app/` n'avait pas changé depuis la v0.10.0.
