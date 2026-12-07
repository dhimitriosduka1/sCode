import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { SlurmJob } from '../slurmService';
import { describeStrandedJobs, parseDependency, QueueDependencies, readCancelTarget } from '../jobDependencies';

function job(jobId: string, name: string, overrides: Partial<SlurmJob> = {}): SlurmJob {
    const pending = overrides.dependency !== undefined || overrides.pendingReason !== undefined;
    return {
        jobId,
        name,
        state: pending ? 'PD' : 'R',
        time: '0:00',
        partition: 'gpu',
        nodes: 'N/A',
        stdoutPath: 'N/A',
        stderrPath: 'N/A',
        timeLimit: '01:00:00',
        startTime: 'N/A',
        workDir: '/tmp',
        submitScript: '/tmp/job.sbatch',
        ...(pending ? { pendingReason: 'Dependency' } : {}),
        ...overrides,
    };
}

const ids = (jobs: SlurmJob[]) => jobs.map((each) => each.jobId);

describe('parseDependency', () => {
    it('reads squeue output, one job per condition with its state', () => {
        assert.deepEqual(parseDependency('afterok:123(unfulfilled),afterany:456_*(failed)'), {
            anyOf: false,
            conditions: [
                { type: 'afterok', jobId: '123', failed: false },
                { type: 'afterany', jobId: '456_*', failed: true },
            ],
        });
    });

    it('reads a dependency as typed, several jobs to one condition', () => {
        assert.deepEqual(parseDependency('afterok:1:2'), {
            anyOf: false,
            conditions: [
                { type: 'afterok', jobId: '1', failed: false },
                { type: 'afterok', jobId: '2', failed: false },
            ],
        });
    });

    it('reads `?` as any one being enough', () => {
        assert.equal(parseDependency('afterok:1(unfulfilled)?afterok:2(unfulfilled)')?.anyOf, true);
    });

    it('keeps the job of an after+delay condition and array tasks', () => {
        assert.deepEqual(parseDependency('after:5+10(unfulfilled),afterok:123_4(unfulfilled)')?.conditions, [
            { type: 'after', jobId: '5', failed: false },
            { type: 'afterok', jobId: '123_4', failed: false },
        ]);
    });

    it('reads singleton, which names no job', () => {
        assert.deepEqual(parseDependency('singleton(unfulfilled)')?.conditions, [{ type: 'singleton', failed: false }]);
    });

    it('has nothing to wait for when Slurm reports none', () => {
        for (const value of [undefined, '', '(null)', 'None', 'N/A']) {
            assert.equal(parseDependency(value), undefined, String(value));
        }
    });
});

describe('readCancelTarget', () => {
    it('tells a whole job or array from part of an array', () => {
        assert.deepEqual(readCancelTarget('1002'), { base: '1002', whole: true });
        assert.deepEqual(readCancelTarget('200_2'), { base: '200', whole: false, tasks: '2' });
        assert.deepEqual(readCancelTarget('200_[1-3]'), { base: '200', whole: false, tasks: '1-3' });
        assert.deepEqual(readCancelTarget('91004_[3-10%2]'), { base: '91004', whole: false, tasks: '3-10%2' });
    });
});

