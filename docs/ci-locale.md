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
| `/opt/aid-ci/dist-ci/` | root | 755 | Le paquet construit depuis `main` : `lanceur.mjs`, `statut.mjs`, `seccomp.json`, `Containerfile`, `Containerfile.labo`, `Containerfile.node`, `Containerfile.python`, `Containerfile.e2e`, `docker-imbrique`. Les fichiers installés y sont lus par le lanceur, jamais ceux du checkout (DM131) |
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

## Images déclarables

Dans `.aid/ci.json`, le champ `image` de chaque job accepte uniquement les valeurs suivantes.

- `node20`, `node22` et `node24` pour les jobs Node.js.
- `python3.10`, `python3.11`, `python3.12`, `python3.13` et `python3.14` pour les jobs Python avec uv. Ces images contiennent aussi un Java 17 sans interface (`openjdk-17-jre-headless`), pour les tests Spark.
- `node22-uv-playwright` pour les tests e2e sous Node.js 22 qui utilisent Chromium et WebKit et lancent un serveur Python 3.12 avec uv.

## Installation

Chaque étape se fait depuis le compte d'administration (DM129), jamais depuis une session des agents.

1. **Podman et ses outils.** Installer `podman`, `uidmap`, `slirp4netns` et `passt`. Vérifier que `newuidmap` et `newgidmap` sont setuid.
2. **Les comptes.**
   - Créer `aid-ci` et `aid-ci-statut`, des comptes système sans mot de passe et sans shell de connexion.
   - Donner à `aid-ci` une plage `subuid` et `subgid` d'au moins 65 536 UID.
   - `loginctl enable-linger aid-ci` : son `/run/user/<UID>` et son gestionnaire utilisateur existent alors sans session ouverte, et Podman rootless y trouve son répertoire d'exécution.
3. **Node.** Installer Node 22 dans `/opt/aid-ci/node`, propriété de root.
4. **Le paquet.** Depuis un clone propre de `main`, à la tête vérifiée : `npm ci`, puis `npm run build:ci`. Copier `dist-ci/` dans `/opt/aid-ci/dist-ci/`, propriété de root, en mode 755 pour les dossiers, 644 pour les fichiers, et 755 pour `docker-imbrique`, qui est copié exécutable dans l'image du labo.
5. **Les images.** Seulement après l'étape 7, une fois l'unité pause démarrée et vérifiée : construire une première fois les images, sous `aid-ci`, depuis les `Containerfile` installés. Sans cela, la construction a lieu au premier job, et le délai de sécurité du superviseur doit la couvrir.
   Sous `aid-ci`, créer d’abord le dossier avec `install -d -m 0700 /var/lib/aid-ci/tmp-images`, puis lancer chaque construction avec `TMPDIR=/var/lib/aid-ci/tmp-images podman build …`.
