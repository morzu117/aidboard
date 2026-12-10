# La CI locale

La CI d'A-I-D tourne sur l'hôte de CI, et non sur GitHub Actions (chantier 75). Ce guide dit comment l'installer, la mettre à jour et la vérifier. Il ne contient aucun nom d'hôte, aucune adresse, aucun identifiant d'App : ces valeurs restent sur l'hôte.

## Ce qui tourne

- **`aid-ci`** exécute. L'unité modèle `aid-ci-job@<SHA>-<job>.service` appartient à root et se lance avec `User=aid-ci`. Elle fait un clone neuf, construit l'image et fait tourner le job dans un conteneur Podman rootless. `aid-ci` n'a aucun secret et n'écrit jamais de résultat.
- **`aid-ci-statut`** observe et publie. Le service `aid-ci-statut.service` découvre les têtes de PR, démarre les jobs par l'unité modèle, lit leur issue par systemd et leur journal par journald, écrit les résultats, puis les publie comme check runs, au nom de la GitHub App. Il détient seul la clé de l'App.
- **root** installe tout. Les fichiers installés appartiennent à root. `aid-ci` et `aid-ci-statut` peuvent les lire, jamais les écrire.

Podman lance chaque conteneur de job avec `--init` pour que son PID 1 récolte les processus orphelins.

## Les emplacements

| Chemin | Propriétaire | Mode | Contenu |
|---|---|---|---|
| `/opt/aid-ci/dist-ci/` | root | 755 | Le paquet construit depuis `main` : `lanceur.mjs`, `statut.mjs`, `seccomp.json`, `Containerfile`, `Containerfile.labo`, `docker-imbrique`. Les fichiers installés y sont lus par le lanceur, jamais ceux du checkout (DM131) |
| `/opt/aid-ci/node/` | root | 755 | Node 22, installé pour la CI, hors de tout compte d'agent |
| `/etc/aid-ci/config.json` | root | 644 | La configuration : dépôt, API, identifiants de l'App, chemins. Aucun secret |
| `/var/lib/aid-ci/` | aid-ci | 711 | Le domicile d'`aid-ci` |
| `/var/lib/aid-ci/travail/` | aid-ci | 700 | Les copies jetables des jobs |
| `/var/lib/aid-ci-statut/` | aid-ci-statut | 700 | L'état du statut |
| `/var/lib/aid-ci-statut/cle.pem` | aid-ci-statut | 600 | La clé privée de l'App, copiée par Julien seul |
| `/var/lib/aid-ci-statut/resultats/` | aid-ci-statut | 700 | Un dossier par SHA, un résultat par job, purgé après 30 jours |
| `/etc/systemd/system/aid-ci-job@.service` | root | 644 | L'unité modèle |
| `/etc/systemd/system/aid-ci-statut.service` | root | 644 | Le service du statut |
| `/etc/polkit-1/rules.d/50-aid-ci.rules` | root | 644 | La règle polkit |
| `/etc/systemd/journald@aid-ci.conf` | root | 644 | Les plafonds de l'espace de journal des jobs |

`/var/lib/aid-ci` est en mode 711 pour que le superviseur puisse lire la place libre de `travail` (garde des 15 Go) sans pouvoir y lister ni y lire quoi que ce soit.

## Installation

Chaque étape se fait depuis le compte d'administration (DM129), jamais depuis une session des agents.

1. **Podman et ses outils.** Installer `podman`, `uidmap`, `slirp4netns` et `passt`. Vérifier que `newuidmap` et `newgidmap` sont setuid.
2. **Les comptes.**
   - Créer `aid-ci` et `aid-ci-statut`, des comptes système sans mot de passe et sans shell de connexion.
   - Donner à `aid-ci` une plage `subuid` et `subgid` d'au moins 65 536 UID.
   - `loginctl enable-linger aid-ci` : son `/run/user/<UID>` et son gestionnaire utilisateur existent alors sans session ouverte, et Podman rootless y trouve son répertoire d'exécution.
