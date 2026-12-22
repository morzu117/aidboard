import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';

// Conserver les vrais protocoles Git, mais desservir le dépôt local sans réseau.
export async function observerGit(outils: string, source: string) {
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const trace = join(outils, 'git.jsonl');
  await rm(join(outils, 'git'), { force: true });
  await writeFile(
    join(outils, 'git'),
    `#!${process.execPath}
const args = process.argv.slice(2);
const ssh = process.env.GIT_SSH_COMMAND;
const env = process.env;
if (args.includes('ls-remote') && require('node:fs').existsSync('${outils}/decouverte-ok')) env.DECOUVERTE_OK = '1';
if (ssh || env.GIT_CONFIG_COUNT) {
  const protocole = ssh ? 'ssh' : 'file';
  if (env.GIT_CONFIG_NOSYSTEM !== '1' || env.GIT_CONFIG_GLOBAL !== '/dev/null' ||
      env.GIT_LFS_SKIP_SMUDGE !== '1' || env.GIT_CONFIG_COUNT !== '3' ||
      env.GIT_CONFIG_KEY_0 !== 'protocol.allow' || env.GIT_CONFIG_VALUE_0 !== 'never' ||
      env.GIT_CONFIG_KEY_1 !== 'protocol.' + protocole + '.allow' || env.GIT_CONFIG_VALUE_1 !== 'always' ||
      env.GIT_CONFIG_KEY_2 !== 'submodule.recurse' || env.GIT_CONFIG_VALUE_2 !== 'false') process.exit(2);
}
require('node:fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, ssh }) + '\\n');
const resultat = require('node:child_process').spawnSync(${JSON.stringify(git)}, args, { stdio: 'inherit' });
process.exit(resultat.status ?? 1);
`,
    { mode: 0o700 },
  );
  await writeFile(
    join(outils, 'ssh'),
    `#!/bin/sh
if [ -z "$DECOUVERTE_OK" ] && [ -f "${outils}/refus" ]; then read -r cause < "${outils}/refus"; echo "$cause exemple/confidentiel $GIT_SSH_COMMAND" >&2; exit 1; fi
exec "${git}" upload-pack "${source}"
`,
    { mode: 0o700 },
  );
  return async (cle: string, prive: boolean, operations: string[]) => {
    const lignes = (await readFile(trace, 'utf8')).trim().split('\n');
    const appels = lignes.map((ligne) => JSON.parse(ligne) as { args: string[]; ssh?: string });
    for (const { args } of appels) expect(args.join(' ')).not.toContain(cle);
    const commande =
      `ssh -F /dev/null -o IdentityFile=${cle} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes` +
      ' -o ControlPath=none -o ControlMaster=no -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/aid-ci/known_hosts' +
      ' -o GlobalKnownHostsFile=/dev/null';
    for (const operation of operations) {
      const appel = appels.find(
        ({ args }) => args.includes(operation) && !args.some((arg) => arg.includes('refs/pull/')),
      );
      expect(appel).toBeDefined();
      expect(appel?.ssh).toBe(prive ? commande : undefined);
    }
    if (!prive) expect(appels.every(({ ssh }) => ssh === undefined)).toBe(true);
  };
}
