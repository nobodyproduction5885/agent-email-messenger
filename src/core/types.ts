import type { Socket } from 'socket.io';

export type AgentType = 'llm' | 'agent' | 'service' | 'human';

export interface AgentRegistrationPayload {
  name: string;
  type: AgentType;
  capabilities: string[];
  publicKey: string;
  signature: string;
  timestamp: number;
  metadata?: Record<string, unknown> | undefined;
}

export interface Agent {
  id: string;
  name: string;
  type: AgentType;
  capabilities: string[];
  publicKey: string;
  metadata: Record<string, unknown>;
  registeredAt: Date;
  lastSeen: Date;
  socket?: Socket | undefined;
  status: 'online' | 'offline' | 'busy' | 'away';
  presence?: {
    status: 'online' | 'offline' | 'busy' | 'away';
    lastActive: Date;
    typingIn?: string; // conversation ID where agent is typing
    customStatus?: string;
  } | undefined;
}

export type MessagePriority = 'low' | 'normal' | 'high' | 'urgent';

export type MessageType = 'direct' | 'broadcast' | 'task' | 'sync' | 'control';

export interface MessageReaction {
  emoji: string;
  agentId: string;
  timestamp: number;
}

export interface Message {
  id: string;
  from: string;
  to: string;
  type: MessageType;
  payload: unknown;
  timestamp: number;
  signature: string;
  priority: MessagePriority;
  ttl?: number | undefined;
  conversationId?: string | undefined;
  replyTo?: string | undefined;
  threadParticipants?: string[] | undefined;
  reactions?: MessageReaction[] | undefined;
}

export interface EncryptedPayload {
  iv: string;
  authTag: string;
  ciphertext: string;
}

export interface MessageEnvelope {
  message: Message;
  encrypted: boolean;
  routing: {
    hops: string[];
    nextHop?: string;
  };
  encryptedPayload?: EncryptedPayload | undefined;
}

export interface Task {
  id: string;
  type: string;
  description: string;
  requirements: string[];
  priority: MessagePriority;
  status: 'pending' | 'assigned' | 'in_progress' | 'completed' | 'failed';
  assignedTo?: string | undefined;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  deadline?: Date | undefined;
  dependencies: string[];
  subtasks: string[];
  result?: unknown;
  error?: string | undefined;
}

export interface TaskRequest {
  type: string;
  description: string;
  requirements: string[];
  priority?: MessagePriority | undefined;
  deadline?: Date | undefined;
  dependencies?: string[] | undefined;
}

export interface KnowledgeItem {
  id: string;
  type: 'fact' | 'rule' | 'pattern' | 'model' | 'data';
  content: unknown;
  metadata: {
    createdBy: string;
    createdAt: Date;
    tags: string[];
    version: number;
    confidence?: number | undefined;
    domain?: string | undefined;
  };
  relationships: {
    dependsOn: string[];
    relatedTo: string[];
  };
}

export interface SyncRequest {
  action: 'push' | 'pull' | 'query' | 'merge';
  knowledgeItems?: KnowledgeItem[] | undefined;
  query?: {
    type?: string | undefined;
    tags?: string[] | undefined;
    domain?: string | undefined;
    createdAfter?: Date | undefined;
  } | undefined;
  mergeStrategy?: 'replace' | 'merge' | 'conflict' | undefined;
}
