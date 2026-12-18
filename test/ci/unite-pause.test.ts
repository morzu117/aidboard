import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Review Codex du 77.4.5, constat 10 : les commandes de aid-ci-podman-pause.service sont
// extraites de l'unité et exécutées, sous Linux, avec de vrais processus de test et des chemins
// temporaires. Le faux processus pause est une copie de bash renommée catatonit, lancée avec
// argv[0] = « catatonit » et l'argument -P : bash lit alors ses commandes sur un tube qui reste
// ouvert, et le processus attend.
//
// Ce que le test reproduit de systemd :
// - une ligne terminée par une barre oblique inverse se prolonge sur la suivante, jointe par une
//   espace ;
// - « $$ » devient « $ ». Les commandes ne contiennent ni apostrophe, ni barre oblique inverse,
//   ni « % » (spécificateurs) : le test le vérifie, sans quoi d'autres déséchappements de
//   systemd entreraient en jeu.
// Substitution documentée, vérifiée après coup (aucun chemin de production ne doit rester) :
// - /run/aid-ci-pause devient <racine>/run-aid-ci-pause ;
// - /run/user/ devient <racine>/run/user/ ;
// - « chown root:root » devient « chown <uid>:<gid> » du test, non root ;
// - « -u aid-ci » (pkill, pgrep) devient « -u <uid> » du test.
// Review Codex 2, constat 1 : aucun test ne signale un processus qu'il n'a pas créé. pkill et pgrep
// sont ceux de <racine>/faux-bin, en tête du PATH : ils n'agissent que sur les pid lancés par la
// fixture (pid et starttime notés dans <racine>/fixture-pids), jamais sur une vraie pause Podman.
// Le test vérifie que l'unité les appelle sans chemin, qu'ils sont bien résolus vers les faux, et
// qu'un témoin hors fixture, de même cmdline, survit.
// /proc reste le vrai /proc. AID_CI_UID et AID_CI_CATATONIT viennent de l'environnement, comme du
// drop-in de l'hôte.

const unite = 'ci/systemd/aid-ci-podman-pause.service';
const linux = process.platform === 'linux';
const uid = process.getuid?.() ?? -1;
const gid = process.getgid?.() ?? -1;
const prefixeBash = "/bin/bash -euo pipefail -c '";

interface Commande {
  prefixe: string;
  script?: string;
  argv?: string[];
}

