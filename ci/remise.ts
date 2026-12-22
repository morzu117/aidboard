import { chmod, chown, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { lireInstanceDepot } from './instance.js';
import { git as gitLecture, type ConfigLectureDeclaration } from './lecture-declaration.js';

/** Le clone standard installe ces deux branches sous refs/remotes/origin/. */
export async function preparerBundle(
  config: ConfigLectureDeclaration & { idPrive: string },
  remise: string,
  instance: string,
  signal?: AbortSignal,
): Promise<void> {
  const cible = lireInstanceDepot(instance);
  if (!cible || cible.depot !== config.idPrive) throw new Error('Instance invalide');
  const bare = await mkdtemp(join(resolve(config.travail), 'aid-ci-bundle-'));
  const git = (args: string[]) => gitLecture(bare, config, args, signal);
  try {
    await git(['init', '--quiet', '--bare']);
    await git([
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--',
      config.depot,
      '+refs/heads/main:refs/heads/main',
      `+${cible.tete}:refs/heads/tete`,
    ]);
    await git(['merge-base', '--is-ancestor', cible.main, 'refs/heads/main']);
    // Ne remettre que le main de la déclaration, même si main a avancé.
    await git(['update-ref', 'refs/heads/main', cible.main]);
    const temporaire = await mkdtemp(join(remise, `.${instance}.bundle-`));
    try {
      const fichier = join(temporaire, 'job.bundle');
      await git(['bundle', 'create', fichier, 'refs/heads/main', 'refs/heads/tete']);
      // Le dossier 0750 n'a pas le bit setgid.
      await chown(fichier, -1, (await stat(remise)).gid);
      await chmod(fichier, 0o640);
      await rename(fichier, join(remise, `${instance}.bundle`));
    } finally {
      await rm(temporaire, { recursive: true, force: true });
    }
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
}
