import { q, closePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
export async function resetDb() {
  await migrate(() => {});
  await q(`truncate development, source_document, entity, contract_record, opportunity, protest, watchlist, briefing, research_session, job, schedule, api_cache, audit_log, setting, app_session, app_user, ingest_run, alert, pipeline_keyword, pipeline_run, pipeline_opp, pipeline_source_record, pipeline_snapshot, pipeline_change, pipeline_link_review, pipeline_import, pipeline_import_row, govwin_call cascade`);
  await q(`update source set last_attempt_at=null, last_success_at=null, last_error=null, consecutive_failures=0`);
}
export { closePool };
