import type { App } from '../http/context.js';
import { adminRoutes, publicHealthRoutes } from './admin.routes.js';
import { authRoutes, publicAuthRoutes } from './auth.routes.js';
import { customerRoutes } from './customers.routes.js';
import { dashboardRoutes } from './dashboard.routes.js';
import { importRoutes } from './imports.routes.js';
import { integrationRoutes } from './integrations.routes.js';
import { leadRoutes } from './leads.routes.js';
import { operationsRoutes } from './operations.routes.js';
import { pipelineRoutes } from './pipeline.routes.js';
import { refineryRoutes } from './refinery.routes.js';
import { reportRoutes } from './reports.routes.js';
import { revenueRoutes } from './revenue.routes.js';
import { inquiryWebhookRoutes, sourceRoutes } from './sources.routes.js';
import { ticketRoutes } from './tickets.routes.js';
import { workflowRoutes } from './workflows.routes.js';
import { ghlWebhookRoutes } from '../integrations/ghl/webhooks.js';

export async function registerPublicRoutes(app: App) {
  await publicHealthRoutes(app);
  await publicAuthRoutes(app);
  // Webhook plugins register their own raw-body JSON parser, so each gets an encapsulated scope.
  await app.register(async (scope) => ghlWebhookRoutes(scope as App));
  await app.register(async (scope) => inquiryWebhookRoutes(scope as App));
}

export async function registerRoutes(app: App) {
  for (const routes of [authRoutes, dashboardRoutes, leadRoutes, customerRoutes, pipelineRoutes, operationsRoutes, ticketRoutes, revenueRoutes, sourceRoutes, workflowRoutes, reportRoutes, importRoutes, refineryRoutes, integrationRoutes, adminRoutes]) {
    await routes(app);
  }
}
