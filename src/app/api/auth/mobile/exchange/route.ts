import { exchangeNativeCodeForTokens } from '@/lib/auth/google-oauth';
import { mobileErrorResponse, mobileSessionResponse, readMobileExchangeCode } from '@/lib/auth/mobile';
import { SESSION_EXPIRATION_SECONDS } from '@/lib/auth/session';
import { MobileSessionDataSchema } from '@/lib/auth/types';
import { getSessionEnv } from '@/lib/env';

export async function POST(request: Request) {
  try {
    const code = await readMobileExchangeCode(request);
    getSessionEnv();
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new Error('Chưa cấu hình Google trên server.');
    }
    const { tokens, user } = await exchangeNativeCodeForTokens(code, clientId, clientSecret);
    const createdAt = Date.now();
    const session = MobileSessionDataSchema.parse({
      kind: 'mobile',
      user,
      tokens,
      createdAt,
      expiresAt: createdAt + SESSION_EXPIRATION_SECONDS * 1000,
      emailVerified: true,
    });
    return await mobileSessionResponse(session);
  } catch (error) {
    return mobileErrorResponse(error);
  }
}
