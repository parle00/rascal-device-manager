import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Logger } from './logger';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunOptions {
  timeoutMs?: number;
  /** Written to stdin then closed. Use this for secrets so they never appear in argv / `ps`. */
  input?: string;
  /** Throw when the exit code is non-zero (default true). */
  check?: boolean;
}

/**
 * timeout = the command did not finish in time (it was stopped, see exec());
 * busy    = the helper could not get the network lock within its wait (exit 75);
 * exit    = non-zero exit code; spawn = could not be started; rejected = argument validation.
 */
export type CommandErrorKind = 'timeout' | 'busy' | 'exit' | 'spawn' | 'rejected';

/** Exit codes of rascal-helper (see deploy/helper/rascal-helper). */
export const HELPER_EXIT_BUSY = 75;
export const HELPER_EXIT_TIMEOUT = 124;

export class CommandError extends Error {
  constructor(
    message: string,
    public readonly result: CommandResult | null,
    public readonly kind: CommandErrorKind = result ? 'exit' : 'rejected',
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

/** Last "key=value" style detail lines the helper prints (e.g. fail=country_update_timeout). */
export function helperDetail(err: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const r = err instanceof CommandError ? err.result : null;
  for (const line of `${r?.stdout ?? ''}\n${r?.stderr ?? ''}`.split('\n')) {
    const m = line.match(/^(fail|reason|phase|holder|diag|fallback)=(.{1,300})$/);
    if (m) out[m[1]!] = m[2]!.trim();
  }
  return out;
}

/** Read-only binaries the Linux providers may call directly (no privileges needed). */
export const READ_ONLY_BINARIES = [
  '/usr/sbin/iw',
  '/usr/bin/ip',
  '/usr/sbin/ip',
  '/usr/bin/systemctl',
  '/usr/bin/journalctl',
  '/usr/bin/resolvectl',
  '/usr/bin/timedatectl',
  '/usr/bin/chronyc',
  // Status reads through the control sockets (group netdev) — avoids a sudo/PAM round trip per poll.
  '/usr/sbin/wpa_cli',
  '/usr/sbin/hostapd_cli',
] as const;

/** Privileged helper subcommands. Must match the allowlist inside deploy/helper/rascal-helper. */
export const HELPER_SUBCOMMANDS = [
  'wifi-scan',
  'wifi-scan-results',
  'wifi-status',
  'wifi-list-networks',
  'wifi-configure-network',
  'wifi-select-network',
  'wifi-enable-network',
  'wifi-disable-network',
  'wifi-remove-network',
  'wifi-set-priority',
  'wifi-save-config',
  'wifi-disconnect',
  'wifi-reconnect',
  'wifi-dhcp-renew',
  'wifi-get-network',
  'wifi-flush-addr',
  'wifi-backup-config',
  'wifi-restore-config',
  'wifi-reconfigure',
  'ap-status',
  'ap-update',
  'ap-set-channel',
  'ap-channel-clear',
  'ap-recover',
  'ap-backup',
  'ap-restore',
  'txn-begin',
  'txn-end',
  'txn-status',
  'txn-rollback',
  'txn-rollback-request',
  'txn-failure-ack',
  'time-sync',
  'dfs-quarantine-clear',
  'diag-collect',
  'diag-list',
  'diag-read',
  'service-restart',
  'system-reboot',
  'system-poweroff',
] as const;

export type HelperSubcommand = (typeof HELPER_SUBCOMMANDS)[number];

/** Grace period between SIGTERM and SIGKILL on a timeout. */
export const KILL_GRACE_MS = 8000;

/** Deadline handed to the helper: our timeout minus a margin, so the helper stops first. */
export function helperDeadlineSeconds(timeoutMs: number): number {
  return Math.max(3, Math.floor(timeoutMs / 1000) - 5);
}

function commandName(args: readonly string[]): string {
  return args[0] === '--timeout' ? (args[2] ?? '') : args[0] === '-n' ? (args[args[2] === '--timeout' ? 4 : 2] ?? '') : (args[0] ?? '');
}

function lastLine(text: string): string {
  const l = text.trim().split('\n').pop()?.trim();
  return l ? ` — ${l.slice(0, 300)}` : '';
}

/** Conservative argument charset: no whitespace, quotes, shell metacharacters or NUL. */
const SAFE_ARG = /^[A-Za-z0-9_.:@\/=+,-]{1,256}$/;

export interface CommandRunnerOptions {
  helperPath: string;
  useSudo: boolean;
  defaultTimeoutMs?: number;
  logger: Logger;
}

/** Abstraction used by the Linux providers (lets tests substitute a simulated device). */
export interface ICommandRunner {
  run(binary: string, args: readonly string[], options?: RunOptions): Promise<CommandResult>;
  helper(subcommand: HelperSubcommand, args?: readonly string[], options?: RunOptions): Promise<CommandResult>;
}

/**
 * The only place in the application that starts processes.
 *
 *  - Uses `spawn` with `shell: false`; arguments are passed as an argv array and
 *    are never concatenated into a command line.
 *  - Only absolute, allowlisted binaries may be executed.
 *  - Every argument is validated against a strict charset. Free-form user data
 *    (SSIDs, passphrases) must be hex-encoded or sent through stdin.
 *  - Privileged operations go exclusively through the root-owned helper via
 *    `sudo -n`, which itself re-validates every argument.
 *
 * This class must only be instantiated in DEVICE_MODE=linux.
 */
export class CommandRunner implements ICommandRunner {
  private readonly allowed: Set<string>;
  private readonly timeoutMs: number;

  constructor(private readonly options: CommandRunnerOptions) {
    if (!path.isAbsolute(options.helperPath)) throw new Error('LINUX_HELPER_PATH must be absolute');
    this.allowed = new Set<string>([...READ_ONLY_BINARIES, options.helperPath, '/usr/bin/sudo']);
    this.timeoutMs = options.defaultTimeoutMs ?? 15_000;
  }

  static validateArgs(args: readonly string[]): void {
    for (const arg of args) {
      if (typeof arg !== 'string' || !SAFE_ARG.test(arg)) {
        throw new CommandError(`Rejected unsafe command argument: ${JSON.stringify(arg).slice(0, 40)}`, null);
      }
    }
  }

  /** Runs one of the allowlisted read-only binaries. */
  run(binary: string, args: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
    if (!this.allowed.has(binary)) throw new CommandError(`Binary not allowlisted: ${binary}`, null);
    CommandRunner.validateArgs(args);
    return this.exec(binary, args, options);
  }

  /** Runs a privileged helper subcommand. */
  helper(subcommand: HelperSubcommand, args: readonly string[] = [], options: RunOptions = {}): Promise<CommandResult> {
    if (!HELPER_SUBCOMMANDS.includes(subcommand)) throw new CommandError(`Unknown helper subcommand: ${subcommand}`, null);
    CommandRunner.validateArgs(args);
    // The helper enforces this deadline itself, a few seconds BEFORE ours: it stops its whole
    // process group and only then releases the network lock (no orphan keeps the lock).
    const argv = ['--timeout', String(helperDeadlineSeconds(options.timeoutMs ?? this.timeoutMs)), subcommand, ...args];
    return this.options.useSudo
      ? this.exec('/usr/bin/sudo', ['-n', this.options.helperPath, ...argv], options)
      : this.exec(this.options.helperPath, argv, options);
  }

  private exec(binary: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const check = options.check ?? true;
    const started = Date.now();

    return new Promise((resolve, reject) => {
      const child = spawn(binary, args as string[], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C', LC_ALL: 'C' },
      });

      let stdout = '';
      let stderr = '';
      const limit = 4 * 1024 * 1024;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length < limit) stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (stderr.length < limit) stderr += chunk;
      });

      const name = `${path.basename(binary)} ${commandName(args)}`.trim();
      let timedOut = false;
      let killTimer: NodeJS.Timeout | null = null;
      // Timeout: SIGTERM first. sudo relays it to the helper, which stops its process group and
      // releases the network lock cleanly. SIGKILL (which sudo cannot relay — it would orphan the
      // root helper together with the lock) only after a grace period. The promise settles when
      // the process has really exited, so the next command never races a dying one.
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        reject(new CommandError(`Failed to start ${path.basename(binary)}: ${err.message}`, null, 'spawn'));
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        const result: CommandResult = { stdout, stderr, exitCode: code ?? -1 };
        if (timedOut || (result.exitCode === HELPER_EXIT_TIMEOUT && (binary === this.options.helperPath || binary === '/usr/bin/sudo'))) {
          this.options.logger.warn('command timed out', { command: name, timeoutMs, exitCode: result.exitCode, ms: Date.now() - started });
          reject(new CommandError(`Command timed out after ${timeoutMs} ms: ${name}${lastLine(stderr)}`, result, 'timeout'));
          return;
        }
        const viaHelper = binary === this.options.helperPath || binary === '/usr/bin/sudo';
        if (viaHelper && result.exitCode === HELPER_EXIT_BUSY && check) {
          reject(new CommandError(`${name}: network is busy${lastLine(stderr)}`, result, 'busy'));
          return;
        }
        this.options.logger.debug('command finished', {
          binary: path.basename(binary),
          sub: args[0],
          exitCode: result.exitCode,
          ms: Date.now() - started,
        });
        if (check && result.exitCode !== 0) {
          reject(new CommandError(`${name} exited with ${result.exitCode}: ${stderr.trim().slice(0, 300)}`, result));
        } else {
          resolve(result);
        }
      });

      if (options.input !== undefined) child.stdin.end(options.input);
      else child.stdin.end();
    });
  }
}
