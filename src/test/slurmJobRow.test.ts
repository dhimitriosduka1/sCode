import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { SlurmJob } from '../slurmService';
import {
    describeEndingSoonCount,
    findNextPendingStart,
    formatNextPendingStartLabel,
    formatSearchMatchSummary,
    getCategoryContextValue,
    getJobContextValue,
    getJobStatusCategory,
    getSlurmJobRowParts,
    groupJobsByStatusCategory,
    matchesActiveJobSearch,
    parseJobStartTimeMs,
    partitionSafeCategoryActionRows,
    selectCategoryActionJobs,
    shouldShowStatusCategory,
    sortCategoryJobs,
    STATUS_CATEGORY_ORDER,
} from '../slurmJobRow';
import { QueueDependencies } from '../jobDependencies';
import type { DependencyStatus } from '../jobDependencies';

function job(overrides: Partial<SlurmJob>): SlurmJob {
    return {
        jobId: '91001',
        name: 'train-transformer',
        state: 'R',
        time: '00:21:00',
        partition: 'gpu',
        nodes: 'node-a',
        stdoutPath: '/tmp/slurm-91001.out',
        stderrPath: '/tmp/slurm-91001.err',
        timeLimit: '01:00:00',
        startTime: 'N/A',
        workDir: '/tmp',
        submitScript: '/tmp/job.slurm',
        ...overrides,
    };
}

describe('Slurm job row formatting', () => {
    it('puts running job progress in the trailing description', () => {
        assert.deepEqual(getSlurmJobRowParts(job({})), {
            label: 'train-transformer  91001',
            description: '●●●○○○○○ 35%',
        });
    });

    // Near the wall clock the proportion is already in the bar; the number the
    // user acts on is how long is left to checkpoint or requeue.
    it('trades the percentage for remaining time near the time limit', () => {
        assert.deepEqual(getSlurmJobRowParts(job({ time: '00:57:00' })), {
            label: 'train-transformer  91001',
            description: '●●●●●●●● 3m left',
        });
    });

    it('switches over exactly at the warning threshold', () => {
        assert.equal(getSlurmJobRowParts(job({ time: '00:54:00' })).description, '●●●●●●●○ 6m left');
        assert.equal(getSlurmJobRowParts(job({ time: '00:53:00' })).description, '●●●●●●●○ 88%');
    });

    it('reports a job already past its limit as out of time', () => {
        assert.equal(getSlurmJobRowParts(job({ time: '01:00:30' })).description, '●●●●●●●● 0s left');
    });

    // Half a day is not "finishing", so a long job keeps the percentage until it
    // is genuinely within the warning window.
    it('keeps the percentage on a long job with hours still to run', () => {
        assert.equal(
            getSlurmJobRowParts(job({ time: '6-12:00:00', timeLimit: '7-00:00:00' })).description,
            '●●●●●●●○ 93%'
        );
    });

    it('switches to remaining time once a long job is close', () => {
        assert.equal(
            getSlurmJobRowParts(job({ time: '6-22:30:00', timeLimit: '7-00:00:00' })).description,
            '●●●●●●●● 1h 30m left'
        );
    });

    it('keeps elapsed time in the description when running progress is unavailable', () => {
        assert.deepEqual(getSlurmJobRowParts(job({ timeLimit: 'UNLIMITED' })), {
            label: 'train-transformer',
            description: '91001 • 00:21:00',
        });
    });

    it('preserves pending job detail formatting', () => {
        assert.deepEqual(getSlurmJobRowParts(job({
            state: 'PD',
            pendingReason: 'Priority',
            dependency: 'afterok:90000',
        })), {
            label: 'train-transformer',
            description: '91001 • Waiting on priority • Starts: ~TBD • 🔗',
        });
    });

    it('says how long a pending job has been queued, right after its ID', () => {
        assert.equal(
            getSlurmJobRowParts(job({ state: 'PD', pendingReason: 'Priority', queuedSeconds: 3275 })).description,
            '91001 • Queued 54m • Waiting on priority • Starts: ~TBD',
        );
    });

    // A running job's wait is over; its row keeps the progress bar
    it('leaves the queued time off running rows', () => {
        assert.equal(getSlurmJobRowParts(job({ queuedSeconds: 3275 })).description, '●●●○○○○○ 35%');
    });

    it('omits the estimated start time on held job rows', () => {
        assert.equal(
            getSlurmJobRowParts(job({
                jobId: '54216742_[1-2%2]',
                state: 'PD',
                pendingReason: 'JobHeldUser',
                queuedSeconds: 120,
                startTime: '2026-12-07T18:13:00',
            })).description,
            '54216742_[1-2%2] • Queued 2m • Held by user',
        );
        assert.equal(
            getSlurmJobRowParts(job({
                jobId: '54216742_3',
                state: 'PD',
                pendingReason: 'JobHeldAdmin',
                startTime: 'N/A',
            })).description,
            '54216742_3 • Held by admin',
        );
    });

    it('abbreviates very long disjoint array IDs so pending details stay visible', () => {
        const longArrayId = '54206693_[0,2,4,8,10,12,14,16,18,20,22,24,26,28,30%5]';
        assert.equal(
            getSlurmJobRowParts(job({
                jobId: longArrayId,
                state: 'PD',
                pendingReason: 'Priority',
                queuedSeconds: 3275,
            })).description,
            '54206693_[0,2,4,8,10,12,14,…%5] • Queued 54m • Waiting on priority • Starts: ~TBD',
        );
    });
});

