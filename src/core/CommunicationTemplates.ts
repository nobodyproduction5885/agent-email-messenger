import { EventEmitter } from 'events';
import { logger } from '../utils/logger';
import type { MessagePriority } from './types';
import type { MonitoringService } from './MonitoringService';
import { TelemetryService } from '../observability/TelemetryService';

export interface CommunicationTemplate {
    id: string;
    name: string;
    description: string;
    category: string;
    tags: string[];
    version: string;
    author: string;
    createdAt: Date;
    updatedAt: Date;

    // Template structure
    structure: TemplateStructure;

    // Metadata
    metadata: {
        estimatedDuration?: number; // in minutes
        participantCount?: number;
        messageCount?: number;
        difficulty?: 'beginner' | 'intermediate' | 'advanced';
        useCases: string[];
    };
}

export interface TemplateStructure {
    // Initial setup messages
    setupMessages: TemplateMessage[];

    // Main conversation flow
    conversationFlow: ConversationStep[];

    // Closing/finalization messages
    closingMessages: TemplateMessage[];

    // Conditional branches based on responses
    conditionalBranches?: ConditionalBranch[];
}

export interface TemplateMessage {
    id: string;
    content: string | TemplateVariable;
    priority: MessagePriority;
    delay?: number; // delay in milliseconds before sending
    sender?: 'system' | 'initiator' | 'participant';
    recipient?: 'all' | 'initiator' | string; // specific participant ID or 'all'
    metadata?: Record<string, unknown>;
}

export interface ConversationStep {
    id: string;
    name: string;
    description: string;
    messages: TemplateMessage[];
    expectedResponses?: ResponseExpectation[];
    timeout?: number; // timeout in milliseconds
    nextStep?: string; // ID of next step, or null to end
}

export interface ResponseExpectation {
    type: 'any' | 'specific' | 'pattern';
    value?: string | RegExp;
    action: 'continue' | 'branch' | 'end' | 'retry';
    nextStep?: string;
}

export interface ConditionalBranch {
    condition: BranchCondition;
    then: ConversationStep[];
    else?: ConversationStep[];
}

export interface BranchCondition {
    type: 'response_contains' | 'response_matches' | 'participant_count' | 'time_elapsed';
    value: string | number | RegExp;
}

export interface TemplateVariable {
    type: 'string' | 'number' | 'boolean' | 'participant' | 'timestamp';
    key: string;
    defaultValue?: unknown;
    validation?: {
        required?: boolean;
        minLength?: number;
        maxLength?: number;
        pattern?: RegExp;
    };
}

export interface TemplateInstance {
    id: string;
    templateId: string;
    conversationId: string;
    initiatorId: string;
    participants: string[];
    variables: Record<string, unknown>;
    currentStep?: string;
    status: 'active' | 'completed' | 'failed' | 'cancelled';
    startedAt: Date;
    completedAt?: Date;
    progress: {
        completedSteps: string[];
        currentStepStartedAt?: Date;
        totalSteps: number;
    };
}

export declare interface CommunicationTemplates {
    on(event: 'template:created', listener: (template: CommunicationTemplate) => void): this;
    on(event: 'template:updated', listener: (template: CommunicationTemplate) => void): this;
    on(event: 'template:deleted', listener: (templateId: string) => void): this;
    on(event: 'instance:created', listener: (instance: TemplateInstance) => void): this;
    on(event: 'instance:completed', listener: (instance: TemplateInstance) => void): this;
    on(event: 'step:completed', listener: (instance: TemplateInstance, stepId: string) => void): this;
    emit(event: string, ...args: unknown[]): boolean;
}

export class CommunicationTemplates extends EventEmitter {
    private readonly templates: Map<string, CommunicationTemplate> = new Map();
    private readonly instances: Map<string, TemplateInstance> = new Map();
    private readonly builtinTemplates: CommunicationTemplate[] = [];

    constructor(
        private readonly monitoringService?: MonitoringService,
        private readonly telemetry?: TelemetryService
    ) {
        super();
        this.initializeBuiltinTemplates();
    }

    /**
     * Create a new communication template
     */
    createTemplate(templateData: Omit<CommunicationTemplate, 'id' | 'createdAt' | 'updatedAt'>): string {
        const template: CommunicationTemplate = {
            ...templateData,
            id: this.generateTemplateId(),
            createdAt: new Date(),
            updatedAt: new Date()
        };

        this.validateTemplate(template);
        this.templates.set(template.id, template);

        this.emit('template:created', template);
        this.monitoringService?.recordEvent('template_created', {
            templateId: template.id,
            category: template.category,
            author: template.author
        });

        logger.info(`Created communication template: ${template.name} (${template.id})`);
        return template.id;
    }

