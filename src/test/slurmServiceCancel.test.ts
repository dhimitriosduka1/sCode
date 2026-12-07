import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    buildScancelCommands,
    buildScontrolJobCommands,
    canUserReleaseJob,
    formatScancelJobIds,
    getStaticNeverRunReason,
    isAdminHold,
    isJobHeld,
    isMixedCategoryArrayRow,
    isNeverRunReason,
    MAX_SCANCEL_ARG_LENGTH,
    MAX_SCANCEL_COMMAND_LENGTH,
    replaceMixedArrayRows,
    SlurmCommandRunner,
    SlurmJob,
    SlurmService,
} from '../slurmService';
import {
    formatCompressedArrayTaskList,
    parseArrayTaskRanges,
    rangesCoveredBy,
    rangesOverlap,
} from '../jobCount';
import { QueueDependencies } from '../jobDependencies';
import { groupJobsByStatusCategory } from '../slurmJobRow';

describe('SlurmService cancellation commands', () => {
    it('cancels all pending jobs for the current user', async () => {
        const commands: string[] = [];
        const commandRunner: SlurmCommandRunner = async (command) => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        };
        const service = new SlurmService(undefined, undefined, commandRunner);

        const result = await service.cancelAllPendingJobs();

        assert.deepEqual(commands, ['scancel --state=PENDING -u $USER']);
        assert.deepEqual(result, {
            success: true,
            message: 'All pending jobs cancelled successfully',
        });
    });

    it('reports failures when pending job cancellation fails', async () => {
        const commands: string[] = [];
        const commandRunner: SlurmCommandRunner = async (command) => {
            commands.push(command);
            throw new Error('scheduler refused request');
        };
        const service = new SlurmService(undefined, undefined, commandRunner);

        const originalConsoleError = console.error;
        console.error = () => undefined;
        let result;
        try {
            result = await service.cancelAllPendingJobs();
        } finally {
            console.error = originalConsoleError;
        }

        assert.deepEqual(commands, ['scancel --state=PENDING -u $USER']);
        assert.deepEqual(result, {
            success: false,
            message: 'Failed to cancel pending jobs: scheduler refused request',
        });
    });

    // A job's dependents can be arrays with tasks already running, which must
    // keep running: scancel's state filter leaves them alone. One scancel, as
    // each would take its own session on a shared SSH connection.
    it('cancels only the pending part of the given jobs, in one scancel', async () => {
        const commands: string[] = [];
        const commandRunner: SlurmCommandRunner = async (command) => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        };
        const service = new SlurmService(undefined, undefined, commandRunner);

        const result = await service.cancelPendingJobs(['456', '789']);

        assert.deepEqual(commands, ["scancel --state=PENDING '456' '789'"]);
        assert.deepEqual(result, {
            success: true,
            message: 'Pending jobs in 456, 789 cancelled successfully',
        });
    });

    it('converts a grouped array display ID to an exact cancellation target', async () => {
        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        });

        const result = await service.cancelPendingJobs(['456_[1-5:2,9%2]']);

        assert.equal(result.success, true);
        assert.deepEqual(commands, ["scancel --state=PENDING '456_[1,3,5,9]'"]);
    });

    it('reports failures when cancelling the pending part of jobs fails', async () => {
        const commandRunner: SlurmCommandRunner = async () => {
            throw new Error('Invalid job id specified');
        };
        const service = new SlurmService(undefined, undefined, commandRunner);

        const originalConsoleError = console.error;
        console.error = () => undefined;
        let result;
        try {
            result = await service.cancelPendingJobs(['456', '789']);
        } finally {
            console.error = originalConsoleError;
        }

        assert.deepEqual(result, {
            success: false,
            message: 'Failed to cancel pending jobs in 456, 789: Invalid job id specified',
        });
    });

    it('simplifies :1 stepped ranges without expanding every index', () => {
        assert.deepEqual(formatScancelJobIds('456_[0-1000:1%5]'), ['456_[0-1000]']);
    });

    it('chunks large stepped ranges across bounded scancel arguments and commands', async () => {
        const targets = formatScancelJobIds('456_[0-20:2]', 15);
        assert.deepEqual(targets, [
            '456_[0,2,4,6,8]',
            '456_[10,12,14]',
            '456_[16,18,20]',
        ]);

        const commands = buildScancelCommands('scancel', ['456_[0-20:2]'], 15, 45);
        assert.deepEqual(commands, [
            "scancel '456_[0,2,4,6,8]' '456_[10,12,14]'",
            "scancel '456_[16,18,20]'",
        ]);

        const executed: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            executed.push(command);
            return { stdout: '', stderr: '' };
        });

        const result = await service.cancelJob('456_[0-50000:2]');
        assert.equal(result.success, true);
        assert.ok(executed.length > 1);
        for (const command of executed) {
            assert.ok(command.length <= MAX_SCANCEL_COMMAND_LENGTH);
            const quotedArgs = command.match(/'[^']+'/g) ?? [];
            assert.ok(quotedArgs.length > 0);
            for (const arg of quotedArgs) {
                assert.ok(arg.length - 2 <= MAX_SCANCEL_ARG_LENGTH);
            }
        }
    });

    it('requests full ArrayTaskId in getJobArrayInfo and returns null if truncated', async () => {
        const commands: string[] = [];
        const fullService = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return {
                stdout: 'JobId=54206679 ArrayJobId=54206679 ArrayTaskId=0,2,4,8,10,120%5 JobName=test\n',
                stderr: '',
            };
        });

        assert.deepEqual(await fullService.getJobArrayInfo('54206679'), { minIndex: 0, maxIndex: 120 });
        assert.deepEqual(commands, ['env SLURM_BITSTR_LEN=0 scontrol show job 54206679']);

        const truncatedService = new SlurmService(undefined, undefined, async () => ({
            stdout: 'JobId=54206679 ArrayJobId=54206679 ArrayTaskId=0,2,4,42,4...%5 JobName=test\n',
            stderr: '',
        }));
        assert.equal(await truncatedService.getJobArrayInfo('54206679'), null);
    });

    it('does not invoke scancel when cancelPendingJobs or cancelJobs receives an empty list', async () => {
        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        });

        assert.equal((await service.cancelPendingJobs([])).success, true);
        assert.equal((await service.cancelJobs([])).success, true);
        assert.deepEqual(commands, []);
    });

    it('cancels a specific list of running jobs in one bounded scancel call', async () => {
        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        });

        const result = await service.cancelJobs(['101', '102_3']);
        assert.equal(result.success, true);
        assert.deepEqual(commands, ["scancel '101' '102_3'"]);
    });

    it('isolates Pending, Held, and Never Runs when cancelling by category', async () => {
        const makeJob = (overrides: Partial<SlurmJob>): SlurmJob => ({
            jobId: '100',
            name: 'job',
            state: 'PD',
            time: '0:00',
            partition: 'gpu',
            nodes: 'N/A',
            stdoutPath: 'N/A',
            stderrPath: 'N/A',
            timeLimit: '01:00:00',
            startTime: 'Unknown',
            workDir: '/tmp',
            submitScript: '/tmp/job.sh',
            ...overrides,
        });
        const queue = [
            makeJob({ jobId: '200_0', state: 'R' }),
            makeJob({ jobId: '200_[1-3]', pendingReason: 'Resources' }),
            makeJob({ jobId: '200_4', pendingReason: 'JobHeldUser' }),
            makeJob({ jobId: '201', pendingReason: 'Priority' }),
            makeJob({ jobId: '202', pendingReason: 'JobHeldAdmin' }),
            makeJob({ jobId: '203', pendingReason: 'DependencyNeverSatisfied', dependency: 'afterok:99(failed)' }),
        ];
        const deps = new QueueDependencies(queue);
        const grouped = groupJobsByStatusCategory(queue, deps);

        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        });

        await service.cancelPendingJobs(deps.pendingRowCancelIds(grouped.pending));
        await service.cancelPendingJobs(deps.pendingRowCancelIds(grouped.held));
        await service.cancelPendingJobs(deps.pendingRowCancelIds(grouped.neverRuns));

        assert.deepEqual(commands, [
            "scancel --state=PENDING '200_[1-3]' '201'",
            "scancel --state=PENDING '200_4' '202'",
            "scancel --state=PENDING '203'",
        ]);
    });
});

