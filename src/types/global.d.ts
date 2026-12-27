declare module 'express' {
  import type { IncomingMessage, ServerResponse } from 'http';

  export interface Request extends IncomingMessage {
    params: Record<string, string>;
    query: Record<string, unknown>;
    body: unknown;
    path: string;
    method: string;
    ip: string;
    get(header: string): string | undefined;
  }

  export type RequestHandler = (req: Request, res: Response, next: NextFunction) => unknown;

  export interface Response extends ServerResponse {
    json(body: unknown): Response;
    status(code: number): Response;
    send(body: unknown): Response;
  }

  export type NextFunction = (err?: unknown) => void;

  export interface Router {
    use(handler: RequestHandler | Router): Router;
    use(path: string, handler: RequestHandler | Router): Router;
    get(path: string, handler: RequestHandler): Router;
    post(path: string, handler: RequestHandler): Router;
    put(path: string, handler: RequestHandler): Router;
  }

  export interface Application extends Router {
    listen(port: number, callback?: () => void): unknown;
  }

  export interface JsonOptions {
    limit?: string;
  }

  export interface UrlEncodedOptions {
    extended?: boolean;
  }

  interface ExpressNamespace {
    Router(): Router;
    json(options?: JsonOptions): RequestHandler;
    urlencoded(options?: UrlEncodedOptions): RequestHandler;
  }

  function express(): Application;
  namespace express {
    function Router(): Router;
    function json(options?: JsonOptions): RequestHandler;
    function urlencoded(options?: UrlEncodedOptions): RequestHandler;
  }

  export default express;
}

declare module 'uuid' {
  export function v4(): string;
}

declare module 'jsonwebtoken' {
  export function sign(payload: unknown, secret: string, options?: unknown): string;
  export function verify(token: string, secret: string): unknown;
}
