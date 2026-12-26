import type { Deps } from '../../http/context.js';
import { systemCtx } from '../../http/context.js';
import { audit } from '../audit.js';
import { shred } from './files.js';

/**
 * Retention: uploaded files are securely deleted after REFINERY_RETENTION_DAYS; exports after they expire; the staged
 * records of finished jobs after the same retention period. Job summaries (counts, rules, funnel) are kept as history.
 */
export async function purgeRefinery(deps: Deps, now = new Date()) {
  const { db, config } = deps;
  const uploads = await db.refineryUpload.findMany({ where: { purgedAt: null, purgeAfter: { lt: now }, jobs: { none: { status: { in: ['queued', 'ingesting', 'finalizing'] } } } }, take: 50 });
  for (const u of uploads) {
    await db.refineryUpload.update({ where: { id: u.id }, data: { status: 'purged', purgedAt: now, fileKeyEnc: null, sheets: [] } });
    await shred(config, u.storageKey);
    await audit(db, systemCtx(u.workspaceId), 'refinery.upload_purged', 'refinery_upload', u.id);
  }
  const exports = await db.refineryExport.findMany({ where: { status: { in: ['ready', 'queued', 'failed'] }, expiresAt: { lt: now } }, take: 200 });
  for (const e of exports) {
    await db.refineryExport.update({ where: { id: e.id }, data: { status: 'expired', fileKeyEnc: null, storageKey: null } });
    await shred(config, e.storageKey);
  }
  const cutoff = new Date(now.getTime() - config.REFINERY_RETENTION_DAYS * 864e5);
  const jobs = await db.refineryJob.findMany({ where: { status: { in: ['completed', 'failed', 'cancelled'] }, finishedAt: { lt: cutoff }, syncs: { none: { status: { in: ['queued', 'running'] } } } }, select: { id: true, workspaceId: true, totalRows: true }, take: 10 });
  for (const j of jobs) {
    await db.refineryRecord.deleteMany({ where: { jobId: j.id } });
    await db.refineryJob.update({ where: { id: j.id }, data: { status: 'purged' } });
    await audit(db, systemCtx(j.workspaceId), 'refinery.records_purged', 'refinery_job', j.id, { rows: { from: j.totalRows, to: 0 } });
  }
  return { uploads: uploads.length, exports: exports.length, jobs: jobs.length };
}