describe('SlurmService hold and release helpers', () => {
    const makeJob = (overrides: Partial<SlurmJob>): SlurmJob => ({
        jobId: '100',
        name: 'job',
        state: 'PD',
        time: '0:00',
        partition: 'gpu',
        nodes: 'N/A',
        stdoutPath: 'N/A',
        stderrPath: 'N/A',
        timeLimit: '01:00:00',
        startTime: 'Unknown',
        workDir: '/tmp',
        submitScript: '/tmp/job.sh',
        ...overrides,
    });

    it('distinguishes user-releasable holds from administrator holds', () => {
        assert.equal(isAdminHold('JobHeldAdmin'), true);
        assert.equal(isAdminHold('(JobHeldAdmin)'), true);
        assert.equal(isAdminHold('JobHeldUser'), false);
        assert.equal(isAdminHold('JobHoldMaxRequeue'), false);
        assert.equal(isAdminHold(undefined), false);

        assert.equal(isJobHeld('JobHeldAdmin'), true);
        assert.equal(canUserReleaseJob('JobHeldUser'), true);
        assert.equal(canUserReleaseJob('JobHoldMaxRequeue'), true);
        assert.equal(canUserReleaseJob('JobHeldAdmin'), false);
        assert.equal(canUserReleaseJob('Resources'), false);
    });

    it('preserves array task ranges, expands stepped ranges, deduplicates, and chunks scontrol job commands', () => {
        assert.deepEqual(
            buildScontrolJobCommands('scontrol hold', ['500_[1-3]', '500_[4-6%2]', '500_[1-3%2]', '501']),
            ["scontrol hold '500_[1-3]' '500_[4-6]' 501"],
        );
        assert.deepEqual(
            buildScontrolJobCommands('scontrol hold', ['500_[0-6:2]', '500_3']),
            ["scontrol hold '500_[0,2,4,6]' 500_3"],
        );
        assert.deepEqual(
            buildScontrolJobCommands('scontrol release', ['1001', '1002', '1003', '1004'], 27),
            ['scontrol release 1001 1002', 'scontrol release 1003 1004'],
        );
    });

    it('holds only targeted non-held pending jobs in holdPendingJobs and skips unsplit mixed array rows', async () => {
        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        });

        const result = await service.holdPendingJobs([
            makeJob({ jobId: '101', pendingReason: 'Resources' }),
            makeJob({ jobId: '102_[1-3%2]', pendingReason: 'Priority' }),
            makeJob({ jobId: '103', pendingReason: 'JobHeldUser' }),
            makeJob({ jobId: '104', state: 'R' }),
            makeJob({ jobId: '105_[0-3]', pendingReason: 'Priority,JobHeldUser' }),
        ]);

        assert.deepEqual(commands, ["scontrol hold 101 '102_[1-3]'"]);
        assert.deepEqual(result, {
            success: true,
            message: 'Held 4 pending jobs.',
        });
    });

    it('targets exact array task IDs, compressed ranges, and stepped ranges in holdJob, releaseJob, and updateJobDependency', async () => {
        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        });

        await service.holdJob('200_3');
        await service.holdJob('200_[0-2%4]');
        await service.holdJob('200_[0-4:2]');
        await service.releaseJob('200_[1,3%4]');
        await service.updateJobDependency('200_[2-3%4]', 'afterok:100');
        await service.updateJobDependency('200_5', '');

        assert.deepEqual(commands, [
            'scontrol hold 200_3',
            "scontrol hold '200_[0-2]'",
            "scontrol hold '200_[0,2,4]'",
            "scontrol release '200_[1,3]'",
            "scontrol update jobid='200_[2-3]' Dependency='afterok:100'",
            "scontrol update jobid=200_5 Dependency=''",
        ]);
    });

    it('computes getJobArrayInfo bounds across all scontrol ArrayTaskId blocks and stepped endpoints', async () => {
        const service = new SlurmService(undefined, undefined, async () => ({
            stdout: [
                'JobId=500_0 ArrayJobId=500 ArrayTaskId=0 JobState=RUNNING',
                'JobId=500_2 ArrayJobId=500 ArrayTaskId=2 JobState=PENDING Reason=JobHeldUser',
                'JobId=500_4 ArrayJobId=500 ArrayTaskId=4-9:2%2 JobState=PENDING Reason=Priority',
            ].join('\n'),
            stderr: '',
        }));

        // 4-9:2 reaches 8 (not 9), and block 0 gives minIndex 0
        assert.deepEqual(await service.getJobArrayInfo('500'), { minIndex: 0, maxIndex: 8 });
    });

    it('skips admin-held jobs in releaseHeldJobs and explains when none are user-releasable', async () => {
        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            return { stdout: '', stderr: '' };
        });

        const mixed = await service.releaseHeldJobs([
            makeJob({ jobId: '201', pendingReason: 'JobHeldUser' }),
            makeJob({ jobId: '202', pendingReason: 'JobHeldAdmin' }),
            makeJob({ jobId: '203', pendingReason: 'JobHoldMaxRequeue' }),
        ]);

        assert.deepEqual(commands, ['scontrol release 201 203']);
        assert.deepEqual(mixed, {
            success: true,
            message: 'Released 2 held jobs.',
        });

        const adminOnlyCommands: string[] = [];
        const adminOnlyService = new SlurmService(undefined, undefined, async command => {
            adminOnlyCommands.push(command);
            return { stdout: '', stderr: '' };
        });
        const adminOnly = await adminOnlyService.releaseHeldJobs([
            makeJob({ jobId: '202', pendingReason: 'JobHeldAdmin' }),
        ]);
        assert.deepEqual(adminOnlyCommands, []);
        assert.equal(adminOnly.success, false);
        assert.match(adminOnly.message, /administrator/i);
    });

    it('reports a clear admin-hold message when scontrol release fails with Access/permission denied', async () => {
        const service = new SlurmService(undefined, undefined, async () => {
            throw new Error('slurm_update error: Access/permission denied');
        });

        const originalConsoleError = console.error;
        console.error = () => undefined;
        let singleResult;
        let bulkResult;
        try {
            singleResult = await service.releaseJob('53509179');
            bulkResult = await service.releaseHeldJobs([
                makeJob({ jobId: '53509179', pendingReason: 'JobHeldUser' }),
            ]);
        } finally {
            console.error = originalConsoleError;
        }

        assert.equal(singleResult.success, false);
        assert.match(singleResult.message, /held by an administrator/i);
        assert.equal(bulkResult.success, false);
        assert.match(bulkResult.message, /held by an administrator/i);
    });
});

