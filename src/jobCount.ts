/** Count jobs represented by complete Slurm job IDs, including compressed array rows. */
export function countJobs(jobIds: Iterable<string>): number {
    let total = 0;

    for (const jobId of jobIds) {
        const id = jobId.trim();
        const prefix = /^\d+_?\[/.exec(id);
        total += prefix ? countArrayTasks(id, prefix[0].length) : 1;
    }

    return total;
}

/**
 * Like `countJobs`, but falls back to counting an unparseable or truncated
 * array ID as 1 row rather than throwing, so one unexpected cluster job ID
 * cannot break an entire view.
 */
export function countJobsBestEffort(jobIds: Iterable<string>): number {
    let total = 0;

    for (const jobId of jobIds) {
        try {
            total += countJobs([jobId]);
        } catch {
            total += 1;
        }
    }

    return total;
}

const DEFAULT_DISPLAY_JOB_ID_MAX_LENGTH = 32;

/**
 * Abbreviates unusually long bracketed array IDs for single-line sidebar rows
 * so trailing details (queued time, pending reason, state) stay visible.
 */
export function formatDisplayJobId(jobId: string, maxLength: number = DEFAULT_DISPLAY_JOB_ID_MAX_LENGTH): string {
    const id = jobId.trim();
    if (id.length <= maxLength) {
        return id;
    }

    const match = /^(\d+_?\[)([^\]]+?)(%\d+)?\]$/.exec(id);
    if (!match) {
        return id;
    }

    const [, prefix, tasks, throttle = ''] = match;
    const suffix = `…${throttle}]`;
    const budget = maxLength - prefix.length - suffix.length;
    if (budget <= 0) {
        return `${prefix}${suffix}`;
    }

    // Prefer breaking after a comma so we don't cut a task index in half
    const slice = tasks.slice(0, budget);
    const lastComma = slice.lastIndexOf(',');
    const kept = lastComma > 0 ? slice.slice(0, lastComma + 1) : slice.replace(/[,:-]$/, '');
    return `${prefix}${kept}${suffix}`;
}

function countArrayTasks(jobId: string, taskListStart: number): number {
    // The optional % suffix limits concurrent tasks. Slurm prints disjoint ranges.
    const taskList = /^([\d,:-]+)(?:%\d+)?\]$/.exec(jobId.slice(taskListStart))?.[1];
    if (!taskList) {
        throw new RangeError(`Incomplete or invalid Slurm array job ID: ${jobId}`);
    }

    let count = 0;
    for (const part of taskList.split(',')) {
        const range = /^(\d+)(?:-(\d+)(?::(\d+))?)?$/.exec(part);
        if (!range) {
            throw new RangeError(`Invalid Slurm array task range: ${part}`);
        }

        const start = Number(range[1]);
        const end = Number(range[2] ?? range[1]);
        const step = Number(range[3] ?? 1);
        if (![start, end, step].every(Number.isSafeInteger) || end < start || step === 0) {
            throw new RangeError(`Invalid Slurm array task range: ${part}`);
        }

        count += Math.floor((end - start) / step) + 1;
    }

    return count;
}
