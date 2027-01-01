import { parse } from 'acorn';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { UNITE_RE } from '../../ci/instance.js';
import { JOBS } from '../../ci/jobs.js';
import { UNITE_DEPOT_RE } from '../../ci/instance.js';

const sha = 'a'.repeat(40);
const nomUnite = `aid-ci-job@${sha}-gate-22.service`;
const actionGestion = 'org.freedesktop.systemd1.manage-units';
const compteStatut = 'aid-ci-statut';

async function lire(chemin: string) {
  const texte = await readFile(new URL(`../../${chemin}`, import.meta.url), 'utf8').catch(
    (erreur: NodeJS.ErrnoException) => {
      if (erreur.code !== 'ENOENT') throw erreur;
      return null;
    },
  );
  expect(texte, `Le fichier ${chemin} doit être livré`).not.toBeNull();
  return texte!;
}

async function lireService(nom: string) {
  const texte = await lire(`ci/systemd/${nom}.service`);
  const sections = texte.replace(/\\\r?\n/g, ' ').split(/^\s*\[(.+)\]\s*$/m);
  const service = sections[sections.indexOf('Service') + 1] ?? '';
  expect(sections).toContain('Service');
  const valeurs = (cle: string) =>
    service
      .split(/\r?\n/)
      .map((ligne) => ligne.trim())
      .filter((ligne) => ligne.startsWith(cle + '='))
      .map((ligne) => ligne.slice(cle.length + 1).trim());
  return { texte, valeurs };
}

