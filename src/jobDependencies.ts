import {
    cleanJobIdForScontrol,
    extractBaseJobId,
    getStaticNeverRunReason,
    isDependencyNeverSatisfiedReason,
    SlurmJob,
} from './slurmService';
import {
    countJobsBestEffort,
    extractRowTaskRanges,
    formatDisplayJobId,
    parseArrayTaskRanges,
    rangesCoveredBy,
    rangesIncludeTask,
    rangesOverlap,
} from './jobCount';

/**
 * Dependencies between the user's queued jobs, read from the `Dependency`
 * field squeue already reports for every job, so nothing more is asked of
 * Slurm.
 *
 * Kept free of vscode imports so it can be unit tested directly.
 */

/** One thing a dependency waits for. */
export interface DependencyCondition {
    /** `afterok`, `afterany`, `after`, `singleton`, … in lower case. */
    type: string;
    /**
     * The job waited for, as Slurm names it: `123`, a whole array `123_*`, or
     * one array task `123_4`. Absent for `singleton`, which names no job.
     */
    jobId?: string;
    /** Slurm marked it `(failed)`: the job it waited for ended the wrong way, so it can never be met. */
    failed: boolean;
}

export interface ParsedDependency {
    /** Joined with `?`, so any one condition is enough; otherwise (`,`) every one is needed. */
    anyOf: boolean;
    conditions: DependencyCondition[];
}

/**
 * Reads a dependency as squeue prints it, one job per condition
 * (`afterok:123(unfulfilled),afterok:456_*(failed)`), or as it was typed
 * (`afterok:123:456`). squeue leaves out conditions already met. Undefined when
 * nothing is left to wait for.
 */
export function parseDependency(value: string | undefined): ParsedDependency | undefined {
    const text = value?.trim();
    if (!text || text === '(null)' || text === 'None' || text === 'N/A') {
        return undefined;
    }

    // Slurm allows only one kind of separator in a dependency
    const anyOf = text.includes('?');
    const conditions: DependencyCondition[] = [];
    for (const entry of text.split(anyOf ? '?' : ',')) {
        const match = entry.trim().match(/^([a-z]+)(?::([^()]*))?(?:\((\w+)\))?$/i);
        if (!match) {
            continue;
        }
        const [, rawType, jobIds, state] = match;
        const type = rawType.toLowerCase();
        const failed = state === 'failed';
        if (type === 'singleton') {
            conditions.push({ type, failed });
            continue;
        }
        for (const jobId of (jobIds ?? '').split(':')) {
            // `after:123+10` waits until 10 minutes after 123 starts; the job is still 123
            const id = jobId.replace(/\+\d+$/, '').trim();
            if (/^\d+(_(\d+|\*))?$/.test(id)) {
                conditions.push({ type, jobId: id, failed });
            }
        }
    }

    return conditions.length > 0 ? { anyOf, conditions } : undefined;
}

/** What a pending job's row says about its dependency. */
export type DependencyStatus =
    /** Waits for these jobs: name and ID, or only the ID for jobs not in the queue. `anyOf` when one of them is enough. */
    | { kind: 'waiting'; jobs: string[]; anyOf: boolean }
    /**
     * Can never start as things stand: jobs it needed to succeed `failed`,
     * jobs it needed to fail (`afternotok`) `succeeded`, it `waitsOn` jobs
     * that themselves never start (or form a `circular` cycle), or Slurm
     * reported a static non-dependency `reason` (e.g. `ReservationDeleted`).
     * All empty when only Slurm's `DependencyNeverSatisfied` says so.
     */
    | {
        kind: 'never';
        failed: string[];
        succeeded: string[];
        waitsOn: string[];
        circular?: boolean;
        reason?: string;
    };

/**
 * What is being cancelled: a whole job or array (`123`), or some of an array's
 * tasks, as a task list (`4` for `123_4`, `1-3,7` for `123_[1-3,7]`), absent
 * for the tasks still pending.
 */
export type CancelTarget =
    | { base: string; whole: true }
    | { base: string; whole: false; tasks?: string };

