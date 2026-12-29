import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { AdminError } from './admin.js';
import type { ClaimedPush, PushStore } from './push.js';

export function createPushStore(): PushStore | undefined {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return;
  let client: SupabaseClient;
  try { client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10000) }) } }); }
  catch { return; }
  async function rpc<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await client.rpc(name, args);
    if (error) {
      for (const [code, status] of [['ADMIN_REQUIRED', 403], ['INSTALLATION_FORBIDDEN', 403], ['CAMPAIGN_CONFLICT', 409], ['NO_RECIPIENTS', 400], ['CAMPAIGN_NOT_FOUND', 404], ['AUDIENCE_TOO_LARGE', 400]] as const) {
        if (error.message.includes(code)) throw new AdminError(status, code);
      }
      throw new AdminError(503, 'PUSH_UNAVAILABLE');
    }
    return data as T;
  }
  return {
    register: (input, hash) => rpc('push_register_installation', { p_id: input.installationId, p_secret_hash: hash, p_token: input.token, p_locale: input.locale, p_platform: input.platform, p_project_id: input.projectId }),
    revoke: (input, hash) => rpc('push_revoke_installation', { p_id: input.installationId, p_secret_hash: hash }),
    overview: actor => rpc('push_admin_overview', { p_actor: actor }),
    create: (actor, input) => rpc('push_save_campaign', { p_actor: actor, p_id: input.id, p_payload: input.payload, p_audience: input.audience, p_test_id: input.testInstallationId ?? null }),
    queue: (actor, id) => rpc('push_queue_campaign', { p_actor: actor, p_id: id }),
    claim: limit => rpc<ClaimedPush[]>('push_claim_deliveries', { p_limit: limit }),
    record: (id, result) => rpc('push_record_delivery', { p_id: id, p_status: result.status, p_ticket_id: result.ticketId ?? null, p_error: result.error ?? null }),
    dueReceipts: () => rpc('push_due_receipts'),
    cleanup: () => rpc('push_cleanup'),
  };
}