describe('Never-run reason classification and mixed-array splitting', () => {
    it('classifies static vs dynamic Slurm pending reason codes accurately', () => {
        const staticNeverRun = [
            'DependencyNeverSatisfied',
            'ReservationDeleted',
            'DeadLine',
            'AccountNotAllowed',
            'InvalidAccount',
            'InvalidQOS',
            'QOSNotAllowed',
            'PartitionTimeLimit',
            'MaxMemPerLimit',
            'PartitionConfig',
            'BadConstraints',
            'QOSMinNode',
            'QOSMinCpuNotSatisfied',
            'QOSMinGRES',
            'AssocMaxCpuPerJobLimit',
            'AssocMaxGRESPerNode',
            'AssocMaxWallDurationPerJobLimit',
            'QOSMaxMemoryPerJob',
            'QOSMaxWallDurationPerJobLimit',
            'QOSMaxCpuPerNode',
            '(ReservationDeleted)',
            'JobHeldUser,DependencyNeverSatisfied',
        ];
        for (const reason of staticNeverRun) {
            assert.equal(isNeverRunReason(reason), true, `Expected ${reason} to be never-run`);
        }
        assert.equal(getStaticNeverRunReason('ReservationDeleted'), 'ReservationDeleted');
        assert.equal(getStaticNeverRunReason('DependencyNeverSatisfied'), undefined);

        const dynamicOrTransient = [
            'Priority',
            'Resources',
            'BeginTime',
            'Constraints',
            'PartitionNodeLimit',
            'PartitionCpuLimit',
            'PartitionDown',
            'PartitionInactive',
            'NodeDown',
            'ReqNodeNotAvail',
            'ReqNodeNotAvail, UnavailableNodes:node01',
            'AssocGrpCpuLimit',
            'AssocMaxJobsLimit',
            'AssocMaxSubmitJobLimit',
            'QOSGrpGRES',
            'QOSJobLimit',
            'QOSMaxJobsPerUserLimit',
            'QOSMaxCpuPerUserLimit',
            'QOSMaxGRESPerUser',
            'MaxCpuPerAccount',
            'JobHeldUser',
            'JobHeldAdmin',
            'Priority,DependencyNeverSatisfied',
            'None',
            undefined,
        ];
        for (const reason of dynamicOrTransient) {
            assert.equal(isNeverRunReason(reason), false, `Expected ${String(reason)} NOT to be never-run`);
        }
    });

    it('detects mixed-category collapsed array rows and ignores single-category rows', () => {
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'Priority,DependencyNeverSatisfied' }), true);
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'Priority,JobHeldUser' }), true);
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'JobHeldUser,JobHeldAdmin' }), true);
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'BeginTime,Dependency' }), true);
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'Priority,Resources' }), false);
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'Priority,None' }), false);
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_[0-3]', state: 'PD', pendingReason: 'ReqNodeNotAvail, UnavailableNodes:gpu01' }), false);
        assert.equal(isMixedCategoryArrayRow({ jobId: '200_1', state: 'PD', pendingReason: 'Priority,DependencyNeverSatisfied' }), false);
    });

    it('splits mixed array rows via squeue -r in getJobs, re-compresses sub-groups, and preserves per-task dependencies', async () => {
        const commands: string[] = [];
        const service = new SlurmService(undefined, undefined, async command => {
            commands.push(command);
            if (command.includes('squeue -u $USER --noheader --format=')) {
                return {
                    stdout: [
                        '200_[0-3%2]|sweep|PD|0:00|gpu|N/A|01:00:00|N/A|Priority,DependencyNeverSatisfied|lab',
                        '300|plain|PD|0:00|gpu|N/A|01:00:00|N/A|Priority|lab',
                    ].join('\n'),
                    stderr: '',
                };
            }
            if (command.includes('squeue -r -u $USER --jobs=200')) {
                return {
                    stdout: [
                        '200_0|sweep|PD|0:00|gpu|N/A|01:00:00|N/A|Priority|lab|(null)',
                        '200_1|sweep|PD|0:00|gpu|N/A|01:00:00|N/A|Priority|lab|(null)',
                        '200_2|sweep|PD|0:00|gpu|N/A|01:00:00|N/A|Priority|lab|(null)',
                        '200_3|sweep|PD|0:00|gpu|N/A|01:00:00|N/A|DependencyNeverSatisfied|lab|afterok:99(failed)',
                    ].join('\n'),
                    stderr: '',
                };
            }
            if (command.includes('squeue -u $USER --noheader -O')) {
                return {
                    stdout: [
                        '200_[0-3%2]|/tmp/200.out|/tmp/200.err|/tmp/sweep.sh|/tmp|1||gres/gpu:a100:1||afterok:99(failed)|600|',
                        '300|/tmp/300.out|/tmp/300.err|/tmp/plain.sh|/tmp|1||||(null)|120|',
                    ].join('\n'),
                    stderr: '',
                };
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        const jobs = await service.getJobs();
        assert.ok(commands.some(c => c.includes('squeue -r -u $USER --jobs=200')));
        assert.deepEqual(jobs.map(j => ({
            jobId: j.jobId,
            reason: j.pendingReason,
            dep: j.dependency,
            script: j.submitScript,
            queued: j.queuedSeconds,
        })), [
            { jobId: '200_[0-2%2]', reason: 'Priority', dep: undefined, script: '/tmp/sweep.sh', queued: 600 },
            { jobId: '200_3', reason: 'DependencyNeverSatisfied', dep: 'afterok:99(failed)', script: '/tmp/sweep.sh', queued: 600 },
            { jobId: '300', reason: 'Priority', dep: undefined, script: '/tmp/plain.sh', queued: 120 },
        ]);
    });

    it('keeps just-released None tasks merged with ordinary pending tasks and splits distinct dependencies in replaceMixedArrayRows', () => {
        const makeRow = (overrides: Partial<SlurmJob>): SlurmJob => ({
            jobId: '200_[0-5]',
            name: 'sweep',
            state: 'PD',
            time: '0:00',
            partition: 'cpu',
            nodes: 'N/A',
            stdoutPath: 'N/A',
            stderrPath: 'N/A',
            timeLimit: '01:00:00',
            startTime: 'N/A',
            workDir: '/tmp',
            submitScript: '/tmp/sweep.sh',
            ...overrides,
        });

        const collapsed = makeRow({ jobId: '200_[0-5%2]', pendingReason: 'BeginTime,None,JobHeldUser,Dependency' });
        const perTask = [
            makeRow({ jobId: '200_0', pendingReason: 'BeginTime' }),
            makeRow({ jobId: '200_1', pendingReason: 'None' }), // just released
            makeRow({ jobId: '200_2', pendingReason: 'Dependency', dependency: 'afterok:500(unfulfilled)' }),
            makeRow({ jobId: '200_3', pendingReason: 'Dependency', dependency: 'afterok:500(unfulfilled)' }),
            makeRow({ jobId: '200_4', pendingReason: 'JobHeldUser' }),
            makeRow({ jobId: '200_5', pendingReason: 'JobHeldAdmin' }),
        ];

        const { jobs } = replaceMixedArrayRows([collapsed], perTask);
        assert.deepEqual(jobs.map(j => ({ id: j.jobId, reason: j.pendingReason, dep: j.dependency })), [
            { id: '200_[0-1%2]', reason: 'BeginTime', dep: undefined },
            { id: '200_[2-3%2]', reason: 'Dependency', dep: 'afterok:500(unfulfilled)' },
            { id: '200_4', reason: 'JobHeldUser', dep: undefined },
            { id: '200_5', reason: 'JobHeldAdmin', dep: undefined },
        ]);
    });

    it('restores dropped %throttle suffixes on split array rows via cached scontrol lookups', async () => {
        let scontrolThrottleCalls = 0;
        const service = new SlurmService(undefined, undefined, async command => {
            if (command.includes('squeue -u $USER --noheader --format=')) {
                return {
                    stdout: '200_[0-4]|sweep|PD|0:00|cpu|N/A|01:00:00|N/A|BeginTime,JobHeldUser|cpu\n',
                    stderr: '',
                };
            }
            if (command.includes('squeue -r -u $USER --jobs=200')) {
                return {
                    stdout: [
                        '200_0|sweep|PD|0:00|cpu|N/A|01:00:00|N/A|BeginTime|cpu|(null)',
                        '200_1|sweep|PD|0:00|cpu|N/A|01:00:00|N/A|BeginTime|cpu|(null)',
                        '200_2|sweep|PD|0:00|cpu|N/A|01:00:00|N/A|JobHeldUser|cpu|(null)',
                        '200_3|sweep|PD|0:00|cpu|N/A|01:00:00|N/A|JobHeldUser|cpu|(null)',
                        '200_4|sweep|PD|0:00|cpu|N/A|01:00:00|N/A|BeginTime|cpu|(null)',
                    ].join('\n'),
                    stderr: '',
                };
            }
            if (command.includes('squeue -u $USER --noheader -O')) {
                return {
                    stdout: '200_[0-4]|/tmp/200.out|/tmp/200.err|/tmp/sweep.sh|/tmp|1||||(null)|60|\n',
                    stderr: '',
                };
            }
            if (command.includes('scontrol -o show job')) {
                scontrolThrottleCalls++;
                return {
                    stdout: 'JobId=200_0 ArrayJobId=200 ArrayTaskId=0-1,4%2 ArrayTaskThrottle=2\n',
                    stderr: '',
                };
            }
            if (command.startsWith('scontrol update jobid=200 ArrayTaskThrottle=')) {
                return { stdout: '', stderr: '' };
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        const first = await service.getJobs();
        assert.deepEqual(first.map(j => j.jobId), ['200_[0-1,4%2]', '200_[2-3%2]']);
        assert.equal(scontrolThrottleCalls, 1);

        // Second refresh reuses cached throttle without re-querying scontrol
        const second = await service.getJobs();
        assert.deepEqual(second.map(j => j.jobId), ['200_[0-1,4%2]', '200_[2-3%2]']);
        assert.equal(scontrolThrottleCalls, 1);

        // Updating throttle updates cache immediately
        await service.updateArrayThrottle('200_[0-1,4%2]', 5);
        const third = await service.getJobs();
        assert.deepEqual(third.map(j => j.jobId), ['200_[0-1,4%5]', '200_[2-3%5]']);
        assert.equal(scontrolThrottleCalls, 1);
    });

    it('keeps the original collapsed row when replaceMixedArrayRows gets no matching per-task rows', () => {
        const mixedRow: SlurmJob = {
            jobId: '200_[0-3]',
            name: 'sweep',
            state: 'PD',
            time: '0:00',
            partition: 'gpu',
            nodes: 'N/A',
            stdoutPath: 'N/A',
            stderrPath: 'N/A',
            timeLimit: '01:00:00',
            startTime: 'N/A',
            workDir: '/tmp',
            submitScript: '/tmp/sweep.sh',
            pendingReason: 'Priority,DependencyNeverSatisfied',
        };
        const { jobs } = replaceMixedArrayRows([mixedRow], []);
        assert.deepEqual(jobs, [mixedRow]);
    });

    it('handles stepped array range overlap, coverage, and compression without expanding huge ranges', () => {
        assert.equal(rangesOverlap(parseArrayTaskRanges('0-1000000:2'), parseArrayTaskRanges('1-1000000:2')), false);
        assert.equal(rangesOverlap(parseArrayTaskRanges('0-1000000:6'), parseArrayTaskRanges('0-1000000:10')), true);
        assert.equal(rangesOverlap(parseArrayTaskRanges('3-1000000:6'), parseArrayTaskRanges('0-1000000:6')), false);
        assert.equal(rangesCoveredBy(parseArrayTaskRanges('1-4'), parseArrayTaskRanges('0-2,3-5')), true);
        assert.equal(rangesCoveredBy(parseArrayTaskRanges('1-4'), parseArrayTaskRanges('0-2,4-5')), false);
        assert.equal(formatCompressedArrayTaskList([7, 0, 1, 2, 5, 8, 9, 2]), '0-2,5,7-9');
    });
});
