import {
    calculateProgress,
    calculateRemainingSeconds,
    canUserReleaseJob,
    formatDuration,
    formatRemainingTime,
    formatStartTime,
    generateProgressBar,
    getPendingReasonCodes,
    getPendingReasonInfo,
    getStateDescription,
    isAdminHold,
    isJobHeld,
    isMixedCategoryArrayRow,
    isNearTimeLimit,
    isNeverRunReason,
    SlurmJob,
} from './slurmService';

import type { DependencyStatus, QueueDependencies } from './jobDependencies';
import { extractRowTaskRanges, formatDisplayJobId } from './jobCount';

export interface SlurmJobRowParts {
    label: string;
    description: string;
}

/** `dependency` is what the rest of the queue says about the job's dependency, for pending jobs. */
export function getSlurmJobRowParts(job: SlurmJob, dependency?: DependencyStatus): SlurmJobRowParts {
    if (job.state === 'R') {
        const progress = calculateProgress(job.time, job.timeLimit);
        if (progress >= 0) {
            const label = `${job.name}  ${job.jobId}`;
            // Close to the wall clock the percentage stops being the number
            // worth reading: what matters is how long is left to checkpoint or
            // requeue. The bar still carries the proportion, so the percentage
            // gives up its slot rather than crowding in beside it.
            const remaining = isNearTimeLimit(job)
                ? formatRemainingTime(calculateRemainingSeconds(job.time, job.timeLimit))
                : undefined;

            return {
                label,
                description: generateProgressBar(progress, 8, remaining),
            };
        }

        return {
            label: job.name,
            description: `${job.jobId} • ${job.time}`,
        };
    }

    return {
        label: job.name,
        description: createStandardJobDescription(job, dependency),
    };
}

export type StatusCategory = 'running' | 'pending' | 'held' | 'neverRuns' | 'completing' | 'other';

export const STATUS_CATEGORY_ORDER: readonly StatusCategory[] = [
    'running',
    'pending',
    'held',
    'neverRuns',
    'completing',
    'other',
];

/**
 * Assign a job to its My Jobs category.
 * For pending jobs, Never Runs takes precedence over Held because releasing a
 * job whose dependency can never be met still would not allow it to start.
 */
export function getJobStatusCategory(
    job: Pick<SlurmJob, 'state' | 'pendingReason'>,
    dependency?: DependencyStatus,
): StatusCategory {
    if (job.state === 'R' || job.state === 'CF') {
        return 'running';
    }
    if (job.state === 'PD') {
        if (dependency?.kind === 'never' || isNeverRunReason(job.pendingReason)) {
            return 'neverRuns';
        }
        if (isJobHeld(job.pendingReason)) {
            // An unsplit mixed array row like `Priority,JobHeldUser` contains non-held tasks too;
            // keep it out of Held so held-only actions do not treat the whole row as held.
            const codes = getPendingReasonCodes(job.pendingReason);
            if (codes.length < 2 || codes.every(isJobHeld)) {
                return 'held';
            }
        }
        return 'pending';
    }
    if (job.state === 'CG') {
        return 'completing';
    }
    return 'other';
}

export function groupJobsByStatusCategory(
    jobs: readonly SlurmJob[],
    dependencies?: Pick<QueueDependencies, 'describe'>,
): Record<StatusCategory, SlurmJob[]> {
    const grouped: Record<StatusCategory, SlurmJob[]> = {
        running: [],
        pending: [],
        held: [],
        neverRuns: [],
        completing: [],
        other: [],
    };
    for (const job of jobs) {
        grouped[getJobStatusCategory(job, dependencies?.describe(job))].push(job);
    }
    return grouped;
}

/**
 * Whether a status category row should appear in My Jobs:
 * Running and Pending stay visible at (0) whenever no search filter is active
 * (including when the queue is empty); Held, Never Runs, Completing, Other,
 * and search results only show non-empty groups.
 */
export function shouldShowStatusCategory(
    category: StatusCategory,
    jobCount: number,
    hasSearchFilter: boolean,
): boolean {
    if (jobCount > 0) {
        return true;
    }
    return !hasSearchFilter && (category === 'running' || category === 'pending');
}

const CATEGORY_SEARCH_LABELS: Record<StatusCategory, string> = {
    running: 'Running',
    pending: 'Pending',
    held: 'Held',
    neverRuns: 'Never Runs',
    completing: 'Completing',
    other: 'Other',
};