/** The cancel target for an ID as passed to scancel. */
export function readCancelTarget(jobId: string): CancelTarget {
    const base = extractBaseJobId(jobId);
    const rest = jobId.slice(base.length).replace(/^_/, '');
    return rest ? { base, whole: false, tasks: rest.replace(/^\[(.*)\]$/, '$1') } : { base, whole: true };
}

/** Whether `task` is in `tasks`, a task list as the cancel command writes it (`1-3,7`). */
function taskListIncludes(tasks: string, task: number): boolean {
    try {
        return rangesIncludeTask(parseArrayTaskRanges(tasks), task);
    } catch {
        return false;
    }
}

/** Whether array row `jobId` contains task `index`, including inside a compressed range (`200_[0-3]`). */
function rowHasTask(jobId: string, index: number): boolean {
    const ranges = extractRowTaskRanges(jobId);
    return ranges !== undefined && rangesIncludeTask(ranges, index);
}

/** Whether cancelling `target` cancels every task represented by `row`. */
function coversRow(target: CancelTarget, row: SlurmJob): boolean {
    if (target.base !== extractBaseJobId(row.jobId)) {
        return false;
    }
    if (target.whole) {
        return true;
    }
    if (target.tasks === undefined) {
        return row.state === 'PD';
    }
    const rowRanges = extractRowTaskRanges(row.jobId);
    if (!rowRanges) {
        return false;
    }
    try {
        return rangesCoveredBy(rowRanges, parseArrayTaskRanges(target.tasks));
    } catch {
        return false;
    }
}

/** How many stranded jobs the cancel dialog names before counting the rest. */
const MAX_LISTED_STRANDED_JOBS = 10;

/**
 * The cancel dialog's explanation of what cancelling `cancelledName` strands.
 * It names the cancelled job rather than saying "it", which could as well mean
 * the pending job. "Without … finishing successfully" holds for jobs further
 * down the chain too.
 */
export function describeStrandedJobs(cancelledName: string, stranded: readonly SlurmJob[]): string {
    const condition = `would never run without "${cancelledName}" finishing successfully`;
    const count = countJobsBestEffort(stranded.map(job => job.jobId));
    if (count === 1) {
        return `"${stranded[0].name}" (${formatDisplayJobId(stranded[0].jobId)}) ${condition}.`;
    }
    const listed = stranded.slice(0, MAX_LISTED_STRANDED_JOBS).map((job) => `• ${job.name} (${formatDisplayJobId(job.jobId)})`);
    if (stranded.length > MAX_LISTED_STRANDED_JOBS) {
        const remaining = stranded.slice(MAX_LISTED_STRANDED_JOBS);
        listed.push(`…and ${countJobsBestEffort(remaining.map(job => job.jobId))} more`);
    }
    return `These ${count} pending jobs ${condition}:\n\n${listed.join('\n')}`;
}

type Outcome = 'open' | 'broken' | 'brokenByCancel';

interface StrandedEntry {
    failed: string[];
    succeeded: string[];
    waitsOn: string[];
    circular?: boolean;
    reason?: string;
}

export interface NeverRunCancelPlan {
    /** Jobs that must be cancelled because they still cannot start. */
    cancel: SlurmJob[];
    /** Jobs in the Never Runs group that cancelling `cancel` unblocks (e.g. `afterany` / `afternotok` / `after`). */
    freed: SlurmJob[];
}

/**
 * The dependencies among one snapshot of the user's queue: which pending jobs
 * can never start, and which a cancel would leave unable to start.
 */
export class QueueDependencies {
    private readonly pending: SlurmJob[];
    private readonly byBase = new Map<string, SlurmJob[]>();
    /** Conditions (`type:jobId`) Slurm has already marked `(failed)` on at least one queued job. */
    private readonly knownFailedConditions = new Set<string>();
    /** Pending jobs that can never start as things stand, by row job ID. */
    private readonly stranded = new Map<string, StrandedEntry>();

