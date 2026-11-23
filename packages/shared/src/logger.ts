import { pino, type Logger } from 'pino';

export type { Logger };

export interface LoggerOptions {
  service: string;
  nodeId: string;
  level: string;
}

/**
 * Logs JSON estructurados: `{level, ts, service, nodeId, traceId?, requestId?, msg, ...ctx}`.
 * Los headers con secretos se eliminan (nunca se registran tokens ni Authorization).
 */
export function createLogger(opts: LoggerOptions): Logger {
  return pino({
    level: opts.level,
    base: { service: opts.service, nodeId: opts.nodeId },
    messageKey: 'msg',
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-chaos-token"]',
        'req.headers["x-admin-token"]',
        'headers.authorization',
        'headers["x-chaos-token"]',
        'headers["x-admin-token"]',
      ],
      remove: true,
    },
  });
}
