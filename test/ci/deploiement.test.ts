import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../ci/deploiement/deploie.sh', import.meta.url));
const tete = 'a'.repeat(40);
const ancienneTete = 'b'.repeat(40);
const installation = 'opt/aid-ci';
const etat = 'var/lib/aid-ci-deploie';
const depot = `${etat}/depot`;
const dropIns = 'etc/systemd/system/aid-ci-job@.service.d';
const durcissement = '50-durcissement.conf';
const fichierDepot = `${depot}/ci/systemd/aid-ci-job@.service.d/${durcissement}`;
// 77.4.5 : l'unité pause, geste root, et son drop-in produit par deploie.sh (D77.4-ae).
const unitePause = 'etc/systemd/system/aid-ci-podman-pause.service';
const dropInsPause = `${unitePause}.d`;
const pidPause = 'run/user/1234/libpod/tmp/pause.pid';
// D77.4-ak : l'enregistrement `<pid> <starttime>` écrit par l'unité, relu par la sonde sous la
// racine, contre /proc/<pid>/stat (starttime au champ 22) et /proc/<pid>/status (Uid: réel).
const identitePause = 'run/aid-ci-pause/identite';
const statPause = (pid: string, debut = '987654') =>
  `${pid} (catatonit) S 1 ${pid} ${pid} 0 -1 4194560 104 0 0 0 0 0 0 0 20 0 1 0 ${debut} 2232320 52\n`;
const statusPause = (pid: string, uidReel = '1234') =>
  `Name:\tcatatonit\nPid:\t${pid}\nUid:\t${uidReel}\t1234\t1234\t1234\nGid:\t1234\t1234\t1234\t1234\n`;
const paquet = [
  'Containerfile',
  'Containerfile.labo',
  'Containerfile.node',
  'Containerfile.python',
  'Containerfile.e2e',
  'docker-imbrique',
  'lanceur.mjs',
  'seccomp.json',
  'statut.mjs',
];
const valide = `[Service]
# Les commentaires sont acceptés.
ProtectSystem=strict
ProtectHome=tmpfs
PrivateTmp=yes
ReadWritePaths=/var/lib/aid-ci
BindPaths=/var/lib/aid-ci
InaccessiblePaths=-/usr/bin/su
ReadOnlyPaths=/etc
MemoryAccounting=yes
TasksAccounting=no
CPUAccounting=yes
MemoryMax=6G
MemoryHigh=3072M
TasksMax=1K
CPUQuota=500%
RuntimeMaxSec=1h 30min
`;

let racine: string;
const chemin = (relatif: string) => join(racine, relatif);
const lire = (relatif: string) => readFileSync(chemin(relatif), 'utf8');
const ecrire = (relatif: string, texte: string) => writeFileSync(chemin(relatif), texte);

function commande(nom: string, corps: string) {
  const fichier = chemin(`outils/${nom}`);
  writeFileSync(fichier, `#!/bin/bash\nset -eu\n${corps}\n`);
  chmodSync(fichier, 0o755);
}

function fauxMv(avantDeplacer = '') {
  commande(
    'mv',
    `for argument in "$@"; do
    if [[ $argument == --exchange ]]; then
        echo "mv: unrecognized option '--exchange'" >&2
        exit 1
    fi
done
${avantDeplacer}
exec /usr/bin/mv "$@"`,
  );
}

function passage(options: Record<string, string> = {}) {
  const execution = spawnSync('/bin/bash', [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AID_CI_DEPLOIE_RACINE: racine,
      AID_CI_DEPLOIE_ATTENTE: '0',
      AID_CI_DEPLOIE_UID_PROPRIETAIRE: String(process.getuid?.()),
      // Propriétaire attendu de l'enregistrement d'identité de la pause (root en production).
      AID_CI_DEPLOIE_UID_ENREGISTREMENT: String(process.getuid?.()),
      // Review Codex (D77.4-am) : propriétaire attendu de catatonit (root en production).
      AID_CI_DEPLOIE_UID_CATATONIT: String(process.getuid?.()),
      PATH: `${chemin('outils')}:${process.env.PATH}`,
      JOB_ACTIF: 'non',
      STATUT: 'active',
      SONDE: 'ok',
      DEMARRAGE: 'ok',
      ...options,
    },
    timeout: 10_000,
  });
  expect(execution.error).toBeUndefined();
  return execution;
}

describe('contrôle sudo de l’installateur', () => {
  const controle = fileURLToPath(new URL('../../ci/deploiement/controle-sudo.sh', import.meta.url));
  const sansDroits = 'User agent-test is not allowed to run sudo on example.com.';
  const avecDroits =
    'User agent-test may run the following commands on example.com:\n    (ALL) NOPASSWD: ALL';

  beforeEach(() => {
    racine = mkdtempSync(join(tmpdir(), 'aid-controle-sudo-'));
    mkdirSync(chemin('outils'));
  });

  afterEach(() => rmSync(racine, { recursive: true, force: true }));

  it.each([
    { cas: 'compte sans droits', sortie: sansDroits, attendu: 0 },
    { cas: 'règle NOPASSWD', sortie: avecDroits, attendu: 1 },
    { cas: 'groupe sudo', groupes: 'agents sudo', sortie: sansDroits, attendu: 1 },
    { cas: 'échec de sudo -l', code: 1, sortie: sansDroits, attendu: 1 },
    { cas: 'compte inexistant', codeGetent: 2, sortie: avecDroits, attendu: 0 },
    { cas: 'échec de getent (code 1)', codeGetent: 1, sortie: sansDroits, attendu: 1 },
    { cas: 'échec de getent (code 3)', codeGetent: 3, sortie: sansDroits, attendu: 1 },
    { cas: 'sudo absent', attendu: 0 },
    { cas: 'sortie inattendue', sortie: 'Sortie inattendue', attendu: 1 },
    { cas: 'sortie contradictoire', sortie: `${sansDroits}\n${avecDroits}`, attendu: 1 },
  ])('vérifie le cas $cas', ({ groupes = 'agents', codeGetent = 0, code = 0, sortie, attendu }) => {
    commande('getent', `[[ "$*" == 'passwd agent-test' ]] || exit 99\nexit ${codeGetent}`);
    commande('id', `[[ "$*" == '-nG -- agent-test' ]] || exit 1\necho '${groupes}'`);
    if (sortie !== undefined) {
      commande(
        'sudo',
        `[[ $LC_ALL == C && "$*" == '-l -U agent-test' ]]
printf '%s\\n' '${sortie}'
exit ${code}`,
      );
    }
    const execution = spawnSync('/bin/bash', [controle, 'agent-test'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: chemin('outils'), LC_ALL: 'POSIX' },
      timeout: 10_000,
    });
    expect(execution.error).toBeUndefined();
    expect(execution.status).toBe(attendu);
    let diagnostic = attendu ? 'Le compte des agents a encore sudo.\n' : '';
    if (attendu && codeGetent === 0 && groupes === 'agents') {
      diagnostic += `sudo -l -U (code ${code}) :\n${sortie}\n`;
    }
    expect(execution.stderr).toBe(diagnostic);
  });
});

