import { exec, ExecOptions } from 'child_process';
import { promisify } from 'util';
import * as os from 'os';
import * as path from 'path';
import { JobPathCache } from './jobPathCache';
import { SubmitScriptCache } from './submitScriptCache';
import { quoteForShell } from './shellQuote';
import {
    ArrayTaskRange,
    countJobs,
    countJobsBestEffort,
    expandArrayTaskIndices,
    extractRowTaskRanges,
    formatArrayTaskJobId,
    formatCompressedArrayTaskList,
    getArrayTaskBounds,
    parseArrayTaskRanges,
    rangesIncludeTask,
    rangesOverlap,
    subtractArrayTaskRanges,
} from './jobCount';

import {
    createMockHistoryJobs,
    createMockJobs,
    createMockLeaderboardEntries,
    createMockMaintenanceWindows,
    MOCK_ACCOUNT_OVERVIEW_ROWS,
    MOCK_SCONTROL_NODE_OUTPUT,
    MOCK_SINFO_CPU_OUTPUT,
    MOCK_SINFO_NODE_OUTPUT,
    MOCK_SPRIO_OUTPUT,
    MOCK_SQUEUE_PARTITION_JOBS_OUTPUT,
    createMockSshareOutput,
    MOCK_DEFAULT_ACCOUNT,
} from './mockData';

const execAsync = promisify(exec);

/** The local login name, which Slurm reports users by. */
export function getCurrentUsername(): string | undefined {
    try {
        return os.userInfo().username || undefined;
    } catch {
        return process.env.USER || process.env.USERNAME;
    }
}
const SACCT_HISTORY_MAX_BUFFER = 16 * 1024 * 1024;
// Match the full job IDs between queue queries and count every task in a grouped row.
const FULL_ARRAY_IDS = 'env SLURM_BITSTR_LEN=0';

/**
 * Fair share moves on the order of hours, so a single `sshare` call is shared
 * between every consumer (Hall of Shame, My Jobs) for this long. Keeps the
 * job refresh path at one extra command instead of one per view.
 */
export const FAIR_SHARE_CACHE_TTL_MS = 5 * 60 * 1000;
const ARRAY_THROTTLE_CACHE_TTL_MS = 5 * 60 * 1000;

export type SlurmCommandRunner = (command: string, options?: ExecOptions) => Promise<{ stdout: string; stderr: string }>;
export type SlurmMockModeProvider = () => boolean;
/**
 * Who the user is wherever commands run: the name Slurm knows them by, their
 * home folder (for `~` in paths; undefined when unknown, so it is left as is)
 * and, over SSH, the host, which keeps cached job data from different clusters
 * apart.
 */
export interface SlurmAccount {
    username?: string;
    homeDir?: string;
    cluster?: string;
    /** Whether local script paths exist at the same path on the cluster; true locally. */
    sharedFileSystem?: boolean;
}
export type SlurmAccountProvider = () => SlurmAccount;

/** The account on this machine, where commands run without SSH. */
export function getLocalAccount(): SlurmAccount {
    return { username: getCurrentUsername(), homeDir: os.homedir() };
}

/** Runs commands on this machine, where VS Code runs. */
export const localCommandRunner: SlurmCommandRunner = async (command: string, options?: ExecOptions) => {
    const { stdout, stderr } = await execAsync(command, options);
    return {
        stdout: stdout.toString(),
        stderr: stderr.toString(),
    };
};

/**
 * Represents a SLURM job with its properties
 */
export interface SlurmJob {
    jobId: string;
    name: string;
    state: string;
    time: string;
    /** The account the job is charged to */
    account?: string;
    partition: string;
    nodes: string;
    stdoutPath: string;
    stderrPath: string;
    timeLimit: string;
    startTime: string;
    workDir: string;
    submitScript: string;
    /** Path to the cached copy of the submit script (at submission time) */
    cachedSubmitScript?: string;
    /** Number of GPUs allocated to this job */
    gpuCount?: number;
    /** GPU type (e.g., H200, A100) */
    gpuType?: string;
    /** Allocated memory (e.g., 500G) */
    memory?: string;
    /** Job dependency string (e.g., afterok:12345) */
    dependency?: string;
    /** Slurm pending reason code (e.g., Resources, Priority, Dependency) */
    pendingReason?: string;
    /**
     * Seconds in the queue, as of the fetch: since submission for a pending job,
     * and before it started for one that has. From squeue's PendingTime.
     */
    queuedSeconds?: number;
    /**
     * Cluster UTC offset in minutes when observed (e.g. +60 for CET, -300 for EST),
     * used to interpret timezone-less cluster-local `startTime` strings accurately over SSH.
     */
    clusterUtcOffsetMinutes?: number;
}

/**
 * Job states returned by SLURM
 */
export enum JobState {
    RUNNING = 'R',
    CONFIGURING = 'CF',
    PENDING = 'PD',
    COMPLETING = 'CG',
    COMPLETED = 'CD',
    FAILED = 'F',
    TIMEOUT = 'TO',
    CANCELLED = 'CA',
    NODE_FAIL = 'NF',
    PREEMPTED = 'PR',
    SUSPENDED = 'S',
}

/**
 * Get a human-readable description for a job state
 */
export function getStateDescription(state: string): string {
    const descriptions: Record<string, string> = {
        'R': 'Running',
        'CF': 'Configuring',
        'PD': 'Pending',
        'CG': 'Completing',
        'CD': 'Completed',
        'F': 'Failed',
        'TO': 'Timeout',
        'CA': 'Cancelled',
        'NF': 'Node Fail',
        'PR': 'Preempted',
        'S': 'Suspended',
    };
    return descriptions[state] || state;
}

export interface PendingReasonInfo {
    code: string;
    label: string;
    description: string;
}

const PENDING_REASON_INFO: Record<string, Omit<PendingReasonInfo, 'code'>> = {
    AccountingPolicy: {
        label: 'Accounting policy',
        description: 'The job is blocked by an accounting policy or limit.',
    },
    AccountNotAllowed: {
        label: 'Account not allowed',
        description: 'The selected account is not allowed to use this partition.',
    },
    AssociationJobLimit: {
        label: 'Association job limit',
        description: 'The association has reached its maximum job count.',
    },
    AssociationResourceLimit: {
        label: 'Association resource limit',
        description: 'The association has reached a resource limit.',
    },
    AssociationTimeLimit: {
        label: 'Association time limit',
        description: 'The association has reached its time limit.',
    },
    BadConstraints: {
        label: 'Unsatisfiable constraints',
        description: 'The requested constraints cannot be satisfied.',
    },
    BeginTime: {
        label: 'Waiting for begin time',
        description: 'The job cannot start until its requested begin time is reached.',
    },
    BurstBufferOperation: {
        label: 'Burst buffer operation',
        description: 'A burst buffer operation for the job failed or is incomplete.',
    },
    BurstBufferResources: {
        label: 'Burst buffer resources',
        description: 'There are not enough burst buffer resources available.',
    },
    BurstBufferStageIn: {
        label: 'Burst buffer staging',
        description: 'The job is waiting while burst buffer stage-in completes.',
    },
    Cleaning: {
        label: 'Cleaning up',
        description: 'The job is being requeued and is still cleaning up from a previous run.',
    },
    Constraints: {
        label: 'Waiting for constraints',
        description: 'The requested constraints cannot be satisfied right now.',
    },
    DeadLine: {
        label: 'Deadline cannot be met',
        description: 'The job cannot meet its configured deadline.',
    },
    Dependency: {
        label: 'Waiting on dependency',
        description: 'The job depends on another job that has not completed successfully yet.',
    },
    DependencyNeverSatisfied: {
        label: 'Dependency will not complete',
        description: 'The job has a dependency that Slurm believes can never be satisfied.',
    },
    FedJobLock: {
        label: 'Federation lock',
        description: 'The job is waiting for cluster federation synchronization.',
    },
    InactiveLimit: {
        label: 'Inactive limit',
        description: 'The job reached the system inactive limit.',
    },
    InvalidAccount: {
        label: 'Invalid account',
        description: 'The job requested an invalid account.',
    },
    InvalidQOS: {
        label: 'Invalid QOS',
        description: 'The job requested an invalid quality of service.',
    },
    JobArrayTaskLimit: {
        label: 'Array task limit',
        description: 'The job array has reached its limit for simultaneously running tasks.',
    },
    JobHeldAdmin: {
        label: 'Held by admin',
        description: 'The job is being held by an administrator or privileged user.',
    },
    JobHeldUser: {
        label: 'Held by user',
        description: 'The job is being held by the user or an account coordinator.',
    },
    JobHoldMaxRequeue: {
        label: 'Max requeues reached',
        description: 'The job has been requeued too many times and is now held.',
    },
    JobLaunchFailure: {
        label: 'Launch failure',
        description: 'Slurm could not launch the job, possibly due to a file system or executable problem.',
    },
    Licenses: {
        label: 'Waiting for license',
        description: 'The job is waiting for a required license to become available.',
    },
    MaxMemPerLimit: {
        label: 'Memory limit exceeded',
        description: 'The job violates a maximum memory-per-CPU or memory-per-node limit.',
    },
    NodeDown: {
        label: 'Node down',
        description: 'A node required by the job is down.',
    },
    None: {
        label: 'Not evaluated yet',
        description: 'The scheduler has not evaluated this job in the current cycle yet.',
    },
    PartitionConfig: {
        label: 'Partition policy',
        description: 'The job violates a configured partition policy or limit.',
    },
    PartitionCpuLimit: {
        label: 'Partition CPU limit',
        description: 'The requested CPU count exceeds the partition CPU limit or the partition currently has no registered nodes.',
    },
    PartitionDown: {
        label: 'Partition down',
        description: 'The requested partition is down.',
    },
    PartitionInactive: {
        label: 'Partition inactive',
        description: 'The requested partition is inactive and cannot start jobs.',
    },
    PartitionNodeLimit: {
        label: 'Partition node limit',
        description: 'The requested node count is outside the partition limits or required nodes are unavailable.',
    },
    PartitionTimeLimit: {
        label: 'Partition time limit',
        description: 'The job time limit exceeds the partition time limit.',
    },
    Priority: {
        label: 'Waiting on priority',
        description: 'Higher-priority jobs are ahead of this job in the queue.',
    },
    Prolog: {
        label: 'Prolog running',
        description: 'The job is waiting for the prolog program to finish.',
    },
    QOSJobLimit: {
        label: 'QOS job limit',
        description: 'The selected quality of service has reached its maximum job count.',
    },
    QOSNotAllowed: {
        label: 'QOS not allowed',
        description: 'The requested quality of service is not allowed for this association or partition.',
    },
    QOSResourceLimit: {
        label: 'QOS resource limit',
        description: 'The job quality of service has reached a resource limit.',
    },
    QOSTimeLimit: {
        label: 'QOS time limit',
        description: 'The job quality of service has reached its time limit.',
    },
    QOSUsageThreshold: {
        label: 'QOS usage threshold',
        description: 'The required quality-of-service usage threshold has been breached.',
    },
    ReqNodeNotAvail: {
        label: 'Requested node unavailable',
        description: 'A specifically requested node is unavailable, reserved, down, drained, or not responding.',
    },
    Reservation: {
        label: 'Waiting for reservation',
        description: 'The job is waiting for its advanced reservation to become available.',
    },
    ReservationDeleted: {
        label: 'Reservation deleted',
        description: 'The job requested a reservation that no longer exists.',
    },
    Resources: {
        label: 'Waiting for resources',
        description: 'The requested CPUs, memory, GPUs, nodes, or other resources are not available right now.',
    },
    SchedDefer: {
        label: 'Scheduler deferred',
        description: 'The scheduler is configured to defer immediate allocations.',
    },
    SystemFailure: {
        label: 'System failure',
        description: 'The job is blocked by a Slurm, file system, network, or other system failure.',
    },
};

function normalizePendingReason(reason: string | undefined): string | undefined {
    const trimmed = reason?.trim();
    if (!trimmed || trimmed === 'N/A' || trimmed === '(null)') {
        return undefined;
    }

    return trimmed.replace(/^\((.*)\)$/, '$1').trim();
}

function splitSlurmReasonCode(code: string): string {
    return code
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/Q O S/g, 'QOS')
        .replace(/G R E S/g, 'GRES')
        .replace(/B B/g, 'BB');
}

function getGenericPendingReasonInfo(code: string): Omit<PendingReasonInfo, 'code'> | undefined {
    if (code.startsWith('AssocGrp')) {
        return {
            label: 'Association group limit',
            description: 'The association has reached an aggregate limit for jobs, time, or resources.',
        };
    }

    if (code.startsWith('AssocMax')) {
        return {
            label: 'Association max limit',
            description: 'The job request exceeds a per-job or per-node limit for this association.',
        };
    }

    if (code.startsWith('Max') && code.includes('PerAccount')) {
        return {
            label: 'Account QOS limit',
            description: 'The job request exceeds a per-account limit on the selected quality of service.',
        };
    }

    if (code.startsWith('QOSGrp')) {
        return {
            label: 'QOS group limit',
            description: 'The selected quality of service has reached an aggregate job, time, or resource limit.',
        };
    }

    if (code.startsWith('QOSMax')) {
        return {
            label: 'QOS max limit',
            description: 'The job request exceeds a maximum limit for the selected quality of service.',
        };
    }

    if (code.startsWith('QOSMin')) {
        return {
            label: 'QOS minimum not met',
            description: 'The job request does not meet a minimum requirement for the selected quality of service.',
        };
    }

    return undefined;
}

/**
 * Translate a Slurm pending reason code into display text.
 */
export function getPendingReasonInfo(reason: string | undefined): PendingReasonInfo | undefined {
    const normalizedReason = normalizePendingReason(reason);
    if (!normalizedReason) {
        return undefined;
    }

    const [code, ...details] = normalizedReason.split(',').map(part => part.trim()).filter(Boolean);
    const knownReason = PENDING_REASON_INFO[code] ?? getGenericPendingReasonInfo(code);
    const detailText = details.length > 0 ? ` Details: ${details.join(', ')}.` : '';

    if (knownReason) {
        return {
            code,
            label: knownReason.label,
            description: `${knownReason.description}${detailText}`,
        };
    }

    const readableCode = splitSlurmReasonCode(code);
    return {
        code,
        label: readableCode,
        description: `Slurm reported: ${readableCode}.${detailText}`,
    };
}

/**
 * Parse a SLURM time string (e.g., "1-00:30:00", "00:30:00", "30:00") to seconds
 */