describe('Slurm job row dependencies', () => {
    const pending = (overrides: Partial<SlurmJob> = {}) => job({
        jobId: '1005',
        name: 'eval',
        state: 'PD',
        pendingReason: 'Dependency',
        ...overrides,
    });
    const describeRow = (overrides: Partial<SlurmJob>, dependency: DependencyStatus) =>
        getSlurmJobRowParts(pending(overrides), dependency).description;

    // The jobs' names say more than "Waiting on dependency", and Slurm has no
    // start estimate for a job held back by another
    it('names the jobs a pending job waits for in place of the reason and start', () => {
        assert.equal(describeRow({}, { kind: 'waiting', jobs: ['train-a'], anyOf: false }), '1005 • After train-a');
        assert.equal(describeRow({}, { kind: 'waiting', jobs: ['train-a', 'train-b'], anyOf: false }), '1005 • After train-a + train-b');
        assert.equal(describeRow({}, { kind: 'waiting', jobs: ['train-a', 'train-b'], anyOf: true }), '1005 • After train-a or train-b');
    });

    it('counts three or more jobs rather than naming them', () => {
        assert.equal(describeRow({}, { kind: 'waiting', jobs: ['a', 'b', 'c'], anyOf: false }), '1005 • After 3 jobs');
        assert.equal(describeRow({}, { kind: 'waiting', jobs: ['a', 'b', 'c'], anyOf: true }), '1005 • After any of 3 jobs');
    });

    it('keeps a hold, which applies on top of the dependency', () => {
        assert.equal(
            describeRow({ pendingReason: 'JobHeldUser' }, { kind: 'waiting', jobs: ['train-a'], anyOf: false }),
            '1005 • Held by user • After train-a',
        );
    });

    it('puts the queued time before what the job waits for', () => {
        assert.equal(describeRow({ queuedSeconds: 2700 }, { kind: 'waiting', jobs: ['train-a'], anyOf: false }), '1005 • Queued 45m • After train-a');
        assert.equal(describeRow({ queuedSeconds: 7200 }, { kind: 'never', failed: ['998'], succeeded: [], waitsOn: [] }), '1005 • Queued 2h • Never runs: 998 failed');
    });

    it('says why a job never runs', () => {
        assert.equal(describeRow({}, { kind: 'never', failed: ['998'], succeeded: [], waitsOn: [] }), '1005 • Never runs: 998 failed');
        assert.equal(describeRow({}, { kind: 'never', failed: [], succeeded: ['998'], waitsOn: [] }), '1005 • Never runs: 998 succeeded');
        assert.equal(describeRow({}, { kind: 'never', failed: ['997'], succeeded: ['998'], waitsOn: [] }), '1005 • Never runs: 997 failed, 998 succeeded');
        assert.equal(describeRow({}, { kind: 'never', failed: [], succeeded: [], waitsOn: ['plot'] }), '1005 • Never runs: waits on plot');
        assert.equal(describeRow({}, { kind: 'never', failed: [], succeeded: [], waitsOn: [] }), '1005 • Never runs: dependency failed');
    });

    it('keeps a hold label when a job is both held and will never run', () => {
        assert.equal(
            describeRow({ pendingReason: 'JobHeldUser' }, { kind: 'never', failed: ['998'], succeeded: [], waitsOn: [] }),
            '1005 • Held by user • Never runs: 998 failed',
        );
        assert.equal(
            describeRow({ pendingReason: 'JobHeldAdmin', queuedSeconds: 7200 }, { kind: 'never', failed: ['998'], succeeded: [], waitsOn: [] }),
            '1005 • Queued 2h • Held by admin • Never runs: 998 failed',
        );
        assert.equal(
            describeRow({ pendingReason: 'JobHoldMaxRequeue' }, { kind: 'never', failed: [], succeeded: [], waitsOn: ['plot'] }),
            '1005 • Max requeues reached • Never runs: waits on plot',
        );
    });

    it('formats circular dependencies and static non-dependency never-run reasons', () => {
        assert.equal(
            describeRow({}, { kind: 'never', failed: [], succeeded: [], waitsOn: ['step-b (101)'], circular: true }),
            '1005 • Never runs: circular dependency (step-b (101))',
        );
        assert.equal(
            describeRow({}, { kind: 'never', failed: [], succeeded: [], waitsOn: [], circular: true }),
            '1005 • Never runs: circular dependency',
        );
        assert.equal(
            describeRow({ pendingReason: 'ReservationDeleted' }, { kind: 'never', failed: [], succeeded: [], waitsOn: [], reason: 'ReservationDeleted' }),
            '1005 • Never runs: Reservation deleted',
        );
        assert.equal(
            describeRow({ pendingReason: 'PartitionTimeLimit' }, { kind: 'never', failed: [], succeeded: [], waitsOn: [], reason: 'PartitionTimeLimit' }),
            '1005 • Never runs: Partition time limit',
        );
        assert.equal(
            describeRow({ pendingReason: 'JobHeldUser' }, { kind: 'never', failed: [], succeeded: [], waitsOn: [], reason: 'BadConstraints' }),
            '1005 • Held by user • Never runs: Unsatisfiable constraints',
        );
    });
});

