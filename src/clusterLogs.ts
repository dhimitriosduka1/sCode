import * as path from 'path';

/**
 * How much of a log on the cluster is fetched: its last 10 MB, which is where
 * a job's outcome is, and little enough to arrive in seconds over SSH even when
 * the job wrote gigabytes.
 */
export const MAX_REMOTE_LOG_BYTES = 10 * 1024 * 1024;

export function formatByteSize(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** The line above a log that only its end is shown of. */
export function formatLogTruncationNotice(totalBytes: number, shownBytes: number = MAX_REMOTE_LOG_BYTES): string {
    return `[Showing the last ${formatByteSize(shownBytes)} of this ${formatByteSize(totalBytes)} log.]\n\n`;
}

/** Size of the bytes `readFile` returns for a remote log of `totalBytes`. */
export function computeDisplayedRemoteLogSize(totalBytes: number, maxBytes: number = MAX_REMOTE_LOG_BYTES): number {
    return totalBytes <= maxBytes
        ? totalBytes
        : maxBytes + Buffer.byteLength(formatLogTruncationNotice(totalBytes, maxBytes));
}

/**
 * Ensures a remote cluster path is absolute before placing it into a
 * `slurm-cluster://<alias>/<path>` URI (VS Code rejects relative paths when a
 * URI has an authority). Resolves relative paths against remote `homeDir` when
 * known; returns undefined otherwise.
 */
export function resolveRemoteClusterPath(normalizedPath: string, homeDir?: string): string | undefined {
    if (normalizedPath.startsWith('/')) {
        return normalizedPath;
    }
    if (homeDir && homeDir.startsWith('/')) {
        return path.posix.resolve(homeDir, normalizedPath);
    }
    return undefined;
}

/** How often logs open in editors are checked for new output. */
export const LOG_CHECK_INTERVAL_MS = 5_000;

/**
 * Logs over MAX_REMOTE_LOG_BYTES are checked only every this many rounds
 * (30 s): each change re-sends their last 10 MB.
 */
export const LARGE_LOG_CHECK_EVERY = 6;

/** A log's size and modification time, as last read. */
export interface LogVersion {
    size: number;
    mtimeMs: number;
}

/** Whether a log is checked in this round of checks. */
export function isLogCheckDue(read: LogVersion | undefined, round: number): boolean {
    return !read || read.size <= MAX_REMOTE_LOG_BYTES || round % LARGE_LOG_CHECK_EVERY === 0;
}

/** Whether an open log should be read again: it changed, or it was never read (e.g. opened before connecting). */
export function hasLogChanged(read: LogVersion | undefined, now: LogVersion): boolean {
    return !read || read.size !== now.size || read.mtimeMs !== now.mtimeMs;
}

/**
 * Short-lived key-value cache for remote file stats so a single open or poll
 * cycle (`preflightStat` → `stat` → `readFile`) reuses one SSH `stat` call.
 */
export class RecentStatCache<T> {
    private readonly entries = new Map<string, { value: T; fetchedAt: number }>();

    constructor(
        private readonly ttlMs: number,
        private readonly now: () => number = () => Date.now(),
    ) {}

    set(key: string, value: T): void {
        this.entries.set(key, { value, fetchedAt: this.now() });
    }

    get(key: string): T | undefined {
        const entry = this.entries.get(key);
        if (!entry) {
            return undefined;
        }
        if (this.now() - entry.fetchedAt >= this.ttlMs) {
            this.entries.delete(key);
            return undefined;
        }
        return entry.value;
    }

    /** Returns the cached entry if still fresh and removes it so the next cycle re-stats. */
    consume(key: string): T | undefined {
        const value = this.get(key);
        this.entries.delete(key);
        return value;
    }

    delete(key: string): void {
        this.entries.delete(key);
    }

    clear(): void {
        this.entries.clear();
    }

    prune(keepKeys: ReadonlySet<string>): void {
        for (const key of this.entries.keys()) {
            if (!keepKeys.has(key)) {
                this.entries.delete(key);
            }
        }
    }
}