export function parseTimeToSeconds(timeStr: string): number {
    if (!timeStr || timeStr === 'N/A' || timeStr === 'UNLIMITED' || timeStr === 'INVALID') {
        return -1;
    }

    let days = 0;
    let timePart = timeStr;

    // Handle days format: "D-HH:MM:SS"
    if (timeStr.includes('-')) {
        const [dayPart, rest] = timeStr.split('-');
        days = parseInt(dayPart, 10) || 0;
        timePart = rest;
    }

    const parts = timePart.split(':').map(p => parseInt(p, 10) || 0);

    let hours = 0, minutes = 0, seconds = 0;

    if (parts.length === 3) {
        [hours, minutes, seconds] = parts;
    } else if (parts.length === 2) {
        [minutes, seconds] = parts;
    } else if (parts.length === 1) {
        seconds = parts[0];
    }

    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/**
 * Calculate progress percentage based on elapsed time and time limit
 */
export function calculateProgress(elapsed: string, limit: string): number {
    const elapsedSec = parseTimeToSeconds(elapsed);
    const limitSec = parseTimeToSeconds(limit);

    if (elapsedSec < 0 || limitSec <= 0) {
        return -1; // Cannot calculate
    }

    const progress = Math.min(100, Math.round((elapsedSec / limitSec) * 100));
    return progress;
}

/**
 * Generate a visual progress bar string
 */
export function generateProgressBar(progress: number, width: number = 10, trailingLabel?: string): string {
    if (progress < 0) {
        return '';
    }

    const filled = Math.round((progress / 100) * width);
    const empty = width - filled;

    // Use circle characters for clean visual
    const filledChar = '●';  // Filled circle
    const emptyChar = '○';   // Empty circle
    const progressBar = filledChar.repeat(filled) + emptyChar.repeat(empty);

    return `${progressBar} ${trailingLabel ?? `${progress}%`}`;
}

/**
 * Progress point at which a running job's wall-clock limit stops being
 * background information and becomes the thing worth acting on — checkpointing,
 * requeueing, or chaining a continuation before Slurm kills the job.
 */
export const TIME_LIMIT_WARNING_PROGRESS = 90;

/**
 * Hard cap on how far ahead the warning appears.
 *
 * The progress gate alone scales with the limit, so a week-long job would turn
 * orange with seventeen hours still to run and stay that way for most of a day.
 * This binds only for limits over about twenty hours, where 10% of the limit is
 * itself longer than this; shorter jobs are governed by the progress gate alone.
 */
export const TIME_LIMIT_WARNING_MAX_REMAINING_SECONDS = 2 * 60 * 60;

/**
 * Seconds left before a running job reaches its wall-clock limit, or -1 when
 * that cannot be known (no limit, or times Slurm did not report).
 *
 * Clamped at 0: `squeue` can report an elapsed time a tick past the limit while
 * the job is being killed, and "-4s left" is not worth rendering.
 */
export function calculateRemainingSeconds(elapsed: string, limit: string): number {
    const elapsedSec = parseTimeToSeconds(elapsed);
    const limitSec = parseTimeToSeconds(limit);

    if (elapsedSec < 0 || limitSec <= 0) {
        return -1;
    }

    return Math.max(0, limitSec - elapsedSec);
}

/**
 * Compact remaining-time label, carrying the two largest non-zero units.
 *
 * Near the wall clock the useful unit is minutes, and under a minute seconds,
 * so smaller units are dropped rather than padded out to `0d 0h 23m 5s`.
 */
export function formatRemainingTime(seconds: number): string {
    if (seconds < 0) {
        return '';
    }

    return `${formatDuration(seconds)} left`;
}

/** A duration in its two largest units, zeros dropped: `59s`, `54m`, `1h 5m`, `2d 4h`. */
export function formatDuration(seconds: number): string {
    if (seconds < 60) {
        return `${seconds}s`;
    }

    const totalMinutes = Math.floor(seconds / 60);

    if (totalMinutes < 60) {
        return `${totalMinutes}m`;
    }

    const totalHours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    if (totalHours < 24) {
        return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
    }

    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;

    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/**
 * Whether a running job is close enough to its wall-clock limit that the row
 * should say so.
 *
 * Both gates are needed, because each covers what the other gets wrong: the
 * proportion alone would leave a week-long job warning for its last seventeen
 * hours, while a flat remaining-time cap alone would warn for the whole of a
 * twenty-minute job.
 *
 * False for anything that is not running and for jobs without a usable limit,
 * so an UNLIMITED job never warns.
 */
export function isNearTimeLimit(job: SlurmJob): boolean {
    if (job.state !== 'R') {
        return false;
    }

    if (calculateProgress(job.time, job.timeLimit) < TIME_LIMIT_WARNING_PROGRESS) {
        return false;
    }

    // Passing the progress gate already implies a parseable elapsed time and a
    // real limit, so the remainder here is never the -1 "cannot tell" case.
    const remaining = calculateRemainingSeconds(job.time, job.timeLimit);
    return remaining <= TIME_LIMIT_WARNING_MAX_REMAINING_SECONDS;
}

const CLUSTER_TZ_HEADER_PREFIX = '__SLURM_CLUSTER_TZ__=';

function parseUtcOffsetMinutes(raw: string): number | undefined {
    const match = /^([+-])(\d{2}):?(\d{2})$/.exec(raw.trim());
    if (!match) {
        return undefined;
    }
    const sign = match[1] === '-' ? -1 : 1;
    const hours = Number(match[2]);
    const minutes = Number(match[3]);
    if (hours > 14 || minutes >= 60) {
        return undefined;
    }
    return sign * (hours * 60 + minutes);
}

/**
 * Format start time for display
 */
export function formatStartTime(startTime: string): string {
    if (!startTime || startTime === 'N/A' || startTime === 'Unknown') {
        return 'TBD';
    }

    try {
        const date = new Date(startTime);
        if (isNaN(date.getTime())) {
            return startTime; // Return as-is if not parseable
        }

        const now = new Date();
        const isToday = date.toDateString() === now.toDateString();

        if (isToday) {
            return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
        } else {
            return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
        }
    } catch {
        return startTime;
    }
}

/**
 * Expand any remaining SLURM path placeholders
 * scontrol may return unexpanded placeholders for pending jobs or job arrays
 */
export function expandPathPlaceholders(
    pathValue: string,
    jobId: string,
    jobName: string,
    nodes: string,
    workDir?: string,
    account: SlurmAccount = getLocalAccount(),
): string {
    if (!pathValue) {
        return pathValue;
    }

    let expanded = normalizeSlurmPathValue(pathValue);
    if (expanded === 'N/A') {
        return 'N/A';
    }

    // Common SLURM filename patterns:
    // %j - job ID
    // %J - job ID (step ID is not available here, so use the job ID)
    // %x - job name
    // %u - username (we'll get from os)
    // %N - first node name
    // %n - node index (not available here, so use 0)
    // %A - job array master ID
    // %a - job array index
    // %b - job array index modulo 10
    // %s - step ID
    // %t - task ID
    const percentSentinel = '\u0000SLURM_PERCENT\u0000';
    expanded = expanded.replace(/%%/g, percentSentinel);

    expanded = expanded.replace(/%j/g, jobId);
    expanded = expanded.replace(/%J/g, jobId);
    expanded = expanded.replace(/%x/g, jobName);

    // The user the job runs as, on the cluster it runs on
    expanded = expanded.replace(/%u/g, account.username || 'user');

    // Node name - use first node if available, otherwise use placeholder
    if (nodes && nodes !== 'N/A') {
        expanded = expanded.replace(/%N/g, getFirstNodeName(nodes) || nodes);
    } else {
        // For pending jobs, we can't know the node yet - mark as pending
        if (expanded.includes('%N')) {
            expanded = expanded.replace(/%N/g, 'PENDING_NODE');
        }
    }

    // Job array placeholders
    const [jobAllocationId, ...stepParts] = jobId.split('.');
    const arrayParts = jobAllocationId.split('_');
    // Outside an array Slurm writes its "no array task" value (NO_VAL) for %a, and %b from it
    const arrayIndex = arrayParts.length > 1 ? arrayParts[1] : '4294967294';
    const arrayIndexNumber = parseInt(arrayIndex, 10);
    const stepId = stepParts.length > 0 ? stepParts[stepParts.length - 1] : '0';
    expanded = expanded.replace(/%A/g, arrayParts[0]); // Master job ID
    expanded = expanded.replace(/%a/g, arrayIndex); // Array index
    expanded = expanded.replace(/%b/g, Number.isFinite(arrayIndexNumber) ? String(arrayIndexNumber % 10) : '0');
    expanded = expanded.replace(/%n/g, '0'); // Node index unavailable in this context
    expanded = expanded.replace(/%s/g, stepId); // Step ID
    expanded = expanded.replace(/%t/g, '0'); // Task ID
    expanded = expanded.replace(new RegExp(percentSentinel, 'g'), '%'); // Escaped percent

    expanded = normalizeOpenableFilePath(expanded, undefined, account) ?? 'N/A';
    const normalizedWorkDir = normalizeOpenableFilePath(workDir || '', undefined, account);
    if (expanded !== 'N/A' && normalizedWorkDir && !path.isAbsolute(expanded)) {
        expanded = path.resolve(normalizedWorkDir, expanded);
    }

    return expanded;
}

function getFirstNodeName(nodes: string): string | undefined {
    const firstEntry = getFirstNodeListEntry(nodes.trim());
    if (!firstEntry) {
        return undefined;
    }

    const bracketMatch = firstEntry.match(/^(.*)\[([^\]]+)\]$/);
    if (!bracketMatch) {
        return firstEntry;
    }

    const prefix = bracketMatch[1];
    const firstRange = bracketMatch[2].split(',')[0];
    const firstNodeSuffix = firstRange.split('-')[0];
    return firstNodeSuffix ? `${prefix}${firstNodeSuffix}` : firstEntry;
}

function getFirstNodeListEntry(nodes: string): string {
    let bracketDepth = 0;
    for (let index = 0; index < nodes.length; index++) {
        const char = nodes[index];
        if (char === '[') {
            bracketDepth++;
        } else if (char === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (char === ',' && bracketDepth === 0) {
            return nodes.slice(0, index).trim();
        }
    }

    return nodes.trim();
}

/**
 * Job details fetched from scontrol
 */
export interface JobDetails {
    stdoutPath: string;
    stderrPath: string;
    submitScript: string;
    workDir: string;
}

interface HistoryPathContext {
    jobName?: string;
    nodes?: string;
}

const UNAVAILABLE_PATH_VALUES = new Set(['', 'n/a', 'unknown', '(null)', 'null', 'none', '(none)']);

export function isUnavailableSlurmPath(value: string | undefined): boolean {
    if (value === undefined) {
        return true;
    }

    return UNAVAILABLE_PATH_VALUES.has(value.trim().toLowerCase());
}

export function normalizeSlurmPathValue(value: string | undefined): string {
    if (value === undefined) {
        return 'N/A';
    }

    let normalized = value.trim();
    if ((normalized.startsWith('"') && normalized.endsWith('"')) ||
        (normalized.startsWith("'") && normalized.endsWith("'"))) {
        normalized = normalized.slice(1, -1);
    }

    normalized = normalized.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(parseInt(octal, 8))
    );

    return isUnavailableSlurmPath(normalized) ? 'N/A' : normalized;
}

/**
 * A path from Slurm made ready to open: quotes and escapes undone, `~` expanded
 * to the home folder of the account the job belongs to (left alone when that is
 * unknown), and relative paths resolved against `fallbackBaseDir`.
 */
export function normalizeOpenableFilePath(
    filePath: string,
    fallbackBaseDir?: string,
    account: SlurmAccount = getLocalAccount(),
): string | undefined {
    const normalized = normalizeSlurmPathValue(filePath);
    if (normalized === 'N/A') {
        return undefined;
    }

    const homeDir = account.homeDir;
    const homeExpanded = homeDir && normalized === '~'
        ? homeDir
        : homeDir && normalized.startsWith('~/')
            ? path.posix.join(homeDir, normalized.slice(2))
            : normalized;

    if (path.isAbsolute(homeExpanded) || !fallbackBaseDir) {
        return homeExpanded;
    }

    return path.resolve(fallbackBaseDir, homeExpanded);
}

export function hasUnresolvedSlurmPathPlaceholders(filePath: string): boolean {
    return /(^|[^%])%[A-Za-z]/.test(filePath);
}

export function resolvePathWithoutPlaceholders(filePath: string, workDir: string, account: SlurmAccount = getLocalAccount()): string {
    if (!filePath || filePath === 'N/A') {
        return 'N/A';
    }
    let resolved = normalizeSlurmPathValue(filePath);
    if (resolved === 'N/A') {
        return 'N/A';
    }
    resolved = normalizeOpenableFilePath(resolved, undefined, account) ?? 'N/A';
    const normalizedWorkDir = normalizeOpenableFilePath(workDir || '', undefined, account);
    if (resolved !== 'N/A' && normalizedWorkDir && !path.isAbsolute(resolved)) {
        resolved = path.resolve(normalizedWorkDir, resolved);
    }
    return resolved;
}

function shouldCacheOutputPath(filePath: string): boolean {
    return !isUnavailableSlurmPath(filePath) &&
        !filePath.includes('PENDING_NODE');
}

function shouldUseCachedOutputPaths(paths: { stdoutPath: string; stderrPath: string }): boolean {
    return shouldCacheOutputPath(paths.stdoutPath) || shouldCacheOutputPath(paths.stderrPath);
}

function sanitizeOutputPathsForCache(paths: { stdoutPath: string; stderrPath: string }): { stdoutPath: string; stderrPath: string } {
    return {
        stdoutPath: shouldCacheOutputPath(paths.stdoutPath) ? paths.stdoutPath : 'N/A',
        stderrPath: shouldCacheOutputPath(paths.stderrPath) ? paths.stderrPath : 'N/A',
    };
}

function readScontrolField(stdout: string, fieldName: string): string {
    const escapedFieldName = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fieldPattern = new RegExp(`(?:^|\\s)${escapedFieldName}=([\\s\\S]*?)(?=\\s+[A-Za-z][A-Za-z0-9_]*=|$)`);
    const match = stdout.match(fieldPattern);
    return normalizeSlurmPathValue(match?.[1]);
}

function parseNodeCount(value: string | undefined): number {
    const nodeCount = parseInt(value?.trim() ?? '', 10);
    return Number.isFinite(nodeCount) && nodeCount > 0 ? nodeCount : 1;
}

function scaleGpuAllocationsByNodeCount(
    allocations: ClusterLeaderboardGpuType[],
    nodeCount: number,
): ClusterLeaderboardGpuType[] {
    const multiplier = Math.max(1, nodeCount);
    return allocations.map(allocation => ({
        type: allocation.type,
        count: allocation.count * multiplier,
    }));
}

function sumGpuAllocations(allocations: ClusterLeaderboardGpuType[]): number {
    return allocations.reduce((total, allocation) => total + allocation.count, 0);
}

/** Keeps the first of identical repeated entries in a GPU request. */
function dropRepeatedGpuRequests(allocations: ClusterLeaderboardGpuType[]): ClusterLeaderboardGpuType[] {
    const seen = new Set<string>();
    return allocations.filter(allocation => {
        const key = `${allocation.type}:${allocation.count}`;
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

function findGpuAllocationType(allocations: ClusterLeaderboardGpuType[]): string | undefined {
    return allocations.find(allocation => allocation.type !== 'generic')?.type.toUpperCase();
}

export function parseJobDetailsOutput(stdout: string): JobDetails & {
    gpuCount?: number;
    gpuType?: string;
    memory?: string;
    dependency?: string;
} {
    // Parse GPU count and type from various SLURM fields
    // Formats: AllocTRES=...gres/gpu=16..., TresPerNode=gres/gpu:h200:4, Gres=gpu:4
    const nodeCount = parseNodeCount(stdout.match(/(?:^|\s)NumNodes=(\d+)/)?.[1]);
    let gpuCount: number | undefined;
    let gpuType: string | undefined;

    // AllocTRES reports the total allocation for a running job, so prefer it when present.
    const allocTresMatch = stdout.match(/(?:^|\s)AllocTRES=([^\s]+)/);
    const allocTresGpuAllocations = parseGpuAllocations(allocTresMatch?.[1] ?? '');
    if (allocTresGpuAllocations.length > 0) {
        gpuCount = sumGpuAllocations(allocTresGpuAllocations);
        gpuType = findGpuAllocationType(allocTresGpuAllocations);
    }

    // TresPerNode is per node. Multiply by NumNodes when AllocTRES is unavailable.
    // A request can list the same entry twice (gres/gpu:4,gres/gpu:4), which Slurm allocates once.
    const tresPerNodeMatch = stdout.match(/(?:^|\s)TresPerNode=([^\s]+)/);
    const tresPerNodeGpuAllocations = dropRepeatedGpuRequests(parseGpuAllocations(tresPerNodeMatch?.[1] ?? ''));
    if (!gpuType) {
        gpuType = findGpuAllocationType(tresPerNodeGpuAllocations);
    }
    if (!gpuCount && tresPerNodeGpuAllocations.length > 0) {
        gpuCount = sumGpuAllocations(scaleGpuAllocationsByNodeCount(tresPerNodeGpuAllocations, nodeCount));
    }

    // --gpus asks per job (TresPerJob) and --gpus-per-task per task (TresPerTask, times NumTasks).
    const tresPerJobGpuAllocations = parseGpuAllocations(stdout.match(/(?:^|\s)TresPerJob=([^\s]+)/)?.[1] ?? '');
    if (!gpuType) {
        gpuType = findGpuAllocationType(tresPerJobGpuAllocations);
    }
    if (!gpuCount && tresPerJobGpuAllocations.length > 0) {
        gpuCount = sumGpuAllocations(tresPerJobGpuAllocations);
    }
    const tresPerTaskGpuAllocations = parseGpuAllocations(stdout.match(/(?:^|\s)TresPerTask=([^\s]+)/)?.[1] ?? '');
    if (!gpuType) {
        gpuType = findGpuAllocationType(tresPerTaskGpuAllocations);
    }
    if (!gpuCount && tresPerTaskGpuAllocations.length > 0) {
        const taskCount = parseNodeCount(stdout.match(/(?:^|\s)NumTasks=(\d+)/)?.[1]);
        gpuCount = sumGpuAllocations(scaleGpuAllocationsByNodeCount(tresPerTaskGpuAllocations, taskCount));
    }

    // Fallback to Gres field (e.g., "Gres=gpu:4" or "Gres=gpu:a100:2"). This is also per node for --gres jobs.
    if (!gpuCount) {
        const gresMatch = stdout.match(/Gres=([^\s]+)/);
        if (gresMatch && gresMatch[1] !== '(null)') {
            const gresGpuAllocations = parseGpuAllocations(gresMatch[1]);
            if (!gpuType) {
                gpuType = findGpuAllocationType(gresGpuAllocations);
            }
            if (gresGpuAllocations.length > 0) {
                gpuCount = sumGpuAllocations(scaleGpuAllocationsByNodeCount(gresGpuAllocations, nodeCount));
            }
        }
    }

    // Parse memory from AllocTRES (e.g., "mem=500000M")
    let memory: string | undefined;
    const memMatch = stdout.match(/AllocTRES=.*mem=(\d+)([KMGT])?/);
    if (memMatch) {
        const value = parseInt(memMatch[1], 10);
        const unit = memMatch[2] || 'M';
        memory = unit === 'M' && value >= 1000
            ? `${Math.round(value / 1000)}G`
            : `${value}${unit}`;
    }

    const dependency = readScontrolField(stdout, 'Dependency');

    return {
        stdoutPath: readScontrolField(stdout, 'StdOut'),
        stderrPath: readScontrolField(stdout, 'StdErr'),
        submitScript: readScontrolField(stdout, 'Command'),
        workDir: readScontrolField(stdout, 'WorkDir'),
        gpuCount,
        gpuType,
        memory,
        dependency: dependency !== 'N/A' ? dependency : undefined,
    };
}

/**
 * squeue fields that give what `scontrol show job` does about a job, with the
 * scontrol key each one stands for. squeue reports them for all of a user's jobs
 * in one request, where scontrol takes one request per job, and controllers
 * that rate-limit requests (`rl_enable`) make a burst of those wait for seconds.
 */
const SQUEUE_JOB_DETAIL_FIELDS: [squeueField: string, scontrolKey: string][] = [
    ['StdOut', 'StdOut'],
    ['StdErr', 'StdErr'],
    ['Command', 'Command'],
    ['WorkDir', 'WorkDir'],
    ['NumNodes', 'NumNodes'],
    ['tres-alloc', 'AllocTRES'],
    ['tres-per-node', 'TresPerNode'],
    ['Gres', 'Gres'],
    ['Dependency', 'Dependency'],
    ['tres-per-job', 'TresPerJob'],
    ['tres-per-task', 'TresPerTask'],
    ['NumTasks', 'NumTasks'],
];

/**
 * squeue command listing the user's jobs with SQUEUE_JOB_DETAIL_FIELDS, then
 * PendingTime, which scontrol has no key for. `|` follows each field. The `:`
 * with no size keeps fields whole: a size, or no `:` (20), cuts them to that
 * width, which would cut long log paths.
 *
 * PendingTime (Slurm 20.11+) is in seconds, measured on the cluster: a time
 * zone-free count, where SubmitTime is a local time with no zone, wrong by
 * hours when the cluster is in another zone than VS Code.
 */
export const SQUEUE_JOB_DETAILS_COMMAND = `${FULL_ARRAY_IDS} squeue -u $USER --noheader -O "${['JobArrayID', ...SQUEUE_JOB_DETAIL_FIELDS.map(([field]) => field), 'PendingTime'].map((field) => `${field}:|`).join(',')}"`;

type SqueueJobDetails = ReturnType<typeof parseJobDetailsOutput> & { queuedSeconds?: number };

/**
 * Reads SQUEUE_JOB_DETAILS_COMMAND's output into each job's details, keyed by
 * the job ID squeue's `%i` prints. Each row is turned into the Key=Value
 * record scontrol prints, so one parser reads both.
 */
export function parseSqueueJobDetails(stdout: string): Map<string, SqueueJobDetails> {
    const details = new Map<string, SqueueJobDetails>();
    for (const line of stdout.split('\n')) {
        const values = line.split('|');
        // The job ID, each field, PendingTime, and what follows the last `|`.
        // squeue before 20.11 skips PendingTime, which it lacks, so a column fewer.
        const hasPendingTime = values.length === SQUEUE_JOB_DETAIL_FIELDS.length + 3;
        if ((!hasPendingTime && values.length !== SQUEUE_JOB_DETAIL_FIELDS.length + 2) || !values[0].trim()) {
            continue;
        }
        const record = SQUEUE_JOB_DETAIL_FIELDS
            .map(([, scontrolKey], index) => `${scontrolKey}=${values[index + 1].trim()}`)
            .join('\n');
        const pendingTime = hasPendingTime ? values[SQUEUE_JOB_DETAIL_FIELDS.length + 1].trim() : '';
        details.set(values[0].trim(), {
            ...parseJobDetailsOutput(record),
            queuedSeconds: /^\d+$/.test(pendingTime) ? Number(pendingTime) : undefined,
        });
    }
    return details;
}

function cloneSlurmJob(job: SlurmJob): SlurmJob {
    return { ...job };
}


export interface ClusterLeaderboardEntry {
    username: string;
    accounts: string[];
    /** The partitions each account runs the user's GPU jobs in, A to Z */
    accountPartitions: Record<string, string[]>;
    gpuCount: number;
    gpuJobCount: number;
    gpuTypes: ClusterLeaderboardGpuType[];
}

export interface ClusterLeaderboardGpuType {
    type: string;
    count: number;
}

export interface ClusterAccountOverviewEntry {
    account: string;
    gpuCount: number;
    gpuJobCount: number;
    gpuTypes: ClusterLeaderboardGpuType[];
    users: ClusterAccountOverviewUser[];
}

export interface ClusterAccountOverviewUser {
    username: string;
    gpuCount: number;
    gpuJobCount: number;
}

export interface PartitionUsageEntry {
    partition: string;
    isDefault: boolean;
    totalNodes: number;
    allocatedNodes: number;
    idleNodes: number;
    otherNodes: number;
    totalGpus: number;
    availableGpus: number;
    allocatedGpus: number;
    idleGpus: number;
    runningJobs: number;
    pendingJobs: number;
    /** Installed GPUs per type, including those on unavailable nodes */
    gpuTypes: ClusterLeaderboardGpuType[];
    /** Idle GPUs per type on available nodes; absent when not derived from per-node data */
    idleGpusByType?: ClusterLeaderboardGpuType[];
    /** RealMemory (MB) of allocated or idle nodes; absent when scontrol reports none */
    usableMemoryMb?: number;
    /** AllocMem (MB) on those same nodes */
    allocatedMemoryMb?: number;
}

export interface PartitionUsageResult {
    entries: PartitionUsageEntry[];
    clusterAllocatedGpus: number;
    clusterAvailableGpus: number;
    /** Distinct pending tasks eligible for at least one partition of each kind. */
    pendingGpuJobs: number;
    pendingCpuJobs: number;
    /** Partitions without GPUs, which entries leaves out */
    cpuOnlyEntries?: PartitionUsageEntry[];
}

/** CPU allocation for one partition, from `sinfo --format="%P|%C"` */
export interface CpuPartitionUsage {
    partition: string;
    allocatedCpus: number;
    idleCpus: number;
    /** Down, drained, or otherwise unusable */
    otherCpus: number;
    totalCpus: number;
}

/**
 * Parses `sinfo --noheader --format="%P|%C"`, one line per partition with its
 * CPUs as allocated/idle/other/total. Covers every partition, including the
 * CPU-only ones that GPU Partition Usage leaves out.
 */
export function parseSinfoCpuOutput(stdout: string): CpuPartitionUsage[] {
    const usage = new Map<string, CpuPartitionUsage>();

    for (const line of stdout.split('\n')) {
        const [rawPartition, rawCpus] = line.split('|');
        const counts = rawCpus?.trim().split('/').map(value => parseInt(value, 10));
        if (!rawPartition?.trim() || !counts || counts.length !== 4 || counts.some(isNaN)) {
            continue;
        }

        const { partition } = normalizePartitionName(rawPartition);
        const [allocatedCpus, idleCpus, otherCpus, totalCpus] = counts;
        // sinfo splits a partition across lines when its nodes differ (e.g. by
        // state), so the same partition can appear more than once
        const existing = usage.get(partition);
        usage.set(partition, {
            partition,
            allocatedCpus: allocatedCpus + (existing?.allocatedCpus ?? 0),
            idleCpus: idleCpus + (existing?.idleCpus ?? 0),
            otherCpus: otherCpus + (existing?.otherCpus ?? 0),
            totalCpus: totalCpus + (existing?.totalCpus ?? 0),
        });
    }

    return [...usage.values()];
}

/**
 * A planned cluster maintenance/downtime window, sourced from a Slurm
 * reservation flagged MAINT — the standard, site-agnostic mechanism admins
 * use to announce maintenance regardless of how a given cluster is configured.
 */
export interface MaintenanceWindow {
    name: string;
    nodes: string;
    startTime: string;
    endTime: string;
}

/**
 * Parses `scontrol show reservation` output and returns only the reservations
 * flagged MAINT (ordinary user/account reservations are not maintenance).
 */
export function parseMaintenanceReservationOutput(stdout: string): MaintenanceWindow[] {
    const windows: MaintenanceWindow[] = [];
    const blocks = stdout.split(/(?=\bReservationName=)/).filter(block => block.trim());

    for (const block of blocks) {
        const flags = block.match(/\bFlags=(\S*)/)?.[1] ?? '';
        if (!flags.split(',').includes('MAINT')) {
            continue;
        }

        const nameMatch = block.match(/\bReservationName=(\S+)/);
        if (!nameMatch) {
            continue;
        }

        windows.push({
            name: nameMatch[1],
            nodes: block.match(/\bNodes=(\S+)/)?.[1] ?? 'N/A',
            startTime: block.match(/\bStartTime=(\S+)/)?.[1] ?? '',
            endTime: block.match(/\bEndTime=(\S+)/)?.[1] ?? '',
        });
    }

    return windows;
}

function normalizeSlurmAccount(account: string): string | undefined {
    const trimmed = account.trim();
    if (!trimmed || trimmed === '(null)' || trimmed === 'N/A') {
        return undefined;
    }
    return trimmed;
}

function parseGpuAllocations(gres: string): ClusterLeaderboardGpuType[] {
    const allocations: ClusterLeaderboardGpuType[] = [];
    const gpuPattern = /(?:^|[,\s/])gpu(?::([A-Za-z0-9_.-]+))?(?::|=)(\d+)/g;
    let match: RegExpExecArray | null;

    while ((match = gpuPattern.exec(gres)) !== null) {
        const count = parseInt(match[2], 10);
        if (count > 0) {
            allocations.push({
                type: match[1] || 'generic',
                count,
            });
        }
    }

    const hasTyped = allocations.some(alloc => alloc.type !== 'generic');
    if (hasTyped) {
        return allocations.filter(alloc => alloc.type !== 'generic');
    }

    return allocations;
}

function formatGpuTypeEntries(gpuTypes: Map<string, number>): ClusterLeaderboardGpuType[] {
    return Array.from(gpuTypes.entries())
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
}

function addGpuTypes(target: Map<string, number> | undefined, allocations: ClusterLeaderboardGpuType[]): void {
    if (!target) {
        return;
    }

    for (const allocation of allocations) {
        target.set(allocation.type, (target.get(allocation.type) || 0) + allocation.count);
    }
}

/**
 * squeue command listing every running job's user, account, per-node GPU
 * request and allocation, and partition, `|` after each field. A job's GPUs
 * are counted from its allocation (tres-alloc), which is what Slurm gave it.
 * The per-node request (tres-per-node, `%b`) times the node count is no
 * substitute: a job submitted with both `--gpus-per-node` and `--gres=gpu`
 * lists its GPUs twice there (`gres/gpu:4,gres/gpu:4`) though Slurm allocates
 * them once, and GPUs requested with `--gpus` or `--gpus-per-task` are not in
 * it at all. The request is read only for the GPU type, which the allocation
 * leaves out on clusters whose accounting does not track GPU types.
 */
const SQUEUE_RUNNING_GPU_JOBS_COMMAND = `${FULL_ARRAY_IDS} squeue --noheader --state=R -O "UserName:|,Account:|,tres-per-node:|,tres-alloc:|,Partition:|,JobArrayID:|"`;

interface RunningGpuJobRow {
    user: string;
    account: string | undefined;
    partition: string | undefined;
    jobId: string;
    gpuAllocations: ClusterLeaderboardGpuType[];
}

/** Reads one row of SQUEUE_RUNNING_GPU_JOBS_COMMAND's output; undefined for a row without a user. */
function parseRunningGpuJobRow(line: string): RunningGpuJobRow | undefined {
    const [user = '', account = '', tresPerNode = '', tresAlloc = '', partition = '', jobId = ''] = line.split('|').map(field => field.trim());
    if (!user) {
        return undefined;
    }

    return {
        user,
        account: normalizeSlurmAccount(account),
        partition: partition || undefined,
        jobId,
        gpuAllocations: readAllocatedGpus(tresAlloc, tresPerNode),
    };
}

/**
 * The GPUs allocated to a job, by type. An allocation without GPU types takes
 * its type from the request when the request names exactly one.
 */
function readAllocatedGpus(tresAlloc: string, tresPerNode: string): ClusterLeaderboardGpuType[] {
    const allocated = parseGpuAllocations(tresAlloc);
    if (allocated.length === 0 || allocated.some(allocation => allocation.type !== 'generic')) {
        return allocated;
    }

    const requestedTypes = new Set(parseGpuAllocations(tresPerNode).map(request => request.type));
    const [requestedType] = requestedTypes;
    if (requestedTypes.size !== 1 || requestedType === 'generic') {
        return allocated;
    }

    return [{ type: requestedType, count: sumGpuAllocations(allocated) }];
}

export function parseClusterLeaderboardOutput(stdout: string): ClusterLeaderboardEntry[] {
    const lines = stdout.trim().split('\n').filter(line => line.trim());

    if (lines.length === 0) {
        return [];
    }

    const gpuJobCounts = new Map<string, number>();
    const gpuCounts = new Map<string, number>();
    const accountsByUser = new Map<string, Set<string>>();
    const partitionsByUserAccount = new Map<string, Map<string, Set<string>>>();
    const gpuTypesByUser = new Map<string, Map<string, number>>();

    for (const line of lines) {
        const row = parseRunningGpuJobRow(line);
        if (!row) {
            continue;
        }
        const { user, account, partition, jobId, gpuAllocations } = row;

        if (gpuAllocations.length > 0) {
            const jobGpuCount = sumGpuAllocations(gpuAllocations);
            gpuJobCounts.set(user, (gpuJobCounts.get(user) || 0) + countJobsBestEffort([jobId]));
            gpuCounts.set(user, (gpuCounts.get(user) || 0) + jobGpuCount);

            if (!gpuTypesByUser.has(user)) {
                gpuTypesByUser.set(user, new Map<string, number>());
            }
            addGpuTypes(gpuTypesByUser.get(user), gpuAllocations);

            if (account) {
                if (!accountsByUser.has(user)) {
                    accountsByUser.set(user, new Set<string>());
                }
                accountsByUser.get(user)?.add(account);

                if (partition) {
                    const byAccount = partitionsByUserAccount.get(user) ?? new Map<string, Set<string>>();
                    partitionsByUserAccount.set(user, byAccount);
                    byAccount.set(account, (byAccount.get(account) ?? new Set<string>()).add(partition));
                }
            }
        }
    }

    return Array.from(gpuCounts.keys()).map(username => ({
        username,
        accounts: Array.from(accountsByUser.get(username) || []).sort((a, b) => a.localeCompare(b)),
        accountPartitions: Object.fromEntries(
            Array.from(partitionsByUserAccount.get(username) ?? [], ([account, partitions]) =>
                [account, Array.from(partitions).sort((a, b) => a.localeCompare(b))]),
        ),
        gpuCount: gpuCounts.get(username) || 0,
        gpuJobCount: gpuJobCounts.get(username) || 0,
        gpuTypes: formatGpuTypeEntries(gpuTypesByUser.get(username) || new Map<string, number>()),
    }));
}

export function parseClusterAccountOverviewOutput(stdout: string): ClusterAccountOverviewEntry[] {
    const lines = stdout.trim().split('\n').filter(line => line.trim());

    if (lines.length === 0) {
        return [];
    }

    const gpuJobCounts = new Map<string, number>();
    const gpuCounts = new Map<string, number>();
    const gpuTypesByAccount = new Map<string, Map<string, number>>();
    const usersByAccount = new Map<string, Map<string, ClusterAccountOverviewUser>>();

    for (const line of lines) {
        const row = parseRunningGpuJobRow(line);
        if (!row) {
            continue;
        }
        const { user, jobId, gpuAllocations } = row;
        const account = row.account ?? 'unknown';

        if (gpuAllocations.length === 0) {
            continue;
        }

        const jobGpuCount = sumGpuAllocations(gpuAllocations);
        const jobCount = countJobsBestEffort([jobId]);
        gpuJobCounts.set(account, (gpuJobCounts.get(account) || 0) + jobCount);
        gpuCounts.set(account, (gpuCounts.get(account) || 0) + jobGpuCount);

        if (!gpuTypesByAccount.has(account)) {
            gpuTypesByAccount.set(account, new Map<string, number>());
        }
        addGpuTypes(gpuTypesByAccount.get(account), gpuAllocations);

        if (!usersByAccount.has(account)) {
            usersByAccount.set(account, new Map<string, ClusterAccountOverviewUser>());
        }
        const accountUsers = usersByAccount.get(account);
        if (accountUsers) {
            const userEntry = accountUsers.get(user) ?? { username: user, gpuCount: 0, gpuJobCount: 0 };
            userEntry.gpuCount += jobGpuCount;
            userEntry.gpuJobCount += jobCount;
            accountUsers.set(user, userEntry);
        }
    }

    return Array.from(gpuCounts.keys()).map(account => ({
        account,
        gpuCount: gpuCounts.get(account) || 0,
        gpuJobCount: gpuJobCounts.get(account) || 0,
        gpuTypes: formatGpuTypeEntries(gpuTypesByAccount.get(account) || new Map<string, number>()),
        users: Array.from(usersByAccount.get(account)?.values() || [])
            .sort((a, b) => b.gpuCount - a.gpuCount || b.gpuJobCount - a.gpuJobCount || a.username.localeCompare(b.username)),
    }));
}

/**
 * Parses `scontrol show node` output and returns a map of nodeName → allocatedGpus.
 * Uses AllocTRES (e.g. "gres/gpu=8" or "gres/gpu:h200=8") as ground truth —
 * this captures all GPU allocations regardless of how they were requested
 * (--gres, --gpus, --gpus-per-node, TRES bindings, etc.).
 */
/**
 * A single row of `sshare` output — either an account-level row (empty
 * `username`) or a user association row.
 *
 * Fair Tree ranks every user association and hands out a FairShare factor in
 * [0, 1]: the highest-ranked user gets 1.0, and a lower value means jobs queue
 * further back.
 */
export interface FairShareEntry {
    account: string;
    /** Empty string for account-level rows. */
    username: string;
    fairShareFactor: number;
}

export interface FairShareResult {
    entries: FairShareEntry[];
    /**
     * False when `sshare` could not be run at all — clusters without slurmdbd
     * accounting or the multifactor priority plugin have no fair share data,
     * which is a configuration fact rather than an error worth surfacing loudly.
     */
    available: boolean;
}

/** Weighted priority components for a single job, as reported by `sprio`. */
export interface JobPriorityFactors {
    jobId: string;
    priority: number;
    age: number;
    fairshare: number;
    jobSize: number;
    partition: number;
    qos: number;
}

/**
 * Parses a numeric `sshare`/`sprio` field, tolerating the non-numeric values
 * Slurm prints in practice: an empty cell, `inf`, and `nan`.
 */
export function parseFairShareNumber(value: string | undefined): number | undefined {
    const trimmed = value?.trim().toLowerCase();

    if (!trimmed) {
        return undefined;
    }

    if (trimmed === 'inf' || trimmed === 'infinity') {
        return Infinity;
    }

    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parses `sshare -a -n -P -o Account,User,FairShare`.
 *
 * The account column is indented to convey tree depth, so every field is
 * trimmed. A row whose FairShare cell is absent reads as 0 rather than being
 * dropped, so the association still appears.
 */
export function parseSshareOutput(stdout: string): FairShareEntry[] {
    const lines = stdout.trim().split('\n').filter(line => line.trim());
    const entries: FairShareEntry[] = [];

    for (const line of lines) {
        const parts = line.split('|');
        const account = parts[0]?.trim() || '';

        if (!account) {
            continue;
        }

        entries.push({
            account,
            username: parts[1]?.trim() || '',
            fairShareFactor: parseFairShareNumber(parts[2]) ?? 0,
        });
    }

    return entries;
}

/**
 * Parses `sprio -u $USER -h -o "%i|%Y|%A|%F|%J|%P|%Q"`.
 *
 * Format fields are space-padded to their default widths, so each is trimmed.
 * Sites that disable a priority component leave its column blank; those read
 * back as 0 so the tooltip can simply omit them.
 */
export function parseSprioOutput(stdout: string): JobPriorityFactors[] {
    const lines = stdout.trim().split('\n').filter(line => line.trim());
    const factors: JobPriorityFactors[] = [];

    for (const line of lines) {
        const parts = line.split('|');
        const jobId = parts[0]?.trim() || '';

        if (!jobId || !/^\d/.test(jobId)) {
            continue;
        }

        factors.push({
            jobId,
            priority: parseFairShareNumber(parts[1]) ?? 0,
            age: parseFairShareNumber(parts[2]) ?? 0,
            fairshare: parseFairShareNumber(parts[3]) ?? 0,
            jobSize: parseFairShareNumber(parts[4]) ?? 0,
            partition: parseFairShareNumber(parts[5]) ?? 0,
            qos: parseFairShareNumber(parts[6]) ?? 0,
        });
    }

    return factors;
}

export function parseScontrolNodeOutput(stdout: string): Map<string, number> {
    const allocatedGpusByNode = new Map<string, number>();
    for (const [nodeName, allocations] of parseScontrolNodeGpuAllocations(stdout)) {
        allocatedGpusByNode.set(nodeName, sumGpuAllocations(allocations));
    }
    return allocatedGpusByNode;
}

/**
 * Allocated GPUs per node, by type where AllocTRES names one
 * (`gres/gpu:a100=2`), otherwise as `generic`.
 */
export function parseScontrolNodeGpuAllocations(stdout: string): Map<string, ClusterLeaderboardGpuType[]> {
    const allocationsByNode = new Map<string, ClusterLeaderboardGpuType[]>();
    // scontrol show node emits key=value tokens separated by whitespace / newlines.
    // Each node block begins with NodeName=<name>.
    const nodeBlocks = stdout.split(/(?=\bNodeName=)/).filter(block => block.trim());
    for (const block of nodeBlocks) {
        const nodeMatch = block.match(/\bNodeName=(\S+)/);
        if (!nodeMatch) {
            continue;
        }

        const allocTresValue = block.match(/\bAllocTRES=(\S*)/)?.[1] ?? '';
        allocationsByNode.set(nodeMatch[1], parseGpuAllocations(allocTresValue));
    }
    return allocationsByNode;
}

/** RealMemory and AllocMem (MB) per node from `scontrol show node`; nodes lacking either are left out. */
export function parseScontrolNodeMemory(stdout: string): Map<string, { realMb: number; allocatedMb: number }> {
    const memoryByNode = new Map<string, { realMb: number; allocatedMb: number }>();
    for (const block of stdout.split(/(?=\bNodeName=)/)) {
        const nodeName = block.match(/\bNodeName=(\S+)/)?.[1];
        const realMb = block.match(/\bRealMemory=(\d+)/)?.[1];
        const allocatedMb = block.match(/\bAllocMem=(\d+)/)?.[1];
        if (nodeName && realMb && allocatedMb) {
            memoryByNode.set(nodeName, { realMb: parseInt(realMb, 10), allocatedMb: parseInt(allocatedMb, 10) });
        }
    }
    return memoryByNode;
}

/**
 * Idle GPUs per type on one node: its configured GPUs minus what is
 * allocated. Typed allocations come off their own type; an untyped one comes
 * off the node's types in order, which is exact for the usual single-type node.
 */
export function getNodeIdleGpusByType(
    configured: ClusterLeaderboardGpuType[],
    allocated: ClusterLeaderboardGpuType[],
): Map<string, number> {
    const idle = new Map<string, number>();
    for (const { type, count } of configured) {
        idle.set(type, (idle.get(type) ?? 0) + count);
    }

    let untyped = 0;
    for (const { type, count } of allocated) {
        if (type !== 'generic' && idle.has(type)) {
            idle.set(type, idle.get(type)! - count);
        } else {
            untyped += count;
        }
    }

    for (const [type, remaining] of idle) {
        const taken = Math.min(Math.max(remaining, 0), untyped);
        untyped -= taken;
        idle.set(type, Math.max(0, remaining - taken));
    }
    return idle;
}

/**
 * Parses partition usage from:
 *  - sinfoNodeStdout: `sinfo -N --noheader --format="%N|%P|%T|%G"` (one row per node per partition)
 *  - scontrolStdout:  `scontrol show node` (per-node AllocTRES)
 *  - squeueStdout:    `squeue --noheader --format="%P|%T|%i"` (job counts only)
 *
 * GPU allocation is sourced from scontrol AllocTRES — the ground truth.
 * This correctly handles:
 *   - Jobs that allocate GPUs via --gpus, --gpus-per-node, TRES, etc. (not just --gres)
 *   - Overlapping partitions sharing the same physical nodes (e.g. gpu / gpudev / rvs)
 */
export function parsePartitionUsageOutput(
    sinfoNodeStdout: string,
    scontrolStdout: string,
    squeueStdout: string,
): PartitionUsageResult {
    const entriesByPartition = new Map<string, PartitionUsageEntry>();
    const gpuTypesByPartition = new Map<string, Map<string, number>>();
    
    let clusterAvailableGpus = 0;
    let clusterAllocatedGpus = 0;

    const getEntry = (partition: string, isDefault: boolean = false): PartitionUsageEntry => {
        const existing = entriesByPartition.get(partition);
        if (existing) {
            existing.isDefault = existing.isDefault || isDefault;
            return existing;
        }

        const entry: PartitionUsageEntry = {
            partition,
            isDefault,
            totalNodes: 0,
            allocatedNodes: 0,
            idleNodes: 0,
            otherNodes: 0,
            totalGpus: 0,
            availableGpus: 0,
            allocatedGpus: 0,
            idleGpus: 0,
            runningJobs: 0,
            pendingJobs: 0,
            gpuTypes: [],
        };
        entriesByPartition.set(partition, entry);
        gpuTypesByPartition.set(partition, new Map<string, number>());
        return entry;
    };

    // --- Phase 1: Build per-node → per-partition capacity from sinfo -N ---
    // Track which partitions each node belongs to so we can attribute node-level
    // GPU allocations to all of a node's partitions in phase 3.
    const nodePartitions = new Map<string, { partition: string; isDefault: boolean }[]>();
    const nodeGpuConfig = new Map<string, ClusterLeaderboardGpuType[]>(); // GPU config per node
    const availableNodes = new Set<string>(); // allocated or idle, so its GPUs can be scheduled
    const seenNodesForCapacity = new Set<string>();

    const sinfoLines = sinfoNodeStdout.trim().split('\n').filter(line => line.trim());
    for (const line of sinfoLines) {
        // Format: NodeName|Partition(s)|NodeState|GRES
        const parts = line.split('|');
        if (parts.length < 4) {
            continue;
        }

        const nodeName = parts[0].trim();
        if (!nodeName) {
            continue;
        }

        // A node can appear in multiple partitions on separate rows.
        // parts[1] may itself be comma-separated if the node belongs to multiple partitions.
        const partitionInfos = parsePartitionList(parts[1]);
        if (partitionInfos.length === 0) {
            continue;
        }

        const nodeState = parts[2].trim().toLowerCase();
        const gpuAllocations = parseGpuAllocations(parts.slice(3).join('|'));

        // Determine per-node state bucket (mirrors parseSinfoNodeStateSummary logic)
        const isAllocated = nodeState.startsWith('allocated') || nodeState.startsWith('mixed');
        const isIdle = nodeState.startsWith('idle');
        if (isAllocated || isIdle) {
            availableNodes.add(nodeName);
        }

        if (!seenNodesForCapacity.has(nodeName)) {
            seenNodesForCapacity.add(nodeName);
            if (isAllocated || isIdle) {
                for (const allocation of gpuAllocations) {
                    clusterAvailableGpus += allocation.count;
                }
            }
        }

        for (const partitionInfo of partitionInfos) {
            const entry = getEntry(partitionInfo.partition, partitionInfo.isDefault);
            const partitionGpuTypes = gpuTypesByPartition.get(entry.partition);

            // Only count each node once per partition (guard against duplicate sinfo rows)
            const existingPartitions = nodePartitions.get(nodeName) ?? [];
            const alreadyCounted = existingPartitions.some(p => p.partition === partitionInfo.partition);
            if (!alreadyCounted) {
                entry.totalNodes += 1;
                if (isAllocated) { entry.allocatedNodes += 1; }
                else if (isIdle) { entry.idleNodes += 1; }
                else { entry.otherNodes += 1; }

                for (const allocation of gpuAllocations) {
                    entry.totalGpus += allocation.count;
                    if (isAllocated || isIdle) {
                        entry.availableGpus += allocation.count;
                    }
                    partitionGpuTypes?.set(
                        allocation.type,
                        (partitionGpuTypes.get(allocation.type) || 0) + allocation.count
                    );
                }
            }
        }

        // Record partition membership and GPU config for this node (used in phase 3)
        if (!nodePartitions.has(nodeName)) {
            nodePartitions.set(nodeName, []);
        }
        for (const p of partitionInfos) {
            const existing = nodePartitions.get(nodeName)!;
            if (!existing.some(e => e.partition === p.partition)) {
                existing.push(p);
            }
        }
        if (gpuAllocations.length > 0 && !nodeGpuConfig.has(nodeName)) {
            nodeGpuConfig.set(nodeName, gpuAllocations);
        }
    }

    // --- Phase 2: Get ground-truth per-node GPU allocation from scontrol ---
    const gpuAllocationsByNode = parseScontrolNodeGpuAllocations(scontrolStdout);
    const allocatedGpusByNode = new Map(
        [...gpuAllocationsByNode].map(([nodeName, allocations]) => [nodeName, sumGpuAllocations(allocations)]),
    );

    // --- Phase 2b: Idle GPUs per type, so a partition mixing GPU types can say
    // which ones are free; summed per partition over its available nodes ---
    const idleGpuTypesByPartition = new Map<string, Map<string, number>>();
    for (const [nodeName, partitions] of nodePartitions) {
        const configured = nodeGpuConfig.get(nodeName);
        if (!configured || !availableNodes.has(nodeName)) {
            continue;
        }

        const nodeIdle = getNodeIdleGpusByType(configured, gpuAllocationsByNode.get(nodeName) ?? []);
        for (const { partition } of partitions) {
            const partitionIdle = idleGpuTypesByPartition.get(partition) ?? new Map<string, number>();
            for (const [type, idle] of nodeIdle) {
                partitionIdle.set(type, (partitionIdle.get(type) ?? 0) + idle);
            }
            idleGpuTypesByPartition.set(partition, partitionIdle);
        }
    }

    // --- Phase 3: Attribute node-level GPU allocations to every partition the node belongs to ---
    for (const [nodeName, allocatedGpus] of allocatedGpusByNode) {
        if (allocatedGpus === 0) {
            continue;
        }
        const partitions = nodePartitions.get(nodeName);
        if (!partitions || partitions.length === 0) {
            continue;
        }
        
        clusterAllocatedGpus += allocatedGpus;

        for (const partitionInfo of partitions) {
            const entry = entriesByPartition.get(partitionInfo.partition);
            if (entry) {
                entry.allocatedGpus += allocatedGpus;
            }
        }
    }

    // --- Phase 3b: Memory of schedulable nodes, from scontrol RealMemory/AllocMem ---
    for (const [nodeName, memory] of parseScontrolNodeMemory(scontrolStdout)) {
        if (!availableNodes.has(nodeName)) {
            continue;
        }
        for (const { partition } of nodePartitions.get(nodeName) ?? []) {
            const entry = entriesByPartition.get(partition);
            if (entry) {
                entry.usableMemoryMb = (entry.usableMemoryMb ?? 0) + memory.realMb;
                entry.allocatedMemoryMb = (entry.allocatedMemoryMb ?? 0) + memory.allocatedMb;
            }
        }
    }

    // --- Phase 4: Count running and pending jobs from squeue (no GPU counting here) ---
    const pendingGpuJobIds = new Set<string>();
    const pendingCpuJobIds = new Set<string>();
    const squeueLines = squeueStdout.trim().split('\n').filter(line => line.trim());
    for (const line of squeueLines) {
        const [partitions, rawState, jobId] = line.split('|').map(field => field.trim());
        if (!jobId) {
            continue;
        }

        const state = rawState.toUpperCase();
        const partitionInfos = parsePartitionList(partitions);
        if (partitionInfos.length === 0) {
            continue;
        }

        if (state === 'R' || state === 'RUNNING') {
            const entry = getEntry(partitionInfos[0].partition, partitionInfos[0].isDefault);
            entry.runningJobs += countJobsBestEffort([jobId]);
        } else if (state === 'PD' || state === 'PENDING') {
            const jobCount = countJobsBestEffort([jobId]);
            for (const partitionInfo of partitionInfos) {
                const entry = getEntry(partitionInfo.partition, partitionInfo.isDefault);
                entry.pendingJobs += jobCount;
                const pending = entry.totalGpus > 0 ? pendingGpuJobIds : pendingCpuJobIds;
                pending.add(jobId);
            }
        }
    }

    // --- Phase 5: Derive idle GPUs ---
    for (const entry of entriesByPartition.values()) {
        entry.idleGpus = Math.max(0, entry.availableGpus - entry.allocatedGpus);
        entry.gpuTypes = formatGpuTypeEntries(gpuTypesByPartition.get(entry.partition) || new Map<string, number>());
        entry.idleGpusByType = formatGpuTypeEntries(idleGpuTypesByPartition.get(entry.partition) || new Map<string, number>());
    }

    const allEntries = Array.from(entriesByPartition.values());

    return {
        entries: allEntries.filter(entry => entry.totalGpus > 0),
        clusterAllocatedGpus,
        clusterAvailableGpus,
        pendingGpuJobs: countJobsBestEffort(pendingGpuJobIds),
        pendingCpuJobs: countJobsBestEffort(pendingCpuJobIds),
        cpuOnlyEntries: allEntries.filter(entry => entry.totalGpus === 0),
    };
}

function normalizePartitionName(rawPartition: string): { partition: string; isDefault: boolean } {
    const trimmed = rawPartition.trim();
    const isDefault = trimmed.endsWith('*');
    return {
        partition: isDefault ? trimmed.slice(0, -1) : trimmed,
        isDefault,
    };
}

function parsePartitionList(rawPartitions: string): { partition: string; isDefault: boolean }[] {
    return rawPartitions
        .split(',')
        .map(normalizePartitionName)
        .filter(partitionInfo => partitionInfo.partition.length > 0);
}

function parseSinfoNodeStateSummary(
    nodeStateSummary: string,
    fallbackTotalNodes: number,
): { allocatedNodes: number; idleNodes: number; otherNodes: number; totalNodes: number } {
    const parts = nodeStateSummary.trim().split('/').map(part => parseInt(part, 10));
    if (parts.length === 4 && parts.every(part => Number.isFinite(part))) {
        return {
            allocatedNodes: parts[0],
            idleNodes: parts[1],
            otherNodes: parts[2],
            totalNodes: parts[3],
        };
    }

    return {
        allocatedNodes: 0,
        idleNodes: 0,
        otherNodes: fallbackTotalNodes,
        totalNodes: fallbackTotalNodes,
    };
}


function createMockAccountOverviewEntries(): ClusterAccountOverviewEntry[] {
    return parseClusterAccountOverviewOutput(MOCK_ACCOUNT_OVERVIEW_ROWS.join('\n'));
}

function createMockPartitionUsageResult(): PartitionUsageResult {
    // Parsing stays here so mock mode goes through the same code path as a live
    // cluster; only the fixture text lives in mockData.
    return parsePartitionUsageOutput(
        MOCK_SINFO_NODE_OUTPUT,
        MOCK_SCONTROL_NODE_OUTPUT,
        MOCK_SQUEUE_PARTITION_JOBS_OUTPUT
    );
}

function slurmStateNameToCode(state: string): string {
    const states: Record<string, string> = {
        PENDING: 'PD',
        RUNNING: 'R',
        COMPLETING: 'CG',
        COMPLETED: 'CD',
        FAILED: 'F',
        TIMEOUT: 'TO',
        CANCELLED: 'CA',
        NODE_FAIL: 'NF',
        PREEMPTED: 'PR',
        SUSPENDED: 'S',
    };

    return states[state] || state;
}

/**
 * Service for interacting with SLURM cluster
 */
export class SlurmService {
    private pathCache?: JobPathCache;
    private scriptCache?: SubmitScriptCache;
    private commandRunner: SlurmCommandRunner;
    private mockModeProvider: SlurmMockModeProvider;
    private accountProvider: SlurmAccountProvider;
    private mockJobs?: SlurmJob[];
    private availabilityProbe?: Promise<boolean>;
    private fairShareCache?: { fetchedAt: number; result: FairShareResult };
    private fairSharePending?: Promise<FairShareResult>;
    private defaultAccount?: Promise<string | undefined>;
    private arrayThrottles = new Map<string, { throttle: number; readAt: number }>();

    constructor(
        pathCache?: JobPathCache,
        scriptCache?: SubmitScriptCache,
        commandRunner: SlurmCommandRunner = localCommandRunner,
        mockModeProvider: SlurmMockModeProvider = () => false,
        accountProvider: SlurmAccountProvider = getLocalAccount,
    ) {
        this.pathCache = pathCache;
        this.scriptCache = scriptCache;
        this.commandRunner = commandRunner;
        this.mockModeProvider = mockModeProvider;
        this.accountProvider = accountProvider;
    }

    /** Who the user is on the cluster commands run on. */
    getAccount(): SlurmAccount {
        return this.accountProvider();
    }

    /** Who Slurm knows the user as on the cluster commands run on. */
    getUsername(): string | undefined {
        return this.getAccount().username;
    }

    /** Job IDs repeat across clusters, so cached paths are kept per cluster. */
    private pathCacheKey(jobId: string): string {
        const cluster = this.getAccount().cluster;
        return cluster ? `${cluster}:${jobId}` : jobId;
    }

    private isMockMode(): boolean {
        try {
            return this.mockModeProvider();
        } catch {
            return false;
        }
    }

    private getMutableMockJobs(): SlurmJob[] {
        if (!this.mockJobs) {
            this.mockJobs = createMockJobs();
        }

        return this.mockJobs;
    }

    private getMockJobsSnapshot(): SlurmJob[] {
        return this.getMutableMockJobs().map(cloneSlurmJob);
    }

    /**
     * Fetch current user's jobs from SLURM
     * Uses squeue command with custom format for parsing
     */
    async getJobs(): Promise<SlurmJob[]> {
        if (this.isMockMode()) {
            return this.getMockJobsSnapshot();
        }

        try {
            // Format: JobID|Name|State|Time|Partition|NodeList|TimeLimit|StartTime|Reason|Account
            // Appending the cluster's UTC offset keeps the `squeue` command prefix intact
            // while letting Pending's "Next ~14m" countdown stay accurate across SSH timezones.
            const { stdout } = await this.commandRunner(
                `${FULL_ARRAY_IDS} squeue -u $USER --noheader --format="%i|%j|%t|%M|%P|%N|%l|%S|%r|%a" && printf '${CLUSTER_TZ_HEADER_PREFIX}%s\\n' "$(date +%z 2>/dev/null)"`,
                { maxBuffer: 32 * 1024 * 1024 },
            );

            const jobs: SlurmJob[] = [];
            const lines = stdout.trim().split('\n');
            let clusterUtcOffsetMinutes: number | undefined;

            for (const rawLine of lines) {
                const trimmed = rawLine.trim();
                if (trimmed.startsWith(CLUSTER_TZ_HEADER_PREFIX)) {
                    clusterUtcOffsetMinutes = parseUtcOffsetMinutes(trimmed.slice(CLUSTER_TZ_HEADER_PREFIX.length));
                }
            }

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith(CLUSTER_TZ_HEADER_PREFIX)) {
                    continue;
                }

                const parts = line.split('|');
                if (parts.length >= 8) {
                    const jobId = parts[0].trim();
                    const state = parts[2].trim();
                    const job: SlurmJob = {
                        jobId: jobId,
                        name: parts[1].trim(),
                        state,
                        time: parts[3].trim(),
                        partition: parts[4].trim(),
                        nodes: parts[5].trim() || 'N/A',
                        timeLimit: parts[6].trim() || 'N/A',
                        startTime: parts[7].trim() || 'N/A',
                        account: parts[9]?.trim() || undefined,
                        // These will be fetched from scontrol
                        stdoutPath: 'N/A',
                        stderrPath: 'N/A',
                        submitScript: 'N/A',
                        workDir: 'N/A',
                    };

                    if (clusterUtcOffsetMinutes !== undefined) {
                        job.clusterUtcOffsetMinutes = clusterUtcOffsetMinutes;
                    }

                    if (state === 'PD') {
                        job.pendingReason = normalizePendingReason(parts[8]);
                    }

                    jobs.push(job);
                }
            }

            // Nothing to ask about, so no request either: the controller may rate-limit them
            if (jobs.length === 0) {
                return jobs;
            }

            // Split collapsed array rows whose pending reason mixes categories
            // (e.g. Priority,DependencyNeverSatisfied or Priority,JobHeldUser) per task
            const { jobs: resolvedJobs, fallbackDetailSource } = await this.splitMixedArrayRows(jobs);
            if (clusterUtcOffsetMinutes !== undefined) {
                for (const job of resolvedJobs) {
                    if (job.clusterUtcOffsetMinutes === undefined) {
                        job.clusterUtcOffsetMinutes = clusterUtcOffsetMinutes;
                    }
                }
            }

            // Detailed info (stdout, stderr, command) for all jobs in one request; scontrol
            // per job only for jobs squeue did not report it for (e.g. an older Slurm)
            const detailsById = await this.getAllJobDetails();
            await Promise.all(resolvedJobs.map(async (job) => {
                const fallbackId = fallbackDetailSource.get(job.jobId);
                const details = detailsById.get(job.jobId)
                    ?? (fallbackId ? detailsById.get(fallbackId) : undefined)
                    ?? await this.getJobDetails(job.jobId);
                // Expand any remaining placeholders in paths
                job.stdoutPath = expandPathPlaceholders(details.stdoutPath, job.jobId, job.name, job.nodes, details.workDir, this.getAccount());
                job.stderrPath = expandPathPlaceholders(details.stderrPath, job.jobId, job.name, job.nodes, details.workDir, this.getAccount());
                job.submitScript = expandPathPlaceholders(details.submitScript, job.jobId, job.name, job.nodes, details.workDir, this.getAccount());
                job.workDir = details.workDir;
                job.gpuCount = details.gpuCount;
                job.gpuType = details.gpuType;
                job.memory = details.memory;
                if (!fallbackId) {
                    job.dependency = details.dependency;
                }
                job.queuedSeconds = detailsById.get(job.jobId)?.queuedSeconds
                    ?? (fallbackId ? detailsById.get(fallbackId)?.queuedSeconds : undefined);

                // Cache the paths for later use in history
                await this.cacheJobPaths(job.jobId, details.stdoutPath, details.stderrPath, details.workDir);

                // Cache the submit script if not already cached (only when local paths match the cluster)
                const account = this.getAccount();
                if (this.scriptCache && account.sharedFileSystem !== false && job.submitScript && job.submitScript !== 'N/A') {
                    job.cachedSubmitScript = await this.scriptCache.cacheScript(job.jobId, job.submitScript, account.cluster);
                }
            }));

            await this.restoreArrayThrottles(resolvedJobs);

            return resolvedJobs;
        } catch (error) {
            // If squeue is not available or fails, return empty array
            // This allows the extension to work gracefully when not on a cluster
            console.error('Failed to fetch SLURM jobs:', error);
            return [];
        }
    }

    /**
     * Split collapsed pending array rows whose comma-separated reason mixes categories
     * (e.g. `Priority,DependencyNeverSatisfied`) via a single targeted `squeue -r`.
     * Falls back to keeping the original rows if the extra query fails or returns empty.
     */
    private async splitMixedArrayRows(
        jobs: SlurmJob[],
    ): Promise<{ jobs: SlurmJob[]; fallbackDetailSource: Map<string, string> }> {
        const mixed = jobs.filter(isMixedCategoryArrayRow);
        if (mixed.length === 0) {
            return { jobs, fallbackDetailSource: new Map() };
        }

        const baseIds = [...new Set(mixed.map(job => extractBaseJobId(job.jobId)))];
        try {
            const { stdout } = await this.commandRunner(
                `${FULL_ARRAY_IDS} squeue -r -u $USER --jobs=${baseIds.join(',')} --noheader --format="%i|%j|%t|%M|%P|%N|%l|%S|%r|%a|%E"`,
                { maxBuffer: 32 * 1024 * 1024 },
            );
            const perTaskJobs: SlurmJob[] = [];
            for (const line of stdout.trim().split('\n')) {
                if (!line.trim()) {
                    continue;
                }
                const parts = line.split('|');
                if (parts.length < 8) {
                    continue;
                }
                const state = parts[2].trim();
                const rawDep = parts[10]?.trim();
                const dependency = rawDep && rawDep !== '(null)' && rawDep !== 'None' && rawDep !== 'N/A'
                    ? rawDep
                    : undefined;
                perTaskJobs.push({
                    jobId: parts[0].trim(),
                    name: parts[1].trim(),
                    state,
                    time: parts[3].trim(),
                    partition: parts[4].trim(),
                    nodes: parts[5].trim() || 'N/A',
                    timeLimit: parts[6].trim() || 'N/A',
                    startTime: parts[7].trim() || 'N/A',
                    account: parts[9]?.trim() || undefined,
                    pendingReason: state === 'PD' ? normalizePendingReason(parts[8]) : undefined,
                    dependency,
                    stdoutPath: 'N/A',
                    stderrPath: 'N/A',
                    submitScript: 'N/A',
                    workDir: 'N/A',
                });
            }
            return replaceMixedArrayRows(jobs, perTaskJobs);
        } catch {
            return { jobs, fallbackDetailSource: new Map() };
        }
    }

    /**
     * `squeue` drops the `%throttle` suffix from a collapsed array row (`200_[0-5]`
     * instead of `200_[0-5%2]`) once any task has its own Slurm job record (such as
     * after holding or modifying a subset of tasks). Remember throttles seen in
     * `squeue`, query `scontrol` at most once per ARRAY_THROTTLE_CACHE_TTL_MS for
     * unthrottled bracketed rows, and restore `%throttle` onto those row IDs.
     */
    private async restoreArrayThrottles(jobs: SlurmJob[]): Promise<void> {
        const now = Date.now();
        for (const job of jobs) {
            const match = /%(\d+)\]$/.exec(job.jobId);
            if (match) {
                this.arrayThrottles.set(extractBaseJobId(job.jobId), {
                    throttle: Number(match[1]),
                    readAt: now,
                });
            }
        }

        const missing = jobs.filter(job => /^\d+_\[[^%\]]+\]$/.test(job.jobId));
        if (missing.length === 0) {
            return;
        }

        const stale = [...new Set(missing.map(job => extractBaseJobId(job.jobId)))]
            .filter(base => now - (this.arrayThrottles.get(base)?.readAt ?? -Infinity) > ARRAY_THROTTLE_CACHE_TTL_MS);

        if (stale.length > 0) {
            try {
                const { stdout } = await this.commandRunner(
                    stale.map(base => `scontrol -o show job ${quoteForShell(base)} 2>/dev/null || true`).join('; '),
                );
                const read = new Map<string, number>();
                for (const line of stdout.split('\n')) {
                    const base = /\bArrayJobId=(\d+)/.exec(line)?.[1];
                    const throttle = /\bArrayTaskThrottle=(\d+)/.exec(line)?.[1];
                    if (base && throttle) {
                        read.set(base, Number(throttle));
                    }
                }
                for (const base of stale) {
                    this.arrayThrottles.set(base, { throttle: read.get(base) ?? 0, readAt: now });
                }
            } catch {
                // Keep squeue's row IDs as-is if scontrol is unavailable
            }
        }

        for (const job of missing) {
            const throttle = this.arrayThrottles.get(extractBaseJobId(job.jobId))?.throttle;
            if (throttle && throttle > 0) {
                job.jobId = job.jobId.replace(/\]$/, `%${throttle}]`);
            }
        }
    }

    /** Every job's details from one squeue request; empty if squeue can't report them. */
    private async getAllJobDetails(): Promise<Map<string, SqueueJobDetails>> {
        try {
            const { stdout } = await this.commandRunner(SQUEUE_JOB_DETAILS_COMMAND, { maxBuffer: 32 * 1024 * 1024 });
            return parseSqueueJobDetails(stdout);
        } catch {
            return new Map();
        }
    }

    /**
     * Get detailed job info from scontrol (stdout, stderr, command paths)
     */
    async getJobDetails(jobId: string): Promise<JobDetails & { gpuCount?: number; gpuType?: string; memory?: string; dependency?: string }> {
        const cleanedId = cleanJobIdForScontrol(jobId);
        try {
            const { stdout } = await this.commandRunner(`scontrol show job ${cleanedId}`);
            return parseJobDetailsOutput(stdout);
        } catch {
            const baseId = extractBaseJobId(jobId);
            if (baseId !== cleanedId) {
                try {
                    const { stdout } = await this.commandRunner(`scontrol show job ${baseId}`);
                    return parseJobDetailsOutput(stdout);
                } catch {
                    // fall through
                }
            }
            return {
                stdoutPath: 'N/A',
                stderrPath: 'N/A',
                submitScript: 'N/A',
                workDir: 'N/A',
            };
        }
    }

    /**
     * Check if SLURM is available on this system
     */
    async isAvailable(): Promise<boolean> {
        if (this.isMockMode()) {
            return true;
        }

        // Whether squeue is on PATH cannot change within a session, and this is called
        // on every tree render, so probe once and reuse the answer.
        if (this.availabilityProbe === undefined) {
            this.availabilityProbe = this.commandRunner('command -v squeue >/dev/null 2>&1 || which squeue >/dev/null 2>&1')
                .then(() => true)
                .catch(() => false);
        }

        return this.availabilityProbe;
    }

    /**
     * Get Fair Tree fair share data for every association on the cluster.
     *
     * Result is cached for FAIR_SHARE_CACHE_TTL_MS and de-duplicated across
     * concurrent callers, so opening several views does not fan out into
     * several `sshare` calls.
     */
    async getFairShare(): Promise<FairShareResult> {
        if (this.isMockMode()) {
            return { entries: parseSshareOutput(createMockSshareOutput(getCurrentUsername())), available: true };
        }

        const cached = this.fairShareCache;
        if (cached && Date.now() - cached.fetchedAt < FAIR_SHARE_CACHE_TTL_MS) {
            return cached.result;
        }

        if (this.fairSharePending) {
            return this.fairSharePending;
        }

        this.fairSharePending = this.fetchFairShare().finally(() => {
            this.fairSharePending = undefined;
        });

        return this.fairSharePending;
    }

    private async fetchFairShare(): Promise<FairShareResult> {
        let result: FairShareResult;

        try {
            const { stdout } = await this.commandRunner(
                'sshare -a -n -P -o Account,User,FairShare',
                { maxBuffer: 32 * 1024 * 1024 }
            );
            result = { entries: parseSshareOutput(stdout), available: true };
        } catch {
            // sshare only exists when the cluster runs slurmdbd accounting with
            // the multifactor priority plugin. Absence is a site configuration
            // fact, not a failure — callers explain it rather than erroring.
            result = { entries: [], available: false };
        }

        this.fairShareCache = { fetchedAt: Date.now(), result };
        return result;
    }

    /**
     * The current user's default account, which jobs are charged to unless they
     * pass --account. Read once per session, as it rarely changes; undefined
     * when sacctmgr is unavailable.
     */
    getDefaultAccount(): Promise<string | undefined> {
        if (this.isMockMode()) {
            return Promise.resolve(MOCK_DEFAULT_ACCOUNT);
        }

        this.defaultAccount ??= this.commandRunner('sacctmgr -n -P show user $USER format=DefaultAccount')
            .then(({ stdout }) => stdout.trim().split('\n')[0]?.trim() || undefined)
            .catch(() => undefined);
        return this.defaultAccount;
    }

    /** Drop the cached fair share data so the next read re-queries the cluster. */
    invalidateFairShareCache(): void {
        this.fairShareCache = undefined;
    }

    /**
     * Forget everything cached about the cluster commands run on, for when they
     * start running somewhere else: whether Slurm is there, fair share and the
     * default account.
     */
    resetClusterSession(): void {
        this.availabilityProbe = undefined;
        this.fairShareCache = undefined;
        this.fairSharePending = undefined;
        this.defaultAccount = undefined;
        this.arrayThrottles.clear();
    }

    /**
     * Get the weighted priority components for the current user's queued jobs,
     * keyed by job ID. Empty when `sprio` is unavailable or nothing is pending.
     */
    async getJobPriorityFactors(): Promise<Map<string, JobPriorityFactors>> {
        const factors = this.isMockMode()
            ? parseSprioOutput(MOCK_SPRIO_OUTPUT)
            : await this.fetchJobPriorityFactors();

        return new Map(factors.map(factor => [factor.jobId, factor]));
    }

    private async fetchJobPriorityFactors(): Promise<JobPriorityFactors[]> {
        try {
            const { stdout } = await this.commandRunner(
                'sprio -u $USER -h -o "%i|%Y|%A|%F|%J|%P|%Q"',
                { maxBuffer: 32 * 1024 * 1024 }
            );
            return parseSprioOutput(stdout);
        } catch {
            // sprio is absent unless the multifactor priority plugin is enabled.
            return [];
        }
    }

    /**
     * Get a full leaderboard of users ranked by GPU allocations.
     * @returns Array of { username, accounts, gpuCount, gpuJobCount, gpuTypes }
     */
    async getClusterLeaderboard(): Promise<ClusterLeaderboardEntry[]> {
        if (this.isMockMode()) {
            return createMockLeaderboardEntries();
        }

        try {
            const { stdout } = await this.commandRunner(
                SQUEUE_RUNNING_GPU_JOBS_COMMAND,
                { maxBuffer: 32 * 1024 * 1024 }
            );

            return parseClusterLeaderboardOutput(stdout);
        } catch (error) {
            console.error('Failed to get cluster leaderboard:', error);
            return [];
        }
    }

    /**
     * Get a cluster overview of running GPU allocations grouped by Slurm account.
     * @returns Array of { account, gpuCount, gpuJobCount, gpuTypes, users }
     */
    async getClusterAccountOverview(): Promise<ClusterAccountOverviewEntry[]> {
        if (this.isMockMode()) {
            return createMockAccountOverviewEntries();
        }

        try {
            const { stdout } = await this.commandRunner(
                SQUEUE_RUNNING_GPU_JOBS_COMMAND,
                { maxBuffer: 32 * 1024 * 1024 }
            );

            return parseClusterAccountOverviewOutput(stdout);
        } catch (error) {
            console.error('Failed to get cluster account overview:', error);
            return [];
        }
    }

    /**
     * Get partition usage across the cluster.
     * Combines sinfo capacity/node state data with squeue job pressure.
     */
    async getPartitionUsage(): Promise<PartitionUsageResult> {
        if (this.isMockMode()) {
            return createMockPartitionUsageResult();
        }

        try {
            // Per-node sinfo: NodeName, Partition(s), NodeState, GRES config.
            // Using -N (node-centric) so we can map each node to its partition(s)
            // and later attribute scontrol GPU allocations correctly — including
            // for overlapping partitions that share the same physical nodes.
            const { stdout: sinfoNodeStdout } = await this.commandRunner(
                'sinfo -N --noheader --format="%N|%P|%T|%G"',
                { maxBuffer: 32 * 1024 * 1024 }
            );

            // Ground-truth GPU allocation from scontrol: reads AllocTRES per node,
            // capturing all allocations regardless of how GPUs were requested.
            let scontrolStdout = '';
            try {
                const scontrolResult = await this.commandRunner('scontrol show node 2>/dev/null', { maxBuffer: 32 * 1024 * 1024 });
                scontrolStdout = scontrolResult.stdout;
            } catch {
                // Fall back gracefully — allocatedGpus will be 0 if scontrol fails.
            }

            // squeue for running/pending job counts only (no GPU accounting here).
            let squeueStdout = '';
            try {
                const squeueResult = await this.commandRunner(
                    `${FULL_ARRAY_IDS} squeue --noheader --format="%P|%T|%i" 2>/dev/null`,
                    { maxBuffer: 32 * 1024 * 1024 }
                );
                squeueStdout = squeueResult.stdout;
            } catch {
                // Capacity information is still useful when queue pressure cannot be fetched.
            }

            return parsePartitionUsageOutput(sinfoNodeStdout, scontrolStdout, squeueStdout);
        } catch (error) {
            console.error('Failed to get partition usage:', error);
            return {
                entries: [],
                clusterAllocatedGpus: 0,
                clusterAvailableGpus: 0,
                pendingGpuJobs: 0,
                pendingCpuJobs: 0,
            };
        }
    }

    /**
     * Get upcoming/active cluster maintenance windows, sourced from Slurm
     * reservations flagged MAINT. Works on any Slurm cluster that announces
     * downtime this way, regardless of site-specific conventions.
     */
    /**
     * Get CPU allocation for every partition. Empty when sinfo is unavailable.
     */
    async getCpuPartitionUsage(): Promise<CpuPartitionUsage[]> {
        if (this.isMockMode()) {
            return parseSinfoCpuOutput(MOCK_SINFO_CPU_OUTPUT);
        }

        try {
            const { stdout } = await this.commandRunner(
                'sinfo --noheader --format="%P|%C"',
                { maxBuffer: 32 * 1024 * 1024 }
            );
            return parseSinfoCpuOutput(stdout);
        } catch (error) {
            console.error('Failed to get CPU partition usage:', error);
            return [];
        }
    }

    async getMaintenanceWindows(): Promise<MaintenanceWindow[]> {
        if (this.isMockMode()) {
            return createMockMaintenanceWindows();
        }

        try {
            const { stdout } = await this.commandRunner(
                'scontrol show reservation 2>/dev/null',
                { maxBuffer: 32 * 1024 * 1024 }
            );
            return parseMaintenanceReservationOutput(stdout);
        } catch {
            // No reservations is the common case (non-zero exit / empty output) — not an error.
            return [];
        }
    }


    private removeMockJobsByTargets(jobIds: readonly string[], pendingOnly: boolean): void {
        const wholeTargets = new Set<string>();
        const taskTargetsByBase = new Map<string, ArrayTaskRange[]>();

        for (const rawTarget of jobIds) {
            const trimmed = rawTarget.trim().replace(/%\d+(?=\]$)/, '');
            const ranges = extractRowTaskRanges(trimmed);
            if (ranges) {
                const base = extractBaseJobId(trimmed);
                const existing = taskTargetsByBase.get(base);
                if (existing) {
                    existing.push(...ranges);
                } else {
                    taskTargetsByBase.set(base, [...ranges]);
                }
            } else if (trimmed) {
                wholeTargets.add(trimmed);
            }
        }

        this.mockJobs = this.getMutableMockJobs().flatMap(job => {
            if (pendingOnly && job.state !== 'PD') {
                return [job];
            }
            const base = extractBaseJobId(job.jobId);
            if (wholeTargets.has(job.jobId) || wholeTargets.has(base)) {
                return [];
            }
            const removeRanges = taskTargetsByBase.get(base);
            const jobRanges = extractRowTaskRanges(job.jobId);
            if (!removeRanges || !jobRanges || !rangesOverlap(jobRanges, removeRanges)) {
                return [job];
            }
            const remaining = subtractArrayTaskRanges(jobRanges, removeRanges);
            if (!remaining) {
                return [job];
            }
            if (remaining.length === 0) {
                return [];
            }
            const throttle = /%\d+(?=\]$)/.exec(job.jobId)?.[0] ?? '';
            return [{
                ...job,
                jobId: formatArrayTaskJobId(base, formatCompressedArrayTaskList(remaining), throttle),
            }];
        });
    }

    private updateMockJobsHoldByTargets(
        jobIds: readonly string[],
        action: 'hold' | 'release',
    ): { changedCount: number; blockedAdminCount: number; matched: boolean } {
        const wholeTargets = new Set<string>();
        const taskTargetsByBase = new Map<string, ArrayTaskRange[]>();

        for (const rawTarget of jobIds) {
            const trimmed = rawTarget.trim().replace(/%\d+(?=\]$)/, '');
            const ranges = extractRowTaskRanges(trimmed);
            if (ranges) {
                const base = extractBaseJobId(trimmed);
                const existing = taskTargetsByBase.get(base);
                if (existing) {
                    existing.push(...ranges);
                } else {
                    taskTargetsByBase.set(base, [...ranges]);
                }
            } else if (trimmed) {
                wholeTargets.add(trimmed);
            }
        }

        let changedCount = 0;
        let blockedAdminCount = 0;
        let matched = false;

        this.mockJobs = this.getMutableMockJobs().flatMap(job => {
            const base = extractBaseJobId(job.jobId);
            const isWholeMatch = wholeTargets.has(job.jobId) || wholeTargets.has(base);
            const targetRanges = taskTargetsByBase.get(base);
            const jobRanges = extractRowTaskRanges(job.jobId);
            const isRangeMatch = !isWholeMatch && Boolean(targetRanges && jobRanges && rangesOverlap(jobRanges, targetRanges));

            if (!isWholeMatch && !isRangeMatch) {
                return [job];
            }

            matched = true;
            if (job.state !== 'PD' || isMixedCategoryArrayRow(job)) {
                return [job];
            }

            const newReason = action === 'hold'
                ? 'JobHeldUser'
                : (job.dependency ? 'Dependency' : 'Priority');

            if (isWholeMatch) {
                if (action === 'release' && isAdminHold(job.pendingReason)) {
                    blockedAdminCount += countJobsBestEffort([job.jobId]);
                    return [job];
                }
                const eligible = action === 'hold'
                    ? !isJobHeld(job.pendingReason)
                    : canUserReleaseJob(job.pendingReason);
                if (!eligible) {
                    return [job];
                }
                changedCount += countJobsBestEffort([job.jobId]);
                job.pendingReason = newReason;
                return [job];
            }

            // Subset match on a compressed or single array row
            const expanded = expandArrayTaskIndices(jobRanges!);
            if (!expanded) {
                return [job];
            }
            const selected: number[] = [];
            const remaining: number[] = [];
            for (const index of expanded) {
                (rangesIncludeTask(targetRanges!, index) ? selected : remaining).push(index);
            }
            if (selected.length === 0) {
                return [job];
            }
            if (action === 'release' && isAdminHold(job.pendingReason)) {
                blockedAdminCount += selected.length;
                return [job];
            }
            const eligible = action === 'hold'
                ? !isJobHeld(job.pendingReason)
                : canUserReleaseJob(job.pendingReason);
            if (!eligible) {
                return [job];
            }

            changedCount += selected.length;
            if (remaining.length === 0) {
                job.pendingReason = newReason;
                return [job];
            }

            const throttle = /%\d+(?=\]$)/.exec(job.jobId)?.[0] ?? '';
            return [
                { ...job, jobId: formatArrayTaskJobId(base, formatCompressedArrayTaskList(remaining), throttle) },
                { ...job, jobId: formatArrayTaskJobId(base, formatCompressedArrayTaskList(selected), throttle), pendingReason: newReason },
            ];
        });

        return { changedCount, blockedAdminCount, matched };
    }

    private updateMockJobsDependencyByTargets(jobId: string, dependency: string): boolean {
        const trimmed = jobId.trim().replace(/%\d+(?=\]$)/, '');
        const targetRanges = extractRowTaskRanges(trimmed);
        const targetBase = extractBaseJobId(trimmed);
        let matched = false;

        this.mockJobs = this.getMutableMockJobs().flatMap(job => {
            const base = extractBaseJobId(job.jobId);
            const applyDep = (target: SlurmJob): SlurmJob => ({
                ...target,
                dependency: dependency || undefined,
                pendingReason: isJobHeld(target.pendingReason)
                    ? target.pendingReason
                    : (dependency ? 'Dependency' : 'Priority'),
            });

            if (!targetRanges) {
                if (job.jobId !== trimmed && base !== trimmed) {
                    return [job];
                }
                matched = true;
                return [applyDep(job)];
            }

            if (base !== targetBase) {
                return [job];
            }
            const jobRanges = extractRowTaskRanges(job.jobId);
            if (!jobRanges || !rangesOverlap(jobRanges, targetRanges)) {
                return [job];
            }
            matched = true;
            const expanded = expandArrayTaskIndices(jobRanges);
            if (!expanded) {
                return [applyDep(job)];
            }
            const selected: number[] = [];
            const remaining: number[] = [];
            for (const index of expanded) {
                (rangesIncludeTask(targetRanges, index) ? selected : remaining).push(index);
            }
            if (remaining.length === 0) {
                return [applyDep(job)];
            }
            const throttle = /%\d+(?=\]$)/.exec(job.jobId)?.[0] ?? '';
            return [
                { ...job, jobId: formatArrayTaskJobId(base, formatCompressedArrayTaskList(remaining), throttle) },
                applyDep({ ...job, jobId: formatArrayTaskJobId(base, formatCompressedArrayTaskList(selected), throttle) }),
            ];
        });

        return matched;
    }

    /**
     * Cancel a SLURM job using scancel
     * @param jobId The job ID to cancel
     * @returns Object with success status and optional error message
     */
    async cancelJob(jobId: string): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            this.removeMockJobsByTargets([jobId], false);
            return { success: true, message: `Job ${jobId} cancelled successfully` };
        }

        try {
            for (const command of buildScancelCommands('scancel', [jobId])) {
                await this.commandRunner(command);
            }
            return { success: true, message: `Job ${jobId} cancelled successfully` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to cancel job ${jobId}:`, error);
            return { success: false, message: `Failed to cancel job ${jobId}: ${errorMessage}` };
        }
    }

    /**
     * Cancel a specific list of jobs in bounded `scancel` calls.
     */
    async cancelJobs(jobIds: readonly string[]): Promise<{ success: boolean; message: string }> {
        if (jobIds.length === 0) {
            return { success: true, message: 'No jobs to cancel.' };
        }
        const listed = jobIds.join(', ');
        if (this.isMockMode()) {
            this.removeMockJobsByTargets(jobIds, false);
            return { success: true, message: `Jobs ${listed} cancelled successfully` };
        }

        try {
            for (const command of buildScancelCommands('scancel', jobIds)) {
                await this.commandRunner(command);
            }
            return { success: true, message: `Jobs ${listed} cancelled successfully` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to cancel jobs ${listed}:`, error);
            return { success: false, message: `Failed to cancel jobs ${listed}: ${errorMessage}` };
        }
    }

    /**
     * Cancel a SLURM job filtering by state (e.g., only pending jobs)
     * @param jobId The job ID to cancel
     * @param state The job state to filter by (e.g., 'PENDING')
     * @returns Object with success status and optional error message
     */
    async cancelJobByState(jobId: string, state: string): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            const stateCode = slurmStateNameToCode(state);
            this.mockJobs = this.getMutableMockJobs().filter(job => {
                const isTargetJob = job.jobId === jobId || job.jobId.startsWith(`${jobId}_`);
                return !(isTargetJob && job.state === stateCode);
            });
            return { success: true, message: `${state} jobs in ${jobId} cancelled successfully` };
        }

        try {
            await this.commandRunner(`scancel --state=${state} '${jobId}'`);
            return { success: true, message: `${state} jobs in ${jobId} cancelled successfully` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to cancel ${state} jobs in ${jobId}:`, error);
            return { success: false, message: `Failed to cancel ${state} jobs in ${jobId}: ${errorMessage}` };
        }
    }

    /**
     * Cancel what is still pending of several jobs or arrays, in one scancel:
     * a running task of one of the arrays, or a job that has started since,
     * keeps running.
     * @param jobIds Whole job/array IDs or explicit task IDs and ranges
     */
    async cancelPendingJobs(jobIds: readonly string[]): Promise<{ success: boolean; message: string }> {
        if (jobIds.length === 0) {
            return { success: true, message: 'No pending jobs to cancel.' };
        }
        const listed = jobIds.join(', ');
        if (this.isMockMode()) {
            this.removeMockJobsByTargets(jobIds, true);
            return { success: true, message: `Pending jobs in ${listed} cancelled successfully` };
        }

        try {
            for (const command of buildScancelCommands('scancel --state=PENDING', jobIds)) {
                await this.commandRunner(command);
            }
            return { success: true, message: `Pending jobs in ${listed} cancelled successfully` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to cancel pending jobs in ${listed}:`, error);
            return { success: false, message: `Failed to cancel pending jobs in ${listed}: ${errorMessage}` };
        }
    }

    /**
     * Cancel all SLURM jobs for the current user
     * @returns Object with success status and message
     */
    async cancelAllJobs(): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            this.mockJobs = [];
            return { success: true, message: 'All jobs cancelled successfully' };
        }

        try {
            await this.commandRunner('scancel -u $USER');
            return { success: true, message: 'All jobs cancelled successfully' };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to cancel all jobs:', error);
            return { success: false, message: `Failed to cancel all jobs: ${errorMessage}` };
        }
    }

    /**
     * Cancel all pending SLURM jobs for the current user
     * @returns Object with success status and message
     */
    async cancelAllPendingJobs(): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            this.mockJobs = this.getMutableMockJobs().filter(job => job.state !== 'PD');
            return { success: true, message: 'All pending jobs cancelled successfully' };
        }

        try {
            await this.commandRunner('scancel --state=PENDING -u $USER');
            return { success: true, message: 'All pending jobs cancelled successfully' };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to cancel pending jobs:', error);
            return { success: false, message: `Failed to cancel pending jobs: ${errorMessage}` };
        }
    }

    /**
     * Cancel all running jobs of the user
     */
    async cancelAllRunningJobs(): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            this.mockJobs = this.getMutableMockJobs().filter(job => job.state !== 'R');
            return { success: true, message: 'All running jobs cancelled successfully (Mock)' };
        }

        try {
            await this.commandRunner('scancel --state=RUNNING -u $USER');
            return { success: true, message: 'All running jobs cancelled successfully' };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to cancel running jobs:', error);
            return { success: false, message: `Failed to cancel running jobs: ${errorMessage}` };
        }
    }

    /**
     * Get job array information from SLURM
     * @param jobId The base job ID (without array index)
     * @returns Object with min/max array indices, or null if not a job array or not found
     */
    async getJobArrayInfo(jobId: string): Promise<{ minIndex: number; maxIndex: number } | null> {
        if (this.isMockMode()) {
            const ranges: ArrayTaskRange[] = [];
            for (const job of this.getMutableMockJobs()) {
                if (extractBaseJobId(job.jobId) !== jobId) {
                    continue;
                }
                const rowRanges = extractRowTaskRanges(job.jobId);
                if (rowRanges) {
                    ranges.push(...rowRanges);
                }
            }
            return getArrayTaskBounds(ranges) ?? null;
        }

        try {
            const { stdout } = await this.commandRunner(
                `${FULL_ARRAY_IDS} scontrol show job ${jobId}`,
                { maxBuffer: 32 * 1024 * 1024 },
            );

            // An array with running or split (e.g. held) tasks emits multiple ArrayTaskId=
            // blocks; read all of them and compute bounds using normalized stepped endpoints.
            const matches = [...stdout.matchAll(/\bArrayTaskId=([^\s]+)/g)];
            if (matches.length === 0) {
                return null;
            }

            const ranges: ArrayTaskRange[] = [];
            for (const match of matches) {
                const rawValue = match[1].replace(/%\d+$/, '');
                try {
                    ranges.push(...parseArrayTaskRanges(rawValue));
                } catch {
                    // Truncated (e.g. "4...") or unrecognized task spec: avoid reporting a misleading bound
                    return null;
                }
            }

            return getArrayTaskBounds(ranges) ?? null;
        } catch {
            return null;
        }
    }

    /**
     * Submit a SLURM job using sbatch
     * @param scriptPath Path to the submit script
     * @param workDir Optional working directory (defaults to script's parent directory)
     * @param dependency Optional dependency string (e.g. afterok:12345)
     * @returns Object with success status, job ID (if successful), and message
     */
    async submitJob(scriptPath: string, workDir?: string, dependency?: string): Promise<{ success: boolean; jobId?: string; message: string }> {
        if (this.isMockMode()) {
            const jobId = String(92000 + this.getMutableMockJobs().length + 1);
            this.getMutableMockJobs().push({
                jobId,
                name: require('path').basename(scriptPath),
                state: 'PD',
                time: '0:00',
                partition: 'mock',
                nodes: 'N/A',
                stdoutPath: 'N/A',
                stderrPath: 'N/A',
                timeLimit: '01:00:00',
                startTime: 'Unknown',
                workDir: workDir || require('path').dirname(scriptPath),
                submitScript: scriptPath,
                pendingReason: dependency ? 'Dependency' : 'Priority',
                dependency: dependency,
            });
            return {
                success: true,
                jobId,
                message: `Mock job submitted successfully with ID: ${jobId}`,
            };
        }

        try {
            // Use the script's directory as working directory if not specified
            const cwd = workDir || require('path').dirname(scriptPath);

            // Quoted so that `$`, backticks or quotes in a file name or dependency stay literal
            const dependencyFlag = dependency ? ` --dependency=${quoteForShell(dependency)}` : '';
            const { stdout, stderr } = await this.commandRunner(`sbatch${dependencyFlag} ${quoteForShell(scriptPath)}`, { cwd });

            const match = stdout.match(/Submitted batch job (\d+)/);
            if (match) {
                const jobId = match[1];

                // Pre-cache the paths immediately after submission
                this.preCacheJobPaths(jobId).catch(err => {
                    console.error(`Failed to pre-cache paths for job ${jobId}:`, err);
                });

                return {
                    success: true,
                    jobId,
                    message: `Job submitted successfully with ID: ${jobId}`
                };
            }

            // If we got here, submission succeeded but couldn't parse job ID
            return {
                success: true,
                message: `Job submitted but couldn't parse job ID. Output: ${stdout}`
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to submit job from ${scriptPath}:`, error);
            return {
                success: false,
                message: `Failed to submit job: ${errorMessage}`
            };
        }
    }

    /**
     * Fetch job history using sacct
     * Shows recently completed/failed/cancelled jobs
     */
    async getJobHistory(days: number = 7): Promise<HistoryJob[]> {
        if (this.isMockMode()) {
            return createMockHistoryJobs().map(job => ({ ...job }));
        }

        try {
            // Calculate start date (N days ago)
            const startDate = new Date();
            startDate.setDate(startDate.getDate() - days);
            const startDateStr = startDate.toISOString().split('T')[0];

            // sacct format: JobID|JobName|State|ExitCode|Start|End|Elapsed|Partition|NodeList|AllocCPUS|MaxRSS|Timelimit
            const { stdout } = await this.commandRunner(
                `${FULL_ARRAY_IDS} sacct -X -u $USER --starttime=${startDateStr} --noheader --parsable2 --format=JobID,JobName,State,ExitCode,Start,End,Elapsed,Partition,NodeList,AllocCPUS,MaxRSS,Timelimit`,
                { maxBuffer: SACCT_HISTORY_MAX_BUFFER }
            );

            const jobs: HistoryJob[] = [];
            const lines = stdout.trim().split('\n');

            for (const line of lines) {
                if (!line.trim()) {
                    continue;
                }

                const parts = line.split('|');
                if (parts.length >= 9) {
                    const jobId = parts[0].trim();

                    // Skip job steps (they contain a dot, like "12345.batch" or "12345.0")
                    if (jobId.includes('.')) {
                        continue;
                    }

                    const state = parts[2].trim();

                    // Skip jobs that are still running or pending
                    if (state === 'RUNNING' || state === 'PENDING') {
                        continue;
                    }

                    const exitCodeParts = parts[3].trim().split(':');
                    const exitCode = parseInt(exitCodeParts[0], 10) || 0;

                    jobs.push({
                        jobId: jobId,
                        name: parts[1].trim() || 'N/A',
                        state: state,
                        exitCode: exitCode,
                        startTime: parts[4].trim() || 'N/A',
                        endTime: parts[5].trim() || 'N/A',
                        elapsed: parts[6].trim() || 'N/A',
                        partition: parts[7].trim() || 'N/A',
                        nodes: parts[8].trim() || 'N/A',
                        cpus: parts[9]?.trim() || 'N/A',
                        maxMemory: parts[10]?.trim() || 'N/A',
                        timeLimit: parts[11]?.trim() || 'N/A',
                        stdoutPath: 'N/A',
                        stderrPath: 'N/A',
                    });
                }
            }

            // Sort by end time (most recent first)
            jobs.sort((a, b) => {
                if (a.endTime === 'N/A') return 1;
                if (b.endTime === 'N/A') return -1;
                return new Date(b.endTime).getTime() - new Date(a.endTime).getTime();
            });

            return jobs;
        } catch (error) {
            console.error('Failed to fetch job history:', error);
            return [];
        }
    }

    /**
     * Cache stdout and stderr paths in their raw absolute formats
     */
    private async cacheJobPaths(jobId: string, stdoutPath: string, stderrPath: string, workDir: string): Promise<void> {
        if (!this.pathCache) {
            return;
        }

        const rawStdout = resolvePathWithoutPlaceholders(stdoutPath, workDir, this.getAccount());
        const rawStderr = resolvePathWithoutPlaceholders(stderrPath, workDir, this.getAccount());
        const rawPaths = { stdoutPath: rawStdout, stderrPath: rawStderr };

        if (shouldUseCachedOutputPaths(rawPaths)) {
            const cacheablePaths = sanitizeOutputPathsForCache(rawPaths);
            await this.pathCache.set(this.pathCacheKey(jobId), cacheablePaths.stdoutPath, cacheablePaths.stderrPath);

            // Also cache under the base ID if different (e.g. array base ID)
            const cleanId = cleanJobIdForScontrol(jobId);
            if (cleanId !== jobId) {
                await this.pathCache.set(this.pathCacheKey(cleanId), cacheablePaths.stdoutPath, cacheablePaths.stderrPath);
            }
        }
    }

    /**
     * Query details from scontrol and pre-cache them immediately
     */
    private async preCacheJobPaths(jobId: string): Promise<void> {
        if (this.isMockMode()) {
            return;
        }

        try {
            const { stdout } = await this.commandRunner(`scontrol show job ${jobId} 2>/dev/null`);
            const details = parseJobDetailsOutput(stdout);
            await this.cacheJobPaths(jobId, details.stdoutPath, details.stderrPath, details.workDir);
        } catch (error) {
            console.error(`Failed to pre-cache paths for job ${jobId}:`, error);
        }
    }

    /**
     * Get stdout and stderr paths for a historical job
     * Tries: 1) local cache, 2) scontrol, 3) returns N/A
     */
    async getHistoryJobPaths(
        jobId: string,
        context: HistoryPathContext = {},
    ): Promise<{ stdoutPath: string; stderrPath: string }> {
        const jobName = context.jobName || jobId;
        const nodes = context.nodes || 'N/A';

        if (this.isMockMode()) {
            const job = createMockHistoryJobs().find(historyJob => historyJob.jobId === jobId);
            return {
                stdoutPath: job?.stdoutPath || 'N/A',
                stderrPath: job?.stderrPath || 'N/A',
            };
        }

        // First, check the local cache
        if (this.pathCache) {
            let cached = this.pathCache.get(this.pathCacheKey(jobId));
            if (!cached) {
                const baseId = extractBaseJobId(jobId);
                if (baseId !== jobId) {
                    cached = this.pathCache.get(this.pathCacheKey(baseId));
                }
            }
            if (cached && shouldUseCachedOutputPaths(cached)) {
                return sanitizeOutputPathsForCache({
                    stdoutPath: expandPathPlaceholders(cached.stdoutPath, jobId, jobName, nodes, undefined, this.getAccount()),
                    stderrPath: expandPathPlaceholders(cached.stderrPath, jobId, jobName, nodes, undefined, this.getAccount()),
                });
            }
        }

        // Try scontrol (works for recent jobs still in the controller's memory)
        try {
            const { stdout } = await this.commandRunner(`scontrol show job ${jobId} 2>/dev/null`);
            const details = parseJobDetailsOutput(stdout);

            // Cache these raw paths for future use
            await this.cacheJobPaths(jobId, details.stdoutPath, details.stderrPath, details.workDir);

            return sanitizeOutputPathsForCache({
                stdoutPath: expandPathPlaceholders(details.stdoutPath, jobId, jobName, nodes, details.workDir, this.getAccount()),
                stderrPath: expandPathPlaceholders(details.stderrPath, jobId, jobName, nodes, details.workDir, this.getAccount()),
            });
        } catch {
            // scontrol failed, job may be too old
        }

        // No cached data available
        return {
            stdoutPath: 'N/A',
            stderrPath: 'N/A',
        };
    }

    /**
     * Get the current array task throttle of a job array using scontrol
     * @param jobId The job ID
     * @returns The throttle limit, or null if not found or no limit
     */
    async getArrayThrottle(jobId: string): Promise<number | null> {
        const cleanId = cleanJobIdForScontrol(jobId);

        if (this.isMockMode()) {
            // For mock mode, find the mock job and parse its throttle if it's in the ID
            // E.g. 91004_[3-10%2] has throttle 2.
            const job = this.getMutableMockJobs().find(j => j.jobId === jobId || j.jobId.startsWith(`${cleanId}_`));
            if (job) {
                const match = job.jobId.match(/%(\d+)/);
                if (match) {
                    return parseInt(match[1], 10);
                }
            }
            return 10; // Default dummy throttle for mock job array
        }

        try {
            const { stdout } = await this.commandRunner(`scontrol show job ${cleanId}`);
            
            // Try to parse ArrayTaskThrottle=10
            const throttleMatch = stdout.match(/(?:^|\s)ArrayTaskThrottle=(\d+)/);
            if (throttleMatch) {
                return parseInt(throttleMatch[1], 10);
            }
            
            // Try to parse %10 from ArrayTaskId=0-99%10
            const arrayIdMatch = stdout.match(/(?:^|\s)ArrayTaskId=[^\s]+%(\d+)/);
            if (arrayIdMatch) {
                return parseInt(arrayIdMatch[1], 10);
            }

            return null;
        } catch (error) {
            console.error(`Failed to get array throttle for job ${cleanId}:`, error);
            return null;
        }
    }

    /**
     * Update the array task throttle of a job array using scontrol
     * @param jobId The job ID
     * @param throttle The new throttle limit
     * @returns Object with success status and message
     */
    async updateArrayThrottle(jobId: string, throttle: number): Promise<{ success: boolean; message: string }> {
        const cleanId = cleanJobIdForScontrol(jobId);

        if (this.isMockMode()) {
            // Update the mock job ID or just simulate success
            // Find any mock job matching this base ID or array ID
            const targetJobs = this.getMutableMockJobs().filter(job => 
                job.jobId === jobId || job.jobId.startsWith(`${cleanId}_`)
            );
            
            if (targetJobs.length === 0) {
                return { success: false, message: `Job ${jobId} not found in mock jobs.` };
            }

            // Update throttle representation in mock job IDs if they have it
            for (const job of targetJobs) {
                if (job.jobId.includes('%')) {
                    job.jobId = job.jobId.replace(/%\d+/, `%${throttle}`);
                } else if (job.jobId.includes('[')) {
                    // E.g., 91004_[3-10] -> 91004_[3-10%20]
                    job.jobId = job.jobId.replace(/\]/, `%${throttle}]`);
                }
            }

            return { success: true, message: `Array task throttle for job ${cleanId} updated to ${throttle} successfully (Mock)` };
        }

        try {
            await this.commandRunner(`scontrol update jobid=${cleanId} ArrayTaskThrottle=${throttle}`);
            this.arrayThrottles.set(cleanId, { throttle, readAt: Date.now() });
            return { success: true, message: `Array task throttle for job ${cleanId} updated to ${throttle} successfully.` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to update array throttle for job ${cleanId}:`, error);
            return { success: false, message: `Failed to update array throttle: ${errorMessage}` };
        }
    }

    /**
     * Hold a pending SLURM job, single array task, or array task range using scontrol hold
     * @param jobId The job ID (or array task/range ID) to hold
     * @returns Object with success status and message
     */
    async holdJob(jobId: string): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            const { matched } = this.updateMockJobsHoldByTargets([jobId], 'hold');
            if (matched) {
                return { success: true, message: `Job ${jobId} held successfully (Mock)` };
            }
            return { success: false, message: `Job ${jobId} not found in mock jobs.` };
        }

        try {
            for (const command of buildScontrolJobCommands('scontrol hold', [jobId])) {
                await this.commandRunner(command);
            }
            return { success: true, message: `Job ${jobId} held successfully.` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to hold job ${jobId}:`, error);
            return { success: false, message: `Failed to hold job ${jobId}: ${errorMessage}` };
        }
    }

    /**
     * Release a held SLURM job, single array task, or array task range using scontrol release
     * @param jobId The job ID (or array task/range ID) to release
     * @returns Object with success status and message
     */
    async releaseJob(jobId: string): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            const { changedCount, blockedAdminCount, matched } = this.updateMockJobsHoldByTargets([jobId], 'release');
            if (changedCount === 0 && blockedAdminCount > 0) {
                return { success: false, message: `Job ${jobId} is ${ADMIN_HOLD_MESSAGE}.` };
            }
            if (matched) {
                return { success: true, message: `Job ${jobId} released successfully (Mock)` };
            }
            return { success: false, message: `Job ${jobId} not found in mock jobs.` };
        }

        try {
            for (const command of buildScontrolJobCommands('scontrol release', [jobId])) {
                await this.commandRunner(command);
            }
            return { success: true, message: `Job ${jobId} released successfully.` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to release job ${jobId}:`, error);
            if (/Access\/permission denied/i.test(errorMessage)) {
                return { success: false, message: `Job ${jobId} is ${ADMIN_HOLD_MESSAGE}.` };
            }
            return { success: false, message: `Failed to release job ${jobId}: ${errorMessage}` };
        }
    }

    /**
     * Hold a specific list of pending jobs (leaving already-held, unsplit mixed array rows, and other categories untouched)
     */
    async holdPendingJobs(targetJobs: readonly SlurmJob[]): Promise<{ success: boolean; message: string }> {
        const eligible = targetJobs.filter(job =>
            job.state === 'PD' && !isJobHeld(job.pendingReason) && !isMixedCategoryArrayRow(job),
        );
        if (eligible.length === 0) {
            return { success: true, message: 'No pending jobs to hold.' };
        }

        const count = countJobsBestEffort(eligible.map(job => job.jobId));

        if (this.isMockMode()) {
            const { changedCount } = this.updateMockJobsHoldByTargets(eligible.map(job => job.jobId), 'hold');
            if (changedCount === 0) {
                return { success: true, message: 'No pending jobs to hold.' };
            }
            return {
                success: true,
                message: `Held ${changedCount} pending job${changedCount === 1 ? '' : 's'} (Mock).`,
            };
        }

        try {
            for (const command of buildScontrolJobCommands('scontrol hold', eligible.map(job => job.jobId))) {
                await this.commandRunner(command);
            }
            return {
                success: true,
                message: `Held ${count} pending job${count === 1 ? '' : 's'}.`,
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to hold pending jobs:', error);
            return { success: false, message: `Failed to hold pending jobs: ${errorMessage}` };
        }
    }

    /**
     * Release a specific list of user-releasable held jobs (skipping admin-held jobs and unsplit mixed array rows)
     */
    async releaseHeldJobs(targetJobs: readonly SlurmJob[]): Promise<{ success: boolean; message: string }> {
        const eligible = targetJobs.filter(job =>
            job.state === 'PD' && canUserReleaseJob(job.pendingReason) && !isMixedCategoryArrayRow(job),
        );
        if (eligible.length === 0) {
            if (targetJobs.some(job => job.state === 'PD' && isAdminHold(job.pendingReason))) {
                return { success: false, message: `Held jobs are ${ADMIN_HOLD_MESSAGE}.` };
            }
            return { success: true, message: 'No held jobs to release.' };
        }

        const count = countJobsBestEffort(eligible.map(job => job.jobId));

        if (this.isMockMode()) {
            const { changedCount, blockedAdminCount } = this.updateMockJobsHoldByTargets(eligible.map(job => job.jobId), 'release');
            if (changedCount === 0) {
                if (blockedAdminCount > 0) {
                    return { success: false, message: `Held jobs are ${ADMIN_HOLD_MESSAGE}.` };
                }
                return { success: true, message: 'No held jobs to release.' };
            }
            return {
                success: true,
                message: `Released ${changedCount} held job${changedCount === 1 ? '' : 's'} (Mock).`,
            };
        }

        try {
            for (const command of buildScontrolJobCommands('scontrol release', eligible.map(job => job.jobId))) {
                await this.commandRunner(command);
            }
            return {
                success: true,
                message: `Released ${count} held job${count === 1 ? '' : 's'}.`,
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to release held jobs:', error);
            if (/Access\/permission denied/i.test(errorMessage)) {
                return { success: false, message: `Failed to release held jobs: one or more jobs are ${ADMIN_HOLD_MESSAGE}.` };
            }
            return { success: false, message: `Failed to release held jobs: ${errorMessage}` };
        }
    }

    /**
     * Hold all pending jobs of the user
     */
    async holdAllPendingJobs(): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            const pendingJobs = this.getMutableMockJobs().filter(job =>
                job.state === 'PD' && !isJobHeld(job.pendingReason) && !isMixedCategoryArrayRow(job),
            );
            if (pendingJobs.length === 0) {
                return { success: true, message: 'No pending jobs to hold.' };
            }
            const count = countJobsBestEffort(pendingJobs.map(job => job.jobId));
            pendingJobs.forEach(job => {
                job.pendingReason = 'JobHeldUser';
            });
            return { success: true, message: `Successfully held all pending jobs (${count} jobs) (Mock).` };
        }

        try {
            const jobs = await this.getJobs();
            // Filter pending jobs that are not already held
            const pendingNonHeld = jobs.filter(job =>
                job.state === 'PD' && !isJobHeld(job.pendingReason) && !isMixedCategoryArrayRow(job),
            );
            if (pendingNonHeld.length === 0) {
                return { success: true, message: 'No pending jobs to hold.' };
            }

            const count = countJobsBestEffort(pendingNonHeld.map(job => job.jobId));
            for (const command of buildScontrolJobCommands('scontrol hold', pendingNonHeld.map(job => job.jobId))) {
                await this.commandRunner(command);
            }
            return { success: true, message: `Successfully held all pending jobs (${count} jobs).` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to hold all pending jobs:', error);
            return { success: false, message: `Failed to hold all pending jobs: ${errorMessage}` };
        }
    }

    /**
     * Release all user-releasable held pending jobs of the user (skipping admin holds)
     */
    async releaseAllPendingJobs(): Promise<{ success: boolean; message: string }> {
        if (this.isMockMode()) {
            const allPending = this.getMutableMockJobs().filter(job => job.state === 'PD' && !isMixedCategoryArrayRow(job));
            const heldJobs = allPending.filter(job => canUserReleaseJob(job.pendingReason));
            if (heldJobs.length === 0) {
                if (allPending.some(job => isAdminHold(job.pendingReason))) {
                    return { success: false, message: `Held jobs are ${ADMIN_HOLD_MESSAGE}.` };
                }
                return { success: true, message: 'No held jobs to release.' };
            }
            const count = countJobsBestEffort(heldJobs.map(job => job.jobId));
            heldJobs.forEach(job => {
                job.pendingReason = job.dependency ? 'Dependency' : 'Priority';
            });
            return { success: true, message: `Successfully released all held jobs (${count} jobs) (Mock).` };
        }

        try {
            const jobs = await this.getJobs();
            // Filter pending jobs that are held and releasable by a non-admin user
            const pendingHeld = jobs.filter(job =>
                job.state === 'PD' && canUserReleaseJob(job.pendingReason) && !isMixedCategoryArrayRow(job),
            );
            if (pendingHeld.length === 0) {
                if (jobs.some(job => job.state === 'PD' && isAdminHold(job.pendingReason))) {
                    return { success: false, message: `Held jobs are ${ADMIN_HOLD_MESSAGE}.` };
                }
                return { success: true, message: 'No held jobs to release.' };
            }

            const count = countJobsBestEffort(pendingHeld.map(job => job.jobId));
            for (const command of buildScontrolJobCommands('scontrol release', pendingHeld.map(job => job.jobId))) {
                await this.commandRunner(command);
            }
            return { success: true, message: `Successfully released all held jobs (${count} jobs).` };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('Failed to release all held jobs:', error);
            if (/Access\/permission denied/i.test(errorMessage)) {
                return { success: false, message: `Failed to release all held jobs: one or more jobs are ${ADMIN_HOLD_MESSAGE}.` };
            }
            return { success: false, message: `Failed to release all held jobs: ${errorMessage}` };
        }
    }

    /**
     * Update (or clear) the dependency of a pending SLURM job or array task range using scontrol
     * @param jobId The job ID (or array task/range ID) to update
     * @param dependency The dependency string (e.g., 'afterok:12345'), or empty string to clear
     * @returns Object with success status and message
     */
    async updateJobDependency(jobId: string, dependency: string): Promise<{ success: boolean; message: string }> {
        const displayId = jobId.trim().replace(/%\d+(?=\]$)/, '');
        const depValue = dependency;

        if (this.isMockMode()) {
            const matched = this.updateMockJobsDependencyByTargets(jobId, dependency);
            if (!matched) {
                return { success: false, message: `Job ${jobId} not found in mock jobs.` };
            }
            return {
                success: true,
                message: dependency
                    ? `Dependency for job ${displayId} set to "${dependency}" (Mock)`
                    : `Dependency for job ${displayId} cleared (Mock)`,
            };
        }

        try {
            const targets = formatScancelJobIds(jobId);
            for (const target of targets) {
                const jobArg = /^[A-Za-z0-9_.-]+$/.test(target) ? target : quoteForShell(target);
                await this.commandRunner(`scontrol update jobid=${jobArg} Dependency=${quoteForShell(depValue)}`);
            }
            return {
                success: true,
                message: dependency
                    ? `Dependency for job ${displayId} set to "${dependency}" successfully.`
                    : `Dependency for job ${displayId} cleared successfully.`,
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`Failed to update dependency for job ${displayId}:`, error);
            return { success: false, message: `Failed to update dependency: ${errorMessage}` };
        }
    }
}