6. **La configuration.** Écrire `/etc/aid-ci/config.json`, avec sept champs obligatoires et le tableau facultatif `depots` : `depot` (l'URL HTTPS du dépôt, sans identifiants), `api` (l'URL HTTPS de l'API GitHub), `appId` et `installationId` (des nombres), puis les chemins absolus `cle`, `travail` et `resultats`. Un champ inconnu, absent ou mal formé arrête le service, avec un message qui ne cite aucune valeur.
7. **Les unités.** Créer d’abord la remise avec `install -d -o aid-ci-statut -g aid-ci -m 0750 /var/lib/aid-ci-remise`. Copier `ci/systemd/aid-ci-job@.service` et `ci/systemd/aid-ci-statut.service` dans `/etc/systemd/system/`, puis `systemctl daemon-reload`.
   - Copier aussi `ci/systemd/aid-ci-podman-pause.service` dans `/etc/systemd/system/` avec les deux autres, puis `systemctl enable --now aid-ci-podman-pause.service`. Cette unité crée au boot le processus pause de Podman, avant tout job (77.4.5). Elle tient son UID et son runtime du drop-in produit par le déployeur : sur un hôte neuf, elle échoue jusqu'au premier passage du déployeur, qui la démarre.
   - L'ordre est donc : l'unité pause et son drop-in (premier passage du déployeur), puis le démarrage et la vérification de la pause (section « Après un reboot »), et seulement ensuite la construction des images de l'étape 5. Tout `podman` lancé avant sous `aid-ci` crée un processus pause hors de l'unité : son `ExecStartPre` le tue au démarrage, avec tout autre processus `catatonit -P` d'`aid-ci`, enregistré ou non.
   - Le drop-in de la pause porte aussi `Wants=` et `After=user@<UID>.service` (D77.4-ao) : le gestionnaire utilisateur d'`aid-ci`, que le linger de l'étape 2 démarre au boot, crée le scope `podman-pause-*.scope` avant que l'unité pause démarre, de la même façon à chaque boot. `Wants=` et non `Requires=` : un arrêt du gestionnaire utilisateur n'arrête pas l'unité pause. Il porte enfin `AID_CI_GID`, le gid d'`aid-ci` résolu par `id -g aid-ci`, sous lequel l'unité lit `pause.pid` (D77.4-aq).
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

Une PR est jugée avec le runner en place (DM131). Après le merge, le timer
`aid-ci-deploie.timer` vérifie la tête de `main` toutes les dix minutes.

Depuis le compte d'administration, vérifier le clone de `main` et lancer en root
`bash <clone-vérifié>/ci/deploiement/installer.sh <clone-vérifié>`. L'installateur
vérifie que le compte des agents a perdu sudo, crée le compte de construction,
pose les fichiers sous `/opt/aid-ci-deploie/` et attend le premier passage avant
d'activer le timer. Il arrête le superviseur avant ce passage. Si le résultat
est `installé`, il démarre le superviseur seulement si son unité est activée.
En cas d'échec, il indique que le superviseur reste arrêté. Dans les deux cas,
il affiche son état. L'hôte utilise Bash, Python 3, GNU coreutils et glibc 2.28
ou plus. La bascule atomique utilise `renameat2(RENAME_EXCHANGE)` via
`python3 -I` sur les systèmes de fichiers qui prennent en charge cet échange.
Node est celui de `/opt/aid-ci/node/bin`.

Avant toute écriture, `controle-sudo.sh` accepte un compte d'agents absent.
Pour un compte existant, il exige que le compte soit hors du groupe `sudo`
et vérifie les droits si la commande `sudo` est disponible. Dans ce cas,
`LC_ALL=C sudo -l -U` doit réussir et indiquer explicitement que le compte
n'a aucun droit sur l'hôte. L'installateur interrompt l'installation si le
contrôle refuse.

Le contrôle couvre uniquement la commande `sudo` et le groupe `sudo`.
Les groupes donnant des droits équivalents à root (`docker`, `lxd`, `libvirt`, `disk`)
et `doas` sont hors de son périmètre : au moment de l'installation, le compte des agents
n'appartient à aucun de ces groupes et `doas` est absent, ce qui est vérifié à la main.

Le déployeur construit sous `aid-ci-deploie`, dans une unité transitoire isolée qui
masque la clé indiquée par la configuration de root.
Root copie les six fichiers du paquet et vérifie les directives de durcissement
avant de remplacer le dossier des drop-ins, y compris ceux du banc. Une tête
déjà inscrite dans `VERSION-main` déclenche tout de même le déploiement si
`aid-ci-job@.service.d/60-hote.conf` manque ou date d'avant le socle root.
Dans ce fichier, root impose `ProtectSystem=strict`, `ProtectHome=tmpfs`,
`PrivateTmp=yes` et `ReadWritePaths=/var/lib/aid-ci`. Les trois réglages de
protection du 60 priment sur ceux du 50.
Le lanceur installé borne chaque conteneur, labo compris, à 6 Gio sans swap, 1 024 tâches et 5 CPU. Les plafonds systemd bornent le client Podman.
Les chemins d'écriture et de montage issus de
`main` sont confinés à `/var/lib/aid-ci` et doivent avoir des répertoires parents
contrôlés par root. Le relevé de l'hôte protège séparément le domicile du
superviseur et rend le runtime de Podman accessible. Il masque les exécutables
setuid/setgid de root sur les montages relevés dans `/proc/self/mountinfo`.
L'inventaire écarte les montages `nosuid`, les arbres `/proc`, `/sys`, `/dev`,
`/run` et les types `proc`, `sysfs`, `devtmpfs`, `cgroup2`, `tmpfs` et
`overlay`. Un chemin à masquer qui ne peut pas être
représenté dans un drop-in annule le déploiement.

La bascule attend jusqu'à 90 minutes que les jobs se terminent. La sonde
vérifie le mappage utilisateur, l'écriture du runtime et l'absence de lecture de
la clé sous `aid-ci`. En cas d'échec, le paquet et les drop-ins précédents sont
restaurés. Le superviseur retrouve son état initial et une tête annulée par son
arrêt est rejugée. Le lanceur reconstruit les images dont les recettes ou leurs
entrées ont changé. Tous les passages se lisent avec
`journalctl -u aid-ci-deploie.service`.
`/var/lib/aid-ci-deploie/historique` consigne les déploiements réussis, les
premiers refus, les annulations et leurs restaurations éventuelles. Les passages
sur une tête déjà installée ou déjà refusée laissent ce fichier intact.
`/var/lib/aid-ci-deploie/dernier` contient le résultat du dernier passage,
utilisé par l'installateur. Une tête refusée par la validation reste refusée
après un redémarrage.

Le déployeur produit aussi `aid-ci-podman-pause.service.d/60-hote.conf`, dans la même
transaction que le drop-in du job : mêmes lignes sans `PrivateTmp`, plus
`XDG_RUNTIME_DIR`, `AID_CI_UID` et la dépendance à `user-runtime-dir@<UID>.service`.
Si ce drop-in ou l'unité pause a changé, il redémarre l'unité pause après le
`daemon-reload`, une fois le superviseur arrêté et l'absence de job revérifiée.
`Requires=` propage en effet aux jobs et au superviseur l'arrêt et le redémarrage
de l'unité pause : la redémarrer pendant un job tuerait ses conteneurs et
arrêterait ou relancerait le job. La sonde vérifie ensuite le processus pause
contre l'enregistrement de son unité, comme la garde du lanceur ; un échec
restaure tout, comme pour la sonde du job. Sans l'unité pause installée, le
passage est refusé (`unité-pause-absente`), sans mémoriser la tête : une fois
l'unité installée par root, la même tête se déploie.

Le déployeur résout aussi le binaire `catatonit` de Podman : le premier fichier
ordinaire, sans lien, propriété de root, non modifiable par d'autres et exécutable par tous, parmi
`/usr/libexec/podman/catatonit`, `/usr/lib/podman/catatonit` et `/usr/bin/catatonit`.
Il l'écrit dans le drop-in de la pause (`AID_CI_CATATONIT`). Sans binaire, le passage
est refusé (`catatonit-absent`), sans mémoriser la tête. Le marqueur
`unite-pause-appliquee` porte l'unité pause et son drop-in appliqués : à tête
inchangée, une unité ou un drop-in qui en diffère repasse par la bascule et le
redémarrage, et une unité absente est refusée avant toute sortie anticipée. Le
marqueur n'est publié qu'une fois les sondes passées et le superviseur relancé ; une
annulation, même par une interruption qui suit sa publication, rétablit l'ancien
marqueur ou son absence.

Le drop-in de la pause porte aussi `Wants=` et `After=` sur `user@<UID>.service`, et
`AID_CI_GID`, le gid d'`aid-ci` résolu par `id -g aid-ci` à l'inventaire : un gid nul,
vide ou ambigu annule le passage (`annulé:inventaire-de-l-hôte`) avant toute bascule.
La sonde, comme l'unité pause, ouvre `pause.pid` sous l'uid et le gid d'`aid-ci`, sans
groupes supplémentaires (`setpriv --reuid --regid --clear-groups`, de util-linux) : root
n'ouvre rien sous `/run/user/<UID>/libpod`, dossier qu'`aid-ci` contrôle. Un échec de
cette délégation annule le passage (`annulé:sonde`), sans relecture en root ; la lecture
de `/proc/<PID>` et de l'enregistrement reste à root.

`deploie.sh` n'est mis à jour que par `installer.sh`, jamais par le timer : le timer
relance le `deploie.sh` déjà installé dans `/opt/aid-ci-deploie/`, qui déploie le paquet
de `main` sans se remplacer lui-même. Un changement de `ci/deploiement/` mergé n'agit
donc qu'après le geste root de l'installateur.

Le déployeur se met à jour en relançant l'installateur depuis un clone vérifié
par l'administrateur. Pour modifier les unités de base `aid-ci-job@.service`
et `aid-ci-statut.service`, la règle polkit ou la configuration journald,
reprendre les gestes de la section Installation, recopier les fichiers
vérifiés en root et recharger les unités avec `systemctl daemon-reload`.
`/etc/aid-ci/config.json` et la clé restent administrés selon la procédure de
mise en place.

La règle polkit et les unités de base (`aid-ci-job@.service`, `aid-ci-statut.service`,
`aid-ci-podman-pause.service`) sont des gestes root, que le timer ne déploie pas : il
n'en produit que les drop-ins. Après toute installation de la règle polkit, vérifier
`journalctl -u polkit` : une règle illisible y est signalée, et `aid-ci-statut`
perd alors ses verbes `start` et `stop`.

Pour déployer `node22-uv-playwright`, relancer `ci/deploiement/installer.sh` en root
depuis un clone vérifié de `main` qui contient la nouvelle recette. Le déployeur
ne copiera `Containerfile.e2e` qu’après cette réinstallation, qui met à jour
sa liste de fichiers dans `artefacts.py`.

## Redémarrages du noyau

Le noyau est la dernière barrière entre le code d'une PR et l'hôte (DM130). Il est tenu à jour. Un redémarrage coupe les agents, donc il suit un calendrier fixé avec Julien. Un redémarrage pendant un jugement annule la tête en cours, qui est rejugée au retour du service.

## Après un reboot

Dans l’espace de montage du processus pause, `/var/tmp` est en lecture seule et les appels à Podman du lanceur utilisent `TMPDIR=<domicile>/tmp-images`.
Une image de base absente est alors téléchargée au premier job qui la demande.
Le lanceur purge `<domicile>/tmp-images` après la vérification de la place disque. Si la place manque, vider ce dossier à la main quand aucun job n’est actif.

`aid-ci-podman-pause.service` crée le processus pause de Podman au boot, avant tout
job. Le lanceur ne le crée pas lui-même : il exige le processus enregistré par l'unité. Vérifier en root, avant de compter sur les jobs :

- `systemctl status aid-ci-podman-pause.service` est `active (exited)`, sans processus : Podman range le processus pause dans un scope `podman-pause-*.scope` du gestionnaire utilisateur d'`aid-ci`, hors de l'unité.
- `systemctl is-active user@<UID>.service` donne `active` : le gestionnaire utilisateur d'`aid-ci`, que le drop-in de la pause attend (`Wants=` et `After=`), tourne et porte le scope de la pause.
- `/run/aid-ci-pause/identite`, propriété de root, contient `<PID> <STARTTIME>`, et `/run/user/<UID>/libpod/tmp/pause.pid` contient le même `<PID>`.
- `readlink /proc/<PID>/exe` donne le `AID_CI_CATATONIT` du drop-in, `/proc/<PID>/cmdline` vaut `catatonit -P`, et `<STARTTIME>` n'est pas inférieure au contenu de `/run/aid-ci-pause/repere`. L'unité l'a vérifié avant d'enregistrer ; un échec de ces vérifications fait échouer l'unité.
- Le champ 22 de `/proc/<PID>/stat` vaut `<STARTTIME>`, la ligne `Uid:` de `/proc/<PID>/status` commence par l'UID d'`aid-ci`, et `/proc/<PID>/root/tmp` existe.
- Deux jobs à la suite passent pasta.
- La preuve d'écriture par le conteneur (relecture du lab) : faire rejuger une PR d'aidboard, en poussant une nouvelle tête sur une PR ouverte. Pendant son job `e2e`, et avant sa fin, car le lanceur supprime la copie de travail en fin de job : `systemctl status aid-ci-job@<SHA>-e2e.service` montre son `podman run`, dont le `--volume <copie>:/src` désigne la copie de travail de ce job sous `/var/lib/aid-ci/travail`. Dans cette copie, `stat -c '%U %y' <copie>/node_modules` doit montrer que `node_modules` existe, appartient à `aid-ci`, et que son mtime est postérieur au début du job (`systemctl show -p ActiveEnterTimestamp aid-ci-job@<SHA>-e2e.service`). Les traces e2e s'observent, elles aussi, pendant l'exécution des tests e2e, et non après : `playwright.config.ts` est en `trace: 'retain-on-failure'`, donc un test vert ne laisse aucune trace, et un dossier `test-results` seul ne prouve rien sur un job vert, ni par son existence, ni par son propriétaire, ni par son mtime. Pendant la phase `npm run e2e` de `npm run gate:e2e` (après le build et les tests du paquet), Playwright écrit ses artefacts dans `<copie>/test-results/.playwright-artifacts-<N>/`, où `<N>` est l'index du worker, avec ce cycle de vie dans Playwright 1.64.1. La trace brute de chaque test s'écrit sous `traces/`, en un fichier `<nom>.trace` et un fichier `<nom>.network` (`node_modules/playwright-core/lib/coreBundle.js:26915-26916`). Sur un test vert, la trace est abandonnée en mode `discard`, qui rend la main sans effacer ces fichiers bruts (`coreBundle.js:27187-27188`). Les archives temporaires `<GUID>.zip`, à la racine du dossier d'artefacts, sont, elles, supprimées à la fin de chaque test vert (`node_modules/playwright/lib/worker/workerProcessEntry.js:626-630`). Les fichiers bruts `.trace` et `.network` restent donc jusqu'à la sortie du worker, qui supprime le dossier `.playwright-artifacts-<N>/` entier (`node_modules/playwright/lib/runner/index.js:5665-5666`) : sur un job vert, ils ne s'observent que pendant que le worker tourne. Pendant que les tests e2e tournent, `find <copie>/test-results -path '*/.playwright-artifacts-*/traces/*.trace' -type f -size +0c -printf '%u %TY-%Tm-%Td %TT %p\n'` doit lister au moins une trace brute, et chaque trace listée doit appartenir à `aid-ci`, avec un mtime postérieur au début du job. Le filtre est étroit à dessein : un `find` sur tout le dossier d'artefacts accepterait n'importe quel fichier, un téléchargement du navigateur par exemple, sans identifier une trace. Un verdict vert seul ne suffit pas : des gates qui auraient tourné sur un cache ne prouveraient pas que le conteneur écrit dans sa copie.

Si un point manque, deux échecs se distinguent. Si l'unité pause a échoué à démarrer, `Requires=` et `After=` empêchent le démarrage des jobs : échec de dépendance systemd, le lanceur ne tourne pas et n'écrit aucun message, et c'est `systemctl status aid-ci-podman-pause.service` qui donne la cause. Si l'unité est active mais que sa pause manque ou n'est plus la sienne, c'est la garde du lanceur qui échoue : le job finit en panne de l'hôte, avec « Processus pause de Podman absent, hors de son unité, ou /tmp perdu » dans son journal. Le lanceur ne relance pas le processus pause. Arrêter `aid-ci-statut.service`, vérifier qu'aucun job n'est actif, puis `systemctl restart aid-ci-podman-pause.service` et redémarrer le superviseur.

Le lanceur refait la vérification juste avant chaque appel à `podman`, nettoyage compris. Deux risques résiduels sont admis. Rien n'empêche Podman de recréer la pause si elle disparaît entre la vérification et l'appel : le job suivant tombe alors en panne de l'hôte, ce qui se voit. Et un `aid-ci` compromis qui lancerait le vrai `catatonit -P` entre le repère et la vérification de l'unité serait enregistré.

Règle d'exploitation, et non garantie technique : ne démarrer ou redémarrer `aid-ci-podman-pause.service` que sans job actif. Le déployeur la respecte, puisqu'il arrête le superviseur et revérifie l'absence de job avant le redémarrage. Mais le job et le superviseur ont `Requires=` sur l'unité pause : activer l'un d'eux démarre implicitement l'unité si elle est arrêtée, sans qu'aucun contrôle local à l'unité vérifie l'absence de job.

Deux limites de la vérification sont admises. Le repère de temps a la granularité de `/proc/uptime` et des ticks d'horloge, soit environ 10 ms : un processus né jusqu'à 10 ms avant le repère peut passer la comparaison. Et `pause.pid` appartient à `aid-ci`, qui peut le remplacer à tout moment : chaque lecture, ouverte sans suivre de lien, ne vaut que pour l'instant où elle est faite. Un remplacement après la vérification de l'unité, de la sonde ou de la garde n'est vu qu'à la lecture suivante, où le pid lu doit encore égaler celui de l'enregistrement de root.

## Migration depuis l'unité provisoire

La réparation du 18 décembre a recréé le processus pause hors d'un job, par l'unité transitoire `aid-ci-pause-provisoire`. Le passage à l'unité dédiée est une procédure de Julien, en root, depuis le compte d'administration. Les étapes se font dans cet ordre, sans en sauter : l'étape 1 avant le merge de la PR du 77.4.5, l'étape 2 est ce merge, et toutes les suivantes après lui. Une étape ne commence que si la précédente a réussi ; en cas d'échec, s'arrêter et ne pas improviser la suite.

1. **Avant le merge de la PR**, arrêter le timer du déployeur : `systemctl stop aid-ci-deploie.timer`. Attendre ensuite que `systemctl is-active aid-ci-deploie.service` réponde `inactive` ou `failed` : un passage en cours se termine. Sans cet arrêt, l'ancien timer déploierait, dans les dix minutes qui suivent le merge, le nouveau `dist-ci` de `main`, dont la garde exige `/run/aid-ci-pause/identite`, que seule l'unité pause écrit : tous les jobs tomberaient en panne de l'hôte. Jusqu'au merge, la CI continue de juger avec le paquet en place. Vérifier aussi, avant le merge, que `systemctl is-enabled aid-ci-statut.service` répond `enabled` : l'installateur de l'étape 6 ne relance le superviseur que s'il est activé, et un superviseur démarré à la main mais désactivé au boot resterait arrêté, sans qu'aucun job de l'étape 7 ne démarre. S'il répond autre chose, régler ce point (`systemctl enable aid-ci-statut.service`) et refaire la vérification avant de merger.
2. **Le merge, puis un clone vérifié.** Merger la PR du 77.4.5 sur GitHub, hors de l'hôte. Puis, sur l'hôte, faire un clone propre de `main` dans un dossier neuf, et vérifier que sa tête (`git -C <clone> rev-parse HEAD`) est exactement le commit de merge que GitHub affiche pour la PR. `<clone>` désigne ce dossier dans toute la suite.
3. `systemctl stop aid-ci-statut.service`, puis vérifier qu'aucune unité `aid-ci-job@` n'est active : `systemctl list-units --plain --no-legend --state=active,activating,deactivating,reloading 'aid-ci-job@*.service'` n'affiche rien. Sinon, attendre la fin des jobs en cours et refaire cette vérification.
4. Copier les trois unités du clone dans `/etc/systemd/system/`, propriété de root, en mode 644 : `install -o root -g root -m 0644 <clone>/ci/systemd/aid-ci-job@.service <clone>/ci/systemd/aid-ci-statut.service <clone>/ci/systemd/aid-ci-podman-pause.service /etc/systemd/system/`. Puis `systemctl daemon-reload`, puis `systemctl enable aid-ci-podman-pause.service`, sans la démarrer : son drop-in n'est produit par le déployeur qu'à l'étape 6.
5. Arrêter l'unité provisoire : `systemctl stop aid-ci-pause-provisoire.service`. Son arrêt ne tue pas le processus pause, rangé hors de son cgroup. Ne pas le tuer à la main en root : c'est l'`ExecStartPre` de l'unité pause, exécuté sous `aid-ci`, qui le tue à son démarrage, à l'étape suivante.
6. Lancer l'installateur du clone : `bash <clone>/ci/deploiement/installer.sh <clone>`. Ne pas démarrer à sa place le service du déployeur : le `deploie.sh` installé dans `/opt/aid-ci-deploie/` est l'ancien, que le timer ne met pas à jour, et il ne produit pas le drop-in de la pause. L'installateur arrête le timer, installe le nouveau `deploie.sh`, arrête le superviseur, puis fait un passage du déployeur : drop-in de la pause, démarrage de l'unité pause et sonde. Il ne relance le superviseur que si les deux conditions tiennent : le résultat affiché finit par `installé`, et le superviseur est activé (`systemctl is-enabled`, vérifié à l'étape 1) ; dans tous les cas, il réactive le timer. Après l'installateur, `systemctl is-active aid-ci-statut.service` doit répondre `active` ; sinon, aucun job ne démarrera : s'arrêter là, et ne pas passer à l'étape 7. Si le résultat n'est pas `installé`, le superviseur reste arrêté : s'arrêter là, lire `journalctl -u aid-ci-deploie.service` et `systemctl status aid-ci-podman-pause.service`, et ne pas passer à l'étape 7.
7. Faire toutes les vérifications de la section « Après un reboot », sans attendre de redémarrage : le gestionnaire utilisateur d'`aid-ci`, l'unité pause, son enregistrement et `pause.pid`, deux jobs à la suite qui passent pasta, et la preuve d'écriture par le conteneur.
8. Un reboot, au calendrier fixé avec Julien (section « Redémarrages du noyau »), puis de nouveau toutes les vérifications de « Après un reboot », preuve du lab comprise : faire rejuger une PR d'aidboard et, pendant son job `e2e`, constater dans la copie de travail de ce job sous `/var/lib/aid-ci/travail` que `node_modules` existe, appartient à `aid-ci` et a un mtime postérieur au début du job, et de même pour les traces brutes de Playwright, `test-results/.playwright-artifacts-<N>/traces/*.trace`, listées par la même commande `find` pendant l'exécution des tests e2e : un dossier `test-results` seul ne prouve rien sur un job vert. Un verdict vert seul ne suffit pas.

## Vérifier un verdict

- Le journal d'un job : `journalctl --namespace=aid-ci _SYSTEMD_INVOCATION_ID=<invocation>`, où l'invocation est celle du résultat.
- Le résultat : `/var/lib/aid-ci-statut/resultats/<SHA>/<job>.json`, au schéma `aid-ci-resultat/1`.
- Le check run : sur la tête de la PR, publié par l'App, avec le même nom que le job.

## Inscrire un dépôt privé

Seul `aid-ci-statut` possède une clé de déploiement par dépôt privé, distincte
de la clé de l’App. Pour chaque job, il vérifie l’appartenance du SHA de la
déclaration à `main` et remet au lanceur un bundle contenant la tête et ce SHA
avec leur historique. Le fichier `/var/lib/aid-ci-remise/<instance>.bundle`
appartient à `aid-ci-statut:aid-ci` en mode 0640. Statut le retire en fin de job
et purge chaque jour les orphelins de plus de 24 h.

Le bundle contient tout l’historique de `main` et de la tête, et la copie du job
aussi, comme dans Actions : le code d’une PR d’un dépôt privé peut lire tout ce
dépôt.

La sortie des étapes d’un job privé ne va que dans le journal de son unité
`aid-ci-job@…` : `--log-driver=none` empêche une seconde copie dans le stockage
de Podman. Le superviseur ne lit jamais ce journal pour un dépôt privé, et la
sortie n’entre donc dans aucun résultat ni aucun verdict. Les avertissements du
superviseur écrivent « privé » à la place de l’identifiant. Ce journal n’est
lisible que par root et par les groupes `adm` et `systemd-journal`, qui
n’avaient aucun membre au 22/12/2026. Il est persistant (`/var/log/journal`), et
sa durée de conservation suit la limite de taille par défaut de journald, dont
la configuration n’est pas modifiée. Aucun outil de l’hôte ne l’envoie ailleurs.
Vérifié le 22/12/2026 : pas de rsyslog, ni de `systemd-journal-upload`, ni de
`systemd-journal-remote`, et aucune sauvegarde du journal.

### Mise à jour de l’hôte en root

Le dossier de remise est nécessaire dès l’installation des unités, même sans
dépôt privé. Sur un hôte existant, arrêter le timer avec
`systemctl stop aid-ci-deploie.timer`, attendre la fin du déploiement en cours,
puis arrêter `aid-ci-statut.service` et attendre la fin des jobs. Depuis un
clone vérifié de main, exécuter en root les commandes suivantes.

```sh
install -d -o aid-ci-statut -g aid-ci -m 0750 /var/lib/aid-ci-remise
install -o root -g root -m 0644 ci/systemd/aid-ci-statut.service /etc/systemd/system/
systemctl daemon-reload
bash ci/deploiement/installer.sh "$PWD"
```

Seule l’unité de base du statut change. Elle donne au service l’écriture dans
la remise et le groupe supplémentaire `aid-ci` pour attribuer les fichiers à
ce groupe. L’installateur met à jour le déployeur et régénère les drop-ins du
job et de la pause. Vérifier le résultat `installé`, la remise en lecture seule
et le masquage de `/var/lib/aid-ci-statut` dans les deux `60-hote.conf`.
La règle polkit reste inchangée.

### Inscription de chaque dépôt

1. En root, remplacer `exemple` par l’identifiant inscrit et générer la clé
   sous le compte du statut. Ne pas écraser une clé existante.

   ```sh
   id=exemple
   dossier=/var/lib/aid-ci-statut/lecture
   install -d -m 0700 -o aid-ci-statut -g aid-ci-statut "$dossier"
   runuser -u aid-ci-statut -- ssh-keygen -t ed25519 -N '' -f "$dossier/$id"
   chmod 0400 "$dossier/$id"
   ```

2. Sur GitHub, enregistrer `$dossier/$id.pub` sur ce seul dépôt comme clé de
   déploiement **en lecture seule** et installer l’App pour les verdicts.
   Noter la date de pose et planifier le remplacement, car la clé n’expire
   pas. À la rotation, vérifier la nouvelle clé puis révoquer l’ancienne.
3. Vérifier les clés d’hôte de `github.com` avec `ssh-keygen -lf <fichier>`
   et les empreintes publiées dans la documentation officielle de GitHub
   (rubrique « Empreintes de clés SSH »). Installer le fichier vérifié en root
   avec `install -o root -g root -m 0644 <fichier> /etc/aid-ci/known_hosts`.
4. En root, ajouter l’entrée au tableau `depots` de `/etc/aid-ci/config.json`,
   puis exécuter `systemctl restart aid-ci-statut.service` et vérifier son état.

   ```json
   { "id": "exemple", "url": "ssh://git@github.com/exemple/prive.git", "prive": true }
   ```

   Sans `prive`, ou avec `false`, seule une URL HTTPS sans identifiants est admise.

## Dépôts inscrits : mode de merge, revue et verdict v2 (77.5.1)

### Le champ `merge`

Chaque entrée de `depots` dans `/etc/aid-ci/config.json` accepte un champ facultatif `merge`, qui vaut `"blanc"` (par défaut) ou `"actif"`. Toute autre valeur arrête le service, comme un champ inconnu. Au 77.5.1, seul `blanc` a un effet : le VPS juge et publie le verdict, mais n'ouvre aucune PR, ne lit aucune demande et ne merge rien. `actif` est lu et validé, sans geste de l'App pour l'instant. Seul l'administrateur bascule un dépôt, puisque la configuration appartient à root.

### La règle de diff, « oui humain requis »

Au bilan d'une tête, le superviseur compare la tête à la base de fusion `merge-base(main, tête)`, avec `git diff --no-renames --name-only -z <base>..<tête>`. Un renommage compte des deux côtés : vers un chemin de la liste comme depuis lui. La liste est fermée :

- `package.json`, à la racine comme dans un sous-dossier, seulement si la valeur JSON de sa clé `scripts` change. Un JSON illisible, d'un côté ou de l'autre, compte comme un changement ;
- tout fichier dont le nom de base est `conftest.py`, `pytest.ini` ou `.npmrc` ;
- `tox.ini` et `setup.cfg`, s'ils ont une section `[pytest]` ou `[tool:pytest]`, d'un côté ou de l'autre ;
- `pyproject.toml`, sans analyseur TOML : il compte comme changé dès que ses deux blobs diffèrent et que l'un des côtés contient `pytest` ou une barre oblique inverse (une clé ne peut nommer `pytest` qu'en clair ou par un échappement), ou n'est pas de l'UTF-8 strict. Faux positifs admis ;
- `playwright.config.*`, `vitest.config.*` et `jest.config.*` ;
- `.aid/ci.json`, à la racine seulement.

Chaque entrée se reconnaît à son nom de base, à la racine comme dans un sous-dossier, sauf `.aid/ci.json`. Un fichier lu au-delà de 1 Mio, un lien symbolique ou un sous-module comptent comme un changement. Les blobs comparés se décodent en UTF-8 strict : un blob qui n'en est pas compte comme un changement. Les chemins se décodent aussi en UTF-8 strict, sans retirer de BOM, et leur longueur se mesure sur leurs octets d'origine. Les lockfiles, `setup.py`, `noxfile.py` et `Makefile` sont hors de la liste.

Le calcul se fait sous `aid-ci-statut`, dans un dépôt nu propre à la revue, avec la discipline de la lecture de la déclaration : configuration système et globale neutralisées, PATH contrôlé, ni checkout ni hook. `main` et la tête sont récupérés par un fetch partiel `--filter=blob:none`, avec tout leur historique. Les seuls blobs lus, ceux des fichiers comparés, le sont par `git cat-file`. Aucun contenu de la branche n'est exécuté.

La règle ne change ni l'exécution des jobs ni leur conclusion : `bilan.json` reste au schéma `aid-ci-bilan-depot/1`. La revue s'écrit à part, en mode 600, dans `_revue.json`, à côté de `bilan.json` (`resultats/depots/<id>/<tête>/<empreinte>/`). Le soulignement est exclu des noms de job : ce fichier ne peut pas se confondre avec le résultat `<job>.json` d'un job, même nommé `revue` :

```json
{
  "schema": "aid-ci-revue-depot/1",
  "depot": "<id>",
  "tete": "<SHA>",
  "main": "<SHA>",
  "empreinte": "<SHA>",
  "chemins": [],
  "trop_large": false,
  "illisible": false
}
```

- `chemins` est trié et sans doublon.
- Au-delà de 50 chemins, ou avec un chemin de plus de 1 024 octets, rien n'est tronqué : `chemins` est vide et `trop_large` vaut `true`.
- Si le dépôt est injoignable, si la base de fusion ou un blob est introuvable, ou si git échoue, la revue est illisible : `chemins` est vide et `illisible` vaut `true`. Il en va de même si une sortie `-z` non vide ne finit pas par un NUL, si un blob n'a pas exactement la taille annoncée par `git cat-file -s`, ou si la sortie de `git ls-tree` n'a pas la forme attendue.
- `git ls-tree` n'est lu qu'avec les couples mode/type de git : `100644 blob`, `100755 blob`, `120000 blob`, `160000 commit` et `040000 tree`. Tout autre couple rend la revue illisible, comme un chemin annoncé par le diff et absent des deux côtés.

Une revue valide, de même identité et lisible est réutilisée. Sinon, elle est recalculée au jugement suivant de la tête. Un bilan est complet quand ses jobs sont exactement ceux de la déclaration, que chaque résultat est présent, valide, définitif et porte le dépôt, la tête, l'empreinte, le job et le `main` du bilan, et que sa conclusion concorde avec ces résultats. Un bilan complet est final : à tout nouveau jugement de la tête, au redémarrage du superviseur comme après un report, aucun job n'est relancé, quel que soit le `main` courant. Le bilan garde son `main`, et la revue manquante se calcule contre ce `main`, avec la base de fusion `merge-base(<main du bilan>, <tête>)`, même s'il n'est plus la tête de `main`. Hors bilan complet, un résultat individuel manquant ou illisible fait relancer son job, comme avant la revue : le publieur ne publie pas un bilan dont un résultat manque.

Hors bilan complet, un résultat n'est réutilisé que s'il porte le `main` du jugement en cours. Si `main` a avancé depuis, même sans changer `.aid/ci.json`, son job est relancé : le bilan, la revue et les résultats ne mélangent jamais deux `main`, et le publieur, qui exige le `main` du bilan sur chaque résultat, peut publier.

L'ancienne `_revue.json` est supprimée avant toute réécriture ; un échec de cette suppression compte comme un échec d'écriture. Si `_revue.json` ne peut pas être écrit, le superviseur le signale par un message à texte fixe et passe à la suite : le tour et les autres dépôts continuent. Si l'écriture échoue après la suppression, le fichier manque, donc rien n'est publié pour cette identité. Limite acceptée : si c'est la suppression elle-même qui échoue (par exemple attribut immuable, montage en lecture seule ou erreur d'entrée-sortie), l'ancienne revue, de même identité, reste publiable pendant le report. La tête n'est pas tenue pour terminée : elle est rejugée après le délai de réessai. Son bilan, écrit juste avant la revue, est complet : aucun job n'est relancé, même si `main` a avancé. À l'expiration de ce délai, elle repasse derrière les têtes déjà en attente au moment du report et, à ancienneté égale, derrière les têtes qui n'ont pas été reportées.

### Le verdict `aid-ci-verdict/2`

Le publieur choisit d'abord le bilan valide le plus récent de la tête, puis exige sa `_revue.json` de même identité (dépôt, tête, main, empreinte). Si elle manque ou ne correspond pas, il ne publie rien pour cette tête à ce passage, ni v1 ni v2, et jamais le verdict d'un bilan plus ancien. Le verdict v2 reprend les champs de la v1, et en ajoute trois, obligatoires :

- `revue`, la revue telle qu'elle est écrite dans `_revue.json`, sans son identité ;
- `refus` et `fusion`, qui valent `null` au 77.5.1.

La conclusion est celle du bilan, sauf quand tous les jobs sont `success` et que la revue n'est pas vide (chemins, `trop_large` ou `illisible`) : elle devient alors `action_required`. Un verdict `success` a toujours une revue vide.

Seul un `action_required` dû à `revue.chemins` peut être levé par un humain. Il se reconnaît à `revue.chemins` non vide, `trop_large` et `illisible` à `false`, et aucun job `action_required`. Un `action_required` d'un job reste une panne de l'hôte.

Le validateur partagé (`ci/verdict-depot-schema.ts`) accepte la v1 et la v2, et refuse toute clé inconnue ainsi qu'une v2 sans `revue`, `refus` ou `fusion`. AID continue de lire les verdicts v1.

## Signature du verdict (77.5.2)

### Le champ `signature`

`/etc/aid-ci/config.json` accepte un champ facultatif de premier niveau, `signature` : le chemin absolu d'une clé privée ed25519 d'OpenSSH, sans phrase de passe, distincte de la clé de l'App (le même chemin que `cle` arrête le service). Le service comme le déployeur n'acceptent, pour ce chemin, que des lettres et des chiffres ASCII et `_`, `.`, `/`, `-`, sans aucune occurrence de `..` : un chemin accepté au démarrage ne fait donc pas échouer le redéploiement.

- **`signature` absent** : le publieur des dépôts inscrits publie comme avant, sans signer. Le 77.5.2 peut donc être déployé avant la création de la clé.
- **`signature` présent** : tout verdict est signé. À chaque passage, avant toute requête, le publieur vérifie la clé : un fichier ordinaire et pas un lien symbolique, illisible par le groupe et les autres, et que `ssh-keygen -y -P '' -f <clé>` lit comme une clé `ssh-ed25519`. Une clé refusée laisse le message à texte fixe « Clé de signature des verdicts refusée : aucun verdict publié » dans le journal, et aucun verdict n'est publié pour aucun dépôt. Il n'y a jamais de repli non signé. Si la signature d'un verdict échoue, rien n'est publié pour ce dépôt à ce passage, et le passage suivant réessaie.

`ssh-keygen` (paquet `openssh-client`) est pris dans le PATH fixe du service, sans `SSH_AUTH_SOCK` ni `SSH_ASKPASS`, avec un délai borné. Il signe sur son entrée standard et rend la signature sur sa sortie standard, sans fichier temporaire.

### Le commit de verdict

Avec `signature`, le publieur détermine entièrement le commit de `refs/aid-ci/<tête>` :

- l'arbre ne contient que `100644 verdict.json` ;
- le commit n'a aucun parent ;
- l'auteur et le committer valent `aid-ci <aid-ci@aid-ci.invalid>`, datés de `juge_le` tronqué à la seconde, et non de l'instant de publication. Ce `juge_le` doit être compris entre 1970-01-01T00:00:00Z et 9999-12-31T23:59:59Z : hors de cette plage, la signature échoue pour ce dépôt, et rien n'est publié ;
- le message vaut `aid-ci <conclusion> <tête>`, sans saut de ligne final.

Le publieur signe ce commit par `ssh-keygen -Y sign -n git`, puis vérifie localement la signature rendue, sans fichier ni processus : l'armure SSHSIG doit être complète et canonique, la signature ed25519 doit être valide pour le texte du commit, et sa clé publique doit avoir l'empreinte de la clé validée. Sinon la signature échoue pour ce dépôt, et rien n'est publié. Il crée ensuite le commit par `POST /git/commits`, avec la signature et son saut de ligne final. ed25519 étant déterministe, une nouvelle tentative redonne le même commit. Il calcule lui-même les SHA du blob, de l'arbre et du commit signé, et les compare à ceux que rend GitHub. Au moindre écart, il s'arrête avant l'objet suivant : la ref n'est ni créée ni mise à jour, et le journal porte « Objet de verdict divergent pour le dépôt inscrit <id> », sans le SHA rendu.

La trace `.verdict-publie` d'une tête garde aussi `cle_signature`, l'empreinte `SHA256:…` de la clé publique qui a signé, ou `null`. Avec `signature`, un verdict n'est tenu pour déjà publié que s'il a été signé par la même clé. Activer la clé, ou en changer, republie donc une fois chaque verdict déjà publié. Une trace plus ancienne, sans ce champ, vaut non signée.

La mémoire des publications du publieur est indexée par la racine des résultats en chemin réel, liens symboliques résolus. Si cette racine ne se résout pas (`realpath` en échec), rien n'est publié pour ce dépôt à ce passage, avant toute intention et toute requête : jamais un chemin non résolu ne sert d'identité. Le journal porte le texte fixe « Racine des résultats illisible pour le dépôt inscrit <id> : verdict non publié », sans chemin ni message d'erreur système. Les autres dépôts continuent, et le passage suivant réessaie.

### Créer et activer la clé

Ce sont des gestes root de l'administrateur, dans cet ordre :

1. Créer la clé, à côté de la configuration : `ssh-keygen -t ed25519 -N '' -C aid-ci-verdict -f /etc/aid-ci/verdict_ed25519`, puis `chown aid-ci-statut /etc/aid-ci/verdict_ed25519` et `chmod 0400 /etc/aid-ci/verdict_ed25519`. Elle n'est lisible que par `aid-ci-statut`.
2. Ajouter `"signature": "/etc/aid-ci/verdict_ed25519"` à `/etc/aid-ci/config.json`.
3. Seulement ensuite, redéployer avec `installer.sh`. Le déployeur ajoute `InaccessiblePaths=-<signature>` au drop-in des unités de job et à celui de la pause, la masque aussi à la construction, et sa sonde vérifie qu'`aid-ci` ne peut pas la lire. Sans ce redéploiement, les unités de job ne masquent pas la clé : seul son mode 0400 la protège.

Avant d'activer la clé en production, refaire avec le jeton de l'App la mesure faite avec un compte utilisateur : GitHub rend-il, pour un commit signé, le SHA calculé localement, et `git verify-commit` le vérifie-t-il après un fetch ?

La clé publique, `/etc/aid-ci/verdict_ed25519.pub`, est ce qu'il faut transmettre à AID pour son `allowedSigners`. La clé privée ne quitte jamais l'hôte, et n'est transmise à personne.

### Limite connue

La signature prouve l'origine d'un verdict, pas sa fraîcheur. Qui peut écrire `refs/aid-ci/*` peut y remettre un ancien verdict signé de la même tête. Côté AID, il faut donc comparer `depot` et `tete` du verdict signé à la ref lue, et lire le verdict dans l'arbre du commit vérifié, jamais la conclusion dans le message.

## Côté AID : le mode `vps` sans Actions (77.6.3a)

Dans `~/.aid/config.yaml`, `github.depots` choisit, par dépôt `owner/repo`, la source de la condition `ci` du merge : `gh`, le rollup des checks (par défaut), ou `vps`, le verdict publié dans `refs/aid-ci/<tête>` sous l'`id` du dépôt inscrit au VPS. `aidboard` reste en `gh`. Deux dépôts ne peuvent pas partager le même `id` : la configuration est refusée. Le mode est figé au démarrage du merge, avec les signataires, l'empreinte de leur clé et la garde.

```yaml
github:
  signataires: /chemin/absolu/allowed_signers
  depots:
    exemple/b: { ci: vps, id: depot-b }
    exemple/c: { ci: vps, id: depot-c, garde: { type: aid, jusqu_au: '2027-01-08' } }
```

### `github.signataires` : le verdict signé

- Le chemin absolu d'un fichier `allowedSigners`, exigé dès qu'un dépôt est en `vps`. Le fichier est lu au chargement de la configuration : exactement une ligne utile, `<principal> namespaces="git" ssh-ed25519 <clé>`. Les commentaires (`#`) et les lignes vides sont ignorés. Un fichier absent, vide, à plusieurs entrées, ou une clé autre qu'ed25519, fait refuser la configuration.
- L'empreinte `SHA256:` de cette clé est lue une fois, au chargement, et figée jusqu'au redémarrage du daemon. À chaque vérification, AID relit le fichier : si l'empreinte relue diffère de l'empreinte figée, le verdict est `illisible` : `Clé de signature changée depuis le démarrage.` L'empreinte figée est obligatoire : absente ou vide, par exemple dans un mode figé avant l'épinglage et repris après un redémarrage, le verdict est `illisible` : `Empreinte de la clé de signature absente.`
- Rotation de la clé : AID n'accepte qu'une seule clé. Pendant le changement, tout verdict est `illisible` et le merge est refusé, il n'attend pas : un verdict signé par l'ancienne clé ne se vérifie plus avec le nouveau fichier, et le nouveau fichier ne correspond plus à l'empreinte figée. Changer la clé quand aucune boucle n'est en merge : remplacer le fichier, puis redémarrer le daemon, qui fige la nouvelle empreinte.
- AID vérifie la signature du commit de verdict après l'avoir récupéré par son SHA, avant toute lecture de son arbre. La commande est `/usr/bin/git verify-commit`, avec sur la ligne de commande `gpg.format=ssh`, `gpg.ssh.allowedSignersFile=<fichier>`, `gpg.ssh.program=/usr/bin/ssh-keygen`, `gpg.program=/usr/bin/false` et `gpg.x509.program=/usr/bin/false` : git choisit l'outil d'après la signature et non d'après `gpg.format`, donc chaque outil est imposé. L'environnement est réduit à `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` et un PATH maîtrisé, `/usr/bin:/bin`. La configuration du dépôt ne change donc rien. Le git est pris à son chemin fixe, `/usr/bin/git` (macOS et Linux), jamais dans le PATH du processus, pour toute la lecture du verdict : le contrôle du format d'objet, les deux lectures de la ref (`ls-remote`), le fetch, la vérification, les lectures d'objets (`cat-file`) et l'empreinte de la déclaration de `main`. Sa présence est vérifiée à l'entrée de la lecture, avant tout autre appel ; absent, le verdict est `illisible`, jamais `absent` : `Git du verdict introuvable.`
- Le succès exige le code 0 et l'empreinte de la clé du fichier, lue dans l'unique ligne `Good` de stdout et stderr réunis : aucune ligne, ou plus d'une, rend le verdict `illisible`, de même que toute sortie réunie qui ne contient pas exactement une empreinte `SHA256:`. Sinon, le verdict est `illisible`, jamais `absent`, avec la raison fixe `Signature du verdict invalide.` (`Signataires du verdict illisibles.` si le fichier ne se relit pas). `illisible` refuse le merge, puis escalade.
- Chaque objet lu est rattaché à son oid : `cat-file` ne recalcule pas l'empreinte d'un objet, et le clone est inscriptible. Le commit, l'arbre et le blob `verdict.json` sont lus en octets, et AID exige `sha1("<type> <taille>\0" + octets)` égal à leur oid avant toute analyse (en-têtes du commit, JSON du verdict). La taille du verdict reste contrôlée avant la lecture du blob, puis revérifiée sur les octets lus, avec un tampon de lecture borné. Un écart rend le verdict `illisible` : `Objet du verdict altéré.` La déclaration de `main` est lue de la même façon, sans `ls-tree` : le commit de `main`, son arbre racine, l'entrée `.aid` (un dossier), l'arbre `.aid`, l'entrée `ci.json` (un fichier régulier) et son blob, chaque objet rattaché à son oid avant d'être analysé. Un écart, comme une déclaration absente ou invalide, ne donne aucune empreinte, et le merge est refusé.
- Un verdict dont `juge_le` dépasse l'heure du daemon de plus de 10 minutes est `illisible`, et n'est pas mémorisé pour le contrôle du rejeu : `Verdict daté dans le futur.`
- Lu, le verdict est persisté dans la condition `ci` avec le SHA de son commit (`commit`) et l'empreinte de la clé qui l'a signé (`empreinteCle`), dans les conditions gardées avec l'étape de merge.
- Rejeu : AID retient, par dépôt et par tête, le `juge_le` le plus récent qu'il a lu dans un verdict vérifié. Ce maximum est commun à toutes les boucles : il est gardé dans l'état du daemon (table `verdicts_vps_lus`), comparé et mis à jour dans une seule transaction, et fait foi ; chaque boucle en garde aussi sa copie (`verdictsLus`), et le plus récent des deux compte. Un verdict signé plus ancien est `illisible` : `Verdict plus ancien que le dernier lu.` Le même contrôle vaut juste avant le merge : un verdict vérifié plus récent, même rouge, y est retenu et persisté avant la décision. Un verdict authentifié (signature, arbre, schéma, tête, dépôt et juge validés) fait avancer ce maximum avant la seconde lecture de la ref : si la ref a bougé entre-temps, la lecture reste `illisible`, mais un verdict plus ancien est ensuite refusé. Limite connue : un rejeu fait avant qu'AID ait authentifié le verdict plus récent passe inaperçu.
- Maximum de sécurité en mémoire : le daemon garde aussi, en mémoire, par dépôt et par tête (`<id>/<tête>`), le `juge_le` le plus récent qu'il a authentifié, partagé par toutes les boucles du processus, comme le verrou de merge. Une mémorisation l'avance d'abord, sans jamais le faire reculer, puis tente la persistance dans `verdicts_vps_lus`. Si l'écriture SQLite échoue, la lecture en cours reste `illisible`, mais la valeur reste en mémoire : la persistance est réessayée à la mémorisation suivante, et à chaque contrôle qui lit le maximum (contrôle du rejeu, dernier contrôle avant le merge) quand la mémoire dépasse la base. Ces deux contrôles retiennent le plus récent de la base et de la mémoire : un verdict déjà authentifié par une boucle protège donc les autres même si sa persistance a échoué. Limite connue : cette mémoire ne vaut que pour un seul processus daemon. Elle est perdue au redémarrage ; si la persistance n'a jamais réussi d'ici là, le verdict plus récent est oublié, et un verdict plus ancien redevient acceptable jusqu'à ce qu'AID relise le plus récent.

### Les conditions du merge en mode `vps`

- **Plus de checks requis.** AID ne lit ni la protection classique de la branche, ni les règles `required_status_checks`, ni les check runs, ni les statuts, ni le rollup : `gh pr view` ne demande pas `statusCheckRollup`. La condition `sources` reste dans la liste, vraie, avec la valeur `{ source: 'vps' }`. `boucle.checks_attendus` est sans effet. La condition `ci`, lue dans le verdict signé, garde le merge.
- **`protection`, garde `ruleset`** (par défaut, ou `garde: ruleset`). AID lit `repos/<owner>/<repo>/rules/branches/<base>`, paginé, sans droit d'admin. La condition est vraie si et seulement si les règles actives contiennent `deletion`, `non_fast_forward` et `pull_request`. Une règle manquante la rend fausse, une réponse illisible la rend `illisible`. `strict` n'est plus exigé : la condition `base`, la relecture du SHA de `main` juste avant le merge, `--match-head-commit` et le verrou de merge le remplacent. La valeur persiste `regles` et `required_approving_review_count`, sans l'exiger : au-delà de 0, chaque merge d'AID passe par le contournement de l'admin. Absente, cette valeur vaut `null` ; présente, elle doit être un entier naturel, sinon la condition est `illisible`.
- **Grafts et clones superficiels.** Si le dépôt git du clone contient `info/grafts` ou `shallow`, la condition `protection` est `illisible`, avec le texte fixe `Histoire du clone altérée : grafts ou clone superficiel.`, avant tout contrôle d'ascendance, et la condition `base` est `illisible` sans exécuter `merge-base`. Ces contrôles (`merge-base --is-ancestor`, le parcours de `main` pour `horsAid`) reçoivent `GIT_GRAFT_FILE=/dev/null` et `GIT_NO_REPLACE_OBJECTS=1`.
- **`base`, confirmée par GitHub.** Un commit réécrit avec `main` comme parent supplémentaire fait passer `merge-base --is-ancestor`. En mode `vps`, la condition `base` exige donc aussi la réponse de `gh api repos/<owner>/<repo>/compare/<main relu>...<tête>` : `behind_by` à 0 et `merge_base_commit.sha` égal au `main` relu. Une réponse en erreur, illisible ou qui dit autre chose rend `base` fausse, avec la valeur `{ sha: <main relu>, incluse: false }`, et le merge est refusé. En mode `gh`, aucun appel `compare`.
- **`protection`, garde `aid`**, pour un dépôt sans ruleset : `garde: { type: aid, jusqu_au: 'AAAA-MM-JJ' }`, en `vps` seulement, au plus tard le 2027-01-08. AID ne lit aucune règle. La condition est vraie jusqu'au jour dit inclus (date UTC), fausse ensuite. AID signale chaque commit de `main` depuis le GO qu'aucune de ses boucles n'a mergé : `horsAid` et l'alerte `Commit de main non mergé par AID.`, dans les conditions persistées et dans le journal du daemon. L'alerte ne bloque pas. Le `main` lu est d'abord récupéré par son SHA, sans ref locale ; si cette récupération ou le parcours échoue, l'alerte devient `Commits de main illisibles.`, sans rendre la condition illisible. Seuls les merges qu'AID a lancés comptent comme les siens : une marque, persistée avant `gh pr merge`, le prouve. Elle porte la tête et la tentative en cours, est remplacée par toute nouvelle tentative, et s'efface dès que la PR est relue de façon fiable ouverte ou fermée sans merge. Une PR trouvée mergée sans cette marque est consignée comme merge externe (`mergeExterne`) et reste dans `horsAid`. Parmi les merges d'AID, seuls comptent ceux du même dépôt `owner/repo` (celui de la preuve persistée de l'étape `merge`) et de la même base : un commit qu'AID n'a mergé que dans un autre dépôt, ou sur une autre base, reste dans `horsAid`. Une ancienne boucle sans cette identité persistée ne compte pas : l'alerte peut alors apparaître à tort, ce qui vaut mieux qu'une alerte perdue.
- **Juste avant `gh pr merge`**, sous le verrou, AID relit les règles (sauf en garde `aid`), la base de la PR (`baseRefName`, qui doit rester la base attendue), le SHA de `main` et le verdict signé de la tête : il doit être `success`, viser la même tête et porter l'empreinte de la déclaration du `main` relu. En garde `aid`, la date est réévaluée juste avant l'appel (`Garde aid expirée` le lendemain du jour dit). Après toutes ces lectures, immédiatement avant la marque et l'appel, AID relit le maximum partagé des verdicts lus pour cette tête : une autre boucle a pu y mémoriser entre-temps un verdict plus récent, même rouge. Ce maximum est le plus récent de la base et de la mémoire du daemon. S'il est plus récent que le verdict retenu, ou si sa lecture dans la base échoue, le merge est refusé : `Verdict plus récent connu : merge refusé.` Tout écart rend une erreur 409 à texte fixe, sans marque ni merge. Un verrou par dépôt et par base, en mémoire du daemon, tient de la relecture de `main` jusqu'à la réponse de `gh pr merge` : AID ne se double pas lui-même, à condition de n'avoir qu'un processus daemon. Ce verrou n'existe qu'en mode `vps`.
- **Après le merge**, AID lit le commit rendu. En squash, il a un seul parent, le `main` relu ; en merge, le premier parent est le `main` relu et le second la tête. Sinon, la boucle escalade en `merge_hors_base`, avec le constat `merge-hors-base : cet arbre n’a jamais été testé.` Le merge reste consigné. Après toute commande `gh pr merge` lancée, réussie ou non, AID relit la PR. Quatre issues : mergée avec un SHA de merge valide, il applique ce même contrôle ; ouverte ou fermée, le refus est définitif ; sinon (relecture en échec, JSON incomplet, état nul, mergée sans SHA valide), l'issue est inconnue, la boucle reste en `merge_en_cours` et le passage suivant réconcilie, sans conclure à un refus.
- **Erreurs externes.** Les sorties de gh et de git (stderr compris) ne sont ni persistées (`erreurMerge`, `constats`, étapes) ni journalisées : elles sont d'abord traduites en raisons fixes, `Commande GitHub en échec.` ou `Commande externe en échec.`
- En mode `gh`, rien ne change.

### Limites connues

Ces deux limites sont documentées, pas corrigées : leur traitement est reporté au 77.6.4.

- **L1, le `git` et le `gh` du PATH.** En mode `vps`, le SHA de `main` (`ls-remote origin refs/heads/main`, aux conditions et sous le verrou), le contrôle d'ascendance local et la lecture des parents après le merge passent encore par le `git` du PATH du daemon. Seule la vérification du verdict et la lecture de la déclaration de `main` prennent le git fixe. L'ascendance ne repose plus sur ce seul `git` : GitHub doit la confirmer (`compare`). Le `gh` vient lui aussi du PATH du daemon, ou d'`AID_GH_BIN`, et décide des règles de la branche, de la base de la PR, de l'ascendance confirmée et du merge lui-même. Un `git` du PATH falsifié pourrait faire comparer le verdict à un ancien `main` ; un `gh` falsifié pourrait inventer les réponses de GitHub. Le contrôle des parents après le merge peut détecter l'écart, si cette lecture, elle aussi faite par le `git` du PATH, est fiable, et seulement après le merge. Qui contrôle le PATH du daemon, ou son environnement, contrôle déjà la machine.
- **L2, la reprise PDA et un merge en vol.** Une confirmation PDA sans résultat cesse de protéger la tentative à `echeance + 120 000 ms`. Si `gh pr merge` est encore en vol à ce moment, la reprise peut escalader en `merge_refuse`, puis GitHub terminer le merge. L'attribution de ce merge et le contrôle de ses parents sont alors perdus. Ce merge n'est susceptible d'être signalé que par un prochain parcours réussi de `horsAid`, en garde `aid` seulement ; en garde `ruleset`, rien ne le signale.
