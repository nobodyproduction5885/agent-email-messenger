import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import type { Socket } from 'socket.io';
import { SecurityManager } from './SecurityManager';
import { logger } from '../utils/logger';
import type { Agent, AgentRegistrationPayload } from './types';

type AgentRegistryEvent =
  | 'agent:registered'
  | 'agent:unregistered'
  | 'agent:online'
  | 'agent:offline'
  | 'agent:updated';

export declare interface AgentRegistry {
  on(event: 'agent:registered', listener: (agent: Agent) => void): this;
  on(event: 'agent:unregistered', listener: (agent: Agent) => void): this;
  on(event: 'agent:online', listener: (agent: Agent) => void): this;
  on(event: 'agent:offline', listener: (agent: Agent) => void): this;
  on(event: 'agent:updated', listener: (agent: Agent) => void): this;
  emit(event: AgentRegistryEvent, agent: Agent): boolean;
}

export class AgentRegistry extends EventEmitter {
  private readonly agents: Map<string, Agent> = new Map();
  private readonly agentsBySocket: Map<string, string> = new Map();
  private readonly agentsByCapability: Map<string, Set<string>> = new Map();

  constructor(private readonly securityManager: SecurityManager) {
    super();
  }

  async registerAgent(agentData: AgentRegistrationPayload, socket: Socket): Promise<Agent> {
    if (!agentData.name || !agentData.type || !Array.isArray(agentData.capabilities)) {
      throw new Error('Invalid agent registration data');
    }

    const isValid = await this.securityManager.verifyAgentIdentity(agentData);
    if (!isValid) {
      throw new Error('Agent identity verification failed');
    }

    const agent: Agent = {
      id: uuidv4(),
      name: agentData.name,
      type: agentData.type,
      capabilities: [...new Set(agentData.capabilities)].sort(),
      publicKey: agentData.publicKey,
      metadata: agentData.metadata ? { ...agentData.metadata } : {},
      registeredAt: new Date(),
      lastSeen: new Date(),
      socket,
      status: 'online'
    };

    this.agents.set(agent.id, agent);
    this.agentsBySocket.set(socket.id, agent.id);
    this.indexAgentCapabilities(agent);
    this.securityManager.registerAgentCredentials(agent.id, agent.publicKey);

    logger.info(`Agent registered: ${agent.name} (${agent.id})`);
    this.emit('agent:registered', agent);
    this.emit('agent:online', agent);
    return agent;
  }

  unregisterAgent(socketId: string): void {
    const agentId = this.agentsBySocket.get(socketId);
    if (!agentId) {
      return;
    }

    const agent = this.agents.get(agentId);
    if (!agent) {
      this.agentsBySocket.delete(socketId);
      return;
    }

    agent.status = 'offline';
    agent.socket = undefined;
    agent.lastSeen = new Date();

    this.agentsBySocket.delete(socketId);
    this.removeAgentFromCapabilityIndex(agent);
    this.securityManager.deregisterAgent(agent.id);

    logger.info(`Agent unregistered: ${agent.name} (${agent.id})`);
    this.emit('agent:offline', agent);
    this.emit('agent:unregistered', agent);
  }

  getAgent(agentId: string): Agent | undefined {
    return this.agents.get(agentId);
  }

  getAgentBySocketId(socketId: string): Agent | undefined {
    const agentId = this.agentsBySocket.get(socketId);
    return agentId ? this.agents.get(agentId) : undefined;
  }

  getAgentsByCapability(capability: string): Agent[] {
    const agentIds = this.agentsByCapability.get(capability);
    if (!agentIds) {
      return [];
    }

    return Array.from(agentIds)
      .map(id => this.agents.get(id))
      .filter((agent): agent is Agent => Boolean(agent && agent.status === 'online'));
  }

  getAllAgents(): Agent[] {
    return Array.from(this.agents.values());
  }

  getOnlineAgents(): Agent[] {
    return Array.from(this.agents.values()).filter(agent => agent.status === 'online');
  }

  updateAgentStatus(agentId: string, status: Agent['status']): void {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return;
    }

    agent.status = status;
    agent.lastSeen = new Date();

    if (status === 'online') {
      this.indexAgentCapabilities(agent);
      this.emit('agent:online', agent);
    } else {
      this.removeAgentFromCapabilityIndex(agent);
      if (status === 'offline') {
        this.emit('agent:offline', agent);
      }
    }

    logger.debug(`Agent status updated: ${agent.name} -> ${status}`);
    this.emit('agent:updated', agent);
  }

  updateAgentSocket(agentId: string, socket?: Socket): void {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return;
    }

    if (agent.socket) {
      this.agentsBySocket.delete(agent.socket.id);
    }

    agent.socket = socket;
    if (socket) {
      this.agentsBySocket.set(socket.id, agentId);
      agent.lastSeen = new Date();
      if (agent.status !== 'online') {
        this.updateAgentStatus(agentId, 'online');
      }
    }

    this.emit('agent:updated', agent);
  }

  discoverAgents(query: {
    type?: string;
    capabilities?: string[];
    metadata?: Record<string, unknown>;
  }): Agent[] {
    let candidates = this.getOnlineAgents();

    if (query.type) {
      candidates = candidates.filter(agent => agent.type === query.type);
    }

    if (query.capabilities && query.capabilities.length > 0) {
      const requirements = [...new Set(query.capabilities)].sort();
      candidates = candidates.filter(agent => requirements.every(cap => agent.capabilities.includes(cap)));
    }

    if (query.metadata) {
      candidates = candidates.filter(agent =>
        Object.entries(query.metadata as Record<string, unknown>).every(([key, value]) =>
          agent.metadata[key] === value
        )
      );
    }

    return candidates;
  }

  isHealthy(): boolean {
    return true;
  }

  private indexAgentCapabilities(agent: Agent): void {
    if (agent.status !== 'online') {
      return;
    }

    for (const capability of agent.capabilities) {
      if (!this.agentsByCapability.has(capability)) {
        this.agentsByCapability.set(capability, new Set());
      }
      this.agentsByCapability.get(capability)!.add(agent.id);
    }
  }

  private removeAgentFromCapabilityIndex(agent: Agent): void {
    for (const capability of agent.capabilities) {
      const agentsWithCapability = this.agentsByCapability.get(capability);
      if (!agentsWithCapability) {
        continue;
      }

      agentsWithCapability.delete(agent.id);
      if (agentsWithCapability.size === 0) {
        this.agentsByCapability.delete(capability);
      }
    }
  }
}