/**
 * Represents a completed SLURM job from sacct
 */
export interface HistoryJob {
    jobId: string;
    name: string;
    state: string;
    exitCode: number;
    startTime: string;
    endTime: string;
    elapsed: string;
    partition: string;
    nodes: string;
    cpus: string;
    maxMemory: string;
    /** The time limit the job asked for, as sacct gives it (`04:00:00`, `UNLIMITED`) */
    timeLimit: string;
    stdoutPath: string;
    stderrPath: string;
}

/**
 * Get icon and color for job history state
 */
export function getHistoryStateInfo(state: string, exitCode: number): { icon: string; color: string; description: string } {
    // Handle states that indicate success
    if (state === 'COMPLETED' && exitCode === 0) {
        return { icon: 'check', color: 'charts.green', description: 'Completed Successfully' };
    }

    // Handle states that indicate failure
    if (state === 'COMPLETED' && exitCode !== 0) {
        return { icon: 'error', color: 'charts.red', description: `Failed (exit code ${exitCode})` };
    }

    if (state === 'FAILED') {
        return { icon: 'error', color: 'charts.red', description: 'Failed' };
    }

    if (state === 'TIMEOUT') {
        return { icon: 'clock', color: 'charts.orange', description: 'Timeout' };
    }

    if (state === 'CANCELLED' || state.startsWith('CANCELLED')) {
        return { icon: 'circle-slash', color: 'charts.orange', description: 'Cancelled' };
    }

    if (state === 'NODE_FAIL') {
        return { icon: 'error', color: 'charts.red', description: 'Node Failure' };
    }

    if (state === 'OUT_OF_MEMORY' || state === 'OUT_OF_ME+') {
        return { icon: 'warning', color: 'charts.red', description: 'Out of Memory' };
    }

    if (state === 'PREEMPTED') {
        return { icon: 'debug-pause', color: 'charts.yellow', description: 'Preempted' };
    }

    return { icon: 'circle-outline', color: 'foreground', description: state };
}

