import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AdminError, type AdminStore } from './admin.js';
import { createPushStore } from './push-store.js';
import { createExpoTransport, type PushTransport } from './push-transport.js';

const closed = { additionalProperties: false } as const;
export const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const uuid = Type.String({ pattern: uuidPattern });
const credential = Type.Object({ installationId: uuid, secret: Type.String({ pattern: '^[0-9a-f]{64}$' }) }, closed);
const text = (limit: number) => Type.Object({ en: Type.String({ minLength: 1, maxLength: limit }), my: Type.String({ minLength: 1, maxLength: limit }) }, closed);
export const pushRoutes = ['/notices', '/exchange', '/severance', '/severance/guide', '/insurance', '/salary', '/expenses'] as const;
export const PushPayloadSchema = Type.Object({ title: text(80), body: text(400), route: Type.Union(pushRoutes.map(route => Type.Literal(route))) }, closed);
export const PushRegistrationSchema = Type.Object({ ...credential.properties,
  token: Type.String({ pattern: '^(ExpoPushToken|ExponentPushToken)\\[[A-Za-z0-9_-]{10,200}\\]$' }),
  locale: Type.Union([Type.Literal('en'), Type.Literal('my')]), platform: Type.Union([Type.Literal('android'), Type.Literal('ios')]), projectId: uuid,
}, closed);
export type PushPayload = Static<typeof PushPayloadSchema>;
export type PushRegistration = Static<typeof PushRegistrationSchema>;
export type PushCredential = Static<typeof credential>;
const counts = Type.Object(Object.fromEntries(['pending', 'sending', 'ticket', 'accepted', 'error', 'unknown', 'skipped'].map(key => [key, Type.Integer({ minimum: 0 })])), closed);
export const PushCampaignSchema = Type.Object({
  id: uuid, payload: PushPayloadSchema, audience: Type.Union([Type.Literal('all'), Type.Literal('test')]),
  testInstallationId: Type.Union([uuid, Type.Null()]), status: Type.Union([Type.Literal('draft'), Type.Literal('queued'), Type.Literal('complete')]),
  actor: uuid, createdAt: Type.String(), queuedAt: Type.Union([Type.String(), Type.Null()]), queuedBy: Type.Union([uuid, Type.Null()]), counts,
}, closed);
const OverviewSchema = Type.Object({ enabled: Type.Boolean(), deliveryEnabled: Type.Boolean(), recipients: Type.Integer({ minimum: 0 }), campaigns: Type.Array(PushCampaignSchema, { maxItems: 20 }) }, closed);
export type PushCampaign = Static<typeof PushCampaignSchema>;
export type PushOverview = Static<typeof OverviewSchema>;
const CreateSchema = Type.Object({ id: uuid, payload: PushPayloadSchema, audience: Type.Union([Type.Literal('all'), Type.Literal('test')]), testInstallationId: Type.Optional(uuid) }, closed);
export type CreatePush = Static<typeof CreateSchema>;
export type ClaimedPush = { id: number; token: string; locale: 'en' | 'my'; campaignId: string; payload: PushPayload };
export type PushResult = { status: 'ticket' | 'accepted' | 'error' | 'unknown' | 'pending'; ticketId?: string; error?: string };
export interface PushStore {
  register(input: PushRegistration, secretHash: string): Promise<void>;
  revoke(input: PushCredential, secretHash: string): Promise<void>;
  overview(actor: string): Promise<Pick<PushOverview, 'recipients' | 'campaigns'>>;
  create(actor: string, input: CreatePush): Promise<void>;
  queue(actor: string, id: string): Promise<void>;
  claim(limit: number): Promise<ClaimedPush[]>;
  record(id: number, result: PushResult): Promise<void>;
  dueReceipts(): Promise<{ id: number; ticketId: string }[]>;
  cleanup(): Promise<void>;
}
export function validatePush(payload: unknown): asserts payload is PushPayload {
  if (!Value.Check(PushPayloadSchema, payload)) throw new AdminError(400, 'INVALID_INPUT', 'payload');
  for (const language of ['en', 'my'] as const) {
    if (!payload.title[language].trim() || !payload.body[language].trim() || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(payload.title[language] + payload.body[language])) throw new AdminError(400, 'INVALID_INPUT', 'payload');
    if (Buffer.byteLength(JSON.stringify({ title: payload.title[language], body: payload.body[language], data: { route: payload.route } })) > 3000) throw new AdminError(400, 'PUSH_TOO_LARGE', 'payload');
  }
}
export const hashPushSecret = (value: string) => createHash('sha256').update(value).digest('hex');

export function createPushProcessor(store: PushStore, transport: PushTransport) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await store.cleanup();
      const receipts = await store.dueReceipts();
      if (receipts.length) {
        const results = await transport.receipts(receipts.map(receipt => receipt.ticketId));
        for (const receipt of receipts) { const result = results[receipt.ticketId]; if (result) await store.record(receipt.id, result); }
      }
      const claims = await store.claim(100);
      const batch: ClaimedPush[] = [];
      for (const item of claims) {
        try { validatePush(item.payload); batch.push(item); }
        catch { await store.record(item.id, { status: 'error', error: 'INVALID_PAYLOAD' }); }
      }
      if (!batch.length) return;
      // Each claim is durable before contacting Expo. An ambiguous attempt is never resent.
      const results = await transport.send(batch);
      for (let i = 0; i < batch.length; i++) await store.record(batch[i]!.id, results[i] ?? { status: 'unknown', error: 'INVALID_PROVIDER_RESPONSE' });
    } finally { running = false; }
  };
}

