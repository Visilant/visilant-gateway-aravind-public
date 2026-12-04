// Runs the gateway child for the launcher: one child at most, restarted 5 s after it exits,
// except while held. The certificate install holds it to restart it on purpose (stop, change
// config.json, start) without the retry loop starting a second child in between.
import type { ChildProcess } from 'child_process';
import type { Logger } from '../infrastructure/logger';
import { safeErrorDetail } from './safe-error';
import { stopChild } from './child-stop';

export interface GatewayControl {
    start(): void;
    stop(): Promise<void>;
    restart(): Promise<void>;
    // Resolves when the child running now exits (at once when none runs).
    exited(): Promise<void>;
}

export class ChildController implements GatewayControl {
    private child?: ChildProcess;
    private retry?: NodeJS.Timeout;
    private held = false;
    private stopping = false;
    private waiters: Array<() => void> = [];

    constructor(
        private readonly spawnChild: () => ChildProcess,
        private readonly logger: Pick<Logger, 'warn' | 'error' | 'info'>,
        private readonly retryMs = 5000,
        private readonly stopMs = 8000,
        private readonly stop_ = stopChild,
    ) {}

    get running(): boolean {
        return !!this.child;
    }

    // Launches the child unless one runs. Clears the hold.
    start(): void {
        this.held = false;
        if (this.stopping || this.child) return;
        this.cancelRetry();
        this.launch();
    }

    // Holds the child stopped: no retry until start(). Resolves when no child process exists.
    async stop(): Promise<void> {
        this.held = true;
        this.cancelRetry();
        const running = this.child;
        if (!running) return;
        const gone = this.exited();
        const outcome = await this.stop_(running, this.stopMs);
        if (outcome === 'killed')
            this.logger.warn(
                'The gateway did not stop within 8 seconds and was ended. Its next start reports an unclean shutdown.',
            );
        await gone;
    }

    async restart(): Promise<void> {
        await this.stop();
        this.start();
    }

    exited(): Promise<void> {
        if (!this.child) return Promise.resolve();
        return new Promise(resolve => this.waiters.push(resolve));
    }

    // The launcher is ending: never start again. Returns the running child, if any.
    shutdown(): ChildProcess | undefined {
        this.stopping = true;
        this.cancelRetry();
        return this.child;
    }

    private cancelRetry(): void {
        if (this.retry) clearTimeout(this.retry);
        this.retry = undefined;
    }

    private launch(): void {
        const child = this.spawnChild();
        this.child = child;
        const gone = () => {
            if (this.child !== child) return;
            this.child = undefined;
            const waiters = this.waiters;
            this.waiters = [];
            for (const resolve of waiters) resolve();
        };
        child.once('error', error => {
            gone();
            if (this.stopping || this.held) return;
            this.logger.error(
                `Gateway could not start: ${safeErrorDetail(error)}. Check the installed runtime. Retrying in five seconds.`,
            );
            this.scheduleRetry();
        });
        child.once('exit', (code, signal) => {
            gone();
            if (this.stopping) return;
            if (this.held) {
                this.logger.info('The gateway stopped for a certificate change.');
                return;
            }
            this.logger.warn(
                `Gateway stopped with exit code ${code ?? 'none'} and signal ${signal ?? 'none'}. Retrying in five seconds. Details are in the logs folder.`,
            );
            this.scheduleRetry();
        });
    }

    private scheduleRetry(): void {
        if (this.stopping || this.held || this.retry) return;
        this.retry = setTimeout(() => {
            this.retry = undefined;
            if (!this.held && !this.stopping && !this.child) this.launch();
        }, this.retryMs);
    }
}