/**
 * Static non-dependency Slurm pending reasons (from Slurm's job_reason_codes.html)
 * that prevent a job from running unless the job is modified/cancelled or cluster
 * policy changes. Dynamic/transient reasons (e.g., AssocGrp*, QOSGrp*, QOSMax*PerUser*,
 * Max*PerAccount, PartitionNodeLimit, PartitionCpuLimit, ReqNodeNotAvail, Constraints)
 * are intentionally excluded.
 */
const STATIC_NEVER_RUN_REASON_CODES = new Set([
    'AccountNotAllowed',
    'BadConstraints',
    'DeadLine',
    'InvalidAccount',
    'InvalidQOS',
    'MaxMemPerLimit',
    'PartitionConfig',
    'PartitionTimeLimit',
    'QOSNotAllowed',
    'ReservationDeleted',
]);

/** Extract Slurm reason code tokens from a raw or normalized `squeue` reason string. */
export function getPendingReasonCodes(reason: string | undefined): string[] {
    const normalized = normalizePendingReason(reason);
    if (!normalized) {
        return [];
    }
    return normalized
        .split(',')
        .map(part => part.trim())
        .filter(part => /^[A-Za-z][A-Za-z0-9]*$/.test(part));
}

/** Whether a single Slurm reason code represents a static non-dependency condition that cannot clear on its own. */
export function isStaticNeverRunReasonCode(code: string): boolean {
    if (STATIC_NEVER_RUN_REASON_CODES.has(code)) {
        return true;
    }
    if (code.startsWith('QOSMin')) {
        return true;
    }
    if ((code.startsWith('AssocMax') || code.startsWith('QOSMax')) && /(?:PerJob(?:Limit)?|PerNode)$/.test(code)) {
        return true;
    }
    return false;
}

