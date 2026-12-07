import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const [dossier, origine, fauxLivraison, ...args] = process.argv.slice(2);
const [commande, action, numero] = args;
const etat = join(dossier, 'pr.json');
const journal = join(dossier, 'gh.jsonl');
const url = 'https://example.com/exemple/depot/pull/7';
const refBase = 'refs/heads/main';
const appGate = 17;
const apiPaginee =
  commande === 'api' && args.length === 4 && numero === '--paginate' && args[3] === '--slurp';

const git = (...argumentsGit) =>
  execFileSync('git', ['--git-dir', origine, ...argumentsGit], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function option(nom) {
  const index = args.indexOf(nom);
  return index >= 0 ? args[index + 1] : undefined;
}

function repondre(objet) {
  process.stdout.write(JSON.stringify(objet) + '\n');
}

function livraison(env = {}) {
  return execFileSync(fauxLivraison, args, {
    encoding: 'utf8',
    env: { ...process.env, FAKE_GH_PR_URL: url, ...env },
  });
}

appendFileSync(journal, JSON.stringify(args) + '\n');

if (commande === 'auth' && action === 'status') {
  livraison();
} else if (commande === 'api' && action === 'repos/exemple/depot/branches/main/protection') {
  repondre({
    required_status_checks: { strict: true, checks: [{ context: 'gate', app_id: appGate }] },
  });
} else if (
  apiPaginee &&
  /^repos\/exemple\/depot\/commits\/[a-f0-9]{40}\/check-runs\?filter=latest$/.test(action)
) {
  repondre([
    {
      check_runs: [
        { name: 'gate', status: 'completed', conclusion: 'success', app: { id: appGate } },
      ],
    },
  ]);
} else if (
  apiPaginee &&
  (action === 'repos/exemple/depot/rules/branches/main' ||
    /^repos\/exemple\/depot\/commits\/[a-f0-9]{40}\/statuses$/.test(action))
) {
  repondre([[]]);
} else if (commande === 'pr' && action === 'create') {
  if (existsSync(etat)) throw new Error('La PR existe déjà.');
  const branche =
    option('--head') ??
    execFileSync('git', ['branch', '--show-current'], {
      encoding: 'utf8',
    }).trim();
  git('rev-parse', '--verify', `refs/heads/${branche}`);
  livraison();
  writeFileSync(etat, JSON.stringify({ branche }));
  process.stdout.write(url + '\n');
} else if (commande === 'pr' && action === 'list') {
  repondre(
    existsSync(etat)
      ? [
          {
            number: 7,
            url,
            baseRefName: 'main',
            headRefName: JSON.parse(readFileSync(etat, 'utf8')).branche,
          },
        ]
      : [],
  );
} else if (commande === 'pr' && existsSync(etat)) {
  const { branche } = JSON.parse(readFileSync(etat, 'utf8'));
  const tete = git('rev-parse', `refs/heads/${branche}`);
  const fusion = git('for-each-ref', '--format=%(objectname)', 'refs/aid/fusion');
  if (action === 'view') {
    const pr = JSON.parse(
      livraison({
        FAKE_GH_HEAD: tete,
        FAKE_GH_STATE: fusion ? 'MERGED' : 'OPEN',
        FAKE_GH_CHECKS: JSON.stringify([
          { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' },
        ]),
      }),
    );
    repondre({
      ...pr,
      headRefOid: tete,
      headRefName: branche,
      baseRefName: 'main',
      isDraft: false,
      isCrossRepository: false,
      headRepository: { nameWithOwner: 'exemple/depot' },
      mergeable: 'MERGEABLE',
      state: fusion ? 'MERGED' : 'OPEN',
      mergeCommit: fusion ? { oid: fusion } : null,
    });
  } else if (action === 'merge') {
    if (
      numero !== '7' ||
      fusion ||
      !args.includes('--merge') ||
      option('--match-head-commit') !== tete
    )
      throw new Error('La fusion doit viser la PR ouverte et sa tête exacte.');
    const base = git('rev-parse', refBase);
    git('merge-base', '--is-ancestor', base, tete);
    const corps = option('--body');
    if (!corps) throw new Error('Le corps du merge est requis.');
    const sha = git(
      'commit-tree',
      tete + '^{tree}',
      '-p',
      base,
      '-p',
      tete,
      '-m',
      'Fusion fictive',
      '-m',
      corps,
    );
    git('update-ref', refBase, sha, base);
    git('update-ref', 'refs/aid/fusion', sha);
  } else {
    throw new Error('Action PR inattendue.');
  }
} else {
  throw new Error('Commande gh inattendue ou PR absente.');
}
