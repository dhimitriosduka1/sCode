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

export interface ArrayTaskRange {
    start: number;
    end: number;
    step: number;
}

/**
 * Parse a Slurm array task specification (`3`, `0-5`, `0-10:2`, `1,3-5%2`) into
 * normalized ranges without expanding them.
 */
export function parseArrayTaskRanges(taskList: string): ArrayTaskRange[] {
    const cleaned = taskList.trim().replace(/%\d+$/, '');
    if (!cleaned || !/^[\d,:-]+$/.test(cleaned)) {
        throw new RangeError(`Invalid Slurm array task list: ${taskList}`);
    }

    const ranges: ArrayTaskRange[] = [];
    for (const part of cleaned.split(',')) {
        const range = /^(\d+)(?:-(\d+)(?::(\d+))?)?$/.exec(part);
        if (!range) {
            throw new RangeError(`Invalid Slurm array task range: ${part}`);
        }

        const start = Number(range[1]);
        const rawEnd = Number(range[2] ?? range[1]);
        const step = Number(range[3] ?? 1);
        if (![start, rawEnd, step].every(Number.isSafeInteger) || rawEnd < start || step === 0) {
            throw new RangeError(`Invalid Slurm array task range: ${part}`);
        }

        // Normalize end to the last task index actually reached by the step
        const end = start + Math.floor((rawEnd - start) / step) * step;
        ranges.push({ start, end, step });
    }

    return ranges;
}

/** Extract the task ranges of an array row (`200_4`, `200_[0-3%2]`), or undefined for non-array / truncated IDs. */
export function extractRowTaskRanges(jobId: string): ArrayTaskRange[] | undefined {
    const id = jobId.trim();
    const single = /^\d+_(\d+)$/.exec(id);
    if (single) {
        const index = Number(single[1]);
        return Number.isSafeInteger(index) ? [{ start: index, end: index, step: 1 }] : undefined;
    }

    const bracketed = /^\d+_?\[([^\]]+)\]$/.exec(id);
    if (!bracketed) {
        return undefined;
    }

    try {
        return parseArrayTaskRanges(bracketed[1]);
    } catch {
        return undefined;
    }
}

export function rangeIncludesTask(range: ArrayTaskRange, task: number): boolean {
    return task >= range.start && task <= range.end && (task - range.start) % range.step === 0;
}

export function rangesIncludeTask(ranges: readonly ArrayTaskRange[], task: number): boolean {
    return ranges.some(range => rangeIncludesTask(range, task));
}

function extendedGcdBigInt(a: bigint, b: bigint): { gcd: bigint; x: bigint; y: bigint } {
    let oldR = a;
    let r = b;
    let oldS = 1n;
    let s = 0n;
    let oldT = 0n;
    let t = 1n;
    while (r !== 0n) {
        const q = oldR / r;
        [oldR, r] = [r, oldR - q * r];
        [oldS, s] = [s, oldS - q * s];
        [oldT, t] = [t, oldT - q * t];
    }
    return { gcd: oldR, x: oldS, y: oldT };
}

function singleRangesOverlap(a: ArrayTaskRange, b: ArrayTaskRange): boolean {
    const lo = Math.max(a.start, b.start);
    const hi = Math.min(a.end, b.end);
    if (lo > hi) {
        return false;
    }
    if (a.step === 1 && b.step === 1) {
        return true;
    }
    if (a.step === 1) {
        const offset = Math.max(0, lo - b.start);
        const first = b.start + Math.ceil(offset / b.step) * b.step;
        return first <= hi;
    }
    if (b.step === 1) {
        const offset = Math.max(0, lo - a.start);
        const first = a.start + Math.ceil(offset / a.step) * a.step;
        return first <= hi;
    }

    const aStart = BigInt(a.start);
    const bStart = BigInt(b.start);
    const aStep = BigInt(a.step);
    const bStep = BigInt(b.step);
    const loB = BigInt(lo);
    const hiB = BigInt(hi);
    const { gcd, x } = extendedGcdBigInt(aStep, bStep);
    const diff = bStart - aStart;
    if (diff % gcd !== 0n) {
        return false;
    }
    const mod = bStep / gcd;
    const k = (((diff / gcd) * x) % mod + mod) % mod;
    const lcm = (aStep / gcd) * bStep;
    const x0 = aStart + aStep * k;
    const first = loB + ((((x0 - loB) % lcm) + lcm) % lcm);
    return first <= hiB;
}

