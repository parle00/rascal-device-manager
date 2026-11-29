import type { Request, Response } from 'express';
import type { AppConfig } from '../config/env';
import type { ChangePasswordBody, LoginBody } from '../dto';
import { body } from '../middleware/validate';
import type { AuthService } from '../services/AuthService';
import { Errors } from '../utils/errors';
import { ok } from '../utils/response';
import { actorOf } from './helpers';

export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: AppConfig,
  ) {}

  private cookieOptions() {
    return {
      httpOnly: true,
      sameSite: 'strict' as const,
      secure: this.config.security.cookieSecure,
      path: '/',
    };
  }

  login = async (req: Request, res: Response) => {
    const { username, password } = body<LoginBody>(req);
    const { token, info } = await this.auth.login(username, password, { ip: req.clientIp, userAgent: req.get('user-agent') ?? null });
    // Session cookie without Expires/Max-Age: the device has no RTC, so an Expires date computed
    // from its clock can already lie in the past for the browser. Lifetime is enforced server-side
    // on the monotonic clock (absolute TTL + idle timeout + boot binding).
    res.cookie(this.config.security.cookieName, token, this.cookieOptions());
    ok(res, info);
  };

  logout = (req: Request, res: Response) => {
    if (req.auth) this.auth.logout(req.auth, actorOf(req));
    res.clearCookie(this.config.security.cookieName, this.cookieOptions());
    ok(res, { loggedOut: true });
  };

  me = (req: Request, res: Response) => {
    if (!req.auth) throw Errors.unauthorized();
    ok(res, this.auth.sessionInfo(req.auth.user, req.auth.session));
  };

  changePassword = async (req: Request, res: Response) => {
    if (!req.auth) throw Errors.unauthorized();
    const { currentPassword, newPassword } = body<ChangePasswordBody>(req);
    ok(res, await this.auth.changePassword(req.auth, currentPassword, newPassword, actorOf(req)));
  };
}
