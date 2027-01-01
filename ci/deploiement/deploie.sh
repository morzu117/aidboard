#!/bin/bash
set -euo pipefail

export LC_ALL=C
umask 022
racine=${AID_CI_DEPLOIE_RACINE:-}
attente=5400
uid_proprietaire=0
# 77.4.5 (D77.4-ak) : propriétaire attendu de l'enregistrement d'identité de la pause.
uid_enregistrement=0
# 77.4.5 (D77.4-am) : propriétaire attendu du binaire catatonit de Podman (root en production).
uid_catatonit=0
if (( EUID == 0 )); then
    [[ -z $racine ]] || { echo 'Racine de test interdite sous root.' >&2; exit 1; }
    export PATH=/usr/sbin:/usr/bin:/sbin:/bin
else
    [[ $racine == /* && $racine != / ]] || exit 1
    racine=$(realpath -e -- "$racine")
    [[ $racine != / ]] || exit 1
    attente=${AID_CI_DEPLOIE_ATTENTE:-5400}
    uid_proprietaire=${AID_CI_DEPLOIE_UID_PROPRIETAIRE:-0}
    [[ $uid_proprietaire =~ ^[0-9]+$ ]] || exit 1
    uid_enregistrement=${AID_CI_DEPLOIE_UID_ENREGISTREMENT:-0}
    [[ $uid_enregistrement =~ ^[0-9]+$ ]] || exit 1
    uid_catatonit=${AID_CI_DEPLOIE_UID_CATATONIT:-0}
    [[ $uid_catatonit =~ ^[0-9]+$ ]] || exit 1
fi
outils=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
cd /

etat=$racine/var/lib/aid-ci-deploie
depot=$etat/depot
installation=$racine/opt/aid-ci
version=$installation/VERSION-main
systeme=$racine/etc/systemd/system
drop_ins=$systeme/aid-ci-job@.service.d
# 77.4.5 : l'unité pause est un geste root ; son drop-in est produit ici (D77.4-ae).
unite_pause=aid-ci-podman-pause.service
drop_ins_pause=$systeme/$unite_pause.d
config=$racine/etc/aid-ci/config.json
service=aid-ci-statut.service

exec 9>"$racine/run/aid-ci-deploie.lock"
flock -x 9
# Conserve la sortie du passage quand un bloc redirige sa propre sortie.
exec 8>&1

sha=-
resultat=annulé:erreur-inattendue
travail=
nouveaux_drop_ins=
nouveaux_drop_ins_pause=
paquet=
paquet_bascule=0
drop_ins_bascules=0
drop_ins_pause_bascules=0
ancien_drop_ins=0
ancien_drop_ins_pause=0
pause_changee=0
pause_redemarree=0
ancien_paquet=0
precedent_deplace=0
statut_arrete=0
statut_relance=0
version_posee=0
marqueur_pose=0
commis=0
sans_changement=0

echanger() {
    python3 -I "$outils/echange.py" "$1" "$2"
}

terminer() {
    local code=$? retour=0 ligne
    trap - EXIT
    trap '' INT TERM
    set +e
    if (( ! commis )); then
        if (( statut_relance )); then systemctl stop "$service" || retour=1; fi
        if (( drop_ins_bascules )); then
            if (( ancien_drop_ins )); then
                echanger "$drop_ins" "$nouveaux_drop_ins" || retour=1
            else
                mv -T -- "$drop_ins" "$nouveaux_drop_ins" || retour=1
            fi
        fi
        if (( drop_ins_pause_bascules )); then
            if (( ancien_drop_ins_pause )); then
                echanger "$drop_ins_pause" "$nouveaux_drop_ins_pause" || retour=1
            else
                mv -T -- "$drop_ins_pause" "$nouveaux_drop_ins_pause" || retour=1
            fi
        fi
        if (( paquet_bascule )); then
            if (( ancien_paquet )); then
                echanger "$installation/dist-ci" "$paquet" || retour=1
            else
                mv -T -- "$installation/dist-ci" "$paquet" || retour=1
            fi
        fi
        if (( precedent_deplace && ! retour )); then
            if [[ $paquet == "$installation/dist-ci.precedent" ]]; then
                mv -T -- "$paquet" "$travail/paquet-annule" || retour=1
                if (( ! retour )); then paquet=; fi
            fi
            if (( ! retour )); then
                mv -T -- "$travail/precedent" "$installation/dist-ci.precedent" || retour=1
            fi
        fi
        if (( version_posee )); then
            if [[ -e $travail/version-avant || -L $travail/version-avant ]]; then
                mv -fT -- "$travail/version-avant" "$version" || retour=1
            else
                rm -f -- "$version" || retour=1
            fi
        fi
        if (( marqueur_pose )); then
            if [[ -e $travail/marqueur-avant || -L $travail/marqueur-avant ]]; then
                mv -fT -- "$travail/marqueur-avant" "$etat/unite-pause-appliquee" || retour=1
            else
                rm -f -- "$etat/unite-pause-appliquee" || retour=1
            fi
        fi
        if (( drop_ins_bascules )); then systemctl daemon-reload || retour=1; fi
        # La pause redémarrée sous le nouveau drop-in repart sous l'ancien, ou s'arrête sans lui.
        if (( pause_redemarree )); then
            if (( ancien_drop_ins_pause )); then
                systemctl restart "$unite_pause" || retour=1
            else
                systemctl stop "$unite_pause" || retour=1
            fi
        fi
        if (( statut_arrete && ! retour )); then systemctl start "$service" || retour=1; fi
    fi
    if (( retour )); then
        resultat=annulé:restauration-incomplète
        code=1
        printf 'Sauvegardes conservées dans %s, %s et %s\n' "$travail" "$paquet" "$nouveaux_drop_ins" >&2
        printf 'Sauvegarde du drop-in de la pause conservée dans %s\n' "$nouveaux_drop_ins_pause" >&2
    else
        if [[ -n $travail ]]; then rm -rf -- "$travail"; fi
        if [[ -n $paquet ]]; then rm -rf -- "$paquet"; fi
        if [[ -n $nouveaux_drop_ins ]]; then rm -rf -- "$nouveaux_drop_ins"; fi
        if [[ -n $nouveaux_drop_ins_pause ]]; then rm -rf -- "$nouveaux_drop_ins_pause"; fi
    fi
    ligne="$(date -u +%FT%TZ) $sha $resultat"
    printf '%s\n' "$ligne" >&8
    if (( ! sans_changement )); then
        printf '%s\n' "$ligne" >>"$etat/historique" || code=1
    fi
    printf '%s\n' "$ligne" >"$etat/dernier" || code=1
    exit "$code"
}
trap terminer EXIT
trap 'sans_changement=0; resultat=annulé:interruption; exit 1' INT TERM

annuler() {
    resultat="annulé:$1"
    exit "${2:-1}"
}

refuser() {
    resultat="refusé:$1"
    printf '%s\n' "$1" >"$etat/refus/$sha"
    exit 1
}

# La configuration appartient à l'administrateur. Le dépôt ne fournit aucun argument root.
resultat=annulé:configuration
configuration=$(python3 -I - "$config" 2>/dev/null <<'PY'
import json
import re
import sys

with open(sys.argv[1], encoding="utf-8") as fichier:
    config = json.load(fichier)
depot, cle = config["depot"], config["cle"]
if not re.fullmatch(r"https://[A-Za-z0-9.:-]+/[A-Za-z0-9_./-]+", depot):
    sys.exit(1)
if not cle.startswith("/") or any(ord(c) < 32 for c in cle):
    sys.exit(1)
# 77.5.2 (D77.5-ae) : la clé de signature des verdicts, facultative, masquée comme la clé de l'App.
signature = config.get("signature", "")
if "signature" in config and (
    not isinstance(signature, str)
    or not re.fullmatch(r"/[A-Za-z0-9_./-]+", signature)
    or ".." in signature
):
    sys.exit(1)
print(depot)
print(cle)
print(signature)
PY
)
url=${configuration%%$'\n'*}
reste=${configuration#*$'\n'}
cle=${reste%%$'\n'*}
signature=
if [[ $reste == *$'\n'* ]]; then signature=${reste#*$'\n'}; fi
resultat=annulé:lecture-de-main
tete=$(GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git -c protocol.allow=never -c protocol.https.allow=always \
    ls-remote --exit-code --refs -- "$url" refs/heads/main)
[[ $tete =~ ^([0-9a-f]{40})$'\t'refs/heads/main$ ]] || annuler référence-invalide
sha=${BASH_REMATCH[1]}
# 77.4.5 (D77.4-af) : l'unité pause est un geste root. Son absence est un état de l'hôte, et non
# de la tête : le refus n'est pas mémorisé, et un passage qui le répète laisse l'historique intact.
# Review Codex, constat 4 : ce contrôle passe avant toute sortie anticipée.
if [[ ! -f $systeme/$unite_pause ]]; then
    resultat=refusé:unité-pause-absente
    if [[ -f $etat/dernier && $(<"$etat/dernier") == *" $sha $resultat" ]]; then
        sans_changement=1
    fi
    exit 1
fi
# D77.4-am : le binaire catatonit de Podman sur l'hôte, que l'unité pause exige comme exécutable
# du processus pause. Premier fichier ordinaire, sans lien sur son chemin, propriété de root et
# non modifiable par d'autres. Absent, c'est un état de l'hôte : refus non mémorisé.
catatonit=
for candidat in /usr/libexec/podman/catatonit /usr/lib/podman/catatonit /usr/bin/catatonit; do
    if [[ -f $racine$candidat && ! -L $racine$candidat &&
        $(realpath -e -- "$racine$candidat") == "$racine$candidat" &&
        $(stat -c %u -- "$racine$candidat") == "$uid_catatonit" ]] &&
        # Review Codex 2, constat 5 : exécutable par tous (S_IXOTH), sinon Podman passe au suivant.
        (( (8#$(stat -c %a -- "$racine$candidat") & 8#001) != 0 )) &&
        (( (8#$(stat -c %a -- "$racine$candidat") & 8#022) == 0 )); then
        catatonit=$candidat
        break
    fi
done
if [[ -z $catatonit ]]; then
    resultat=refusé:catatonit-absent
    if [[ -f $etat/dernier && $(<"$etat/dernier") == *" $sha $resultat" ]]; then
        sans_changement=1
    fi
    exit 1
fi
if [[ -f $drop_ins/60-hote.conf && -f $version && $(<"$version") == "$sha" ]] &&
    [[ -f $drop_ins_pause/60-hote.conf ]] &&
    # Constat 4 : l'unité pause et son drop-in sont ceux du marqueur appliqué, sinon bascule.
    [[ $(ls -A -- "$drop_ins_pause") == 60-hote.conf ]] &&
    grep -Fxq "Environment=AID_CI_CATATONIT=$catatonit" "$drop_ins_pause/60-hote.conf" &&
    cat -- "$systeme/$unite_pause" "$drop_ins_pause/60-hote.conf" |
    cmp -s -- - "$etat/unite-pause-appliquee" &&
    grep -Fxq 'ReadOnlyPaths=-/var/lib/aid-ci-remise' "$drop_ins/60-hote.conf" &&
    grep -Fxq 'ReadOnlyPaths=-/var/lib/aid-ci-remise' "$drop_ins_pause/60-hote.conf" &&
    grep -Fxq 'ProtectSystem=strict' "$drop_ins/60-hote.conf" &&
    # 77.5.2 (N5) : une signature ajoutée après l'installation fait redéployer, pour la masquer.
    { [[ -z $signature ]] ||
        { grep -Fxq "InaccessiblePaths=-$signature" "$drop_ins/60-hote.conf" &&
            grep -Fxq "InaccessiblePaths=-$signature" "$drop_ins_pause/60-hote.conf"; }; }; then
    resultat=installé
    sans_changement=1
    exit 0
fi
if [[ -f $etat/refus/$sha ]]; then
    resultat="refusé:$(<"$etat/refus/$sha")"
    sans_changement=1
    exit 1
fi

resultat=annulé:construction
cle_systemd=${cle//\\/\\\\}
cle_systemd=${cle_systemd//\"/\\\"}
masque_signature=()
if [[ -n $signature ]]; then masque_signature=(-p "InaccessiblePaths=\"-$signature\""); fi
systemd-run --quiet --wait --pipe --collect --unit=aid-ci-deploie-construction.service \
    -p User=aid-ci-deploie -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
    -p ReadWritePaths="$etat" -p NoNewPrivileges=yes \
    -p 'InaccessiblePaths=/etc/aid-ci /var/lib/aid-ci-statut' \
    -p "InaccessiblePaths=\"-$cle_systemd\"" ${masque_signature[@]+"${masque_signature[@]}"} \
    -p MemoryMax=4G -p RuntimeMaxSec=20min \
    --setenv=PATH=/opt/aid-ci/node/bin:/usr/bin:/bin --setenv=GIT_TERMINAL_PROMPT=0 \
    /bin/bash -euo pipefail -c '
        cd "$1"
        find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
        git clone --no-checkout --single-branch --branch main -- "$2" .
        git checkout --detach "$3"
        [[ $(git rev-parse HEAD) == "$3" ]]
        export npm_config_cache="$PWD/.cache-npm"
        npm ci
        npm run build:ci
    ' construction "$depot" "$url" "$sha" </dev/null >/dev/null 2>&1

resultat=annulé:préparation
travail=$(mktemp -d "$installation/.deploiement.XXXXXX")
nouveaux_drop_ins=$(mktemp -d "$systeme/.aid-ci-job.XXXXXX")
chmod 0755 "$nouveaux_drop_ins"
paquet="$installation/dist-ci.$sha"
mkdir -m 0755 -- "$paquet" || { paquet=; annuler paquet-déjà-présent; }
durcissement=$nouveaux_drop_ins/50-durcissement.conf
if ! raison=$(python3 -I "$outils/artefacts.py" "${racine:-/}" "$depot" "$paquet" "$durcissement"); then
    refuser "${raison:-validation-impossible}"
fi

resultat=annulé:inventaire-de-l-hôte
uid=$(id -u aid-ci)
[[ $uid =~ ^[0-9]+$ && $uid != 0 ]]
# 77.4.5 (D77.4-aq) : le gid d'aid-ci, pour lire pause.pid sous aid-ci ; jamais 0.
gid=$(id -g aid-ci)
[[ $gid =~ ^[1-9][0-9]*$ ]]
runtime=/run/user/$uid
IFS=: read -r _ _ _ _ _ domicile _ < <(getent passwd aid-ci-statut)
chemin_sur() {
    [[ $1 =~ ^/[a-zA-Z0-9_./-]+$ && $1 != *..* ]]
}
chemin_sur "$domicile"
python3 -I "$outils/montages.py" "$racine" "$uid_proprietaire" | sort -zu >"$travail/setuid"
hote=$nouveaux_drop_ins/60-hote.conf
{
    printf '[Service]\nProtectSystem=strict\nProtectHome=tmpfs\nPrivateTmp=yes\nReadWritePaths=/var/lib/aid-ci\n'
    printf 'BindPaths=%s\nReadWritePaths=%s\nInaccessiblePaths=%s\n' \
        "$runtime" "$runtime" "$domicile"
    if [[ $domicile != /var/lib/aid-ci-statut ]]; then
        printf "InaccessiblePaths=-/var/lib/aid-ci-statut\n"
    fi
    printf "ReadOnlyPaths=-/var/lib/aid-ci-remise\n"
    while IFS= read -r -d '' fichier; do
        fichier=${fichier#"$racine"}
        case "$fichier" in
            /usr/bin/newuidmap|/usr/bin/newgidmap|/bin/newuidmap|/bin/newgidmap) continue ;;
        esac
        chemin_sur "$fichier" || annuler chemin-setuid-non-représentable
        printf 'InaccessiblePaths=-%s\n' "$fichier"
    done <"$travail/setuid"
    if [[ -n $signature ]]; then printf 'InaccessiblePaths=-%s\n' "$signature"; fi
} >"$hote"

# 77.4.5 (D77.4-ae) : le drop-in de la pause reprend les lignes du job sans PrivateTmp. Les
# conteneurs vivent dans l'espace de montage de la pause : tout ce qu'ils montent ou écrivent
# (/var/lib/aid-ci, le runtime) y est en écriture. L'UID d'aid-ci vient de l'hôte.
nouveaux_drop_ins_pause=$(mktemp -d "$systeme/.aid-ci-pause.XXXXXX")
chmod 0755 "$nouveaux_drop_ins_pause"
hote_pause=$nouveaux_drop_ins_pause/60-hote.conf
{
    printf '[Unit]\nAfter=user-runtime-dir@%s.service\nRequires=user-runtime-dir@%s.service\n' \
        "$uid" "$uid"
    # D77.4-ao : le gestionnaire utilisateur d'aid-ci crée le scope podman-pause-*.scope à
    # chaque boot. Wants= et non Requires=.
    printf 'Wants=user@%s.service\nAfter=user@%s.service\n' "$uid" "$uid"
    grep -vFx 'PrivateTmp=yes' "$hote"
    printf 'Environment=XDG_RUNTIME_DIR=%s\nEnvironment=AID_CI_UID=%s\n' "$runtime" "$uid"
    printf 'Environment=AID_CI_GID=%s\n' "$gid"
    printf 'Environment=AID_CI_CATATONIT=%s\n' "$catatonit"
} >"$hote_pause"
# D77.4-af : la pause ne redémarre que si son drop-in ou son unité a changé. L'unité appliquée
# est gardée dans l'état du déployeur après chaque redémarrage réussi.
# Constat 4 : le marqueur porte l'unité et son drop-in appliqués, comparés octet à octet.
cat -- "$systeme/$unite_pause" "$hote_pause" >"$travail/unite-pause"
if ! [[ -d $drop_ins_pause && $(ls -A -- "$drop_ins_pause") == 60-hote.conf &&
    $(<"$drop_ins_pause/60-hote.conf") == "$(<"$hote_pause")" ]] ||
    ! cmp -s -- "$travail/unite-pause" "$etat/unite-pause-appliquee"; then
    pause_changee=1
fi

jobs_actifs() {
    systemctl list-units --no-legend --plain --no-pager \
        --state=active,activating,deactivating,reloading 'aid-ci-job@*.service'
}
echeance=$((SECONDS + attente))
while :; do
    jobs=$(jobs_actifs) || annuler état-des-jobs-inconnu
    [[ -n $jobs ]] || break
    restant=$((echeance - SECONDS))
    (( restant > 0 )) || annuler jobs-actifs 0
    sleep "$((restant < 15 ? restant : 15))"
done

resultat=annulé:bascule
etat_service=$(systemctl show --property=ActiveState --value "$service")
case "$etat_service" in
    active|activating|reloading) statut_arrete=1 ;;
    inactive|failed) ;;
    *) annuler état-du-superviseur-inconnu ;;
esac
systemctl stop "$service"
jobs=$(jobs_actifs) || annuler état-des-jobs-inconnu
[[ -z $jobs ]] || annuler jobs-actifs 0

if [[ -e $installation/dist-ci ]]; then
    ancien_paquet=1
    echanger "$paquet" "$installation/dist-ci"
else
    mv -T -- "$paquet" "$installation/dist-ci"
fi
paquet_bascule=1
if [[ -d $drop_ins ]]; then
    ancien_drop_ins=1
    echanger "$nouveaux_drop_ins" "$drop_ins"
else
    mv -T -- "$nouveaux_drop_ins" "$drop_ins"
fi
drop_ins_bascules=1
if [[ -d $drop_ins_pause ]]; then
    ancien_drop_ins_pause=1
    echanger "$nouveaux_drop_ins_pause" "$drop_ins_pause"
else
    mv -T -- "$nouveaux_drop_ins_pause" "$drop_ins_pause"
fi
drop_ins_pause_bascules=1
systemctl daemon-reload
# D77.4-af : aucun job n'est actif et le superviseur, seul à en démarrer, est arrêté. Requires=
# propagerait aux jobs l'arrêt et le redémarrage de la pause.
if (( pause_changee )); then
    pause_redemarree=1
    systemctl restart "$unite_pause"
fi

resultat=annulé:sonde
declare -A proprietes=()
cat "$drop_ins/50-durcissement.conf" "$drop_ins/60-hote.conf" >"$travail/proprietes"
while IFS='=' read -r option valeur; do
    case "$option" in
        ''|'#'*|'[Service]') ;;
        BindPaths|ReadWritePaths|ReadOnlyPaths|InaccessiblePaths)
            proprietes[$option]="${proprietes[$option]:+${proprietes[$option]} }$valeur" ;;
        *) proprietes[$option]=$valeur ;;
    esac
done <"$travail/proprietes"
arguments=()
for option in "${!proprietes[@]}"; do
    arguments+=(-p "$option=${proprietes[$option]}")
done
# 77.5.2 (D77.5-ak) : chaque refus de lisibilité est explicite. Sous `set -e`, une commande
# précédée de `!` n'arrête jamais le script : seul le statut de la dernière compterait.
systemd-run --quiet --wait --pipe --collect -p User=aid-ci "${arguments[@]}" \
    /bin/bash -euo pipefail -c '
        identite=$(unshare --user --map-auto --map-root-user id -u)
        [[ $identite == 0 ]]
        test -w "$1"
        if test -r "$2"; then exit 1; fi
        if [[ -n ${3:-} ]] && test -r "$3"; then exit 1; fi
    ' sonde "$runtime" "$cle" ${signature:+"$signature"} </dev/null >/dev/null 2>&1

# 77.4.5 (D77.4-ak) : le processus pause est celui que son unité a enregistré dans un fichier
# de root : même pid, même starttime (champ 22 de stat), uid réel d'aid-ci, et son /tmp. Égalité
# exacte partout ; tout ce qui est illisible annule.
identite_pause=$racine/run/aid-ci-pause/identite
[[ -f $identite_pause && ! -L $identite_pause ]] || annuler sonde
[[ $(stat -c %u -- "$identite_pause") == "$uid_enregistrement" ]] || annuler sonde
enregistrement=
{ IFS= read -r -d '' enregistrement || true; } <"$identite_pause" || annuler sonde
[[ $enregistrement =~ ^([1-9][0-9]*)\ ([1-9][0-9]*)$'\n'$ ]] || annuler sonde
pid_pause=${BASH_REMATCH[1]}
debut_pause=${BASH_REMATCH[2]}
# Constats 3 et 8 : pause.pid, contrôlé par aid-ci, se lit comme dans l'unité. Fichier ordinaire
# et pas un lien, 32 octets au plus sous timeout 5, un pid décimal suivi au plus d'un saut de ligne.
fichier_pid=$racine$runtime/libpod/tmp/pause.pid
# Review Codex 2, constat 4 : ouvert sans suivre de lien, puis vérifié sur le descripteur ouvert.
# D77.4-aq : ouvert sous l'uid et le gid d'aid-ci, sans groupes supplémentaires : root n'ouvre
# rien sous /run/user/<uid>/libpod. Un échec de la délégation annule, sans relecture en root.
# Sous une racine de test, le PATH fournit le faux setpriv ; sous root, il est fixé (en tête).
octets_pid=$(setpriv --reuid="$uid" --regid="$gid" --clear-groups timeout 5 python3 -I -c 'import os, stat, sys; fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC); stat.S_ISREG(os.fstat(fd).st_mode) or sys.exit(1); d = os.read(fd, 33); len(d) <= 32 or sys.exit(1); sys.stdout.buffer.write(d)' "$fichier_pid" | od -An -v -w64 -tu1) || annuler sonde
read -r -a liste_pid <<<"$octets_pid"
pid_lu=
for i in "${!liste_pid[@]}"; do
    if [[ ${liste_pid[i]} =~ ^(4[89]|5[0-7])$ ]]; then
        pid_lu+=$((liste_pid[i] - 48))
    elif [[ ${liste_pid[i]} != 10 || $i -ne $((${#liste_pid[@]} - 1)) ]]; then
        annuler sonde
    fi
done
[[ $pid_lu =~ ^[1-9][0-9]{0,9}$ && $pid_lu == "$pid_pause" ]] || annuler sonde
stat_pause=
{ IFS= read -r -d '' stat_pause || true; } <"$racine/proc/$pid_pause/stat" || annuler sonde
[[ $stat_pause == *') '* ]] || annuler sonde
read -r -a champs_pause <<<"${stat_pause##*) }"
[[ ${champs_pause[19]:-} == "$debut_pause" ]] || annuler sonde
uid_reel=
while read -r cle_status valeur_status _; do
    if [[ $cle_status == Uid: ]]; then uid_reel=$valeur_status; fi
done <"$racine/proc/$pid_pause/status" || annuler sonde
[[ $uid_reel == "$uid" ]] || annuler sonde
[[ -d $racine/proc/$pid_pause/root/tmp ]] || annuler sonde

resultat=annulé:finalisation
if (( ancien_paquet )); then
    if [[ -e $installation/dist-ci.precedent ]]; then
        mv -T -- "$installation/dist-ci.precedent" "$travail/precedent"
        precedent_deplace=1
    fi
    mv -T -- "$paquet" "$installation/dist-ci.precedent"
    paquet=$installation/dist-ci.precedent
fi
printf '%s\n' "$sha" >"$travail/VERSION-main"
if [[ -e $version || -L $version ]]; then
    cp -P -- "$version" "$travail/version-avant"
fi
mv -fT -- "$travail/VERSION-main" "$version"
version_posee=1
if (( statut_arrete )); then
    statut_relance=1
    systemctl start "$service"
fi
# Constat 5 : le marqueur de la pause n'est publié qu'ici, sondes passées. Une annulation le
# laisse tel quel : le passage suivant redémarre encore la pause.
if (( pause_changee )); then
    # Review Codex 2, constat 3 : l'ancien marqueur, ou son absence, est sauvegardé et restauré
    # comme le reste. Le drapeau précède le renommage : un TERM qui suit le renommage le trouve.
    if [[ -e $etat/unite-pause-appliquee || -L $etat/unite-pause-appliquee ]]; then
        cp -P -- "$etat/unite-pause-appliquee" "$travail/marqueur-avant"
    fi
    marqueur_pose=1
    mv -fT -- "$travail/unite-pause" "$etat/unite-pause-appliquee"
fi
commis=1
paquet=
resultat=installé