    constructor(private readonly jobs: readonly SlurmJob[]) {
        for (const job of jobs) {
            const base = extractBaseJobId(job.jobId);
            const rows = this.byBase.get(base);
            if (rows) {
                rows.push(job);
            } else {
                this.byBase.set(base, [job]);
            }
        }
        this.pending = jobs.filter((job) => job.state === 'PD');
        for (const job of this.pending) {
            const parsed = parseDependency(job.dependency);
            for (const condition of parsed?.conditions ?? []) {
                if (condition.failed && condition.jobId) {
                    this.knownFailedConditions.add(`${condition.type}:${condition.jobId}`);
                    if (condition.jobId.endsWith('_*')) {
                        this.knownFailedConditions.add(`${condition.type}:${condition.jobId.slice(0, -2)}`);
                    } else if (/^\d+$/.test(condition.jobId)) {
                        this.knownFailedConditions.add(`${condition.type}:${condition.jobId}_*`);
                    } else if (condition.type === 'afterok') {
                        // Any failed array task guarantees whole-array afterok can never be satisfied
                        const taskMatch = /^(\d+)_\d+$/.exec(condition.jobId);
                        if (taskMatch) {
                            this.knownFailedConditions.add(`afterok:${taskMatch[1]}`);
                            this.knownFailedConditions.add(`afterok:${taskMatch[1]}_*`);
                        }
                    }
                }
            }
        }
        this.findStranded();
    }

    /**
     * Whether `condition` has failed: either Slurm marked it `(failed)` on this
     * job directly, or another queued job already proves the same `type:jobId`
     * condition failed (Slurm skips re-evaluating dependencies on held jobs).
     */
    private isConditionFailed(condition: DependencyCondition): boolean {
        return condition.failed
            || (condition.jobId !== undefined && this.knownFailedConditions.has(`${condition.type}:${condition.jobId}`));
    }

    /** Use the base ID for a whole pending array, and exact IDs for a subset. */
    pendingRowCancelIds(rows: readonly SlurmJob[]): string[] {
        const selected = new Set(rows.map(job => job.jobId));
        const wholeArrays = new Set<string>();
        for (const { jobId } of rows) {
            const base = cleanJobIdForScontrol(jobId);
            const arrayRows = this.byBase.get(base);
            if (base !== jobId && arrayRows?.every(job => job.state !== 'PD' || selected.has(job.jobId))) {
                wholeArrays.add(base);
            }
        }
        return unique(rows.map(({ jobId }) => {
            const base = extractBaseJobId(jobId);
            return wholeArrays.has(base) ? base : jobId;
        }));
    }

    /** What `job`'s row should say about its dependency, if anything. */
    describe(job: SlurmJob): DependencyStatus | undefined {
        if (job.state !== 'PD') {
            return undefined;
        }
        const stranded = this.stranded.get(job.jobId);
        if (stranded) {
            return { kind: 'never', ...stranded };
        }

        const parsed = parseDependency(job.dependency);
        if (!parsed) {
            return undefined;
        }
        // Only what can still be met: with `?`, a failed alternative is not being waited for
        const outcomes = this.outcomes(job, parsed, []);
        const waitingFor = unique(parsed.conditions
            .filter((_condition, index) => outcomes[index] === 'open')
            .flatMap((condition) => this.labelsFor(job, condition)));
        return waitingFor.length > 0 ? { kind: 'waiting', jobs: waitingFor, anyOf: parsed.anyOf } : undefined;
    }

    /**
     * The pending jobs that cancelling `target` leaves unable to start, in job
     * ID order: those that need it to finish successfully (`afterok`, or
     * `aftercorr` on a non-array parent / matching array task), and in turn
     * those that need them. Jobs waiting only for termination or start
     * (`after`, `afterany`, `afterburstbuffer`, `afternotok`, `singleton`) are
     * left out because cancelling lets them run.
     */
    strandedByCancel(target: CancelTarget): SlurmJob[] {
        const targets: CancelTarget[] = [target];
        const result: SlurmJob[] = [];
        let changed = true;
        while (changed) {
            changed = false;
            for (const job of this.pending) {
                if (targets.some((cancelled) => coversRow(cancelled, job))) {
                    continue;
                }
                const parsed = parseDependency(job.dependency);
                if (!parsed) {
                    continue;
                }
                const outcomes = this.outcomes(job, parsed, targets);
                // An already broken dependency does not trigger cancellation.
                if (isNeverMet(parsed.anyOf, outcomes) && outcomes.includes('brokenByCancel')) {
                    // Only this row: other tasks of its array may not depend on the cancelled job
                    result.push(job);
                    targets.push(readCancelTarget(job.jobId));
                    changed = true;
                }
            }
        }
        return result.sort((a, b) => Number(extractBaseJobId(a.jobId)) - Number(extractBaseJobId(b.jobId)));
    }

