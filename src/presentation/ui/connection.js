// Shared by the setup wizard and the operator dashboard. Tells "nothing answered" apart from an
// error the server returned, so a person never sees a browser's raw fetch or JSON error, and
// retries quietly until the gateway answers again.
(() => {
    'use strict';
    const UNREACHABLE =
        'The gateway is not responding. It may be restarting or being updated. This page will reconnect automatically.';
    // After this long the banner also says what to check.
    const LASTING_MS = 2 * 60 * 1000;
    const DELAYS = [2000, 4000, 8000, 16000, 30000];
    // Shown where a save or action was attempted, so it is clear it did not happen.
    const NOT_DONE = 'Not done: the gateway did not answer. Try again once it is back.';

    // Nothing answered: the process is stopped, restarting, or the connection dropped.
    class UnreachableError extends Error {
        constructor() {
            super(UNREACHABLE);
            this.name = 'UnreachableError';
            this.unreachable = true;
        }
    }

    const isUnreachable = error => Boolean(error && error.unreachable === true);

    // fetch only rejects when no response arrived (TypeError: "Failed to fetch",
    // "NetworkError…", "Load failed") or the request was aborted.
    async function send(url, init) {
        try {
            return await fetch(url, init);
        } catch {
            throw new UnreachableError();
        }
    }

    // Reads a JSON body. A body that is not JSON never reaches the screen as a parse error:
    // an error status returns {} so the caller uses its own message, a 502/503/504 means
    // nothing behind the address is answering, and a success the page cannot read asks for a
    // reload.
    async function readJson(response) {
        let text;
        try {
            text = await response.text();
        } catch {
            throw new UnreachableError();
        }
        if (!text) return {};
        try {
            return JSON.parse(text);
        } catch {
            if ([502, 503, 504].includes(response.status)) throw new UnreachableError();
            if (!response.ok) return {};
            const error = new Error(
                'The gateway sent an answer this page could not read. Reload the page.',
            );
            error.status = response.status;
            throw error;
        }
    }

    const retryDelay = attempt => DELAYS[Math.min(attempt, DELAYS.length - 1)];

    function banner(elapsedMs) {
        return {
            title: 'The gateway is not responding.',
            detail:
                elapsedMs < LASTING_MS
                    ? 'It may be restarting or being updated. This page will reconnect automatically.'
                    : 'This has lasted a few minutes. Check that this computer is on and the gateway is running, or restart this computer. This page will reconnect automatically.',
        };
    }

    // One banner for the whole page. lost() is safe to call from every failing request;
    // probe() is retried with back-off until it settles with any answer from the server.
    function createReconnector({ probe, onRestore, show }) {
        let offline = false,
            since = 0,
            attempt = 0,
            timer,
            probing = false,
            shown = '';
        const display = value => {
            const key = value ? value.title + value.detail : '';
            if (key === shown) return;
            shown = key;
            show(value);
        };
        // A retry asked for by retryNow() does not move the back-off on.
        const schedule = (advance = true) => {
            clearTimeout(timer);
            const delay = retryDelay(advance ? attempt++ : Math.max(0, attempt - 1));
            timer = setTimeout(() => void tick(), delay);
        };
        async function tick(manual = false) {
            if (!offline || probing) return;
            clearTimeout(timer);
            timer = undefined;
            probing = true;
            try {
                await probe();
            } catch (error) {
                if (isUnreachable(error)) {
                    probing = false;
                    display(banner(Date.now() - since));
                    schedule(!manual);
                    return;
                }
                // The server answered, if with an error: it is reachable again.
            }
            probing = false;
            offline = false;
            display(null);
            await onRestore();
        }
        return {
            lost() {
                if (offline) return;
                offline = true;
                since = Date.now();
                attempt = 0;
                display(banner(0));
                schedule();
            },
            retryNow() {
                if (offline) void tick(true);
            },
            get offline() {
                return offline;
            },
        };
    }

    // Writes the banner into a role="status" element that the page already has.
    function render(element, value) {
        element.hidden = !value;
        element.textContent = '';
        if (!value) return;
        const title = document.createElement('strong');
        title.textContent = value.title;
        element.append(title, ' ' + value.detail);
    }

    globalThis.GatewayConnection = {
        UNREACHABLE,
        NOT_DONE,
        UnreachableError,
        isUnreachable,
        send,
        readJson,
        retryDelay,
        banner,
        createReconnector,
        render,
    };
})();
