// Runs the gateway child for the launcher: one child at most, restarted after it exits, except
// while held. The certificate install holds it to restart it on purpose (stop, change
// config.json, start) without the retry loop starting a second child in between.
//
// A crash reaches launcher.log with what the child wrote to stderr (start-up failures, fatal
// errors). A crash loop does not flood it: the wait before the next start doubles from 5 s up
// to a minute, and the same failure again is logged as a count, at 2, 4, 8... times.
import type { ChildProcess } from 'child_process';
import { StringDecoder } from 'string_decoder';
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

export interface RetryTiming {
    // The longest wait between starts after repeated quick crashes.
    maxRetryMs: number;
    // A child that ran this long was healthy: the next crash starts the count again, and its
    // stderr is logged as it arrives instead of held for the crash report.
    healthyMs: number;
}

// Bounds on what one run's stderr can put in the log.
const KEPT_LINES = 40;
const LINE_CHARS = 1000;
const LIVE_LINES = 200;
// How long a crash report waits for the rest of stderr after the exit event.
const STDERR_GRACE_MS = 1000;

interface Failure {
    key: string;
    count: number;
    since: number;
}

export class ChildController implements GatewayControl {
    private child?: ChildProcess;
    private retry?: NodeJS.Timeout;
    private held = false;
    private stopping = false;
    private waiters: Array<() => void> = [];
    // Quick crashes in a row, for the wait before the next start.
    private quickFailures = 0;
    private lastFailure?: Failure;

    constructor(
        private readonly spawnChild: () => ChildProcess,
        private readonly logger: Pick<Logger, 'warn' | 'error' | 'info'>,
        private readonly retryMs = 5000,
        private readonly stopMs = 8000,
        private readonly stop_ = stopChild,
        private readonly timing: RetryTiming = { maxRetryMs: 60000, healthyMs: 60000 },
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
        const startedAt = Date.now();
        const output = new StderrTail(line => this.logger.warn(`Gateway error output: ${line}`));
        const healthy = setTimeout(() => output.goLive(), this.timing.healthyMs);
        healthy.unref?.();
        let stderrOpen = !!child.stderr;
        let reportCrash: (() => void) | undefined;
        if (child.stderr) {
            const decoder = new StringDecoder('utf8');
            child.stderr.on('data', (chunk: Buffer | string) =>
                output.write(typeof chunk === 'string' ? chunk : decoder.write(chunk)),
            );
            const ended = () => {
                stderrOpen = false;
                reportCrash?.();
            };
            child.stderr.once('end', ended);
            child.stderr.once('close', ended);
        }
        const gone = () => {
            clearTimeout(healthy);
            if (this.child !== child) return;
            this.child = undefined;
            const waiters = this.waiters;
            this.waiters = [];
            for (const resolve of waiters) resolve();
        };
        child.once('error', error => {
            gone();
            if (this.stopping || this.held) return;
            this.recordFailure(
                `error ${safeErrorDetail(error)}`,
                Date.now() - startedAt,
                delay =>
                    `Gateway could not start: ${safeErrorDetail(error)}. Check the installed runtime. Retrying in ${seconds(delay)} seconds.`,
                [],
            );
        });
        child.once('exit', (code, signal) => {
            gone();
            if (this.stopping) return;
            if (this.held) {
                this.logger.info('The gateway stopped for a certificate change.');
                return;
            }
            const uptime = Date.now() - startedAt;
            let reported = false;
            let grace: NodeJS.Timeout | undefined;
            const report = () => {
                if (reported) return;
                reported = true;
                clearTimeout(grace);
                const { lines, dropped, live } = output.finish();
                const status = `exit code ${code ?? 'none'} and signal ${signal ?? 'none'}`;
                const details = live
                    ? []
                    : lines.length === 0
                      ? [
                            'The gateway wrote no error output before it stopped. Its last lines are in gateway.log in the same folder.',
                        ]
                      : [
                            ...(dropped > 0
                                ? [`Gateway error output: (${dropped} earlier lines were not kept)`]
                                : []),
                            ...lines.map(line => `Gateway error output: ${line}`),
                        ];
                // A certificate restart can start the gateway again during the wait for stderr;
                // then there is no retry to announce.
                if (this.child || this.held) {
                    this.logger.warn(
                        `Gateway stopped with ${status} after ${seconds(uptime)} s. ${this.child ? 'It has been started again since.' : 'It is held stopped for a certificate change.'}`,
                    );
                    for (const line of details) this.logger.warn(line);
                    return;
                }
                this.recordFailure(
                    `exit ${status}\n${lines.join('\n')}`,
                    uptime,
                    delay =>
                        `Gateway stopped with ${status} after ${seconds(uptime)} s. Retrying in ${seconds(delay)} seconds.`,
                    details,
                );
            };
            if (!stderrOpen) {
                report();
                return;
            }
            // stderr can still hold the child's last words after the exit event.
            reportCrash = report;
            grace = setTimeout(report, STDERR_GRACE_MS);
        });
    }

