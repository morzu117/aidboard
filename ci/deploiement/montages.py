import os
import re
import subprocess
import sys


racine, proprietaire = sys.argv[1:]
racine = os.fsencode(racine)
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
    commande = [b"find", racine + point, "-xdev", "-ignore_readdir_race"]
    # Un bind du même système de fichiers franchit le filtre -xdev.
    # Chaque montage retenu est parcouru séparément avec ses propres options.
    for enfant in sorted(points):
        if enfant != point and enfant.startswith(point.rstrip(b"/") + b"/"):
            motif = re.sub(rb"([\\*?\[])", rb"\\\1", racine + enfant)
            commande.extend(["-path", motif, "-prune", "-o"])
    commande.extend([
        "-type", "f", "-user", proprietaire, "(", "-perm", "-4000",
        "-o", "-perm", "-2000", ")", "-print0",
    ])
    subprocess.run(commande, check=True)
