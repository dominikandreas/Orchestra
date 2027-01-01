import type { FastifyInstance } from 'fastify';
import type { AppContext } from './context.js';
import {
  applyKnowledgeSetupProposal, applyRepoSetupProposal, dismissSchema, dismissSetupItem, getProjectSetupState,
  startExternalDeploymentFromSetup, startProjectSetupSession, verifySetupCommand
} from '../project-setup.js';

export function registerProjectSetupRoutes(app: FastifyInstance, ctx: AppContext) {
  const base = '/api/projects/:id/setup';
  const write = (req: any, admin = true) => {
    if (admin) ctx.needAdmin(req);
    return ctx.entity(req, 'projects', req.params.id, true);
  };
  app.get(base, async (req: any) => getProjectSetupState(ctx.entity(req, 'projects', req.params.id)));
  app.post(`${base}/start`, async (req: any) => startProjectSetupSession(write(req), req.body, ctx.user(req), req.device.id));
  app.post(`${base}/apply-repo`, async req => applyRepoSetupProposal(write(req), req.body, ctx.user(req).id));
  app.post(`${base}/apply-knowledge`, async req => {
    const project = write(req, false);
    return applyKnowledgeSetupProposal(project, req.body, ctx.user(req), () => ctx.guardProjectWrite(req, project.id));
  });
  app.post(`${base}/start-external`, async req => startExternalDeploymentFromSetup(write(req), req.body, ctx.user(req)));
  app.post(`${base}/dismiss`, async req => {
    const input = ctx.body(req, dismissSchema);
    return dismissSetupItem(write(req, input.target !== 'knowledge'), input, ctx.user(req).id);
  });
  app.post(`${base}/verify`, async req => verifySetupCommand(write(req), req.body, ctx.user(req).id));
}
