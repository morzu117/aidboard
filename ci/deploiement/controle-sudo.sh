#!/bin/bash
set -euo pipefail

refuser() {
    echo 'Le compte des agents a encore sudo.' >&2
    exit 1
}

[[ $# == 1 && -n $1 ]] || refuser
compte=$1
if id -- "$compte" >/dev/null 2>&1; then
    groupes=$(id -nG -- "$compte" 2>/dev/null) || refuser
    [[ -n $groupes && " $groupes " != *' sudo '* ]] || refuser
else
    [[ $? == 1 ]] || refuser
    exit 0
fi

command -v sudo >/dev/null || exit 0
sortie=$(LC_ALL=C sudo -l -U "$compte" 2>&1) || refuser
[[ $sortie != *'may run the following commands'* ]] || refuser
[[ $'\n'$sortie == *$'\n'"User $compte is not allowed to run sudo on "* ]] || refuser
