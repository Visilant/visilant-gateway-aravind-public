// What the gateway and the launcher do with an error that ends them: a start-up failure, an
// uncaught exception or an unhandled promise rejection. The line goes to the log file and to
// stderr (the launcher copies the gateway's stderr into launcher.log), and the process exits
// only after the log file has it. The detail is safe: a coded error keeps its name and code, not
// its message, which can carry a tool's argument list. The stack frames name only code.
import type { Logger } from './infrastructure/logger';
import { safeErrorDetail } from './setup/safe-error';

const STACK_FRAMES = 8;
// The longest wait for the log file before exiting anyway.
const FLUSH_MS = 2000;

export function describeFatal(error: unknown): string {
    const detail = safeErrorDetail(error) + socketDetail(error);
    if (!(error instanceof Error) || !error.stack) return detail;
    const frames = error.stack
        .split('\n')
        .filter(line => /^\s+at /.test(line))
        .slice(0, STACK_FRAMES)
        .map(line => `    ${line.trim()}`);
    return [detail, ...frames].join('\n');
}

// A network error names the port that failed ("listen 127.0.0.1:8080"): the usual start-up failure
// is a port another program holds. Never a file error's path, which can name an accession number.
function socketDetail(error: unknown): string {
    const { syscall, address, port } = (error ?? {}) as {
        syscall?: unknown;
        address?: unknown;
        port?: unknown;
    };
    if (typeof syscall !== 'string' || typeof port !== 'number') return '';
    return ` (${syscall} ${typeof address === 'string' ? `${address}:` : ''}${port})`;
}

export function exitAfterLogging(
    logger: Logger,
    what: string,
    error: unknown,
    exit: (code: number) => void = code => process.exit(code),
): void {
    const line = `${what}: ${describeFatal(error)}`;
    console.error(line);
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        exit(1);
    };
    try {
        logger.error(line);
        logger.once('finish', finish);
        logger.end();
    } catch {
        finish();
        return;
    }
    if (!done) timer = setTimeout(finish, FLUSH_MS);
}

// `who` starts the sentence: "The gateway", "Gateway setup".
export function installFatalHandlers(
    logger: Logger,
    who: string,
    proc: NodeJS.Process = process,
    exit: (code: number) => void = code => process.exit(code),
): void {
    let ending = false;
    const end = (what: string) => (error: unknown) => {
        if (ending) return;
        ending = true;
        exitAfterLogging(logger, `${who} stopped on ${what}`, error, exit);
    };
    proc.on('uncaughtException', end('an unexpected error'));
    proc.on('unhandledRejection', end('an unhandled promise rejection'));
}