describe('QueueDependencies.describe', () => {
    const trainA = job('1002', 'train-a');
    const trainB = job('1003', 'train-b');

    it('names the queued jobs a pending job waits for, with their IDs', () => {
        const evalJob = job('1005', 'eval', { dependency: 'afterok:1002(unfulfilled),afterok:1003(unfulfilled)' });
        assert.deepEqual(new QueueDependencies([trainA, trainB, evalJob]).describe(evalJob), {
            kind: 'waiting',
            jobs: ['train-a (1002)', 'train-b (1003)'],
            anyOf: false,
        });
    });

    it('tells apart queued jobs that share a name', () => {
        const evalJob = job('1005', 'eval', { dependency: 'afterok:1002(unfulfilled),afterok:1003(unfulfilled)' });
        const queue = new QueueDependencies([job('1002', 'train'), job('1003', 'train'), evalJob]);
        assert.deepEqual(queue.describe(evalJob), { kind: 'waiting', jobs: ['train (1002)', 'train (1003)'], anyOf: false });
    });

    it('gives an array by its base ID, and one task by its own', () => {
        const aggregate = job('301', 'aggregate', { dependency: 'afterok:200_*(unfulfilled),afterok:200_2(unfulfilled)' });
        const queue = new QueueDependencies([job('200_1', 'sweep'), job('200_2', 'sweep'), aggregate]);
        assert.deepEqual(queue.describe(aggregate), { kind: 'waiting', jobs: ['sweep (200)', 'sweep (200_2)'], anyOf: false });
    });

    it('gives the ID of a job not in the queue', () => {
        const evalJob = job('1005', 'eval', { dependency: 'afterok:998(unfulfilled)' });
        assert.deepEqual(new QueueDependencies([evalJob]).describe(evalJob), { kind: 'waiting', jobs: ['998'], anyOf: false });
    });

    it('names the earlier jobs a singleton waits for', () => {
        const first = job('1010', 'finetune');
        const second = job('1011', 'finetune', { dependency: 'singleton(unfulfilled)' });
        assert.deepEqual(new QueueDependencies([first, second]).describe(second), { kind: 'waiting', jobs: ['finetune (1010)'], anyOf: false });
    });

    it('leaves out a failed alternative while another can still be met', () => {
        const evalJob = job('1005', 'eval', { dependency: 'afterok:998(failed)?afterok:1002(unfulfilled)' });
        assert.deepEqual(new QueueDependencies([trainA, evalJob]).describe(evalJob), {
            kind: 'waiting',
            jobs: ['train-a (1002)'],
            anyOf: true,
        });
    });

    it('says a job whose dependency failed never runs, and which job failed', () => {
        const plot = job('1007', 'plot', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        assert.deepEqual(new QueueDependencies([plot]).describe(plot), { kind: 'never', failed: ['998'], succeeded: [], waitsOn: [] });
    });

    // Slurm fails afternotok when the job it waits on succeeds
    it('says which job succeeded when an afternotok job never runs', () => {
        const fallback = job('1005', 'fallback', { dependency: 'afternotok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        assert.deepEqual(new QueueDependencies([fallback]).describe(fallback), { kind: 'never', failed: [], succeeded: ['998'], waitsOn: [] });
    });

    it('carries "never runs" down the chain, whatever the condition type', () => {
        const plot = job('1007', 'plot', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        // Slurm still says Dependency for these: they wait on a job that never ends
        const publish = job('1008', 'publish', { dependency: 'afterok:1007(unfulfilled)' });
        const cleanup = job('1009', 'cleanup', { dependency: 'afterany:1008(unfulfilled)' });
        const queue = new QueueDependencies([plot, publish, cleanup]);
        assert.deepEqual(queue.describe(publish), { kind: 'never', failed: [], succeeded: [], waitsOn: ['plot (1007)'] });
        assert.deepEqual(queue.describe(cleanup), { kind: 'never', failed: [], succeeded: [], waitsOn: ['publish (1008)'] });
    });

    // aftercorr pairs task with task: eval's task 0 waits only for train's task 0
    it('carries "never runs" down an aftercorr chain only to the task with the same index', () => {
        const evalRunnable = job('300_0', 'eval', { dependency: 'aftercorr:200_*(unfulfilled)' });
        const evalStuck = job('300_1', 'eval', { dependency: 'aftercorr:200_*(unfulfilled)' });
        const queue = new QueueDependencies([
            job('200_0', 'train'),
            job('200_1', 'train', { dependency: 'aftercorr:100_*(failed)', pendingReason: 'DependencyNeverSatisfied' }),
            evalRunnable,
            evalStuck,
        ]);
        assert.deepEqual(queue.describe(evalRunnable), { kind: 'waiting', jobs: ['train (200)'], anyOf: false });
        assert.deepEqual(queue.describe(evalStuck), { kind: 'never', failed: [], succeeded: [], waitsOn: ['train (200)'] });
    });

    it('takes Slurm\'s word that a dependency can never be met', () => {
        const stuck = job('1007', 'stuck', { pendingReason: 'DependencyNeverSatisfied' });
        assert.deepEqual(new QueueDependencies([stuck]).describe(stuck), { kind: 'never', failed: [], succeeded: [], waitsOn: [] });
    });

    // Slurm leaves a held job's dependency as (unfulfilled) until released, even
    // when another job in the queue already has the exact same condition marked (failed)
    it('recognizes a held job\'s dependency as failed when another job already proved that condition failed', () => {
        const failed = job('1007', 'eval', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        const heldSame = job('1008', 'held-eval', { dependency: 'afterok:998(unfulfilled)', pendingReason: 'JobHeldUser' });
        const heldOtherType = job('1009', 'held-cleanup', { dependency: 'afterany:998(unfulfilled)', pendingReason: 'JobHeldUser' });
        const failedArrayTask = job('1010', 'task-check', { dependency: 'afterok:999_3(failed)', pendingReason: 'DependencyNeverSatisfied' });
        const heldWholeArray = job('1011', 'held-agg', { dependency: 'afterok:999_*(unfulfilled)', pendingReason: 'JobHeldUser' });
        const queue = new QueueDependencies([failed, heldSame, heldOtherType, failedArrayTask, heldWholeArray]);
        assert.deepEqual(queue.describe(heldSame), { kind: 'never', failed: ['998'], succeeded: [], waitsOn: [] });
        assert.deepEqual(queue.describe(heldOtherType), { kind: 'waiting', jobs: ['998'], anyOf: false });
        assert.deepEqual(queue.describe(heldWholeArray), { kind: 'never', failed: ['999'], succeeded: [], waitsOn: [] });
    });

    it('has nothing to say about running jobs or jobs without a dependency', () => {
        const queued = job('1005', 'eval', { pendingReason: 'Priority' });
        const queue = new QueueDependencies([trainA, queued]);
        assert.equal(queue.describe(trainA), undefined);
        assert.equal(queue.describe(queued), undefined);
    });
});

describe('QueueDependencies.strandedByCancel', () => {
    const trainA = job('1002', 'train-a');

    it('finds jobs that need the cancelled job to succeed, and jobs that need those', () => {
        const queue = new QueueDependencies([
            trainA,
            job('1005', 'eval', { dependency: 'afterok:1002(unfulfilled)' }),
            job('1006', 'report', { dependency: 'afterok:1005(unfulfilled)' }),
        ]);
        assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('1002'))), ['1005', '1006']);
    });

    // A cancel ends the job, which is all these wait for (afternotok counts
    // a cancel as a failure), so they still run
    it('leaves jobs that only wait for the cancelled job to end or start', () => {
        const queue = new QueueDependencies([
            trainA,
            job('1005', 'any', { dependency: 'afterany:1002(unfulfilled)' }),
            job('1006', 'on-failure', { dependency: 'afternotok:1002(unfulfilled)' }),
            job('1007', 'on-start', { dependency: 'after:1002(unfulfilled)' }),
        ]);
        assert.deepEqual(queue.strandedByCancel(readCancelTarget('1002')), []);
    });

    // Cancelling eval along with train-a ends it, which is all cleanup waits for
    it('leaves a job that only waits for a stranded job to end, since that one is cancelled too', () => {
        const queue = new QueueDependencies([
            trainA,
            job('1005', 'eval', { dependency: 'afterok:1002(unfulfilled)' }),
            job('1006', 'cleanup', { dependency: 'afterany:1005(unfulfilled)' }),
        ]);
        assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('1002'))), ['1005']);
    });

    it('leaves a job with another way to run', () => {
        const queue = new QueueDependencies([
            trainA,
            job('1003', 'train-b'),
            job('1005', 'eval', { dependency: 'afterok:1002(unfulfilled)?afterok:1003(unfulfilled)' }),
        ]);
        assert.deepEqual(queue.strandedByCancel(readCancelTarget('1002')), []);
        assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('1003'))), []);
    });

    it('counts an alternative that already failed as no way to run', () => {
        const queue = new QueueDependencies([
            trainA,
            job('1005', 'eval', { dependency: 'afterok:998(failed)?afterok:1002(unfulfilled)' }),
        ]);
        assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('1002'))), ['1005']);
    });

    it('leaves out jobs stranded for reasons of their own', () => {
        const queue = new QueueDependencies([
            trainA,
            job('1007', 'plot', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' }),
        ]);
        assert.deepEqual(queue.strandedByCancel(readCancelTarget('1002')), []);
    });

    it('offers the dependents of a job that already never runs', () => {
        const queue = new QueueDependencies([
            job('1007', 'plot', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' }),
            job('1008', 'publish', { dependency: 'afterok:1007(unfulfilled)' }),
        ]);
        assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('1007'))), ['1008']);
    });

    describe('arrays', () => {
        const queue = new QueueDependencies([
            job('200_1', 'sweep'),
            job('200_2', 'sweep'),
            job('200_[3-9]', 'sweep', { pendingReason: 'Priority' }),
            job('301', 'aggregate', { dependency: 'afterok:200_*(unfulfilled)' }),
            job('302', 'paired', { dependency: 'aftercorr:200(unfulfilled)' }),
            job('303', 'task-two', { dependency: 'afterok:200_2(unfulfilled)' }),
            job('304', 'task-five', { dependency: 'afterok:200_5(unfulfilled)' }),
        ]);

        // aftercorr pairs task with task: a dependent task whose partner already
        // succeeded still runs, and a dependent's pending tasks are cancelled together
        it('strands what needs the array when all of it is cancelled, but not an aftercorr dependent', () => {
            assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200'))), ['301', '303', '304']);
        });

        it('strands what needs the whole array or the cancelled task when one task is cancelled', () => {
            assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200_2'))), ['301', '303']);
        });

        // A task still inside the array's pending row (200_[3-9]) has no job
        // record of its own, so Slurm drops a dependency on it when it is
        // cancelled, rather than failing it: 304 runs
        it('leaves a job waiting on a task cancelled from inside the pending row', () => {
            assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200_5'))), ['301']);
        });

        it('strands what needs the whole array or a task of the cancelled range with a row of its own', () => {
            assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200_[1-3]'))), ['301', '303']);
            assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200_[1,3]'))), ['301']);
            assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200_[1-3:2]'))), ['301']);
            assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200_[4-6]'))), ['301']);
        });

        it('strands only what needs the whole array when its pending tasks are cancelled', () => {
            // 200_2 is running, so the cancel leaves it to finish for 303
            assert.deepEqual(ids(queue.strandedByCancel({ base: '200', whole: false })), ['301']);
        });

        // A pending task can get a row of its own (`400_1`), split off from the
        // pending row, e.g. by a hold; cancelling it fails what waits on it
        it('strands what needs a pending task with a row of its own', () => {
            const split = new QueueDependencies([
                job('400_[3-10%2]', 'sweep', { pendingReason: 'JobArrayTaskLimit' }),
                job('400_1', 'sweep', { pendingReason: 'JobHeldUser' }),
                job('501', 'task-nine', { dependency: 'afterok:400_9(unfulfilled)' }),
                job('502', 'task-one', { dependency: 'afterok:400_1(unfulfilled)' }),
            ]);
            assert.deepEqual(ids(split.strandedByCancel({ base: '400', whole: false })), ['502']);
            assert.deepEqual(ids(split.strandedByCancel(readCancelTarget('400_[1-9]'))), ['502']);
            assert.deepEqual(ids(split.strandedByCancel(readCancelTarget('400'))), ['501', '502']);
        });
    });
});

