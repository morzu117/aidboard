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
  readlinkSync,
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
// sont ceux de <racine>/faux-bin : ils n'agissent que sur les pid lancés par la fixture (pid et
// starttime notés dans <racine>/fixture-pids), jamais sur une vraie pause Podman. Le test vérifie
// qu'un témoin hors fixture, de même cmdline, survit.
// Review Codex 3, constat 1 : le PATH ne décide plus rien. Chaque pkill et pgrep du script extrait
// est remplacé par le chemin absolu, cité, du faux de la fixture ; si la substitution ne trouve pas
// exactement une occurrence de chacun, à la place attendue, le test échoue avant toute exécution.
// Un piège, en tête du PATH et hors de la racine, tient lieu de pkill et pgrep : toute résolution
// par le PATH y aboutit, laisse une trace et échoue bruyamment ; afterEach exige qu'il soit resté
// muet. Un test refait le démarrage sous une racine dont le chemin contient « : ».
// Review Codex 3, constat 2 : le kill de ExecStop sur le pid 1 est simulé par une fonction bash,
// qui note ses arguments et rend EPERM ; aucun signal réel ne part vers un processus hors fixture.
// /proc reste le vrai /proc. AID_CI_UID et AID_CI_CATATONIT viennent de l'environnement, comme du
// drop-in de l'hôte.
// D77.4-aq (re-dev 4, revues de cell-gestion et du lab) : pause.pid s'ouvre sous l'uid et le gid
// d'aid-ci, sans groupes supplémentaires, par setpriv. AID_CI_GID vient lui aussi du drop-in.
// Chaque setpriv du script extrait est remplacé, comme pkill et pgrep, par le chemin absolu cité
// d'un faux : le test n'est pas root et ne peut pas changer d'uid. Le faux exige --reuid et
// --regid égaux à l'uid et au gid attendus et --clear-groups, note ses arguments, puis exécute la
// suite de la commande en exportant SOUS_SETPRIV=1 ; avec SETPRIV_ECHEC, il échoue sans rien
// exécuter. Un faux python3 note tout appel fait hors de setpriv. Le piège couvre aussi setpriv.
// Review Codex 5, constat 1 : le faux note aussi l'issue de chaque délégation dans
// <racine>/setpriv-resultats (« refus » quand il la refuse, « echec » sous SETPRIV_ECHEC, sinon le
// code de sortie de la commande déléguée). afterEach exige qu'il n'ait jamais refusé : aucun test ne
// peut plus devenir vert parce que le faux, et non le contrôle visé, a fait échouer la vérification.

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
    let piege: string;
    let catatonit: string;
    let enfants: ChildProcess[];
    const commandes = lireCommandes();
    const fichierPid = () => join(racine, 'run', 'user', String(uid), 'libpod', 'tmp', 'pause.pid');
    const enregistrement = () => join(racine, 'run-aid-ci-pause', 'identite');
    // D77.4-aq : les arguments de chaque délégation, notés par le faux setpriv.
    const delegations = () =>
      existsSync(join(racine, 'setpriv-appels'))
        ? readFileSync(join(racine, 'setpriv-appels'), 'utf8').split('\n').filter(Boolean)
        : [];
    // Review Codex 5, constat 1 : l'issue de chaque délégation, notée par le faux setpriv.
    const resultats = () =>
      existsSync(join(racine, 'setpriv-resultats'))
        ? readFileSync(join(racine, 'setpriv-resultats'), 'utf8').split('\n').filter(Boolean)
        : [];

    // Constat 1 (review Codex 3) : citation bash d'un chemin quelconque, « : » ou apostrophe compris.
    const citer = (texte: string) => `'${texte.replaceAll("'", "'\\''")}'`;
    // Une commande pkill ou pgrep : en tête de commande, avant une espace.
    const appelsSignal = /(?<=^|[\s;|&(!])(pkill|pgrep)(?=\s)/g;
    // D77.4-aq : un setpriv en tête de commande, nommé seul ou par /usr/bin.
    const appelsSetpriv = /(?<=^|[\s;|&(!])(?:\/usr\/bin\/)?setpriv(?=\s)/g;

    function adapter(texte: string): string {
      let adapte = texte
        .replaceAll('/run/aid-ci-pause', `${racine}/run-aid-ci-pause`)
        .replaceAll('/run/user/', `${racine}/run/user/`)
        .replaceAll('chown root:root', `chown ${uid}:${gid}`)
        .replaceAll('-u aid-ci ', `-u ${uid} `);
      const reste = adapte
        .replaceAll(`${racine}/run-aid-ci-pause`, '')
        .replaceAll(`${racine}/run/user/`, '');
      expect(reste).not.toMatch(/\/run\/|root:root|-u aid-ci\b/);
      // Constat 1 (review Codex 3) : chaque pkill et pgrep devient le chemin absolu, cité, de son
      // faux. Toute occurrence restée hors substitution fait échouer le test avant l'exécution.
      const mentions = adapte.match(/\bp(?:kill|grep)\b/g)?.length ?? 0;
      let substitues = 0;
      adapte = adapte.replace(appelsSignal, (nom) => {
        substitues += 1;
        return citer(join(racine, 'faux-bin', nom));
      });
      expect(substitues, 'chaque pkill et pgrep en tête de commande').toBe(mentions);
      const fauxCites = ['pkill', 'pgrep'].map((nom) => citer(join(racine, 'faux-bin', nom)));
      let horsFaux = adapte;
      for (const cite of fauxCites) horsFaux = horsFaux.replaceAll(cite, '');
      expect(horsFaux, 'aucun pkill ni pgrep hors des faux').not.toMatch(/\bp(?:kill|grep)\b/);
      // D77.4-aq : chaque setpriv en tête de commande devient le chemin absolu, cité, de son faux.
      const mentionsSetpriv = adapte.match(/\bsetpriv\b/g)?.length ?? 0;
      let setprivSubstitues = 0;
      adapte = adapte.replace(appelsSetpriv, () => {
        setprivSubstitues += 1;
        return citer(join(racine, 'faux-bin', 'setpriv'));
      });
      expect(setprivSubstitues, 'chaque setpriv en tête de commande').toBe(mentionsSetpriv);
      expect(
        adapte.replaceAll(citer(join(racine, 'faux-bin', 'setpriv')), ''),
        'aucun setpriv hors du faux',
      ).not.toMatch(/\bsetpriv\b/);
      return adapte;
    }

    // Le piège d'abord : un pkill ou un pgrep résolu par le PATH l'atteint avant tout autre.
    const environnementDe = (env: Record<string, string> = {}) => ({
      PATH: `${piege}:${join(racine, 'faux-bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      AID_CI_UID: String(uid),
      // D77.4-aq : le gid d'aid-ci, du drop-in de l'hôte ; celui que le faux setpriv attend.
      AID_CI_GID: String(gid),
      ATTENDU_UID: String(uid),
      ATTENDU_GID: String(gid),
      AID_CI_CATATONIT: catatonit,
      FIXTURE: racine,
      ...env,
    });

    // prelude : du bash placé avant le script extrait (constat 2 de la review Codex 3).
    function lancer(cle: string, rang = 0, env: Record<string, string> = {}, prelude = '') {
      const commande = commandes[cle]?.[rang];
      expect(commande, `${cle}[${rang}]`).toBeDefined();
      const environnement = environnementDe(env);
      if (commande!.script !== undefined) {
        const script = prelude + adapter(commande!.script);
        return spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', script], {
          encoding: 'utf8',
          env: environnement,
          timeout: 30_000,
        });
      }
      expect(prelude, `${cle}[${rang}] sans script bash`).toBe('');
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

    // Constat 1 (review Codex 3) : exactement un pkill et un pgrep dans toute l'unité, en tête de
    // commande, tous deux dans ExecStartPre[1]. Vérifié avant chaque test, donc avant toute
    // exécution.
    function verifierAppelsSignal() {
      const trouves = Object.entries(commandes).flatMap(([cle, liste]) =>
        liste.flatMap(({ script, argv }, rang) => {
          const texte = script ?? argv!.join(' ');
          const mentions = texte.match(/\bp(?:kill|grep)\b/g) ?? [];
          const enTete = [...texte.matchAll(appelsSignal)].map(([nom]) => nom);
          expect(enTete, `${cle}[${rang}]`).toEqual(mentions);
          return enTete.map((nom) => `${cle}[${rang}] ${nom}`);
        }),
      );
      expect(trouves).toEqual(['ExecStartPre[1] pkill', 'ExecStartPre[1] pgrep']);
    }

    // Constat 1 (review Codex 3) : la racine est installée par cette fonction, pour qu'un test la
    // refasse sous un autre nom.
    function installerRacine(prefixe: string) {
      racine = realpathSync(mkdtempSync(join(tmpdir(), prefixe)));
      mkdirSync(join(racine, 'bin'));
      mkdirSync(join(racine, 'run', 'user', String(uid), 'libpod', 'tmp'), { recursive: true });
      catatonit = join(racine, 'bin', 'catatonit');
      copyFileSync(realpathSync('/bin/bash'), catatonit);
      chmodSync(catatonit, 0o755);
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
      // D77.4-aq : faux setpriv. Il ne change pas d'uid (le test n'est pas root), mais refuse
      // toute délégation autre que --reuid=<uid> --regid=<gid> --clear-groups.
      writeFileSync(
        join(racine, 'faux-bin', 'setpriv'),
        `#!/bin/bash
set -u
printf '%s\\n' "$*" >>"$FIXTURE/setpriv-appels"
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
        -*) echo refus >>"$FIXTURE/setpriv-resultats"; exit 2 ;;
        *) break ;;
    esac
done
(( $# )) || { echo refus >>"$FIXTURE/setpriv-resultats"; exit 2; }
if [[ $reuid != "$ATTENDU_UID" || $regid != "$ATTENDU_GID" || $vider != 1 ]]; then
    echo refus >>"$FIXTURE/setpriv-resultats"
    echo "setpriv : délégation inattendue" >&2
    exit 3
fi
if [[ -n \${SETPRIV_ECHEC:-} ]]; then
    echo echec >>"$FIXTURE/setpriv-resultats"
    echo "setpriv : échec simulé" >&2
    exit 1
fi
export SOUS_SETPRIV=1
code=0
"$@" || code=$?
echo "$code" >>"$FIXTURE/setpriv-resultats"
exit "$code"
`,
      );
      chmodSync(join(racine, 'faux-bin', 'setpriv'), 0o755);
      // D77.4-aq : faux python3, qui note tout appel fait hors de setpriv puis exécute le vrai.
      const vraiPython = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf8' });
      writeFileSync(
        join(racine, 'faux-bin', 'python3'),
        `#!/bin/bash
if [[ \${SOUS_SETPRIV:-} != 1 ]]; then printf '%s\\n' "$*" >>"$FIXTURE/python3-hors-setpriv"; fi
exec ${vraiPython.stdout.trim()} "$@"
`,
      );
      chmodSync(join(racine, 'faux-bin', 'python3'), 0o755);
    }

    beforeEach(() => {
      verifierAppelsSignal();
      enfants = [];
      // Constat 1 (review Codex 3) : le piège, hors de la racine et sans « : » dans son chemin, pour
      // rester un élément valide du PATH quelle que soit la racine.
      piege = realpathSync(mkdtempSync(join(tmpdir(), 'aid-unite-pause-piege-')));
      expect(piege).not.toContain(':');
      for (const nom of ['pkill', 'pgrep', 'setpriv']) {
        writeFileSync(
          join(piege, nom),
          `#!/bin/sh
printf '%s %s\\n' "\${0##*/}" "$*" >>${citer(join(piege, 'traces'))}
echo "PIÈGE : \${0##*/} résolu par le PATH, au lieu du faux de la fixture" >&2
exit 97
`,
        );
        chmodSync(join(piege, nom), 0o755);
      }
      installerRacine('aid-unite-pause-');
    });

    afterEach(() => {
      for (const enfant of enfants) {
        try {
          enfant.kill('SIGKILL');
        } catch {
          // Déjà mort.
        }
      }
      const issues = resultats();
      rmSync(racine, { recursive: true, force: true });
      const traces = join(piege, 'traces');
      const appelsPiege = existsSync(traces) ? readFileSync(traces, 'utf8') : '';
      rmSync(piege, { recursive: true, force: true });
      expect(appelsPiege, 'pkill, pgrep ou setpriv résolu par le PATH').toBe('');
      // Review Codex 5, constat 1 : le faux setpriv n'a refusé aucune délégation.
      expect(issues, 'délégation refusée par le faux setpriv').not.toContain('refus');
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
      // Review Codex 5, constat 1 : pause.pid a été lu à chaque essai ; le refus vient du contrôle
      // visé, non de la délégation.
      expect(resultats()).toEqual(Array<string>(10).fill('0'));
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
      // Review Codex 5, constat 1 : délégation réussie à chaque essai, refus par le repère.
      expect(resultats()).toEqual(Array<string>(10).fill('0'));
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

    // Review Codex 5, constat 1 : le processus tourne sous l'uid réel 65534. Avec AID_CI_UID=65533,
    // la délégation est valide et cohérente (uid et gid 65533 fournis, et attendus par le faux) :
    // elle réussit à chaque essai, et seul le contrôle de la ligne Uid: peut refuser. Le témoin
    // positif, même processus et AID_CI_UID=65534, est enregistré.
    it.skipIf(uid !== 0)(
      'refuse un processus d’un autre uid réel, délégation réussie, et l’enregistre sous son vrai uid (exige root : seul root lance un processus sous un autre uid ; review Codex 5, constat 1)',
      async () => {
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
        await attendreQue(() => {
          try {
            return readFileSync(`/proc/${autre.pid}/cmdline`, 'utf8') === 'catatonit\0-P\0';
          } catch {
            return false;
          }
        });
        expect(readFileSync(`/proc/${autre.pid}/status`, 'utf8')).toMatch(/^Uid:\t65534\t/m);
        // Root sans CAP_SYS_PTRACE (conteneur par défaut) ne lit pas /proc/<pid>/exe d'un autre uid :
        // le contrôle de l'exécutable refuserait alors avant la ligne Uid:. Précondition explicite.
        expect(
          () => readlinkSync(`/proc/${autre.pid}/exe`),
          'root doit lire /proc/<pid>/exe d’un autre uid (conteneur : --cap-add SYS_PTRACE)',
        ).not.toThrow();
        for (const proprietaire of ['65533', '65534']) {
          const dossier = join(racine, 'run', 'user', proprietaire, 'libpod', 'tmp');
          mkdirSync(dossier, { recursive: true });
          writeFileSync(join(dossier, 'pause.pid'), `${autre.pid}\n`);
        }
        const deleguerA = (valeur: string) => ({
          AID_CI_UID: valeur,
          AID_CI_GID: valeur,
          ATTENDU_UID: valeur,
          ATTENDU_GID: valeur,
        });

        const refus = verifier(deleguerA('65533'));

        expect(refus.error).toBeUndefined();
        expect(refus.status).not.toBe(0);
        expect(existsSync(enregistrement())).toBe(false);
        // Dix essais, dix délégations à 65533 acceptées par le faux, dix lectures réussies.
        const appels = delegations();
        expect(appels).toHaveLength(10);
        for (const appel of appels) {
          expect(appel).toMatch(
            /^--reuid=65533 --regid=65533 --clear-groups timeout 5 python3 -I -c /,
          );
          expect(appel).toContain(
            join(racine, 'run', 'user', '65533', 'libpod', 'tmp', 'pause.pid'),
          );
        }
        expect(resultats()).toEqual(Array<string>(10).fill('0'));

        // Le témoin positif : le même processus, AID_CI_UID égal à son vrai uid.
        const accepte = verifier(deleguerA('65534'));

        expect(accepte.status, accepte.stderr).toBe(0);
        expect(readFileSync(enregistrement(), 'utf8')).toBe(`${autre.pid} ${debut(autre.pid!)}\n`);
        expect(delegations().slice(10)).toHaveLength(1);
        expect(delegations()[10]).toMatch(/^--reuid=65534 --regid=65534 --clear-groups /);
        expect(resultats()).toEqual(Array<string>(11).fill('0'));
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
      // Review Codex 3, constat 1 : par le PATH, pkill et pgrep résolvent vers le piège ; le script
      // extrait appelle les faux par leur chemin absolu.
      const resolus = spawnSync('bash', ['-c', 'command -v pkill pgrep'], {
        encoding: 'utf8',
        env: environnementDe(),
      });
      expect(resolus.stdout.trim().split('\n')).toEqual([
        join(piege, 'pkill'),
        join(piege, 'pgrep'),
      ]);
      const script = adapter(commandes.ExecStartPre![1]!.script!);
      expect(script).toContain(`${citer(join(racine, 'faux-bin', 'pkill'))} -KILL`);
      expect(script).toContain(`${citer(join(racine, 'faux-bin', 'pgrep'))} -u`);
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

    // Review Codex 3, constat 1 : sous une racine dont le chemin contient « : », le répertoire des
    // faux n'est plus un élément valide du PATH, qui résoudrait alors les vrais pkill et pgrep. Le
    // démarrage ne doit rien en appeler : les faux laissent leur trace, le piège reste muet. Seul
    // ExecStartPre appelle pkill et pgrep ; ExecStartPost, lui, refuse un AID_CI_CATATONIT dont le
    // chemin contient « : ».
    it('démarre sous une racine contenant « : » sans résoudre le vrai pkill ni le vrai pgrep (review Codex 3, constat 1)', async () => {
      rmSync(racine, { recursive: true, force: true });
      installerRacine('aid-unite:pause-');
      expect(racine).toContain(':');
      // La démonstration du risque, sans signal : sans piège, ce PATH ne trouve pas les faux.
      const sansPiege = spawnSync('bash', ['-c', 'command -v pkill pgrep || true'], {
        encoding: 'utf8',
        env: { PATH: `${join(racine, 'faux-bin')}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      });
      expect(sansPiege.stdout).not.toContain(join(racine, 'faux-bin'));
      const temoin = lancerProcessus(catatonit, ['-P'], 'catatonit', false);
      const ancienne = fausPause();
      await attendreQue(() => {
        try {
          return readFileSync(`/proc/${temoin.pid}/cmdline`, 'utf8') === 'catatonit\0-P\0';
        } catch {
          return false;
        }
      });

      demarrer();

      expect(vivant(ancienne.pid!)).toBe(false);
      expect(vivant(temoin.pid!)).toBe(true);
      const appels = readFileSync(join(racine, 'appels'), 'utf8');
      expect(appels).toMatch(new RegExp(`^pkill -KILL -u ${uid} -f \\^catatonit -P\\$$`, 'm'));
      expect(appels).toMatch(new RegExp(`^pgrep -u ${uid} -f \\^catatonit -P\\$$`, 'm'));
      expect(existsSync(join(piege, 'traces'))).toBe(false);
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

    // Review Codex 3, constat 2 : aucun signal réel vers le pid 1. Le builtin kill est remplacé, dans
    // ce seul scénario, par une fonction bash définie avant le script extrait : elle note ses
    // arguments et rend l'échec du noyau, EPERM. Sous root, le test est sauté par précaution.
    const killSimule = `kill() {
    printf '%s\\n' "$*" >> "$FIXTURE/kill-simule"
    echo "kill: (\${!#}) - Operation not permitted" >&2
    return 1
}
`;

    it.skipIf(uid === 0)(
      'ExecStop échoue quand le kill d’un pid réutilisé par un autre uid est refusé (D77.4-al ; kill simulé, EPERM)',
      () => {
        // Le pid 1 appartient à root : le cas d'un pid réutilisé par un processus privilégié, à la
        // même starttime que l'enregistrement. Sans le +, le kill s'exécute sous l'uid aid-ci et le
        // noyau le refuse ; la fonction kill rend ce refus sans rien envoyer.
        const script = adapter(commandes.ExecStop![0]!.script!);
        expect(script).toMatch(/(?:^|[\s;])kill -KILL -- "\$pid";/);
        expect(script).not.toMatch(/\b(?:builtin|command|enable)\s+kill\b|\/kill\b/);
        mkdirSync(join(racine, 'run-aid-ci-pause'));
        writeFileSync(enregistrement(), `1 ${debut(1)}\n`);

        const arret = lancer('ExecStop', 0, {}, killSimule);

        expect(readFileSync(join(racine, 'kill-simule'), 'utf8')).toBe('-KILL -- 1\n');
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

    // D77.4-aq (re-dev 4, revues de cell-gestion et du lab) : root n'ouvre plus rien sous
    // /run/user/<uid>/libpod, dossier contrôlé par aid-ci. L'ouverture de pause.pid passe par
    // setpriv, sous l'uid et le gid d'aid-ci, sans groupes ; /proc et l'identité restent à root.

    it('ouvre pause.pid sous l’uid et le gid d’aid-ci, sans groupes, par setpriv, et rien d’autre (D77.4-aq)', () => {
      demarrer();
      const pause = fausPause();
      writeFileSync(fichierPid(), `${pause.pid}\n`);

      const execution = verifier();

      expect(execution.status, execution.stderr).toBe(0);
      expect(readFileSync(enregistrement(), 'utf8')).toBe(`${pause.pid} ${debut(pause.pid!)}\n`);
      // Une seule délégation pour un essai réussi : la lecture de pause.pid, et elle seule.
      const appels = delegations();
      expect(appels).toHaveLength(1);
      const [appel] = appels;
      expect(appel).toMatch(new RegExp(`(?:^|\\s)--reuid[= ]${uid}(?:\\s|$)`));
      expect(appel).toMatch(new RegExp(`(?:^|\\s)--regid[= ]${gid}(?:\\s|$)`));
      expect(appel).toMatch(/(?:^|\s)--clear-groups(?:\s|$)/);
      expect(appel).toContain('python3 -I -c');
      expect(appel).toContain('os.O_NOFOLLOW');
      expect(appel).toContain(fichierPid());
      expect(appel).not.toContain('/proc/');
      // Aucun python3 hors de setpriv : l'ouverture n'a pas lieu en root.
      expect(existsSync(join(racine, 'python3-hors-setpriv'))).toBe(false);
      // Review Codex 5, constat 1 : la délégation a réussi.
      expect(resultats()).toEqual(['0']);
    });

    it('échoue fermé quand la délégation à aid-ci échoue (D77.4-aq)', () => {
      demarrer();
      const pause = fausPause();
      writeFileSync(fichierPid(), `${pause.pid}\n`);

      const debutEssai = Date.now();
      const execution = verifier({ SETPRIV_ECHEC: '1' });

      expect(execution.error).toBeUndefined();
      expect(execution.status).not.toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
      expect(delegations().length).toBeGreaterThanOrEqual(1);
      // Le repli n'est jamais une lecture en root.
      expect(existsSync(join(racine, 'python3-hors-setpriv'))).toBe(false);
      expect(Date.now() - debutEssai).toBeLessThan(15_000);
      // La même pause, déléguée normalement, est enregistrée.
      expect(verifier().status).toBe(0);
    });

    it.each([
      ['absent', ''],
      ['non numérique', 'aid-ci'],
      ['nul', '0'],
      ['négatif', '-1'],
      ['suivi d’une espace', `${gid} `],
    ])('échoue fermé avec un AID_CI_GID %s (D77.4-aq)', (_cas, valeur) => {
      demarrer();
      const pause = fausPause();
      writeFileSync(fichierPid(), `${pause.pid}\n`);

      const execution = verifier({ AID_CI_GID: valeur });

      expect(execution.status).not.toBe(0);
      expect(existsSync(enregistrement())).toBe(false);
      expect(existsSync(join(racine, 'python3-hors-setpriv'))).toBe(false);
      // Review Codex 5, constat 1 : le gid est rejeté par l'unité, avant toute délégation ; un refus
      // du faux setpriv ne peut pas rendre ce test vert.
      expect(delegations()).toEqual([]);
      // Le témoin : la même pause, avec le gid attendu, est enregistrée.
      expect(verifier().status).toBe(0);
    });
  },
);
