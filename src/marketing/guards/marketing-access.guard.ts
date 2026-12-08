import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

/**
 * Allows Admin/Management users always, and allows Marketing staff
 * (role: 'marketing' or legacy 'digital_marketing') ONLY when assigned
 * to the 'Marketing and Lead Tracking' department.
 */
@Injectable()
export class MarketingLeadTrackingAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest();
    if (!user) {
      throw new ForbiddenException('Access denied');
    }

    const role = String(user.role || '').toLowerCase().trim();
    if (['admin', 'management', 'super_admin', 'superadmin'].includes(role)) {
      return true;
    }

    if (role === 'marketing' || role === 'digital_marketing') {
      const dept = String(user.department || '').toLowerCase().trim();
      if (dept === 'marketing and lead tracking') {
        return true;
      }
    }

    throw new ForbiddenException(
      'Lead Tracking access requires the Marketing and Lead Tracking department',
    );
  }
}