/** Whether an active job matches a My Jobs search: its name, ID, state/category, or pending reason. */
export function matchesActiveJobSearch(
    job: SlurmJob,
    searchFilter: string,
    dependency?: DependencyStatus,
): boolean {
    const query = searchFilter.trim().toLowerCase();
    if (!query) {
        return true;
    }
    const reasonInfo = getPendingReasonInfo(job.pendingReason);
    const categoryLabel = CATEGORY_SEARCH_LABELS[getJobStatusCategory(job, dependency)];
    const fields = [
        job.name,
        job.jobId,
        job.state,
        getStateDescription(job.state),
        categoryLabel,
        reasonInfo?.code,
        reasonInfo?.label,
    ];
    return fields.some(field => field !== undefined && field.toLowerCase().includes(query));
}

/** Header note on Running when any running job is close to its wall-clock limit. */
export function describeEndingSoonCount(count: number): string | undefined {
    return count > 0 ? `${count} ending soon` : undefined;
}

/**
 * Order a category's jobs for display. Running pins near-time-limit jobs to
 * the top (soonest to end first), then sorts newest-first by job ID like every
 * other category.
 */
export function sortCategoryJobs(category: StatusCategory, jobs: readonly SlurmJob[]): SlurmJob[] {
    const sorted = [...jobs];
    sorted.sort((a, b) => {
        if (category === 'running') {
            const aNear = isNearTimeLimit(a);
            const bNear = isNearTimeLimit(b);
            if (aNear !== bNear) {
                return aNear ? -1 : 1;
            }
            if (aNear && bNear) {
                const diff = calculateRemainingSeconds(a.time, a.timeLimit)
                    - calculateRemainingSeconds(b.time, b.timeLimit);
                if (diff !== 0) {
                    return diff;
                }
            }
        }
        const baseDiff = parseInt(b.jobId, 10) - parseInt(a.jobId, 10);
        if (baseDiff !== 0) {
            return baseDiff;
        }
        const aTask = extractRowTaskRanges(a.jobId)?.[0]?.start;
        const bTask = extractRowTaskRanges(b.jobId)?.[0]?.start;
        if (aTask !== undefined && bTask !== undefined) {
            return aTask - bTask;
        }
        return a.jobId.localeCompare(b.jobId);
    });
    return sorted;
}

/** Match count description shown on the active search filter row in My Jobs and Job History. */
export function formatSearchMatchSummary(matchingJobs: number, totalJobs: number): string {
    if (matchingJobs === 0) {
        return 'No matching jobs';
    }
    return `${matchingJobs} of ${totalJobs} job${totalJobs === 1 ? '' : 's'}`;
}

export interface CategorySelection<T extends Pick<SlurmJob, 'jobId'>> {
    /** The jobs to act on: the checked subset if any job in the category is checked, otherwise all category jobs. */
    targets: T[];
    /** True when operating on a checked subset rather than the entire category. */
    usingSelection: boolean;
}

/**
 * Scope a category header action to the checked jobs within that category,
 * falling back to all jobs in the category when none of its jobs are checked.
 */
export function selectCategoryActionJobs<T extends Pick<SlurmJob, 'jobId'>>(
    categoryJobs: readonly T[],
    checkedJobIds: ReadonlySet<string>,
): CategorySelection<T> {
    if (checkedJobIds.size > 0) {
        const selected = categoryJobs.filter(job => checkedJobIds.has(job.jobId));
        if (selected.length > 0) {
            return { targets: selected, usingSelection: true };
        }
    }
    return { targets: [...categoryJobs], usingSelection: false };
}

/**
 * Separate unsplit mixed-category array rows (which only appear when `squeue -r`
 * fails) from rows safe for category-level batch actions (Cancel/Hold/Release).
 */
export function partitionSafeCategoryActionRows<T extends Pick<SlurmJob, 'jobId' | 'state' | 'pendingReason'>>(
    jobs: readonly T[],
): { actionable: T[]; skipped: T[] } {
    const actionable: T[] = [];
    const skipped: T[] = [];
    for (const job of jobs) {
        if (isMixedCategoryArrayRow(job)) {
            skipped.push(job);
        } else {
            actionable.push(job);
        }
    }
    return { actionable, skipped };
}

/**
 * Context value for a status category header, driving inline and right-click
 * actions in package.json.
 */
export function getCategoryContextValue(
    category: StatusCategory,
    jobs: readonly Pick<SlurmJob, 'pendingReason'>[],
): string {
    if (jobs.length === 0) {
        return 'statusCategory';
    }
    switch (category) {
        case 'running':
            return 'statusCategoryRunning';
        case 'pending':
            return 'statusCategoryPending';
        case 'held':
            return jobs.some(job => canUserReleaseJob(job.pendingReason))
                ? 'statusCategoryHeldReleasable'
                : 'statusCategoryHeld';
        case 'neverRuns':
            return 'statusCategoryNeverRuns';
        default:
            return 'statusCategory';
    }
}