describe('describeStrandedJobs', () => {
    // Names the cancelled job: "it" read as the pending job itself
    it('puts one stranded job in a sentence naming the cancelled job', () => {
        assert.equal(
            describeStrandedJobs('dependent-eval', [job('91009', 'eval-report')]),
            '"eval-report" (91009) would never run without "dependent-eval" finishing successfully.',
        );
    });

    it('lists several stranded jobs', () => {
        assert.equal(
            describeStrandedJobs('train-transformer', [job('91003', 'dependent-eval'), job('91009', 'eval-report')]),
            'These 2 pending jobs would never run without "train-transformer" finishing successfully:\n\n'
                + '• dependent-eval (91003)\n• eval-report (91009)',
        );
    });

    it('counts all tasks represented by a stranded array row', () => {
        assert.equal(
            describeStrandedJobs('prep', [job('20_[1-5%2]', 'sweep')]),
            'These 5 pending jobs would never run without "prep" finishing successfully:\n\n• sweep (20_[1-5%2])',
        );
    });

    it('counts the jobs past the first ten', () => {
        const stranded = Array.from({ length: 12 }, (_, index) => job(String(2000 + index), `step-${index}`));
        const lines = describeStrandedJobs('prep', stranded).split('\n');
        assert.equal(lines[0], 'These 12 pending jobs would never run without "prep" finishing successfully:');
        assert.equal(lines.length, 2 + 10 + 1);
        assert.equal(lines[lines.length - 1], '…and 2 more');
    });
});

