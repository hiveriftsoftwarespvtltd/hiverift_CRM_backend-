import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

/**
 * Enforces role-based and department-level access for the Traffic & Attribution module.
 * - Admin / Management / Super Admin: Full company-wide access
 * - Sales Head (isDepartmentHead / Manager): Team-level attribution & sales funnel
 * - Sales Employee: Assigned / created leads only (enforced in service queries + lead checks)
 * - Marketing / Digital Marketing (in 'Marketing and Lead Tracking' or analytics):
 *   Allowed non-PII analytics, UTM Builder/Registry, Campaigns & ROI — PII strictly masked in services.
 * - HR / Development / Client: Forbidden
 */
@Injectable()
export class AttributionAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const user = req?.user;
    if (!user) {
      throw new ForbiddenException('Authentication required');
    }

    const role = String(user.role || '').toLowerCase().trim();
    if (['admin', 'management', 'super_admin', 'superadmin', 'sales', 'sub_admin'].includes(role)) {
      return true;
    }

    if (['marketing', 'digital_marketing'].includes(role)) {
      const dept = String(user.department || '').toLowerCase().trim();
      const allowedDepts = ['marketing and lead tracking', 'marketing', 'digital marketing'];
      if (allowedDepts.includes(dept) || Boolean(user.isDepartmentHead)) {
        return true;
      }
      throw new ForbiddenException(
        'Traffic & Attribution requires Marketing department authorization',
      );
    }

    throw new ForbiddenException(
      'You do not have permission to access Traffic & Attribution',
    );
  }
}

export interface AttributionUserScope {
  userId: string;
  role: string;
  isAdmin: boolean;
  isSalesHead: boolean;
  isSalesRep: boolean;
  isMarketing: boolean;
  maskPii: boolean;
}

export function resolveAttributionScope(user: any): AttributionUserScope {
  const userId = String(user?._id || user?.id || user?.sub || '');
  const role = String(user?.role || '').toLowerCase().trim();
  const designation = String(user?.designation || '').toLowerCase().trim();
  const isAdmin = ['admin', 'management', 'super_admin', 'superadmin'].includes(role);
  const isSalesHead =
    !isAdmin &&
    role === 'sales' &&
    (Boolean(user?.isDepartmentHead) ||
      ['manager', 'head', 'director', 'lead'].some((kw) => designation.includes(kw)));
  const isSalesRep = !isAdmin && !isSalesHead && ['sales', 'sub_admin'].includes(role);
  const isMarketing = !isAdmin && ['marketing', 'digital_marketing'].includes(role);

  return {
    userId,
    role,
    isAdmin,
    isSalesHead,
    isSalesRep,
    isMarketing,
    // Strictly prevent PII disclosure to marketing roles (matches HiveRift Zero-PII rule)
    maskPii: isMarketing,
  };
}
