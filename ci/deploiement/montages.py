import os
import re
import stat
import sys


def lire_dossier(chemin, nom, parent, peripherique):
    try:
        dossier = os.open(nom, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            appareil = os.fstat(dossier).st_dev
            if peripherique is None or appareil == peripherique:
                with os.scandir(dossier) as entrees:
                    for entree in entrees:
                        yield dossier, appareil, entree
        finally:
            os.close(dossier)
    except (FileNotFoundError, NotADirectoryError) as erreur:
        if parent is None:
            raise OSError(erreur.errno, erreur.strerror, chemin) from erreur
    except OSError as erreur:
        raise OSError(erreur.errno, erreur.strerror, chemin) from erreur


def est_a_masquer(infos, proprietaire):
    return (
        stat.S_ISREG(infos.st_mode)
        and infos.st_uid == proprietaire
        and infos.st_mode & (stat.S_ISUID | stat.S_ISGID)
    )


def parcourir(racine, elagues, proprietaire, sortie):
    nom_racine = racine.rstrip(b"/") or b"/"
    infos = os.lstat(nom_racine)
    if est_a_masquer(infos, proprietaire):
        sortie.write(racine + b"\0")
    if not stat.S_ISDIR(infos.st_mode):
        return

    pile = [(racine, lire_dossier(racine, nom_racine, None, None))]
    try:
        while pile:
            chemin, entrees = pile[-1]
            suivant = next(entrees, None)
            if suivant is None:
                pile.pop()
                continue
            dossier, peripherique, entree = suivant
            nom = os.fsencode(entree.name)
            enfant = os.path.join(chemin, nom)
            if enfant in elagues:
                continue
            try:
                infos = entree.stat(follow_symlinks=False)
            except (FileNotFoundError, NotADirectoryError):
                continue
            except OSError as erreur:
                raise OSError(erreur.errno, erreur.strerror, enfant) from erreur
            if stat.S_ISDIR(infos.st_mode) and infos.st_dev == peripherique:
                pile.append((enfant, lire_dossier(enfant, nom, dossier, peripherique)))
            elif est_a_masquer(infos, proprietaire):
                sortie.write(enfant + b"\0")
    finally:
        for _, entrees in reversed(pile):
            entrees.close()


def inventorier(racine, proprietaire, sortie):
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

    for point in sorted(actifs):
        # Un bind sur le même périphérique doit aussi être élagué.
        elagues = {
            racine + enfant for enfant in points
            if enfant != point and enfant.startswith(point.rstrip(b"/") + b"/")
        }
        parcourir(racine + point, elagues, proprietaire, sortie)


if __name__ == "__main__":
    racine, proprietaire = sys.argv[1:]
    try:
        inventorier(os.fsencode(racine.rstrip("/")), int(proprietaire), sys.stdout.buffer)
    except OSError as erreur:
        sys.exit(str(erreur))
