import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SCOPES_KEY } from '../decorators/scopes.decorator';
import type { AuthenticatedUser } from '../decorators/current-user.decorator';

// Route-level (not global), mirroring RolesGuard. Scopes only apply to API-key callers --
// a JWT/user-session caller is governed by role instead (RolesGuard), never both at once.
@Injectable()
export class ScopesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredScopes = this.reflector.getAllAndOverride<string[]>(
      SCOPES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!requiredScopes || requiredScopes.length === 0) return true;

    const user = context.switchToHttp().getRequest().user as
      AuthenticatedUser | undefined;
    if (!user?.apiKeyId) return true; // not an API-key caller -- scopes don't apply

    const grantedScopes = user.scopes ?? [];
    if (!requiredScopes.every((scope) => grantedScopes.includes(scope))) {
      throw new ForbiddenException('API key is missing a required scope');
    }
    return true;
  }
}
