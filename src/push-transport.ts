import type { ClaimedPush, PushResult } from './push.js';

export interface PushTransport {
  send(batch: ClaimedPush[]): Promise<PushResult[]>;
  receipts(ids: string[]): Promise<Record<string, PushResult>>;
}
const allowedErrors = new Set(['DeviceNotRegistered', 'MessageTooBig', 'MessageRateExceeded', 'MismatchSenderId', 'InvalidCredentials', 'UNAUTHORIZED']);
const providerError = (value: unknown) => typeof value === 'string' && allowedErrors.has(value) ? value : 'PROVIDER_REJECTED';
const ticketPattern = /^[a-zA-Z0-9_-]{1,200}$/;
type ProviderItem = { status?: unknown; id?: unknown; details?: { error?: unknown } };
export function createExpoTransport(options: { accessToken?: string; fetcher?: typeof fetch } = {}): PushTransport | undefined {
  const accessToken = options.accessToken ?? process.env.EXPO_ACCESS_TOKEN;
  if (!accessToken?.trim()) return;
  const fetcher = options.fetcher ?? fetch;
  async function call(action: 'send' | 'getReceipts', body: unknown): Promise<{ data?: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetcher(`https://exp.host/--/api/v2/push/${action}`, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body), signal: controller.signal, redirect: 'error', cache: 'no-store' });
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw new Error(response.status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_UNCERTAIN');
      if (Number(response.headers.get('content-length')) > 65536) throw new Error('PROVIDER_UNCERTAIN');
      const reader = response.body?.getReader();
      if (!reader) throw new Error('PROVIDER_UNCERTAIN');
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        size += value.length;
        if (size > 65536) { await reader.cancel(); throw new Error('PROVIDER_UNCERTAIN'); }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally { clearTimeout(timer); }
  }
  return {
    async send(batch) {
      if (!batch.length || batch.length > 100) throw new Error('INVALID_BATCH');
      const messages = batch.map(item => ({ to: item.token, title: item.payload.title[item.locale], body: item.payload.body[item.locale], data: { route: item.payload.route, campaignId: item.campaignId }, sound: 'default', channelId: 'e9-alerts', ttl: 3600 }));
      // Bound the exact wire payload, including Burmese text and metadata.
      if (messages.some(message => Buffer.byteLength(JSON.stringify(message)) > 4096)) return batch.map(() => ({ status: 'error', error: 'MessageTooBig' }));
      try {
        const response = await call('send', messages);
        if (!Array.isArray(response.data) || response.data.length !== batch.length) throw new Error('PROVIDER_UNCERTAIN');
        return response.data.map((item: ProviderItem): PushResult => {
          if (item?.status === 'ok' && typeof item.id === 'string' && ticketPattern.test(item.id)) return { status: 'ticket', ticketId: item.id };
          if (item?.status === 'error') return { status: 'error', error: providerError(item.details?.error) };
          return { status: 'unknown', error: 'INVALID_PROVIDER_RESPONSE' };
        });
      } catch (error) {
        // A timed-out POST may already have sent a notification. Never retry it.
        const limited = error instanceof Error && error.message === 'PROVIDER_RATE_LIMITED';
        return batch.map(() => ({ status: limited ? 'pending' : 'unknown', error: limited ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_UNCERTAIN' }));
      }
    },
    async receipts(ids) {
      if (!ids.length || ids.length > 1000 || ids.some(id => !ticketPattern.test(id))) throw new Error('INVALID_RECEIPTS');
      try {
        const response = await call('getReceipts', { ids });
        const result: Record<string, PushResult> = {};
        if (!response.data || typeof response.data !== 'object' || Array.isArray(response.data)) return result;
        for (const id of ids) {
          const item = (response.data as Record<string, ProviderItem>)[id];
          if (item?.status === 'ok') result[id] = { status: 'accepted' };
          else if (item?.status === 'error') result[id] = { status: 'error', error: providerError(item.details?.error) };
        }
        return result;
      } catch { return {}; } // Durable receipts are checked again until their 24-hour deadline.
    },
  };
}
