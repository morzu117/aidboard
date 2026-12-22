"""Copie bornée et validation des données du dépôt, sans suivre de liens."""

import os
from pathlib import Path
import re
import shutil
import stat
import sys

FICHIERS = (
    "Containerfile",
    "Containerfile.labo",
    "Containerfile.node",
    "Containerfile.python",
    "Containerfile.e2e",
    "docker-imbrique",
    "lanceur.mjs",
    "seccomp.json",
    "statut.mjs",
)
DROP_IN = "50-durcissement.conf"
OPTIONS = {
    "ProtectSystem": r"strict",
    "ProtectHome": r"tmpfs|yes|read-only",
    "PrivateTmp": r"yes",
    "MemoryAccounting": r"yes|no",
    "TasksAccounting": r"yes|no",
    "CPUAccounting": r"yes|no",
    "MemoryMax": r"[0-9]+[KMG]?",
    "MemoryHigh": r"[0-9]+[KMG]?",
    "TasksMax": r"[0-9]+[KMG]?",
    "CPUQuota": r"[0-9]+%",
    "RuntimeMaxSec": (
        r"[0-9]+(?:\.[0-9]+)?(?:us|ms|s|min|h|d|w|month|y)?"
        r"(?: [0-9]+(?:\.[0-9]+)?(?:us|ms|s|min|h|d|w|month|y))*"
    ),
}
CHEMINS = {"ReadWritePaths", "BindPaths", "InaccessiblePaths", "ReadOnlyPaths"}


def copier(source, destination, limite, mode):
    dossier = os.open("/", os.O_PATH | os.O_DIRECTORY)
    try:
        for composant in source.parts[1:-1]:
            suivant = os.open(
                composant, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dossier
            )
            os.close(dossier)
            dossier = suivant
        # O_PATH permet de vérifier le type avant toute ouverture en lecture.
        entree = os.open(source.name, os.O_PATH | os.O_NOFOLLOW, dir_fd=dossier)
        try:
            info = os.fstat(entree)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError(f"fichier irrégulier ({source.name})")
            with open(f"/proc/self/fd/{entree}", "rb") as lecture:
                with destination.open("xb") as ecriture:
                    shutil.copyfileobj(_LectureBornee(lecture, limite), ecriture)
        finally:
            os.close(entree)
    except OSError as erreur:
        raise ValueError(f"fichier inaccessible ({source.name})") from erreur
    finally:
        os.close(dossier)
    destination.chmod(mode)


class _LectureBornee:
    def __init__(self, fichier, limite):
        self.fichier = fichier
        self.restant = limite

    def read(self, taille):
        bloc = self.fichier.read(min(taille, self.restant + 1))
        self.restant -= len(bloc)
        if self.restant < 0:
            raise ValueError("fichier trop volumineux")
        return bloc


def verifier_chemins(cle, valeur, racine):
    for chemin in valeur.split(" "):
        if not re.fullmatch(r"-?/[A-Za-z0-9_./-]*", chemin) or ".." in chemin:
            raise ValueError("chemin invalide")
        absolu = chemin.removeprefix("-")
        if str(Path(absolu)) != absolu or "/./" in absolu or absolu.endswith("/."):
            raise ValueError("chemin invalide")
        if cle in {"ReadWritePaths", "BindPaths"}:
            base = "/var/lib/aid-ci"
            if absolu != base and not absolu.startswith(base + "/"):
                raise ValueError("chemin hors du domicile des jobs")
            # Un chemin de montage ne doit pas pouvoir être redirigé par aid-ci.
            courant = racine
            for composant in Path(absolu).parts[1:]:
                parent = courant.lstat()
                courant = courant / composant
                info = courant.lstat()
                if (
                    parent.st_uid != os.geteuid()
                    or parent.st_mode & 0o022
                    or not stat.S_ISDIR(info.st_mode)
                ):
                    raise ValueError("chemin de montage modifiable")



def valider(fichier, racine):
    with fichier.open(encoding="utf-8", newline="") as lecture:
        contenu = lecture.read()
    if any(ord(c) < 32 and c not in "\t\n" for c in contenu):
        raise ValueError("caractère de contrôle")
    section = False
    lignes = []
    for ligne in contenu.removesuffix("\n").split("\n"):
        ligne = ligne.strip(" \t")
        if not ligne or ligne.startswith("#"):
            if ligne.endswith("\\"):
                raise ValueError("continuation interdite")
            lignes.append(ligne)
            continue
        if ligne == "[Service]" and not section:
            section = True
            lignes.append(ligne)
            continue
        cle, separateur, valeur = ligne.partition("=")
        if not section or not separateur:
            raise ValueError("section ou directive invalide")
        if cle in CHEMINS:
            valeur = re.sub(r"[ \t]+", " ", valeur.strip(" \t"))
            verifier_chemins(cle, valeur, racine)
        elif cle not in OPTIONS or not re.fullmatch(OPTIONS[cle], valeur):
            raise ValueError("directive ou valeur interdite")
        if cle == "TasksMax" and valeur[-1] in "KMG":
            exposant = "KMG".index(valeur[-1]) + 1
            valeur = str(int(valeur[:-1]) * 1024**exposant)
        lignes.append(f"{cle}={valeur}")
    if not section:
        raise ValueError("section Service absente")
    fichier.write_text("\n".join(lignes) + "\n", encoding="utf-8")


def preparer(racine, depot, paquet, drop_in):
    for nom in FICHIERS:
        copier(depot / "dist-ci" / nom, paquet / nom, 32 * 1024**2,
               0o755 if nom == "docker-imbrique" else 0o644)
    copier(depot / "ci/systemd/aid-ci-job@.service.d" / DROP_IN, drop_in, 64 * 1024, 0o644)
    valider(drop_in, racine)


if __name__ == "__main__":
    try:
        preparer(*map(Path, sys.argv[1:]))
    except (ValueError, OSError) as erreur:
        print(str(erreur) if type(erreur) is ValueError else "drop-in illisible ou chemin absent")
        sys.exit(1)
