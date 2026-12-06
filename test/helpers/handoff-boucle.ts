import type { MemoryService } from '../../src/daemon/memory/service.js';

export function blocHandoff(raisonnement: string, point?: string) {
  return (
    '```json\n' +
    JSON.stringify({
      schema: 'aid-handoff/1',
      outcome: 'pass',
      raisonnement,
      ...(point && { points: [{ point, etat: 'couvert' }] }),
    }) +
    '\n```'
  );
}

export function actualiserHandoff(memoire: MemoryService, slug: string, texte: string) {
  const page = memoire.get(slug);
  return memoire.put(
    slug,
    blocHandoff(texte),
    page ? { kind: 'replace', expectedRevision: page.revision } : { kind: 'create' },
    { author: 'test' },
  );
}
