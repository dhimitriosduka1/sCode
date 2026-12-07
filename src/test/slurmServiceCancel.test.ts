import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    buildScancelCommands,
    formatScancelJobIds,
    MAX_SCANCEL_ARG_LENGTH,
    MAX_SCANCEL_COMMAND_LENGTH,
    SlurmCommandRunner,
    SlurmService,
} from '../slurmService';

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
});
