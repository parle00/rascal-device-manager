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

export class CommandError extends Error {
  constructor(
    message: string,
    public readonly result: CommandResult | null,
  ) {
    super(message);
    this.name = 'CommandError';
  }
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
  'time-sync',
  'service-restart',
  'system-reboot',
  'system-poweroff',
] as const;

export type HelperSubcommand = (typeof HELPER_SUBCOMMANDS)[number];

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
    const argv = [subcommand, ...args];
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

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new CommandError(`Command timed out after ${timeoutMs} ms: ${path.basename(binary)} ${args[0] ?? ''}`, null));
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new CommandError(`Failed to start ${path.basename(binary)}: ${err.message}`, null));
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const result: CommandResult = { stdout, stderr, exitCode: code ?? -1 };
        this.options.logger.debug('command finished', {
          binary: path.basename(binary),
          sub: args[0],
          exitCode: result.exitCode,
          ms: Date.now() - started,
        });
        if (check && result.exitCode !== 0) {
          reject(new CommandError(`${path.basename(binary)} ${args[0] ?? ''} exited with ${result.exitCode}: ${stderr.trim().slice(0, 300)}`, result));
        } else {
          resolve(result);
        }
      });

      if (options.input !== undefined) child.stdin.end(options.input);
      else child.stdin.end();
    });
  }
}
