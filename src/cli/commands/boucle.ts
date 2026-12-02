import { parseArgs } from 'node:util';
import type { MesuresSujet } from '../../daemon/boucle/mesures-sujet.js';
import { resolvePaths } from '../../daemon/paths.js';
import { lignesCycle, lignesEtape, lignesSujet } from '../../shared/affichage-mesures-boucle.js';
import { callDaemon, resolveTarget } from '../client.js';

const AIDE = `Usage : aid boucle mesures <sujet> [--json]
Affiche le cumul du sujet et le détail de ses boucles et étapes.
  --json      affiche la réponse de l'API en JSON
  -h, --help  affiche cette aide`;

export async function runBoucle(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
    if (values.help) {
      console.log(AIDE);
      return 0;
    }
    const [commande, sujet] = positionals;
    if (commande !== 'mesures' || !sujet || positionals.length !== 2) {
      console.error(AIDE);
      return 1;
    }
    const { status, json } = await callDaemon(
      resolveTarget(resolvePaths()),
      'GET',
      `/api/topics/${encodeURIComponent(sujet)}/boucle/mesures`,
    );
    if (status !== 200) {
      console.error(json.error ?? `Lecture des mesures impossible (HTTP ${status})`);
      return 1;
    }
    if (values.json) {
      console.log(JSON.stringify(json, null, 2));
    } else {
      const sujet = json as MesuresSujet;
      console.log('Ce sujet');
      for (const [libelle, valeur] of lignesSujet(sujet)) console.log(`  ${libelle} : ${valeur}`);
      for (const boucle of sujet.boucles) {
        console.log(`\nBoucle ${boucle.id} · ${boucle.phase}`);
        for (const [libelle, valeur] of lignesCycle(boucle.mesures))
          console.log(`  ${libelle} : ${valeur}`);
        for (const etape of boucle.etapes) {
          console.log(`  ${etape.type} · tentative ${etape.tentative}`);
          for (const [libelle, valeur] of lignesEtape(etape.mesures))
            console.log(`    ${libelle} : ${valeur}`);
        }
      }
    }
    return 0;
  } catch (erreur) {
    console.error(erreur instanceof Error ? erreur.message : String(erreur));
    return 1;
  }
}
