import { getHistoryStateInfo, HistoryJob } from './slurmService';
import { countJobsBestEffort, formatDisplayJobId } from './jobCount';

export interface HistoryDateGroup {
    key: string;
    label: string;
    jobs: HistoryJob[];
}

export function groupHistoryJobsByEndDate(jobs: HistoryJob[], now: Date = new Date()): HistoryDateGroup[] {
    const groups = new Map<string, HistoryJob[]>();

    for (const job of jobs) {
        const date = getHistoryJobDate(job);
        const key = date ? formatDateKey(date) : 'unknown';
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key)?.push(job);
    }

    return Array.from(groups.entries()).map(([key, groupedJobs]) => ({
        key,
        label: formatHistoryDateGroupLabel(key, countJobsBestEffort(groupedJobs.map(job => job.jobId)), now),
        jobs: groupedJobs,
    }));
}

export function formatHistoryJobDescription(job: HistoryJob, now: Date = new Date()): string {
    const stateInfo = getHistoryStateInfo(job.state, job.exitCode);
    const parts = [
        formatDisplayJobId(job.jobId),
        stateInfo.description,
        `ended ${formatHistoryEndedLabel(job.endTime, now)}`,
        formatElapsedTime(job.elapsed),
    ].filter(part => part && part !== 'N/A');

    return parts.join(' • ');
}

/** Whether a job matches a Job History search: its name, ID, or how it ended (`timeout`, `out of memory`). */
export function matchesHistorySearch(job: HistoryJob, searchFilter: string): boolean {
    const filter = searchFilter.trim().toLowerCase();
    if (!filter) {
        return true;
    }
    // Only the state's first word: "CANCELLED by 1000" ends in a user ID that digits of a job ID would match
    const state = job.state.split(' ')[0];
    return [job.name, job.jobId, state, getHistoryStateInfo(job.state, job.exitCode).description]
        .some(field => field.toLowerCase().includes(filter));
}

/**
 * How long a job ran, with the time limit it asked for when that is a
 * duration (`03:58:12 of 04:00:00`), so a run that nearly hit it shows.
 */
export function formatHistoryElapsed(elapsed: string, timeLimit: string): string {
    return parseElapsedSeconds(timeLimit) === undefined ? elapsed : `${elapsed} of ${timeLimit}`;
}

/** What an active search left of the history; undefined without one. */
export function formatHistorySearchMessage(searchFilter: string, matchingJobs: number, totalJobs: number): string | undefined {
    return searchFilter
        ? `Search "${searchFilter}": ${matchingJobs} of ${totalJobs} job${totalJobs === 1 ? '' : 's'}`
        : undefined;
}

export function normalizeHistoryDays(value: number): number {
    if (!Number.isFinite(value)) {
        return 7;
    }

    return Math.max(1, Math.min(365, Math.floor(value)));
}

function getHistoryJobDate(job: HistoryJob): Date | undefined {
    return parseHistoryDate(job.endTime) ?? parseHistoryDate(job.startTime);
}

function formatHistoryDateGroupLabel(key: string, jobCount: number, now: Date): string {
    const suffix = `(${jobCount})`;
    if (key === 'unknown') {
        return `Unknown date ${suffix}`;
    }

    const date = parseHistoryDate(key);
    if (!date) {
        return `${key} ${suffix}`;
    }

    if (isSameDate(date, now)) {
        return `Today ${suffix}`;
    }

    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (isSameDate(date, yesterday)) {
        return `Yesterday ${suffix}`;
    }

    const label = date.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    });
    return `${label} ${suffix}`;
}

function formatHistoryEndedLabel(endTime: string, now: Date): string {
    const date = parseHistoryDate(endTime);
    if (!date) {
        return 'N/A';
    }

    const time = date.toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });

    if (isSameDate(date, now)) {
        return time;
    }

    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (isSameDate(date, yesterday)) {
        return `yesterday ${time}`;
    }

    const day = date.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
    });
    return `${day} ${time}`;
}

function formatElapsedTime(elapsed: string): string {
    const seconds = parseElapsedSeconds(elapsed);
    if (seconds === undefined) {
        return elapsed;
    }

    if (seconds < 60) {
        return `${seconds}s`;
    }

    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
        return `${minutes}m`;
    }

    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    if (hours < 24) {
        return remainingMinutes > 0 ? `${hours}h${remainingMinutes}m` : `${hours}h`;
    }

    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return remainingHours > 0 ? `${days}d${remainingHours}h` : `${days}d`;
}

function parseElapsedSeconds(elapsed: string): number | undefined {
    if (!elapsed || elapsed === 'N/A' || elapsed === 'Unknown') {
        return undefined;
    }

    let days = 0;
    let timePart = elapsed;
    if (elapsed.includes('-')) {
        const [dayPart, rest] = elapsed.split('-');
        days = parseInt(dayPart, 10) || 0;
        timePart = rest;
    }

    const parts = timePart.split(':').map(part => parseInt(part, 10));
    if (parts.some(part => Number.isNaN(part))) {
        return undefined;
    }

    if (parts.length === 3) {
        return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
    }

    if (parts.length === 2) {
        return days * 86400 + parts[0] * 60 + parts[1];
    }

    if (parts.length === 1) {
        return days * 86400 + parts[0];
    }

    return undefined;
}

function formatDateKey(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function parseHistoryDate(value: string): Date | undefined {
    if (!value || value === 'N/A' || value === 'Unknown') {
        return undefined;
    }

    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

function isSameDate(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate();
}
