import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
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
import { Public } from './decorators/public.decorator';
import { Roles } from './decorators/roles.decorator';
import { CurrentUser } from './decorators/current-user.decorator';
import type { AuthenticatedUser } from './decorators/current-user.decorator';

const REFRESH_TOKEN_COOKIE = 'refreshToken';
const REFRESH_TOKEN_COOKIE_PATH = '/auth';
const REFRESH_TOKEN_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // must match AuthService's REFRESH_TOKEN_TTL_SECONDS

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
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
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  async refresh(
    @Body() dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken = dto.refreshToken ?? this.readRefreshCookie(req);
    if (!refreshToken) throw new UnauthorizedException('No refresh token provided');

    const tokens = await this.authService.refresh(refreshToken);
    this.setRefreshCookie(res, tokens.refreshToken);
    return tokens;
  }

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

  @Get('me')
  async me(@CurrentUser() user: AuthenticatedUser) {
    const profile = await this.authService.getProfile(user.userId);
    if (!profile) throw new UnauthorizedException();
    return profile;
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('change-password')
  async changePassword(@CurrentUser() user: AuthenticatedUser, @Body() dto: ChangePasswordDto) {
    await this.authService.changePassword(user.userId, dto.currentPassword, dto.newPassword);
  }

  // Self-service -- any authenticated role can set their own department/team, since
  // Reports' filters need this even for the owner (who is typically the only user that
  // can run audits in the first place).
  @Patch('me')
  async updateMe(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdateProfileDto) {
    return this.authService.updateProfile(user.userId, user.organizationId, dto);
  }

  // Readable by any authenticated org member -- everyone needs this to populate their own
  // profile dropdown, not just owners. See PATCH below for who can change it.
  @Get('organization/departments-teams')
  async getDepartmentsTeams(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getDepartmentsTeams(user.organizationId);
  }

  // @Roles('owner') is a first-pass filter to keep members out entirely; the stricter
  // primary-owner-only check happens inside the service (same layering as demoteMember).
  @UseGuards(RolesGuard)
  @Roles('owner')
  @Patch('organization/departments-teams')
  async updateDepartmentsTeams(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdateOrgListsDto) {
    return this.authService.updateDepartmentsTeams(user.organizationId, user.userId, dto);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('members')
  async createMember(@Body() dto: CreateMemberDto, @CurrentUser() user: AuthenticatedUser) {
    return this.authService.createMember(dto.email, user.organizationId, { department: dto.department, team: dto.team });
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @Get('members')
  async listMembers(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.listMembers(user.organizationId);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('members/:id')
  async deleteMember(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    await this.authService.deleteMember(id, user.organizationId);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @Patch('members/:id/promote')
  async promoteMember(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.authService.promoteMember(id, user.organizationId);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @Patch('members/:id/demote')
  async demoteMember(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.authService.demoteMember(id, user.organizationId, user.userId);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @Patch('members/:id/deactivate')
  async deactivateMember(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.authService.deactivateMember(id, user.organizationId);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @Patch('members/:id/reactivate')
  async reactivateMember(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.authService.reactivateMember(id, user.organizationId);
  }

  // Org-owned API keys for programmatic/automation callers (e.g. an external client's own
  // backend integrating against this API) -- owner-only to issue/list/revoke, same as members.
  @UseGuards(RolesGuard)
  @Roles('owner')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('api-keys')
  async createApiKey(@Body() dto: CreateApiKeyDto, @CurrentUser() user: AuthenticatedUser) {
    return this.authService.createApiKey(user.organizationId, user.userId, dto.name, dto.scopes);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @Get('api-keys')
  async listApiKeys(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.listApiKeys(user.organizationId);
  }

  @UseGuards(RolesGuard)
  @Roles('owner')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('api-keys/:id')
  async revokeApiKey(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    await this.authService.revokeApiKey(id, user.organizationId);
  }

  private setRefreshCookie(res: Response, refreshToken: TokenPair['refreshToken']): void {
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
