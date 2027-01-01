import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { validerVerdictDepot } from '../../ci/verdict-depot.js';
import { lireVerdictVps } from '../../src/daemon/boucle/verdict-vps.js';
import { makeOriginAndClone, sh } from '../helpers/git.js';
import {
  avecSignature,
  creerCle,
  ecrireCommit,
  ecrireSignataires,
  objetNonSigne,
  poserRefVerdict,
  signerSsh,
  sshKeygenDisponible,
} from '../helpers/verdict-signe.js';
import { verdictValide } from '../helpers/verdict-vps.js';

/*
 * 77.6.3a, re-dev 1 de la relecture du lab (tri-lab-254.md, D77.6-bi) : la taille du blob du
 * verdict est revérifiée sur les octets lus (`octets.length`), et pas seulement par le contrôle
 * de taille fait avant la lecture.
 *
 * Choix du testeur : une vraie substitution de l'objet entre les deux commandes git (contrôle de
 * taille, puis lecture) demanderait une course avec le git fixe, fragile. Elle est simulée au
 * niveau le plus bas possible : le module git de la boucle est enveloppé, et le contrôle de taille
 * (`cat-file -s <blob>`) voit une petite taille, comme si l'objet avait été substitué après lui.
 * La lecture sert ensuite le vrai blob, de 1 Mio + 1 octet, bien rattaché à son oid, qui porte
 * un verdict vert valide (espaces finaux). Attendu : `illisible`, jamais `lu`. La raison est
 * « Verdict trop volumineux. » (revérification de `octets.length`), ou « Verdict illisible. »
 * si le tampon de lecture, borné à la taille maximale plus une marge, refuse déjà la lecture.
 * Le bornage du tampon lui-même n'est pas observé ici.
 */

const mensonge = vi.hoisted(() => ({ blob: '', taille: 0, servi: 0 }));

vi.mock('../../src/daemon/boucle/git.js', async (importOriginal) => {
  const module = await importOriginal<typeof import('../../src/daemon/boucle/git.js')>();
  return {
    ...module,
    gitBoucle: (...args: Parameters<typeof module.gitBoucle>) => {
      const [, argsGit] = args;
      if (
        mensonge.blob &&
        argsGit.length === 3 &&
        argsGit[0] === 'cat-file' &&
        argsGit[1] === '-s' &&
        argsGit[2] === mensonge.blob
      ) {
        mensonge.servi += 1;
        return Promise.resolve(`${mensonge.taille}\n`);
      }
      return module.gitBoucle(...args);
    },
  };
});

const UN_MIO = 1024 * 1024;
const id = 'mon-depot';
const main = 'b'.repeat(40);
const empreinte = 'c'.repeat(40);

const nettoyages: Array<() => void> = [];
afterEach(() => {
  for (const nettoyer of nettoyages.splice(0).reverse()) nettoyer();
  Object.assign(mensonge, { blob: '', taille: 0, servi: 0 });
});

describe.skipIf(!sshKeygenDisponible)(
  'taille du verdict revérifiée sur les octets lus (D77.6-bi)',
  () => {
    test('D77.6-bi blob de 1 Mio + 1 octet servi après un contrôle de taille qui a vu un petit objet : illisible, jamais lu', async () => {
      const dossier = mkdtempSync(join(tmpdir(), 'aid-verdict-taille-'));
      nettoyages.push(() => rmSync(dossier, { recursive: true, force: true }));
      const { origin, clone } = makeOriginAndClone(dossier);
      const tete = sh(clone, 'rev-parse', 'HEAD');
      const cles = join(dossier, 'cles');
      mkdirSync(cles);
      const cle = creerCle(cles, 'vps');
      const signataires = ecrireSignataires(join(cles, 'allowed_signers'), cle);
      const verdict = verdictValide({ depot: id, tete, main, empreinte });
      const json = JSON.stringify(verdict);
      // Des espaces finaux : JSON.parse les accepte, seule la taille change.
      const contenu = json + ' '.repeat(UN_MIO + 1 - Buffer.byteLength(json));
      expect(Buffer.byteLength(contenu)).toBe(UN_MIO + 1);
      expect(validerVerdictDepot(JSON.parse(contenu))).toEqual(verdict);
      const texte = objetNonSigne(origin, contenu, verdict);
      const commit = poserRefVerdict(
        origin,
        tete,
        ecrireCommit(origin, avecSignature(texte, signerSsh(texte, cle))),
      );
      const blob = sh(origin, 'rev-parse', `${commit}:verdict.json`);
      const lire = () =>
        lireVerdictVps(clone, tete, { id, signataires, empreinteCle: cle.empreinte });

      // Témoin : sans le mensonge, le contrôle de taille refuse déjà ce blob.
      await expect(lire()).resolves.toEqual({
        etat: 'illisible',
        raison: 'Verdict trop volumineux.',
      });
      expect(
        Number(execFileSync('git', ['cat-file', '-s', blob], { cwd: clone, encoding: 'utf8' })),
      ).toBe(UN_MIO + 1);

      // Le contrôle de taille voit un petit objet ; la lecture sert le vrai blob.
      Object.assign(mensonge, { blob, taille: 100 });
      const lecture = await lire();

      expect(lecture.etat).not.toBe('lu');
      expect(lecture).toMatchObject({ etat: 'illisible' });
      expect(['Verdict trop volumineux.', 'Verdict illisible.']).toContain(
        (lecture as { raison: string }).raison,
      );
    }, 30_000);
  },
);
