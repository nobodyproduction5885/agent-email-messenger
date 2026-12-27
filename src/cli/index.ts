import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_URL = process.env.AI_NETWORK_URL ?? 'http://localhost:3000';

interface CommandContext {
  baseUrl: string;
}

const usage = `Usage: npm run cli -- <command>

Commands:
  status                 Show observability dashboard snapshot
  health                 Display readiness information for core services
  plugins:list           List installed plugins and their capabilities
  extensions:list        List registered extension connectors
  generate:plugin <name> [--ts]
                         Scaffold a plugin in the plugins directory (optionally TypeScript)
`;

async function fetchJson<T>(context: CommandContext, endpoint: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(new URL(endpoint, context.baseUrl));
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Unknown network error';
    throw new Error(
      `Unable to reach ${context.baseUrl}${endpoint}. ${reason}. ` +
      'Ensure the AI Communication Network API is running or set AI_NETWORK_URL to a reachable host.'
    );
  }
  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${response.statusText}`);
  }
  return await response.json() as T;
}

function ensureTemplatesDir(): string {
  const templatesDir = path.join(process.cwd(), 'templates');
  if (!fs.existsSync(templatesDir)) {
    throw new Error(`Templates directory not found: ${templatesDir}`);
  }
  return templatesDir;
}

function scaffoldPlugin(name: string, useTypeScript: boolean): void {
  if (!name) {
    throw new Error('Plugin name is required');
  }

  const safeName = name.replace(/[^a-zA-Z0-9-_]/g, '-');
  const templatesDir = ensureTemplatesDir();
  const templateFile = useTypeScript ? 'plugin-template.ts' : 'plugin-template.js';
  const templatePath = path.join(templatesDir, templateFile);
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template file missing: ${templatePath}`);
  }

  const outputDir = path.join(process.cwd(), 'plugins');
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  const template = fs.readFileSync(templatePath, 'utf8');
  const populated = template.replace(/__PLUGIN_NAME__/g, safeName);
  const extension = useTypeScript ? 'ts' : 'js';
  const outputPath = path.join(outputDir, `${safeName}.${extension}`);
  if (fs.existsSync(outputPath)) {
    throw new Error(`Plugin already exists: ${outputPath}`);
  }

  fs.writeFileSync(outputPath, populated, 'utf8');
  console.log(`Created plugin scaffold at ${outputPath}`);
}

async function main() {
  const [, , command, ...args] = process.argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
    return;
  }

  const context: CommandContext = { baseUrl: DEFAULT_URL.endsWith('/') ? DEFAULT_URL : `${DEFAULT_URL}/` };

  try {
    switch (command) {
      case 'status': {
        const dashboard = await fetchJson<Record<string, unknown>>(context, '/observability/dashboard');
        console.log(JSON.stringify(dashboard, null, 2));
        break;
      }
      case 'health': {
        const readiness = await fetchJson<Record<string, unknown>>(context, '/health/ready');
        console.log(JSON.stringify(readiness, null, 2));
        break;
      }
      case 'plugins:list': {
        const plugins = await fetchJson<Record<string, unknown>>(context, '/api/plugins');
        console.log(JSON.stringify(plugins, null, 2));
        break;
      }
      case 'extensions:list': {
        const connectors = await fetchJson<Record<string, unknown>>(context, '/extensions');
        console.log(JSON.stringify(connectors, null, 2));
        break;
      }
      case 'generate:plugin': {
        const name = args.find(arg => !arg.startsWith('--')) ?? '';
        const useTs = args.includes('--ts') || args.includes('--typescript');
        scaffoldPlugin(name, useTs);
        break;
      }
      default:
        console.error(`Unknown command: ${command}`);
        console.log(usage);
        process.exitCode = 1;
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

void main();
