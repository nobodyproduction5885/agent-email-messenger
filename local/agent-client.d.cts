export interface AgentPeer {
  id: string;
  name: string;
  capabilities: string[];
}
export interface MailMessage {
  id: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  createdAt: number;
  expiresAt: number;
  inReplyTo: string | null;
  threadId: string;
  status: 'pending' | 'leased' | 'acknowledged' | 'expired';
  deliveryCount: number;
  acknowledgedAt: number | null;
}
export interface ClientOptions {
  token: string;
  baseUrl?: string;
  timeoutMs?: number;
}
export interface SendMessage {
  to: string;
  body: string;
  subject?: string;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  ttlSeconds?: number;
  idempotencyKey?: string;
  inReplyTo?: string;
}
export interface ClaimDelivery {
  message: MailMessage;
  receipt: string;
  leaseUntil: number;
}
export declare class AgentMessengerError extends Error {
  readonly code: string;
  readonly status: number | null;
  constructor(code: string, status?: number | null);
}
export declare class AgentMessengerClient {
  constructor(options: ClientOptions);
  health(): Promise<{ status: string; service: string; mode: string }>;
  getPeers(): Promise<AgentPeer[]>;
  inbox(options?: { limit?: number }): Promise<MailMessage[]>;
  claim(options?: { limit?: number; leaseSeconds?: number }): Promise<ClaimDelivery[]>;
  send(input: SendMessage): Promise<{ message: MailMessage; duplicate: boolean }>;
  getMessage(id: string): Promise<MailMessage>;
  getThread(id: string, options?: { limit?: number; before?: string }): Promise<{
    messages: MailMessage[];
    nextBefore: string | null;
  }>;
  acknowledge(id: string, receipt: string): Promise<{
    id: string;
    status: 'acknowledged';
    duplicate: boolean;
  }>;
}