/** Whether a single Slurm reason code means the job can never run as submitted. */
export function isNeverRunReasonCode(code: string): boolean {
    return code === 'DependencyNeverSatisfied' || isStaticNeverRunReasonCode(code);
}

/** Whether a job's pending reason includes `DependencyNeverSatisfied` without mixing in normal runnable reasons. */
export function isDependencyNeverSatisfiedReason(reason: string | undefined): boolean {
    const codes = getPendingReasonCodes(reason);
    return codes.includes('DependencyNeverSatisfied')
        && codes.every(code => isNeverRunReasonCode(code) || isJobHeld(code));
}

/**
 * Returns the first static non-dependency never-run reason code when the row's
 * pending reason cannot clear on its own (and does not mix in runnable reasons
 * from an unsplit mixed array row).
 */
export function getStaticNeverRunReason(reason: string | undefined): string | undefined {
    const codes = getPendingReasonCodes(reason);
    if (codes.length === 0 || !codes.every(code => isNeverRunReasonCode(code) || isJobHeld(code))) {
        return undefined;
    }
    return codes.find(isStaticNeverRunReasonCode);
}

/** Whether a job's pending reason means it will never run as submitted (dependency or static policy/config violation). */
export function isNeverRunReason(reason: string | undefined): boolean {
    const codes = getPendingReasonCodes(reason);
    return codes.some(isNeverRunReasonCode)
        && codes.every(code => isNeverRunReasonCode(code) || isJobHeld(code));
}