    /**
     * Split a set of Never Runs jobs into the ones that must be cancelled and
     * the ones that cancelling those jobs will actually unblock (for example an
     * `afterany`, `afternotok`, `after`, `afterburstbuffer`, or `singleton`
     * job waiting on a stuck predecessor, plus anything downstream of it).
     */
    neverRunCancelPlan(rows: readonly SlurmJob[]): NeverRunCancelPlan {
        const rowIds = new Set(rows.map((job) => job.jobId));
        const cancelIds = new Set<string>();

        // Seed with root-cause stuck jobs that cancelling other jobs cannot fix
        for (const job of rows) {
            const staticReason = getStaticNeverRunReason(job.pendingReason);
            const depReasonNever = isDependencyNeverSatisfiedReason(job.pendingReason);
            const parsed = parseDependency(job.dependency);
            const alreadyFailed = Boolean(
                parsed && isNeverMet(parsed.anyOf, parsed.conditions.map((c) => (this.isConditionFailed(c) ? 'broken' : 'open'))),
            );
            if (staticReason || depReasonNever || alreadyFailed) {
                cancelIds.add(job.jobId);
            }
        }

        while (true) {
            const targets = [...cancelIds].map(readCancelTarget);
            const blocked = new Set<string>(cancelIds);
            for (const strandedId of this.stranded.keys()) {
                if (!rowIds.has(strandedId)) {
                    blocked.add(strandedId);
                }
            }
            const progressing = this.findProgressingJobs(blocked, targets);

            // Propagate cancellations to rows broken by cancelling `targets`
            let added = false;
            for (const job of rows) {
                if (cancelIds.has(job.jobId) || progressing.has(job.jobId)) {
                    continue;
                }
                const parsed = parseDependency(job.dependency);
                if (!parsed) {
                    cancelIds.add(job.jobId);
                    added = true;
                    continue;
                }
                const outcomes = this.outcomes(job, parsed, targets);
                if (isNeverMet(parsed.anyOf, outcomes) && outcomes.includes('brokenByCancel')) {
                    cancelIds.add(job.jobId);
                    added = true;
                }
            }
            if (added) {
                continue;
            }

            // Remaining non-progressing rows belong to (or wait on) a pure cycle.
            // Cancel the cycle core first so downstream `afterany`/`afternotok` jobs are freed.
            const stuckRemaining = rows.filter((job) => !cancelIds.has(job.jobId) && !progressing.has(job.jobId));
            if (stuckRemaining.length === 0) {
                break;
            }
            const stuckSet = new Set(stuckRemaining.map((job) => job.jobId));
            const core = new Set(stuckSet);
            let peeled = true;
            while (peeled) {
                peeled = false;
                const waitedOn = new Set<string>();
                for (const job of stuckRemaining) {
                    if (!core.has(job.jobId)) {
                        continue;
                    }
                    const parsed = parseDependency(job.dependency);
                    for (const condition of parsed?.conditions ?? []) {
                        for (const parent of this.jobsFor(job, condition)) {
                            if (core.has(parent.jobId)) {
                                waitedOn.add(parent.jobId);
                            }
                        }
                    }
                }
                for (const id of [...core]) {
                    if (!waitedOn.has(id)) {
                        core.delete(id);
                        peeled = true;
                    }
                }
            }
            const toCancel = core.size > 0 ? core : stuckSet;
            for (const id of toCancel) {
                cancelIds.add(id);
            }
        }

        return {
            cancel: rows.filter((job) => cancelIds.has(job.jobId)),
            freed: rows.filter((job) => !cancelIds.has(job.jobId)),
        };
    }

