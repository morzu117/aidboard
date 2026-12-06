import { liensSwairm } from '../../shared/swairm-board.js';
import { SwairmPr } from '../swairm/pr.js';
import type { BoardReader } from '../mesh/board.js';
import type { FastifyInstance, RouteHandlerMethod } from 'fastify';
import { ID_ASK } from '../../shared/avis.js';
import { AidHttpError } from '../errors.js';
import { AskOccupe, type ServiceAvis } from '../avis/service.js';

/** Routes du port local uniquement ; sécurité et CSRF communs au daemon. */
export function registerSwairmRoutes(
  app: FastifyInstance,
  swairm: ServiceAvis,
  board: BoardReader | null = null,
  pr = new SwairmPr(),
): void {
  app.get('/api/swairm/board/:carte/commits', async (req) => {
    const carte = Number((req.params as { carte: string }).carte);
    if (!Number.isSafeInteger(carte) || carte < 1) throw new AidHttpError(404, 'carte non reliée');
    const lecture = await board?.chercherCartes('Swairm: ');
    const cartes = lecture?.ok ? lecture.data.cards : [];
    const liens = new Map(
      cartes
        .filter((c) => c.id === carte)
        .flatMap((c) => liensSwairm(c.body ?? '').map((l) => [`${l.projet}#${l.id}`, l] as const)),
    );
    if (liens.size !== 1) throw new AidHttpError(404, 'carte non reliée');
    const lien = [...liens.values()][0]!;
    if (
      cartes.some(
        (c) =>
          c.id !== carte &&
          liensSwairm(c.body ?? '').some((l) => l.projet === lien.projet && l.id === lien.id),
      )
    )
      throw new AidHttpError(404, 'lien en conflit');
    return pr.lire(lien.projet, lien.id);
  });
  function routeAvis(
    method: 'GET' | 'POST',
    url: string,
    alias: string,
    handler: RouteHandlerMethod,
  ) {
    app.route({ method, url, handler });
    app.route({
      method,
      url: alias,
      onRequest: async (req, reply) => {
        const cible = url.endsWith('/:id')
          ? `/api/avis/${encodeURIComponent((req.params as { id: string }).id)}`
          : url;
        reply.header('Deprecation', 'true').header('Link', `<${cible}>; rel="successor-version"`);
      },
      handler,
    });
  }

  routeAvis('POST', '/api/avis', '/api/swairm/ask', async (req) => {
    if (req.headers['x-aid-confirm'] !== 'ask') throw new AidHttpError(403, 'confirmation absente');
    try {
      return await swairm.demander(req.body);
    } catch (err) {
      if (err instanceof RangeError) throw new AidHttpError(400, 'demande invalide');
      if (err instanceof AskOccupe) throw new AidHttpError(409, err.message);
      throw err;
    }
  });
  routeAvis('POST', '/api/avis/annuler', '/api/swairm/ask/annuler', async () => {
    swairm.annuler();
    return swairm.etat();
  });
  routeAvis('GET', '/api/avis/etat', '/api/swairm/ask/etat', async () => swairm.etat());
  routeAvis('GET', '/api/avis', '/api/swairm/asks', async () => swairm.liste());
  routeAvis('GET', '/api/avis/:id', '/api/swairm/asks/:id', async (req) => {
    const { id } = req.params as { id: string };
    if (!ID_ASK.test(id)) throw new AidHttpError(400, 'identifiant invalide');
    return swairm.relire(id);
  });
}