describe('pendingRowCancelIds', () => {
    // Task 1 of eval never runs, but its other pending tasks may: cancelling array 300 would take them too
    it('cancels a job or a task by its own ID, so the other tasks of an array stay', () => {
        const selected = [job('1007', 'plot'), job('300_1', 'eval')];
        assert.deepEqual(new QueueDependencies(selected).pendingRowCancelIds(selected), ['1007', '300_1']);
    });

    // scancel cancels a range one task at a time; the array ID takes the pending row in one go
    it('cancels an array\'s pending row by the array ID', () => {
        const selected = [job('500_[0-3%2]', 'sweep', { state: 'PD' }), job('1007', 'plot')];
        assert.deepEqual(new QueueDependencies(selected).pendingRowCancelIds(selected), ['500', '1007']);
    });

    it('uses the exact grouped range when another pending row of the same array is outside the selection', () => {
        const grouped = job('500_[1-3%2]', 'sweep', { state: 'PD' });
        const single = job('500_0', 'sweep', { state: 'PD' });
        const queue = new QueueDependencies([grouped, single]);
        assert.deepEqual(queue.pendingRowCancelIds([grouped]), ['500_[1-3%2]']);
        assert.deepEqual(queue.pendingRowCancelIds([grouped, single]), ['500']);
    });
});