function verifierNeutralite(texte: string) {
  expect(texte).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
  expect(texte).not.toMatch(/\b(?:[a-f0-9]{1,4}:){2,}[a-f0-9:]+\b|(?<![\w:])::1\b/i);
  expect(texte).not.toMatch(/\b(?:app[_ -]?id|installation[_ -]?id)\b["'`]?\s*[:=]\s*["'`]?\d+/i);
  expect(texte).not.toMatch(/\b[\w-]+(?:\.[\w-]+)*\.(?:ts\.net|local|internal|lan)\b/i);
  const hotes = texte.matchAll(
    /(?:\bssh:\/\/git@|\b[a-z][a-z+.-]*:\/\/|\bssh\s+(?:[\w-]+@)?)([\w.-]+)/gi,
  );
  for (const [, hote] of hotes) {
    expect(hote).toMatch(
      /^(?:[\w-]+\.)*example\.(?:com|org|net)$|^github\.com$|^api\.github\.com$/i,
    );
  }
}

it('borne le job et lance node avec une instance systemd séparée', async () => {
  const { valeurs, texte } = await lireService('aid-ci-job@');
  expect(valeurs('Type')).toEqual(['exec']);
  expect(valeurs('RemainAfterExit')).toEqual(['yes']);
  expect(valeurs('User')).toEqual(['aid-ci']);
  expect(valeurs('ExecStart')).toHaveLength(1);
  expect(valeurs('ExecStart')[0]).toMatch(
    /^\/(?:[^\s/]+\/)*node\s+\/(?:[^\s/]+\/)*lanceur\.mjs\s+%i$/,
  );
  expect(valeurs('Environment').join(' ')).not.toMatch(/XDG_RUNTIME_DIR|%U/);
  expect(valeurs('LogNamespace')).toEqual(['aid-ci']);
  expect(valeurs('KillMode')).toEqual(['control-group']);

  expect(valeurs('RuntimeMaxSec')).toHaveLength(1);
  const duree = /^(\d+)\s*(s|sec|min|m|h)?$/.exec(valeurs('RuntimeMaxSec')[0]!);
  expect(duree, 'RuntimeMaxSec doit fixer une durée explicite et finie').not.toBeNull();
  const [nombre, unite] = duree!.slice(1);
  const secondes =
    Number(nombre) * (unite === 'h' ? 3600 : unite === 'min' || unite === 'm' ? 60 : 1);
  expect(secondes).toBeGreaterThanOrEqual(
    Math.max(...JOBS.map(({ delaiMinutes }) => delaiMinutes)) * 60,
  );
  expect(secondes).toBeLessThanOrEqual(2 * 3600);
  expect(valeurs('NoNewPrivileges')).not.toContain('yes');
  expect(valeurs('NoNewPrivileges').join(' ')).not.toMatch(/\b(?:true|on|1)\b/i);
  const commentaires = texte
    .split('\n')
    .filter((ligne) => /^\s*[#;]/.test(ligne))
    .join('\n');
  expect(commentaires).toMatch(/newuidmap/i);
  expect(commentaires).toMatch(/setuid/i);
  verifierNeutralite(texte);
});

it('confine le service de statut à son état et documente la lecture du journal aid-ci', async () => {
  const { valeurs, texte } = await lireService(compteStatut);
  expect(valeurs('User')).toEqual([compteStatut]);
  expect(valeurs('ExecStart')).toHaveLength(1);
  expect(valeurs('ExecStart')[0]).toMatch(/^\/(?:[^\s/]+\/)*node\s+\/(?:[^\s/]+\/)*statut\.mjs$/);
  expect(valeurs('Restart')).toEqual(['always']);
  expect(valeurs('NoNewPrivileges')).toEqual(['yes']);
  expect(valeurs('ProtectSystem')).toEqual(['strict']);
  expect(valeurs('ProtectHome')).toEqual(['yes']);
  expect(valeurs('PrivateTmp')).toEqual(['yes']);
  expect(valeurs('SupplementaryGroups')).toEqual(['aid-ci']);
  expect(valeurs('ReadWritePaths')).toHaveLength(2);
  expect(valeurs('ReadWritePaths')[1]).toBe('-/var/lib/aid-ci-remise');
  const ecriture = valeurs('ReadWritePaths')[0]!;
  const etat = valeurs('StateDirectory');
  if (etat.length) {
    expect(etat).toHaveLength(1);
    expect(etat[0]).toMatch(/^(?:aid-ci-statut|aid-ci\/statut)$/);
    expect([`/var/lib/${etat[0]}`, `%S/${etat[0]}`]).toContain(ecriture);
  } else {
    expect(ecriture).toMatch(/^(?:\/var\/lib|%S)\/(?:aid-ci-statut|aid-ci\/statut)$/);
  }
  const commentaires = texte
    .split('\n')
    .filter((ligne) => /^\s*[#;]/.test(ligne))
    .join(' ');
  expect(commentaires).toMatch(/journal.*aid-ci/i);
  expect(texte).not.toContain('systemd-journal');
  verifierNeutralite(texte);
});

it('borne le stockage et le débit dans le journal des jobs', async () => {
  const texte = await lire('ci/systemd/journald@aid-ci.conf');
  expect(texte).toMatch(/^\[Journal\]$/m);
  expect(Number(texte.match(/^SystemMaxUse=([1-9]\d*)M$/m)?.[1])).toBeLessThanOrEqual(512);
  expect(Number(texte.match(/^RateLimitIntervalSec=([1-9]\d*)s$/m)?.[1])).toBeLessThanOrEqual(60);
  expect(Number(texte.match(/^RateLimitBurst=([1-9]\d*)$/m)?.[1])).toBeLessThanOrEqual(10_000);
  expect(texte).toMatch(/^# .+journal système/m);
  verifierNeutralite(texte);
});

it('accorde uniquement start et stop sur le motif exact de DM123', async () => {
  const texte = await lire('ci/polkit/50-aid-ci.rules');
  type Action = { id: string; lookup: (cle: string) => string | null };
  type Regle = (action: Action, sujet: { user: string }) => unknown;
  const regles: Regle[] = [];
  const sources: string[] = [];
  const Result = { YES: 'yes', NO: 'no', NOT_HANDLED: 'not-handled' };
  const contexte = {
    polkit: { Result, addRule: (regle: Regle) => regles.push(regle) },
    sources,
  };
  runInNewContext(
    `
    const tester = RegExp.prototype.test;
    const executer = RegExp.prototype.exec;
    RegExp.prototype.test = function (valeur) {
      sources.push(this.source);
      return tester.call(this, valeur);
    };
    RegExp.prototype.exec = function (valeur) {
      sources.push(this.source);
      return executer.call(this, valeur);
    };
    ${texte}
  `,
    contexte,
    { timeout: 1000 },
  );
  function autorise(
    unit: string | null,
    verb: string | null,
    user = compteStatut,
    id = actionGestion,
  ) {
    const action = {
      id,
      lookup: (cle: string) => ({ unit, verb })[cle as 'unit' | 'verb'] ?? null,
    };
    return regles.some((regle) => regle(action, { user }) === Result.YES);
  }
  expect(autorise(nomUnite, 'start')).toBe(true);
  expect(autorise(nomUnite, 'stop')).toBe(true);
  expect(sources).toContain(UNITE_RE.source);
  for (const unite of [
    nomUnite.replace('gate-22', 'gate 22'),
    nomUnite.replace('.service', '.timer'),
    nomUnite.replace('aid-ci-job', 'autre-job'),
    `${nomUnite} ${nomUnite}`,
    nomUnite.replace(sha, sha.slice(1)),
    nomUnite.replace(sha, sha + 'a'),
    nomUnite.replace(sha, sha.toUpperCase()),
    null,
  ]) {
    for (const verbe of ['start', 'stop']) expect(autorise(unite, verbe)).toBe(false);
  }
  expect(autorise(nomUnite, 'restart')).toBe(false);
  expect(autorise(nomUnite, null)).toBe(false);
  expect(autorise(nomUnite, 'start', 'aid-ci')).toBe(false);
  expect(
    autorise(nomUnite, 'stop', compteStatut, 'org.freedesktop.systemd1.manage-unit-files'),
  ).toBe(false);
});

function configurerPolkitDepot(texte: string) {
  type Action = { id: string; lookup: (cle: string) => string | null };
  type Regle = (action: Action, sujet: { user: string }) => unknown;
  const regles: Regle[] = [];
  const sources: string[] = [];
  const Result = { YES: 'yes', NO: 'no', NOT_HANDLED: 'not-handled' };
  const contexte = {
    polkit: { Result, addRule: (regle: Regle) => regles.push(regle) },
    sources,
  };
  runInNewContext(
    `
    const tester = RegExp.prototype.test;
    const executer = RegExp.prototype.exec;
    RegExp.prototype.test = function (valeur) {
      sources.push(this.source);
      return tester.call(this, valeur);
    };
    RegExp.prototype.exec = function (valeur) {
      sources.push(this.source);
      return executer.call(this, valeur);
    };
    ${texte}
  `,
    contexte,
    { timeout: 1000 },
  );
  function autorise(
    unit: string | null,
    verb: string | null,
    user = compteStatut,
    id = actionGestion,
  ) {
    const action = {
      id,
      lookup: (cle: string) => ({ unit, verb })[cle as 'unit' | 'verb'] ?? null,
    };
    return regles.some((regle) => regle(action, { user }) === Result.YES);
  }
  return { autorise, sources };
}

it('accorde aussi start et stop sur le motif des dépôts inscrits de DM157, borné à 166 caractères', async () => {
  const texte = await lire('ci/polkit/50-aid-ci.rules');
  const { autorise, sources } = configurerPolkitDepot(texte);
  const teteDepot = 'a'.repeat(40);
  const mainDepot = 'b'.repeat(40);
  const nomUniteDepot = `aid-ci-job@mon-depot-${teteDepot}-${mainDepot}-gate-22.service`;

  expect(autorise(nomUniteDepot, 'start')).toBe(true);
  expect(autorise(nomUniteDepot, 'stop')).toBe(true);
  expect(sources).toContain(UNITE_DEPOT_RE.source);

  const uniteTropLongue = `aid-ci-job@${'d'.repeat(32)}-${teteDepot}-${mainDepot}-${'j'.repeat(33)}.service`;
  expect(uniteTropLongue.length).toBeGreaterThan(166);

  for (const unite of [
    uniteTropLongue,
    nomUniteDepot.replace('.service', '.timer'),
    `${nomUniteDepot} ${nomUniteDepot}`,
    nomUniteDepot.replace(teteDepot, teteDepot.toUpperCase()),
  ]) {
    for (const verbe of ['start', 'stop']) expect(autorise(unite, verbe)).toBe(false);
  }
  expect(autorise(nomUniteDepot, 'restart')).toBe(false);
  expect(autorise(nomUniteDepot, 'start', 'aid-ci')).toBe(false);
  expect(
    autorise(nomUniteDepot, 'stop', compteStatut, 'org.freedesktop.systemd1.manage-unit-files'),
  ).toBe(false);
});

it('écrit la règle polkit dans le JavaScript que polkitd compile (ES5, Duktape)', async () => {
  // polkitd rejette tout le fichier s'il ne compile pas, et Node accepte plus que lui :
  // le 18 décembre, une virgule finale a bloqué tous les jobs, aidboard compris.
  const es5 = (texte: string) => parse(texte, { ecmaVersion: 5, sourceType: 'script' });
  const texte = await lire('ci/polkit/50-aid-ci.rules');
  expect(() => es5(texte)).not.toThrow();
  // Témoin : la règle de #242, avec sa virgule finale, est bien refusée.
  expect(() => es5(texte.replace(/^(\s*)unite$/m, '$1unite,'))).toThrow();
});

it('décrit l’installation, les gestes 4 bis et l’ordre DM129 puis la mise à jour DM131', async () => {
  const guide = await lire('docs/ci-locale.md');
  const titres = guide.match(/^#{1,6}\s+.+$/gm)?.join('\n') ?? '';
  expect(titres).toMatch(/installation/i);
  expect(titres).toMatch(/administration|4 bis/i);
  expect(titres).toMatch(/mise à jour|actualisation/i);
  expect(titres).toMatch(/groupes|droits.*root|accès.*root/i);
  for (const geste of [
    /\bpodman\b/i,
    /\baid-ci\b/,
    /\baid-ci-statut\b/,
    /\baid-ci-job@/,
    /\broot\b/,
    /\bloginctl\s+enable-linger\b/,
    /\bpolkit\b/i,
    /compte.{0,45}administration/i,
    /\bNOPASSWD\b/,
    /\bdocker\b/i,
    /\blxd\b/i,
  ])
    expect(guide).toMatch(geste);

  const sortieSudo = String.raw`(?:retrait|retir\w*|sort\w*|quitt\w*|enlev\w*|supprim\w*)[^.!?]{0,100}\bsudo\b`;
  const cleApp = String.raw`clé[^.!?]{0,40}(?:App|privée)`;
  const ordre = [
    `après[^.!?]{0,55}${sortieSudo}[^.!?]{0,140}${cleApp}`,
    `${cleApp}[^.!?]{0,100}après[^.!?]{0,55}${sortieSudo}`,
    `${sortieSudo}[\\s\\S]{0,220}(?:ensuite|puis|seulement après)[^.!?]{0,100}${cleApp}`,
  ].join('|');
  expect(guide, 'DM129 place la copie de la clé après la sortie du groupe sudo').toMatch(
    new RegExp(ordre, 'i'),
  );
  expect(guide).toMatch(/(?:depuis|sur|de)\s+`?main`?/i);
  expect(guide).toMatch(/apr[eè]s.{0,50}(?:merge|fusion)/i);
  expect(guide).toMatch(/`ci\/`|\bci\//);
  // La garde du dépôt couvre également docs/ dès que le guide est suivi par git.
  verifierNeutralite(guide);
});

// 77.4.5 : le processus pause de Podman tenu par une unité dédiée (D77.4-ac, ad, ai, aj).
const unitePause = 'aid-ci-podman-pause.service';

async function lireSections(chemin: string) {
  const texte = await lire(chemin);
  const sections = texte.replace(/\\\r?\n/g, ' ').split(/^\s*\[(.+)\]\s*$/m);
  const valeurs = (section: string, cle: string) =>
    sections
      .flatMap((corps, index) =>
        index % 2 === 0 && sections[index - 1] === section ? [corps] : [],
      )
      .flatMap((corps) => corps.split(/\r?\n/))
      .map((ligne) => ligne.trim())
      .filter((ligne) => ligne.startsWith(cle + '='))
      .map((ligne) => ligne.slice(cle.length + 1).trim());
  // Les dépendances d'unité acceptent une liste séparée par des espaces.
  const liste = (section: string, cle: string) =>
    valeurs(section, cle).flatMap((valeur) => valeur.split(/\s+/).filter(Boolean));
  const commentaires = texte
    .split('\n')
    .filter((ligne) => /^\s*[#;]/.test(ligne))
    .join(' ');
  return { texte, valeurs, liste, commentaires };
}

it('crée le processus pause dans une unité oneshot dédiée, sans PrivateTmp ni Restart (D77.4-ac)', async () => {
  const { texte, valeurs, commentaires } = await lireSections(`ci/systemd/${unitePause}`);
  expect(valeurs('Service', 'Type')).toEqual(['oneshot']);
  expect(valeurs('Service', 'RemainAfterExit')).toEqual(['yes']);
  expect(valeurs('Service', 'User')).toEqual(['aid-ci']);
  expect(valeurs('Service', 'KillMode')).toEqual(['control-group']);
  expect(valeurs('Service', 'WorkingDirectory')).toEqual(['/']);
  // D77.4-ak : seul ExecStart tourne en aid-ci, sans préfixe.
  expect(valeurs('Service', 'ExecStart')).toEqual(['/usr/bin/podman unshare true']);
  expect(valeurs('Service', 'ProtectSystem')).toEqual(['strict']);
  expect(valeurs('Service', 'ProtectHome')).toEqual(['tmpfs']);
  expect(valeurs('Service', 'ReadWritePaths')).toEqual(['/var/lib/aid-ci']);
  expect(valeurs('Install', 'WantedBy')).toEqual(['multi-user.target']);
  // Les conteneurs vivent dans l'espace de montage de cette unité : son /tmp ne doit pas disparaître.
  expect(texte).not.toMatch(/^\s*PrivateTmp\s*=/m);
  expect(texte).not.toMatch(/^\s*Restart(?:Sec)?\s*=/m);
  // Le runtime et l'UID dépendent de l'hôte : ils viennent du drop-in produit par deploie.sh.
  expect(valeurs('Service', 'Environment').join(' ')).not.toMatch(/XDG_RUNTIME_DIR|AID_CI_UID/);
  // DM138 : newuidmap est setuid, comme pour le job.
  expect(valeurs('Service', 'NoNewPrivileges').join(' ')).not.toMatch(/\b(?:yes|true|on|1)\b/i);
  expect(valeurs('Service', 'RestrictSUIDSGID').join(' ')).not.toMatch(/\b(?:yes|true|on|1)\b/i);
  // Condition 4 du lab : redémarrer l'unité tue les conteneurs en cours.
  expect(commentaires).toMatch(/\brestart\b/i);
  expect(commentaires).toMatch(/conteneurs?/i);
  expect(commentaires).toMatch(/\bjobs?\b/i);
  // D77.4-ak : KillMode=control-group reste, sans effet sur le processus pause, et le commentaire le dit.
  expect(commentaires).toMatch(/KillMode/);
  verifierNeutralite(texte);
});

// D77.4-ak : l'identité du processus pause écrite par l'unité. Review Codex (D77.4-al, am) :
// les kill ne tournent plus en root ; seules la suppression et l'écriture de l'enregistrement, et
// le repère de temps, gardent le « + ».
it('enregistre, tue et vérifie le processus pause par des commandes en ligne (D77.4-ak, al, am)', async () => {
  const { valeurs } = await lireSections(`ci/systemd/${unitePause}`);
  const identite = '/run/aid-ci-pause/identite';
  const prefixe = (ligne: string) => /^[-+@:!|]*/.exec(ligne)![0];
  // Choix du testeur, maintenu : écrites en ligne dans l'unité, sans script séparé, et jamais
  // le « - » qui ignorerait l'échec.
  const commandes = (cle: string) => {
    const lignes = valeurs('Service', cle);
    for (const ligne of lignes) {
      expect(prefixe(ligne), `${cle} sans préfixe autre que +`).toMatch(/^\+?$/);
      expect(ligne).not.toMatch(/\.(?:sh|bash|py|mjs|js)\b|\/opt\/aid-ci\b|\/usr\/local\//);
    }
    return lignes;
  };
  const avant = commandes('ExecStartPre');
  const apres = commandes('ExecStartPost');
  const arret = commandes('ExecStop');
  const apresArret = commandes('ExecStopPost');

  // D77.4-al : aucune commande qui tue ne tourne en root.
  for (const ligne of [...avant, ...apres, ...arret, ...apresArret]) {
    if (/\b(?:p?kill)\b/.test(ligne)) expect(prefixe(ligne), ligne.slice(0, 80)).toBe('');
  }

  // ExecStartPre : supprime l'enregistrement (root), tue tous les processus pause d'aid-ci
  // (aid-ci), puis écrit le repère de temps (root), dans cet ordre.
  expect(avant).toHaveLength(3);
  expect(prefixe(avant[0]!)).toBe('+');
  expect(avant[0]).toContain(identite);
  expect(avant[0]).toMatch(/\brm\b/);
  expect(prefixe(avant[1]!)).toBe('');
  expect(avant[1]).toContain('pkill -KILL -u aid-ci -f "^catatonit -P$$"');
  expect(prefixe(avant[2]!)).toBe('+');
  expect(avant[2]).toContain('/run/aid-ci-pause/repere');
  expect(avant[2]).toContain('getconf CLK_TCK');
  expect(avant[2]).toContain('/proc/uptime');

  // ExecStop (aid-ci) : tue le processus enregistré si son pid et sa starttime correspondent
  // encore. ExecStopPost (root) supprime l'enregistrement.
  expect(arret).toHaveLength(1);
  expect(arret[0]).toContain(identite);
  expect(arret[0]).toMatch(/\/proc\//);
  expect(arret[0]).toMatch(/\/stat\b/);
  expect(arret[0]).toMatch(/\bkill\b/);
  expect(apresArret).toHaveLength(1);
  expect(prefixe(apresArret[0]!)).toBe('+');
  expect(apresArret[0]).toContain(identite);
  expect(apresArret[0]).toMatch(/\brm\b/);

  // ExecStartPost (root) : lit pause.pid sous le runtime d'aid-ci, vérifie la provenance du
  // processus (D77.4-am), puis écrit `<pid> <starttime>` atomiquement, root en 0644, dossier
  // root en 0755.
  expect(apres).toHaveLength(1);
  const post = apres[0]!;
  expect(prefixe(post)).toBe('+');
  expect(post).toMatch(/AID_CI_UID/);
  expect(post).toMatch(/AID_CI_CATATONIT/);
  expect(post).toMatch(/\/run\/user\//);
  expect(post).toContain('/libpod/tmp/pause.pid');
  expect(post).toContain('/run/aid-ci-pause/repere');
  expect(post).toMatch(/\/proc\//);
  expect(post).toMatch(/\/stat\b/);
  expect(post).toMatch(/\/status\b/);
  expect(post).toMatch(/\/exe\b/);
  expect(post).toMatch(/\/cmdline\b/);
  expect(post).toMatch(/\bUid\b/);
  // Constat 3 : lecture bornée sous timeout. Review Codex 2, constat 4 : par python3 -I, ouverte
  // sans suivre de lien puis vérifiée sur le descripteur, au lieu de -f, ! -L puis head -c 32.
  expect(post).toContain('timeout 5 python3 -I -c');
  expect(post).toContain('os.O_NOFOLLOW');
  expect(post).toContain('os.O_NONBLOCK');
  expect(post).toContain('stat.S_ISREG(os.fstat(fd).st_mode)');
  expect(post).toContain('os.read(fd, 33)');
  expect(post).toContain('len(d) <= 32');
  expect(post).not.toMatch(/\bhead -c 32\b/);
  expect(post).toContain('/run/aid-ci-pause');
  expect(post).toContain(identite);
  expect(post).toMatch(/\b0?755\b/);
  expect(post).toMatch(/\b0?644\b/);
  // Écriture atomique : un fichier temporaire renommé sur l'enregistrement.
  expect(post).toMatch(/\bmv\b/);
  // Choix du testeur : pas de RuntimeDirectory, que systemd donnerait à User=aid-ci.
  expect(valeurs('Service', 'RuntimeDirectory')).toEqual([]);
  // Le chemin de catatonit dépend de l'hôte : il vient du drop-in produit par deploie.sh.
  expect(valeurs('Service', 'Environment').join(' ')).not.toMatch(/AID_CI_CATATONIT/);
});

it('fait dépendre le job et le statut de l’unité pause (D77.4-ad, lab)', async () => {
  const job = await lireSections('ci/systemd/aid-ci-job@.service');
  expect(job.liste('Unit', 'Requires')).toContain(unitePause);
  expect(job.liste('Unit', 'After')).toContain(unitePause);

  // Relecture du lab : Requires= et After= pour le statut, et non Wants=.
  const statut = await lireSections(`ci/systemd/${compteStatut}.service`);
  expect(statut.liste('Unit', 'Requires')).toContain(unitePause);
  expect(statut.liste('Unit', 'After')).toContain(unitePause);
});

it('garde PrivateTmp au job et dit qu’il ne protège plus que le client Podman (D77.4-ai)', async () => {
  const { valeurs, commentaires } = await lireSections(
    'ci/systemd/aid-ci-job@.service.d/50-durcissement.conf',
  );
  expect(valeurs('Service', 'PrivateTmp')).toEqual(['yes']);
  expect(commentaires).toMatch(/client[^#]{0,40}podman/i);
  expect(commentaires).toMatch(/pause/i);
});

it('documente l’unité pause, les gestes root et la vérification après un reboot (D77.4-aj)', async () => {
  const guide = await lire('docs/ci-locale.md');
  // Une étape court jusqu'à l'étape suivante, sous-puces comprises (première liste numérotée).
  const etape = (numero: number) =>
    guide.match(new RegExp(`^${numero}\\.\\s[\\s\\S]*?(?=^\\d+\\.\\s|^#)`, 'm'))?.[0] ?? '';

  // Étape 7 : l'unité pause est copiée avec les autres, puis activée et démarrée.
  expect(etape(7)).toContain(`ci/systemd/${unitePause}`);
  expect(etape(7)).toMatch(/systemctl enable --now aid-ci-podman-pause\.service/);
  // Condition 3 du lab : le linger d'aid-ci reste à l'étape 2.
  expect(etape(2)).toMatch(/loginctl enable-linger aid-ci\b/);

  // La règle polkit et les unités de base sont des gestes root, que le timer ne déploie pas.
  const phrases = guide.split(/(?<=[.!?])\s+/);
  expect(
    phrases.some(
      (phrase) =>
        /gestes? (?:de )?root/i.test(phrase) &&
        /polkit/i.test(phrase) &&
        /timer|déployeur/i.test(phrase),
    ),
  ).toBe(true);
  expect(guide).toMatch(/journalctl -u polkit/);

  // Condition 5 du lab : la vérification après un reboot.
  const titre = /^(#{1,6})\s+Après un (?:reboot|redémarrage)\b.*$/m.exec(guide);
  expect(titre, 'Section « Après un reboot » attendue').not.toBeNull();
  const suite = guide.slice(titre!.index + titre![0].length);
  const fin = suite.search(/^#{1,6}\s/m);
  const section = fin < 0 ? suite : suite.slice(0, fin);
  expect(section).toMatch(/pause\.pid/);
  expect(section).toMatch(/\/run\/user\/[^\s/]+\/libpod\/tmp/);
  expect(section).toMatch(/\/proc\/[^\s/]+\/root\/tmp/);
  // D77.4-ak : l'identité se vérifie contre l'enregistrement de l'unité, plus par le cgroup.
  expect(section).toContain('/run/aid-ci-pause/identite');
  expect(section).toContain(unitePause);

  // La migration depuis l'unité provisoire de la réparation du 18 décembre.
  const provisoire = guide.indexOf('aid-ci-pause-provisoire');
  expect(provisoire, 'Migration depuis aid-ci-pause-provisoire attendue').toBeGreaterThanOrEqual(0);
  expect(guide.slice(Math.max(0, provisoire - 400), provisoire + 400)).toMatch(/arr[eê]t|stop/i);
  verifierNeutralite(guide);
});

// Review Codex, constat 7 : l'unité pause et son drop-in, le démarrage et la vérification de la
// pause, puis seulement la construction des images.
it('fait construire les images après le démarrage et la vérification de la pause', async () => {
  const guide = await lire('docs/ci-locale.md');
  const etape = (numero: number) =>
    guide.match(new RegExp(`^${numero}\\.\\s[\\s\\S]*?(?=^\\d+\\.\\s|^#)`, 'm'))?.[0] ?? '';
  expect(etape(5)).toMatch(/après l'étape 7/);
  expect(etape(5)).toMatch(/pause démarrée et vérifiée/);
  expect(etape(7)).toMatch(/seulement ensuite la construction des images/);
  expect(etape(7)).toMatch(/ExecStartPre/);
});

// Review Codex 2, constat 2 : la migration ne prescrit plus de kill à la main en root.
it('migre depuis l’unité provisoire sans kill à la main : arrêt, puis démarrage de l’unité', async () => {
  const guide = await lire('docs/ci-locale.md');
  const titre = /^#{1,6}\s+Migration depuis l'unité provisoire.*$/m.exec(guide);
  expect(titre).not.toBeNull();
  const suite = guide.slice(titre!.index + titre![0].length);
  const section = suite.slice(0, suite.search(/^#{1,6}\s/m));
  expect(section).toContain('systemctl stop aid-ci-pause-provisoire.service');
  expect(section).not.toMatch(/\bkill\b|puis le tuer|\/proc\/<PID>\/status/);
  expect(section).toMatch(/ExecStartPre[^.]*sous `aid-ci`[^.]*le tue/);
});

// Review Codex 2, constat 6 : pas de garantie absolue ; Requires= et les limites documentés.
it('ne surestime pas les garanties de l’unité pause', async () => {
  const guide = await lire('docs/ci-locale.md');
  const { commentaires } = await lireSections(`ci/systemd/${unitePause}`);
  for (const texte of [guide, commentaires]) {
    expect(texte).not.toMatch(/ne le crée jamais|ne démarre que sans job actif/);
    expect(texte).toMatch(/Requires=[^.]*implicitement/);
    expect(texte).toMatch(/10 ms/);
  }
  expect(guide).toMatch(/Règle d'exploitation, et non garantie technique/);
  expect(guide).toMatch(/`pause.pid` appartient à `aid-ci`, qui peut le remplacer à tout moment/);
  expect(commentaires).toMatch(/Règle d'exploitation, et non garantie/);
});

// Review Codex 3, constat 3 : l'échec de dépendance systemd (aucun message du lanceur) se distingue
// de l'échec de la garde du lanceur (panne de l'hôte, avec message).
it('distingue l’échec de dépendance systemd de l’échec de la garde du lanceur', async () => {
  const guide = await lire('docs/ci-locale.md');
  const job = await lireSections('ci/systemd/aid-ci-job@.service');
  // Les lignes de commentaire, jointes sans leur « # ».
  const commentairesJob = job.commentaires.replace(/\s*#\s*/g, ' ');
  for (const texte of [guide, commentairesJob]) {
    expect(texte).not.toMatch(/jamais dans un job|chaque job finit en panne de l'hôte/);
    expect(texte).toMatch(
      /Requires=`? et `?After=`? empêchent le démarrage d[eu]s? jobs?\s*:\s*échec de dépendance systemd, le lanceur ne tourne pas et n'écrit aucun\s+message/,
    );
    expect(texte).toMatch(/c'est la garde\s+du lanceur qui échoue\s*:[^.]*panne de l'hôte/);
  }
  expect(guide).toMatch(
    /garde du lanceur qui échoue : le job finit en panne de l'hôte, avec « Processus pause de Podman absent, hors de son unité, ou \/tmp perdu »/,
  );
});

// ---------------------------------------------------------------------------------------------
// 77.4.5, re-dev 4 (21/12) : revues de cell-gestion (DM 127717) et du lab (127721, 127726).

// Une section du guide, de son titre jusqu'au titre suivant de même niveau ou plus haut.
async function sectionDuGuide(titre: RegExp) {
  const guide = await lire('docs/ci-locale.md');
  const entete = new RegExp(`^(#{1,6})\\s+${titre.source}.*$`, 'm').exec(guide);
  expect(entete, `Section « ${titre.source} » attendue`).not.toBeNull();
  const niveau = entete![1]!.length;
  const suite = guide.slice(entete!.index + entete![0].length);
  const fin = suite.search(new RegExp(`^#{1,${niveau}}\\s`, 'm'));
  return fin < 0 ? suite : suite.slice(0, fin);
}

// D77.4-aq : dans l'ExecStartPost (root), l'ouverture de pause.pid passe par setpriv sous l'uid et
// le gid d'aid-ci, sans groupes ; la lecture de /proc et l'écriture de l'identité restent en root.
it('ouvre pause.pid sous aid-ci par setpriv dans l’ExecStartPost, le reste en root (D77.4-aq)', async () => {
  const { valeurs } = await lireSections(`ci/systemd/${unitePause}`);
  const apres = valeurs('Service', 'ExecStartPost');
  expect(apres).toHaveLength(1);
  const post = apres[0]!;
  // Le préfixe + reste : /proc et /run/aid-ci-pause/identite sont l'affaire de root.
  expect(/^[-+@:!|]*/.exec(post)![0]).toBe('+');
  expect(post).toContain('/run/aid-ci-pause/identite');
  // Choix du testeur : setpriv, nommé seul ou par /usr/bin, porte exactement --reuid, --regid et
  // --clear-groups, dans n'importe quel ordre, puis la lecture bornée inchangée.
  expect(post).toMatch(
    /(?:^|[\s;|&(!])(?:\/usr\/bin\/)?setpriv\s+(?:--(?:reuid|regid)[= ]\S+\s+|--clear-groups\s+){3}(?:--\s+)?timeout 5 python3 -I -c/,
  );
  expect(post).toMatch(/--reuid[= ]/);
  expect(post).toMatch(/--regid[= ]/);
  expect(post).toMatch(/--clear-groups\b/);
  // Le gid vient du drop-in (Environment=AID_CI_GID=<gid>) ; ses valeurs sont exercées par
  // test/ci/unite-pause.test.ts.
  expect(post).toMatch(/\bAID_CI_GID\b/);
  expect(valeurs('Service', 'Environment').join(' ')).not.toMatch(/AID_CI_GID/);
  // Une seule délégation, et un seul python3 : celui qui ouvre pause.pid.
  expect(post.match(/\bsetpriv\b/g)).toHaveLength(1);
  expect(post.match(/\bpython3\b/g)).toHaveLength(1);
});

// D77.4-an, bloquants 1 à 3 de cell-gestion : la migration devient la procédure root de l'administrateur,
// dans cet ordre. L'ordre est vérifié par position dans la section.
it('migre par installer.sh sur un clone vérifié, timer arrêté avant le merge, trois unités copiées, puis reboot (D77.4-an)', async () => {
  const section = await sectionDuGuide(/Migration depuis l'unité provisoire/);
  // Choix du testeur : la procédure est une liste numérotée ; une étape court jusqu'à la suivante.
  const etapes = [...section.matchAll(/^\d+\.\s[\s\S]*?(?=^\d+\.\s|(?![\s\S]))/gm)];
  expect(etapes.length).toBeGreaterThanOrEqual(6);
  const etapeA = (position: number) =>
    etapes.find(
      ({ index, 0: texte }) => index <= position && position < index + texte.length,
    )?.[0] ?? '';
  let curseur = -1;
  const ensuite = (nom: string, motif: RegExp) => {
    const re = new RegExp(motif.source, motif.flags.replace('g', '') + 'g');
    re.lastIndex = curseur + 1;
    const trouve = re.exec(section);
    expect(trouve, `${nom}, après la position ${curseur}`).not.toBeNull();
    curseur = trouve!.index;
    return trouve!.index;
  };

  // 1. Le timer s'arrête en premier, avant le merge de la PR.
  const timer = ensuite('arrêt du timer', /systemctl stop aid-ci-deploie\.timer\b/);
  expect(timer, 'premier systemctl de la migration').toBe(section.search(/\bsystemctl\s/));
  expect(etapeA(timer)).toMatch(/avant[^.]{0,40}(?:merge|fusion)/i);
  // 2. Le merge, puis un clone propre du main mergé, tête vérifiée : une étape distincte.
  const clone = ensuite('clone du main mergé', /\bclone\b/);
  expect(etapeA(clone)).not.toBe(etapeA(timer));
  expect(etapeA(clone)).toMatch(/\bmerg|fusionn/i);
  expect(etapeA(clone)).toMatch(/\bmain\b/);
  expect(etapeA(clone)).toMatch(/v[ée]rifi/i);
  // 3. Le superviseur arrêté, puis aucun job actif.
  ensuite('arrêt du superviseur', /systemctl stop aid-ci-statut\.service\b/);
  const jobs = ensuite('contrôle d’absence de job', /aid-ci-job@/);
  expect(etapeA(jobs)).toMatch(/aucun/i);
  // 4. Les TROIS unités copiées, puis daemon-reload, puis enable de la pause sans la démarrer.
  const depart = curseur;
  const copies = [
    'ci/systemd/aid-ci-job@.service',
    'ci/systemd/aid-ci-statut.service',
    'ci/systemd/aid-ci-podman-pause.service',
  ].map((unite) => {
    curseur = depart;
    return ensuite(`copie de ${unite}`, new RegExp(unite.replace(/[.@]/g, '\\$&')));
  });
  curseur = Math.max(...copies);
  expect(etapeA(curseur)).toMatch(/\/etc\/systemd\/system/);
  ensuite('daemon-reload', /systemctl daemon-reload\b/);
  const activation = ensuite(
    'activation de la pause',
    /systemctl enable aid-ci-podman-pause\.service\b/,
  );
  expect(etapeA(activation)).toMatch(/sans[^.]{0,30}d[ée]marr/i);
  expect(section).not.toMatch(/enable --now/);
  // 5. L'unité provisoire arrêtée.
  ensuite('arrêt de l’unité provisoire', /systemctl stop aid-ci-pause-provisoire\.service\b/);
  // 6. installer.sh sur le clone vérifié, et non plus le déployeur installé.
  ensuite('installer.sh', /\bbash\s+\S*ci\/deploiement\/installer\.sh\s+<clone[^>]*>/);
  expect(section).not.toMatch(/systemctl start aid-ci-deploie\.service/);
  // 7. Les vérifications de « Après un reboot ».
  ensuite('vérifications', /« Après un reboot »/);
  // 8. Un reboot, puis la preuve d'écriture du lab (D77.4-ap).
  ensuite('reboot', /(?<!Après un )\breboot\b/);
  const reboot = curseur;
  for (const [nom, motif] of [
    ['rejugement d’une PR', /rejug/i],
    ['copie de travail', /\/var\/lib\/aid-ci\/travail\b/],
    ['node_modules', /node_modules/],
  ] as const) {
    curseur = reboot;
    ensuite(nom, motif);
  }
});

// D77.4-an : le timer ne met jamais à jour deploie.sh ; seul installer.sh le fait.
it('dit que deploie.sh n’est mis à jour que par installer.sh, jamais par le timer (D77.4-an)', async () => {
  const section = await sectionDuGuide(/Mise à jour de `ci\/`/);
  const phrases = section.replace(/\s*\n\s*/g, ' ').split(/(?<=[.!?])\s+/);
  expect(
    phrases.some(
      (phrase) =>
        /deploie\.sh/.test(phrase) &&
        /installer\.sh/.test(phrase) &&
        /timer/.test(phrase) &&
        /\bque par\b|\bjamais\b|\bseul\b/i.test(phrase),
    ),
    'une phrase : deploie.sh mis à jour par installer.sh seul, jamais par le timer',
  ).toBe(true);
});

// D77.4-ao, point 5 de cell-gestion : la pause attend le gestionnaire utilisateur d'aid-ci.
it('documente Wants= et After=user@<UID>.service pour la pause, et leur vérification après un reboot (D77.4-ao)', async () => {
  const guide = await lire('docs/ci-locale.md');
  const installation = await sectionDuGuide(/Installation/);
  expect(installation).toMatch(/`?Wants=`?[^.]{0,80}`?After=`?[^.]{0,80}user@<UID>\.service/);
  const reboot = await sectionDuGuide(/Après un reboot/);
  expect(reboot).toContain('systemctl is-active user@<UID>.service');
  expect(guide).not.toMatch(/Requires=`?\s*`?user@/);
});

// D77.4-ap, relecture du lab (127726) : la preuve d'écriture par le conteneur, pas un verdict seul.
it('demande la preuve d’écriture du conteneur après un reboot et dans la migration (D77.4-ap)', async () => {
  const reboot = await sectionDuGuide(/Après un reboot/);
  // Le contrôle existant reste.
  expect(reboot).toMatch(/Deux jobs à la suite passent pasta/);
  expect(reboot).toMatch(/rejug[^.]*\bPR\b|\bPR\b[^.]*rejug/i);
  expect(reboot).toMatch(/\/var\/lib\/aid-ci\/travail\b/);
  expect(reboot).toMatch(/node_modules/);
  expect(reboot).toMatch(/appartien\w*\s+à\s+`?aid-ci`?|propriét\w*\s+(?:de\s+|d')`?aid-ci`?/i);
  expect(reboot).toMatch(/mtime[^.]*postérieur[^.]*début du job/i);
  expect(reboot).toMatch(/traces?[^.]{0,40}e2e|e2e[^.]{0,40}traces?/i);
  expect(reboot).toMatch(/verdict vert[^.]*ne suffit pas/i);
  // La migration la demande aussi, après son reboot (ordre vérifié par le test D77.4-an).
  const migration = await sectionDuGuide(/Migration depuis l'unité provisoire/);
  expect(migration).toMatch(/node_modules/);
  expect(migration).toMatch(/\/var\/lib\/aid-ci\/travail\b/);
  expect(migration).toMatch(/rejug/i);
});

// D77.4-ap, review Codex 5, constat 2 : Playwright est en retain-on-failure, un job vert ne garde
// aucune trace. La preuve des traces e2e porte sur les artefacts temporaires de Playwright,
// observés pendant l'exécution des tests e2e, et non sur le dossier test-results.
it('prouve les traces e2e par les artefacts temporaires de Playwright, pendant l’exécution (D77.4-ap, review Codex 5)', async () => {
  // Le mode de trace et le dossier d'artefacts que la doc cite sont ceux du dépôt.
  expect(await lire('playwright.config.ts')).toMatch(/trace:\s*'retain-on-failure'/);
  const runner = await lire('node_modules/playwright/lib/runner/index.js');
  expect(runner).toMatch(
    /function artifactsFolderName\(workerIndex\) \{\s*return `\.playwright-artifacts-\$\{workerIndex\}`;/,
  );
  expect(runner).toMatch(
    /artifactsDir: [\w.]+\.join\(options\.outputDir, artifactsFolderName\(workerIndex\)\)/,
  );
  const worker = await lire('node_modules/playwright/lib/worker/workerProcessEntry.js');
  expect(worker).toMatch(/this\._tracesDir = [\w.]+\.join\(this\._artifactsDir, "traces"\)/);
  // Review Codex 6 : le cycle de vie que la doc décrit. Sur un test vert, seules les archives
  // temporaires .zip sont supprimées ; les fichiers bruts .trace et .network restent, et la sortie
  // du worker supprime le dossier d'artefacts.
  expect(worker).toMatch(
    /if \(this\._shouldAbandonTrace\(\)\) \{\s*for \(const file of this\._temporaryTraceFiles\)\s*await [\w.]+\.promises\.unlink\(file\)/,
  );
  const coeur = await lire('node_modules/playwright-core/lib/coreBundle.js');
  expect(coeur).toMatch(/traceFile: [\w.]+\.join\(tracesDir, traceName \+ "\.trace"\)/);
  expect(coeur).toMatch(/networkFile: [\w.]+\.join\(tracesDir, traceName \+ "\.network"\)/);
  expect(coeur).toMatch(
    /if \(params2\.mode === "discard"\)\s*return void 0;\s*this\._fs\.copyFile\(this\._state\.networkFile/,
  );
  expect(runner).toMatch(
    /async onExit\(\) \{\s*await removeFolders\d*\(\[this\._params\.artifactsDir\]\)/,
  );

  const phrases = (texte: string) => texte.replace(/\s*\n\s*/g, ' ').split(/(?<=[.!?])\s+/);
  const reboot = await sectionDuGuide(/Après un reboot/);
  const enReboot = phrases(reboot);
  expect(reboot).toContain("`trace: 'retain-on-failure'`");
  expect(
    enReboot.some(
      (phrase) =>
        /retain-on-failure/.test(phrase) &&
        /un dossier `test-results` seul ne prouve rien sur un job vert/.test(phrase),
    ),
    'une phrase : retain-on-failure, donc un dossier test-results seul ne prouve rien sur un job vert',
  ).toBe(true);
  expect(reboot).toMatch(/pendant l'exécution des tests e2e/);
  expect(reboot).toContain('`<copie>/test-results/.playwright-artifacts-<N>/`');
  expect(reboot).toMatch(/sous `traces\/`/);
  // Le cycle de vie, review Codex 6 : archives .zip supprimées à la fin d'un test vert, fichiers
  // bruts .trace et .network conservés jusqu'à la sortie du worker, qui supprime le dossier.
  expect(
    enReboot.some(
      (phrase) =>
        /archives temporaires `<GUID>\.zip`/.test(phrase) &&
        /supprimées à la fin de chaque test vert/.test(phrase),
    ),
    'une phrase : les archives .zip supprimées à la fin de chaque test vert',
  ).toBe(true);
  expect(
    enReboot.some(
      (phrase) =>
        /fichiers bruts `\.trace` et `\.network` restent/.test(phrase) &&
        /jusqu'à la sortie du worker, qui supprime le dossier `\.playwright-artifacts-<N>\/`/.test(
          phrase,
        ),
    ),
    "une phrase : les fichiers bruts restent jusqu'à la sortie du worker, qui supprime le dossier",
  ).toBe(true);
  expect(reboot).toContain('Playwright 1.64.1');
  // L'observation : au moins une trace brute, chacune à aid-ci, au mtime postérieur au début du
  // job, dans la même phrase que la commande qui les liste, filtrée sur traces/*.trace.
  const preuve =
    "`find <copie>/test-results -path '*/.playwright-artifacts-*/traces/*.trace' -type f -size +0c -printf '%u %TY-%Tm-%Td %TT %p\\n'`";
  expect(
    enReboot.some(
      (phrase) =>
        /^Pendant que les tests e2e tournent\b/.test(phrase) &&
        phrase.includes(preuve) &&
        /au moins une trace brute/.test(phrase) &&
        /chaque trace listée doit appartenir à `aid-ci`/.test(phrase) &&
        /mtime postérieur au début du job/.test(phrase),
    ),
    'une phrase : pendant les tests e2e, find des traces brutes, au moins une, aid-ci, mtime',
  ).toBe(true);
  // Plus aucun find large sur tout le dossier d'artefacts : tout find qui y descend vise
  // traces/*.trace, en fichier non vide.
  const guide = await lire('docs/ci-locale.md');
  expect(guide).not.toContain("-path '*/.playwright-artifacts-*' ");
  for (const find of guide.match(/`find [^`]*\.playwright-artifacts-[^`]*`/g) ?? []) {
    expect(find).toContain("-path '*/.playwright-artifacts-*/traces/*.trace'");
    expect(find).toMatch(/ -type f -size \+0c /);
  }
  // Plus aucune preuve par le seul dossier test-results : hors la phrase qui la récuse, toute
  // phrase qui en attend un propriétaire ou un mtime parle des artefacts temporaires.
  for (const phrase of enReboot.filter((p) => /test-results/.test(p))) {
    if (/ne prouve rien/.test(phrase) || !/appartien|propriét|mtime/.test(phrase)) continue;
    expect(phrase).toMatch(/\.playwright-artifacts-/);
  }
  // La migration renvoie à la même observation, après son reboot.
  const migration = phrases(await sectionDuGuide(/Migration depuis l'unité provisoire/));
  expect(
    migration.some(
      (phrase) =>
        /\breboot\b/.test(phrase) &&
        /`test-results\/\.playwright-artifacts-<N>\/traces\/\*\.trace`/.test(phrase) &&
        /la même commande `find`/.test(phrase) &&
        /pendant l'exécution des tests e2e/.test(phrase) &&
        /un dossier `test-results` seul ne prouve rien sur un job vert/.test(phrase),
    ),
    'étape 8 : traces brutes listées par le même find pendant les tests e2e',
  ).toBe(true);
});

// D77.4-an, review Codex 5, constat 3 : installer.sh ne relance le superviseur que s'il est activé
// et si le passage est « installé ». La migration le vérifie avant et après.
it('vérifie le superviseur activé avant la migration et actif après installer.sh (D77.4-an, review Codex 5)', async () => {
  const installateur = await lire('ci/deploiement/installer.sh');
  expect(installateur).toMatch(
    /if \(\( code == 0 \)\) && \[\[ \$resultat == \*' installé' \]\]; then\s+if systemctl is-enabled --quiet "\$superviseur"; then\s+systemctl start "\$superviseur"/,
  );
  const section = await sectionDuGuide(/Migration depuis l'unité provisoire/);
  const etapes = [...section.matchAll(/^\d+\.\s[\s\S]*?(?=^\d+\.\s|(?![\s\S]))/gm)].map(
    ([texte]) => texte,
  );
  const etape = (numero: number) => etapes.find((texte) => texte.startsWith(`${numero}. `)) ?? '';
  // Avant la migration : étape 1, avant le merge, le superviseur activé.
  expect(etape(1)).toMatch(/`systemctl is-enabled aid-ci-statut\.service` répond `enabled`/);
  expect(etape(1).indexOf('is-enabled')).toBeGreaterThan(
    etape(1).indexOf('systemctl stop aid-ci-deploie.timer'),
  );
  expect(etape(1)).toMatch(/avant de merger/);
  // Étape 6 : les deux conditions de la relance, puis l'état actif vérifié.
  const six = etape(6);
  expect(six).toMatch(/ne relance le superviseur que si/);
  expect(six).toMatch(/finit par `installé`/);
  expect(six).toMatch(/le superviseur est activé/);
  expect(six).not.toMatch(/Si le résultat affiché finit par `installé`, il relance le superviseur/);
  const actif = six.indexOf('`systemctl is-active aid-ci-statut.service` doit répondre `active`');
  expect(actif).toBeGreaterThan(six.indexOf('installer.sh'));
  expect(six.slice(actif)).toMatch(/ne pas passer à l'étape 7/);
});

// 77.6.3a, relecture du lab sur la #254 (tri-lab-254.md, D77.6-bf, lab 6 et 7) : dans la partie
// « Côté AID », L1 nomme le gh du PATH ou d'AID_GH_BIN, et la rotation de la clé de signature est
// décrite : verdicts illisibles pendant le changement, puis redémarrage du daemon.
it('D77.6-bf documente AID_GH_BIN et la rotation de la clé de signature côté AID', async () => {
  const section = await sectionDuGuide(/Côté AID : le mode `vps` sans Actions/);
  expect(section).toContain('AID_GH_BIN');
  const debut = section.search(/rotation/i);
  expect(debut, 'Rotation de la clé attendue dans la partie « Côté AID »').toBeGreaterThanOrEqual(
    0,
  );
  const rotation = section.slice(debut, debut + 800);
  expect(rotation).toMatch(/illisible/);
  expect(rotation).toMatch(/redémarr/i);
  verifierNeutralite(section);
});
