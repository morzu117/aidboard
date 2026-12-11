#!/bin/bash
set -euo pipefail

export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
umask 022
[[ $EUID == 0 && $# == 1 && -z ${AID_CI_DEPLOIE_RACINE:-} ]] || {
    echo 'Usage en root : installer.sh <clone vérifié de main>' >&2
    exit 1
}
if id debian >/dev/null 2>&1; then
    if id -nG debian | grep -qw sudo || sudo -l -U debian >/dev/null 2>&1; then
        echo 'Le compte des agents a encore sudo.' >&2
        exit 1
    fi
fi
source_deploiement=$(realpath -e -- "$1/ci/deploiement")
installation=/opt/aid-ci-deploie
etat=/var/lib/aid-ci-deploie
compte=aid-ci-deploie
unites=/etc/systemd/system
timer=aid-ci-deploie.timer

# Une mise à jour du déployeur se fait également par ce geste manuel.
if [[ -f $unites/$timer ]]; then systemctl stop "$timer"; fi
exec 9>/run/aid-ci-deploie.lock
flock -x 9
if ! getent passwd "$compte" >/dev/null; then
    useradd --system --user-group --no-create-home --home-dir "$etat" \
        --shell /usr/sbin/nologin "$compte"
fi
IFS=: read -r _ _ uid gid _ domicile shell < <(getent passwd "$compte")
[[ $uid =~ ^[0-9]+$ && $uid != 0 && $gid =~ ^[0-9]+$ && $gid != 0 ]]
[[ $domicile == "$etat" && $shell == /usr/sbin/nologin ]]
[[ $uid != "$(id -u aid-ci)" && $uid != "$(id -u aid-ci-statut)" ]]
[[ $(id -nG "$compte") == "$compte" ]]

install -d -o root -g root -m 0755 "$installation" "$etat" "$etat/refus"
install -d -o "$compte" -g "$compte" -m 0700 "$etat/depot"
touch "$etat/historique"
chown root:root "$etat/historique"
chmod 0644 "$etat/historique"
for fichier in deploie.sh installer.sh; do
    install -o root -g root -m 0755 "$source_deploiement/$fichier" "$installation/$fichier"
done
for fichier in artefacts.py echange.py montages.py aid-ci-deploie.service aid-ci-deploie.timer; do
    install -o root -g root -m 0644 "$source_deploiement/$fichier" "$installation/$fichier"
done
install -o root -g root -m 0644 "$installation/aid-ci-deploie.service" "$unites/"
install -o root -g root -m 0644 "$installation/$timer" "$unites/"

superviseur=aid-ci-statut.service
systemctl daemon-reload
systemctl stop "$superviseur"
exec 9>&-
code=0
systemctl start aid-ci-deploie.service || code=$?
echo 'Résultat du premier passage et de la sonde'
resultat=$(tail -n 1 -- "$etat/historique")
printf '%s\n' "$resultat"
if (( code == 0 )) && [[ $resultat == *' installé' ]]; then
    if systemctl is-enabled --quiet "$superviseur"; then
        systemctl start "$superviseur" || code=$?
    fi
else
    echo 'Le premier passage a échoué. Le superviseur reste arrêté.'
    if (( code == 0 )); then code=1; fi
fi
echo 'État du superviseur'
systemctl is-active "$superviseur" || true
systemctl enable --now "$timer"
exit "$code"
