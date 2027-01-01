import type { FastifyInstance } from 'fastify';
import { applyFinding, listFindings, proposeFinding, updateFinding } from '../findings.js';
import type { AppContext } from './context.js';

export function registerFindingRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get<{ Querystring: { limit?: string } }>('/api/findings', (req) => {
    const { limit, ...filters } = req.query;
    return listFindings(ctx.user(req), { ...filters, limit: limit === undefined ? undefined : Number(limit) });
  });
  app.post('/api/findings', (req) => proposeFinding(ctx.user(req), req.body));
  app.patch<{ Params: { id: string } }>('/api/findings/:id', (req) =>
    updateFinding(ctx.user(req), req.params.id, req.body)
  );
  app.post<{ Params: { id: string } }>('/api/findings/:id/apply', (req) =>
    applyFinding(ctx.user(req), req.params.id, req.body ?? {})
  );
}
