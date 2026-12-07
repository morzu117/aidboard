import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

function lireInstallation(fichier: string): Promise<string> {
  return readFile(new URL(`../../ci/${fichier}`, import.meta.url), 'utf8');
}

describe('fichiers installés pour le lanceur (75.3b)', () => {
  it('donne au moteur imbriqué sa plage UID/GID sans montage de socket ni privilèges', async () => {
    const labo = await lireInstallation('Containerfile.labo');
    const moteur = await lireInstallation('docker-imbrique');
    expect(labo + moteur).not.toMatch(/(?:podman|docker)\.sock|--privileged\b/i);
    const commandes = labo.replace(/\\\r?\n/g, ' ').split(/&&|;/);
    for (const fichier of ['subuid', 'subgid']) {
      expect(
        commandes.some(
          (commande) => commande.includes('root:1:65535') && commande.includes(`/etc/${fichier}`),
        ),
      ).toBe(true);
    }
  }, 5000);

  it('crée le répertoire d’exécution de l’UID 1000 en mode 700', async () => {
    const base = (await lireInstallation('Containerfile')).replace(/\\\r?\n/g, ' ');
    expect(base).toMatch(/\binstall\s+-d\s+[^\n;&]*-m\s+0?700\s+[^\n;&]*\/run\/user\/1000(?=\s|$)/);
  }, 5000);
});
