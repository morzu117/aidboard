export function placeSuffisante(octetsLibres: number, seuil = 15e9): boolean {
  return Number.isFinite(octetsLibres) && octetsLibres >= seuil;
}
