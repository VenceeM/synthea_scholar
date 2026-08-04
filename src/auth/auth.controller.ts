import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { AuthService } from './auth.service';
import type { SanitizedUser, TokenPair } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { LogoutDto } from './dto/logout.dto';
import { CreateMemberDto } from './dto/create-member.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UpdateOrgListsDto } from './dto/update-org-lists.dto';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { LocalAuthGuard } from './guards/local-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { ScopesGuard } from './guards/scopes.guard';
import { Public } from './decorators/public.decorator';
import { Roles } from './decorators/roles.decorator';
import { Scopes } from './decorators/scopes.decorator';
import { CurrentUser } from './decorators/current-user.decorator';
import type { AuthenticatedUser } from './decorators/current-user.decorator';

const REFRESH_TOKEN_COOKIE = 'refreshToken';
const REFRESH_TOKEN_COOKIE_PATH = '/auth';
const REFRESH_TOKEN_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // must match AuthService's REFRESH_TOKEN_TTL_SECONDS

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @ApiOperation({
    summary: 'Log in with email + password, returns access/refresh tokens',
  })
  @UseGuards(LocalAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('login')
  async login(
    @CurrentUser() user: SanitizedUser,
    @Body() _dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const tokens = await this.authService.login(user);
    this.setRefreshCookie(res, tokens.refreshToken);
    return tokens;
  }

  @Public()
  @ApiOperation({
    summary: 'Exchange a refresh token for a new access/refresh token pair',
  })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  async refresh(
    @Body() dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken = dto.refreshToken ?? this.readRefreshCookie(req);
    if (!refreshToken)
      throw new UnauthorizedException('No refresh token provided');

    const tokens = await this.authService.refresh(refreshToken);
    this.setRefreshCookie(res, tokens.refreshToken);
    return tokens;
  }

  @ApiBearerAuth('jwt')
  @ApiSecurity('api-key')
  @ApiOperation({
    summary: 'Log out, revoking the given (or cookie-carried) refresh token',
  })
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: LogoutDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken = dto.refreshToken ?? this.readRefreshCookie(req);
    if (refreshToken) {
      await this.authService.logout(user.userId, refreshToken);
    }
    res.clearCookie(REFRESH_TOKEN_COOKIE, { path: REFRESH_TOKEN_COOKIE_PATH });
  }

  @ApiBearerAuth('jwt')
  @ApiSecurity('api-key')
  @ApiOperation({ summary: "Get the current user/API-key caller's profile" })
  @Get('me')
  async me(@CurrentUser() user: AuthenticatedUser) {
    const profile = await this.authService.getProfile(user.userId);
    if (!profile) throw new UnauthorizedException();
    return profile;
  }

  @ApiBearerAuth('jwt')
  @ApiSecurity('api-key')
  @ApiOperation({ summary: "Change the current user's password" })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('change-password')
  async changePassword(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ChangePasswordDto,
  ) {
    await this.authService.changePassword(
      user.userId,
      dto.currentPassword,
      dto.newPassword,
    );
  }

  // Self-service -- any authenticated role can set their own department/team, since
  // Reports' filters need this even for the owner (who is typically the only user that
  // can run audits in the first place).
  @ApiBearerAuth('jwt')
  @ApiSecurity('api-key')
  @ApiOperation({ summary: "Update the current user's own department/team" })
  @Patch('me')
  async updateMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.authService.updateProfile(
      user.userId,
      user.organizationId,
      dto,
    );
  }

  // Self-service, any role -- marks the first-login product tour as seen so it doesn't
  // reappear. Called once, client-side, when the tour finishes or is dismissed.
  @ApiBearerAuth('jwt')
  @ApiSecurity('api-key')
  @ApiOperation({ summary: 'Mark the first-login product tour as completed' })
  @Post('me/onboarding-complete')
  async completeOnboarding(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.completeOnboarding(user.userId);
  }

  // Readable by any authenticated org member -- everyone needs this to populate their own
  // profile dropdown, not just owners. See PATCH below for who can change it.
  @ApiBearerAuth('jwt')
  @ApiSecurity('api-key')
  @ApiOperation({ summary: "List the org's curated department/team names" })
  @Get('organization/departments-teams')
  async getDepartmentsTeams(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getDepartmentsTeams(user.organizationId);
  }

  // @Roles('owner') is a first-pass filter to keep members out entirely; the stricter
  // primary-owner-only check happens inside the service (same layering as demoteMember).
  //
  // Every route below also carries ScopesGuard + @Scopes(...) using a scope string that is
  // deliberately absent from API_KEY_SCOPES (api-key-scopes.ts). RolesGuard alone is not
  // enough here: it unconditionally returns true for any API-key caller (see its comment --
  // API-key callers are meant to be governed by scope instead of role), so without ScopesGuard
  // attached, ANY valid API key -- regardless of the scopes it was actually issued with --
  // could call these routes and self-escalate (create a member, promote it to owner, log in
  // as it, or mint itself a brand-new full-scope API key). Member/API-key administration is
  // meant to be an owner-JWT-only action, never delegable to a key; since the referenced scope
  // can never be granted to any key (CreateApiKeyDto validates against the same allow-list),
  // ScopesGuard's check always fails for an API-key caller and always no-ops for a JWT caller.
  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: "Replace the org's department/team lists (primary owner only)",
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('organization:admin')
  @Patch('organization/departments-teams')
  async updateDepartmentsTeams(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateOrgListsDto,
  ) {
    return this.authService.updateDepartmentsTeams(
      user.organizationId,
      user.userId,
      dto,
    );
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: 'Create a member account (owner only), emailing a temp password',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('members:admin')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('members')
  async createMember(
    @Body() dto: CreateMemberDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.createMember(dto.email, user.organizationId, {
      department: dto.department,
      team: dto.team,
    });
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'List org members (owner only)' })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('members:admin')
  @Get('members')
  async listMembers(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.listMembers(user.organizationId);
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'Hard-delete a member account (owner only)' })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('members:admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('members/:id')
  async deleteMember(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.authService.deleteMember(id, user.organizationId);
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'Promote a member to owner (owner only)' })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('members:admin')
  @Patch('members/:id/promote')
  async promoteMember(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.promoteMember(id, user.organizationId);
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: 'Demote an owner to member (owner only, not the primary owner)',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('members:admin')
  @Patch('members/:id/demote')
  async demoteMember(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.demoteMember(id, user.organizationId, user.userId);
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: 'Soft-disable a member login (owner only, not the primary owner)',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('members:admin')
  @Patch('members/:id/deactivate')
  async deactivateMember(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.deactivateMember(id, user.organizationId);
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: 'Re-enable a deactivated member login (owner only)',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('members:admin')
  @Patch('members/:id/reactivate')
  async reactivateMember(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.reactivateMember(id, user.organizationId);
  }

  // Org-owned API keys for programmatic/automation callers (e.g. an external client's own
  // backend integrating against this API) -- owner-only to issue/list/revoke, same as members.
  // Same ScopesGuard reasoning as the members routes above: 'api-keys:admin' is intentionally
  // absent from API_KEY_SCOPES, so no API key can ever grant itself access to mint/list/revoke
  // other keys.
  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary:
      'Mint a new org-owned API key (owner only), showing the raw key once',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('api-keys:admin')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('api-keys')
  async createApiKey(
    @Body() dto: CreateApiKeyDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.createApiKey(
      user.organizationId,
      user.userId,
      dto.name,
      dto.scopes,
    );
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: 'List org API keys, hashes never included (owner only)',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('api-keys:admin')
  @Get('api-keys')
  async listApiKeys(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.listApiKeys(user.organizationId);
  }

  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'Revoke an org API key (owner only)' })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('api-keys:admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('api-keys/:id')
  async revokeApiKey(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.authService.revokeApiKey(id, user.organizationId);
  }

  private setRefreshCookie(
    res: Response,
    refreshToken: TokenPair['refreshToken'],
  ): void {
    res.cookie(REFRESH_TOKEN_COOKIE, refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: REFRESH_TOKEN_COOKIE_PATH,
      maxAge: REFRESH_TOKEN_COOKIE_MAX_AGE_MS,
    });
  }

  private readRefreshCookie(req: Request): string | undefined {
    const cookies = req.cookies as Record<string, string> | undefined;
    return cookies?.[REFRESH_TOKEN_COOKIE];
  }
}