describe('Status categorization and context values', () => {
    it('classifies jobs into Running, Pending, Held, Never Runs, Completing, and Other', () => {
        assert.equal(getJobStatusCategory(job({ state: 'R' })), 'running');
        assert.equal(getJobStatusCategory(job({ state: 'CF' })), 'running');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'Resources' })), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'Dependency' }), { kind: 'waiting', jobs: ['train'], anyOf: false }), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHeldUser' })), 'held');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHeldAdmin' })), 'held');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHoldMaxRequeue' })), 'held');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHeldUser' }), { kind: 'waiting', jobs: ['train'], anyOf: false }), 'held');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'DependencyNeverSatisfied' })), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'ReservationDeleted' })), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'PartitionTimeLimit' })), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'AccountNotAllowed' })), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'QOSMinNode' })), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'QOSMaxWallDurationPerJobLimit' })), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'AssocMaxCpuPerNode' })), 'neverRuns');
        // Dynamic / transient reasons must stay in Pending
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'PartitionNodeLimit' })), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'PartitionCpuLimit' })), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'QOSMaxCpuPerUserLimit' })), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'AssocMaxJobsLimit' })), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'MaxCpuPerAccount' })), 'pending');
        // Unsplit mixed runnable + never-run / held array reasons safely stay out of Never Runs and Held
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'Priority,DependencyNeverSatisfied' })), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'Priority,JobHeldUser' })), 'pending');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHeldUser,JobHeldAdmin' })), 'held');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'Dependency' }), { kind: 'never', failed: [], succeeded: [], waitsOn: ['upstream'] }), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'CG' })), 'completing');
        assert.equal(getJobStatusCategory(job({ state: 'S' })), 'other');
        assert.equal(getJobStatusCategory(job({ state: 'F' })), 'other');
    });

    it('gives Never Runs precedence over Held when a job is both held and cannot run', () => {
        const never: DependencyStatus = { kind: 'never', failed: ['998'], succeeded: [], waitsOn: [] };
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHeldUser' }), never), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHeldAdmin' }), never), 'neverRuns');
        assert.equal(getJobStatusCategory(job({ state: 'PD', pendingReason: 'JobHoldMaxRequeue' }), never), 'neverRuns');
    });

    it('partitions a mixed queue in category display order using QueueDependencies', () => {
        assert.deepEqual(STATUS_CATEGORY_ORDER, ['running', 'pending', 'held', 'neverRuns', 'completing', 'other']);

        const queue = [
            job({ jobId: '1', state: 'R' }),
            job({ jobId: '2', state: 'PD', pendingReason: 'Priority' }),
            job({ jobId: '3', state: 'PD', pendingReason: 'JobHeldUser' }),
            job({ jobId: '4', state: 'PD', pendingReason: 'JobHeldAdmin', dependency: 'afterok:99(failed)' }),
            job({ jobId: '5', state: 'PD', pendingReason: 'Dependency', dependency: 'afterok:4(unfulfilled)' }),
            job({ jobId: '6', state: 'CG' }),
            job({ jobId: '7', state: 'S' }),
        ];
        const deps = new QueueDependencies(queue);
        const grouped = groupJobsByStatusCategory(queue, deps);

        assert.deepEqual(grouped.running.map(j => j.jobId), ['1']);
        assert.deepEqual(grouped.pending.map(j => j.jobId), ['2']);
        assert.deepEqual(grouped.held.map(j => j.jobId), ['3']);
        assert.deepEqual(grouped.neverRuns.map(j => j.jobId), ['4', '5']);
        assert.deepEqual(grouped.completing.map(j => j.jobId), ['6']);
        assert.deepEqual(grouped.other.map(j => j.jobId), ['7']);
    });

    it('computes status category context values, hiding Release when Held only has admin-held jobs', () => {
        for (const category of STATUS_CATEGORY_ORDER) {
            assert.equal(getCategoryContextValue(category, []), 'statusCategory');
        }
        assert.equal(getCategoryContextValue('running', [job({ state: 'R' })]), 'statusCategoryRunning');
        assert.equal(getCategoryContextValue('pending', [job({ state: 'PD', pendingReason: 'Resources' })]), 'statusCategoryPending');
        assert.equal(getCategoryContextValue('held', [job({ state: 'PD', pendingReason: 'JobHeldUser' })]), 'statusCategoryHeldReleasable');
        assert.equal(getCategoryContextValue('held', [job({ state: 'PD', pendingReason: 'JobHoldMaxRequeue' })]), 'statusCategoryHeldReleasable');
        assert.equal(getCategoryContextValue('held', [
            job({ state: 'PD', pendingReason: 'JobHeldAdmin' }),
            job({ state: 'PD', pendingReason: 'JobHeldUser' }),
        ]), 'statusCategoryHeldReleasable');
        assert.equal(getCategoryContextValue('held', [job({ state: 'PD', pendingReason: 'JobHeldAdmin' })]), 'statusCategoryHeld');
        assert.equal(getCategoryContextValue('neverRuns', [job({ state: 'PD', pendingReason: 'DependencyNeverSatisfied' })]), 'statusCategoryNeverRuns');
        assert.equal(getCategoryContextValue('completing', [job({ state: 'CG' })]), 'statusCategory');
        assert.equal(getCategoryContextValue('other', [job({ state: 'S' })]), 'statusCategory');
    });

    it('assigns distinct context values to admin-held jobs so Hold and Release are omitted', () => {
        assert.equal(getJobContextValue({ jobId: '100', state: 'R', pendingReason: undefined }), 'slurmJob');
        assert.equal(getJobContextValue({ jobId: '100_[1-5]', state: 'R', pendingReason: undefined }), 'slurmJobArray');
        assert.equal(getJobContextValue({ jobId: '100', state: 'PD', pendingReason: 'Priority' }), 'slurmJobPending');
        assert.equal(getJobContextValue({ jobId: '100_[1-5]', state: 'PD', pendingReason: 'Priority' }), 'slurmJobPendingArray');
        assert.equal(getJobContextValue({ jobId: '100', state: 'PD', pendingReason: 'JobHeldUser' }), 'slurmJobPendingHeld');
        assert.equal(getJobContextValue({ jobId: '100_[1-5]', state: 'PD', pendingReason: 'JobHeldUser' }), 'slurmJobPendingArrayHeld');
        assert.equal(getJobContextValue({ jobId: '100', state: 'PD', pendingReason: 'JobHoldMaxRequeue' }), 'slurmJobPendingHeld');
        assert.equal(getJobContextValue({ jobId: '100', state: 'PD', pendingReason: 'JobHeldAdmin' }), 'slurmJobPendingAdminHeld');
        assert.equal(getJobContextValue({ jobId: '100_[1-5]', state: 'PD', pendingReason: '(JobHeldAdmin)' }), 'slurmJobPendingArrayAdminHeld');
        assert.equal(getJobContextValue({ jobId: '100', state: 'PD', pendingReason: 'DependencyNeverSatisfied' }), 'slurmJobNeverRuns');
        assert.equal(getJobContextValue({ jobId: '100_[1-5]', state: 'PD', pendingReason: 'ReservationDeleted' }), 'slurmJobNeverRunsArray');
        assert.equal(
            getJobContextValue(
                { jobId: '100_3', state: 'PD', pendingReason: 'JobHeldUser' },
                { kind: 'never', failed: ['99'], succeeded: [], waitsOn: [] },
            ),
            'slurmJobNeverRuns',
        );
    });

    it('separates unsplit mixed-category array rows from safe category batch targets', () => {
        const safePending = job({ jobId: '100_[0-2]', state: 'PD', pendingReason: 'Priority' });
        const safeSingle = job({ jobId: '101_3', state: 'PD', pendingReason: 'JobHeldUser' });
        const mixedHeld = job({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'Priority,JobHeldUser' });
        const mixedAdmin = job({ jobId: '201_[0-3]', state: 'PD', pendingReason: 'JobHeldUser,JobHeldAdmin' });
        const mixedDep = job({ jobId: '202_[0-3]', state: 'PD', pendingReason: 'BeginTime,Dependency' });

        const { actionable, skipped } = partitionSafeCategoryActionRows([
            safePending,
            mixedHeld,
            safeSingle,
            mixedAdmin,
            mixedDep,
        ]);
        assert.deepEqual(actionable.map(j => j.jobId), ['100_[0-2]', '101_3']);
        assert.deepEqual(skipped.map(j => j.jobId), ['200_[0-3]', '201_[0-3]', '202_[0-3]']);
    });
});

