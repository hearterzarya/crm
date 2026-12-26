import { REFINERY_FIELDS, REFINERY_SCORING, type RefineryMapping, type RefineryRules, refineryRules } from '@everthere/shared';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Ctx, Deps } from '../../http/context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { audit } from '../audit.js';
import { enqueue } from '../outbox.js';
import type { SheetInfo } from './engine.js';
import { isSensitiveHeader } from './mapping.js';

export const RULES_KEY = 'refinery_rules';

export async function savedRules(deps: Deps, workspaceId: string): Promise<RefineryRules> {
  const row = await deps.db.systemSetting.findUnique({ where: { workspaceId_key: { workspaceId, key: RULES_KEY } } });
  const parsed = refineryRules.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : refineryRules.parse({});
}

/** Problems that make a mapping unusable. A missing phone or email is not one: cleaning still runs. */
export function validateMapping(infos: Map<string, SheetInfo>, sheets: string[], mapping: RefineryMapping) {
  const problems: string[] = [];
  for (const s of sheets) {
    const info = infos.get(s);
    if (!info) {
      problems.push(`Sheet "${s}" is not in this file`);
      continue;
    }
    const used = new Map<string, string>();
    for (const [field, header] of Object.entries(mapping[s] ?? {})) {
      if (!info.headers.includes(header)) problems.push(`${s}: column "${header}" is not in the sheet`);
      else if (isSensitiveHeader(header)) problems.push(`${s}: column "${header}" holds sensitive personal data and cannot be used`);
      if (used.has(header)) problems.push(`${s}: column "${header}" is mapped to both ${REFINERY_FIELDS[used.get(header) as keyof typeof REFINERY_FIELDS]} and ${REFINERY_FIELDS[field as keyof typeof REFINERY_FIELDS]}`);
      used.set(header, field);
    }
  }
  return problems;
}

/**
 * Starts a run. Everything the administrator does not choose is automatic: every sheet with data, the
 * high-confidence mapping from the analysis, and the workspace's saved rules (US, Florida, 2,000 leads by default).
 */
export async function startRefinement(deps: Deps, ctx: Ctx, input: { uploadId: string; sheets?: string[]; mapping?: RefineryMapping; rules?: RefineryRules }) {
  const { db } = deps;
  const u = await db.refineryUpload.findFirst({ where: { id: input.uploadId, workspaceId: ctx.workspaceId, status: 'ready' } });
  if (!u) throw notFound('Analyzed upload');
  const infos = new Map((u.sheets as unknown as SheetInfo[]).map((s) => [s.name, s]));
  const sheets = input.sheets ?? [...infos.values()].filter((s) => s.rowCount > 0).map((s) => s.name);
  if (!sheets.length) throw new AppError('validation_failed', 'The file has no rows to refine');
  const mapping = Object.fromEntries(sheets.map((s) => [s, input.mapping?.[s] ?? infos.get(s)?.autoMapping ?? {}]));
  const problems = validateMapping(infos, sheets, mapping);
  if (problems.length) throw new AppError('validation_failed', problems[0]!, { problems });
  const rules = input.rules ?? (await savedRules(deps, ctx.workspaceId));
  const automatic = !input.mapping;
  return db.$transaction(async (tx) => {
    const j = await tx.refineryJob.create({
      data: {
        workspaceId: ctx.workspaceId,
        uploadId: u.id,
        sheets,
        mapping,
        rules,
        scoringVersion: REFINERY_SCORING.version,
        referenceTime: new Date(),
        totalRows: sheets.reduce((a, s) => a + (infos.get(s)?.rowCount ?? 0), 0),
        createdById: ctx.userId ?? u.createdById,
      },
    });
    await enqueue(tx, 'refinery.process', { jobId: j.id }, { workspaceId: ctx.workspaceId, dedupeKey: `refinery.process:${j.id}` });
    await audit(tx, ctx, 'refinery.job_started', 'refinery_job', j.id, {
      rules: { from: null, to: rules as unknown as Prisma.InputJsonObject },
      sheets: { from: null, to: sheets },
      mapping: { from: null, to: automatic ? 'automatic' : 'adjusted' },
    });
    return j;
  });
}