    /**
     * Fills `stranded` with every pending job that can never start:
     * 1. A static non-dependency Slurm reason (e.g. `ReservationDeleted`, `PartitionTimeLimit`),
     * 2. A condition Slurm marked `(failed)` or `DependencyNeverSatisfied`,
     * 3. A job waiting on one that never starts (propagated down chains), or
     * 4. A circular dependency among queued jobs.
     */
    private findStranded(): void {
        let changed = true;
        while (changed) {
            changed = false;
            for (const job of this.pending) {
                if (this.stranded.has(job.jobId)) {
                    continue;
                }
                const staticReason = getStaticNeverRunReason(job.pendingReason);
                const parsed = parseDependency(job.dependency);
                const outcomes = parsed ? this.outcomes(job, parsed, []) : [];
                const depNeverMet = Boolean(parsed && isNeverMet(parsed.anyOf, outcomes));
                // Slurm's own verdict counts even when the string does not show why
                const depReasonNever = isDependencyNeverSatisfiedReason(job.pendingReason);
                if (!depNeverMet && !depReasonNever && !staticReason) {
                    continue;
                }
                // A broken condition Slurm did not mark failed waits on a job that never starts
                const labels = (keep: (condition: DependencyCondition, index: number) => boolean) => unique(
                    (parsed?.conditions ?? []).filter(keep).flatMap((condition) => this.labelsFor(job, condition)),
                );
                // Slurm fails afternotok when the job it waits on succeeds
                const entry: StrandedEntry = {
                    failed: labels((condition) => this.isConditionFailed(condition) && condition.type !== 'afternotok'),
                    succeeded: labels((condition) => this.isConditionFailed(condition) && condition.type === 'afternotok'),
                    waitsOn: labels((condition, index) => !this.isConditionFailed(condition) && outcomes[index] === 'broken'),
                };
                if (staticReason) {
                    entry.reason = staticReason;
                }
                this.stranded.set(job.jobId, entry);
                changed = true;
            }
        }

        // Catch circular dependencies among remaining pending jobs via fixed-point reachability
        const progressing = this.findProgressingJobs(new Set(this.stranded.keys()), []);
        for (const job of this.pending) {
            if (this.stranded.has(job.jobId) || progressing.has(job.jobId)) {
                continue;
            }
            const parsed = parseDependency(job.dependency);
            if (!parsed) {
                continue;
            }
            const waitsOn = unique(
                parsed.conditions
                    .filter((condition) => !this.conditionCanProgress(job, condition, progressing, []))
                    .flatMap((condition) => this.labelsFor(job, condition)),
            );
            this.stranded.set(job.jobId, {
                failed: [],
                succeeded: [],
                waitsOn,
                circular: true,
            });
        }
    }

    /** Jobs that can eventually start once `cancelledTargets` are cancelled, assuming `blockedIds` never start. */
    private findProgressingJobs(
        blockedIds: ReadonlySet<string>,
        cancelledTargets: readonly CancelTarget[],
    ): Set<string> {
        const progressing = new Set<string>();
        for (const job of this.jobs) {
            if (job.state !== 'PD' && !cancelledTargets.some((target) => coversRow(target, job))) {
                progressing.add(job.jobId);
            }
        }

        let changed = true;
        while (changed) {
            changed = false;
            for (const job of this.pending) {
                if (
                    progressing.has(job.jobId)
                    || blockedIds.has(job.jobId)
                    || cancelledTargets.some((target) => coversRow(target, job))
                ) {
                    continue;
                }
                const parsed = parseDependency(job.dependency);
                if (!parsed) {
                    progressing.add(job.jobId);
                    changed = true;
                    continue;
                }
                const canSatisfy = parsed.anyOf
                    ? parsed.conditions.some((condition) => this.conditionCanProgress(job, condition, progressing, cancelledTargets))
                    : parsed.conditions.every((condition) => this.conditionCanProgress(job, condition, progressing, cancelledTargets));
                if (canSatisfy) {
                    progressing.add(job.jobId);
                    changed = true;
                }
            }
        }

        return progressing;
    }

