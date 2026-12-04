import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// The browser helper shared by the setup wizard and the operator dashboard. It is plain script,
// so the tests run it in a fresh context the way a browser would load it.
const source = fs.readFileSync(
    path.join(__dirname, '../src/presentation/ui/connection.js'),
    'utf8',
);
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

interface Banner {
    title: string;
    detail: string;
}
interface Connection {
    UNREACHABLE: string;
    isUnreachable(error: unknown): boolean;
    send(url: string, init?: RequestInit): Promise<Response>;
    readJson(response: Response): Promise<Record<string, unknown>>;
    retryDelay(attempt: number): number;
    banner(elapsedMs: number): Banner;
    createReconnector(options: {
        probe: () => Promise<unknown>;
        onRestore: () => unknown;
        show: (banner: Banner | null) => void;
    }): { lost(): void; retryNow(): void; readonly offline: boolean };
}

function load(fetch: (url: string, init?: RequestInit) => Promise<Response> = jest.fn()) {
    const timeouts = new Map<number, { callback: () => void; delay: number }>();
    let next = 0,
        clock = 0;
    const context: Record<string, unknown> = {
        fetch,
        Date: { now: () => clock },
        setTimeout: (callback: () => void, delay: number) => {
            timeouts.set(++next, { callback, delay });
            return next;
        },
        clearTimeout: (id: number) => timeouts.delete(id),
    };
    vm.runInNewContext(source, context);
    const connection = context.GatewayConnection as Connection;
    const fire = async () => {
        const [id, timeout] = [...timeouts][0];
        timeouts.delete(id);
        clock += timeout.delay;
        timeout.callback();
        await settle();
        await settle();
    };
    return {
        connection,
        timeouts,
        fire,
        advance: (ms: number) => (clock += ms),
    };
}

test('fetch network failures from every browser are classified as unreachable', async () => {
    for (const message of [
        'Failed to fetch',
        'NetworkError when attempting to fetch resource.',
        'Load failed',
    ]) {
        const { connection } = load(() => Promise.reject(new TypeError(message)));
        const error = await connection.send('/api/status').catch((e: Error) => e);
        expect(connection.isUnreachable(error)).toBe(true);
        expect((error as Error).message).toBe(connection.UNREACHABLE);
        expect((error as Error).message).not.toMatch(/fetch|NetworkError|Load failed/);
    }
});

test('an error the server returned is not unreachable and keeps its own message', async () => {
    const { connection } = load();
    const body = await connection.readJson(
        new Response(JSON.stringify({ error: 'The passwords do not match.' }), { status: 400 }),
    );
    expect(body.error).toBe('The passwords do not match.');
    expect(connection.isUnreachable(new Error('Sign in again'))).toBe(false);
    expect(connection.isUnreachable(undefined)).toBe(false);
});

test('a body that is not JSON never surfaces a parse error', async () => {
    const { connection } = load();
    // An error page from the server: the caller falls back to its own message.
    await expect(
        connection.readJson(new Response('<html>Internal</html>', { status: 500 })),
    ).resolves.toEqual({});
    // Nothing behind the address answering properly: treated as not responding.
    for (const status of [502, 503, 504]) {
        const error = await connection
            .readJson(new Response('Service Unavailable', { status }))
            .catch((e: Error) => e);
        expect(connection.isUnreachable(error)).toBe(true);
    }
    // A success with an unreadable body.
    const error = (await connection
        .readJson(new Response('<html>', { status: 200 }))
        .catch((e: Error) => e)) as Error;
    expect(connection.isUnreachable(error)).toBe(false);
    expect(error.message).not.toMatch(/JSON|token|Unexpected/);
    expect(error.message).toMatch(/reload/i);
    await expect(connection.readJson(new Response('', { status: 200 }))).resolves.toEqual({});
});

test('a connection dropped while the body is read is unreachable', async () => {
    const { connection } = load();
    const response = {
        ok: true,
        status: 200,
        text: () => Promise.reject(new TypeError('network error')),
    } as unknown as Response;
    const error = await connection.readJson(response).catch((e: Error) => e);
    expect(connection.isUnreachable(error)).toBe(true);
});