/** Whether two sets of array task ranges share at least one task index. */
export function rangesOverlap(a: readonly ArrayTaskRange[], b: readonly ArrayTaskRange[]): boolean {
    return a.some(ra => b.some(rb => singleRangesOverlap(ra, rb)));
}

const MAX_EXPLICIT_COVERAGE_POINTS = 10_000;

function singleRangeCoveredBy(target: ArrayTaskRange, cover: readonly ArrayTaskRange[]): boolean {
    if (cover.length === 0) {
        return false;
    }
    if (cover.some(c =>
        c.start <= target.start
        && c.end >= target.end
        && target.step % c.step === 0
        && (target.start - c.start) % c.step === 0
    )) {
        return true;
    }

    // Merge contiguous step-1 intervals in `cover` so split ranges like [0-2] + [3-5] cover [1-4]
    const contiguous = cover
        .filter(c => c.step === 1)
        .sort((x, y) => x.start - y.start);
    if (contiguous.length > 0) {
        let curStart = contiguous[0].start;
        let curEnd = contiguous[0].end;
        for (let i = 1; i < contiguous.length; i++) {
            if (contiguous[i].start <= curEnd + 1) {
                curEnd = Math.max(curEnd, contiguous[i].end);
            } else {
                if (curStart <= target.start && curEnd >= target.end) {
                    return true;
                }
                curStart = contiguous[i].start;
                curEnd = contiguous[i].end;
            }
        }
        if (curStart <= target.start && curEnd >= target.end) {
            return true;
        }
    }

    const total = Math.floor((target.end - target.start) / target.step) + 1;
    if (total > MAX_EXPLICIT_COVERAGE_POINTS) {
        return false;
    }
    for (let task = target.start; task <= target.end; task += target.step) {
        if (!rangesIncludeTask(cover, task)) {
            return false;
        }
    }
    return true;
}

/** Whether every task index in `target` is contained in `cover`. */
export function rangesCoveredBy(target: readonly ArrayTaskRange[], cover: readonly ArrayTaskRange[]): boolean {
    return target.length > 0 && target.every(range => singleRangeCoveredBy(range, cover));
}

/** Extract the raw task list from an array row (`200_4` -> `4`, `200_[0-3%2]` -> `0-3`), or undefined for non-array / truncated IDs. */
export function readArrayTaskList(jobId: string): string | undefined {
    const match = /^\d+(?:_(\d+)|_?\[([\d,:-]+)(?:%\d+)?\])$/.exec(jobId.trim());
    return match?.[1] ?? match?.[2];
}

/** Build a Slurm array task or range job ID (`200_4` or `200_[0-3%2]`). */
export function formatArrayTaskJobId(baseJobId: string, taskList: string, throttle: string = ''): string {
    const cleaned = taskList.trim().replace(/%\d+$/, '');
    return /^\d+$/.test(cleaned) ? `${baseJobId}_${cleaned}` : `${baseJobId}_[${cleaned}${throttle}]`;
}

/** Return the minimum and maximum reachable task index across normalized ranges. */
export function getArrayTaskBounds(ranges: readonly ArrayTaskRange[]): { minIndex: number; maxIndex: number } | undefined {
    if (ranges.length === 0) {
        return undefined;
    }
    let minIndex = Infinity;
    let maxIndex = -Infinity;
    for (const range of ranges) {
        if (range.start < minIndex) {
            minIndex = range.start;
        }
        if (range.end > maxIndex) {
            maxIndex = range.end;
        }
    }
    return { minIndex, maxIndex };
}

export interface ArrayTaskInputValidationOptions {
    bounds?: { minIndex: number; maxIndex: number } | null;
    allowedRanges?: readonly ArrayTaskRange[];
    allowedLabel?: string;
}

/**
 * Shared validator for Cancel, Hold, and Release array-task pickers.
 * Supports single indices (`3`), ranges (`0-10`), stepped ranges (`0-10:2`),
 * and comma-separated lists mixing any of them (`0-2,5,8-12:2`), while checking
 * stepped bounds, overlaps/duplicates, and optional row-level membership without
 * expanding huge ranges.
 */
