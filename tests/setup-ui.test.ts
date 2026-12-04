import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ui = path.join(__dirname, '../src/presentation/ui');
const connectionSource = fs.readFileSync(path.join(ui, 'connection.js'), 'utf8');
const source = fs.readFileSync(path.join(ui, 'setup/setup.js'), 'utf8');
const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise<void>(resolve => setImmediate(resolve));
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const status = {
    configured: false,
    completed: false,
    config: { mwl: {}, store: {} },
    addresses: [],
    progress: {},
};

function page(route: (url: string, init?: RequestInit) => Promise<Response>) {
    const element = () => ({
        hidden: true,
        textContent: '',
        innerHTML: '',
        inert: false,
        setAttribute() {},
        scrollIntoView() {},
        querySelector: () => null,
        append(...parts: (string | { textContent: string })[]) {
            this.textContent += parts
                .map(part => (typeof part === 'string' ? part : part.textContent))
                .join('');
        },
    });
    const [screen, notice, connection] = [element(), element(), element()];
    const elements: Record<string, ReturnType<typeof element>> = { screen, notice, connection };
    const events: Record<string, (event: unknown) => Promise<void>> = {};
    const timeouts = new Map<number, { callback: () => void; delay: number }>();
    let next = 0;
    const fetch = jest.fn(route);
    const context = vm.createContext({
        document: {
            getElementById: (id: string) => (elements[id] ??= element()),
            createElement: () => ({ textContent: '' }),
            querySelectorAll: () => [],
            addEventListener: (name: string, callback: (event: unknown) => Promise<void>) => {
                events[name] = callback;
            },
        },
        window: { addEventListener() {} },
        fetch,
        setInterval: () => 1,
        setTimeout: (callback: () => void, delay: number) => {
            timeouts.set(++next, { callback, delay });
            return next;
        },
        clearTimeout: (id: number) => timeouts.delete(id),
        structuredClone,
    });
    vm.runInContext(connectionSource, context);
    vm.runInContext(source, context);
    const click = (action: string) =>
        events.click({ target: { closest: () => ({ disabled: false, dataset: { action } }) } });
    const retry = async () => {
        const [id, timeout] = [...timeouts][0];
        timeouts.delete(id);
        timeout.callback();
        await settle();
    };
    return { screen, notice, connection, fetch, click, retry, timeouts };
}

test('setup that is not answering on open shows the banner and opens by itself once it answers', async () => {
    let up = false;
    const ui = page(async url => {
        if (!up) throw new TypeError('Failed to fetch');
        return url === '/api/session' ? json({ token: 't' }) : json(status);
    });
    await settle();
    expect(ui.connection.hidden).toBe(false);
    expect(ui.connection.textContent).toContain('The gateway is not responding.');
    expect(ui.notice.hidden).toBe(true);
    expect(ui.screen.innerHTML).not.toContain('Failed to fetch');

    up = true;
    await ui.retry();
    expect(ui.connection.hidden).toBe(true);
    expect(ui.screen.innerHTML).toContain('check this computer');
});

test('a step pressed while setup is not answering shows the banner, not "Failed to fetch"', async () => {
    let up = true;
    const ui = page(async url => {
        if (!up) throw new TypeError('Failed to fetch');
        return url === '/api/session' ? json({ token: 't' }) : json(status);
    });
    await settle();
    const before = ui.screen.innerHTML;
    up = false;
    await ui.click('computer');
    expect(ui.notice.textContent).toMatch(/^Not done: the gateway did not answer/);
    expect(ui.connection.hidden).toBe(false);
    // The step on screen is not redrawn, so nothing typed into it is lost.
    expect(ui.screen.innerHTML).toBe(before);
});

test('an error setup returned is still shown with its own message', async () => {
    const ui = page(async url =>
        url === '/api/session'
            ? json({ token: 't' })
            : url === '/api/status'
              ? json(status)
              : json({ error: 'Port 8080 is already in use.' }, 400),
    );
    await settle();
    await ui.click('computer');
    expect(ui.notice.hidden).toBe(false);
    expect(ui.notice.textContent).toBe('Port 8080 is already in use.');
    expect(ui.connection.hidden).toBe(true);
});

test('after setup restarts with a new session token, a step is sent again with the new token', async () => {
    let token = 'old';
    const ui = page(async (url, init) => {
        if (url === '/api/session') return json({ token });
        if (url === '/api/status') return json(status);
        const sent = new Headers(init?.headers).get('x-setup-token');
        return sent === token
            ? json([{ name: 'Disk', detail: 'ok', ok: true }])
            : json({ error: 'Reload setup before continuing.' }, 403);
    });
    await settle();
    token = 'new';
    await ui.click('computer');
    expect(ui.notice.hidden).toBe(true);
    expect(ui.screen.innerHTML).toContain('Disk');
    const computer = ui.fetch.mock.calls.filter(([url]) => url === '/api/computer');
    expect(computer).toHaveLength(2);
});