    private conditionCanProgress(
        job: SlurmJob,
        condition: DependencyCondition,
        progressing: ReadonlySet<string>,
        cancelledTargets: readonly CancelTarget[],
    ): boolean {
        if (this.isConditionFailed(condition)) {
            return false;
        }
        const parentBase = condition.jobId?.split('_')[0];
        const parentRows = parentBase ? (this.byBase.get(parentBase) ?? []) : [];
        const parentIsArray = parentRows.some((row) => extractRowTaskRanges(row.jobId) !== undefined);
        if (condition.jobId) {
            const row = this.jobsFor(job, condition).find((parent) => parent.jobId === condition.jobId);
            if (cancelledTargets.some((target) => breaksOnCancel(condition, target, row, parentIsArray))) {
                return false;
            }
        }

        const cancelled = (parent: SlurmJob) => cancelledTargets.some((target) => coversRow(target, parent));
        const partners = this.jobsFor(job, condition);
        const parentTask = condition.jobId?.split('_')[1];
        const isWholeArrayTarget = !parentTask || parentTask === '*';
        const ownRanges = condition.type === 'aftercorr' && isWholeArrayTarget && parentIsArray
            ? extractRowTaskRanges(job.jobId)
            : undefined;
        if (ownRanges) {
            const cancelledPartnerRanges = partners
                .filter(cancelled)
                .flatMap((parent) => extractRowTaskRanges(parent.jobId) ?? []);
            if (cancelledPartnerRanges.length > 0 && rangesCoveredBy(ownRanges, cancelledPartnerRanges)) {
                return false;
            }
            const stuckPartnerRanges = partners
                .filter((parent) => !cancelled(parent) && !progressing.has(parent.jobId))
                .flatMap((parent) => extractRowTaskRanges(parent.jobId) ?? []);
            if (stuckPartnerRanges.length > 0 && rangesCoveredBy(ownRanges, stuckPartnerRanges)) {
                return false;
            }
            return true;
        }

        const uncancelledParents = partners.filter((parent) => !cancelled(parent));
        return uncancelledParents.every((parent) => progressing.has(parent.jobId));
    }

    /** How each of `job`'s conditions stands, given the jobs about to be cancelled. */
    private outcomes(job: SlurmJob, parsed: ParsedDependency, targets: readonly CancelTarget[]): Outcome[] {
        return parsed.conditions.map((condition) => this.outcome(job, condition, targets));
    }

    private outcome(job: SlurmJob, condition: DependencyCondition, targets: readonly CancelTarget[]): Outcome {
        if (this.isConditionFailed(condition)) {
            return 'broken';
        }
        const parentBase = condition.jobId?.split('_')[0];
        const parentRows = parentBase ? (this.byBase.get(parentBase) ?? []) : [];
        const parentIsArray = parentRows.some((row) => extractRowTaskRanges(row.jobId) !== undefined);
        if (condition.jobId) {
            // The queue's row for exactly the job or task the condition names, if it has one
            const row = this.jobsFor(job, condition).find((parent) => parent.jobId === condition.jobId);
            if (targets.some((target) => breaksOnCancel(condition, target, row, parentIsArray))) {
                return 'brokenByCancel';
            }
        }
        const cancelled = (parent: SlurmJob) => targets.some((target) => coversRow(target, parent));
        const partners = this.jobsFor(job, condition);
        const parentTask = condition.jobId?.split('_')[1];
        const isWholeArrayTarget = !parentTask || parentTask === '*';
        const ownRanges = condition.type === 'aftercorr' && isWholeArrayTarget && parentIsArray
            ? extractRowTaskRanges(job.jobId)
            : undefined;
        if (ownRanges && targets.length > 0) {
            const cancelledPartnerRanges = partners
                .filter(cancelled)
                .flatMap((parent) => extractRowTaskRanges(parent.jobId) ?? []);
            if (cancelledPartnerRanges.length > 0 && rangesCoveredBy(ownRanges, cancelledPartnerRanges)) {
                return 'brokenByCancel';
            }
        }
        // A cancel ends the job, which is all that after, afterany, afterburstbuffer,
        // afternotok, and singleton wait for (afternotok counts a cancel as a failure).
        const parents = partners.filter((parent) => !cancelled(parent));
        if (ownRanges) {
            const stuckPartnerRanges = parents
                .filter((parent) => this.stranded.has(parent.jobId))
                .flatMap((parent) => extractRowTaskRanges(parent.jobId) ?? []);
            return stuckPartnerRanges.length > 0 && rangesCoveredBy(ownRanges, stuckPartnerRanges)
                ? 'broken'
                : 'open';
        }
        return parents.some((parent) => this.stranded.has(parent.jobId)) ? 'broken' : 'open';
    }