    // Logs a crash and schedules the next start. The same failure as last time is logged as a
    // count at 2, 4, 8... times; anything else, or a crash after a healthy run, in full.
    private recordFailure(
        key: string,
        uptimeMs: number,
        headline: (delayMs: number) => string,
        details: string[],
    ): void {
        if (uptimeMs >= this.timing.healthyMs) {
            this.quickFailures = 0;
            this.lastFailure = undefined;
        }
        this.quickFailures++;
        const delay = Math.min(
            this.retryMs * 2 ** (this.quickFailures - 1),
            Math.max(this.retryMs, this.timing.maxRetryMs),
        );
        const last = this.lastFailure;
        if (last && last.key === key) {
            last.count++;
            if ((last.count & (last.count - 1)) === 0)
                this.logger.warn(
                    `The gateway stopped again with the same failure ${last.count} times since ${new Date(last.since).toISOString()}. Retrying in ${seconds(delay)} seconds.`,
                );
        } else {
            this.lastFailure = { key, count: 1, since: Date.now() };
            this.logger.warn(headline(delay));
            for (const line of details) this.logger.warn(line);
        }
        this.scheduleRetry(delay);
    }

    private scheduleRetry(delayMs: number): void {
        if (this.stopping || this.held || this.retry) return;
        this.retry = setTimeout(() => {
            this.retry = undefined;
            if (!this.held && !this.stopping && !this.child) this.launch();
        }, delayMs);
    }
}

function seconds(ms: number): number {
    return Math.round(ms / 1000);
}

// One run's stderr, split into lines. Until the run is healthy only the last KEPT_LINES lines
// are kept, for the crash report; after that each line is logged as it arrives, up to
// LIVE_LINES per run. Each line is cut to LINE_CHARS.
class StderrTail {
    private partial = '';
    private kept: string[] = [];
    private dropped = 0;
    private live = false;
    private liveCount = 0;

    constructor(private readonly log: (line: string) => void) {}

    write(text: string): void {
        const parts = (this.partial + text).split(/\r?\n/);
        this.partial = (parts.pop() ?? '').slice(0, LINE_CHARS);
        for (const line of parts) this.add(line);
    }

    goLive(): void {
        if (this.live) return;
        this.live = true;
        const held = this.kept;
        this.kept = [];
        this.dropped = 0;
        for (const line of held) this.emit(line);
    }

    finish(): { lines: string[]; dropped: number; live: boolean } {
        if (this.partial.trim()) this.add(this.partial);
        this.partial = '';
        return { lines: this.kept, dropped: this.dropped, live: this.live };
    }

    private add(raw: string): void {
        if (!raw.trim()) return;
        const line = raw.length > LINE_CHARS ? `${raw.slice(0, LINE_CHARS)} [cut]` : raw;
        if (this.live) {
            this.emit(line);
            return;
        }
        this.kept.push(line);
        if (this.kept.length > KEPT_LINES) {
            this.kept.shift();
            this.dropped++;
        }
    }

    private emit(line: string): void {
        this.liveCount++;
        if (this.liveCount <= LIVE_LINES) this.log(line);
        else if (this.liveCount === LIVE_LINES + 1)
            this.log('(further error output from this run is not logged)');
    }
}