/**
 * Whether a collapsed array row mixes tasks from multiple My Jobs categories or
 * mixes dependency-waiting tasks with non-dependency tasks (e.g. `Priority,DependencyNeverSatisfied`,
 * `Priority,JobHeldUser`, `JobHeldUser,JobHeldAdmin`, or `BeginTime,Dependency`).
 */
export function isMixedCategoryArrayRow(job: Pick<SlurmJob, 'jobId' | 'state' | 'pendingReason'>): boolean {
    if (job.state !== 'PD' || !job.jobId.includes('[') || !job.pendingReason?.includes(',')) {
        return false;
    }
    const codes = getPendingReasonCodes(job.pendingReason);
    if (codes.length < 2) {
        return false;
    }
    const buckets = new Set(codes.map(code => {
        if (isNeverRunReasonCode(code)) { return 'neverRuns'; }
        if (isJobHeld(code)) { return isAdminHold(code) ? 'adminHeld' : 'userHeld'; }
        if (code === 'Dependency') { return 'dependency'; }
        return 'pending';
    }));
    return buckets.size > 1;
}

/**
 * Replace mixed-category collapsed array rows with re-compressed sub-rows from a
 * per-task `squeue -r` snapshot. Keeps held tasks (per hold kind), never-run tasks,
 * and distinct dependency tasks separated while keeping ordinary pending tasks
 * (including just-released tasks transiently marked `None`) together in one row.
 */
