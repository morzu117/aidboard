// Le module arrive avec le 73.2. Le charger dans chaque test laisse les autres
// scénarios atteindre leurs assertions sur la base qui précède ce point.
export async function chargerContratAvis() {
  const chemin = '../../src/shared/avis.js';
  return import(chemin);
}
