export const REMISE = '/var/lib/aid-ci-remise';

export function envGitPrive(protocole: 'ssh' | 'file') {
  return {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'protocol.allow',
    GIT_CONFIG_VALUE_0: 'never',
    GIT_CONFIG_KEY_1: `protocol.${protocole}.allow`,
    GIT_CONFIG_VALUE_1: 'always',
    GIT_CONFIG_KEY_2: 'submodule.recurse',
    GIT_CONFIG_VALUE_2: 'false',
  };
}

/** IdentityFile explicite, même si le fichier manque : aucune identité par défaut. */
export function envSshLecture(id?: string) {
  if (!id) return {};
  return {
    ...envGitPrive('ssh'),
    GIT_SSH_COMMAND:
      `ssh -F /dev/null -o IdentityFile=/var/lib/aid-ci-statut/lecture/${id}` +
      ' -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes' +
      ' -o ControlPath=none -o ControlMaster=no -o StrictHostKeyChecking=yes' +
      ' -o UserKnownHostsFile=/etc/aid-ci/known_hosts -o GlobalKnownHostsFile=/dev/null',
  };
}