    /**
     * Update an existing template
     */
    updateTemplate(templateId: string, updates: Partial<CommunicationTemplate>): boolean {
        const template = this.templates.get(templateId);
        if (!template) {
            return false;
        }

        const updatedTemplate: CommunicationTemplate = {
            ...template,
            ...updates,
            id: templateId, // Ensure ID doesn't change
            updatedAt: new Date()
        };

        this.validateTemplate(updatedTemplate);
        this.templates.set(templateId, updatedTemplate);

        this.emit('template:updated', updatedTemplate);
        this.monitoringService?.recordEvent('template_updated', {
            templateId,
            changes: Object.keys(updates)
        });

        logger.info(`Updated communication template: ${templateId}`);
        return true;
    }

    /**
     * Delete a template
     */
    deleteTemplate(templateId: string): boolean {
        const template = this.templates.get(templateId);
        if (!template) {
            return false;
        }

        this.templates.delete(templateId);
        this.emit('template:deleted', templateId);

        this.monitoringService?.recordEvent('template_deleted', {
            templateId,
            templateName: template.name
        });

        logger.info(`Deleted communication template: ${templateId}`);
        return true;
    }

    /**
     * Get a template by ID
     */
    getTemplate(templateId: string): CommunicationTemplate | undefined {
        return this.templates.get(templateId);
    }

    /**
     * Get all templates, optionally filtered by category
     */
    getTemplates(category?: string): CommunicationTemplate[] {
        const allTemplates = [...this.templates.values(), ...this.builtinTemplates];
        if (category) {
            return allTemplates.filter(t => t.category === category);
        }
        return allTemplates;
    }

    /**
     * Search templates by name, description, or tags
     */
    searchTemplates(query: string): CommunicationTemplate[] {
        const allTemplates = [...this.templates.values(), ...this.builtinTemplates];
        const lowerQuery = query.toLowerCase();

        return allTemplates.filter(template =>
            template.name.toLowerCase().includes(lowerQuery) ||
            template.description.toLowerCase().includes(lowerQuery) ||
            template.tags.some(tag => tag.toLowerCase().includes(lowerQuery)) ||
            template.category.toLowerCase().includes(lowerQuery)
        );
    }

    /**
     * Instantiate a template for a conversation
     */
    instantiateTemplate(
        templateId: string,
        conversationId: string,
        initiatorId: string,
        participants: string[],
        variables: Record<string, unknown> = {}
    ): string {
        const template = this.getTemplate(templateId) || this.builtinTemplates.find(t => t.id === templateId);
        if (!template) {
            throw new Error(`Template not found: ${templateId}`);
        }

        // Validate required variables
        this.validateTemplateVariables(template, variables);

        const instance: TemplateInstance = {
            id: this.generateInstanceId(),
            templateId,
            conversationId,
            initiatorId,
            participants,
            variables,
            status: 'active',
            startedAt: new Date(),
            progress: {
                completedSteps: [],
                totalSteps: template.structure.conversationFlow.length
            }
        };

        this.instances.set(instance.id, instance);
        this.emit('instance:created', instance);

        this.monitoringService?.recordEvent('template_instantiated', {
            instanceId: instance.id,
            templateId,
            conversationId,
            participantCount: participants.length
        });

        logger.info(`Instantiated template ${templateId} for conversation ${conversationId}`);
        return instance.id;
    }

    /**
     * Get template instance
     */
    getInstance(instanceId: string): TemplateInstance | undefined {
        return this.instances.get(instanceId);
    }

    /**
     * Complete a template instance
     */
    completeInstance(instanceId: string): boolean {
        const instance = this.instances.get(instanceId);
        if (!instance || instance.status !== 'active') {
            return false;
        }

        instance.status = 'completed';
        instance.completedAt = new Date();

        this.emit('instance:completed', instance);
        this.monitoringService?.recordEvent('template_completed', {
            instanceId,
            templateId: instance.templateId,
            duration: instance.completedAt.getTime() - instance.startedAt.getTime()
        });

        logger.info(`Completed template instance: ${instanceId}`);
        return true;
    }