export function replaceMixedArrayRows(
    originalJobs: readonly SlurmJob[],
    perTaskJobs: readonly SlurmJob[],
): { jobs: SlurmJob[]; fallbackDetailSource: Map<string, string> } {
    const result: SlurmJob[] = [];
    const fallbackDetailSource = new Map<string, string>();

    for (const job of originalJobs) {
        if (!isMixedCategoryArrayRow(job)) {
            result.push(job);
            continue;
        }

        const base = extractBaseJobId(job.jobId);
        const rowRanges = extractRowTaskRanges(job.jobId);
        if (!rowRanges) {
            result.push(job);
            continue;
        }
        const throttle = /%\d+(?=\]$)/.exec(job.jobId)?.[0] ?? '';

        const matchingTasks: Array<{ index: number; task: SlurmJob }> = [];
        for (const task of perTaskJobs) {
            if (task.state !== 'PD') {
                continue;
            }
            const taskMatch = /^(\d+)_(\d+)$/.exec(task.jobId);
            if (!taskMatch || taskMatch[1] !== base) {
                continue;
            }
            const index = Number(taskMatch[2]);
            if (rangesIncludeTask(rowRanges, index)) {
                matchingTasks.push({ index, task });
            }
        }

        if (matchingTasks.length === 0) {
            result.push(job);
            continue;
        }

        const groups = new Map<string, { sample: SlurmJob; indices: number[]; reasons: (string | undefined)[] }>();
        for (const { index, task } of matchingTasks) {
            let key: string;
            if (isNeverRunReason(task.pendingReason)) {
                key = `never:${task.pendingReason ?? ''}\0${task.dependency ?? ''}`;
            } else if (isJobHeld(task.pendingReason)) {
                key = `held:${task.pendingReason ?? ''}\0${task.dependency ?? ''}`;
            } else if (task.dependency) {
                key = `dep:${task.dependency}`;
            } else {
                key = 'pending';
            }

            const existing = groups.get(key);
            if (existing) {
                existing.indices.push(index);
                if (!existing.reasons.includes(task.pendingReason)) {
                    existing.reasons.push(task.pendingReason);
                }
            } else {
                groups.set(key, { sample: task, indices: [index], reasons: [task.pendingReason] });
            }
        }

        for (const { sample, indices, reasons } of groups.values()) {
            const uniqueIndices = [...new Set(indices)].sort((a, b) => a - b);
            const newJobId = uniqueIndices.length === 1
                ? `${base}_${uniqueIndices[0]}`
                : `${base}_[${formatCompressedArrayTaskList(uniqueIndices)}${throttle}]`;
            const knownReasons = reasons.filter((reason): reason is string => reason !== undefined && reason !== 'None');
            const pendingReason = knownReasons.length > 0 ? knownReasons.join(',') : reasons[0];
            result.push({
                ...sample,
                jobId: newJobId,
                pendingReason,
            });
            fallbackDetailSource.set(newJobId, job.jobId);
        }
    }

    return { jobs: result, fallbackDetailSource };
}