/**
 * Context value for a job row in My Jobs, distinguishing pending, user-held,
 * admin-held, and never-run jobs (plus array variants) so Hold/Release buttons
 * are only shown when the user can meaningfully perform them.
 */
export function getJobContextValue(
    job: Pick<SlurmJob, 'jobId' | 'state' | 'pendingReason'>,
    dependency?: DependencyStatus,
): string {
    const isMainJobArray = job.jobId.includes('[');
    if (job.state !== 'PD') {
        return isMainJobArray ? 'slurmJobArray' : 'slurmJob';
    }
    const arraySuffix = isMainJobArray ? 'Array' : '';
    if (getJobStatusCategory(job, dependency) === 'neverRuns') {
        return `slurmJobNeverRuns${arraySuffix}`;
    }
    if (!isJobHeld(job.pendingReason)) {
        return `slurmJobPending${arraySuffix}`;
    }
    return isAdminHold(job.pendingReason)
        ? `slurmJobPending${arraySuffix}AdminHeld`
        : `slurmJobPending${arraySuffix}Held`;
}

function createStandardJobDescription(job: SlurmJob, dependency: DependencyStatus | undefined): string {
    const parts: string[] = [formatDisplayJobId(job.jobId)];

    // First, so it lines up across the pending rows
    if (job.state === 'PD' && job.queuedSeconds !== undefined) {
        parts.push(`Queued ${formatDuration(job.queuedSeconds)}`);
    }

    // Waiting on other jobs, the useful fact is which: Slurm gives no start
    // estimate for such a job, and "Waiting on dependency" says less than the
    // jobs' names do. A job that can never start says so instead, and why.
    if (job.state === 'PD' && dependency) {
        if (dependency.kind === 'never') {
            if (isJobHeld(job.pendingReason)) {
                const reasonInfo = getPendingReasonInfo(job.pendingReason);
                if (reasonInfo) {
                    parts.push(reasonInfo.label);
                }
            }
            parts.push(`Never runs: ${describeNeverRuns(dependency)}`);
        } else {
            // Another reason (a hold) still applies on top of the dependency
            const reasonInfo = job.pendingReason !== 'Dependency' ? getPendingReasonInfo(job.pendingReason) : undefined;
            if (reasonInfo) {
                parts.push(reasonInfo.label);
            }
            parts.push(`After ${listJobs(dependency.jobs, dependency.anyOf ? 'or' : '+', dependency.anyOf ? 'any of ' : '')}`);
        }
        return parts.join(' • ');
    }

    if (job.state === 'PD') {
        const reasonInfo = getPendingReasonInfo(job.pendingReason);
        if (reasonInfo) {
            parts.push(reasonInfo.label);
        }

        // Held jobs cannot start until released; Slurm's start time (e.g. from --begin) is misleading here
        if (getJobStatusCategory(job) !== 'held') {
            const startStr = formatStartTime(job.startTime);
            parts.push(`Starts: ~${startStr}`);
        }

        if (job.dependency) {
            parts.push('🔗');
        }
    } else {
        parts.push(getStateDescription(job.state));
    }

    return parts.join(' • ');
}

function describeNeverRuns(dependency: Extract<DependencyStatus, { kind: 'never' }>): string {
    const ended = [
        ...(dependency.failed.length > 0 ? [`${listJobs(dependency.failed, '+', '')} failed`] : []),
        ...(dependency.succeeded.length > 0 ? [`${listJobs(dependency.succeeded, '+', '')} succeeded`] : []),
    ];
    if (ended.length > 0) {
        return ended.join(', ');
    }
    if (dependency.circular) {
        return dependency.waitsOn.length > 0
            ? `circular dependency (${listJobs(dependency.waitsOn, '+', '')})`
            : 'circular dependency';
    }
    if (dependency.waitsOn.length > 0) {
        return `waits on ${listJobs(dependency.waitsOn, '+', '')}`;
    }
    if (dependency.reason) {
        return getPendingReasonInfo(dependency.reason)?.label ?? dependency.reason;
    }
    return 'dependency failed';
}

/** One or two jobs by name; more as a count, which fits a row where names would not. */
function listJobs(jobs: string[], joiner: string, countPrefix: string): string {
    if (jobs.length === 1) {
        return jobs[0];
    }
    if (jobs.length === 2) {
        return `${jobs[0]} ${joiner} ${jobs[1]}`;
    }
    return `${countPrefix}${jobs.length} jobs`;
}