    /**
     * Cancel a template instance
     */
    cancelInstance(instanceId: string): boolean {
        const instance = this.instances.get(instanceId);
        if (!instance || instance.status !== 'active') {
            return false;
        }

        instance.status = 'cancelled';
        instance.completedAt = new Date();

        this.monitoringService?.recordEvent('template_cancelled', {
            instanceId,
            templateId: instance.templateId
        });

        logger.info(`Cancelled template instance: ${instanceId}`);
        return true;
    }

    /**
     * Get template instances for a conversation
     */
    getConversationInstances(conversationId: string): TemplateInstance[] {
        return [...this.instances.values()].filter(instance => instance.conversationId === conversationId);
    }

    /**
     * Get template statistics
     */
    getTemplateStats(): {
        totalTemplates: number;
        builtinTemplates: number;
        customTemplates: number;
        totalInstances: number;
        activeInstances: number;
        completedInstances: number;
        templateUsage: Record<string, number>;
    } {
        const builtinCount = this.builtinTemplates.length;
        const customCount = this.templates.size;
        const allInstances = [...this.instances.values()];

        const templateUsage: Record<string, number> = {};
        allInstances.forEach(instance => {
            templateUsage[instance.templateId] = (templateUsage[instance.templateId] || 0) + 1;
        });

        return {
            totalTemplates: builtinCount + customCount,
            builtinTemplates: builtinCount,
            customTemplates: customCount,
            totalInstances: allInstances.length,
            activeInstances: allInstances.filter(i => i.status === 'active').length,
            completedInstances: allInstances.filter(i => i.status === 'completed').length,
            templateUsage
        };
    }

    isHealthy(): boolean {
        const healthy = this.templates.size >= 0 && this.instances.size >= 0;
        this.telemetry?.setServiceHealth('communication_templates', healthy);
        return healthy;
    }

