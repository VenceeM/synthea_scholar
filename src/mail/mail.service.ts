import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
const DEFAULT_TIMEOUT_MS = 15_000;

export interface MemberInviteEmailParams {
  to: string;
  organizationName: string;
  temporaryPassword: string;
}

// Sends transactional email via Brevo's HTTP API (free tier: 300/day, no domain
// verification required to start). Never throws -- a failed/unconfigured send falls back
// to the owner manually sharing the temporary password shown in the API response, so member
// creation itself must never fail because of this.
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(private readonly config: ConfigService) {}

  async sendMemberInviteEmail(
    params: MemberInviteEmailParams,
  ): Promise<boolean> {
    const apiKey = this.config.get<string>('BREVO_API_KEY');
    const fromEmail = this.config.get<string>('MAIL_FROM_EMAIL');
    if (!apiKey || !fromEmail) {
      this.logger.warn(
        'BREVO_API_KEY or MAIL_FROM_EMAIL is not configured -- skipping member invite email',
      );
      return false;
    }
    const fromName =
      this.config.get<string>('MAIL_FROM_NAME') ?? 'Synthea Scholar';
    const appUrl =
      this.config.get<string>('FRONTEND_URL') ?? 'http://localhost:3001';

    try {
      const response = await fetch(BREVO_SEND_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'api-key': apiKey,
        },
        body: JSON.stringify({
          sender: { email: fromEmail, name: fromName },
          to: [{ email: params.to }],
          subject: `Your ${params.organizationName} account on Synthea Scholar`,
          htmlContent: memberInviteHtml(params, appUrl),
        }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        this.logger.warn(
          `Brevo send failed (HTTP ${response.status}): ${errorBody.slice(0, 300)}`,
        );
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(
        `Brevo send threw: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
}

function memberInviteHtml(
  params: MemberInviteEmailParams,
  appUrl: string,
): string {
  return `
    <div style="font-family: -apple-system, Segoe UI, Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto;">
      <p>Hi,</p>
      <p>You've been added to <strong>${escapeHtml(params.organizationName)}</strong>'s workspace on Synthea Scholar.</p>
      <p>
        Email: <strong>${escapeHtml(params.to)}</strong><br />
        Temporary password: <code style="background:#f1f1f1; padding:2px 6px; border-radius:3px;">${escapeHtml(params.temporaryPassword)}</code>
      </p>
      <p>We'd recommend changing this password from Account Settings after you sign in.</p>
      <p><a href="${appUrl}/login">Sign in to Synthea Scholar</a></p>
    </div>
  `;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        ch
      ]!,
  );
}
