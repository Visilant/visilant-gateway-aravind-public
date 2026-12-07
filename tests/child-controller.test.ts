// The launcher's child controller when the gateway crashes: what reaches launcher.log, how
// often, and how long it waits before the next start. The child is a fake; nothing is spawned.
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { ChildController } from '../src/setup/child-controller';

class FakeChild extends EventEmitter {
    exitCode: number | null = null;
    signalCode = null;
    connected = false;
    stderr = new EventEmitter();
    // What a crashing gateway does: writes its error, closes stderr, exits.
    crash(code: number, text = '') {
        if (text) this.stderr.emit('data', Buffer.from(text));
        this.stderr.emit('end');
        this.exitCode = code;
        this.emit('exit', code, null);
    }
    kill() {
        this.crash(0);
        return true;
    }
}

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const lines = () =>
    [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls].map(call =>
        String(call[0]),
    );
let children: FakeChild[];
let controller: ChildController;

beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    children = [];
    controller = new ChildController(
        () => {
            const child = new FakeChild();
            children.push(child);
            return child as unknown as ChildProcess;
        },
        logger,
        5000,
        8000,
        async child => {
            (child as unknown as FakeChild).kill();
            return 'graceful';
        },
        { maxRetryMs: 60000, healthyMs: 60000 },
    );
});
afterEach(() => jest.useRealTimers());

const STARTUP_FAILURE =
    'Startup failed: Error: Gateway config is invalid: store.port must be a number\n    at loadConfig (config.js:10:5)\n';

it('puts what the gateway wrote to stderr before it crashed into the launcher log', () => {
    controller.start();
    children[0].crash(1, STARTUP_FAILURE);

    const all = lines();
    expect(all[0]).toMatch(/^Gateway stopped with exit code 1 and signal none after \d+ s/);
    expect(all[0]).toMatch(/Retrying in 5 seconds/);
    expect(all[0]).not.toMatch(/Details are in the logs folder/);
    expect(all).toContain(
        'Gateway error output: Startup failed: Error: Gateway config is invalid: store.port must be a number',
    );
    expect(all).toContain('Gateway error output:     at loadConfig (config.js:10:5)');
});

it('says where to look when the gateway wrote nothing to stderr', () => {
    controller.start();
    children[0].crash(3);
    expect(lines().some(line => /no error output.*gateway\.log/.test(line))).toBe(true);
});

it('logs a repeated identical crash as a count, not again in full', () => {
    controller.start();
    for (let i = 0; i < 10; i++) {
        children[i].crash(1, STARTUP_FAILURE);
        jest.advanceTimersByTime(60000);
    }
    expect(children).toHaveLength(11);

    const all = lines();
    expect(
        all.filter(line => line.startsWith('Gateway error output: Startup failed')),
    ).toHaveLength(1);
    const repeats = all.filter(line => /same failure/.test(line));
    // At 2, 4 and 8 times: a crash loop all day long stays a handful of lines.
    expect(repeats).toHaveLength(3);
    expect(repeats[0]).toMatch(/same failure 2 times since \d{4}-\d{2}-\d{2}T/);
    expect(repeats[2]).toMatch(/same failure 8 times/);
});

it('logs a different failure in full', () => {
    controller.start();
    children[0].crash(1, STARTUP_FAILURE);
    jest.advanceTimersByTime(5000);
    children[1].crash(1, 'Startup failed: Error: code SQLITE_CORRUPT\n');
    expect(lines()).toContain('Gateway error output: Startup failed: Error: code SQLITE_CORRUPT');
});

it('waits longer after each quick crash, up to a minute, and starts at five seconds after a good run', () => {
    controller.start();
    const waits = [5000, 10000, 20000, 40000, 60000, 60000];
    for (const [i, wait] of waits.entries()) {
        children[i].crash(1, STARTUP_FAILURE);
        jest.advanceTimersByTime(wait - 1);
        expect(children).toHaveLength(i + 1);
        jest.advanceTimersByTime(1);
        expect(children).toHaveLength(i + 2);
    }

    // This one runs for an hour before it crashes the same way: back to five seconds, logged in full.
    jest.clearAllMocks();
    jest.advanceTimersByTime(3600000);
    children[6].crash(1, STARTUP_FAILURE);
    expect(lines().some(line => /^Gateway stopped .*Retrying in 5 seconds/.test(line))).toBe(true);
    expect(lines()).toContain(
        'Gateway error output: Startup failed: Error: Gateway config is invalid: store.port must be a number',
    );
    jest.advanceTimersByTime(5000);
    expect(children).toHaveLength(8);
});

it('keeps only the last lines of a flood of stderr, each cut to a length', () => {
    controller.start();
    const flood = Array.from({ length: 500 }, (_, i) => `line ${i} ${'x'.repeat(5000)}`).join('\n');
    children[0].crash(1, flood + '\n');

    const output = lines().filter(line => line.startsWith('Gateway error output:'));
    expect(output.length).toBeLessThanOrEqual(41);
    expect(output.every(line => line.length <= 1100)).toBe(true);
    expect(output.some(line => /line 499 /.test(line))).toBe(true);
    expect(output.some(line => /earlier lines? .*not kept/.test(line))).toBe(true);
});

it('logs stderr as it comes once the gateway has been running a while', () => {
    controller.start();
    children[0].stderr.emit('data', Buffer.from('(node:1) Warning: early\n'));
    expect(lines()).toEqual([]);
    jest.advanceTimersByTime(60000);
    expect(lines()).toEqual(['Gateway error output: (node:1) Warning: early']);
    children[0].stderr.emit('data', Buffer.from('(node:1) Warning: later\n'));
    expect(lines()).toContain('Gateway error output: (node:1) Warning: later');
});

it('reports a crash whose stderr closes after the exit event', () => {
    controller.start();
    const child = children[0];
    child.stderr.emit('data', Buffer.from('fatal: out of memory\n'));
    child.exitCode = 134;
    child.emit('exit', 134, null);
    expect(lines()).toEqual([]);
    child.stderr.emit('end');
    expect(lines()).toContain('Gateway error output: fatal: out of memory');
    jest.advanceTimersByTime(5000);
    expect(children).toHaveLength(2);
});

it('still reports a crash when stderr never closes', () => {
    controller.start();
    children[0].stderr.emit('data', Buffer.from('fatal\n'));
    children[0].emit('exit', 1, null);
    jest.advanceTimersByTime(1000);
    expect(lines()).toContain('Gateway error output: fatal');
});

it('does not report a crash for a stop on purpose', async () => {
    jest.useRealTimers();
    controller.start();
    await controller.stop();
    expect(lines()).toEqual(['The gateway stopped for a certificate change.']);
});

it('does not promise a retry when a certificate restart starts the gateway during the crash report wait', async () => {
    controller.start();
    const first = children[0];
    first.stderr.emit('data', Buffer.from('fatal: lost\n'));
    first.exitCode = 1;
    first.emit('exit', 1, null);
    await controller.restart();
    expect(children).toHaveLength(2);

    jest.advanceTimersByTime(1000);
    const report = lines().find(line => /^Gateway stopped with exit code 1/.test(line));
    expect(report).toBeDefined();
    expect(report).not.toMatch(/Retrying/);
    expect(lines()).toContain('Gateway error output: fatal: lost');

    jest.advanceTimersByTime(120000);
    expect(children).toHaveLength(2);
});
