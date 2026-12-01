import { NextResponse } from 'next/server';
import { getAdminModelConfig, PROVIDER_CATALOG_TIMEOUT_MS } from '@/lib/ai/admin-config';
import { formatModelOption, type AIModelOption } from '@/lib/ai/models';
import { isAdminSession } from '@/lib/auth/admin';
import { AuthError, getServerSession } from '@/lib/auth/server-session';
import { getServerEnv } from '@/lib/env';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

type AdminAuthResolution =
  | { status: 'authorized' }
  | { status: 'forbidden' }
  | { status: 'error' };

async function resolveAdminSession(request: Request): Promise<AdminAuthResolution> {
  try {
    const session = await getServerSession(request);
    return isAdminSession(session) ? { status: 'authorized' } : { status: 'forbidden' };
  } catch (error) {
    if (error instanceof AuthError) {
      return { status: 'forbidden' };
    }
    return { status: 'error' };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function GET(request: Request) {
  const auth = await resolveAdminSession(request);
  if (auth.status === 'forbidden') {
    return NextResponse.json(
      { error: 'Bạn không có quyền truy cập danh sách model quản trị.', isAdmin: false },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }
  if (auth.status === 'error') {
    return NextResponse.json(
      { error: 'Không thể xác thực phiên quản trị do lỗi cấu hình máy chủ.' },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const env = getServerEnv();
    const endpoint = `${env.AI_BASE_URL}/models`;
    const timeoutSignal = AbortSignal.timeout(PROVIDER_CATALOG_TIMEOUT_MS);
    const fetchSignal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

    const response = await fetch(endpoint, {
      headers: {
        Authorization: `Bearer ${env.AI_API_KEY}`,
        'HTTP-Referer': env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000',
        'X-Title': 'Calendai',
      },
      cache: 'no-store',
      signal: fetchSignal,
    });

    if (!response.ok) {
      throw new Error(`AI models API returned status ${response.status}`);
    }

    const json: unknown = await response.json();
    const rawItems: unknown[] =
      isPlainRecord(json) && Array.isArray(json.data) ? json.data : [];

    const defaultModelId = getAdminModelConfig().primaryModel.trim();
    const seenIds = new Set<string>();
    const models: AIModelOption[] = [];

    for (const item of rawItems) {
      if (!isPlainRecord(item) || typeof item.id !== 'string') continue;
      const id = item.id.trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);

      const pricing = isPlainRecord(item.pricing) ? item.pricing : undefined;
      const isFree = Boolean(
        id.endsWith(':free') ||
          (pricing?.prompt === '0' && pricing?.completion === '0')
      );
      const supportsTools =
        Array.isArray(item.supported_parameters) && item.supported_parameters.includes('tools');
      const rawName = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
      const rawDescription =
        typeof item.description === 'string' && item.description.trim()
          ? item.description.trim()
          : undefined;
      const contextLength =
        typeof item.context_length === 'number' && Number.isFinite(item.context_length)
          ? item.context_length
          : undefined;

      const formatted = formatModelOption(id, rawName, rawDescription);

      let badge: string | undefined;
      if (id === defaultModelId) {
        badge = 'Mặc định';
      } else if (isFree) {
        badge = 'Free';
      }

      models.push({
        ...formatted,
        badge,
        isFree,
        supportsTools,
        contextLength,
      });
    }

    if (models.length === 0) {
      throw new Error('Empty model list from AI provider');
    }

    // Sort: configured default model first, then models with tools, then alphabetically
    models.sort((a, b) => {
      if (a.id === defaultModelId) return -1;
      if (b.id === defaultModelId) return 1;
      if (a.supportsTools && !b.supportsTools) return -1;
      if (!a.supportsTools && b.supportsTools) return 1;
      return a.name.localeCompare(b.name);
    });

    return NextResponse.json(
      {
        success: true,
        defaultModel: defaultModelId,
        total: models.length,
        models,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch {
    let defaultModelId = (process.env.AI_MODEL || process.env.OPENROUTER_MODEL || '').trim();
    try {
      defaultModelId = getAdminModelConfig().primaryModel.trim();
    } catch {
      // Fall back to raw env when server env validation fails
    }

    if (!defaultModelId) {
      return NextResponse.json(
        {
          success: false,
          defaultModel: '',
          total: 0,
          models: [],
          error: 'Không thể tải danh sách model từ nhà cung cấp AI.',
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const fallbackModel: AIModelOption = {
      ...formatModelOption(defaultModelId),
      badge: 'Mặc định',
    };

    return NextResponse.json(
      {
        success: false,
        defaultModel: defaultModelId,
        total: 1,
        models: [fallbackModel],
        error: 'Không thể tải danh sách model từ nhà cung cấp AI. Đang hiển thị model mặc định hiện tại.',
      },
      { headers: NO_STORE_HEADERS }
    );
  }
}