describe('déploiement de la CI locale', () => {
  beforeEach(() => {
    racine = mkdtempSync(join(tmpdir(), 'aid-deploiement-'));
    for (const dossier of [
      'run',
      'outils',
      'proc/self',
      'etc/aid-ci',
      'var/lib/aid-ci',
      'usr/bin',
      `${etat}/refus`,
      `${depot}/dist-ci`,
      `${depot}/ci/systemd/aid-ci-job@.service.d`,
      `${installation}/dist-ci`,
      `${installation}/dist-ci.precedent`,
      dropIns,
    ]) {
      mkdirSync(chemin(dossier), { recursive: true, mode: 0o755 });
    }
    ecrire('trace', '');
    ecrire(
      'etc/aid-ci/config.json',
      '{"depot":"https://example.com/ci/depot.git","cle":"/etc/aid-ci/cle.pem"}',
    );
    ecrire(`${installation}/VERSION-main`, `${ancienneTete}\n`);
    ecrire(`${installation}/dist-ci/lanceur.mjs`, 'runner installé');
    ecrire(`${installation}/dist-ci.precedent/lanceur.mjs`, 'runner précédent');
    ecrire(`${dropIns}/${durcissement}`, '[Service]\nTasksMax=512\n');
    ecrire(`${dropIns}/60-hote.conf`, '[Service]\nInaccessiblePaths=-/usr/bin/su\n');
    ecrire(`${dropIns}/40-banc.conf`, '[Service]\nPrivateTmp=yes\n');
    ecrire(fichierDepot, valide);
    for (const nom of paquet) ecrire(`${depot}/dist-ci/${nom}`, `nouveau ${nom}`);
    ecrire(`${depot}/dist-ci/supplement`, 'hors liste');

    commande('flock', 'printf "flock %s\\n" "$*" >>"$AID_CI_DEPLOIE_RACINE/trace"');
    commande(
      'git',
      `printf 'git %s\\n' "$*" >>"$AID_CI_DEPLOIE_RACINE/trace"
printf '%s\\trefs/heads/main\\n' "\${TETE:-${tete}}"`,
    );
    commande(
      'systemd-run',
      `printf 'systemd-run %s\\n' "$*" >>"$AID_CI_DEPLOIE_RACINE/trace"
if [[ " $* " == *' User=aid-ci '* && $SONDE != ok ]]; then exit 1; fi`,
    );
    commande(
      'systemctl',
      `printf 'systemctl %s\\n' "$*" >>"$AID_CI_DEPLOIE_RACINE/trace"
case "$1" in
    list-units) if [[ $JOB_ACTIF == oui ]]; then echo 'aid-ci-job@exemple.service'; fi ;;
    show) echo "$STATUT" ;;
    start)
        if [[ $DEMARRAGE != ok && ! -e $AID_CI_DEPLOIE_RACINE/demarrage-echoue ]]; then
            touch "$AID_CI_DEPLOIE_RACINE/demarrage-echoue"
            exit 1
        fi
        ;;
esac`,
    );
    for (const nom of ['su', 'newuidmap', 'newgidmap']) {
      ecrire(`usr/bin/${nom}`, '');
      chmodSync(chemin(`usr/bin/${nom}`), 0o4755);
    }
    // D77.4-aq : le gid d'aid-ci, distinct de son uid, résolu par `id -g aid-ci` (choix du
    // testeur) ; ID_GID le remplace pour les cas de refus.
    commande(
      'id',
      `case "$*" in
    '-u aid-ci') echo 1234 ;;
    '-g aid-ci') echo "\${ID_GID-2345}" ;;
    *) exit 1 ;;
esac`,
    );
    // D77.4-aq : faux setpriv. Le test n'est pas root : il note ses arguments, exige
    // --reuid=1234 --regid=2345 --clear-groups, puis exécute la suite (SOUS_SETPRIV=1). Avec
    // SETPRIV=échec, la délégation échoue sans rien exécuter. Sous root, le PATH est fixé et le
    // vrai setpriv est appelé : l'injection est ce PATH de test, comme pour id ou systemctl.
    commande(
      'setpriv',
      `printf '%s\\n' "$*" >>"$AID_CI_DEPLOIE_RACINE/trace-setpriv"
reuid=
regid=
vider=0
while (( $# )); do
    case $1 in
        --reuid=*) reuid=\${1#*=}; shift ;;
        --regid=*) regid=\${1#*=}; shift ;;
        --reuid) (( $# >= 2 )) || exit 2; reuid=$2; shift 2 ;;
        --regid) (( $# >= 2 )) || exit 2; regid=$2; shift 2 ;;
        --clear-groups) vider=1; shift ;;
        --) shift; break ;;
        -*) exit 2 ;;
        *) break ;;
    esac
done
(( $# )) || exit 2
[[ $reuid == 1234 && $regid == 2345 && $vider == 1 ]] || exit 3
if [[ \${SETPRIV:-ok} != ok ]]; then exit 1; fi
export SOUS_SETPRIV=1
exec "$@"`,
    );
    commande(
      'getent',
      "echo 'aid-ci-statut:x:1235:1235::/var/lib/aid-ci-statut:/usr/sbin/nologin'",
    );
    ecrire('proc/self/mountinfo', '1 0 8:1 / / rw - ext4 /dev/disque rw\n');
    fauxMv();
    // 77.4.5 : unité pause installée par root, ancien drop-in, processus pause enregistré par
    // l'unité (D77.4-ak).
    for (const dossier of [
      dropInsPause,
      'run/user/1234/libpod/tmp',
      'proc/4242/root/tmp',
      'run/aid-ci-pause',
    ]) {
      mkdirSync(chemin(dossier), { recursive: true, mode: 0o755 });
    }
    ecrire(unitePause, '[Service]\nType=oneshot\nExecStart=/usr/bin/podman unshare true\n');
    ecrire(
      `${dropInsPause}/60-hote.conf`,
      '[Service]\nEnvironment=XDG_RUNTIME_DIR=/run/user/1234\n',
    );
    ecrire(`${dropInsPause}/40-banc.conf`, '[Service]\nTasksMax=64\n');
    ecrire(pidPause, '4242');
    ecrire(identitePause, '4242 987654\n');
    ecrire('proc/4242/stat', statPause('4242'));
    ecrire('proc/4242/status', statusPause('4242'));
    // Review Codex (D77.4-am) : le binaire catatonit de Podman, résolu par deploie.sh.
    ecrire('usr/bin/catatonit', '');
    chmodSync(chemin('usr/bin/catatonit'), 0o755);
  });

  afterEach(() => rmSync(racine, { recursive: true, force: true }));

  it('court-circuite une tête déjà installée', () => {
    ecrire(
      `${dropIns}/60-hote.conf`,
      '[Service]\nProtectSystem=strict\nProtectHome=tmpfs\nPrivateTmp=yes\nReadWritePaths=/var/lib/aid-ci\nReadOnlyPaths=-/var/lib/aid-ci-remise\n',
    );
    // Review Codex, constat 4 : le chemin rapide exige l'unité pause et son drop-in tels que le
    // marqueur les a appliqués, et le catatonit résolu dans ce drop-in.
    unlinkSync(chemin(`${dropInsPause}/40-banc.conf`));
    ecrire(
      `${dropInsPause}/60-hote.conf`,
      '[Service]\nReadOnlyPaths=-/var/lib/aid-ci-remise\nEnvironment=AID_CI_CATATONIT=/usr/bin/catatonit\n',
    );
    ecrire(
      `${etat}/unite-pause-appliquee`,
      lire(unitePause) + lire(`${dropInsPause}/60-hote.conf`),
    );
    ecrire(`${installation}/VERSION-main`, `${tete}\n`);
    const execution = passage();
    expect(execution.status).toBe(0);
    expect(execution.stdout).toContain(`${tete} installé`);
    expect(lire('trace')).not.toMatch(/systemctl|systemd-run/);
    expect(existsSync(chemin(`${etat}/historique`))).toBe(false);
    expect(lire(`${etat}/dernier`)).toBe(execution.stdout);
  });

  it('ne consigne qu’un déploiement pour deux passages sur la même tête', () => {
    const premier = passage();
    expect(premier.status, premier.stderr).toBe(0);

    commande('date', 'echo 2026-12-11T12:10:00Z');
    const second = passage();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toBe(`2026-12-11T12:10:00Z ${tete} installé\n`);
    expect(lire(`${etat}/historique`)).toBe(premier.stdout);
    expect(lire(`${etat}/dernier`)).toBe(second.stdout);
  });

  it('ajoute une ligne quand une nouvelle tête est déployée', () => {
    const premier = passage();
    expect(premier.status, premier.stderr).toBe(0);

    const secondeTete = 'c'.repeat(40);
    const second = passage({ TETE: secondeTete });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain(`${secondeTete} installé`);
    expect(lire(`${etat}/historique`)).toBe(premier.stdout + second.stdout);
    expect(lire(`${etat}/dernier`)).toBe(second.stdout);
  });

  it('déploie la tête déjà inscrite quand le drop-in hôte manque', () => {
    ecrire(`${installation}/VERSION-main`, `${tete}\n`);
    unlinkSync(chemin(`${dropIns}/60-hote.conf`));
    ecrire(`${dropIns}/${durcissement}`, '[Service]\nCapabilityBoundingSet=CAP_SETUID\n');

    const execution = passage({ STATUT: 'inactive' });

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(execution.stdout).toContain(`${tete} installé`);
    expect(lire(`${installation}/dist-ci/lanceur.mjs`)).toBe('nouveau lanceur.mjs');
    expect(readdirSync(chemin(dropIns)).sort()).toEqual([durcissement, '60-hote.conf']);
    expect(lire(`${dropIns}/${durcissement}`)).toContain('TasksMax=1024');
    expect(lire('trace')).toContain('unshare --user --map-auto --map-root-user id -u');
  });

  it('redéploie une tête installée avec un ancien drop-in hôte', () => {
    ecrire(`${installation}/VERSION-main`, `${tete}\n`);

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(lire(`${dropIns}/60-hote.conf`)).toContain('ProtectSystem=strict');
  });

  it.each(['', 'ProtectHome=yes\n'])(
    'applique le socle du 60 avec une configuration du 50 sans socle complet (%j)',
    (directives) => {
      ecrire(fichierDepot, `[Service]\n${directives}`);

      const execution = passage();

      expect(execution.status, execution.stderr + execution.stdout).toBe(0);
      const hote = lire(`${dropIns}/60-hote.conf`);
      const sonde = lire('trace')
        .split('\n')
        .find((ligne) => ligne.startsWith('systemd-run ') && ligne.includes(' User=aid-ci '));
      for (const propriete of ['ProtectSystem=strict', 'ProtectHome=tmpfs', 'PrivateTmp=yes']) {
        expect(hote.split('\n')).toContain(propriete);
        expect(sonde).toContain(`-p ${propriete} `);
      }
      expect(hote.split('\n')).toContain('ReadWritePaths=/var/lib/aid-ci');
      expect(sonde).toContain('-p ReadWritePaths=/var/lib/aid-ci /run/user/1234 ');
    },
  );

  it('masque les exécutables des montages où setuid ou setgid reste actif', () => {
    ecrire(
      'proc/self/mountinfo',
      [
        '1 0 8:1 / / rw - ext4 /dev/disque rw',
        '2 1 8:2 / /opt/outils rw,relatime shared:1 - ext4 /dev/disque rw',
        '3 1 8:1 / /opt/nosuid rw,nosuid - ext4 /dev/disque rw',
        '4 1 8:2 / /opt/outils rw - ext4 /dev/disque rw',
        '5 1 0:1 / /opt/conteneur rw - overlay overlay rw',
        '6 1 8:3 / /run/montage rw - ext4 /dev/disque rw',
      ].join('\n') + '\n',
    );
    for (const [dossier, mode] of [
      ['opt/outils', 0o2755],
      ['opt/nosuid', 0o4755],
      ['opt/conteneur', 0o4755],
      ['run/montage', 0o4755],
    ] as const) {
      mkdirSync(chemin(dossier), { recursive: true });
      ecrire(`${dossier}/outil`, '');
      chmodSync(chemin(`${dossier}/outil`), mode);
    }

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    const masques = lire(`${dropIns}/60-hote.conf`)
      .split('\n')
      .filter((ligne) => ligne.startsWith('InaccessiblePaths=-'));
    expect(masques).toEqual([
      'InaccessiblePaths=-/opt/outils/outil',
      'InaccessiblePaths=-/usr/bin/su',
    ]);
  });

  it('masque la clé configurée dans les propriétés de la construction', () => {
    ecrire(
      'etc/aid-ci/config.json',
      JSON.stringify({ depot: 'https://example.com/ci/depot.git', cle: '/srv/ci/clé de test.pem' }),
    );

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    const construction = lire('trace')
      .split('\n')
      .find((ligne) => ligne.includes('--unit=aid-ci-deploie-construction.service'));
    expect(construction).toContain('-p InaccessiblePaths=/etc/aid-ci /var/lib/aid-ci-statut ');
    expect(construction).toContain('-p InaccessiblePaths="-/srv/ci/clé de test.pem" ');
  });

  it('ignore le setuid non root même si son chemin est non représentable', () => {
    const fichier = 'var/lib/aid-ci/setuid non représentable';
    ecrire(fichier, '');
    chmodSync(chemin(fichier), 0o4755);
    expect(statSync(chemin(fichier)).uid).not.toBe(0);

    expect(passage().stdout).toContain('annulé:chemin-setuid-non-représentable');
    const execution = passage({ AID_CI_DEPLOIE_UID_PROPRIETAIRE: '0' });

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(lire(`${dropIns}/60-hote.conf`)).not.toContain('setuid non représentable');
  });

  it('installe le paquet fermé, applique les deux fichiers et vérifie la sonde', () => {
    const execution = passage();
    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(lire(`${installation}/VERSION-main`)).toBe(`${tete}\n`);
    expect(readdirSync(chemin(`${installation}/dist-ci`)).sort()).toEqual([...paquet].sort());
    for (const nom of paquet) {
      const mode = statSync(chemin(`${installation}/dist-ci/${nom}`)).mode & 0o777;
      expect(mode).toBe(nom === 'docker-imbrique' ? 0o755 : 0o644);
    }
    expect(lire(`${installation}/dist-ci.precedent/lanceur.mjs`)).toBe('runner installé');
    expect(readdirSync(chemin(dropIns)).sort()).toEqual([durcissement, '60-hote.conf']);
    expect(lire(`${dropIns}/${durcissement}`)).toContain('TasksMax=1024');
    expect(lire(`${dropIns}/60-hote.conf`)).toBe(
      '[Service]\nProtectSystem=strict\nProtectHome=tmpfs\nPrivateTmp=yes\n' +
        'ReadWritePaths=/var/lib/aid-ci\nBindPaths=/run/user/1234\nReadWritePaths=/run/user/1234\n' +
        'InaccessiblePaths=/var/lib/aid-ci-statut\nReadOnlyPaths=-/var/lib/aid-ci-remise\nInaccessiblePaths=-/usr/bin/su\n',
    );
    const trace = lire('trace');
    expect(trace).toContain('User=aid-ci-deploie');
    expect(trace).toContain('NoNewPrivileges=yes');
    expect(trace).toContain('RuntimeMaxSec=20min');
    expect(trace).toContain('User=aid-ci');
    expect(trace).toContain('ReadWritePaths=/var/lib/aid-ci /var/lib/aid-ci /run/user/1234');
    expect(trace).toContain('unshare --user --map-auto --map-root-user id -u');
    expect(trace.indexOf('systemctl daemon-reload')).toBeLessThan(trace.indexOf('User=aid-ci '));
    expect(trace.indexOf('User=aid-ci ')).toBeLessThan(
      trace.indexOf('systemctl start aid-ci-statut'),
    );
  });

  it.each([
    ['clé interdite', `${valide}ExecStart=/usr/bin/true\n`],
    ['chemin hors du domicile', `${valide}BindPaths=/etc\n`],
    ['segment parent', `${valide}ReadWritePaths=/var/lib/aid-ci/../aid-ci-statut\n`],
    ['deuxième section', `${valide}[Unit]\n`],
    ['montage avec destination', `${valide}BindPaths=/var/lib/aid-ci:/etc\n`],
    ['continuation', '[Service]\n# Suite \\\nProtectSystem=strict\n'],
    ['caractère NUL', '[Service]\nProtectSystem=strict\0\n'],
  ])('refuse un drop-in avec %s et mémorise la tête', (_raison, contenu) => {
    ecrire(fichierDepot, contenu);
    const refus = passage();
    expect(refus.status).toBe(1);
    expect(refus.stdout).toContain(`${tete} refusé:`);
    expect(lire(`${installation}/VERSION-main`)).toBe(`${ancienneTete}\n`);
    expect(lire(`${installation}/dist-ci/lanceur.mjs`)).toBe('runner installé');
    expect(lire('trace')).not.toContain('systemctl');
    ecrire(fichierDepot, valide);
    ecrire('trace', '');
    const dejaRefuse = passage();
    expect(dejaRefuse.status).toBe(1);
    expect(dejaRefuse.stdout).toContain(`${tete} refusé:`);
    expect(lire(`${etat}/historique`)).toBe(refus.stdout);
    expect(lire(`${etat}/dernier`)).toBe(dejaRefuse.stdout);
    expect(lire('trace')).not.toContain('systemd-run');
  });

  it.each(['lien symbolique', 'fichier manquant', 'répertoire'])(
    'refuse un %s dans le paquet',
    (type) => {
      const fichier = chemin(`${depot}/dist-ci/lanceur.mjs`);
      unlinkSync(fichier);
      if (type === 'lien symbolique') symlinkSync(chemin('etc/aid-ci/config.json'), fichier);
      if (type === 'répertoire') mkdirSync(fichier);
      const refus = passage();
      expect(refus.status).toBe(1);
      expect(refus.stdout).toContain(`${tete} refusé:`);
      expect(existsSync(chemin(`${installation}/dist-ci.${tete}`))).toBe(false);
      expect(lire('trace')).not.toContain('systemctl');
    },
  );

  it('reporte la bascule quand un job reste actif et retente ensuite', () => {
    expect(passage({ JOB_ACTIF: 'oui' }).stdout).toContain('annulé:jobs-actifs');
    expect(lire('trace')).not.toContain('systemctl stop');
    expect(lire(`${installation}/VERSION-main`)).toBe(`${ancienneTete}\n`);
    expect(passage().status).toBe(0);
  });

  it('remet le paquet, les drop-ins et le superviseur en place sur échec de sonde', () => {
    const execution = passage({ SONDE: 'échec' });
    expect(execution.status).toBe(1);
    expect(execution.stdout).toContain('annulé:sonde');
    expect(lire(`${installation}/VERSION-main`)).toBe(`${ancienneTete}\n`);
    expect(lire(`${installation}/dist-ci/lanceur.mjs`)).toBe('runner installé');
    expect(lire(`${installation}/dist-ci.precedent/lanceur.mjs`)).toBe('runner précédent');
    expect(lire(`${dropIns}/${durcissement}`)).toContain('TasksMax=512');
    expect(lire(`${dropIns}/60-hote.conf`)).toBe('[Service]\nInaccessiblePaths=-/usr/bin/su\n');
    expect(existsSync(chemin(`${dropIns}/40-banc.conf`))).toBe(true);
    expect(lire('trace').match(/systemctl daemon-reload/g)).toHaveLength(2);
    expect(lire('trace')).toContain('systemctl start aid-ci-statut.service');
  });

  it('restaure aussi la sauvegarde précédente si la publication de la version échoue', () => {
    fauxMv('if [[ ${!#} == */VERSION-main ]]; then exit 1; fi');
    const execution = passage();
    expect(execution.status).toBe(1);
    expect(execution.stdout).toContain('annulé:finalisation');
    expect(lire(`${installation}/VERSION-main`)).toBe(`${ancienneTete}\n`);
    expect(lire(`${installation}/dist-ci/lanceur.mjs`)).toBe('runner installé');
    expect(lire(`${installation}/dist-ci.precedent/lanceur.mjs`)).toBe('runner précédent');
    expect(lire(`${dropIns}/${durcissement}`)).toContain('TasksMax=512');
    expect(lire('trace').match(/systemctl start aid-ci-statut.service/g)).toHaveLength(1);
  });

  it('rétablit la version publiée si le superviseur échoue à redémarrer', () => {
    const execution = passage({ DEMARRAGE: 'échec' });
    expect(execution.status).toBe(1);
    expect(execution.stdout).toContain('annulé:finalisation');
    expect(lire(`${installation}/VERSION-main`)).toBe(`${ancienneTete}\n`);
    expect(lire(`${installation}/dist-ci/lanceur.mjs`)).toBe('runner installé');
    expect(lire(`${installation}/dist-ci.precedent/lanceur.mjs`)).toBe('runner précédent');
    expect(lire('trace').match(/systemctl start aid-ci-statut.service/g)).toHaveLength(2);
  });

  it('laisse arrêté un superviseur initialement inactif', () => {
    expect(passage({ STATUT: 'inactive' }).status).toBe(0);
    expect(lire(`${installation}/VERSION-main`)).toBe(`${tete}\n`);
    expect(lire('trace')).not.toContain('systemctl start');
  });

  // 77.4.5 : le processus pause de Podman tenu par aid-ci-podman-pause.service.
  const hoteJob =
    '[Service]\nProtectSystem=strict\nProtectHome=tmpfs\nPrivateTmp=yes\n' +
    'ReadWritePaths=/var/lib/aid-ci\nBindPaths=/run/user/1234\nReadWritePaths=/run/user/1234\n' +
    'InaccessiblePaths=/var/lib/aid-ci-statut\nReadOnlyPaths=-/var/lib/aid-ci-remise\nInaccessiblePaths=-/usr/bin/su\n';
  // D77.4-ao (re-dev 4) : Wants= et After=user@<uid>.service à la suite des lignes [Unit]
  // existantes. D77.4-aq : Environment=AID_CI_GID=<gid> après AID_CI_UID (choix du testeur).
  const hotePause =
    '[Unit]\nAfter=user-runtime-dir@1234.service\nRequires=user-runtime-dir@1234.service\n' +
    'Wants=user@1234.service\nAfter=user@1234.service\n' +
    '[Service]\nProtectSystem=strict\nProtectHome=tmpfs\n' +
    'ReadWritePaths=/var/lib/aid-ci\nBindPaths=/run/user/1234\nReadWritePaths=/run/user/1234\n' +
    'InaccessiblePaths=/var/lib/aid-ci-statut\nReadOnlyPaths=-/var/lib/aid-ci-remise\nInaccessiblePaths=-/usr/bin/su\n' +
    'Environment=XDG_RUNTIME_DIR=/run/user/1234\nEnvironment=AID_CI_UID=1234\n' +
    'Environment=AID_CI_GID=2345\n' +
    // Review Codex (D77.4-am) : le catatonit résolu au déploiement.
    'Environment=AID_CI_CATATONIT=/usr/bin/catatonit\n';
  const redemarragePause = 'systemctl restart aid-ci-podman-pause.service';
  const marqueurPause = `${etat}/unite-pause-appliquee`;
  const lignesTrace = () => lire('trace').split('\n');
  const position = (ligne: string) => lignesTrace().indexOf(ligne);

  function instantane() {
    return {
      job: Object.fromEntries(
        readdirSync(chemin(dropIns)).map((nom) => [nom, lire(`${dropIns}/${nom}`)]),
      ),
      pause: existsSync(chemin(dropInsPause))
        ? Object.fromEntries(
            readdirSync(chemin(dropInsPause)).map((nom) => [nom, lire(`${dropInsPause}/${nom}`)]),
          )
        : null,
      systeme: readdirSync(chemin('etc/systemd/system')).sort(),
      version: lire(`${installation}/VERSION-main`),
      lanceur: lire(`${installation}/dist-ci/lanceur.mjs`),
      precedent: lire(`${installation}/dist-ci.precedent/lanceur.mjs`),
      // Review Codex, constat 5 : le marqueur de la pause fait partie de la transaction.
      marqueur: existsSync(chemin(marqueurPause)) ? lire(marqueurPause) : null,
    };
  }

  it('produit le drop-in de la pause : lignes du job sans PrivateTmp, runtime et setuid masqués (D77.4-ae)', () => {
    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(lire(`${dropIns}/60-hote.conf`)).toBe(hoteJob);
    // Choix du testeur : le dossier entier est remplacé, comme celui du job.
    expect(readdirSync(chemin(dropInsPause))).toEqual(['60-hote.conf']);
    const pause = lire(`${dropInsPause}/60-hote.conf`);
    expect(pause).toBe(hotePause);
    expect(pause).not.toMatch(/PrivateTmp/);
    // Même socle, mêmes montages et mêmes masques que le job, PrivateTmp en moins.
    const service = pause.split('\n').slice(pause.split('\n').indexOf('[Service]'));
    expect(service.filter((ligne) => !ligne.startsWith('Environment='))).toEqual(
      hoteJob.split('\n').filter((ligne) => ligne !== 'PrivateTmp=yes'),
    );
    expect(readdirSync(chemin('etc/systemd/system')).sort()).toEqual(
      [
        'aid-ci-job@.service.d',
        'aid-ci-podman-pause.service',
        'aid-ci-podman-pause.service.d',
      ].sort(),
    );
  });

  it('masque dans la pause les mêmes exécutables setuid que dans le job', () => {
    ecrire(
      'proc/self/mountinfo',
      [
        '1 0 8:1 / / rw - ext4 /dev/disque rw',
        '2 1 8:2 / /opt/outils rw,relatime shared:1 - ext4 /dev/disque rw',
        '3 1 8:1 / /opt/nosuid rw,nosuid - ext4 /dev/disque rw',
      ].join('\n') + '\n',
    );
    for (const [dossier, mode] of [
      ['opt/outils', 0o2755],
      ['opt/nosuid', 0o4755],
    ] as const) {
      mkdirSync(chemin(dossier), { recursive: true });
      ecrire(`${dossier}/outil`, '');
      chmodSync(chemin(`${dossier}/outil`), mode);
    }

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    const masques = (fichier: string) =>
      lire(fichier)
        .split('\n')
        .filter((ligne) => ligne.startsWith('InaccessiblePaths='));
    expect(masques(`${dropInsPause}/60-hote.conf`)).toEqual([
      'InaccessiblePaths=/var/lib/aid-ci-statut',
      'InaccessiblePaths=-/opt/outils/outil',
      'InaccessiblePaths=-/usr/bin/su',
    ]);
    expect(masques(`${dropInsPause}/60-hote.conf`)).toEqual(masques(`${dropIns}/60-hote.conf`));
  });

  it('redéploie la tête inscrite quand le drop-in de la pause manque', () => {
    ecrire(`${dropIns}/60-hote.conf`, hoteJob);
    ecrire(`${installation}/VERSION-main`, `${tete}\n`);
    rmSync(chemin(dropInsPause), { recursive: true });

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(execution.stdout).toContain(`${tete} installé`);
    expect(lire(`${dropInsPause}/60-hote.conf`)).toBe(hotePause);
    expect(lignesTrace()).toContain(redemarragePause);
  });

  it('bascule les deux dossiers de drop-ins dans la même transaction, un seul daemon-reload', () => {
    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(lire('trace').match(/systemctl daemon-reload/g)).toHaveLength(1);
    const arret = position('systemctl stop aid-ci-statut.service');
    const rechargement = position('systemctl daemon-reload');
    const redemarrage = position(redemarragePause);
    const relance = position('systemctl start aid-ci-statut.service');
    expect(arret).toBeGreaterThanOrEqual(0);
    expect(rechargement).toBeGreaterThan(arret);
    // Relecture du lab : le superviseur, seul à démarrer des jobs, est arrêté, puis l'absence de
    // job est revérifiée, avant le redémarrage de la pause.
    expect(
      lignesTrace().some(
        (ligne, index) =>
          index > arret && index < redemarrage && ligne.startsWith('systemctl list-units'),
      ),
    ).toBe(true);
    // D77.4-af : la pause redémarre après le daemon-reload, sous la garde des jobs.
    expect(redemarrage).toBeGreaterThan(rechargement);
    expect(relance).toBeGreaterThan(redemarrage);
    expect(lignesTrace().filter((ligne) => ligne === redemarragePause)).toHaveLength(1);
  });

  it.each([
    ['sonde du job en échec', { SONDE: 'échec' }, () => {}, 'annulé:sonde'],
    ['pause.pid absent', {}, () => unlinkSync(chemin(pidPause)), 'annulé:sonde'],
    ['enregistrement absent', {}, () => unlinkSync(chemin(identitePause)), 'annulé:sonde'],
    ['enregistrement illisible', {}, () => chmodSync(chemin(identitePause), 0o000), 'annulé:sonde'],
    ['enregistrement vide', {}, () => ecrire(identitePause, ''), 'annulé:sonde'],
    ['enregistrement sans starttime', {}, () => ecrire(identitePause, '4242\n'), 'annulé:sonde'],
    [
      // Décision de l'orchestrateur (option a) : le propriétaire attendu de l'enregistrement a sa
      // propre variable sous une racine de test, AID_CI_DEPLOIE_UID_ENREGISTREMENT (root en
      // production), distincte de celle de l'inventaire setuid.
      'enregistrement d’un autre propriétaire que root',
      { AID_CI_DEPLOIE_UID_ENREGISTREMENT: String((process.getuid?.() ?? 0) + 1) },
      () => {},
      'annulé:sonde',
    ],
    [
      'pause.pid différent de l’enregistrement, vers un processus pourtant sain',
      {},
      () => {
        mkdirSync(chemin('proc/4243/root/tmp'), { recursive: true });
        ecrire('proc/4243/stat', statPause('4243'));
        ecrire('proc/4243/status', statusPause('4243'));
        ecrire(pidPause, '4243');
      },
      'annulé:sonde',
    ],
    [
      'starttime différente',
      {},
      () => ecrire('proc/4242/stat', statPause('4242', '987655')),
      'annulé:sonde',
    ],
    [
      'starttime enregistrée préfixe de la réelle',
      {},
      () => ecrire('proc/4242/stat', statPause('4242', '9876540')),
      'annulé:sonde',
    ],
    [
      'uid réel différent d’aid-ci',
      {},
      () => ecrire('proc/4242/status', statusPause('4242', '1235')),
      'annulé:sonde',
    ],
    [
      'uid réel dont celui d’aid-ci n’est que le préfixe',
      {},
      () => ecrire('proc/4242/status', statusPause('4242', '12340')),
      'annulé:sonde',
    ],
    [
      '/proc/<pid>/root/tmp qui n’est pas un dossier',
      {},
      () => {
        rmSync(chemin('proc/4242/root/tmp'), { recursive: true });
        ecrire('proc/4242/root/tmp', '');
      },
      'annulé:sonde',
    ],
    [
      '/tmp perdu dans l’espace de montage de la pause',
      {},
      () => rmSync(chemin('proc/4242/root/tmp'), { recursive: true }),
      'annulé:sonde',
    ],
    [
      'processus pause disparu',
      {},
      () => rmSync(chemin('proc/4242'), { recursive: true }),
      'annulé:sonde',
    ],
    [
      'échec de publication de la version',
      {},
      () => fauxMv('if [[ ${!#} == */VERSION-main ]]; then exit 1; fi'),
      'annulé:finalisation',
    ],
    // Review Codex, constat 5 : le marqueur n'est publié qu'après la relance du superviseur.
    ['échec de la relance du superviseur', { DEMARRAGE: 'échec' }, () => {}, 'annulé:finalisation'],
    // Review Codex, constats 3 et 8 : pause.pid lu comme dans l'unité et le lanceur.
    [
      'pause.pid lien vers un fichier au bon pid',
      {},
      () => {
        ecrire('pid-ailleurs', '4242\n');
        unlinkSync(chemin(pidPause));
        symlinkSync(chemin('pid-ailleurs'), chemin(pidPause));
      },
      'annulé:sonde',
    ],
    [
      'pause.pid FIFO',
      {},
      () => {
        unlinkSync(chemin(pidPause));
        expect(spawnSync('mkfifo', [chemin(pidPause)]).status).toBe(0);
      },
      'annulé:sonde',
    ],
    [
      'pause.pid suivi d’un NUL et de données',
      {},
      () => ecrire(pidPause, '4242\0x'),
      'annulé:sonde',
    ],
    ['pause.pid à deux sauts de ligne', {}, () => ecrire(pidPause, '4242\n\n'), 'annulé:sonde'],
    ['pause.pid précédé d’une espace', {}, () => ecrire(pidPause, ' 4242'), 'annulé:sonde'],
    [
      'pause.pid au-delà de 32 octets',
      {},
      () => ecrire(pidPause, `4242\n${' '.repeat(40)}`),
      'annulé:sonde',
    ],
    // D77.4-aq : la lecture de pause.pid déléguée à aid-ci échoue fermée.
    [
      'délégation de la lecture de pause.pid à aid-ci en échec',
      { SETPRIV: 'échec' },
      () => {},
      'annulé:sonde',
    ],
  ] as const)(
    'restaure les deux dossiers de drop-ins si %s',
    (_cas, options, preparer, resultat) => {
      const avant = instantane();
      preparer();

      const execution = passage(options);

      expect(execution.status).not.toBe(0);
      expect(execution.stdout).toContain(resultat);
      expect(execution.stdout).not.toContain('restauration-incomplète');
      expect(instantane()).toEqual(avant);
      expect(lire('trace').match(/systemctl daemon-reload/g)).toHaveLength(2);
      expect(lire('trace')).toContain('systemctl start aid-ci-statut.service');
    },
  );

  it('retire le drop-in de la pause s’il n’existait pas avant un échec de sonde', () => {
    rmSync(chemin(dropInsPause), { recursive: true });
    const avant = instantane();
    unlinkSync(chemin(pidPause));

    const execution = passage();

    expect(execution.status).not.toBe(0);
    expect(execution.stdout).toContain('annulé:sonde');
    expect(instantane()).toEqual(avant);
    expect(existsSync(chemin(dropInsPause))).toBe(false);
  });

  it('ne redémarre pas la pause tant qu’un job est actif', () => {
    const execution = passage({ JOB_ACTIF: 'oui' });

    expect(execution.stdout).toContain('annulé:jobs-actifs');
    expect(lire('trace')).not.toMatch(
      /^systemctl (?:\S+ )*(?:restart|try-restart|reload-or-restart|start|stop|kill) aid-ci-podman-pause/m,
    );
    expect(lire(`${dropInsPause}/60-hote.conf`)).toBe(
      '[Service]\nEnvironment=XDG_RUNTIME_DIR=/run/user/1234\n',
    );
  });

  it('ne redémarre la pause que si son drop-in ou son unité a changé', () => {
    expect(passage().status).toBe(0);
    expect(lignesTrace()).toContain(redemarragePause);

    ecrire('trace', '');
    const memeEtat = passage({ TETE: 'c'.repeat(40) });
    expect(memeEtat.status, memeEtat.stderr + memeEtat.stdout).toBe(0);
    expect(memeEtat.stdout).toContain(`${'c'.repeat(40)} installé`);
    expect(lignesTrace()).not.toContain(redemarragePause);

    ecrire('trace', '');
    ecrire(
      unitePause,
      '[Service]\nType=oneshot\nExecStart=/usr/bin/podman unshare true\n# modifiée\n',
    );
    const uniteChangee = passage({ TETE: 'd'.repeat(40) });
    expect(uniteChangee.status, uniteChangee.stderr + uniteChangee.stdout).toBe(0);
    expect(lignesTrace()).toContain(redemarragePause);
    expect(position(redemarragePause)).toBeGreaterThan(position('systemctl daemon-reload'));
  });

  it('refuse le déploiement si l’unité pause n’est pas installée, sans rien basculer', () => {
    unlinkSync(chemin(unitePause));
    const avant = instantane();

    const refus = passage();

    expect(refus.status).toBe(1);
    expect(refus.stdout).toContain(`${tete} refusé:unité-pause-absente`);
    expect(instantane()).toEqual(avant);
    expect(lire('trace')).not.toMatch(/systemctl|systemd-run/);

    // Choix du testeur : un état de l'hôte n'est pas une propriété de la tête, le refus n'est pas
    // mémorisé. Une fois l'unité installée par root, la même tête se déploie.
    ecrire(unitePause, '[Service]\nType=oneshot\nExecStart=/usr/bin/podman unshare true\n');
    const reprise = passage();
    expect(reprise.status, reprise.stderr + reprise.stdout).toBe(0);
    expect(reprise.stdout).toContain(`${tete} installé`);
  });

  // Review Codex, constat 4 : le chemin rapide ne court-circuite plus l'unité pause.
  const appliquee = () => lire(unitePause) + lire(`${dropInsPause}/60-hote.conf`);

  it('court-circuite encore la même tête quand l’unité pause et son drop-in n’ont pas changé', () => {
    expect(passage().status).toBe(0);
    expect(lire(marqueurPause)).toBe(appliquee());
    ecrire('trace', '');

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(execution.stdout).toContain(`${tete} installé`);
    expect(lire('trace')).not.toMatch(/systemctl|systemd-run/);
  });

  it.each([
    [
      'les anciens drop-ins sans remise',
      () => {
        for (const dossier of [dropIns, dropInsPause]) {
          const fichier = `${dossier}/60-hote.conf`;
          ecrire(fichier, lire(fichier).replace('ReadOnlyPaths=-/var/lib/aid-ci-remise\n', ''));
        }
        ecrire(marqueurPause, appliquee());
      },
    ],
    [
      'l’unité pause modifiée',
      () =>
        ecrire(
          unitePause,
          '[Service]\nType=oneshot\nExecStart=/usr/bin/podman unshare true\n# modifiée\n',
        ),
    ],
    [
      'le drop-in de la pause modifié',
      () => ecrire(`${dropInsPause}/60-hote.conf`, `${hotePause}# modifié\n`),
    ],
    ['un fichier ajouté au drop-in de la pause', () => ecrire(`${dropInsPause}/40-banc.conf`, '')],
    ['le marqueur absent', () => unlinkSync(chemin(marqueurPause))],
    [
      'un autre catatonit',
      () => {
        mkdirSync(chemin('usr/libexec/podman'), { recursive: true });
        ecrire('usr/libexec/podman/catatonit', '');
        chmodSync(chemin('usr/libexec/podman/catatonit'), 0o755);
      },
    ],
  ])('rebascule et redémarre la pause, à tête inchangée, avec %s', (_cas, preparer) => {
    expect(passage().status).toBe(0);
    preparer();
    ecrire('trace', '');

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(execution.stdout).toContain(`${tete} installé`);
    expect(lignesTrace()).toContain(redemarragePause);
    expect(position(redemarragePause)).toBeGreaterThan(position('systemctl daemon-reload'));
    expect(readdirSync(chemin(dropInsPause))).toEqual(['60-hote.conf']);
    expect(lire(marqueurPause)).toBe(appliquee());
  });

  it('refuse unité-pause-absente avant le chemin rapide, à tête inchangée', () => {
    expect(passage().status).toBe(0);
    unlinkSync(chemin(unitePause));
    ecrire('trace', '');

    const refus = passage();

    expect(refus.status).toBe(1);
    expect(refus.stdout).toContain(`${tete} refusé:unité-pause-absente`);
    expect(lire('trace')).not.toMatch(/systemctl|systemd-run/);
  });

  // Review Codex, constat 5 : une annulation laisse le marqueur tel quel.
  it('ne publie le marqueur qu’après les sondes, et redémarre encore la pause au passage suivant', () => {
    unlinkSync(chemin(pidPause));
    const echec = passage();
    expect(echec.stdout).toContain('annulé:sonde');
    expect(existsSync(chemin(marqueurPause))).toBe(false);

    ecrire(pidPause, '4242\n');
    ecrire('trace', '');
    const reprise = passage();

    expect(reprise.status, reprise.stderr + reprise.stdout).toBe(0);
    expect(lignesTrace()).toContain(redemarragePause);
    expect(lire(marqueurPause)).toBe(appliquee());
    expect(position('systemctl start aid-ci-statut.service')).toBeGreaterThan(
      position(redemarragePause),
    );
  });

  it('garde l’ancien marqueur quand la tentative suivante est annulée', () => {
    expect(passage().status).toBe(0);
    const avant = lire(marqueurPause);
    ecrire(unitePause, '[Service]\nType=oneshot\nExecStart=/usr/bin/podman unshare true\n# v2\n');

    const echec = passage({ SONDE: 'échec', TETE: 'c'.repeat(40) });

    expect(echec.stdout).toContain('annulé:sonde');
    expect(lire(marqueurPause)).toBe(avant);
  });

  // Review Codex 2, constat 3 : un TERM juste après le renommage du marqueur, avant commis=1,
  // rétablit l'ancien marqueur ou son absence, avec le reste de la transaction.
  const interrompreApresMarqueur = () =>
    fauxMv(`if [[ \${!#} == */unite-pause-appliquee && ! -e $AID_CI_DEPLOIE_RACINE/interrompu ]]; then
    touch "$AID_CI_DEPLOIE_RACINE/interrompu"
    /usr/bin/mv "$@"
    kill -TERM "$PPID"
    exit 0
fi`);

  it.each([
    ['absent', () => {}],
    [
      'déjà publié',
      () => {
        expect(passage().status).toBe(0);
        ecrire(
          unitePause,
          '[Service]\nType=oneshot\nExecStart=/usr/bin/podman unshare true\n# v2\n',
        );
      },
    ],
  ])('rétablit le marqueur %s quand un TERM suit son renommage (constat 3)', (_cas, preparer) => {
    preparer();
    const avant = instantane();
    interrompreApresMarqueur();

    const execution = passage({ TETE: 'c'.repeat(40) });

    expect(existsSync(chemin('interrompu'))).toBe(true);
    expect(execution.status).not.toBe(0);
    expect(execution.stdout).toContain('annulé:interruption');
    expect(execution.stdout).not.toContain('restauration-incomplète');
    expect(instantane()).toEqual(avant);
  });

  // Review Codex 2, constat 4 : pause.pid remplacé juste avant sa lecture par la sonde (le faux
  // timeout le remplace une fois, puis exécute le vrai). La sonde n'ouvre aucun lien et ne
  // bloque pas sur une FIFO.
  it.each(['lien', 'fifo'])(
    'annule si pause.pid est remplacé par un %s juste avant la lecture (constat 4)',
    (remplacement) => {
      const vraiTimeout = spawnSync('bash', ['-c', 'command -v timeout'], { encoding: 'utf8' });
      ecrire('pid-ailleurs', '4242\n');
      commande(
        'timeout',
        `cible=$AID_CI_DEPLOIE_RACINE/${pidPause}
if [[ ! -e $AID_CI_DEPLOIE_RACINE/remplace && " $* " == *" $cible "* ]]; then
    touch "$AID_CI_DEPLOIE_RACINE/remplace"
    rm -f -- "$cible"
    case ${remplacement} in
        lien) ln -s -- "$AID_CI_DEPLOIE_RACINE/pid-ailleurs" "$cible" ;;
        fifo) mkfifo -- "$cible" ;;
    esac
fi
exec ${vraiTimeout.stdout.trim()} "$@"`,
      );
      const avant = instantane();

      const debutEssai = Date.now();
      const execution = passage();

      expect(existsSync(chemin('remplace'))).toBe(true);
      expect(execution.status).not.toBe(0);
      expect(execution.stdout).toContain('annulé:sonde');
      expect(instantane()).toEqual(avant);
      // Une FIFO ouverte en bloquant coûterait les 5 s du timeout.
      expect(Date.now() - debutEssai).toBeLessThan(4_500);
    },
  );

  // Review Codex (D77.4-am) : le binaire catatonit de Podman, résolu au déploiement.
  const catatonitDuDropIn = () =>
    lire(`${dropInsPause}/60-hote.conf`)
      .split('\n')
      .filter((ligne) => ligne.startsWith('Environment=AID_CI_CATATONIT='));

  it.each([
    [
      'préfère /usr/libexec/podman',
      () => {
        mkdirSync(chemin('usr/libexec/podman'), { recursive: true });
        ecrire('usr/libexec/podman/catatonit', '');
        chmodSync(chemin('usr/libexec/podman/catatonit'), 0o755);
      },
      '/usr/libexec/podman/catatonit',
    ],
    [
      'passe un candidat qui est un lien',
      () => {
        mkdirSync(chemin('usr/libexec/podman'), { recursive: true });
        symlinkSync(chemin('usr/bin/catatonit'), chemin('usr/libexec/podman/catatonit'));
      },
      '/usr/bin/catatonit',
    ],
    [
      'passe un candidat sous un dossier lien',
      () => {
        mkdirSync(chemin('ailleurs'));
        ecrire('ailleurs/catatonit', '');
        chmodSync(chemin('ailleurs/catatonit'), 0o755);
        mkdirSync(chemin('usr/lib'), { recursive: true });
        symlinkSync(chemin('ailleurs'), chemin('usr/lib/podman'));
      },
      '/usr/bin/catatonit',
    ],
    [
      'passe un candidat modifiable par le groupe',
      () => {
        mkdirSync(chemin('usr/lib/podman'), { recursive: true });
        ecrire('usr/lib/podman/catatonit', '');
        chmodSync(chemin('usr/lib/podman/catatonit'), 0o775);
      },
      '/usr/bin/catatonit',
    ],
    [
      'passe un candidat modifiable par les autres',
      () => {
        mkdirSync(chemin('usr/lib/podman'), { recursive: true });
        ecrire('usr/lib/podman/catatonit', '');
        chmodSync(chemin('usr/lib/podman/catatonit'), 0o757);
      },
      '/usr/bin/catatonit',
    ],
    [
      'passe un candidat qui est un dossier',
      () => mkdirSync(chemin('usr/libexec/podman/catatonit'), { recursive: true }),
      '/usr/bin/catatonit',
    ],
    // Review Codex 2, constat 5 : le candidat doit être exécutable par tous (S_IXOTH).
    [
      'passe un candidat en 0644 devant un candidat valide',
      () => {
        mkdirSync(chemin('usr/libexec/podman'), { recursive: true });
        ecrire('usr/libexec/podman/catatonit', '');
        chmodSync(chemin('usr/libexec/podman/catatonit'), 0o644);
      },
      '/usr/bin/catatonit',
    ],
    [
      'passe un candidat en 0700 devant un candidat valide',
      () => {
        mkdirSync(chemin('usr/libexec/podman'), { recursive: true });
        ecrire('usr/libexec/podman/catatonit', '');
        chmodSync(chemin('usr/libexec/podman/catatonit'), 0o700);
      },
      '/usr/bin/catatonit',
    ],
  ])('écrit le catatonit de l’hôte dans le drop-in de la pause : %s', (_cas, preparer, attendu) => {
    preparer();

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(catatonitDuDropIn()).toEqual([`Environment=AID_CI_CATATONIT=${attendu}`]);
  });

  it.each([
    ['aucun candidat', {}, () => unlinkSync(chemin('usr/bin/catatonit'))],
    [
      'un candidat d’un autre propriétaire que root',
      { AID_CI_DEPLOIE_UID_CATATONIT: String((process.getuid?.() ?? 0) + 1) },
      () => {},
    ],
    [
      'un seul candidat, modifiable par le groupe',
      {},
      () => chmodSync(chemin('usr/bin/catatonit'), 0o775),
    ],
    // Review Codex 2, constat 5.
    ['un seul candidat, non exécutable', {}, () => chmodSync(chemin('usr/bin/catatonit'), 0o644)],
    [
      'un seul candidat, exécutable par root seul',
      {},
      () => chmodSync(chemin('usr/bin/catatonit'), 0o700),
    ],
  ])(
    'refuse catatonit-absent avec %s, sans rien basculer ni mémoriser',
    (_cas, options, preparer) => {
      preparer();
      const avant = instantane();

      const refus = passage(options);

      expect(refus.status).toBe(1);
      expect(refus.stdout).toContain(`${tete} refusé:catatonit-absent`);
      expect(instantane()).toEqual(avant);
      expect(lire('trace')).not.toMatch(/systemctl|systemd-run/);
      expect(readdirSync(chemin(`${etat}/refus`))).toEqual([]);
      // Un passage qui répète le refus laisse l'historique intact.
      expect(passage(options).stdout).toContain(`${tete} refusé:catatonit-absent`);
      expect(lire(`${etat}/historique`)).toBe(refus.stdout);
    },
  );

  // ------------------------------------------------------------------------------------------
  // 77.4.5, re-dev 4 (21/12) : revues de cell-gestion (DM 127717) et du lab (127721, 127726).

  const sectionUnit = (texte: string) => {
    const lignes = texte.split('\n');
    const debutUnit = lignes.indexOf('[Unit]');
    const debutService = lignes.indexOf('[Service]');
    expect(debutUnit).toBe(0);
    expect(debutService).toBeGreaterThan(debutUnit);
    return lignes.slice(debutUnit + 1, debutService);
  };

  // D77.4-ao, point 5 : le scope podman-pause-*.scope est créé par le gestionnaire utilisateur
  // d'aid-ci à chaque boot. Wants= et non Requires=.
  it('fait attendre à la pause le gestionnaire utilisateur d’aid-ci : Wants= et After=user@, sans Requires= (D77.4-ao)', () => {
    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    const unit = sectionUnit(lire(`${dropInsPause}/60-hote.conf`));
    expect(unit).toEqual([
      'After=user-runtime-dir@1234.service',
      'Requires=user-runtime-dir@1234.service',
      'Wants=user@1234.service',
      'After=user@1234.service',
    ]);
    expect(lire(`${dropInsPause}/60-hote.conf`)).not.toMatch(/^Requires=.*\buser@/m);
  });

  // D77.4-aq : le gid d'aid-ci, pour la délégation de la lecture de pause.pid.
  it('écrit le gid d’aid-ci dans le drop-in de la pause (D77.4-aq)', () => {
    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(
      lire(`${dropInsPause}/60-hote.conf`)
        .split('\n')
        .filter((ligne) => /^Environment=AID_CI_GID=/.test(ligne)),
    ).toEqual(['Environment=AID_CI_GID=2345']);
    // Le drop-in du job n'en a pas besoin.
    expect(lire(`${dropIns}/60-hote.conf`)).not.toMatch(/AID_CI_GID/);
  });

  it.each([
    ['nul', '0'],
    ['vide', ''],
    ['non numérique', 'aid-ci'],
    ['à deux valeurs', '2345 2346'],
  ])('annule sans rien basculer quand le gid d’aid-ci est %s (D77.4-aq)', (_cas, valeur) => {
    const avant = instantane();

    const execution = passage({ ID_GID: valeur });

    expect(execution.status).not.toBe(0);
    expect(execution.stdout).toContain('annulé:inventaire-de-l-hôte');
    expect(instantane()).toEqual(avant);
    expect(lire('trace')).not.toMatch(/^systemctl (?:stop|restart|daemon-reload)/m);
  });

  // D77.4-aq, point 6 : root n'ouvre plus rien sous /run/user/<uid>/libpod. La sonde lit
  // pause.pid sous l'uid et le gid d'aid-ci, sans groupes, par setpriv ; /proc reste à root.
  it('la sonde lit pause.pid sous aid-ci par setpriv, et rien d’autre (D77.4-aq)', () => {
    const vraiPython = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf8' });
    commande(
      'python3',
      `if [[ \${SOUS_SETPRIV:-} != 1 && " $* " == *"/libpod/tmp/pause.pid"* ]]; then
    printf '%s\\n' "$*" >>"$AID_CI_DEPLOIE_RACINE/python3-root-pause"
fi
exec ${vraiPython.stdout.trim()} "$@"`,
    );

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(execution.stdout).toContain(`${tete} installé`);
    const appels = existsSync(chemin('trace-setpriv'))
      ? lire('trace-setpriv').split('\n').filter(Boolean)
      : [];
    expect(appels).toHaveLength(1);
    const [appel] = appels;
    expect(appel).toMatch(/(?:^|\s)--reuid[= ]1234(?:\s|$)/);
    expect(appel).toMatch(/(?:^|\s)--regid[= ]2345(?:\s|$)/);
    expect(appel).toMatch(/(?:^|\s)--clear-groups(?:\s|$)/);
    expect(appel).toContain('python3 -I -c');
    expect(appel).toContain('os.O_NOFOLLOW');
    expect(appel).toContain(`/${pidPause}`);
    expect(appel).not.toContain('/proc/');
    // Aucune ouverture de pause.pid par python3 en dehors de setpriv.
    expect(existsSync(chemin('python3-root-pause'))).toBe(false);
  });

  it('la sonde annule quand setpriv refuse la délégation, et ne relit pas pause.pid en root (D77.4-aq)', () => {
    const avant = instantane();

    const execution = passage({ SETPRIV: 'échec' });

    expect(execution.status).not.toBe(0);
    expect(execution.stdout).toContain('annulé:sonde');
    expect(instantane()).toEqual(avant);
    expect(lire('trace-setpriv').split('\n').filter(Boolean)).toHaveLength(1);
  });

  // 77.5.2 (D77.5-ae, N5) : la clé de signature des verdicts, champ `signature` de la
  // configuration, masquée comme la clé de l'App. Choix du testeur : la ligne
  // `InaccessiblePaths=-<signature>` figure une seule fois dans le drop-in hôte du job (et donc
  // dans celui de la pause, qui en reprend les lignes), sa position est libre ; la construction
  // la masque comme `cle` ; la sonde reçoit son chemin en argument, après celui de `cle`, pour
  // vérifier qu'aid-ci ne peut pas la lire.
  const signature = '/etc/aid-ci/verdict_ed25519';
  const masqueSignature = `InaccessiblePaths=-${signature}`;
  const configAvecSignature = JSON.stringify({
    depot: 'https://example.com/ci/depot.git',
    cle: '/etc/aid-ci/cle.pem',
    signature,
  });
  const sansMasque = (texte: string) =>
    texte
      .split('\n')
      .filter((ligne) => ligne !== masqueSignature)
      .join('\n');

  it('masque la clé de signature dans les unités de job, la pause, la construction et la sonde (D77.5-ae, N5)', () => {
    ecrire('etc/aid-ci/config.json', configAvecSignature);

    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    const job = lire(`${dropIns}/60-hote.conf`);
    expect(job.split('\n').filter((ligne) => ligne === masqueSignature)).toHaveLength(1);
    expect(sansMasque(job)).toBe(hoteJob);
    const pause = lire(`${dropInsPause}/60-hote.conf`);
    expect(pause.split('\n').filter((ligne) => ligne === masqueSignature)).toHaveLength(1);
    expect(sansMasque(pause)).toBe(hotePause);

    const trace = lire('trace');
    const sonde = trace
      .split('\n')
      .find((ligne) => ligne.startsWith('systemd-run ') && ligne.includes(' User=aid-ci '));
    expect(sonde).toMatch(/-p InaccessiblePaths=[^\n]* -\/etc\/aid-ci\/verdict_ed25519(?: |$)/);
    expect(trace).toMatch(
      / sonde \/run\/user\/1234 \/etc\/aid-ci\/cle\.pem \/etc\/aid-ci\/verdict_ed25519\n/,
    );
    const construction = trace
      .split('\n')
      .find((ligne) => ligne.includes('--unit=aid-ci-deploie-construction.service'));
    expect(construction).toContain('-p InaccessiblePaths="-/etc/aid-ci/cle.pem" ');
    expect(construction).toContain(`-p InaccessiblePaths="-${signature}" `);
  });

  it('sans signature, aucune ligne de plus dans les drop-ins, la construction ni la sonde', () => {
    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(lire(`${dropIns}/60-hote.conf`)).toBe(hoteJob);
    expect(lire(`${dropInsPause}/60-hote.conf`)).toBe(hotePause);
    const trace = lire('trace');
    expect(trace).not.toContain('verdict_ed25519');
    expect(trace).toMatch(/ sonde \/run\/user\/1234 \/etc\/aid-ci\/cle\.pem\n/);
  });

  it('annule le passage sur une signature relative, comme pour la clé de l’App', () => {
    ecrire(
      'etc/aid-ci/config.json',
      JSON.stringify({
        depot: 'https://example.com/ci/depot.git',
        cle: '/etc/aid-ci/cle.pem',
        signature: 'aid-ci/verdict_ed25519',
      }),
    );

    const execution = passage();

    expect(execution.status).not.toBe(0);
    expect(execution.stdout).toContain('annulé:configuration');
    expect(lire('trace')).not.toMatch(/systemd-run/);
  });

  it('redéploie une tête déjà installée quand signature est ajoutée sans être masquée (N5)', () => {
    // l'état exact du court-circuit : tête installée, drop-ins appliqués sans la signature
    ecrire(`${dropIns}/60-hote.conf`, hoteJob);
    unlinkSync(chemin(`${dropIns}/40-banc.conf`));
    unlinkSync(chemin(`${dropInsPause}/40-banc.conf`));
    ecrire(`${dropInsPause}/60-hote.conf`, hotePause);
    ecrire(marqueurPause, lire(unitePause) + hotePause);
    ecrire(`${installation}/VERSION-main`, `${tete}\n`);
    const temoin = passage();
    expect(temoin.stdout).toContain(`${tete} installé`);
    expect(lire('trace')).not.toMatch(/systemd-run/);

    // l'administrateur ajoute la signature, puis redéploie : le masque est appliqué
    ecrire('etc/aid-ci/config.json', configAvecSignature);
    const execution = passage();

    expect(execution.status, execution.stderr + execution.stdout).toBe(0);
    expect(execution.stdout).toContain(`${tete} installé`);
    expect(lire('trace')).toMatch(/systemd-run/);
    expect(lire(`${dropIns}/60-hote.conf`).split('\n')).toContain(masqueSignature);
    expect(lire(`${dropInsPause}/60-hote.conf`).split('\n')).toContain(masqueSignature);

    // le passage suivant est de nouveau court-circuité
    ecrire('trace', '');
    const suivant = passage();
    expect(suivant.status, suivant.stderr + suivant.stdout).toBe(0);
    expect(lire('trace')).not.toMatch(/systemd-run/);
  });
});

