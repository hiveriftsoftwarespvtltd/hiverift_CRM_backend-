import { Injectable, NestInterceptor, ExecutionContext, CallHandler } from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { CrmActivityService } from '../services/crm-activity.service';

const SENSITIVE_KEYS = new Set([
  'password',
  'newpassword',
  'oldpassword',
  'currentpassword',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'apikey',
  'avatar',
  'file',
  'base64',
]);

// Modules that already have rich domain-specific hooks (avoid double-logging)
const DOMAIN_HOOKED_PREFIXES = [
  '/api/v1/auth',
  '/api/v1/telegram-intel',
  '/api/v1/leads',
  '/api/v1/deals',
  '/api/v1/calling',
  '/api/v1/quotations',
  '/api/v1/invoices',
  '/api/v1/payments',
  '/api/v1/monitoring',
];

function sanitizeBody(body: any): Record<string, any> | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const out: Record<string, any> = {};
  let count = 0;
  for (const [k, v] of Object.entries(body)) {
    if (count >= 6) break;
    if (SENSITIVE_KEYS.has(k.toLowerCase())) continue;
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string') {
      if (v.startsWith('data:') && v.length > 80) continue;
      out[k] = v.length > 120 ? v.slice(0, 120) + '...' : v;
      count++;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
      count++;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

@Injectable()
export class GlobalActivityInterceptor implements NestInterceptor {
  constructor(private readonly crmActivity: CrmActivityService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'http') return next.handle();

    const req = context.switchToHttp().getRequest();
    const method = String(req?.method || '').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      return next.handle();
    }

    const url = String(req?.originalUrl || req?.url || '').split('?')[0];
    if (DOMAIN_HOOKED_PREFIXES.some((p) => url.startsWith(p))) {
      return next.handle();
    }

    return next.handle().pipe(
      tap(() => {
        const user = req?.user;
        if (!user) return; // Only track authenticated CRM employee actions

        const segments = url.replace(/^\/api\/v1\//, '').split('/').filter(Boolean);
        const moduleName = segments[0] || 'crm';
        const entityId = req?.params?.id || (segments[1] && /^[0-9a-fA-F]{24}$/.test(segments[1]) ? segments[1] : undefined);
        const summary = sanitizeBody(req?.body);

        void this.crmActivity.recordEvent({
          userId: user._id || user.id,
          userName: user.name || user.email || 'Employee',
          role: user.role || 'employee',
          eventType: 'employee_action',
          module: moduleName,
          entityType: moduleName,
          entityId,
          newValue: summary,
          route: url,
          ipAddress: req?.ip,
          actionLabel: `${method} ${url.replace(/^\/api\/v1/, '')}`,
        });
      }),
    );
  }
}
