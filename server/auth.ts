import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import type { Role, UserDto } from '../shared/types.js';
import { HttpError } from './errors.js';
import { getSql, rowToUserDto } from './db.js';
import { getDbSecurityContext, verifyToken } from './security.js';

declare global {
  namespace Express {
    interface Request {
      authUser?: UserDto;
      authTokenSource?: 'cookie' | 'bearer';
    }
  }
}

export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export class LoginRateLimiter {
  private attempts = new Map<string, number[]>();
  private windowMs: number;
  private maxFailures: number;

  constructor(maxFailures = 10, windowMs = 60000) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
  }

  private prune(list: number[], now: number): number[] {
    return list.filter((t) => now - t < this.windowMs);
  }

  assertAllowed(ip: string, username: string): void {
    const key = `${ip}|${username}`;
    const now = Date.now();
    const list = this.prune(this.attempts.get(key) || [], now);
    this.attempts.set(key, list);
    if (list.length >= this.maxFailures) {
      throw new HttpError(429, '登录失败次数过多，请 1 分钟后再试');
    }
  }

  recordFailure(ip: string, username: string): void {
    const key = `${ip}|${username}`;
    const now = Date.now();
    const list = this.prune(this.attempts.get(key) || [], now);
    list.push(now);
    this.attempts.set(key, list);
    if (this.attempts.size > 5000) {
      for (const [k, v] of this.attempts) {
        if (this.prune(v, now).length === 0) this.attempts.delete(k);
      }
    }
  }

  reset(ip: string, username: string): void {
    this.attempts.delete(`${ip}|${username}`);
  }
}

export const loginRateLimiter = new LoginRateLimiter(10, 60000);

export function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  return (Array.isArray(proto) ? proto[0] : proto || '').split(',')[0].trim() === 'https';
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const parts = [
    `frp_session=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'Max-Age=86400',
    'SameSite=Lax',
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', 'frp_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
}

export function createAuthMiddleware(db: DatabaseSync): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization || '';
    let token = '';
    let source: 'cookie' | 'bearer' = 'cookie';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
      source = 'bearer';
    } else {
      token = parseCookies(req.headers.cookie).frp_session || '';
      source = 'cookie';
    }

    if (!token) {
      res.status(401).json({ error: '请先登录' });
      return;
    }
    const payload = verifyToken(token, getDbSecurityContext(db));
    if (!payload) {
      res.status(401).json({ error: '会话已过期或无效，请重新登录' });
      return;
    }
    const row = getSql<any>(db, 'SELECT * FROM users WHERE id = ?', payload.userId);
    if (!row) {
      res.status(401).json({ error: '用户不存在或已被删除' });
      return;
    }
    req.authUser = rowToUserDto(row);
    req.authTokenSource = source;

    const method = req.method.toUpperCase();
    if (source === 'cookie' && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const xr = String(req.headers['x-requested-with'] || '').toLowerCase();
      if (xr !== 'xmlhttprequest') {
        res.status(403).json({ error: '缺少防跨站请求头 X-Requested-With' });
        return;
      }
    }
    next();
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.authUser) return next(new HttpError(401, '请先登录'));
    if (!roles.includes(req.authUser.role)) {
      return next(new HttpError(403, '当前角色无权执行此操作'));
    }
    next();
  };
}

export function createRbacMiddleware(): RequestHandler {
  return (req, _res, next) => {
    const user = req.authUser;
    if (!user) return next(new HttpError(401, '请先登录'));
    const method = req.method.toUpperCase();
    const path = req.path;

    if (path.startsWith('/users')) {
      if (user.role !== 'admin') return next(new HttpError(403, '仅管理员可管理用户'));
      return next();
    }
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    if (path === '/auth/logout' || path === '/auth/password') return next();
    if (user.role === 'viewer') {
      return next(new HttpError(403, '只读角色（viewer）仅可查看数据'));
    }
    if (method === 'PUT' && (path === '/settings' || path === '/settings/')) {
      if (user.role !== 'admin') return next(new HttpError(403, '仅管理员可修改系统设置'));
    }
    next();
  };
}
