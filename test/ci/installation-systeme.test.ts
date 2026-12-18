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
  const hotes = texte.matchAll(/(?:\b[a-z][a-z+.-]*:\/\/|\bssh\s+(?:[\w-]+@)?)([\w.-]+)/gi);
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
  expect(valeurs('SupplementaryGroups')).toEqual([]);
  expect(valeurs('ReadWritePaths')).toHaveLength(1);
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