describe('Status category visibility', () => {
    it('keeps Running and Pending visible at (0) when unfiltered, while hiding empty Held, Never Runs, Completing, and Other', () => {
        assert.equal(shouldShowStatusCategory('running', 0, false), true);
        assert.equal(shouldShowStatusCategory('pending', 0, false), true);
        assert.equal(shouldShowStatusCategory('held', 0, false), false);
        assert.equal(shouldShowStatusCategory('neverRuns', 0, false), false);
        assert.equal(shouldShowStatusCategory('completing', 0, false), false);
        assert.equal(shouldShowStatusCategory('other', 0, false), false);
    });

    it('shows every non-empty category, and hides all empty categories while searching', () => {
        for (const category of STATUS_CATEGORY_ORDER) {
            assert.equal(shouldShowStatusCategory(category, 2, false), true);
            assert.equal(shouldShowStatusCategory(category, 2, true), true);
            assert.equal(shouldShowStatusCategory(category, 0, true), false);
        }
    });
});

describe('Category checkbox selection scoping', () => {
    const heldJobs = [
        job({ jobId: '201', state: 'PD', pendingReason: 'JobHeldUser' }),
        job({ jobId: '202', state: 'PD', pendingReason: 'JobHeldUser' }),
        job({ jobId: '203', state: 'PD', pendingReason: 'JobHeldAdmin' }),
    ];

    it('uses only checked jobs within the category when any are checked', () => {
        const result = selectCategoryActionJobs(heldJobs, new Set(['201', '999']));
        assert.equal(result.usingSelection, true);
        assert.deepEqual(result.targets.map(j => j.jobId), ['201']);
    });

    it('falls back to all category jobs when nothing in that category is checked', () => {
        const empty = selectCategoryActionJobs(heldJobs, new Set());
        assert.equal(empty.usingSelection, false);
        assert.deepEqual(empty.targets.map(j => j.jobId), ['201', '202', '203']);

        // Checked jobs in another category must not hijack this category
        const otherCategoryChecked = selectCategoryActionJobs(heldJobs, new Set(['101', '102']));
        assert.equal(otherCategoryChecked.usingSelection, false);
        assert.deepEqual(otherCategoryChecked.targets.map(j => j.jobId), ['201', '202', '203']);
    });
});

