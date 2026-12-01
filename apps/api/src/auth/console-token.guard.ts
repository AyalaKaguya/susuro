import { createHash, timingSafeEqual } from 'node:crypto';
import {
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';

interface RequestLike {
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function isConsoleAuthRequired(): boolean {
  return Boolean(process.env.CONSOLE_ADMIN_TOKEN?.trim());
}

export function verifyConsoleToken(candidate: string | undefined): boolean {
  const expected = process.env.CONSOLE_ADMIN_TOKEN?.trim();
  if (!expected) return true;
  if (!candidate) return false;
  return timingSafeEqual(sha256(candidate.trim()), sha256(expected));
}

@Injectable()
export class ConsoleTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (!isConsoleAuthRequired()) return true;

    const req = context.switchToHttp().getRequest<RequestLike>();
    const authHeader = req.headers.authorization;
    const rawBearer = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    let candidate: string | undefined;

    if (typeof rawBearer === 'string' && rawBearer.toLowerCase().startsWith('bearer ')) {
      candidate = rawBearer.slice(7).trim();
    } else if (req.query?.token) {
      const q = req.query.token;
      candidate = Array.isArray(q) ? q[0] : q;
    }

    if (!verifyConsoleToken(candidate)) {
      throw new UnauthorizedException({
        error: 'unauthorized',
        message: 'Valid CONSOLE_ADMIN_TOKEN is required',
        authRequired: true,
      });
    }
    return true;
  }
}