test('retry delays back off and stay capped', () => {
    const { connection } = load();
    const delays = Array.from({ length: 10 }, (_, i) => connection.retryDelay(i));
    expect(delays.slice(0, 5)).toEqual([2000, 4000, 8000, 16000, 30000]);
    expect(Math.max(...delays)).toBe(30000);
});

test('the banner is calm at first and says what to do once it has lasted a few minutes', () => {
    const { connection } = load();
    const early = connection.banner(10_000);
    expect(early.title).toBe('The gateway is not responding.');
    expect(early.detail).toMatch(/restarting or being updated/);
    expect(early.detail).toMatch(/reconnect automatically/);
    expect(early.detail).not.toMatch(/restart this computer/);
    const late = connection.banner(3 * 60_000);
    expect(late.detail).toMatch(/computer is on/);
    expect(late.detail).toMatch(/restart this computer/);
    expect(late.detail).toMatch(/reconnect automatically/);
});

test('the reconnector shows one banner, retries quietly with back-off and restores itself', async () => {
    let up = false;
    const probe = jest.fn(() =>
        up
            ? Promise.resolve()
            : Promise.reject(Object.assign(new Error('x'), { unreachable: true })),
    );
    const onRestore = jest.fn();
    const show = jest.fn();
    const { connection, timeouts, fire, advance } = load();
    const reconnector = connection.createReconnector({ probe, onRestore, show });

    reconnector.lost();
    reconnector.lost(); // a second failing request while offline adds nothing
    expect(reconnector.offline).toBe(true);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0][0].title).toBe('The gateway is not responding.');
    expect(timeouts.size).toBe(1);

    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
        delays.push([...timeouts.values()][0].delay);
        await fire();
    }
    expect(delays).toEqual([2000, 4000, 8000, 16000]);
    expect(probe).toHaveBeenCalledTimes(4);
    // Text unchanged, so screen readers are not told the same thing again.
    expect(show).toHaveBeenCalledTimes(1);

    advance(3 * 60_000);
    await fire();
    expect(show).toHaveBeenCalledTimes(2);
    expect(show.mock.calls[1][0].detail).toMatch(/restart this computer/);

    up = true;
    await fire();
    expect(reconnector.offline).toBe(false);
    expect(show).toHaveBeenLastCalledWith(null);
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(timeouts.size).toBe(0);
});

test('a probe answered with a server error counts as reachable', async () => {
    const probe = jest.fn(() => Promise.reject(new Error('Request failed (500)')));
    const onRestore = jest.fn();
    const { connection, fire } = load();
    const reconnector = connection.createReconnector({ probe, onRestore, show: jest.fn() });
    reconnector.lost();
    await fire();
    expect(reconnector.offline).toBe(false);
    expect(onRestore).toHaveBeenCalledTimes(1);
});

test('retryNow probes at once instead of waiting for the back-off', async () => {
    const probe = jest.fn(() => Promise.resolve());
    const onRestore = jest.fn();
    const { connection, timeouts } = load();
    const reconnector = connection.createReconnector({ probe, onRestore, show: jest.fn() });
    reconnector.retryNow(); // nothing to do while online
    expect(probe).not.toHaveBeenCalled();
    reconnector.lost();
    reconnector.retryNow();
    await settle();
    await settle();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(reconnector.offline).toBe(false);
    expect(timeouts.size).toBe(0);
});

test('a retry asked for by the page does not slow the automatic retries', async () => {
    const probe = jest.fn(() =>
        Promise.reject(Object.assign(new Error('x'), { unreachable: true })),
    );
    const { connection, timeouts } = load();
    const reconnector = connection.createReconnector({
        probe,
        onRestore: jest.fn(),
        show: jest.fn(),
    });
    reconnector.lost();
    for (let i = 0; i < 4; i++) {
        reconnector.retryNow();
        await settle();
        await settle();
    }
    expect(probe).toHaveBeenCalledTimes(4);
    expect([...timeouts.values()].map(t => t.delay)).toEqual([2000]);
});