export function validateArrayTaskInput(
    value: string,
    options?: ArrayTaskInputValidationOptions,
): string | undefined {
    const trimmed = value.trim();
    if (!trimmed) {
        return 'Enter an index (3), a range (0-10), a stepped range (0-10:2), or a list (0-2,5,8-12:2)';
    }
    if (!/^\d+(?:-\d+(?::\d+)?)?(?:,\d+(?:-\d+(?::\d+)?)?)*$/.test(trimmed)) {
        return 'Invalid format. Use an index (3), range (0-10), stepped range (0-10:2), or list (0-2,5,8-12:2)';
    }

    const ranges: ArrayTaskRange[] = [];
    for (const part of trimmed.split(',')) {
        const match = /^(\d+)(?:-(\d+)(?::(\d+))?)?$/.exec(part);
        if (!match) {
            return 'Invalid format. Use an index (3), range (0-10), stepped range (0-10:2), or list (0-2,5,8-12:2)';
        }
        const start = Number(match[1]);
        const rawEnd = Number(match[2] ?? match[1]);
        const step = Number(match[3] ?? 1);
        if (![start, rawEnd, step].every(Number.isSafeInteger)) {
            return 'Index or step is too large';
        }
        if (rawEnd < start) {
            return 'Start index must be less than or equal to end index';
        }
        if (step <= 0) {
            return 'Step must be a positive number';
        }
        const end = start + Math.floor((rawEnd - start) / step) * step;
        ranges.push({ start, end, step });
    }

    for (let i = 0; i < ranges.length; i++) {
        for (let j = i + 1; j < ranges.length; j++) {
            if (singleRangesOverlap(ranges[i], ranges[j])) {
                return 'Duplicate or overlapping indices detected';
            }
        }
    }

    if (options?.allowedRanges && options.allowedRanges.length > 0) {
        if (!rangesCoveredBy(ranges, options.allowedRanges)) {
            return options.allowedLabel
                ? `Selected indices must be within ${options.allowedLabel}`
                : 'One or more selected indices are not available in this row';
        }
        return undefined;
    }

    if (options?.bounds) {
        const { minIndex, maxIndex } = options.bounds;
        if (ranges.some(range => range.start < minIndex || range.end > maxIndex)) {
            return `Indices must be within the array range ${minIndex}-${maxIndex}`;
        }
    }

    return undefined;
}

const MAX_EXPANDED_TASK_INDICES = 100_000;

/** Expand normalized array ranges into sorted unique indices, or undefined if the set exceeds `maxIndices`. */
export function expandArrayTaskIndices(
    ranges: readonly ArrayTaskRange[],
    maxIndices: number = MAX_EXPANDED_TASK_INDICES,
): number[] | undefined {
    let total = 0;
    for (const range of ranges) {
        total += Math.floor((range.end - range.start) / range.step) + 1;
        if (total > maxIndices) {
            return undefined;
        }
    }
    const indices = new Set<number>();
    for (const range of ranges) {
        for (let index = range.start; index <= range.end; index += range.step) {
            indices.add(index);
        }
    }
    return [...indices].sort((a, b) => a - b);
}

/** Return the indices in `source` not present in `remove`, or undefined if `source` is too large to expand. */
export function subtractArrayTaskRanges(
    source: readonly ArrayTaskRange[],
    remove: readonly ArrayTaskRange[],
): number[] | undefined {
    const expanded = expandArrayTaskIndices(source);
    if (!expanded) {
        return undefined;
    }
    return expanded.filter(index => !rangesIncludeTask(remove, index));
}

/** Compress task indices into Slurm range notation (`0-2,5,7-9`). */
export function formatCompressedArrayTaskList(indices: readonly number[]): string {
    const uniqueSorted = [...new Set(indices)].sort((a, b) => a - b);
    if (uniqueSorted.length === 0) {
        return '';
    }
    const parts: string[] = [];
    let rangeStart = uniqueSorted[0];
    let prev = uniqueSorted[0];
    for (let i = 1; i < uniqueSorted.length; i++) {
        const cur = uniqueSorted[i];
        if (cur === prev + 1) {
            prev = cur;
        } else {
            parts.push(rangeStart === prev ? String(rangeStart) : `${rangeStart}-${prev}`);
            rangeStart = cur;
            prev = cur;
        }
    }
    parts.push(rangeStart === prev ? String(rangeStart) : `${rangeStart}-${prev}`);
    return parts.join(',');
}

function countArrayTasks(jobId: string, taskListStart: number): number {
    // The optional % suffix limits concurrent tasks. Slurm prints disjoint ranges.
    const taskList = /^([\d,:-]+)(?:%\d+)?\]$/.exec(jobId.slice(taskListStart))?.[1];
    if (!taskList) {
        throw new RangeError(`Incomplete or invalid Slurm array job ID: ${jobId}`);
    }

    let count = 0;
    for (const { start, end, step } of parseArrayTaskRanges(taskList)) {
        count += Math.floor((end - start) / step) + 1;
    }

    return count;
}