/** Whether an administrator set the hold (`JobHeldAdmin`), which only an administrator can release. */
export function isAdminHold(reason: string | undefined): boolean {
    return /\bJobHeldAdmin\b/.test(reason ?? '');
}

const ADMIN_HOLD_MESSAGE = 'held by an administrator, so only an administrator can release it';

export function isJobHeld(reason: string | undefined): boolean {
    if (!reason) {
        return false;
    }
    return reason.includes('Hold') || reason.includes('Held') || /\brequeued held\b/i.test(reason);
}

/** Whether a held job can be released by a non-admin user. */
export function canUserReleaseJob(reason: string | undefined): boolean {
    return isJobHeld(reason) && !isAdminHold(reason);
}

/**
 * Conservative limits well below Linux's MAX_ARG_STRLEN (128 KB) and ARG_MAX,
 * keeping both local and SSH-forwarded `scancel` commands safe from E2BIG.
 */
export const MAX_SCANCEL_ARG_LENGTH = 32_000;
export const MAX_SCANCEL_COMMAND_LENGTH = 64_000;

/**
 * Remove Slurm's display throttle and expand stepped ranges into bounded
 * `scancel`-compatible target strings.
 */
export function formatScancelJobIds(
    jobId: string,
    maxArgLength: number = MAX_SCANCEL_ARG_LENGTH,
): string[] {
    const id = jobId.trim().replace(/%\d+(?=\]$)/, '');
    const bracketMatch = /^(\d+_?\[)(.*)\]$/.exec(id);
    if (!bracketMatch) {
        return [id];
    }

    const [, prefix, taskList] = bracketMatch;
    if (!taskList.includes(':')) {
        return [id];
    }

    countJobs([id]);

    const targets: string[] = [];
    let currentParts: string[] = [];
    // Length of `${prefix}${currentParts.join(',')}]`
    let currentLength = prefix.length + 1;

    const flush = () => {
        if (currentParts.length > 0) {
            targets.push(`${prefix}${currentParts.join(',')}]`);
            currentParts = [];
            currentLength = prefix.length + 1;
        }
    };

    const pushToken = (token: string) => {
        const separator = currentParts.length > 0 ? 1 : 0;
        if (currentParts.length > 0 && currentLength + separator + token.length > maxArgLength) {
            flush();
        }
        const nextSeparator = currentParts.length > 0 ? 1 : 0;
        currentParts.push(token);
        currentLength += nextSeparator + token.length;
    };

    for (const part of taskList.split(',')) {
        const stepMatch = /^(\d+)-(\d+):(\d+)$/.exec(part);
        if (!stepMatch) {
            pushToken(part);
            continue;
        }

        const start = Number(stepMatch[1]);
        const end = Number(stepMatch[2]);
        const step = Number(stepMatch[3]);
        if (step === 1) {
            pushToken(`${start}-${end}`);
            continue;
        }

        for (let index = start; index <= end; index += step) {
            pushToken(String(index));
        }
    }

    flush();
    return targets;
}

/**
 * Pack `scancel` targets into one or more shell commands bounded by
 * `maxCommandLength`, preserving single-command execution for normal inputs.
 */
export function buildScancelCommands(
    prefix: string,
    jobIds: readonly string[],
    maxArgLength: number = MAX_SCANCEL_ARG_LENGTH,
    maxCommandLength: number = MAX_SCANCEL_COMMAND_LENGTH,
): string[] {
    const targets = jobIds.flatMap(jobId => formatScancelJobIds(jobId, maxArgLength));
    if (targets.length === 0) {
        return [];
    }

    const commands: string[] = [];
    let current = prefix;
    let countInCurrent = 0;

    for (const target of targets) {
        const quoted = quoteForShell(target);
        if (countInCurrent > 0 && current.length + 1 + quoted.length > maxCommandLength) {
            commands.push(current);
            current = prefix;
            countInCurrent = 0;
        }
        current += ` ${quoted}`;
        countInCurrent += 1;
    }

    if (countInCurrent > 0) {
        commands.push(current);
    }

    return commands;
}

/**
 * Pack `scontrol` job-ID targets (preserving array task IDs and ranges,
 * stripping `%throttle`, and expanding stepped ranges into bounded chunks)
 * into one or more deduplicated shell commands bounded by `maxCommandLength`.
 */
export function buildScontrolJobCommands(
    prefix: string,
    jobIds: readonly string[],
    maxCommandLength: number = MAX_SCANCEL_COMMAND_LENGTH,
    maxArgLength: number = MAX_SCANCEL_ARG_LENGTH,
): string[] {
    const uniqueIds = [
        ...new Set(
            jobIds
                .flatMap(jobId => formatScancelJobIds(jobId, maxArgLength))
                .filter(Boolean),
        ),
    ];
    if (uniqueIds.length === 0) {
        return [];
    }

    const commands: string[] = [];
    let current = prefix;
    let countInCurrent = 0;

    for (const id of uniqueIds) {
        const arg = /^[A-Za-z0-9_.-]+$/.test(id) ? id : quoteForShell(id);
        if (countInCurrent > 0 && current.length + 1 + arg.length > maxCommandLength) {
            commands.push(current);
            current = prefix;
            countInCurrent = 0;
        }
        current += ` ${arg}`;
        countInCurrent += 1;
    }

    if (countInCurrent > 0) {
        commands.push(current);
    }

    return commands;
}

export function cleanJobIdForScontrol(jobId: string): string {
    // If it contains bracket notation like 269277_[1-10] or 269277_[1-10%5]
    // Clean it down to the base job ID (e.g., 269277)
    const bracketMatch = jobId.match(/^([0-9]+)(?:_\[|\[)/);
    if (bracketMatch) {
        return bracketMatch[1];
    }
    return jobId;
}

export function extractBaseJobId(jobId: string): string {
    const match = jobId.match(/^([0-9]+)/);
    return match ? match[1] : jobId;
}