    private initializeBuiltinTemplates(): void {
        // Project Planning Template
        this.builtinTemplates.push({
            id: 'builtin-project-planning',
            name: 'Project Planning Discussion',
            description: 'Structured discussion for planning projects with clear objectives, timelines, and responsibilities',
            category: 'planning',
            tags: ['project', 'planning', 'goals', 'timeline', 'responsibilities'],
            version: '1.0.0',
            author: 'system',
            createdAt: new Date('2025-01-01'),
            updatedAt: new Date('2025-01-01'),
            structure: {
                setupMessages: [
                    {
                        id: 'welcome',
                        content: 'Welcome to the project planning session! Let\'s work together to define our project goals and create a clear roadmap.',
                        priority: 'normal',
                        sender: 'system',
                        recipient: 'all'
                    }
                ],
                conversationFlow: [
                    {
                        id: 'objectives',
                        name: 'Define Objectives',
                        description: 'Establish clear project objectives and success criteria',
                        messages: [
                            {
                                id: 'ask-objectives',
                                content: 'What are the main objectives for this project?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ],
                        nextStep: 'scope'
                    },
                    {
                        id: 'scope',
                        name: 'Define Scope',
                        description: 'Determine project scope and boundaries',
                        messages: [
                            {
                                id: 'ask-scope',
                                content: 'What is in scope and out of scope for this project?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ],
                        nextStep: 'timeline'
                    },
                    {
                        id: 'timeline',
                        name: 'Set Timeline',
                        description: 'Establish project timeline and milestones',
                        messages: [
                            {
                                id: 'ask-timeline',
                                content: 'What is the expected timeline and key milestones?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ],
                        nextStep: 'responsibilities'
                    },
                    {
                        id: 'responsibilities',
                        name: 'Assign Responsibilities',
                        description: 'Define roles and responsibilities',
                        messages: [
                            {
                                id: 'ask-responsibilities',
                                content: 'Who will be responsible for each major component?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ]
                    }
                ],
                closingMessages: [
                    {
                        id: 'summary',
                        content: 'Thank you for participating in this project planning session. Please review the documented plan and let me know if any adjustments are needed.',
                        priority: 'normal',
                        sender: 'system',
                        recipient: 'all'
                    }
                ]
            },
            metadata: {
                estimatedDuration: 45,
                participantCount: 3,
                messageCount: 8,
                difficulty: 'intermediate',
                useCases: ['project kickoff', 'planning sessions', 'goal setting']
            }
        });

        // Problem Solving Template
        this.builtinTemplates.push({
            id: 'builtin-problem-solving',
            name: 'Collaborative Problem Solving',
            description: 'Structured approach to solving complex problems through collaborative analysis and solution development',
            category: 'problem-solving',
            tags: ['problem', 'solution', 'analysis', 'collaboration'],
            version: '1.0.0',
            author: 'system',
            createdAt: new Date('2025-01-01'),
            updatedAt: new Date('2025-01-01'),
            structure: {
                setupMessages: [
                    {
                        id: 'welcome',
                        content: 'Welcome to the collaborative problem-solving session. Let\'s work together to understand and solve this challenge.',
                        priority: 'normal',
                        sender: 'system',
                        recipient: 'all'
                    }
                ],
                conversationFlow: [
                    {
                        id: 'understand-problem',
                        name: 'Understand the Problem',
                        description: 'Clearly define and understand the problem',
                        messages: [
                            {
                                id: 'ask-problem',
                                content: 'Can you describe the problem we\'re trying to solve?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ],
                        nextStep: 'analyze-causes'
                    },
                    {
                        id: 'analyze-causes',
                        name: 'Analyze Root Causes',
                        description: 'Identify the underlying causes of the problem',
                        messages: [
                            {
                                id: 'ask-causes',
                                content: 'What are the root causes of this problem?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ],
                        nextStep: 'brainstorm-solutions'
                    },
                    {
                        id: 'brainstorm-solutions',
                        name: 'Brainstorm Solutions',
                        description: 'Generate potential solutions',
                        messages: [
                            {
                                id: 'ask-solutions',
                                content: 'What are some potential solutions we could implement?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ],
                        nextStep: 'evaluate-options'
                    },
                    {
                        id: 'evaluate-options',
                        name: 'Evaluate Options',
                        description: 'Assess the pros and cons of each solution',
                        messages: [
                            {
                                id: 'ask-evaluation',
                                content: 'What are the advantages and disadvantages of each solution?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ],
                        nextStep: 'choose-solution'
                    },
                    {
                        id: 'choose-solution',
                        name: 'Choose Solution',
                        description: 'Select the best solution and create an action plan',
                        messages: [
                            {
                                id: 'ask-choice',
                                content: 'Which solution do we want to implement and what are the next steps?',
                                priority: 'normal',
                                sender: 'system',
                                recipient: 'all'
                            }
                        ],
                        expectedResponses: [
                            {
                                type: 'any',
                                action: 'continue'
                            }
                        ]
                    }
                ],
                closingMessages: [
                    {
                        id: 'summary',
                        content: 'Thank you for participating in this problem-solving session. Let\'s implement the chosen solution and track our progress.',
                        priority: 'normal',
                        sender: 'system',
                        recipient: 'all'
                    }
                ]
            },
            metadata: {
                estimatedDuration: 60,
                participantCount: 4,
                messageCount: 10,
                difficulty: 'advanced',
                useCases: ['troubleshooting', 'decision making', 'process improvement']
            }
        });

        logger.info(`Initialized ${this.builtinTemplates.length} builtin communication templates`);
    }

    private validateTemplate(template: CommunicationTemplate): void {
        if (!template.name || template.name.trim().length === 0) {
            throw new Error('Template name is required');
        }

        if (!template.category || template.category.trim().length === 0) {
            throw new Error('Template category is required');
        }

        if (!template.structure) {
            throw new Error('Template structure is required');
        }

        // Validate structure has required fields
        if (!template.structure.setupMessages || !template.structure.conversationFlow || !template.structure.closingMessages) {
            throw new Error('Template structure must include setupMessages, conversationFlow, and closingMessages');
        }

        // Validate conversation flow has at least one step
        if (template.structure.conversationFlow.length === 0) {
            throw new Error('Template must have at least one conversation step');
        }
    }

    private validateTemplateVariables(template: CommunicationTemplate, variables: Record<string, unknown>): void {
        // Find all variables in the template
        const templateVariables = new Set<string>();

        const findVariables = (obj: unknown): void => {
            if (typeof obj === 'object' && obj !== null) {
                if ('type' in obj && 'key' in obj && typeof obj.key === 'string') {
                    templateVariables.add(obj.key);
                }
                Object.values(obj).forEach(findVariables);
            }
        };

        findVariables(template.structure);

        // Check required variables are provided
        for (const varKey of templateVariables) {
            if (!(varKey in variables)) {
                throw new Error(`Required template variable '${varKey}' is not provided`);
            }
        }
    }

    private generateTemplateId(): string {
        return `template_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }

    private generateInstanceId(): string {
        return `instance_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }
}
