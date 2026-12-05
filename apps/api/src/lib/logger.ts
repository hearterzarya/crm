import pino from 'pino';
import { config } from '../config.js';

/** Structured logs. Redaction is a safety net; callers must not log customer records or secrets in the first place. */
export const loggerOptions: pino.LoggerOptions = {
  level: config.APP_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  base: { service: 'everthere-api', env: config.APP_ENV },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.token',
      '*.secret',
      '*.secretEnc',
      '*.phone',
      '*.email',
    ],
    censor: '[redacted]',
  },
};

export const logger = pino(loggerOptions);
