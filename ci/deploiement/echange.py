import ctypes
import os
import sys


AT_FDCWD = -100
RENAME_EXCHANGE = 2

gauche, droite = sys.argv[1:]
renommer = ctypes.CDLL("libc.so.6", use_errno=True).renameat2
renommer.argtypes = [
    ctypes.c_int,
    ctypes.c_char_p,
    ctypes.c_int,
    ctypes.c_char_p,
    ctypes.c_uint,
]
renommer.restype = ctypes.c_int

if renommer(AT_FDCWD, os.fsencode(gauche), AT_FDCWD, os.fsencode(droite), RENAME_EXCHANGE):
    sys.exit(f"Échange atomique de {gauche} et {droite} : {os.strerror(ctypes.get_errno())}")