describe('Active job search matching and filter summary', () => {
    it('matches jobs by name, ID, state, category, and pending reason', () => {
        const running = job({ jobId: '501', name: 'train-vit', state: 'R' });
        const held = job({ jobId: '502', name: 'eval', state: 'PD', pendingReason: 'JobHeldUser' });
        const neverDownstream = job({ jobId: '503', name: 'plot', state: 'PD', pendingReason: 'Dependency' });
        const neverDep: DependencyStatus = { kind: 'never', failed: [], succeeded: [], waitsOn: ['eval (502)'] };

        assert.equal(matchesActiveJobSearch(running, 'ViT'), true);
        assert.equal(matchesActiveJobSearch(running, '501'), true);
        assert.equal(matchesActiveJobSearch(running, 'running'), true);
        assert.equal(matchesActiveJobSearch(running, 'held'), false);

        assert.equal(matchesActiveJobSearch(held, 'held'), true);
        assert.equal(matchesActiveJobSearch(held, 'JobHeldUser'), true);
        assert.equal(matchesActiveJobSearch(held, 'pending'), true);

        assert.equal(matchesActiveJobSearch(neverDownstream, 'never runs', neverDep), true);
        assert.equal(matchesActiveJobSearch(neverDownstream, '  never  ', neverDep), true);
        assert.equal(matchesActiveJobSearch(running, '   '), true);
    });

    it('formats consistent search match summaries for My Jobs and Job History', () => {
        assert.equal(formatSearchMatchSummary(0, 12), 'No matching jobs');
        assert.equal(formatSearchMatchSummary(1, 1), '1 of 1 job');
        assert.equal(formatSearchMatchSummary(3, 12), '3 of 12 jobs');
    });
});