describe('array tasks inside compressed rows', () => {
    // 200_4 can never run; tasks 0-3 still can, listed together as 200_[0-3]
    const parents = [
        job('200_[0-3]', 'train', { pendingReason: 'Priority' }),
        job('200_4', 'train', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' }),
    ];

    it('pairs an aftercorr task with its own index inside a compressed parent row', () => {
        const child = job('300_1', 'eval', { dependency: 'aftercorr:200(unfulfilled)' });
        const childStar = job('300_2', 'eval', { dependency: 'aftercorr:200_*(unfulfilled)' });
        const stuck = job('300_4', 'eval', { dependency: 'aftercorr:200(unfulfilled)' });
        const queue = new QueueDependencies([...parents, child, childStar, stuck]);
        assert.deepEqual(queue.describe(child), { kind: 'waiting', jobs: ['train (200)'], anyOf: false });
        assert.deepEqual(queue.describe(childStar), { kind: 'waiting', jobs: ['train (200)'], anyOf: false });
        assert.equal(queue.describe(stuck)?.kind, 'never');
        assert.deepEqual(ids(queue.neverRunCancelPlan([parents[1], stuck]).cancel), ['200_4', '300_4']);
    });

    it('leaves a compressed aftercorr row runnable while some of its partners can run', () => {
        const child = job('300_[1-4]', 'eval', { dependency: 'aftercorr:200(unfulfilled)' });
        assert.equal(new QueueDependencies([...parents, child]).describe(child)?.kind, 'waiting');
    });

    it('marks a compressed aftercorr row never-run when every partner task is stuck', () => {
        const allStuck = job('200_[0-4]', 'train', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        const child = job('300_[1-4]', 'eval', { dependency: 'aftercorr:200(unfulfilled)' });
        assert.equal(new QueueDependencies([allStuck, child]).describe(child)?.kind, 'never');
    });

    it('finds a job waiting on a specific task inside a stuck compressed row', () => {
        const blocked = job('200_[0-3]', 'train', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        const child = job('301', 'eval', { dependency: 'afterok:200_1(unfulfilled)' });
        assert.equal(new QueueDependencies([blocked, child]).describe(child)?.kind, 'never');
    });

    it('treats aftercorr on a non-array parent the same as afterok in strandedByCancel', () => {
        const parent = job('100', 'train');
        const child = job('101', 'eval', { dependency: 'aftercorr:100(unfulfilled)' });
        const queue = new QueueDependencies([parent, child]);
        assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('100'))), ['101']);
    });

    it('offers only the matching aftercorr task when cancelling one task of a parent array', () => {
        const queue = new QueueDependencies([
            job('200_1', 'train', { pendingReason: 'JobHeldUser' }),
            job('200_[2-3]', 'train', { pendingReason: 'Priority' }),
            job('300_1', 'eval', { dependency: 'aftercorr:200(unfulfilled)' }),
            job('300_[2-3]', 'eval', { dependency: 'aftercorr:200(unfulfilled)' }),
        ]);
        assert.deepEqual(ids(queue.strandedByCancel(readCancelTarget('200_1'))), ['300_1']);
    });
});