3. **Node.** Installer Node 22 dans `/opt/aid-ci/node`, propriété de root.
4. **Le paquet.** Depuis un clone propre de `main`, à la tête vérifiée : `npm ci`, puis `npm run build:ci`. Copier `dist-ci/` dans `/opt/aid-ci/dist-ci/`, propriété de root, en mode 755 pour les dossiers, 644 pour les fichiers, et 755 pour `docker-imbrique`, qui est copié exécutable dans l'image du labo.
5. **Les images.** Construire une première fois les images, sous `aid-ci`, depuis les `Containerfile` installés. Sans cela, la construction a lieu au premier job, et le délai de sécurité du superviseur doit la couvrir.
6. **La configuration.** Écrire `/etc/aid-ci/config.json`, avec exactement sept champs : `depot` (l'URL HTTPS du dépôt, sans identifiants), `api` (l'URL HTTPS de l'API GitHub), `appId` et `installationId` (des nombres), puis les chemins absolus `cle`, `travail` et `resultats`. Un champ inconnu, absent ou mal formé arrête le service, avec un message qui ne cite aucune valeur.
7. **Les unités.** Copier `ci/systemd/aid-ci-job@.service` et `ci/systemd/aid-ci-statut.service` dans `/etc/systemd/system/`, puis `systemctl daemon-reload`.
8. **La règle polkit.** Copier `ci/polkit/50-aid-ci.rules` dans `/etc/polkit-1/rules.d/`. Elle permet à `aid-ci-statut` les seuls verbes `start` et `stop`, sur les seules unités dont le nom suit `^aid-ci-job@[0-9a-f]{40}-[a-z0-9-]+\.service$`.
9. **L'espace de journal des jobs** (DM137). Copier `ci/systemd/journald@aid-ci.conf` dans `/etc/systemd/`, puis démarrer `systemd-journald@aid-ci.socket`. Une fois le dossier `/var/log/journal/<machine-id>.aid-ci` créé, y poser une ACL de lecture pour `aid-ci-statut` et la même ACL par défaut (`setfacl -m u:aid-ci-statut:rX -m d:u:aid-ci-statut:r`). Vérifier sous `aid-ci-statut` que `journalctl --namespace=aid-ci` se lit, et que `journalctl` seul ne montre rien d'autre.
10. **Vérification à blanc.** Sous `aid-ci-statut`, `systemctl start` d'une unité au nom valide est accepté. Un nom avec une espace, un autre suffixe ou le verbe `restart` sont refusés.

## Gestes d'administration (4 bis)

Ils se font dans cet ordre. Le dernier geste ne se fait qu'une fois tous les autres vérifiés.

1. cell-gestion installe Podman, les comptes, Node, le paquet, les unités et la règle polkit, avec le sudo actuel du compte des agents.
2. cell-gestion crée un **compte d'administration** séparé, membre de `sudo`, joignable par la seule clé de Julien, en SSH. Son nom n'entre pas dans le dépôt.
3. Julien vérifie qu'il s'y connecte et qu'il y passe root.
4. Le compte des agents sort du groupe `sudo`, et son entrée `NOPASSWD` est retirée. On vérifie ensuite qu'il ne peut plus passer root.
5. Seulement après la sortie du compte des agents du groupe sudo, Julien crée la GitHub App, l'installe sur le seul dépôt, et copie lui-même la clé privée de l'App dans `/var/lib/aid-ci-statut/cle.pem`, en mode 600. La clé ne passe jamais par le mesh, un fil de discussion, le dépôt ni un agent.
6. Julien active `aid-ci-statut.service`.

L'App n'a que la permission **Checks : écriture**, plus la lecture des métadonnées que GitHub impose. Son identifiant et celui de son installation ne sont écrits que dans `/etc/aid-ci/config.json`.

## Les groupes qui donnent root

Un compte d'agent ne doit être dans aucun groupe qui donne root sur l'hôte. Après l'installation, on vérifie que le compte des agents n'est ni dans `sudo`, ni dans `docker`, ni dans `lxd`, ni dans `libvirt`, ni dans `disk`. Le relevé du 7 décembre ne trouvait que `sudo`, sans mot de passe. C'est la raison du geste 4.

`aid-ci-statut` n'est dans aucun groupe de journal. Les jobs écrivent dans leur propre espace de journal, `aid-ci` (`LogNamespace=aid-ci`, DM137). `aid-ci-statut` en lit le seul dossier, par une ACL : il ne voit ni l'authentification, ni sudo, ni les autres services.

## Mise à jour de `ci/`

Une PR qui modifie `ci/` est jugée par le runner en place, jamais par sa propre version (DM131). Sa version n'est installée qu'après le merge, depuis `main` :

1. depuis le compte d'administration, dans un clone propre de `main`, à la tête vérifiée : `npm ci`, puis `npm run build:ci` ;
2. arrêter `aid-ci-statut.service`, et attendre qu'aucune unité `aid-ci-job@` ne soit active ;
3. remplacer `/opt/aid-ci/dist-ci/` par le nouveau `dist-ci/`, propriété de root, avec les mêmes modes qu'à l'installation ;
4. si une unité ou la règle polkit a changé, les recopier, puis `systemctl daemon-reload` ;
5. si un `Containerfile` a changé, reconstruire les images sous `aid-ci` ;
6. relancer `aid-ci-statut.service`. Les têtes annulées par l'arrêt sont rejugées.

Le geste est noté avec la tête de `main` installée.

## Redémarrages du noyau

Le noyau est la dernière barrière entre le code d'une PR et l'hôte (DM130). Il est tenu à jour. Un redémarrage coupe les agents, donc il suit un calendrier fixé avec Julien. Un redémarrage pendant un jugement annule la tête en cours, qui est rejugée au retour du service.

## Vérifier un verdict

- Le journal d'un job : `journalctl --namespace=aid-ci _SYSTEMD_INVOCATION_ID=<invocation>`, où l'invocation est celle du résultat.
- Le résultat : `/var/lib/aid-ci-statut/resultats/<SHA>/<job>.json`, au schéma `aid-ci-resultat/1`.
- Le check run : sur la tête de la PR, publié par l'App, avec le même nom que le job.