describe('Running category ending-soon sorting and header note', () => {
    it('pins near-time-limit jobs to the top of Running by least time remaining, then newest job ID first', () => {
        const newestNormal = job({ jobId: '200', state: 'R', time: '00:10:00', timeLimit: '01:00:00' });
        const olderNormal = job({ jobId: '150', state: 'R', time: '00:30:00', timeLimit: '01:00:00' });
        const soon5m = job({ jobId: '101', state: 'R', time: '00:55:00', timeLimit: '01:00:00' });
        const soon2m = job({ jobId: '102', state: 'R', time: '00:58:00', timeLimit: '01:00:00' });

        const sorted = sortCategoryJobs('running', [olderNormal, soon5m, newestNormal, soon2m]);
        assert.deepEqual(sorted.map(j => j.jobId), ['102', '101', '200', '150']);
    });

    it('sorts non-running categories by job ID descending and orders split tasks of the same array ascending', () => {
        const a = job({ jobId: '101', state: 'PD', pendingReason: 'Priority' });
        const b = job({ jobId: '205_10', state: 'PD', pendingReason: 'Priority' });
        const c = job({ jobId: '205_2', state: 'PD', pendingReason: 'Priority' });
        const d = job({ jobId: '205_[0-1]', state: 'PD', pendingReason: 'Priority' });
        assert.deepEqual(sortCategoryJobs('pending', [a, b, c, d]).map(j => j.jobId), ['205_[0-1]', '205_2', '205_10', '101']);
    });

    it('formats the Running header ending-soon note only when count is positive', () => {
        assert.equal(describeEndingSoonCount(0), undefined);
        assert.equal(describeEndingSoonCount(1), '1 ending soon');
        assert.equal(describeEndingSoonCount(3), '3 ending soon');
    });
});