// D77.4-aq : la forme de la délégation dans deploie.sh, vérifiable sans Linux.
it('deploie.sh lit pause.pid par setpriv --reuid --regid --clear-groups, sous la même lecture bornée (D77.4-aq)', () => {
  // Les lignes de code seulement : un commentaire peut nommer setpriv.
  const texte = readFileSync(script, 'utf8')
    .split('\n')
    .filter((ligne) => !/^\s*#/.test(ligne))
    .join('\n');
  expect(texte).toMatch(
    /(?:^|[\s;|&(!=])(?:\/usr\/bin\/)?setpriv\s+(?:--(?:reuid|regid)[= ]\S+\s+|--clear-groups\s+){3}(?:--\s+)?timeout 5 python3 -I -c/m,
  );
  expect(texte.match(/\bsetpriv\b/g)).toHaveLength(1);
  // Une seule lecture de pause.pid par python3.
  expect(texte.match(/O_NOFOLLOW/g)).toHaveLength(1);
});

// 77.5.2, D77.5-ak (tri de la passe 1 de Codex, constat 1) : la sonde de deploie.sh refuse
// explicitement une clé lisible par aid-ci. Le corps RÉEL de la sonde et ses arguments réels sont
// extraits de deploie.sh, puis exécutés sous bash avec les options du script (dont `-e`), sur les
// combinaisons de lisibilité de `cle` et de `signature`. Choix du testeur :
// - seul `unshare` est remplacé, par un faux du PATH qui répond `0` (l'espace de noms
//   utilisateur n'est pas l'objet du test) ; `test` est la primitive de bash ;
// - les arguments sont évalués tels qu'écrits dans deploie.sh, avec `runtime`, `cle` et
//   `signature` posés (vide quand la configuration n'a pas de `signature`) ;
// - un fichier lisible a le mode 0600, un fichier illisible le mode 0000 ; sous root, `test -r`
//   réussit toujours, d'où le saut ;
// - la sonde réussit si et seulement si `cle` est illisible et `signature` absente ou illisible.
it.skipIf(process.getuid?.() === 0)(
  'la sonde, exécutée réellement, échoue dès que la clé de l’App ou la clé de signature est lisible (D77.5-ak)',
  () => {
    const texte = readFileSync(script, 'utf8');
    const trouve = texte.match(
      /-p User=aid-ci "\$\{arguments\[@\]\}" \\\n\s*\/bin\/bash ([^\n']*?)\s*-c '([^']*)' sonde ([^<\n]*?)\s*<\/dev\/null/,
    );
    expect(trouve, 'appel de la sonde introuvable dans deploie.sh').not.toBeNull();
    const [, options, corps, argumentsSonde] = trouve!;
    expect(options).toMatch(/(?:^|\s)-[a-z]*e/);

    const banc = mkdtempSync(join(tmpdir(), 'aid-sonde-'));
    try {
      const outils = join(banc, 'outils');
      const runtime = join(banc, 'runtime');
      mkdirSync(outils);
      mkdirSync(runtime, { mode: 0o700 });
      writeFileSync(join(outils, 'unshare'), '#!/bin/sh\necho 0\n', { mode: 0o755 });

      const executer = (cleLisible: boolean, signature: 'absente' | 'lisible' | 'illisible') => {
        const cle = join(banc, 'cle.pem');
        const cheminSignature = join(banc, 'verdict_ed25519');
        rmSync(cle, { force: true });
        rmSync(cheminSignature, { force: true });
        writeFileSync(cle, 'clé de test\n');
        chmodSync(cle, cleLisible ? 0o600 : 0o000);
        if (signature !== 'absente') {
          writeFileSync(cheminSignature, 'clé de test\n');
          chmodSync(cheminSignature, signature === 'lisible' ? 0o600 : 0o000);
        }
        const execution = spawnSync(
          '/bin/bash',
          [
            '-c',
            `corps=$1; runtime=$2; cle=$3; signature=$4\nexec /bin/bash ${options} -c "$corps" sonde ${argumentsSonde}`,
            'banc',
            corps!,
            runtime,
            cle,
            signature === 'absente' ? '' : cheminSignature,
          ],
          {
            encoding: 'utf8',
            env: { PATH: `${outils}:/usr/bin:/bin`, HOME: banc },
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 10_000,
          },
        );
        expect(execution.error).toBeUndefined();
        return execution.status;
      };

      const obtenus: Record<string, number | null> = {};
      const attendus: Record<string, string> = {};
      for (const cleLisible of [true, false]) {
        for (const signature of ['absente', 'lisible', 'illisible'] as const) {
          const cas = `cle ${cleLisible ? 'lisible' : 'illisible'}, signature ${signature}`;
          obtenus[cas] = executer(cleLisible, signature);
          attendus[cas] = !cleLisible && signature !== 'lisible' ? 'réussite' : 'échec';
        }
      }
      expect(
        Object.fromEntries(
          Object.entries(obtenus).map(([cas, code]) => [cas, code === 0 ? 'réussite' : 'échec']),
        ),
      ).toEqual(attendus);
    } finally {
      rmSync(banc, { recursive: true, force: true });
    }
  },
);
