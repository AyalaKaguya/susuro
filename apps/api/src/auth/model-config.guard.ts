import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  UnsupportedMediaTypeException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { isConsoleAuthRequired, verifyConsoleToken } from './console-token.guard.js';

const LOOPBACK = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/iu;
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/iu;

function isLocalRequest(request: Request): boolean {
  const forwardedHost = request.get('x-forwarded-host');
  return LOOPBACK.test(request.socket.remoteAddress ?? '')
    && LOCAL_HOST.test(request.get('host') ?? '')
    && (!forwardedHost || LOCAL_HOST.test(forwardedHost));
}

function isAllowedOrigin(origin: string, useAdminToken: boolean): boolean {
  return origin === 'http://127.0.0.1:3000'
    || origin === 'http://localhost:3000'
    || origin === 'http://[::1]:3000'
    || (useAdminToken && origin === process.env.CONSOLE_CORS_ORIGIN?.trim());
}

@Injectable()
export class ModelConfigGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    http.getResponse<Response>().setHeader('Cache-Control', 'no-store');
    const useAdminToken = isConsoleAuthRequired();
    const local = isLocalRequest(request);
    const origin = request.get('origin');
    const forwardedHost = request.get('x-forwarded-host');
    const host = forwardedHost || request.get('host');
    const sameHost = origin === `http://${host}` || origin === `https://${host}`;
    if (origin && !sameHost && !isAllowedOrigin(origin, useAdminToken)) {
      throw new ForbiddenException('当前页面来源无权管理模型配置');
    }
    if (useAdminToken) {
      const bearer = /^Bearer (.+)$/iu.exec(request.get('authorization') ?? '')?.[1];
      if (!verifyConsoleToken(bearer)) {
        throw new UnauthorizedException({ error: 'unauthorized', authRequired: true });
      }
    } else if (!local) {
      throw new ForbiddenException('从非本机管理模型配置需要控制台管理员令牌');
    }

    const bodyRequired = request.method === 'PUT' || /\/models\/preview\/?$/iu.test(request.path);
    if (bodyRequired && request.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      throw new UnsupportedMediaTypeException('模型配置更新需要 JSON 请求');
    }
    return true;
  }
}

export function requireProtectedCredentialTransport(request: Request): void {
  if (!isLocalRequest(request) && !request.secure) {
    throw new ForbiddenException('提交凭据需要本机连接或 HTTPS');
  }
}
