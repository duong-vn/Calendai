import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEVELOPMENT_SESSION_KEY,
  getServerEnv,
  getSessionEnv,
  getWebOAuthEnv,
  isGoogleConfigured,
} from '../env';

describe('Environment Config', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('fails when AI_API_KEY is missing', () => {
    delete process.env.AI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    expect(() => getServerEnv()).toThrow('AI_API_KEY không được để trống');
  });

  it('fails when AI_MODEL is missing and no OPENROUTER_MODEL provided', () => {
    process.env.AI_API_KEY = 'test-key';
    delete process.env.AI_MODEL;
    delete process.env.OPENROUTER_MODEL;
    expect(() => getServerEnv()).toThrow('AI_MODEL không được để trống');
  });

  it('parses valid environment variables with default values', () => {
    process.env.AI_API_KEY = 'test-key';
    process.env.AI_MODEL = 'custom-configured-model';
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MODEL;
    delete process.env.AI_BASE_URL;
    delete process.env.OPENROUTER_BASE_URL;

    const env = getServerEnv();

    expect(env.AI_API_KEY).toBe('test-key');
    expect(env.AI_MODEL).toBe('custom-configured-model');
    expect(env.AI_FALLBACK_MODEL).toBeUndefined();
    expect(env.AI_BASE_URL).toBe('https://api.openai.com/v1');
    expect(env.NEXT_PUBLIC_APP_URL).toBe('http://localhost:3000');
  });

  it.each(['/', '///'])('removes trailing slashes (%s) from server base URLs', (suffix) => {
    process.env.AI_API_KEY = 'test-key';
    process.env.AI_MODEL = 'test-model';
    process.env.AI_BASE_URL = `https://ai.example.test/api/v1${suffix}`;
    process.env.NEXT_PUBLIC_APP_URL = `https://app.example.test${suffix}`;

    expect(getServerEnv()).toMatchObject({
      AI_BASE_URL: 'https://ai.example.test/api/v1',
      NEXT_PUBLIC_APP_URL: 'https://app.example.test',
    });
  });

  it('parses optional AI_FALLBACK_MODEL and ADMIN_EMAILS', () => {
    process.env.AI_API_KEY = 'test-key';
    process.env.AI_MODEL = 'primary-model';
    process.env.AI_FALLBACK_MODEL = '  fallback-model  ';
    process.env.ADMIN_EMAILS = 'admin@example.com, second@example.com';

    const env = getServerEnv();
    expect(env.AI_FALLBACK_MODEL).toBe('fallback-model');
    expect(env.ADMIN_EMAILS).toBe('admin@example.com, second@example.com');
  });

  it('supports legacy OPENROUTER_API_KEY seamlessly', () => {
    delete process.env.AI_API_KEY;
    process.env.OPENROUTER_API_KEY = 'legacy-key';
    process.env.OPENROUTER_MODEL = 'test-model';

    const env = getServerEnv();
    expect(env.AI_API_KEY).toBe('legacy-key');
    expect(env.AI_MODEL).toBe('test-model');
  });

  it('correctly determines whether Google OAuth is configured', () => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    expect(isGoogleConfigured()).toBe(false);

    process.env.GOOGLE_CLIENT_ID = 'id-123';
    expect(isGoogleConfigured()).toBe(false);

    process.env.GOOGLE_CLIENT_SECRET = 'sec-123';
    expect(isGoogleConfigured()).toBe(true);
  });

  it('validates session-only config via getSessionEnv without requiring AI env vars', () => {
    delete process.env.AI_API_KEY;
    delete process.env.AI_MODEL;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MODEL;
    process.env.SESSION_SECRET = 'test_session_secret_key_minimum_32_characters_long_12345';

    expect(getSessionEnv()).toEqual({
      SESSION_SECRET: 'test_session_secret_key_minimum_32_characters_long_12345',
    });

    process.env.SESSION_SECRET = 'too-short';
    expect(() => getSessionEnv()).toThrow('SESSION_SECRET phải có tối thiểu 32 ký tự');

    process.env = { ...process.env, NODE_ENV: 'production', SESSION_SECRET: DEVELOPMENT_SESSION_KEY };
    expect(() => getSessionEnv()).toThrow('SESSION_SECRET production phải là khóa ngẫu nhiên an toàn');

    delete process.env.SESSION_SECRET;
    expect(() => getSessionEnv()).toThrow('SESSION_SECRET production phải là khóa ngẫu nhiên an toàn');

    process.env.SESSION_SECRET = 'a'.repeat(40);
    expect(() => getSessionEnv()).toThrow('SESSION_SECRET production phải là khóa ngẫu nhiên an toàn');

    process.env.SESSION_SECRET = 'prod-change_me-key-1234567890-abcdefghijklmnop';
    expect(() => getSessionEnv()).toThrow('SESSION_SECRET production phải là khóa ngẫu nhiên an toàn');

    process.env.SESSION_SECRET = 'prod-x8K2mQ9vL4pR7wZ1nB6cT3yH5jF0dS';
    expect(getSessionEnv()).toEqual({
      SESSION_SECRET: 'prod-x8K2mQ9vL4pR7wZ1nB6cT3yH5jF0dS',
    });
  });

  it('validates Web OAuth config via getWebOAuthEnv without requiring AI env vars and fails closed on invalid production SESSION_SECRET', () => {
    delete process.env.AI_API_KEY;
    delete process.env.AI_MODEL;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MODEL;
    process.env.AI_BASE_URL = 'not-a-valid-url';
    process.env.GOOGLE_CLIENT_ID = 'web-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'web-client-secret';
    process.env.NEXT_PUBLIC_APP_URL = 'https://calendai.tduong.online';
    process.env.SESSION_SECRET = 'prod-x8K2mQ9vL4pR7wZ1nB6cT3yH5jF0dS';

    expect(getWebOAuthEnv()).toEqual({
      GOOGLE_CLIENT_ID: 'web-client-id',
      GOOGLE_CLIENT_SECRET: 'web-client-secret',
      NEXT_PUBLIC_APP_URL: 'https://calendai.tduong.online',
      SESSION_SECRET: 'prod-x8K2mQ9vL4pR7wZ1nB6cT3yH5jF0dS',
    });

    delete process.env.NEXT_PUBLIC_APP_URL;
    expect(getWebOAuthEnv().NEXT_PUBLIC_APP_URL).toBe('http://localhost:3000');

    process.env.NEXT_PUBLIC_APP_URL = 'not-a-url';
    expect(() => getWebOAuthEnv()).toThrow('Cấu hình OAuth Google không hợp lệ');

    process.env.NEXT_PUBLIC_APP_URL = 'https://calendai.tduong.online';
    delete process.env.GOOGLE_CLIENT_SECRET;
    expect(() => getWebOAuthEnv()).toThrow('GOOGLE_CLIENT_SECRET không được để trống');

    process.env.GOOGLE_CLIENT_SECRET = 'web-client-secret';
    process.env = { ...process.env, NODE_ENV: 'production', SESSION_SECRET: DEVELOPMENT_SESSION_KEY };
    expect(() => getWebOAuthEnv()).toThrow('SESSION_SECRET production phải là khóa ngẫu nhiên an toàn');
  });
});
