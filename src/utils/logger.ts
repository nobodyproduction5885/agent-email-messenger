import fs from 'fs';
import path from 'path';
import winston from 'winston';
import { getRequestContext } from './requestContext';

const contextFormat = winston.format((info) => {
  const context = getRequestContext();
  if (context) {
    info.requestId = context.requestId;
    if (context.traceId) {
      info.traceId = context.traceId;
    }
    if (context.spanId) {
      info.spanId = context.spanId;
    }
    if (context.source) {
      info.source = context.source;
    }
  }
  return info;
});

const logFormat = winston.format.combine(
  contextFormat(),
  winston.format.timestamp(),
  winston.format.errors({ stack: true }),
  winston.format.json()
);

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: logFormat,
  defaultMeta: { service: 'ai-communication-network' },
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        contextFormat(),
        winston.format.colorize(),
        winston.format.simple()
      )
    }),
    new winston.transports.File({
      filename: 'logs/error.log',
      level: 'error'
    }),
    new winston.transports.File({
      filename: 'logs/combined.log'
    })
  ]
});

const logsDir = path.join(process.cwd(), 'logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}
