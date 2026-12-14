import errno
import os
import re
import stat
import sys
from dataclasses import dataclass


SEUIL_DISPARITIONS_POURCENT = 5


@dataclass
class Bilan:
    visitees: int = 0
    tolerees: int = 0
    retenues: int = 0


def traiter_disparition(chemin, infos_parent, proprietaire, bilan, erreur):
    if infos_parent is None or (
        infos_parent.st_uid == proprietaire and not (infos_parent.st_mode & stat.S_ISVTX)
    ):
        raise OSError(erreur.errno, erreur.strerror, chemin) from erreur
    bilan.tolerees += 1
    print(f"Disparition tolérée sous {os.fsdecode(os.path.dirname(chemin))}", file=sys.stderr)


def lire_dossier(chemin, nom, parent, peripherique, infos_parent, proprietaire, bilan):
    try:
        dossier = os.open(nom, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            infos_dossier = os.fstat(dossier)
            appareil = infos_dossier.st_dev
            if peripherique is not None and appareil != peripherique:
                raise OSError(errno.EXDEV, "périphérique changé à l'ouverture", chemin)
            with os.scandir(dossier) as entrees:
                for entree in entrees:
                    yield dossier, appareil, infos_dossier, entree
        finally:
            os.close(dossier)
    except (FileNotFoundError, NotADirectoryError) as erreur:
        traiter_disparition(chemin, infos_parent, proprietaire, bilan, erreur)
    except OSError as erreur:
        raise OSError(erreur.errno, erreur.strerror, chemin) from erreur


def est_a_masquer(infos, proprietaire):
    return (
        stat.S_ISREG(infos.st_mode)
        and infos.st_uid == proprietaire
        and infos.st_mode & (stat.S_ISUID | stat.S_ISGID)
    )


def parcourir(racine, elagues, points, proprietaire, sortie, bilan):
    nom_racine = racine.rstrip(b"/") or b"/"
    bilan.visitees += 1
    infos = os.lstat(nom_racine)
    if est_a_masquer(infos, proprietaire):
        sortie.write(racine + b"\0")
        bilan.retenues += 1
    if not stat.S_ISDIR(infos.st_mode):
        return

    pile = [(racine, lire_dossier(racine, nom_racine, None, None, None, proprietaire, bilan))]
    try:
        while pile:
            chemin, entrees = pile[-1]
            suivant = next(entrees, None)
            if suivant is None:
                pile.pop()
                continue
            dossier, peripherique, infos_parent, entree = suivant
            nom = os.fsencode(entree.name)
            enfant = os.path.join(chemin, nom)
            if enfant in elagues:
                continue
            bilan.visitees += 1
            try:
                infos = entree.stat(follow_symlinks=False)
            except (FileNotFoundError, NotADirectoryError) as erreur:
                traiter_disparition(enfant, infos_parent, proprietaire, bilan, erreur)
                continue
            except OSError as erreur:
                raise OSError(erreur.errno, erreur.strerror, enfant) from erreur
            if stat.S_ISDIR(infos.st_mode):
                if infos.st_dev != peripherique:
                    if enfant not in points:
                        raise OSError(f"frontière de périphérique sans montage : {os.fsdecode(enfant)}")
                    continue
                pile.append((enfant, lire_dossier(
                    enfant, nom, dossier, peripherique, infos_parent, proprietaire, bilan
                )))
            elif est_a_masquer(infos, proprietaire):
                sortie.write(enfant + b"\0")
                bilan.retenues += 1
    finally:
        for _, entrees in reversed(pile):
            entrees.close()


def inventorier(racine, proprietaire, sortie, bilan):
    exclus = (b"/proc", b"/sys", b"/dev", b"/run")
    types_exclus = {b"proc", b"sysfs", b"devtmpfs", b"cgroup2", b"tmpfs", b"overlay"}
    points = set(exclus)
    actifs = set()

    with open(racine + b"/proc/self/mountinfo", "rb") as inventaire:
        for ligne in inventaire:
            montage, systeme = ligne.split(b" - ", 1)
            _, _, _, _, chemin, options, *_ = montage.split()
            point = re.sub(rb"\\([0-7]{3})", lambda m: bytes([int(m[1], 8)]), chemin)
            points.add(point)
            if b"nosuid" in options.split(b",") or systeme.split()[0] in types_exclus:
                continue
            if any(point == exclu or point.startswith(exclu + b"/") for exclu in exclus):
                continue
            actifs.add(point)

    points_absolus = {racine + point for point in points}
    for point in sorted(actifs):
        # Un bind sur le même périphérique doit aussi être élagué.
        elagues = {
            racine + enfant for enfant in points
            if enfant != point and enfant.startswith(point.rstrip(b"/") + b"/")
        }
        parcourir(racine + point, elagues, points_absolus, proprietaire, sortie, bilan)


if __name__ == "__main__":
    racine, proprietaire = sys.argv[1:]
    bilan = Bilan()
    try:
        inventorier(os.fsencode(racine.rstrip("/")), int(proprietaire), sys.stdout.buffer, bilan)
    except OSError as erreur:
        sys.exit(str(erreur))
    finally:
        print(
            f"Inventaire setuid/setgid : {bilan.visitees} visitées, "
            f"{bilan.tolerees} tolérées, {bilan.retenues} retenues",
            file=sys.stderr,
        )
    if 100 * bilan.tolerees > SEUIL_DISPARITIONS_POURCENT * bilan.visitees:
        sys.exit(
            f"Inventaire setuid/setgid annulé : les disparitions dépassent "
            f"{SEUIL_DISPARITIONS_POURCENT} % des entrées visitées"
        )
