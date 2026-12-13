import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Attempt to load .env from current directory or root workspace
try {
  if (fs.existsSync('.env')) {
    process.loadEnvFile('.env');
  } else if (fs.existsSync(path.resolve(process.cwd(), '../../.env'))) {
    process.loadEnvFile(path.resolve(process.cwd(), '../../.env'));
  }
} catch {
  // Silent fallback if .env does not exist or process.loadEnvFile is unhandled
}

export const PORT: number = Number(process.env.PORT) || 3400;
export const HOST: string = process.env.HOST || '127.0.0.1';
export const DB_PATH: string = process.env.DB_PATH || path.resolve(process.cwd(), 'data/tradeos.db');

import type { ExchangeFeed } from '@tradeos/shared';

export const EXCHANGE_FEED: ExchangeFeed =
  process.env.EXCHANGE_FEED?.trim().toLowerCase() === 'bybit' ? 'bybit' : 'binance';

export const BINANCE_DEMO_API_KEY: string = process.env.BINANCE_DEMO_API_KEY || '';
export const BINANCE_DEMO_API_SECRET: string = process.env.BINANCE_DEMO_API_SECRET || '';
export const BYBIT_TESTNET_API_KEY: string = process.env.BYBIT_TESTNET_API_KEY || '';
export const BYBIT_TESTNET_API_SECRET: string = process.env.BYBIT_TESTNET_API_SECRET || '';
export const BYBIT_LIVE_API_KEY: string = process.env.BYBIT_LIVE_API_KEY || '';
export const BYBIT_LIVE_API_SECRET: string = process.env.BYBIT_LIVE_API_SECRET || '';
export const BYBIT_RECV_WINDOW: string = process.env.BYBIT_RECV_WINDOW || '5000';
export const GEMINI_API_KEY: string = process.env.GEMINI_API_KEY || '';
export const WEBHOOK_SECRET: string = process.env.WEBHOOK_SECRET || '';
export const CRYPTOPANIC_API_KEY: string = process.env.CRYPTOPANIC_API_KEY || '';
export const TELEGRAM_BOT_TOKEN: string = process.env.TELEGRAM_BOT_TOKEN || '';
export const TELEGRAM_CHAT_ID: string = process.env.TELEGRAM_CHAT_ID || '';

export function getWebhookSecret(): string {
  return (process.env.WEBHOOK_SECRET || '').trim();
}

export function getOperatorAccessPin(): string {
  return (process.env.OPERATOR_ACCESS_PIN || '').trim();
}

// 256-bit cryptographic session token persisted across daemon auto-restarts
function getOrGenerateSessionToken(): string {
  if (process.env.TEST_SESSION_TOKEN) return process.env.TEST_SESSION_TOKEN;
  const tokenFile =
    DB_PATH && DB_PATH !== ':memory:'
      ? path.join(path.dirname(path.resolve(DB_PATH)), 'session_token.secret')
      : path.resolve('data/session_token.secret');
  try {
    if (fs.existsSync(tokenFile)) {
      const stored = fs.readFileSync(tokenFile, 'utf-8').trim();
      if (stored.length === 64) return stored;
    }
  } catch {}
  const newToken = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, newToken, 'utf-8');
  } catch {}
  return newToken;
}

export const SESSION_TOKEN: string = getOrGenerateSessionToken();

export const ALLOWED_HOSTS = new Set<string>([
  '127.0.0.1:3400',
  'localhost:3400',
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`
]);

export const ALLOWED_ORIGINS = new Set<string>([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  'http://localhost:5173',
  'http://127.0.0.1:5173'
]);

/**
 * Sanitizes sensitive credentials and tokens from logging objects.
 */
export function redactSecrets(obj: unknown): unknown {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map(item => redactSecrets(item));
  }
  const clone: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
  for (const key of Object.keys(clone)) {
    if (/key|secret|token|password|auth|authorization|pin/i.test(key) && typeof clone[key] === 'string') {
      clone[key] = '***REDACTED***';
    } else if (typeof clone[key] === 'object' && clone[key] !== null) {
      clone[key] = redactSecrets(clone[key]);
    }
  }
  return clone;
}