function lireCommandes(): Record<string, Commande[]> {
  const texte = readFileSync(unite, 'utf8').replace(/\\\n/g, ' ');
  const commandes: Record<string, Commande[]> = {};
  for (const ligne of texte.split('\n')) {
    const trouve = /^(Exec[A-Za-z]+)=(.*)$/.exec(ligne);
    if (!trouve) continue;
    const [, cle, valeur] = trouve as unknown as [string, string, string];
    const prefixe = /^[-+@:!|]*/.exec(valeur)![0];
    const corps = valeur.slice(prefixe.length);
    let commande: Commande;
    if (corps.startsWith(prefixeBash)) {
      expect(corps.endsWith("'"), cle).toBe(true);
      const brut = corps.slice(prefixeBash.length, -1);
      expect(brut, `${cle} sans apostrophe, barre oblique inverse ni %`).not.toMatch(/['\\%]/);
      commande = { prefixe, script: brut.replaceAll('$$', '$') };
    } else {
      expect(corps, cle).not.toMatch(/['"\\%$]/);
      commande = { prefixe, argv: corps.split(/\s+/).filter(Boolean) };
    }
    (commandes[cle] ??= []).push(commande);
  }
  return commandes;
}

it('chaque commande bash de l’unité pause est syntaxiquement correcte (bash -n)', () => {
  const scripts = Object.values(lireCommandes())
    .flat()
    .flatMap(({ script }) => (script === undefined ? [] : [script]));
  expect(scripts.length).toBeGreaterThanOrEqual(4);
  for (const script of scripts) {
    const verification = spawnSync('bash', ['-n', '-c', script], { encoding: 'utf8' });
    expect(verification.status, verification.stderr).toBe(0);
  }
});

// Chaque refus de ExecStartPost dure dix essais espacés de 0,2 s.
describe.skipIf(!linux)(
  'commandes de l’unité pause, exécutées (review Codex, constat 10)',
  { timeout: 60_000 },
  () => {
    let racine: string;
    let catatonit: string;
    let enfants: ChildProcess[];
    const commandes = lireCommandes();
    const fichierPid = () => join(racine, 'run', 'user', String(uid), 'libpod', 'tmp', 'pause.pid');
    const enregistrement = () => join(racine, 'run-aid-ci-pause', 'identite');

    function adapter(texte: string): string {
      const adapte = texte
        .replaceAll('/run/aid-ci-pause', `${racine}/run-aid-ci-pause`)
        .replaceAll('/run/user/', `${racine}/run/user/`)
        .replaceAll('chown root:root', `chown ${uid}:${gid}`)
        .replaceAll('-u aid-ci ', `-u ${uid} `);
      const reste = adapte
        .replaceAll(`${racine}/run-aid-ci-pause`, '')
        .replaceAll(`${racine}/run/user/`, '');
      expect(reste).not.toMatch(/\/run\/|root:root|-u aid-ci\b/);
      // Constat 1 : pkill et pgrep sans chemin, donc résolus vers les faux de la fixture.
      expect(adapte).not.toMatch(/\/p(?:kill|grep)\b/);
      return adapte;
    }

    const environnementDe = (env: Record<string, string> = {}) => ({
      PATH: `${join(racine, 'faux-bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      AID_CI_UID: String(uid),
      AID_CI_CATATONIT: catatonit,
      FIXTURE: racine,
      ...env,
    });

    function lancer(cle: string, rang = 0, env: Record<string, string> = {}) {
      const commande = commandes[cle]?.[rang];
      expect(commande, `${cle}[${rang}]`).toBeDefined();
      const environnement = environnementDe(env);
      if (commande!.script !== undefined) {
        return spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', adapter(commande!.script)], {
          encoding: 'utf8',
          env: environnement,
          timeout: 30_000,
        });
      }
      const [programme, ...args] = commande!.argv!.map(adapter);
      return spawnSync(programme!, args, { encoding: 'utf8', env: environnement, timeout: 30_000 });
    }

    // ExecStartPre : [0] supprime l'enregistrement, [1] tue les processus pause, [2] écrit le repère.
    const supprimer = () => lancer('ExecStartPre', 0);
    const tuerTout = () => lancer('ExecStartPre', 1);
    const reperer = () => lancer('ExecStartPre', 2);
    const verifier = (env: Record<string, string> = {}) => lancer('ExecStartPost', 0, env);

    function lancerProcessus(
      executable: string,
      args: string[],
      argv0?: string,
      fixture = true,
    ): ChildProcess {
      const enfant = spawn(executable, args, {
        argv0,
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: false,
      });
      enfants.push(enfant);
      expect(enfant.pid).toBeGreaterThan(0);
      // Constat 1 : seuls les pid notés ici sont visibles des faux pkill et pgrep.
      if (fixture) {
        appendFileSync(join(racine, 'fixture-pids'), `${enfant.pid} ${debut(enfant.pid!)}\n`);
      }
      return enfant;
    }
    const fausPause = (executable = catatonit) => lancerProcessus(executable, ['-P'], 'catatonit');
    const debut = (pid: number) => {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]!;
    };
    const vivant = (pid: number) => {
      try {
        const etat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        return etat.slice(etat.lastIndexOf(') ') + 2).split(' ')[0] !== 'Z';
      } catch {
        return false;
      }
    };
    const attendre = (ms: number) => new Promise((fin) => setTimeout(fin, ms));
    async function attendreQue(condition: () => boolean) {
      for (let essai = 0; essai < 100 && !condition(); essai += 1) await attendre(20);
      expect(condition()).toBe(true);
    }

    beforeEach(() => {
      racine = realpathSync(mkdtempSync(join(tmpdir(), 'aid-unite-pause-')));
      mkdirSync(join(racine, 'bin'));
      mkdirSync(join(racine, 'run', 'user', String(uid), 'libpod', 'tmp'), { recursive: true });
      catatonit = join(racine, 'bin', 'catatonit');
      copyFileSync(realpathSync('/bin/bash'), catatonit);
      chmodSync(catatonit, 0o755);
      enfants = [];
      // Constat 1 : faux pkill et pgrep, limités aux pid de la fixture (même pid, même starttime,
      // vivant, uid et cmdline comme le vrai -u et -f). Toute autre option est refusée.
      mkdirSync(join(racine, 'faux-bin'));
      writeFileSync(join(racine, 'fixture-pids'), '');
      const faux = `#!/bin/bash
set -u
nom=\${0##*/}
printf '%s %s\\n' "$nom" "$*" >>"$FIXTURE/appels"
signal=TERM
proprietaire=
motif=
complet=0
while (( $# )); do
    case $1 in
        -KILL) signal=KILL; shift ;;
        -u) proprietaire=$2; shift 2 ;;
        -f) complet=1; shift ;;
        -*) exit 2 ;;
        *) motif=$1; shift ;;
    esac
done
[[ $complet == 1 && -n $motif && $proprietaire =~ ^[0-9]+$ ]] || exit 2
resultat=1
while read -r pid naissance; do
    stat=$(cat -- "/proc/$pid/stat" 2>/dev/null) || continue
    read -r -a champs <<<"\${stat##*) }"
    [[ \${champs[19]:-} == "$naissance" && \${champs[0]:-} != Z ]] || continue
    effectif=
    while read -r cle reel eff _; do
        if [[ $cle == Uid: ]]; then effectif=$eff; fi
    done <"/proc/$pid/status"
    [[ $effectif == "$proprietaire" ]] || continue
    ligne=$(tr '\\0' ' ' <"/proc/$pid/cmdline")
    [[ \${ligne% } =~ $motif ]] || continue
    resultat=0
    if [[ $nom == pkill ]]; then kill "-$signal" -- "$pid"; fi
done <"$FIXTURE/fixture-pids"
exit "$resultat"
`;
      for (const nom of ['pkill', 'pgrep']) {
        writeFileSync(join(racine, 'faux-bin', nom), faux);
        chmodSync(join(racine, 'faux-bin', nom), 0o755);
      }
      // Constat 4 : faux timeout. Avec REMPLACEMENT, il remplace pause.pid une seule fois, juste
      // avant la lecture, par un lien ou une FIFO : le cas posé après la vérification.
      const vraiTimeout = spawnSync('bash', ['-c', 'command -v timeout'], { encoding: 'utf8' });
      writeFileSync(
        join(racine, 'faux-bin', 'timeout'),
        `#!/bin/bash
set -eu
cible=$FIXTURE/run/user/${uid}/libpod/tmp/pause.pid
if [[ -n \${REMPLACEMENT:-} && ! -e $FIXTURE/remplace && " $* " == *" $cible "* ]]; then
    touch -- "$FIXTURE/remplace"
    rm -f -- "$cible"
    case $REMPLACEMENT in
        lien) ln -s -- "$FIXTURE/pid-ailleurs" "$cible" ;;
        fifo) mkfifo -- "$cible" ;;
    esac
fi
exec ${vraiTimeout.stdout.trim()} "$@"
`,
      );
      chmodSync(join(racine, 'faux-bin', 'timeout'), 0o755);
    });

    afterEach(() => {
      for (const enfant of enfants) {
        try {
          enfant.kill('SIGKILL');
        } catch {
          // Déjà mort.
        }
      }
      rmSync(racine, { recursive: true, force: true });
    });

    // Le démarrage nominal : ExecStartPre dans l'ordre, puis le processus pause né après le
    // repère, puis ExecStartPost.
    function demarrer() {
      for (const etape of [supprimer, tuerTout, reperer]) {
        const execution = etape();
        expect(execution.status, execution.stderr).toBe(0);
      }
    }

    it.each(['\n', ''])('enregistre une pause saine (pause.pid terminé par %j)', (fin) => {
      demarrer();
      const pause = fausPause();
      writeFileSync(fichierPid(), `${pause.pid}${fin}`);

      const execution = verifier();

      expect(execution.status, execution.stderr).toBe(0);
      expect(readFileSync(enregistrement(), 'utf8')).toBe(`${pause.pid} ${debut(pause.pid!)}\n`);
      expect(statSync(enregistrement()).mode & 0o777).toBe(0o644);
      expect(statSync(join(racine, 'run-aid-ci-pause')).mode & 0o777).toBe(0o755);
      expect(readdirSync(join(racine, 'run-aid-ci-pause')).sort()).toEqual(['identite', 'repere']);
    });

    it.each([
      [
        'faux nom : un processus qui se renomme catatonit',
        () =>
          lancerProcessus('/bin/bash', ['-c', 'printf catatonit > /proc/$$/comm; read -r ligne']),
      ],
      [
        'mauvais exe : un autre binaire nommé catatonit, même cmdline',
        () => {
          mkdirSync(join(racine, 'autre'));
          const autre = join(racine, 'autre', 'catatonit');
          copyFileSync(catatonit, autre);
          chmodSync(autre, 0o755);
          return fausPause(autre);
        },
      ],
      [
        'mauvaise cmdline : argv[0] au chemin complet',
        () => lancerProcessus(catatonit, ['-P'], catatonit),
      ],
      [
        'mauvaise cmdline : un argument de plus',
        () => lancerProcessus(catatonit, ['-P', '-s'], 'catatonit'),
      ],
      ['mauvaise cmdline : sans -P', () => lancerProcessus(catatonit, ['-s'], 'catatonit')],
    ])('refuse %s', async (_cas, creer) => {
      demarrer();
      const intrus = creer();
      await attendreQue(() => {
        try {
          return readFileSync(`/proc/${intrus.pid}/comm`, 'utf8') === 'catatonit\n';
        } catch {
          return false;
        }
      });
      writeFileSync(fichierPid(), `${intrus.pid}\n`);

      const execution = verifier();

      expect(execution.status).not.toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
      // Le processus refusé n'est pas touché.
      expect(vivant(intrus.pid!)).toBe(true);
    });

    it('refuse un processus pause né avant le repère', async () => {
      const ancien = fausPause();
      // Plusieurs ticks d'horloge entre la naissance du processus et le repère.
      await attendre(100);
      expect(reperer().status).toBe(0);
      writeFileSync(fichierPid(), `${ancien.pid}\n`);

      const execution = verifier();

      expect(execution.status).not.toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
    });

    it.each([
      [
        'lien vers un fichier au bon pid',
        (pid: number) => {
          writeFileSync(join(racine, 'pid-ailleurs'), `${pid}\n`);
          symlinkSync(join(racine, 'pid-ailleurs'), fichierPid());
        },
      ],
      [
        'FIFO',
        () => {
          expect(spawnSync('mkfifo', [fichierPid()]).status).toBe(0);
        },
      ],
      ['dossier', () => mkdirSync(fichierPid())],
      ['pid suivi d’un NUL', (pid: number) => writeFileSync(fichierPid(), `${pid}\0`)],
      [
        'pid suivi d’un NUL et de données',
        (pid: number) => writeFileSync(fichierPid(), `${pid}\0${pid}`),
      ],
      ['deux sauts de ligne', (pid: number) => writeFileSync(fichierPid(), `${pid}\n\n`)],
      ['espace en tête', (pid: number) => writeFileSync(fichierPid(), ` ${pid}`)],
      ['espace en fin', (pid: number) => writeFileSync(fichierPid(), `${pid} `)],
      ['zéro en tête', (pid: number) => writeFileSync(fichierPid(), `0${pid}`)],
      ['vide', () => writeFileSync(fichierPid(), '')],
      [
        'au-delà de 32 octets',
        (pid: number) => writeFileSync(fichierPid(), `${pid}\n${' '.repeat(40)}`),
      ],
      ['onze chiffres', () => writeFileSync(fichierPid(), '12345678901')],
    ])('refuse un pause.pid %s, sans bloquer', (_cas, preparer) => {
      demarrer();
      const pause = fausPause();
      preparer(pause.pid!);

      const debutEssai = Date.now();
      const execution = verifier();

      expect(execution.error).toBeUndefined();
      expect(execution.status).not.toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
      // Dix essais espacés de 0,2 s, puis échec fermé : bien moins que le timeout du test.
      expect(Date.now() - debutEssai).toBeLessThan(15_000);
    });

    it('refuse un pause.pid absent après dix essais espacés de 0,2 s (constat 9)', () => {
      demarrer();
      const debutEssai = Date.now();

      const execution = verifier();

      expect(execution.status).not.toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
      expect(Date.now() - debutEssai).toBeGreaterThanOrEqual(1_800);
      expect(Date.now() - debutEssai).toBeLessThan(15_000);
    });

    it('attend un pause.pid écrit peu après la fin de ExecStart (constat 9)', async () => {
      demarrer();
      const pause = fausPause();
      const commande = adapter(commandes.ExecStartPost![0]!.script!);
      const execution = spawn('/bin/bash', ['-euo', 'pipefail', '-c', commande], {
        env: environnementDe(),
        stdio: 'ignore',
      });
      const fin = new Promise<number | null>((resultat) => execution.once('close', resultat));
      await attendre(500);
      writeFileSync(fichierPid(), `${pause.pid}\n`);

      expect(await fin).toBe(0);
      expect(readFileSync(enregistrement(), 'utf8')).toBe(`${pause.pid} ${debut(pause.pid!)}\n`);
    });

    it('refuse sans AID_CI_CATATONIT valide, ou avec un autre AID_CI_UID', () => {
      demarrer();
      const pause = fausPause();
      writeFileSync(fichierPid(), `${pause.pid}\n`);
      expect(verifier({ AID_CI_CATATONIT: '' }).status).not.toBe(0);
      expect(verifier({ AID_CI_CATATONIT: 'catatonit' }).status).not.toBe(0);
      expect(verifier({ AID_CI_CATATONIT: realpathSync('/bin/bash') }).status).not.toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
      expect(verifier().status).toBe(0);
    });

    it.skipIf(uid !== 0)(
      'refuse un processus d’un autre uid réel (exige root : seul root lance un processus sous un autre uid)',
      () => {
        demarrer();
        chmodSync(racine, 0o755);
        chmodSync(join(racine, 'bin'), 0o755);
        const autre = spawn(catatonit, ['-P'], {
          argv0: 'catatonit',
          uid: 65534,
          gid: 65534,
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        enfants.push(autre);
        autre.once('error', () => {});
        mkdirSync(join(racine, 'run', 'user', '65533', 'libpod', 'tmp'), { recursive: true });
        writeFileSync(
          join(racine, 'run', 'user', '65533', 'libpod', 'tmp', 'pause.pid'),
          `${autre.pid}\n`,
        );
        expect(verifier({ AID_CI_UID: '65533' }).status).not.toBe(0);
      },
    );

    it('ExecStartPre tue tous les processus pause d’aid-ci, enregistrés ou non, et seulement eux', async () => {
      const enregistree = fausPause();
      const orpheline = fausPause();
      const voisin = lancerProcessus(catatonit, ['-P', '-s'], 'catatonit');
      mkdirSync(join(racine, 'run-aid-ci-pause'));
      writeFileSync(enregistrement(), `${enregistree.pid} ${debut(enregistree.pid!)}\n`);

      demarrer();

      expect(existsSync(enregistrement())).toBe(false);
      expect(vivant(enregistree.pid!)).toBe(false);
      expect(vivant(orpheline.pid!)).toBe(false);
      expect(vivant(voisin.pid!)).toBe(true);
      expect(readFileSync(join(racine, 'run-aid-ci-pause', 'repere'), 'utf8')).toMatch(
        /^[0-9]+\n$/,
      );
    });

    // Review Codex 2, constat 1 : un processus hors fixture, de même exécutable et de même cmdline
    // qu'une pause, survit au démarrage ; pkill et pgrep sont bien les faux de la fixture.
    it('ExecStartPre épargne un témoin hors fixture de même cmdline (constat 1)', async () => {
      const resolus = spawnSync('bash', ['-c', 'command -v pkill pgrep'], {
        encoding: 'utf8',
        env: environnementDe(),
      });
      expect(resolus.stdout.trim().split('\n')).toEqual([
        join(racine, 'faux-bin', 'pkill'),
        join(racine, 'faux-bin', 'pgrep'),
      ]);
      const temoin = lancerProcessus(catatonit, ['-P'], 'catatonit', false);
      const pause = fausPause();
      await attendreQue(() => {
        try {
          return readFileSync(`/proc/${temoin.pid}/cmdline`, 'utf8') === 'catatonit\0-P\0';
        } catch {
          return false;
        }
      });

      demarrer();

      expect(vivant(pause.pid!)).toBe(false);
      expect(vivant(temoin.pid!)).toBe(true);
      const appels = readFileSync(join(racine, 'appels'), 'utf8');
      expect(appels).toMatch(new RegExp(`^pkill -KILL -u ${uid} -f \\^catatonit -P\\$$`, 'm'));
      expect(appels).toMatch(new RegExp(`^pgrep -u ${uid} -f \\^catatonit -P\\$$`, 'm'));
    });

    // Review Codex 2, constat 4 : pause.pid remplacé juste avant sa lecture, après tout contrôle
    // préalable du chemin. Le lecteur ouvre sans suivre de lien et vérifie le descripteur ouvert.
    it.each(['lien', 'fifo'])(
      'refuse un pause.pid remplacé par un %s juste avant la lecture, sans bloquer (constat 4)',
      (remplacement) => {
        demarrer();
        const pause = fausPause();
        writeFileSync(fichierPid(), `${pause.pid}\n`);
        writeFileSync(join(racine, 'pid-ailleurs'), `${pause.pid}\n`);

        const debutEssai = Date.now();
        const execution = verifier({ REMPLACEMENT: remplacement });

        expect(existsSync(join(racine, 'remplace'))).toBe(true);
        expect(execution.status).not.toBe(0);
        expect(existsSync(enregistrement())).toBe(false);
        // Une FIFO ouverte en bloquant coûterait les 5 s du timeout dès le premier essai.
        expect(Date.now() - debutEssai).toBeLessThan(4_500);
      },
    );

    it('ExecStop tue le processus enregistré, ExecStopPost supprime l’enregistrement', () => {
      demarrer();
      const pause = fausPause();
      writeFileSync(fichierPid(), `${pause.pid}\n`);
      expect(verifier().status).toBe(0);

      const arret = lancer('ExecStop');
      expect(arret.status, arret.stderr).toBe(0);
      expect(vivant(pause.pid!)).toBe(false);
      expect(lancer('ExecStopPost').status).toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
    });

    it('ExecStop épargne un pid enregistré dont la starttime ne correspond plus', () => {
      const pause = fausPause();
      mkdirSync(join(racine, 'run-aid-ci-pause'));
      writeFileSync(enregistrement(), `${pause.pid} ${Number(debut(pause.pid!)) + 1}\n`);

      expect(lancer('ExecStop').status).toBe(0);
      expect(vivant(pause.pid!)).toBe(true);
    });

    it.skipIf(uid === 0)(
      'ExecStop ne peut pas tuer un pid réutilisé par un processus d’un autre uid (D77.4-al ; sous root, le test n’a pas de sens)',
      () => {
        // Le pid 1 appartient à root : le cas d'un pid réutilisé par un processus privilégié, à la
        // même starttime que l'enregistrement. Sans le +, le kill s'exécute sous l'uid du test.
        expect(statSync('/proc/1').uid).not.toBe(uid);
        // Review Codex 2, constat 1 : le noyau doit refuser ce kill. Aucun des uid du pid 1 n'est
        // celui du test, et le test n'a pas CAP_KILL (bit 5 de CapEff).
        const statusUn = readFileSync('/proc/1/status', 'utf8');
        const uidsUn = /^Uid:\s+(.*)$/m.exec(statusUn)![1]!.split(/\s+/);
        expect(uidsUn).not.toContain(String(uid));
        expect(uidsUn).not.toContain(String(process.geteuid?.()));
        const capacites = /^CapEff:\s+([0-9a-f]+)$/m.exec(
          readFileSync('/proc/self/status', 'utf8'),
        );
        expect(BigInt(`0x${capacites![1]}`) & 32n).toBe(0n);
        mkdirSync(join(racine, 'run-aid-ci-pause'));
        writeFileSync(enregistrement(), `1 ${debut(1)}\n`);

        const arret = lancer('ExecStop');

        expect(arret.status).not.toBe(0);
        expect(arret.stderr).toMatch(/not permitted/i);
        expect(vivant(1)).toBe(true);
      },
    );

    it('aucune commande qui tue ne porte le préfixe + (D77.4-al)', () => {
      const tueurs = Object.values(commandes)
        .flat()
        .filter(({ script, argv }) => /\bp?kill\b/.test(script ?? argv!.join(' ')));
      expect(tueurs.length).toBeGreaterThanOrEqual(2);
      for (const { prefixe } of tueurs) expect(prefixe).toBe('');
    });
  },
);