describe('Pending category next estimated start and sorting', () => {
    const now = new Date('2026-12-22T18:00:00Z');

    it('interprets timezone-less cluster start times using clusterUtcOffsetMinutes', () => {
        // 19:14 CET (+01:00) == 18:14 UTC (14 minutes from now)
        const parsed = parseJobStartTimeMs({
            startTime: '2026-12-22T19:14:00',
            clusterUtcOffsetMinutes: 60,
        });
        assert.equal(parsed, Date.parse('2026-12-22T18:14:00Z'));

        // Explicit Z ignores clusterUtcOffsetMinutes
        assert.equal(
            parseJobStartTimeMs({ startTime: '2026-12-22T18:14:00Z', clusterUtcOffsetMinutes: 60 }),
            Date.parse('2026-12-22T18:14:00Z'),
        );
        assert.equal(parseJobStartTimeMs({ startTime: 'N/A' }), undefined);
        assert.equal(parseJobStartTimeMs({ startTime: 'Unknown' }), undefined);
    });

    it('formats the Pending header label with proper casing across durations', () => {
        const nowMs = now.getTime();
        assert.equal(formatNextPendingStartLabel(nowMs - 5 * 60_000, nowMs), 'Next soon');
        assert.equal(formatNextPendingStartLabel(nowMs + 30_000, nowMs), 'Next soon');
        assert.equal(formatNextPendingStartLabel(nowMs + 14 * 60_000, nowMs), 'Next ~14m');
        assert.equal(formatNextPendingStartLabel(nowMs + 95 * 60_000, nowMs), 'Next ~1h 35m');
        assert.equal(formatNextPendingStartLabel(nowMs + 52 * 3600_000, nowMs), 'Next ~2d 4h');
    });

    it('picks the soonest eligible pending job and ignores held, never-run, N/A, and stale past times', () => {
        const queue = [
            job({ jobId: '100', state: 'PD', pendingReason: 'JobHeldUser', startTime: '2026-12-22T18:02:00Z' }),
            job({ jobId: '101', state: 'PD', pendingReason: 'DependencyNeverSatisfied', startTime: '2026-12-22T18:03:00Z' }),
            job({ jobId: '102', state: 'PD', pendingReason: 'Priority', startTime: '2026-12-22T17:00:00Z' }), // stale >30m in past
            job({ jobId: '103', state: 'PD', pendingReason: 'Priority', startTime: 'Unknown' }),
            job({ jobId: '104', state: 'PD', name: 'later-run', pendingReason: 'Resources', startTime: '2026-12-22T19:30:00Z' }),
            job({ jobId: '105', state: 'PD', name: 'sooner-run', pendingReason: 'Resources', startTime: '2026-12-22T19:14:00', clusterUtcOffsetMinutes: 60 }),
        ];

        const next = findNextPendingStart(queue, new QueueDependencies(queue), now);
        assert.equal(next?.job.jobId, '105');
        assert.equal(next?.headerLabel, 'Next ~14m');

        assert.equal(findNextPendingStart([queue[0], queue[1], queue[2], queue[3]], new QueueDependencies(queue), now), undefined);
    });

    it('pins pending jobs with valid estimated start times to the top (soonest first), then newest job ID first', () => {
        const noEstimateNew = job({ jobId: '300', state: 'PD', pendingReason: 'Priority', startTime: 'N/A' });
        const noEstimateOld = job({ jobId: '250', state: 'PD', pendingReason: 'Priority', startTime: 'Unknown' });
        const inTwoHours = job({ jobId: '200', state: 'PD', pendingReason: 'Resources', startTime: '2026-12-22T20:00:00Z' });
        const inTenMin = job({ jobId: '150', state: 'PD', pendingReason: 'Resources', startTime: '2026-12-22T18:10:00Z' });

        const sorted = sortCategoryJobs('pending', [noEstimateOld, inTwoHours, noEstimateNew, inTenMin], now);
        assert.deepEqual(sorted.map(j => j.jobId), ['150', '200', '300', '250']);
    });
});