describe('static never-run reasons and circular dependencies', () => {
    it('marks static non-dependency reasons as never-run and propagates down dependency chains', () => {
        const deletedRes = job('100', 'prep', { pendingReason: 'ReservationDeleted' });
        const child = job('101', 'train', { dependency: 'afterok:100(unfulfilled)' });
        const queue = new QueueDependencies([deletedRes, child]);

        assert.deepEqual(queue.describe(deletedRes), {
            kind: 'never',
            failed: [],
            succeeded: [],
            waitsOn: [],
            reason: 'ReservationDeleted',
        });
        assert.deepEqual(queue.describe(child), {
            kind: 'never',
            failed: [],
            succeeded: [],
            waitsOn: ['prep (100)'],
        });
    });

    it('leaves dynamic and transient Slurm reasons out of never-run', () => {
        const transientReasons = [
            'Priority',
            'Resources',
            'PartitionNodeLimit',
            'PartitionCpuLimit',
            'ReqNodeNotAvail',
            'Constraints',
            'AssocGrpCpuLimit',
            'AssocMaxJobsLimit',
            'QOSMaxCpuPerUserLimit',
            'QOSMaxJobsPerUserLimit',
            'MaxCpuPerAccount',
            'QOSJobLimit',
        ];
        const jobs = transientReasons.map((reason, idx) => job(String(1000 + idx), `job-${idx}`, { pendingReason: reason }));
        const queue = new QueueDependencies(jobs);
        for (const item of jobs) {
            assert.equal(queue.describe(item), undefined, `Expected ${item.pendingReason} to stay runnable`);
        }
    });

    it('detects circular dependencies and self-dependencies while leaving ? escape hatches alone', () => {
        const a = job('100', 'step-a', { dependency: 'afterok:101(unfulfilled)' });
        const b = job('101', 'step-b', { dependency: 'afterok:100(unfulfilled)' });
        const downstream = job('102', 'step-c', { dependency: 'afterok:101(unfulfilled)' });
        const cycleQueue = new QueueDependencies([a, b, downstream]);
        assert.deepEqual(cycleQueue.describe(a), {
            kind: 'never',
            failed: [],
            succeeded: [],
            waitsOn: ['step-b (101)'],
            circular: true,
        });
        assert.deepEqual(cycleQueue.describe(b), {
            kind: 'never',
            failed: [],
            succeeded: [],
            waitsOn: ['step-a (100)'],
            circular: true,
        });
        assert.equal(cycleQueue.describe(downstream)?.kind, 'never');

        // Self-dependency
        const selfDep = job('200', 'self', { dependency: 'afterok:200(unfulfilled)' });
        assert.equal(new QueueDependencies([selfDep]).describe(selfDep)?.kind, 'never');

        // Escape hatch via ? to a running job breaks the deadlock
        const running = job('300', 'runner');
        const escapeA = job('301', 'alt-a', { dependency: 'afterok:302(unfulfilled)?afterok:300(unfulfilled)' });
        const escapeB = job('302', 'alt-b', { dependency: 'afterok:301(unfulfilled)' });
        const escapeQueue = new QueueDependencies([running, escapeA, escapeB]);
        assert.equal(escapeQueue.describe(escapeA)?.kind, 'waiting');
        assert.equal(escapeQueue.describe(escapeB)?.kind, 'waiting');

        // Job waiting on another user's job (absent from queue) is NOT circular
        const external = job('400', 'ext', { dependency: 'afterok:99999(unfulfilled)' });
        assert.equal(new QueueDependencies([external]).describe(external)?.kind, 'waiting');
    });
});