export async function registerPush(server: FastifyInstance, admin?: AdminStore, options: { store?: PushStore; transport?: PushTransport; worker?: boolean } = {}) {
  const store = options.store ?? createPushStore();
  const transport = options.transport ?? createExpoTransport();
  const enabled = () => process.env.PUSH_ENABLED === 'true' && !!store && new RegExp(uuidPattern).test(process.env.PUSH_PROJECT_ID ?? '');
  const delivery = () => enabled() && process.env.PUSH_DELIVERY_ENABLED === 'true' && !!transport;
  const processor = store && transport ? createPushProcessor(store, transport) : undefined;
  const requireEnabled = () => { if (!enabled()) throw new AdminError(503, 'PUSH_DISABLED'); };
  const success = Type.Object({ ok: Type.Literal(true) }, closed);
  const noResult = Type.Object({}, closed);
  server.post<{ Body: PushRegistration }>('/v1/push/installations/register', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { operationId: 'registerPushInstallation', body: PushRegistrationSchema, response: { 200: success } } }, async request => {
    requireEnabled();
    if (request.body.projectId !== process.env.PUSH_PROJECT_ID) throw new AdminError(400, 'PUSH_PROJECT_MISMATCH');
    await store!.register(request.body, hashPushSecret(request.body.secret));
    return { ok: true as const };
  });
  server.post<{ Body: PushCredential }>('/v1/push/installations/revoke', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { operationId: 'revokePushInstallation', body: credential, response: { 200: success } } }, async request => {
    // Revocation remains available after registration/sending is switched off.
    if (!store) throw new AdminError(503, 'PUSH_UNAVAILABLE');
    await store.revoke(request.body, hashPushSecret(request.body.secret));
    return { ok: true as const };
  });
  await server.register(async scoped => {
    scoped.addHook('onRequest', async request => {
      if (process.env.ADMIN_ENABLED !== 'true' || !admin) throw new AdminError(503, 'ADMIN_DISABLED');
      const token = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? '')?.[1];
      if (!token) throw new AdminError(401, 'UNAUTHENTICATED');
      (request as FastifyRequest & { adminId: string }).adminId = await admin.authorize(token);
    });
    const actor = (request: FastifyRequest) => (request as FastifyRequest & { adminId: string }).adminId;
    const overview = async (request: FastifyRequest): Promise<PushOverview> => ({ enabled: enabled(), deliveryEnabled: delivery(), ...(enabled() ? await store!.overview(actor(request)) : { recipients: 0, campaigns: [] }) });
    scoped.get('/v1/admin/push', { schema: { operationId: 'getAdminPush', security: [{ adminBearer: [] }], response: { 200: OverviewSchema } } }, overview);
    scoped.post<{ Body: CreatePush }>('/v1/admin/push/campaigns', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } }, schema: { operationId: 'createPushCampaign', security: [{ adminBearer: [] }], body: CreateSchema, response: { 200: OverviewSchema } } }, async request => {
      requireEnabled(); validatePush(request.body.payload);
      if ((request.body.audience === 'test') !== !!request.body.testInstallationId) throw new AdminError(400, 'INVALID_INPUT', 'audience');
      await store!.create(actor(request), request.body); return overview(request);
    });
    scoped.post<{ Params: { id: string } }>('/v1/admin/push/campaigns/:id/send', { config: { rateLimit: { max: 2, timeWindow: '1 minute' } }, schema: { operationId: 'sendPushCampaign', security: [{ adminBearer: [] }], params: Type.Object({ id: uuid }, closed), body: noResult, response: { 200: OverviewSchema } } }, async request => {
      requireEnabled();
      if (!delivery()) throw new AdminError(503, 'PUSH_DELIVERY_DISABLED');
      await store!.queue(actor(request), request.params.id); return overview(request);
    });
    scoped.post('/v1/admin/push/process', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } }, schema: { operationId: 'processPushQueue', security: [{ adminBearer: [] }], body: noResult, response: { 200: OverviewSchema } } }, async request => {
      if (!delivery() || !processor) throw new AdminError(503, 'PUSH_DELIVERY_DISABLED');
      await processor(); return overview(request);
    });
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  server.addHook('onReady', async () => {
    if (options.worker !== false && enabled() && store) {
      timer = setInterval(() => {
        const operation = delivery() && processor ? processor() : store.cleanup();
        void operation.catch(() => { /* Private tokens/provider bodies never enter logs. Durable claims expire safely. */ });
      }, 5000);
      timer.unref();
    }
  });
  server.addHook('onClose', async () => { if (timer) clearInterval(timer); });
}
