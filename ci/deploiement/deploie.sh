#!/bin/bash
set -euo pipefail

export LC_ALL=C
umask 022
racine=${AID_CI_DEPLOIE_RACINE:-}
attente=5400
uid_proprietaire=0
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
fi
outils=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
cd /

etat=$racine/var/lib/aid-ci-deploie
depot=$etat/depot
installation=$racine/opt/aid-ci
version=$installation/VERSION-main
systeme=$racine/etc/systemd/system
drop_ins=$systeme/aid-ci-job@.service.d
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
paquet=
paquet_bascule=0
drop_ins_bascules=0
ancien_drop_ins=0
ancien_paquet=0
precedent_deplace=0
statut_arrete=0
statut_relance=0
version_posee=0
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
        if (( drop_ins_bascules )); then systemctl daemon-reload || retour=1; fi
        if (( statut_arrete && ! retour )); then systemctl start "$service" || retour=1; fi
    fi
    if (( retour )); then
        resultat=annulé:restauration-incomplète
        code=1
        printf 'Sauvegardes conservées dans %s, %s et %s\n' "$travail" "$paquet" "$nouveaux_drop_ins" >&2
    else
        if [[ -n $travail ]]; then rm -rf -- "$travail"; fi
        if [[ -n $paquet ]]; then rm -rf -- "$paquet"; fi
        if [[ -n $nouveaux_drop_ins ]]; then rm -rf -- "$nouveaux_drop_ins"; fi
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
print(depot)
print(cle)
PY
)
url=${configuration%%$'\n'*}
cle=${configuration#*$'\n'}
resultat=annulé:lecture-de-main
tete=$(GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git -c protocol.allow=never -c protocol.https.allow=always \
    ls-remote --exit-code --refs -- "$url" refs/heads/main)
[[ $tete =~ ^([0-9a-f]{40})$'\t'refs/heads/main$ ]] || annuler référence-invalide
sha=${BASH_REMATCH[1]}
if [[ -f $drop_ins/60-hote.conf && -f $version && $(<"$version") == "$sha" ]] &&
    grep -Fxq 'ProtectSystem=strict' "$drop_ins/60-hote.conf"; then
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
systemd-run --quiet --wait --pipe --collect --unit=aid-ci-deploie-construction.service \
    -p User=aid-ci-deploie -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
    -p ReadWritePaths="$etat" -p NoNewPrivileges=yes \
    -p 'InaccessiblePaths=/etc/aid-ci /var/lib/aid-ci-statut' \
    -p "InaccessiblePaths=\"-$cle_systemd\"" \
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
    while IFS= read -r -d '' fichier; do
        fichier=${fichier#"$racine"}
        case "$fichier" in
            /usr/bin/newuidmap|/usr/bin/newgidmap|/bin/newuidmap|/bin/newgidmap) continue ;;
        esac
        chemin_sur "$fichier" || annuler chemin-setuid-non-représentable
        printf 'InaccessiblePaths=-%s\n' "$fichier"
    done <"$travail/setuid"
} >"$hote"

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
systemctl daemon-reload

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
systemd-run --quiet --wait --pipe --collect -p User=aid-ci "${arguments[@]}" \
    /bin/bash -euo pipefail -c '
        identite=$(unshare --user --map-auto --map-root-user id -u)
        [[ $identite == 0 ]]
        test -w "$1"
        ! test -r "$2"
    ' sonde "$runtime" "$cle" </dev/null >/dev/null 2>&1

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
commis=1
paquet=
resultat=installé