describe('QueueDependencies.neverRunCancelPlan', () => {
    it('keeps afterany, afternotok, after, afterburstbuffer, and singleton jobs unblocked by cancelling', () => {
        const blocked = job('100', 'train', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        const report = job('101', 'report', { dependency: 'afterok:100(unfulfilled)' });
        const cleanup = job('102', 'cleanup', { dependency: 'afterany:100(unfulfilled)' });
        const onFail = job('103', 'on-fail', { dependency: 'afternotok:100(unfulfilled)' });
        const onStart = job('104', 'on-start', { dependency: 'after:100+5(unfulfilled)' });
        const bb = job('105', 'bb', { dependency: 'afterburstbuffer:100(unfulfilled)' });
        const nextSingleton = job('106', 'train', { dependency: 'singleton(unfulfilled)' });
        const notify = job('107', 'notify', { dependency: 'afterok:102(unfulfilled)' });
        const all = [blocked, report, cleanup, onFail, onStart, bb, nextSingleton, notify];
        const queue = new QueueDependencies(all);

        for (const item of all) {
            assert.equal(queue.describe(item)?.kind, 'never', `${item.name} should be never-run while 100 sits stuck`);
        }

        const plan = queue.neverRunCancelPlan(all);
        assert.deepEqual(ids(plan.cancel), ['100', '101']);
        assert.deepEqual(ids(plan.freed), ['102', '103', '104', '105', '106', '107']);
    });

    it('cancels static never-run jobs and their afterok children while keeping afterany children', () => {
        const bad = job('100', 'bad-res', { pendingReason: 'ReservationDeleted' });
        const depOk = job('101', 'dep-ok', { dependency: 'afterok:100(unfulfilled)' });
        const depAny = job('102', 'dep-any', { dependency: 'afterany:100(unfulfilled)' });
        const queue = new QueueDependencies([bad, depOk, depAny]);

        const plan = queue.neverRunCancelPlan([bad, depOk, depAny]);
        assert.deepEqual(ids(plan.cancel), ['100', '101']);
        assert.deepEqual(ids(plan.freed), ['102']);
    });

    it('cancels a circular dependency core while keeping downstream afterany jobs', () => {
        const a = job('100', 'step-a', { dependency: 'afterok:101(unfulfilled)' });
        const b = job('101', 'step-b', { dependency: 'afterok:100(unfulfilled)' });
        const cleanup = job('102', 'cleanup', { dependency: 'afterany:100(unfulfilled)' });
        const queue = new QueueDependencies([a, b, cleanup]);

        const plan = queue.neverRunCancelPlan([a, b, cleanup]);
        assert.deepEqual(ids(plan.cancel), ['100', '101']);
        assert.deepEqual(ids(plan.freed), ['102']);
    });

    it('cancels a filtered subset row when its stuck predecessor is not in the selected rows', () => {
        const blocked = job('100', 'train', { dependency: 'afterok:998(failed)', pendingReason: 'DependencyNeverSatisfied' });
        const cleanup = job('101', 'cleanup', { dependency: 'afterany:100(unfulfilled)' });
        const queue = new QueueDependencies([blocked, cleanup]);

        // Only cleanup is selected (e.g. search filtered out 100), so 100 is not being cancelled
        const plan = queue.neverRunCancelPlan([cleanup]);
        assert.deepEqual(ids(plan.cancel), ['101']);
        assert.deepEqual(ids(plan.freed), []);
    });
});
