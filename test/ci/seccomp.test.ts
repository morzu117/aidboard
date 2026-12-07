import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';

interface Regle {
  action: string;
  names: string[];
  includes?: { caps?: string[] };
}

let profil: { defaultAction: string; defaultErrnoRet: number; syscalls: Regle[] };

beforeAll(() => {
  profil = JSON.parse(readFileSync(new URL('../../ci/seccomp.json', import.meta.url), 'utf8'));
}, 1000);

it('renvoie ENOSYS par défaut et laisse clone3 hors de toutes les règles', () => {
  expect(profil).toMatchObject({ defaultAction: 'SCMP_ACT_ERRNO', defaultErrnoRet: 38 });
  expect(profil.syscalls.flatMap((regle) => regle.names)).not.toContain('clone3');
}, 1000);

it.each([
  'io_uring_setup',
  'io_uring_enter',
  'io_uring_register',
  'bpf',
  'userfaultfd',
  'keyctl',
  'add_key',
  'request_key',
  'perf_event_open',
  'kexec_load',
  'kexec_file_load',
  'init_module',
  'finit_module',
  'delete_module',
])(
  'n’autorise jamais %s, même sous condition de capacité',
  (appel) => {
    const autorises = profil.syscalls
      .filter((regle) => regle.action === 'SCMP_ACT_ALLOW')
      .flatMap((regle) => regle.names);
    expect(autorises).not.toContain(appel);
  },
  1000,
);

it.each([
  'sethostname',
  'setdomainname',
  'mount',
  'umount2',
  'unshare',
  'setns',
  'pivot_root',
  'clone',
])(
  'autorise %s sans exiger de capacité',
  (appel) => {
    expect(
      profil.syscalls.some(
        (regle) =>
          regle.action === 'SCMP_ACT_ALLOW' &&
          regle.names.includes(appel) &&
          (regle.includes?.caps?.length ?? 0) === 0,
      ),
    ).toBe(true);
  },
  1000,
);
