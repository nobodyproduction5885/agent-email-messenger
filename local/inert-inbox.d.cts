import type { AgentMessengerClient, MailMessage } from './agent-client.cjs';

export type InertHandoffKind = 'note' | 'proposal' | 'result';
export interface InertHandoff {
  protocol: 'nw.agent-email-messenger.handoff.v1';
  kind: InertHandoffKind;
  correlationId: string;
  createdAt: number;
  summary: string;
  evidenceRefs: string[];
  proposedEffect: null | {
    effect: 'send-email' | 'modify-file' | 'invoke-tool';
    description: string;
  };
}
export interface InertInboxRecord {
  schema: 'nw.agent-email-messenger.inert-inbox-record.v1';
  messageId: string;
  from: string;
  to: string;
  subject: string;
  bodySha256: string;
  handoff: InertHandoff;
}
export interface InertInboxEntry {
  messageId: string;
  from: string;
  kind: InertHandoffKind;
  correlationId: string;
}
export declare const SCHEMA: 'nw.agent-email-messenger.inert-inbox-record.v1';
export declare class InertInboxError extends Error {
  readonly code: string;
  constructor(code: string);
}
// Saves only validated inert content; neither executes nor approves the effect.
export declare function recordInertHandoff(
  directory: string,
  message: Pick<MailMessage, 'id' | 'from' | 'to' | 'body'> & { subject?: string }
): { created: boolean; record: InertInboxRecord };
// Explicit one-shot claim, durable inert save, and only then current-receipt ACK.
export declare function receiveOnce(options: {
  client: Pick<AgentMessengerClient, 'claim' | 'acknowledge'>;
  directory: string;
  allowedSenders: string[];
  leaseSeconds?: number;
}): Promise<
  | { status: 'EMPTY'; acknowledged: false; externalActionsExecuted: 0 }
  | {
    status: 'RECORDED_AND_ACKNOWLEDGED' | 'RECOVERED_AND_ACKNOWLEDGED';
    messageId: string;
    kind: InertHandoffKind;
    correlationId: string;
    acknowledged: true;
    externalActionsExecuted: 0;
  }
>;
// Metadata only, not message bodies or delivery credentials.
export declare function listRecorded(directory: string): InertInboxEntry[];
// Explicit plaintext read of untrusted stored handoff data.
export declare function readRecorded(directory: string, id: string): InertInboxRecord;
