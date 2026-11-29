import fs from 'node:fs';
import path from 'node:path';
import type { SessionInfoDto, UserDto } from '@shared/types';
import type { AppConfig } from '../config/env';
import type { Session, User } from '../models';
import type { SessionRepository } from '../repositories/SessionRepository';
import type { UserRepository } from '../repositories/UserRepository';
import { generatePassword, getDummyPasswordHash, hashPassword, randomToken, sha256, verifyPassword } from '../utils/crypto';
import type { Clock } from '../utils/clock';
import { Errors } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { nowIso } from '../utils/time';
import type { ActorContext, AuditService } from './AuditService';
import type { LoginRateLimiter } from './LoginRateLimiter';

export const PASSWORD_MIN_LENGTH = 10;
const DEV_DEFAULT_PASSWORD = 'rascal-admin';
const MAX_SESSIONS_PER_USER = 10;
const TOUCH_INTERVAL_MS = 60_000;

export interface AuthenticatedContext {
  user: User;
  session: Session;
}

export function toUserDto(user: User): UserDto {
  return {
    id: user.id,
    username: user.username,
    mustChangePassword: user.mustChangePassword,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
    passwordChangedAt: user.passwordChangedAt,
  };
}

export class AuthService {
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly users: UserRepository,
    private readonly sessions: SessionRepository,
    private readonly limiter: LoginRateLimiter,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    private readonly clock: Clock,
  ) {}

  /**
   * Creates the administrator account on first start.
   *  - ADMIN_INITIAL_PASSWORD set → used, must be changed at first login in production.
   *  - production without it    → a random password is generated, written once to
   *                               <DATA_DIR>/initial-admin-password.txt (mode 0600) and logged.
   *  - development without it   → a documented development-only default.
   */
  async ensureInitialAdmin(): Promise<void> {
    if (this.users.count() > 0) return;
    const { adminUsername, adminInitialPassword } = this.config.security;
    let password = adminInitialPassword;
    let generated = false;

    if (!password) {
      if (this.config.isProduction) {
        password = generatePassword(16);
        generated = true;
      } else {
        password = DEV_DEFAULT_PASSWORD;
      }
    }
    if (password.length < PASSWORD_MIN_LENGTH) {
      throw new Error(`ADMIN_INITIAL_PASSWORD must be at least ${PASSWORD_MIN_LENGTH} characters`);
    }

    const mustChange = this.config.isProduction || generated;
    this.users.create({ username: adminUsername, passwordHash: await hashPassword(password), mustChangePassword: mustChange });

    if (generated) {
      const file = path.join(this.config.dataDir, 'initial-admin-password.txt');
      fs.mkdirSync(this.config.dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, `username: ${adminUsername}\npassword: ${password}\n`, { mode: 0o600 });
      // Printed once so it is visible via `journalctl -u rascal-device-manager`; it must be changed at first login.
      console.log(`\n  Initial administrator created.\n  Username: ${adminUsername}\n  Password: ${password}\n  (also stored in ${file} — delete it after first login)\n`);
    } else if (!adminInitialPassword) {
      this.logger.warn(`Development admin account created: ${adminUsername} / ${DEV_DEFAULT_PASSWORD} (never used in production)`);
    } else {
      this.logger.info(`Initial administrator "${adminUsername}" created from ADMIN_INITIAL_PASSWORD`);
    }
  }

  startCleanup(): void {
    const run = () => {
      const { sessionTtlMs, sessionIdleMs } = this.config.security;
      const removed = this.sessions.deleteExpired(this.clock.bootId(), this.clock.monoNow(), sessionTtlMs, sessionIdleMs);
      if (removed) this.logger.debug(`Removed ${removed} expired sessions`);
    };
    run();
    this.cleanupTimer = setInterval(run, 10 * 60_000);
    this.cleanupTimer.unref();
  }

  stop(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  async login(username: string, password: string, ctx: { ip: string | null; userAgent: string | null }): Promise<{ token: string; info: SessionInfoDto }> {
    const wait = this.limiter.check(ctx.ip, username);
    if (wait > 0) {
      this.audit.record('auth.login.blocked', { actor: username, ip: ctx.ip });
      throw Errors.rateLimited(wait);
    }

    const user = this.users.findByUsername(username);
    // Always run a hash comparison so response time does not reveal whether the user exists.
    const valid = await verifyPassword(password, user?.passwordHash ?? (await getDummyPasswordHash()));
    if (!user || !valid) {
      this.limiter.recordFailure(ctx.ip, username);
      this.audit.record('auth.login.failed', { actor: username, ip: ctx.ip });
      throw Errors.invalidCredentials();
    }

    this.limiter.recordSuccess(ctx.ip, username);
    const token = randomToken(32);
    const now = nowIso();
    const mono = Math.round(this.clock.monoNow());
    const session: Session = {
      id: sha256(token),
      userId: user.id,
      csrfToken: randomToken(24),
      createdAt: now,
      lastSeenAt: now,
      // Display only; expiry is decided on the monotonic clock (see authenticate()).
      expiresAt: new Date(this.clock.wallNow() + this.config.security.sessionTtlMs).toISOString(),
      ip: ctx.ip,
      userAgent: ctx.userAgent?.slice(0, 256) ?? null,
      bootId: this.clock.bootId(),
      createdMono: mono,
      lastSeenMono: mono,
    };
    this.sessions.create(session);
    this.users.touchLogin(user.id);
    this.trimSessions(user.id);
    this.audit.record('auth.login', { actor: user.username, ip: ctx.ip });

    return { token, info: this.sessionInfo(this.users.findById(user.id)!, session) };
  }

  /**
   * Validates a raw session token from the cookie. Expired sessions are deleted.
   *
   * Expiry uses the monotonic clock of the current boot, so NTP jumps (no RTC on the device)
   * neither expire sessions early nor extend them. Sessions from an earlier boot are invalid.
   */
  authenticate(token: string | undefined): AuthenticatedContext | null {
    if (!token || token.length > 128) return null;
    const session = this.sessions.findById(sha256(token));
    if (!session) return null;
    const now = this.clock.monoNow();
    const { sessionTtlMs, sessionIdleMs } = this.config.security;
    const sameBoot = session.bootId !== null && session.bootId === this.clock.bootId();
    const expired =
      !sameBoot ||
      session.createdMono === null ||
      session.lastSeenMono === null ||
      now - session.createdMono >= sessionTtlMs ||
      now - session.lastSeenMono >= sessionIdleMs;
    if (expired) {
      this.sessions.delete(session.id);
      return null;
    }
    const user = this.users.findById(session.userId);
    if (!user) return null;
    if (now - session.lastSeenMono! > TOUCH_INTERVAL_MS) {
      session.lastSeenMono = Math.round(now);
      session.lastSeenAt = nowIso();
      this.sessions.touch(session.id, session.lastSeenMono, session.lastSeenAt);
    }
    return { user, session };
  }

  logout(ctx: AuthenticatedContext, actor: ActorContext): void {
    this.sessions.delete(ctx.session.id);
    this.audit.record('auth.logout', actor);
  }

  async changePassword(ctx: AuthenticatedContext, currentPassword: string, newPassword: string, actor: ActorContext): Promise<SessionInfoDto> {
    if (!(await verifyPassword(currentPassword, ctx.user.passwordHash))) {
      this.audit.record('auth.password_change.failed', actor);
      throw Errors.validation('Current password is incorrect', [{ path: 'currentPassword', message: 'Current password is incorrect' }]);
    }
    if (newPassword === currentPassword) {
      throw Errors.validation('The new password must be different', [{ path: 'newPassword', message: 'Must differ from the current password' }]);
    }
    if (newPassword.toLowerCase().includes(ctx.user.username.toLowerCase())) {
      throw Errors.validation('The password must not contain the username', [{ path: 'newPassword', message: 'Must not contain the username' }]);
    }
    this.users.updatePassword(ctx.user.id, await hashPassword(newPassword));
    // Sign out every other session; the current one stays valid.
    const revoked = this.sessions.deleteForUser(ctx.user.id, ctx.session.id);
    this.audit.record('auth.password_changed', actor, null, { revokedSessions: revoked });
    return this.sessionInfo(this.users.findById(ctx.user.id)!, ctx.session);
  }

  sessionInfo(user: User, session: Session): SessionInfoDto {
    return {
      user: toUserDto(user),
      csrfToken: session.csrfToken,
      expiresAt: session.createdMono !== null ? this.clock.monoToIso(session.createdMono + this.config.security.sessionTtlMs) : session.expiresAt,
      idleTimeoutSeconds: Math.round(this.config.security.sessionIdleMs / 1000),
    };
  }

  /** Guards against unbounded session growth from repeated logins: keeps the newest N. */
  private trimSessions(userId: number): void {
    this.sessions.trimForUser(userId, MAX_SESSIONS_PER_USER);
  }
}
