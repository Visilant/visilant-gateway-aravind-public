// A start-up failure or an uncaught error is written to the log file before the process exits,
// and to stderr, which the launcher copies into launcher.log. Without patient data.
import { EventEmitter } from 'events';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from '../src/infrastructure/logger';
import { describeFatal, exitAfterLogging, installFatalHandlers } from '../src/fatal';

let directory: string;
beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-fatal-test-'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
});

const read = () => fs.readFile(path.join(directory, 'gateway.log'), 'utf8');

it('describes an error by its safe detail and where it was thrown, never a coded error message', () => {
    const coded = Object.assign(new Error('Command failed: img2dcm -k PatientName=DOE^JANE'), {
        code: 'ERR_CHILD',
    });
    const text = describeFatal(coded);
    expect(text).toMatch(/^Error: code ERR_CHILD/);
    expect(text).toMatch(/\n {4}at /);
    expect(text).not.toMatch(/DOE/);

    expect(describeFatal(new Error('Gateway config is invalid: port must be a number'))).toMatch(
        /^Error: Gateway config is invalid: port must be a number\n {4}at /,
    );
    expect(describeFatal('a string')).toBe('unexpected error');
});

it('names the port of a port in use, but never the path of a file error', () => {
    const inUse = Object.assign(
        new Error('listen EADDRINUSE: address already in use 127.0.0.1:8080'),
        {
            code: 'EADDRINUSE',
            syscall: 'listen',
            address: '127.0.0.1',
            port: 8080,
        },
    );
    expect(describeFatal(inUse)).toMatch(/^Error: code EADDRINUSE \(listen 127\.0\.0\.1:8080\)\n/);

    const file = Object.assign(new Error("EPERM: open 'C:\\data\\ACC-1\\a.dcm'"), {
        code: 'EPERM',
        syscall: 'open',
        path: 'C:\\data\\ACC-1\\a.dcm',
    });
    expect(describeFatal(file)).toMatch(/^Error: code EPERM\n/);
    expect(describeFatal(file)).not.toMatch(/ACC-1/);
});

it('writes the log line to the file before it exits', async () => {
    const logger = createLogger({ directory, fileName: 'gateway.log' });
    const exited = new Promise<number>(resolve =>
        exitAfterLogging(logger, 'Startup failed', new Error('Gateway config is invalid'), resolve),
    );
    expect(await exited).toBe(1);
    expect(await read()).toMatch(/error: Startup failed: Error: Gateway config is invalid/);
    expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(/^Startup failed: Error: Gateway config is invalid/),
    );
});

it('logs an uncaught exception and an unhandled rejection, then exits with 1', async () => {
    const proc = new EventEmitter();
    const logger = createLogger({ directory, fileName: 'gateway.log' });
    const exit = jest.fn();
    const exited = new Promise<void>(resolve => exit.mockImplementation(() => resolve()));
    installFatalHandlers(logger, 'The gateway', proc as NodeJS.Process, exit);

    proc.emit('unhandledRejection', Object.assign(new Error('EACCES /x'), { code: 'EACCES' }));
    await exited;
    expect(exit).toHaveBeenCalledWith(1);
    expect(await read()).toMatch(
        /error: The gateway stopped on an unhandled promise rejection: Error: code EACCES/,
    );

    // A second fatal error while the first is being written does not log or exit twice.
    proc.emit('uncaughtException', new Error('second'));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(exit).toHaveBeenCalledTimes(1);
});