    /**
     * The queued jobs a condition waits for: the array or job it names, or for
     * `singleton`, the user's earlier jobs with the same name. A condition on a
     * single array task matches both a dedicated row (`200_1`) and a compressed
     * row containing that task (`200_[0-3]`).
     */
    private jobsFor(job: SlurmJob, condition: DependencyCondition): SlurmJob[] {
        if (!condition.jobId) {
            const base = Number(extractBaseJobId(job.jobId));
            return this.jobs.filter((other) => other.name === job.name
                && Number(extractBaseJobId(other.jobId)) < base);
        }
        const [base, task] = condition.jobId.split('_');
        const rows = this.byBase.get(base) ?? [];
        if (task && task !== '*') {
            const taskNum = Number(task);
            return rows.filter((row) => row.jobId === condition.jobId || rowHasTask(row.jobId, taskNum));
        }
        // aftercorr pairs task with task: match only parent rows whose indices overlap this row's tasks
        if (condition.type === 'aftercorr') {
            const ownRanges = extractRowTaskRanges(job.jobId);
            const parentIsArray = rows.some((row) => extractRowTaskRanges(row.jobId) !== undefined);
            if (ownRanges && parentIsArray) {
                return rows.filter((row) => {
                    const parentRanges = extractRowTaskRanges(row.jobId);
                    return parentRanges !== undefined && rangesOverlap(ownRanges, parentRanges);
                });
            }
        }
        return rows;
    }

    /**
     * How a row names what a condition waits for: name and ID for a job in the
     * queue, since two jobs can share a name; only the ID for one that is not,
     * whose name is not known. A whole array goes by its base ID.
     */
    private labelsFor(job: SlurmJob, condition: DependencyCondition): string[] {
        if (!condition.jobId) {
            return unique(this.jobsFor(job, condition)
                .map((parent) => `${parent.name} (${extractBaseJobId(parent.jobId)})`));
        }
        const [base, task] = condition.jobId.split('_');
        const id = task && task !== '*' ? condition.jobId : base;
        const named = this.byBase.get(base)?.[0];
        return [named ? `${named.name} (${id})` : id];
    }
}

/**
 * Whether cancelling `target` means `condition` can never be met. Only
 * `afterok` (and `aftercorr` when targeting a non-array job, which Slurm treats
 * identically to `afterok`) needs the job to succeed. Cancelling part of an
 * array fails it on the whole array or on a cancelled task with a `row` of its
 * own in the queue. A task cancelled while still inside its array's pending row
 * (`123_[4-9]`) has no job record, so Slurm drops a dependency on it rather
 * than failing it, and the job runs. Per-task `aftercorr` on an array parent is
 * handled task-by-task in `outcome`.
 */
function breaksOnCancel(
    condition: DependencyCondition,
    target: CancelTarget,
    row: SlurmJob | undefined,
    parentIsArray: boolean,
): boolean {
    const needsSuccess = condition.type === 'afterok'
        || (condition.type === 'aftercorr' && !parentIsArray);
    if (!needsSuccess) {
        return false;
    }
    const [base, task] = (condition.jobId ?? '').split('_');
    if (base !== target.base) {
        return false;
    }
    if (target.whole || !task || task === '*') {
        return true;
    }
    if (!row) {
        return false;
    }
    return target.tasks === undefined ? row.state === 'PD' : taskListIncludes(target.tasks, Number(task));
}

/** Whether conditions with these outcomes can no longer all (or, with `?`, any) be met. */
function isNeverMet(anyOf: boolean, outcomes: Outcome[]): boolean {
    return anyOf
        ? outcomes.every((outcome) => outcome !== 'open')
        : outcomes.some((outcome) => outcome !== 'open');
}

function unique(values: string[]): string[] {
    return [...new Set(values)];
}
