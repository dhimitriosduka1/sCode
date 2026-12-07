import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    countJobs,
    countJobsBestEffort,
    expandArrayTaskIndices,
    formatArrayTaskJobId,
    formatDisplayJobId,
    getArrayTaskBounds,
    parseArrayTaskRanges,
    readArrayTaskList,
    subtractArrayTaskRanges,
    validateArrayTaskInput,
} from '../jobCount';

describe('countJobs', () => {
    it('counts standalone jobs and individual array tasks once each', () => {
        assert.equal(countJobs([]), 0);
        assert.equal(countJobs(new Set(['123', '124_0', '124_12', '125+0'])), 4);
    });

    it('counts a grouped array alongside tasks that have their own rows', () => {
        assert.equal(countJobs(['123', '124_0', ' 124_[1-100%10] ']), 102);
        assert.equal(countJobs(['125[3]']), 1);
    });

    it('counts mixed lists and stepped ranges, including a step that misses the endpoint', () => {
        assert.equal(countJobs(['123_[0,2-8:3,10-14:3,20-22%2]']), 9);
        assert.equal(countJobs(['124_[0-3999999:2]']), 2_000_000);
    });

    it('counts complete task lists longer than the default Slurm output width', () => {
        const indices = Array.from({ length: 40 }, (_, index) => index * index);
        assert.equal(countJobs([`123_[${indices.join(',')}]`]), indices.length);
    });

    it('rejects incomplete and invalid task lists', () => {
        for (const jobId of ['123_[1-3,...]', '123_[0-10', '123_[3-1]', '123_[0-10:0]', '123_[1,,4]']) {
            assert.throws(() => countJobs([jobId]), RangeError);
        }
    });
});

describe('countJobsBestEffort', () => {
    it('falls back to 1 for truncated or malformed array IDs while accurately counting valid ones', () => {
        assert.equal(countJobsBestEffort(['123_[1-3,...]', '124_[0-9%2]', '125']), 12);
        assert.equal(countJobsBestEffort(['123_[0-10']), 1);
    });
});

describe('formatDisplayJobId', () => {
    it('keeps regular and short array job IDs unchanged', () => {
        assert.equal(formatDisplayJobId('54151862'), '54151862');
        assert.equal(formatDisplayJobId('54151862_[114-199%20]'), '54151862_[114-199%20]');
        assert.equal(formatDisplayJobId('54044649_[8,13-14,16-21,25-63]'), '54044649_[8,13-14,16-21,25-63]');
    });

    it('abbreviates long disjoint array IDs at a comma boundary while keeping the throttle suffix', () => {
        const longId = '54206693_[0,2,4,8,10,12,14,16,18,20,22,24,26,28,30%5]';
        const formatted = formatDisplayJobId(longId);
        assert.equal(formatted, '54206693_[0,2,4,8,10,12,14,…%5]');
        assert.ok(formatted.length <= 32);
    });

    it('abbreviates long bracketed array IDs without a throttle suffix', () => {
        const longId = '54206693_[0,2,4,8,10,12,14,16,18,20,22,24,26,28,30]';
        const formatted = formatDisplayJobId(longId);
        assert.equal(formatted, '54206693_[0,2,4,8,10,12,14,16,…]');
        assert.ok(formatted.length <= 32);
    });
});

describe('array task selection and range helpers', () => {
    it('extracts task lists, formats task IDs, and computes stepped bounds', () => {
        assert.equal(readArrayTaskList('200_3'), '3');
        assert.equal(readArrayTaskList('200_[0-5%2]'), '0-5');
        assert.equal(readArrayTaskList('200'), undefined);
        assert.equal(readArrayTaskList('200_[0-4,...]'), undefined);

        assert.equal(formatArrayTaskJobId('200', '3'), '200_3');
        assert.equal(formatArrayTaskJobId('200', '0-2,5'), '200_[0-2,5]');
        assert.equal(formatArrayTaskJobId('200', '0-2,5', '%4'), '200_[0-2,5%4]');

        // 0-9:2 ends at 8, not 9
        assert.deepEqual(getArrayTaskBounds(parseArrayTaskRanges('0-9:2')), { minIndex: 0, maxIndex: 8 });
        assert.deepEqual(getArrayTaskBounds(parseArrayTaskRanges('2,5-11:3')), { minIndex: 2, maxIndex: 11 });
    });

    it('validates single indices, ranges, stepped ranges, mixed lists, overlaps, bounds, and row scope', () => {
        const bounds = { minIndex: 0, maxIndex: 10 };
        assert.equal(validateArrayTaskInput('3', { bounds }), undefined);
        assert.equal(validateArrayTaskInput('0-5', { bounds }), undefined);
        assert.equal(validateArrayTaskInput('0-10:2', { bounds }), undefined);
        assert.equal(validateArrayTaskInput('0-2,5,6-10:2', { bounds }), undefined);
        // 0-9:2 reaches 8, which fits maxIndex: 8
        assert.equal(validateArrayTaskInput('0-9:2', { bounds: { minIndex: 0, maxIndex: 8 } }), undefined);
        assert.ok(validateArrayTaskInput('0-9:2', { bounds: { minIndex: 0, maxIndex: 7 } }));

        // Disjoint stepped ranges do not overlap, even on huge intervals
        assert.equal(validateArrayTaskInput('0-1000000:2,1-1000000:2'), undefined);
        // Overlapping stepped or plain ranges are rejected
        assert.match(validateArrayTaskInput('0-10:2,4-8:4') ?? '', /duplicate|overlapping/i);
        assert.match(validateArrayTaskInput('1,3,3') ?? '', /duplicate|overlapping/i);
        assert.match(validateArrayTaskInput('0-5,5-8') ?? '', /duplicate|overlapping/i);
        assert.ok(validateArrayTaskInput('5-2'));
        assert.ok(validateArrayTaskInput('0-10:0'));
        assert.ok(validateArrayTaskInput(''));

        // Row-scoped validation catches tasks belonging to other categories
        const rowRanges = parseArrayTaskRanges('0-2,4-9');
        assert.equal(validateArrayTaskInput('0-2,5,8', { allowedRanges: rowRanges, allowedLabel: '0-2,4-9' }), undefined);
        assert.match(
            validateArrayTaskInput('3', { allowedRanges: rowRanges, allowedLabel: '0-2,4-9' }) ?? '',
            /0-2,4-9/,
        );
        assert.match(
            validateArrayTaskInput('2-5', { allowedRanges: rowRanges, allowedLabel: '0-2,4-9' }) ?? '',
            /0-2,4-9/,
        );
    });

    it('expands and subtracts task ranges safely', () => {
        assert.deepEqual(expandArrayTaskIndices(parseArrayTaskRanges('0-4:2,5')), [0, 2, 4, 5]);
        assert.equal(expandArrayTaskIndices(parseArrayTaskRanges('0-200000')), undefined);
        assert.deepEqual(
            subtractArrayTaskRanges(parseArrayTaskRanges('4-10'), parseArrayTaskRanges('5,7-8')),
            [4, 6, 9, 10],
        );
    });
});
