import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import type { PaymentGateway } from './providers/payments.js';
import type { SmsSender } from './providers/sms.js';
import type { Router } from './providers/routing.js';
import type { Storage } from './providers/storage.js';
import type { PushSender, WhatsAppSender, CallBridge } from './providers/messaging.js';
import type { FlightProvider, KycProvider, PayoutProvider } from './providers/services.js';
import type { AiProvider } from './providers/ai.js';
import type { IdTokenVerifier } from './providers/identity.js';

/** Everything a module needs, passed explicitly (easy to swap in tests). */
export interface Ctx {
  cfg: Config;
  db: Db;
  redis: Redis;
  /** Publishes real-time events to WebSocket clients via Redis pub/sub. */
  publish: (channel: string, event: Record<string, unknown>) => Promise<void>;
  gateway: PaymentGateway;
  sms: SmsSender;
  router: Router;
  storage: Storage;
  push: PushSender;
  whatsapp: WhatsAppSender | null;
  calls: CallBridge;
  flights: FlightProvider;
  kyc: KycProvider;
  payouts: PayoutProvider;
  ai: AiProvider;
  /** Checks Apple / Google ID tokens. */
  idp: IdTokenVerifier;
  log: { info: (...a: any[]) => void; warn: (...a: any[]) => void; error: (...a: any[]) => void };
  now: () => Date;
}

export type Role = 'rider' | 'driver' | 'admin' | 'security' | 'corporate_admin' | 'support' | 'analyst';
export interface AuthUser { id: string; roles: Role[]; sid: string }

/** WebSocket channel names. */
export const ch = {
  user: (id: string) => `user:${id}`,
  controlRoom: 'control-room',
};
