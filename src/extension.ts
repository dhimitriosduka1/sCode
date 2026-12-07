import * as vscode from 'vscode';
import { SlurmJobProvider, SlurmJobItem, StatusCategoryItem, neverRunsDecorationProvider } from './slurmJobProvider';
import { HistoryJobItem, JobHistoryProvider } from './jobHistoryProvider';
import { PartitionUsageProvider } from './partitionUsageProvider';
import { CpuPartitionUsageProvider } from './cpuPartitionUsageProvider';
import { ClusterOverviewProvider } from './clusterOverviewProvider';
import { LeaderboardProvider } from './leaderboardProvider';
import {
    DEFAULT_LEADERBOARD_ENTRY_COUNT,
    MAX_LEADERBOARD_ENTRY_COUNT,
    MIN_LEADERBOARD_ENTRY_COUNT,
    normalizeLeaderboardEntryCount,
} from './leaderboardRanking';
import { SlurmHoverProvider, SlurmDecorationProvider } from './slurmHoverProvider';
import { SlurmScriptCompletionProvider, SLURM_SCRIPT_COMPLETION_TRIGGER_CHARACTERS } from './slurmScriptCompletionProvider';
import { SlurmScriptDiagnostics } from './slurmScriptDiagnostics';
import { PartitionDataStore } from './partitionDataStore';
import { hasUnresolvedSlurmPathPlaceholders, normalizeOpenableFilePath, SlurmService, SlurmJob, getStateDescription, extractBaseJobId } from './slurmService';
import { JobPathCache } from './jobPathCache';
import { AutoRefreshScheduler } from './autoRefreshScheduler';
import { SubmitScriptCache } from './submitScriptCache';
import {
    ensureSshConfigFile,
    formatSshHostTarget,
    getDefaultSshConfigPath,
    hasSshConfigFile,
    isSshConfigPath,
    readSshConfigHosts,
    SshConfigHost,
} from './sshConfigHosts';
import { ClusterConnection, ClusterConnectionState } from './clusterConnection';
import { CLUSTER_FILE_SCHEME, clusterFileUri, ClusterFileSystemProvider } from './clusterFileSystem';
import { resolveRemoteClusterPath } from './clusterLogs';
import { RemoteFileError } from './sshConnection';
import { SshHostsProvider } from './sshHostsProvider';
import { describeStrandedJobs, readCancelTarget } from './jobDependencies';
import { countJobs, countJobsBestEffort } from './jobCount';

import * as fs from 'fs';
import * as path from 'path';

// Auto-refresh only runs while the window is focused, so a backgrounded window
// never queues up tree refreshes that all land at once when the user comes back.
const autoRefreshScheduler = new AutoRefreshScheduler();
// Background refresh of the partition data shared by GPU Partition Usage and partition autocomplete
const partitionRefreshScheduler = new AutoRefreshScheduler();
const DEFAULT_PARTITION_REFRESH_MINUTES = 5;
let statusBarItem: vscode.StatusBarItem;
let activeClusterConnection: ClusterConnection | undefined;
let clusterFileSystem: ClusterFileSystemProvider | undefined;
/** Caches that write to globalState in deferred batches; deactivate() flushes them */
let deferredCaches: { flush(): Promise<void> }[] = [];

/**
 * Get autorefresh configuration
 */
function getAutoRefreshConfig(): { enabled: boolean; interval: number } {
    const config = vscode.workspace.getConfiguration('slurmClusterManager');
    return {
        enabled: config.get<boolean>('autoRefreshEnabled', false),
        interval: config.get<number>('autoRefreshInterval', 30),
    };
}

/**
 * Check whether local mock data should be used instead of Slurm commands
 */
function isMockModeEnabled(): boolean {
    const config = vscode.workspace.getConfiguration('slurmClusterManager');
    return config.get<boolean>('mockMode', false);
}

/**
 * Update status bar with autorefresh state
 */
function updateStatusBar(enabled: boolean, interval: number): void {
    if (enabled) {
        statusBarItem.text = `$(sync~spin) SLURM: ${interval}s`;
        statusBarItem.tooltip = `Auto-refresh enabled (every ${interval}s). Click to disable.`;
        statusBarItem.command = 'slurmJobs.toggleAutoRefresh';
        statusBarItem.show();
    } else {
        statusBarItem.text = `$(sync) SLURM: Off`;
        statusBarItem.tooltip = 'Auto-refresh disabled. Click to enable.';
        statusBarItem.command = 'slurmJobs.toggleAutoRefresh';
        statusBarItem.show();
    }
}

/**
 * Start or restart the autorefresh timer
 */
function startAutoRefresh(
    slurmJobProvider: SlurmJobProvider,
    jobHistoryProvider: JobHistoryProvider,
    checkedJobIds?: Set<string>
): void {
    // Clear existing timer
    stopAutoRefresh();

    const { enabled, interval } = getAutoRefreshConfig();

    if (enabled && interval >= 5) {
        autoRefreshScheduler.start(interval * 1000, () => {
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
            // Update context key after refresh (provider prunes stale checked IDs)
            if (checkedJobIds) {
                vscode.commands.executeCommand('setContext', 'slurmJobs.hasCheckedJobs', checkedJobIds.size > 0);
            }
        });

        console.log(`Auto-refresh started: every ${interval} seconds`);
    }

    updateStatusBar(enabled, interval);
}

/**
 * Stop the autorefresh timer
 */
function stopAutoRefresh(): void {
    autoRefreshScheduler.stop();
}

interface RefreshIntervalPickerOptions {
    title: string;
    /** Current interval, or 0 when auto-refresh is off */
    current: number;
    /** Interval kept while auto-refresh is off, pre-filled in Custom... */
    saved?: number;
    defaultValue: number;
    presets: number[];
    min: number;
    max: number;
    /** 'seconds' or 'minutes', for the custom input prompt */
    unitName: string;
    /** Renders an interval in the picker's unit, e.g. "30s" or "5 min" */
    format: (value: number) => string;
}

/**
 * Shared interval picker behind the toolbar watch icons, so every view offers
 * the same presets, Off, and Custom... choices. Resolves to the chosen
 * interval, 0 for Off, or undefined when dismissed.
 */
async function pickRefreshInterval(options: RefreshIntervalPickerOptions): Promise<number | undefined> {
    const selected = await vscode.window.showQuickPick(
        [
            ...options.presets.map(value => ({
                label: `Every ${options.format(value)}`,
                description: value === options.defaultValue ? 'default' : undefined,
                value: value as number | undefined,
            })),
            { label: 'Off', description: 'Only refresh manually', value: 0 },
            {
                label: 'Custom...',
                description: `Enter an interval from ${options.min} to ${options.max} ${options.unitName}`,
                value: undefined,
            },
        ],
        {
            placeHolder: options.current > 0 ? `Current: every ${options.format(options.current)}` : 'Current: off',
            title: options.title,
        }
    );

    if (!selected) {
        return undefined;
    }

    if (selected.value !== undefined) {
        return selected.value;
    }

    const input = await vscode.window.showInputBox({
        prompt: `Enter refresh interval in ${options.unitName} (${options.min}-${options.max})`,
        placeHolder: `e.g., ${options.defaultValue}`,
        value: String(options.current || options.saved || options.defaultValue),
        validateInput: (value) => {
            const num = Number(value);
            if (!Number.isInteger(num) || num < options.min || num > options.max) {
                return `Please enter a whole number between ${options.min} and ${options.max}`;
            }
            return null;
        },
    });

    return input === undefined ? undefined : Number(input);
}

function formatSeconds(seconds: number): string {
    return seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds}s`;
}

interface OpenFileOptions {
    viewColumn?: vscode.ViewColumn;
    preserveFocus?: boolean;
    /** Open from this machine even when connected to a cluster, as submit scripts are. */
    onThisMachine?: boolean;
}

/**
 * Extension activation
 * Called when the extension is activated (e.g., when the SLURM view is opened)
 */
/**
 * Open a job log file in an editor, returning false when it could not be shown.
 */
async function openLogFile(
    filePath: string,
    options?: OpenFileOptions,
): Promise<boolean> {
    // Connected to a cluster, the job's files are there, not on this machine
    const connection = activeClusterConnection;
    const state = connection?.getState();
    if (connection && clusterFileSystem && state?.kind === 'connected' && !isMockModeEnabled() && !options?.onThisMachine) {
        return openClusterLogFile(connection, clusterFileSystem, state.host.alias, filePath, options);
    }

    const normalizedFilePath = normalizeOpenableFilePath(
        filePath,
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    );

    if (!normalizedFilePath) {
        vscode.window.showWarningMessage('File path not available');
        return false;
    }

    if (hasUnresolvedSlurmPathPlaceholders(normalizedFilePath) || normalizedFilePath.includes('PENDING_NODE')) {
        vscode.window.showWarningMessage(
            `Output path is not fully resolved yet: ${normalizedFilePath}. Refresh after the job starts or finishes.`
        );
        return false;
    }

    try {
        // On NFS a login node may still think a log a compute node just created is
        // missing; reading its folder makes it look again
        if (!fs.existsSync(normalizedFilePath)) {
            try {
                fs.readdirSync(path.dirname(normalizedFilePath));
            } catch {
                // No folder either: the existence check below reports it
            }
        }
        if (!fs.existsSync(normalizedFilePath)) {
            // For pending jobs, the file might not exist yet
            vscode.window.showWarningMessage(`File not found: ${normalizedFilePath}. The file may not exist yet if the job hasn't started.`);
            return false;
        }

        const stat = fs.statSync(normalizedFilePath);
        if (stat.isDirectory()) {
            vscode.window.showWarningMessage(`Output path is a directory, not a file: ${normalizedFilePath}`);
            return false;
        }

        const uri = vscode.Uri.file(normalizedFilePath);
        const doc = await vscode.workspace.openTextDocument(uri);
        const config = vscode.workspace.getConfiguration('slurmClusterManager');
        const preview = config.get<boolean>('openLogFileInPreview', true);
        await vscode.window.showTextDocument(doc, {
            preview,
            viewColumn: options?.viewColumn,
            preserveFocus: options?.preserveFocus,
        });
        return true;
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`Failed to open file: ${normalizedFilePath}\n${errorMessage}`);
        console.error('Error opening file:', error);
        return false;
    }
}

/**
 * Opens a job's file on the connected cluster, read-only, over the SSH
 * connection. Checks it first so that a missing log (a job that has not
 * started) or a folder gets the same message as on this machine.
 */
async function openClusterLogFile(
    connection: ClusterConnection,
    fileSystem: ClusterFileSystemProvider,
    alias: string,
    filePath: string,
    options?: { viewColumn?: vscode.ViewColumn; preserveFocus?: boolean },
): Promise<boolean> {
    const account = connection.getAccount();
    const normalizedPath = normalizeOpenableFilePath(filePath, undefined, account);
    if (!normalizedPath) {
        vscode.window.showWarningMessage('File path not available');
        return false;
    }
    if (hasUnresolvedSlurmPathPlaceholders(normalizedPath) || normalizedPath.includes('PENDING_NODE')) {
        vscode.window.showWarningMessage(
            `Output path is not fully resolved yet: ${normalizedPath}. Refresh after the job starts or finishes.`
        );
        return false;
    }
    const remotePath = resolveRemoteClusterPath(normalizedPath, account.homeDir);
    if (!remotePath) {
        vscode.window.showWarningMessage(
            `Output path is relative and cannot be opened on ${alias}: ${normalizedPath}`
        );
        return false;
    }

    try {
        const uri = clusterFileUri(alias, remotePath);
        const stat = await fileSystem.preflightStat(uri);
        if (stat.type === 'directory') {
            vscode.window.showWarningMessage(`Output path is a directory, not a file: ${remotePath}`);
            return false;
        }

        // Only fire refresh if a tab already displays this URI; a new open reads via stat/readFile
        if (fileSystem.isOpen(uri)) {
            fileSystem.refresh(uri);
        }
        const doc = await vscode.workspace.openTextDocument(uri);
        const preview = vscode.workspace.getConfiguration('slurmClusterManager').get<boolean>('openLogFileInPreview', true);
        await vscode.window.showTextDocument(doc, {
            preview,
            viewColumn: options?.viewColumn,
            preserveFocus: options?.preserveFocus,
        });
        return true;
    } catch (error) {
        if (error instanceof RemoteFileError && error.reason === 'missing') {
            vscode.window.showWarningMessage(`File not found on ${alias}: ${remotePath}. The file may not exist yet if the job hasn't started.`);
            return false;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`Failed to open ${remotePath} on ${alias}\n${errorMessage}`);
        return false;
    }
}

export function activate(context: vscode.ExtensionContext) {
    console.log('SLURM Cluster Manager is now active');

    // Create the job path cache (persistent storage)
    const jobPathCache = new JobPathCache(context);

    // Create the submit script cache (persistent storage)
    const submitScriptCache = new SubmitScriptCache(context);
    deferredCaches = [jobPathCache, submitScriptCache];



    // Where Slurm commands run: this machine, or a cluster signed in to over SSH
    const clusterConnection = new ClusterConnection(context.workspaceState);
    activeClusterConnection = clusterConnection;
    context.subscriptions.push(clusterConnection);

    // Job logs on the cluster open read-only through this, over the same connection
    clusterFileSystem = new ClusterFileSystemProvider(clusterConnection);
    context.subscriptions.push(
        clusterFileSystem,
        vscode.workspace.registerFileSystemProvider(CLUSTER_FILE_SCHEME, clusterFileSystem, {
            isCaseSensitive: true,
            isReadonly: true,
        }),
        clusterFileSystem.watchOpenLogs(),
    );

    // Create shared SlurmService with caches
    const slurmService = new SlurmService(
        jobPathCache,
        submitScriptCache,
        clusterConnection.run,
        isMockModeEnabled,
        () => clusterConnection.getAccount(),
    );

    // The job views show only once the probe finds Slurm. Until it answers, the
    // status view says it is checking, which keeps the sidebar's icon in place (VS
    // Code hides a container with no visible views) without showing views that may
    // turn out to have nothing to show. If Slurm is missing, the same view says so
    // and lists the SSH config's hosts to connect to instead. The checking and
    // no-hosts messages are welcome content, which shows while the list is empty.
    const sshHostsProvider = new SshHostsProvider();
    const slurmStatusView = vscode.window.createTreeView<vscode.TreeItem>('slurmStatus', {
        treeDataProvider: sshHostsProvider,
    });
    context.subscriptions.push(sshHostsProvider, slurmStatusView);
    let slurmUnavailable = false;
    let loadedSshConfigFiles = new Set<string>();
    // `refreshViews` re-renders the job views for wherever commands now run. It
    // runs while they are hidden: before they show when Slurm is found, after
    // they hide when it is not, so none re-renders on screen against the wrong
    // place (e.g. a disconnected cluster's views filling with error rows).
    const updateSlurmAvailabilityContext = async (refreshViews?: () => void) => {
        const connection = clusterConnection.getState();
        if (connection.kind === 'connecting') {
            // The host list stays up, with its progress bar, while signing in
            slurmStatusView.message = `Connecting to ${connection.host.alias}…`;
            return;
        }

        const available = await slurmService.isAvailable();
        // The connection changed while the probe ran; the newer update owns the view
        if (clusterConnection.getState() !== connection) {
            return;
        }
        // Staying signed in to a host without Slurm would leave nothing to show.
        // A probe that failed because the connection went is a lost connection
        // instead, which confirmConnected() reports by ending it.
        if (!available && connection.kind === 'connected') {
            if (await clusterConnection.confirmConnected() && clusterConnection.getState() === connection) {
                void clusterConnection.disconnect(`Slurm was not found on ${connection.host.alias}.`);
            }
            return;
        }

        // The hosts go in before the status flips, so the no-hosts message never flashes
        slurmUnavailable = !available;
        const hosts = available ? [] : readSshConfigHosts();
        loadedSshConfigFiles = new Set(hosts.map((host) => host.configFile));
        sshHostsProvider.setHosts(hosts);
        if (!available) {
            await vscode.commands.executeCommand(
                'setContext',
                'slurmClusterManager.hasSshConfig',
                hasSshConfigFile(),
            );
        }
        const notice = connection.kind === 'local' ? connection.notice : undefined;
        slurmStatusView.message = hosts.length > 0
            ? `${notice ?? 'No Slurm on this machine.'} Connect to a cluster:`
            : notice;
        if (!available) {
            slurmStatusView.title = 'Slurm Not Available';
        }
        const setStatus = async () => {
            const canSubmit = isMockModeEnabled() || (available && clusterConnection.hasSharedFileSystem());
            await Promise.all([
                vscode.commands.executeCommand(
                    'setContext',
                    'slurmClusterManager.slurmStatus',
                    available ? 'available' : 'unavailable',
                ),
                vscode.commands.executeCommand('setContext', 'slurmClusterManager.canSubmit', canSubmit),
            ]);
        };
        if (available) {
            // Clicking a host focused the host list, which is about to go; without
            // this nothing would have focus, so the editor would show no cursor
            const returnFocus = connection.kind === 'connected' && slurmStatusView.visible;
            refreshViews?.();
            await setStatus();
            if (returnFocus) {
                await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
            }
        } else {
            await setStatus();
            refreshViews?.();
        }
    };
    // A workspace connected to a cluster when its window last closed or reloaded
    // reconnects, and the views wait for that rather than list the hosts meanwhile.
    // Not in mock mode, which shows no cluster's data.
    const rememberedAlias = isMockModeEnabled() ? undefined : clusterConnection.getRememberedHost();
    const rememberedHost = rememberedAlias ? readSshConfigHosts().find((host) => host.alias === rememberedAlias) : undefined;
    if (!rememberedHost) {
        void updateSlurmAvailabilityContext();
    }
    // Re-reads the SSH config, for hosts added since the view filled in
    context.subscriptions.push(vscode.commands.registerCommand('slurmStatus.refresh', () => {
        clusterConnection.clearNotice();
        void updateSlurmAvailabilityContext();
    }));

    // Opens the host's declaring config file, or ~/.ssh/config (creating it if missing)
    context.subscriptions.push(vscode.commands.registerCommand('slurmStatus.openSshConfig', async (target?: SshConfigHost | { host?: SshConfigHost }) => {
        const host = target && 'alias' in target ? target : target?.host;
        const requestedPath = host?.configFile && hasSshConfigFile(host.configFile)
            ? host.configFile
            : getDefaultSshConfigPath();

        let result: { path: string; created: boolean };
        try {
            result = ensureSshConfigFile(requestedPath);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            void vscode.window.showErrorMessage(`Could not open SSH config: ${message}`);
            return;
        }

        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(result.path));
        const editor = await vscode.window.showTextDocument(document, { preview: false });

        if (result.created) {
            const end = document.lineAt(document.lineCount - 1).range.end;
            editor.selection = new vscode.Selection(end, end);
            editor.revealRange(new vscode.Range(end, end));
            if (slurmUnavailable && clusterConnection.getState().kind === 'local') {
                void updateSlurmAvailabilityContext();
            }
            void vscode.window.showInformationMessage('Created ~/.ssh/config. Add a Host entry and save to connect.');
        }
    }));

    // Refresh the host list automatically when the user saves their SSH config
    context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((document) => {
        if (
            document.uri.scheme === 'file'
            && slurmUnavailable
            && clusterConnection.getState().kind === 'local'
            && isSshConfigPath(document.uri.fsPath, loadedSshConfigFiles)
        ) {
            void updateSlurmAvailabilityContext();
        }
    }));

    // Rows pass their host when clicked; the inline Connect button passes the row
    context.subscriptions.push(vscode.commands.registerCommand('slurmStatus.connect', (target?: SshConfigHost | { host?: SshConfigHost }) => {
        const host = target && 'alias' in target ? target : target?.host;
        if (host) {
            void vscode.window.withProgress(
                { location: { viewId: 'slurmStatus' } },
                () => clusterConnection.connect(host),
            );
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('slurmCluster.disconnect', async () => {
        const connection = clusterConnection.getState();
        if (connection.kind === 'connecting') {
            // Cancelling a sign-in loses nothing, so it needs no confirmation
            await clusterConnection.disconnect();
            return;
        }
        if (connection.kind !== 'connected') {
            return;
        }
        const choice = await vscode.window.showQuickPick(
            [{
                label: `$(debug-disconnect) Disconnect from ${connection.host.alias}`,
                detail: 'Signs out of the host, also for other VS Code windows using this connection.',
            }],
            { placeHolder: `Slurm commands run on ${connection.host.alias} over SSH` },
        );
        if (choice) {
            await clusterConnection.disconnect();
        }
    }));

    // Says which cluster the sidebar shows, and disconnects from it when clicked
    const clusterStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101);
    context.subscriptions.push(clusterStatusBarItem);
    const updateClusterStatusBar = (connection: ClusterConnectionState) => {
        void vscode.commands.executeCommand('setContext', 'slurmClusterManager.connection', connection.kind);
        // Mock data comes from nowhere, so naming a cluster would mislead
        if (connection.kind === 'local' || isMockModeEnabled()) {
            clusterStatusBarItem.hide();
            return;
        }
        const target = formatSshHostTarget(connection.host);
        if (connection.kind === 'connecting') {
            clusterStatusBarItem.text = `$(sync~spin) ${connection.host.alias}`;
            clusterStatusBarItem.tooltip = `Connecting to ${target}… Click to cancel.`;
            clusterStatusBarItem.command = 'slurmCluster.disconnect';
        } else {
            clusterStatusBarItem.text = `$(remote) ${connection.host.alias}`;
            clusterStatusBarItem.tooltip = connection.sharedFileSystem
                ? `Slurm commands run on ${target} over SSH. Click to disconnect.`
                : `Slurm commands run on ${target} over SSH (no shared file system — files open read-only, script submission disabled). Click to disconnect.`;
            clusterStatusBarItem.command = 'slurmCluster.disconnect';
        }
        clusterStatusBarItem.show();
    };

    // Track checked (selected) jobs for batch cancellation
    const checkedJobIds = new Set<string>();

    // Create the job provider with shared service and caches
    const slurmJobProvider = new SlurmJobProvider(slurmService, submitScriptCache, checkedJobIds);

    // Create the history provider with shared service
    const jobHistoryProvider = new JobHistoryProvider(slurmService, submitScriptCache);

    // Partition data shared by GPU Partition Usage and partition autocomplete,
    // refreshed in the background and by the view's refresh button
    const partitionDataStore = new PartitionDataStore(slurmService);
    const getPartitionRefreshMinutes = () => vscode.workspace
        .getConfiguration('slurmClusterManager')
        .get<number>('partitionRefreshInterval', DEFAULT_PARTITION_REFRESH_MINUTES);
    const partitionUsageProvider = new PartitionUsageProvider(slurmService, partitionDataStore);
    const cpuPartitionUsageProvider = new CpuPartitionUsageProvider(slurmService, partitionDataStore);

    // Every refresh shows a progress bar on GPU Partition Usage, whoever started it,
    // and disables its refresh button until done (package.json `enablement`)
    let partitionRefreshes = 0;
    const refreshPartitionData = () => vscode.window.withProgress(
        { location: { viewId: 'slurmPartitionUsage' } },
        async () => {
            if (partitionRefreshes++ === 0) {
                void vscode.commands.executeCommand('setContext', 'slurmPartitionUsage.refreshing', true);
            }
            try {
                return await partitionDataStore.refresh();
            } finally {
                if (--partitionRefreshes === 0) {
                    void vscode.commands.executeCommand('setContext', 'slurmPartitionUsage.refreshing', false);
                }
            }
        },
    );
    // (Re)starts the schedule, so the next automatic refresh is a full interval away
    const schedulePartitionRefresh = () => partitionRefreshScheduler.start(
        getPartitionRefreshMinutes() * 60 * 1000,
        () => void refreshPartitionData(),
    );
    void refreshPartitionData();
    schedulePartitionRefresh();

    // Create the cluster overview provider (no auto-refresh, manual only)
    const clusterOverviewProvider = new ClusterOverviewProvider(slurmService);

    // Create status bar item
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    context.subscriptions.push(statusBarItem);

    // Register the Jobs TreeView
    const treeView = vscode.window.createTreeView('slurmJobs', {
        treeDataProvider: slurmJobProvider,
        showCollapseAll: true,
        manageCheckboxStateManually: true,
    });
    slurmJobProvider.view = treeView;
    context.subscriptions.push(vscode.window.registerFileDecorationProvider(neverRunsDecorationProvider));

    treeView.onDidChangeCheckboxState((e) => {
        for (const [item, state] of e.items) {
            if (item instanceof SlurmJobItem) {
                if (state === vscode.TreeItemCheckboxState.Checked) {
                    checkedJobIds.add(item.job.jobId);
                } else {
                    checkedJobIds.delete(item.job.jobId);
                }
            }
        }
        vscode.commands.executeCommand('setContext', 'slurmJobs.hasCheckedJobs', checkedJobIds.size > 0);
    });

    // Register the History TreeView
    const historyTreeView = vscode.window.createTreeView('slurmHistory', {
        treeDataProvider: jobHistoryProvider,
        showCollapseAll: true,
    });
    jobHistoryProvider.view = historyTreeView;

    // Register the Partition Usage TreeView
    const partitionUsageTreeView = vscode.window.createTreeView('slurmPartitionUsage', {
        treeDataProvider: partitionUsageProvider,
        showCollapseAll: false,
    });
    partitionUsageProvider.view = partitionUsageTreeView;

    // Register the CPU Partition Usage TreeView
    const cpuPartitionUsageTreeView = vscode.window.createTreeView('slurmCpuPartitionUsage', {
        treeDataProvider: cpuPartitionUsageProvider,
        showCollapseAll: false,
    });
    cpuPartitionUsageProvider.view = cpuPartitionUsageTreeView;

    // Register the Cluster Overview TreeView
    const clusterOverviewTreeView = vscode.window.createTreeView('slurmClusterOverview', {
        treeDataProvider: clusterOverviewProvider,
        showCollapseAll: false,
    });
    clusterOverviewProvider.view = clusterOverviewTreeView;

    // Create the leaderboard provider (no auto-refresh, manual only)
    const leaderboardProvider = new LeaderboardProvider(slurmService);

    // Register the Leaderboard TreeView
    const leaderboardTreeView = vscode.window.createTreeView('slurmLeaderboard', {
        treeDataProvider: leaderboardProvider,
        showCollapseAll: false,
    });
    leaderboardProvider.view = leaderboardTreeView;


    // Detect SLURM scripts and set context key for editor title button
    function updateSlurmScriptContext(editor?: vscode.TextEditor) {
        if (!editor || editor.document.uri.scheme !== 'file') {
            vscode.commands.executeCommand('setContext', 'slurmJobs.isSlurmScript', false);
            return;
        }
        const text = editor.document.getText(
            new vscode.Range(0, 0, Math.min(editor.document.lineCount, 50), 0)
        );
        const isSlurmScript = text.includes('#SBATCH');
        vscode.commands.executeCommand('setContext', 'slurmJobs.isSlurmScript', isSlurmScript);
    }

    // Check on activation and editor changes
    updateSlurmScriptContext(vscode.window.activeTextEditor);
    const editorChangeListener = vscode.window.onDidChangeActiveTextEditor(updateSlurmScriptContext);
    const docChangeListener = vscode.workspace.onDidChangeTextDocument((e) => {
        if (vscode.window.activeTextEditor?.document === e.document) {
            updateSlurmScriptContext(vscode.window.activeTextEditor);
        }
    });

    const slurmScriptSelector: vscode.DocumentSelector = [
        { scheme: 'file', language: 'shellscript' },
        { scheme: 'file', language: 'plaintext' },
        { scheme: 'file', pattern: '**/*.{slurm,sbatch}' },
    ];

    // Register hover provider for partition stats on hover
    const hoverProvider = vscode.languages.registerHoverProvider(
        slurmScriptSelector,
        new SlurmHoverProvider(slurmService, partitionDataStore)
    );

    // Suggest partitions and GPU types wherever a script names them
    const slurmScriptCompletionRegistration = vscode.languages.registerCompletionItemProvider(
        slurmScriptSelector,
        new SlurmScriptCompletionProvider(slurmService, partitionDataStore),
        ...SLURM_SCRIPT_COMPLETION_TRIGGER_CHARACTERS,
    );

    // Underline GPU types the script's partitions don't have
    const slurmScriptDiagnostics = new SlurmScriptDiagnostics(partitionDataStore, slurmScriptSelector);

    // Underline decorations for hoverable partition names
    const decorationProvider = new SlurmDecorationProvider();
    decorationProvider.updateDecorations(vscode.window.activeTextEditor);
    const decorEditorListener = vscode.window.onDidChangeActiveTextEditor((editor) => {
        decorationProvider.updateDecorations(editor);
    });
    const decorDocListener = vscode.workspace.onDidChangeTextDocument((e) => {
        if (vscode.window.activeTextEditor?.document === e.document) {
            decorationProvider.updateDecorations(vscode.window.activeTextEditor);
        }
    });

    // Suspend auto-refresh while the window is in the background and resume on focus
    autoRefreshScheduler.setFocused(vscode.window.state.focused);
    partitionRefreshScheduler.setFocused(vscode.window.state.focused);
    const windowStateListener = vscode.window.onDidChangeWindowState((state) => {
        autoRefreshScheduler.setFocused(state.focused);
        partitionRefreshScheduler.setFocused(state.focused);
    });

    // Register the refresh command
    const refreshCommand = vscode.commands.registerCommand('slurmJobs.refresh', () => {
        // Auto-refresh reuses the shared fair share cache; a manual refresh
        // re-queries sshare, as the Hall of Shame's refresh does
        slurmService.invalidateFairShareCache();
        slurmJobProvider.refresh();
        // Update context key after refresh (provider prunes stale checked IDs)
        // Use setTimeout to let the tree data provider finish its async work
        setTimeout(() => {
            vscode.commands.executeCommand('setContext', 'slurmJobs.hasCheckedJobs', checkedJobIds.size > 0);
        }, 500);
    });

    // Register the refresh history command
    const refreshHistoryCommand = vscode.commands.registerCommand('slurmHistory.refresh', () => {
        jobHistoryProvider.refresh();
    });

    // Register the refresh partition usage command
    const refreshPartitionUsageCommand = vscode.commands.registerCommand('slurmPartitionUsage.refresh', () => {
        schedulePartitionRefresh();
        void refreshPartitionData();
        partitionUsageProvider.refresh();
        cpuPartitionUsageProvider.refresh();
    });

    // Register the refresh cluster overview command
    const refreshClusterOverviewCommand = vscode.commands.registerCommand('slurmClusterOverview.refresh', () => {
        clusterOverviewProvider.refresh();
    });

    // Register the refresh leaderboard command
    const refreshLeaderboardCommand = vscode.commands.registerCommand('slurmLeaderboard.refresh', () => {
        leaderboardProvider.refresh();
    });

    const setLeaderboardTopUserCountCommand = vscode.commands.registerCommand('slurmLeaderboard.setTopUserCount', async () => {
        const config = vscode.workspace.getConfiguration('slurmClusterManager');
        const currentCount = normalizeLeaderboardEntryCount(
            config.get<number>('leaderboardTopUserCount', DEFAULT_LEADERBOARD_ENTRY_COUNT)
        );

        const input = await vscode.window.showInputBox({
            prompt: `Enter how many top GPU users to show (${MIN_LEADERBOARD_ENTRY_COUNT}-${MAX_LEADERBOARD_ENTRY_COUNT})`,
            placeHolder: 'e.g., 10',
            value: String(currentCount),
            validateInput: (value) => {
                const num = Number(value);
                if (!Number.isInteger(num) ||
                    num < MIN_LEADERBOARD_ENTRY_COUNT ||
                    num > MAX_LEADERBOARD_ENTRY_COUNT) {
                    return `Please enter a whole number between ${MIN_LEADERBOARD_ENTRY_COUNT} and ${MAX_LEADERBOARD_ENTRY_COUNT}`;
                }
                return null;
            },
        });

        if (input !== undefined) {
            const newCount = normalizeLeaderboardEntryCount(Number(input));
            await config.update('leaderboardTopUserCount', newCount, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(
                `Hall of Shame will show the top ${newCount} GPU user${newCount === 1 ? '' : 's'}`
            );
        }
    });

    // Register command to open output files
    const openFileCommand = vscode.commands.registerCommand(
        'slurmJobs.openFile',
        async (filePath: string, options?: OpenFileOptions) => {
            await openLogFile(filePath, options);
        },
    );

    // A job's log paths: Job History looks them up on first use, and keeps
    // 'N/A' for a path it could not find
    const getLogPaths = async (item: any): Promise<{ stdoutPath?: string; stderrPath?: string }> => {
        if (item instanceof HistoryJobItem) {
            try {
                // On a cluster over SSH this runs scontrol, which can take a moment
                await vscode.window.withProgress(
                    { location: { viewId: 'slurmHistory' } },
                    () => jobHistoryProvider.resolveLogPaths(item.job),
                );
            } catch (error) {
                console.error(`Error looking up log paths for job ${item.job.jobId}:`, error);
            }
        }
        const usable = (p: unknown) => (typeof p === 'string' && p && p !== 'N/A' ? p : undefined);
        return { stdoutPath: usable(item?.job?.stdoutPath), stderrPath: usable(item?.job?.stderrPath) };
    };

    // Register command to open stdout file
    const openStdoutCommand = vscode.commands.registerCommand('slurmJobs.openStdout', async (item: any) => {
        const { stdoutPath } = await getLogPaths(item);
        if (stdoutPath) {
            await vscode.commands.executeCommand('slurmJobs.openFile', stdoutPath);
        } else {
            vscode.window.showWarningMessage(`No stdout path is known for job ${item?.job?.jobId ?? ''}`.trim());
        }
    });

    // Register command to open stderr file
    const openStderrCommand = vscode.commands.registerCommand('slurmJobs.openStderr', async (item: any) => {
        const { stderrPath } = await getLogPaths(item);
        if (stderrPath) {
            await vscode.commands.executeCommand('slurmJobs.openFile', stderrPath);
        } else {
            vscode.window.showWarningMessage(`No stderr path is known for job ${item?.job?.jobId ?? ''}`.trim());
        }
    });

    // Register command to open stdout and stderr side by side
    const openLogsSideBySideCommand = vscode.commands.registerCommand('slurmJobs.openLogsSideBySide', async (item: any) => {
        const { stdoutPath, stderrPath } = await getLogPaths(item);

        if (!stdoutPath && !stderrPath) {
            vscode.window.showWarningMessage('No stdout or stderr path available for this job');
            return;
        }

        // Slurm jobs can be configured to merge both streams into one file; opening
        // that single path twice would just show the same editor in one column.
        if (stdoutPath && stderrPath && stdoutPath === stderrPath) {
            await openLogFile(stdoutPath);
            return;
        }

        // Anchor the first file in the active column so the second one splits off it,
        // rather than stacking both into whichever group happened to be focused.
        const stdoutOpened = stdoutPath ? await openLogFile(stdoutPath, { viewColumn: vscode.ViewColumn.Active }) : false;
        if (stderrPath) {
            await openLogFile(stderrPath, {
                viewColumn: stdoutOpened ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
            });
        }
    });

    // Register search command
    const searchCommand = vscode.commands.registerCommand('slurmJobs.search', async () => {
        const currentFilter = slurmJobProvider.getSearchFilter();
        const searchTerm = await vscode.window.showInputBox({
            prompt: 'Search jobs by name or Job ID',
            placeHolder: 'Enter search term...',
            value: currentFilter,
        });

        if (searchTerm !== undefined) {
            if (searchTerm === '') {
                slurmJobProvider.clearSearchFilter();
                vscode.window.showInformationMessage('Search filter cleared');
            } else {
                slurmJobProvider.setSearchFilter(searchTerm);
                vscode.window.showInformationMessage(`Filtering jobs: "${searchTerm}"`);
            }
        }
    });

    // Register clear search command
    const clearSearchCommand = vscode.commands.registerCommand('slurmJobs.clearSearch', () => {
        slurmJobProvider.clearSearchFilter();
        vscode.window.showInformationMessage('Search filter cleared');
    });

    // Register history search command
    const searchHistoryCommand = vscode.commands.registerCommand('slurmHistory.search', async () => {
        const currentFilter = jobHistoryProvider.getSearchFilter();
        const searchTerm = await vscode.window.showInputBox({
            prompt: 'Search Job History by name, Job ID or state (failed, timeout, ...)',
            placeHolder: 'Enter search term...',
            value: currentFilter,
        });

        if (searchTerm !== undefined) {
            if (searchTerm === '') {
                jobHistoryProvider.clearSearchFilter();
                vscode.window.showInformationMessage('Job History search filter cleared');
            } else {
                jobHistoryProvider.setSearchFilter(searchTerm);
                vscode.window.showInformationMessage(`Filtering Job History: "${searchTerm}"`);
            }
        }
    });

    // Register clear history search command
    const clearSearchHistoryCommand = vscode.commands.registerCommand('slurmHistory.clearSearch', () => {
        jobHistoryProvider.clearSearchFilter();
        vscode.window.showInformationMessage('Job History search filter cleared');
    });

    // Register history range command
    const setHistoryRangeCommand = vscode.commands.registerCommand('slurmHistory.setRange', async () => {
        const currentDays = jobHistoryProvider.getHistoryDays();
        const selected = await vscode.window.showQuickPick(
            [
                { label: 'Last 1 day', description: 'Show jobs from the last day', days: 1 },
                { label: 'Last 7 days', description: 'Show jobs from the last week', days: 7 },
                { label: 'Last 30 days', description: 'Show jobs from the last month', days: 30 },
                { label: 'Custom...', description: 'Enter a custom range from 1 to 365 days', days: undefined },
            ],
            {
                placeHolder: `Current range: last ${currentDays} day${currentDays === 1 ? '' : 's'}`,
                title: 'Set Job History Range',
            }
        );

        if (!selected) {
            return;
        }

        let newDays = selected.days;
        if (newDays === undefined) {
            const input = await vscode.window.showInputBox({
                prompt: 'Enter Job History range in days (1-365)',
                placeHolder: 'e.g., 14',
                value: String(currentDays),
                validateInput: (value) => {
                    const num = Number(value);
                    if (!Number.isInteger(num) || num < 1 || num > 365) {
                        return 'Please enter a whole number between 1 and 365';
                    }
                    return null;
                },
            });

            if (input === undefined) {
                return;
            }

            newDays = Number(input);
        }

        jobHistoryProvider.setHistoryDays(newDays);
        vscode.window.showInformationMessage(`Job History range set to last ${newDays} day${newDays === 1 ? '' : 's'}`);
    });

    // Register next page command
    const nextPageCommand = vscode.commands.registerCommand('slurmHistory.nextPage', () => {
        jobHistoryProvider.nextPage();
    });

    // Register previous page command
    const previousPageCommand = vscode.commands.registerCommand('slurmHistory.previousPage', () => {
        jobHistoryProvider.previousPage();
    });

    // Register toggle autorefresh command
    const toggleAutoRefreshCommand = vscode.commands.registerCommand('slurmJobs.toggleAutoRefresh', async () => {
        const config = vscode.workspace.getConfiguration('slurmClusterManager');
        const currentEnabled = config.get<boolean>('autoRefreshEnabled', false);
        await config.update('autoRefreshEnabled', !currentEnabled, vscode.ConfigurationTarget.Global);

        const newState = !currentEnabled ? 'enabled' : 'disabled';
        const interval = config.get<number>('autoRefreshInterval', 30);
        vscode.window.showInformationMessage(
            `Auto-refresh ${newState}${!currentEnabled ? ` (every ${interval}s)` : ''}`
        );
    });

    // Register set autorefresh interval command (the watch icon in the Active Jobs toolbar)
    const setAutoRefreshIntervalCommand = vscode.commands.registerCommand('slurmJobs.setAutoRefreshInterval', async () => {
        const { enabled, interval } = getAutoRefreshConfig();
        const seconds = await pickRefreshInterval({
            title: 'Set Auto Refresh Interval',
            current: enabled ? interval : 0,
            saved: interval,
            defaultValue: 30,
            presets: [10, 30, 60, 120, 300],
            min: 5,
            max: 3600,
            unitName: 'seconds',
            format: formatSeconds,
        });

        if (seconds === undefined) {
            return;
        }

        // Picking an interval also turns auto-refresh on; Off keeps the interval for next time
        const config = vscode.workspace.getConfiguration('slurmClusterManager');
        if (seconds > 0) {
            await config.update('autoRefreshInterval', seconds, vscode.ConfigurationTarget.Global);
        }
        await config.update('autoRefreshEnabled', seconds > 0, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage(seconds > 0
            ? `Auto-refresh every ${formatSeconds(seconds)}`
            : 'Auto-refresh turned off');
    });

    const setPartitionRefreshIntervalCommand = vscode.commands.registerCommand('slurmPartitionUsage.setRefreshInterval', async () => {
        const minutes = await pickRefreshInterval({
            title: 'Set Partition Usage Refresh Interval',
            current: getPartitionRefreshMinutes(),
            defaultValue: DEFAULT_PARTITION_REFRESH_MINUTES,
            presets: [1, 2, 5, 10, 15, 30],
            min: 1,
            max: 120,
            unitName: 'minutes',
            format: value => `${value} min`,
        });

        if (minutes === undefined) {
            return;
        }

        const config = vscode.workspace.getConfiguration('slurmClusterManager');
        await config.update('partitionRefreshInterval', minutes, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage(minutes > 0
            ? `GPU Partition Usage refreshes every ${minutes} min`
            : 'GPU Partition Usage auto-refresh turned off');
    });

    // Everything shown came from wherever commands ran before, so it all goes:
    // cached answers, checked jobs, partition data and every view
    function resetClusterData() {
        slurmService.resetClusterSession();
        checkedJobIds.clear();
        vscode.commands.executeCommand('setContext', 'slurmJobs.hasCheckedJobs', false);
        partitionDataStore.clear();
        void updateSlurmAvailabilityContext(() => {
            void refreshPartitionData();
            partitionUsageProvider.refresh();
            cpuPartitionUsageProvider.refresh();
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
            clusterOverviewProvider.refresh();
            leaderboardProvider.refresh();
        });
    }

    context.subscriptions.push(clusterConnection.onDidChange((connection) => {
        updateClusterStatusBar(connection);
        if (connection.kind === 'connecting') {
            void updateSlurmAvailabilityContext();
        } else {
            resetClusterData();
        }
    }));
    if (rememberedHost) {
        void vscode.window.withProgress(
            { location: { viewId: 'slurmStatus' } },
            () => clusterConnection.connect(rememberedHost, { interactive: false }),
        );
    }

    // Listen for configuration changes to update autorefresh
    const configChangeListener = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('slurmClusterManager.autoRefreshEnabled') ||
            e.affectsConfiguration('slurmClusterManager.autoRefreshInterval')) {
            startAutoRefresh(slurmJobProvider, jobHistoryProvider, checkedJobIds);
        }

        if (e.affectsConfiguration('slurmClusterManager.mockMode')) {
            updateClusterStatusBar(clusterConnection.getState());
            resetClusterData();
        }

        if (e.affectsConfiguration('slurmClusterManager.partitionRefreshInterval')) {
            schedulePartitionRefresh();
        }

        if (e.affectsConfiguration('slurmClusterManager.leaderboardTopUserCount')) {
            leaderboardProvider.rerender();
        }

        if (e.affectsConfiguration('slurmClusterManager.showFairShare')) {
            slurmJobProvider.refresh();
            leaderboardProvider.refresh();
        }
    });

    // Register cancel job command (uses the shared slurmService created above)
    const cancelJobCommand = vscode.commands.registerCommand('slurmJobs.cancelJob', async (item: any) => {
        if (!item?.job?.jobId) {
            vscode.window.showWarningMessage('No job selected');
            return;
        }

        const jobId = item.job.jobId;
        const jobName = item.job.name;
        const config = vscode.workspace.getConfiguration('slurmClusterManager');
        const confirmCancel = config.get<boolean>('confirmCancelJob', true);

        // Check if this is a job array (contains underscore)
        const isJobArray = jobId.includes('_');
        const jobState = item.job.state;
        let jobIdToCancel = jobId;

        // Only show array-level cancel options for pending jobs.
        // Running job array tasks are treated as individual jobs since
        // they already have a specific array index assigned.
        if (isJobArray && jobState === 'PD') {
            // Extract base job ID (the part before the underscore)
            const baseJobId = jobId.split('_')[0];

            // Present options to the user
            const cancelOption = await vscode.window.showQuickPick(
                [
                    {
                        label: '$(clock) Cancel only pending jobs',
                        description: `Cancel pending jobs in array ${baseJobId}, keep running ones`,
                        value: 'pending'
                    },
                    {
                        label: '$(edit) Cancel specific job(s)',
                        description: `Cancel specific jobs within array ${baseJobId}`,
                        value: 'specific'
                    },
                    {
                        label: '$(trash) Cancel entire job array',
                        description: `Cancel all jobs in array ${baseJobId}`,
                        value: 'entire'
                    }
                ],
                {
                    placeHolder: 'This is a job array. How would you like to cancel?',
                    title: `Cancel Job Array: ${jobName}`
                }
            );

            if (!cancelOption) {
                return; // User cancelled the selection
            }

            if (cancelOption.value === 'entire') {
                // Cancel the entire job array using the base ID
                jobIdToCancel = baseJobId;
            } else if (cancelOption.value === 'pending') {
                // Cancel only pending jobs in the array
                const dependents = await confirmJobCancel(
                    `Are you sure you want to cancel all PENDING jobs in array "${jobName}" (${baseJobId})? Running jobs will not be affected.`,
                    'Cancel Pending',
                    jobName,
                    slurmJobProvider.getQueueDependencies()?.strandedByCancel({ base: baseJobId, whole: false }) ?? [],
                    confirmCancel,
                );
                if (!dependents) {
                    return;
                }

                const result = await slurmService.cancelJobByState(baseJobId, 'PENDING');

                if (result.success) {
                    await cancelDependentsAndReport(slurmService, result.message, dependents);
                    slurmJobProvider.refresh();
                } else {
                    vscode.window.showErrorMessage(result.message);
                }
                return; // Early return since we handled everything
            } else {
                // Get job array info for upper bound validation
                const arrayInfo = await slurmService.getJobArrayInfo(baseJobId);
                const maxArrayIndex = arrayInfo?.maxIndex;
                const minArrayIndex = arrayInfo?.minIndex ?? 0;

                // Ask for job indices with comprehensive validation
                const rangeInput = await vscode.window.showInputBox({
                    prompt: `Enter indices to cancel. Formats: single (3), range (0-5), step (0-10:2), or list (1,3,5)${maxArrayIndex !== undefined ? ` [Array range: ${minArrayIndex}-${maxArrayIndex}]` : ''}`,
                    placeHolder: '3 or 0-10 or 0-20:2 or 1,3,5,7',
                    validateInput: (value) => {
                        // Check for single index: just a number
                        if (/^\d+$/.test(value)) {
                            const index = parseInt(value, 10);
                            if (!Number.isSafeInteger(index)) {
                                return 'Index is too large';
                            }
                            if (maxArrayIndex !== undefined && (index < minArrayIndex || index > maxArrayIndex)) {
                                return `Index out of range (valid: ${minArrayIndex}-${maxArrayIndex})`;
                            }
                            return null;
                        }

                        // Check for comma-separated indices format: 1,3,5,7
                        const commaPattern = /^(\d+)(,\d+)+$/;
                        if (commaPattern.test(value)) {
                            const indices = value.split(',').map(n => parseInt(n, 10));
                            if (!indices.every(Number.isSafeInteger)) {
                                return 'Index is too large';
                            }

                            // Check for duplicates
                            const uniqueIndices = new Set(indices);
                            if (uniqueIndices.size !== indices.length) {
                                return 'Duplicate indices detected';
                            }

                            // Check upper bound
                            if (maxArrayIndex !== undefined) {
                                const outOfBounds = indices.filter(i => i < minArrayIndex || i > maxArrayIndex);
                                if (outOfBounds.length > 0) {
                                    return `Indices out of range (valid: ${minArrayIndex}-${maxArrayIndex}): ${outOfBounds.join(', ')}`;
                                }
                            }

                            return null;
                        }

                        // Check for range with optional step format: start-end or start-end:step
                        const rangeMatch = value.match(/^(\d+)-(\d+)(?::(\d+))?$/);
                        if (!rangeMatch) {
                            return 'Invalid format. Use: single (3), range (0-5), step (0-10:2), or list (1,3,5)';
                        }

                        const start = parseInt(rangeMatch[1], 10);
                        const end = parseInt(rangeMatch[2], 10);
                        const step = rangeMatch[3] ? parseInt(rangeMatch[3], 10) : 1;
                        if (![start, end, step].every(Number.isSafeInteger)) {
                            return 'Index or step is too large';
                        }

                        // Validate start <= end
                        if (start > end) {
                            return 'Start index must be less than or equal to end index';
                        }

                        // Validate step > 0
                        if (step <= 0) {
                            return 'Step must be a positive number';
                        }

                        // Check upper bound against actual array
                        if (maxArrayIndex !== undefined) {
                            if (start < minArrayIndex) {
                                return `Start index ${start} is below array minimum (${minArrayIndex})`;
                            }
                            if (end > maxArrayIndex) {
                                return `End index ${end} exceeds array maximum (${maxArrayIndex})`;
                            }
                        }

                        return null;
                    }
                });

                if (!rangeInput) {
                    return; // User cancelled the input
                }

                // Check if it's a single index (no brackets needed)
                if (/^\d+$/.test(rangeInput)) {
                    jobIdToCancel = `${baseJobId}_${rangeInput}`;
                } else {
                    jobIdToCancel = `${baseJobId}_[${rangeInput}]`;
                    const jobCount = countJobs([jobIdToCancel]);
                    if (jobCount > 100) {
                        const largeRangeConfirm = await vscode.window.showWarningMessage(
                            `You are about to cancel ${jobCount} jobs. Are you sure?`,
                            { modal: true },
                            'Yes, Cancel All'
                        );
                        if (largeRangeConfirm !== 'Yes, Cancel All') {
                            return;
                        }
                    }
                }
            }
        }

        let confirmMessage: string;
        if (isJobArray && jobIdToCancel === jobId.split('_')[0]) {
            confirmMessage = `Are you sure you want to cancel the ENTIRE job array "${jobName}" (${jobIdToCancel})?`;
        } else if (isJobArray && jobIdToCancel.includes('[')) {
            confirmMessage = `Are you sure you want to cancel jobs "${jobName}" in range ${jobIdToCancel}?`;
        } else {
            confirmMessage = `Are you sure you want to cancel job "${jobName}" (${jobIdToCancel})?`;
        }
        const dependents = await confirmJobCancel(
            confirmMessage,
            'Cancel Job',
            jobName,
            slurmJobProvider.getQueueDependencies()?.strandedByCancel(readCancelTarget(jobIdToCancel)) ?? [],
            confirmCancel,
        );
        if (!dependents) {
            return; // User cancelled the dialog
        }

        // Cancel the job
        const result = await slurmService.cancelJob(jobIdToCancel);

        if (result.success) {
            await cancelDependentsAndReport(slurmService, result.message, dependents);
            // Refresh the job list to reflect the change
            slurmJobProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register cancel all/selected jobs command (unified: cancels selected if any, otherwise all)
    const cancelAllJobsCommand = vscode.commands.registerCommand('slurmJobs.cancelAllJobs', async () => {
        if (checkedJobIds.size > 0) {
            // Cancel only selected jobs
            const selectedJobIds = Array.from(checkedJobIds);
            const jobCount = countJobsBestEffort(selectedJobIds);
            const confirmation = await vscode.window.showWarningMessage(
                `Are you sure you want to cancel ${jobCount} selected job${jobCount > 1 ? 's' : ''}? This action cannot be undone.`,
                { modal: true },
                'Cancel Selected'
            );

            if (confirmation !== 'Cancel Selected') {
                return;
            }

            const results = await Promise.all(
                selectedJobIds.map(jobId => slurmService.cancelJob(jobId))
            );

            const succeeded = countJobsBestEffort(selectedJobIds.filter((_jobId, index) => results[index].success));
            const failed = jobCount - succeeded;

            if (failed === 0) {
                vscode.window.showInformationMessage(`Successfully cancelled ${succeeded} job${succeeded > 1 ? 's' : ''}.`);
            } else {
                vscode.window.showWarningMessage(
                    `Cancelled ${succeeded} job${succeeded > 1 ? 's' : ''}, ${failed} failed. Check the output for details.`
                );
            }

            checkedJobIds.clear();
            vscode.commands.executeCommand('setContext', 'slurmJobs.hasCheckedJobs', false);
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
        } else {
            // Cancel all jobs
            const confirmation = await vscode.window.showWarningMessage(
                'Are you sure you want to cancel ALL your active jobs? This action cannot be undone.',
                { modal: true },
                'Cancel All Jobs'
            );

            if (confirmation !== 'Cancel All Jobs') {
                return;
            }

            const result = await slurmService.cancelAllJobs();

            if (result.success) {
                vscode.window.showInformationMessage(result.message);
                slurmJobProvider.refresh();
                jobHistoryProvider.refresh();
            } else {
                vscode.window.showErrorMessage(result.message);
            }
        }
    });

    // Register cancel all pending jobs command
    const cancelAllPendingJobsCommand = vscode.commands.registerCommand('slurmJobs.cancelAllPendingJobs', async () => {
        const confirmation = await vscode.window.showWarningMessage(
            'Are you sure you want to cancel ALL your pending jobs? Running jobs will be kept.',
            { modal: true },
            'Cancel Pending Jobs'
        );

        if (confirmation !== 'Cancel Pending Jobs') {
            return;
        }

        const result = await slurmService.cancelAllPendingJobs();

        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Cancels the pending jobs the Pending header counts as never running: nothing
    // else clears them, since they would wait in the queue indefinitely
    const cancelNeverRunJobsCommand = vscode.commands.registerCommand('slurmJobs.cancelNeverRunJobs', async (item?: StatusCategoryItem) => {
        if (!item?.dependencies || item.neverRunJobCount === 0) {
            return;
        }

        const count = item.neverRunJobCount;
        const confirmLabel = count === 1 ? 'Cancel Job' : `Cancel ${count} Jobs`;
        const confirmation = await vscode.window.showWarningMessage(
            count === 1
                ? 'Are you sure you want to cancel the pending job that will never run?'
                : `Are you sure you want to cancel the ${count} pending jobs that will never run?`,
            { modal: true },
            confirmLabel
        );

        if (confirmation !== confirmLabel) {
            return;
        }

        const result = await slurmService.cancelPendingJobs(item.dependencies.pendingRowCancelIds(item.neverRunJobs));
        // After a failure too: scancel still cancels the rest when one of the jobs is already gone
        slurmJobProvider.refresh();
        jobHistoryProvider.refresh();

        if (result.success) {
            vscode.window.showInformationMessage(`Cancelled ${count} job${count === 1 ? '' : 's'} that would never run.`);
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register cancel all running jobs command
    const cancelAllRunningJobsCommand = vscode.commands.registerCommand('slurmJobs.cancelAllRunningJobs', async () => {
        const confirmation = await vscode.window.showWarningMessage(
            'Are you sure you want to cancel ALL your running jobs? Pending jobs will be kept.',
            { modal: true },
            'Cancel Running Jobs'
        );

        if (confirmation !== 'Cancel Running Jobs') {
            return;
        }

        const result = await slurmService.cancelAllRunningJobs();

        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    function ensureCanSubmitLocalScript(): boolean {
        if (isMockModeEnabled() || clusterConnection.hasSharedFileSystem()) {
            return true;
        }
        const state = clusterConnection.getState();
        const hostName = state.kind === 'connected' ? state.host.alias : 'the cluster';
        vscode.window.showWarningMessage(
            `Submitting local scripts is unavailable because this computer does not share a file system with ${hostName}.`,
        );
        return false;
    }

    // Register submit job command (submits immediately)
    const submitJobCommand = vscode.commands.registerCommand('slurmJobs.submitJob', async () => {
        if (!ensureCanSubmitLocalScript()) {
            return;
        }
        // Check if workspace is open
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            vscode.window.showWarningMessage('Please open a workspace folder to submit jobs.');
            return;
        }

        // Find all potential SLURM script files in the workspace
        const scriptFiles = await vscode.workspace.findFiles(
            '**/*.{sh,slurm,sbatch}',
            '**/node_modules/**'
        );

        if (scriptFiles.length === 0) {
            vscode.window.showWarningMessage('No script files (.sh, .slurm, .sbatch) found in workspace.');
            return;
        }

        // Filter to only files containing #SBATCH directives (actual SLURM scripts)
        // Read files in parallel for speed
        const checkResults = await Promise.all(
            scriptFiles.map(async (uri) => {
                try {
                    const content = await fs.promises.readFile(uri.fsPath, 'utf8');
                    // Check first 2KB for #SBATCH to avoid reading huge files
                    const header = content.slice(0, 2048);
                    if (header.includes('#SBATCH')) {
                        return uri.fsPath;
                    }
                } catch {
                    // Skip files that can't be read
                }
                return null;
            })
        );

        const slurmScripts = checkResults.filter((path): path is string => path !== null);

        if (slurmScripts.length === 0) {
            vscode.window.showWarningMessage('No SLURM scripts (containing #SBATCH) found in workspace.');
            return;
        }

        // Sort by full path alphabetically and create QuickPick items
        slurmScripts.sort((a, b) => a.localeCompare(b));

        const items = slurmScripts.map(filePath => ({
            label: filePath,
            description: '',
        }));

        // Show QuickPick
        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select a SLURM script to submit',
            title: 'Submit SLURM Job',
        });

        if (!selected) {
            return; // User cancelled
        }

        const scriptPath = selected.label;

        // Submit the job immediately (no dependency)
        const result = await slurmService.submitJob(scriptPath, undefined, undefined);

        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            // Refresh the job list to show the new job
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register submit job with dependency command
    const submitJobWithDependencyCommand = vscode.commands.registerCommand('slurmJobs.submitJobWithDependency', async () => {
        if (!ensureCanSubmitLocalScript()) {
            return;
        }
        // Check if workspace is open
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            vscode.window.showWarningMessage('Please open a workspace folder to submit jobs.');
            return;
        }

        // Find all potential SLURM script files in the workspace
        const scriptFiles = await vscode.workspace.findFiles(
            '**/*.{sh,slurm,sbatch}',
            '**/node_modules/**'
        );

        if (scriptFiles.length === 0) {
            vscode.window.showWarningMessage('No script files (.sh, .slurm, .sbatch) found in workspace.');
            return;
        }

        // Filter to only files containing #SBATCH directives (actual SLURM scripts)
        // Read files in parallel for speed
        const checkResults = await Promise.all(
            scriptFiles.map(async (uri) => {
                try {
                    const content = await fs.promises.readFile(uri.fsPath, 'utf8');
                    // Check first 2KB for #SBATCH to avoid reading huge files
                    const header = content.slice(0, 2048);
                    if (header.includes('#SBATCH')) {
                        return uri.fsPath;
                    }
                } catch {
                    // Skip files that can't be read
                }
                return null;
            })
        );

        const slurmScripts = checkResults.filter((path): path is string => path !== null);

        if (slurmScripts.length === 0) {
            vscode.window.showWarningMessage('No SLURM scripts (containing #SBATCH) found in workspace.');
            return;
        }

        // Sort by full path alphabetically and create QuickPick items
        slurmScripts.sort((a, b) => a.localeCompare(b));

        const items = slurmScripts.map(filePath => ({
            label: filePath,
            description: '',
        }));

        // Show QuickPick
        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select a SLURM script to submit',
            title: 'Submit SLURM Job with Dependency',
        });

        if (!selected) {
            return; // User cancelled
        }

        const scriptPath = selected.label;

        // Get job dependencies
        const dependency = await promptAndGetDependencyString(slurmService);
        if (dependency === null) {
            return; // User cancelled
        }

        // Submit the job
        const result = await slurmService.submitJob(scriptPath, undefined, dependency);

        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            // Refresh the job list to show the new job
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register submit current file command (for CodeLens, submits immediately)
    const submitCurrentFileCommand = vscode.commands.registerCommand('slurmJobs.submitCurrentFile', async (uri?: vscode.Uri) => {
        if (!ensureCanSubmitLocalScript()) {
            return;
        }
        const fileUri = uri || vscode.window.activeTextEditor?.document.uri;
        if (!fileUri) {
            vscode.window.showWarningMessage('No file open to submit.');
            return;
        }

        const scriptPath = fileUri.fsPath;
        const result = await slurmService.submitJob(scriptPath, undefined, undefined);

        if (result.success) {
            vscode.window.setStatusBarMessage(`$(check) ${result.message}`, 5000);
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register submit current file with dependency command
    const submitCurrentFileWithDependencyCommand = vscode.commands.registerCommand('slurmJobs.submitCurrentFileWithDependency', async (uri?: vscode.Uri) => {
        if (!ensureCanSubmitLocalScript()) {
            return;
        }
        const fileUri = uri || vscode.window.activeTextEditor?.document.uri;
        if (!fileUri) {
            vscode.window.showWarningMessage('No file open to submit.');
            return;
        }

        const scriptPath = fileUri.fsPath;

        // Get job dependencies
        const dependency = await promptAndGetDependencyString(slurmService);
        if (dependency === null) {
            return; // User cancelled
        }

        const result = await slurmService.submitJob(scriptPath, undefined, dependency);

        if (result.success) {
            vscode.window.setStatusBarMessage(`$(check) ${result.message}`, 5000);
            slurmJobProvider.refresh();
            jobHistoryProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });


    // Register copy Job ID command
    const copyJobIdCommand = vscode.commands.registerCommand('slurmJobs.copyJobId', async (item: any) => {
        if (!item?.job?.jobId) {
            vscode.window.showWarningMessage('No job selected');
            return;
        }

        const jobId = item.job.jobId;
        const baseJobId = extractBaseJobId(jobId);

        try {
            await vscode.env.clipboard.writeText(baseJobId);
            vscode.window.showInformationMessage(`Copied Job ID ${baseJobId} to clipboard`);
        } catch (error) {
            vscode.window.showErrorMessage('Failed to copy Job ID to clipboard');
        }
    });

    // Register update array throttle command
    const updateArrayThrottleCommand = vscode.commands.registerCommand('slurmJobs.updateArrayThrottle', async (item: any) => {
        if (!item?.job?.jobId) {
            vscode.window.showWarningMessage('No job selected');
            return;
        }

        const jobId = item.job.jobId;
        const jobName = item.job.name;

        // Check if this is a job array (contains underscore or bracket)
        if (!jobId.includes('_') && !jobId.includes('[')) {
            vscode.window.showWarningMessage(`Job "${jobName}" (${jobId}) is not a job array.`);
            return;
        }

        const baseJobId = extractBaseJobId(jobId);
        
        // Fetch current throttle (if any)
        const currentThrottle = await slurmService.getArrayThrottle(jobId);

        const input = await vscode.window.showInputBox({
            prompt: `Enter new array task throttle limit for job array ${baseJobId}`,
            placeHolder: 'e.g., 20',
            value: currentThrottle !== null ? String(currentThrottle) : '',
            validateInput: (value) => {
                const num = parseInt(value, 10);
                if (isNaN(num) || num <= 0) {
                    return 'Please enter a positive integer greater than 0';
                }
                return null;
            },
        });

        if (input !== undefined) {
            const newThrottle = parseInt(input, 10);
            const result = await slurmService.updateArrayThrottle(jobId, newThrottle);
            if (result.success) {
                vscode.window.showInformationMessage(result.message);
                slurmJobProvider.refresh();
            } else {
                vscode.window.showErrorMessage(result.message);
            }
        }
    });

    // Register hold job command
    const holdJobCommand = vscode.commands.registerCommand('slurmJobs.holdJob', async (item: any) => {
        if (!item?.job?.jobId) {
            vscode.window.showWarningMessage('No job selected');
            return;
        }

        const jobId = item.job.jobId;
        const result = await slurmService.holdJob(jobId);
        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            slurmJobProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register release job command
    const releaseJobCommand = vscode.commands.registerCommand('slurmJobs.releaseJob', async (item: any) => {
        if (!item?.job?.jobId) {
            vscode.window.showWarningMessage('No job selected');
            return;
        }

        const jobId = item.job.jobId;
        const result = await slurmService.releaseJob(jobId);
        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            slurmJobProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register hold all pending jobs command
    const holdAllPendingJobsCommand = vscode.commands.registerCommand('slurmJobs.holdAllPendingJobs', async () => {
        const confirmation = await vscode.window.showWarningMessage(
            'Are you sure you want to hold ALL your pending jobs?',
            { modal: true },
            'Hold Pending Jobs'
        );

        if (confirmation !== 'Hold Pending Jobs') {
            return;
        }

        const result = await slurmService.holdAllPendingJobs();
        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            slurmJobProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register release all pending jobs command
    const releaseAllPendingJobsCommand = vscode.commands.registerCommand('slurmJobs.releaseAllPendingJobs', async () => {
        const confirmation = await vscode.window.showWarningMessage(
            'Are you sure you want to release ALL your held pending jobs?',
            { modal: true },
            'Release Pending Jobs'
        );

        if (confirmation !== 'Release Pending Jobs') {
            return;
        }

        const result = await slurmService.releaseAllPendingJobs();
        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            slurmJobProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Register update job dependency command
    const updateJobDependencyCommand = vscode.commands.registerCommand('slurmJobs.updateJobDependency', async (item: any) => {
        if (!item?.job?.jobId) {
            vscode.window.showWarningMessage('No job selected');
            return;
        }

        const jobId = item.job.jobId;
        const jobName = item.job.name;
        const currentDependency: string | undefined = item.job.dependency;
        const baseJobId = extractBaseJobId(jobId);

        // If there's an existing dependency, offer to clear it or set a new one
        if (currentDependency) {
            const action = await vscode.window.showQuickPick(
                [
                    {
                        label: '$(link) Set New Dependency...',
                        description: 'Replace current dependency with a new one',
                        value: 'set'
                    },
                    {
                        label: '$(x) Clear Dependency',
                        description: `Remove: ${currentDependency}`,
                        value: 'clear'
                    }
                ],
                {
                    placeHolder: `Job "${jobName}" (${baseJobId}) — current dependency: ${currentDependency}`,
                    title: 'Update Job Dependency'
                }
            );

            if (!action) {
                return; // User cancelled
            }

            if (action.value === 'clear') {
                const result = await slurmService.updateJobDependency(jobId, '');
                if (result.success) {
                    vscode.window.showInformationMessage(result.message);
                    slurmJobProvider.refresh();
                } else {
                    vscode.window.showErrorMessage(result.message);
                }
                return;
            }
        }

        // Prompt for new dependency, excluding the current job to avoid self-dependency
        const dependency = await promptAndGetDependencyString(slurmService, baseJobId);
        if (!dependency) {
            return; // User cancelled or returned nothing
        }

        const result = await slurmService.updateJobDependency(jobId, dependency);
        if (result.success) {
            vscode.window.showInformationMessage(result.message);
            slurmJobProvider.refresh();
        } else {
            vscode.window.showErrorMessage(result.message);
        }
    });

    // Add disposables to context
    context.subscriptions.push(treeView);
    context.subscriptions.push(historyTreeView);
    context.subscriptions.push(partitionUsageTreeView);
    context.subscriptions.push(cpuPartitionUsageTreeView);
    context.subscriptions.push(clusterOverviewTreeView);
    context.subscriptions.push(leaderboardTreeView);
    context.subscriptions.push(refreshCommand);
    context.subscriptions.push(refreshHistoryCommand);
    context.subscriptions.push(refreshPartitionUsageCommand);
    context.subscriptions.push(refreshClusterOverviewCommand);
    context.subscriptions.push(refreshLeaderboardCommand);
    context.subscriptions.push(setLeaderboardTopUserCountCommand);
    context.subscriptions.push(openFileCommand);
    context.subscriptions.push(openStdoutCommand);
    context.subscriptions.push(openStderrCommand);
    context.subscriptions.push(openLogsSideBySideCommand);
    context.subscriptions.push(searchCommand);
    context.subscriptions.push(clearSearchCommand);
    context.subscriptions.push(searchHistoryCommand);
    context.subscriptions.push(clearSearchHistoryCommand);
    context.subscriptions.push(setHistoryRangeCommand);
    context.subscriptions.push(nextPageCommand);
    context.subscriptions.push(previousPageCommand);
    context.subscriptions.push(toggleAutoRefreshCommand);
    context.subscriptions.push(setAutoRefreshIntervalCommand);
    context.subscriptions.push(setPartitionRefreshIntervalCommand);
    context.subscriptions.push(configChangeListener);
    context.subscriptions.push(cancelJobCommand);
    context.subscriptions.push(cancelAllJobsCommand);
    context.subscriptions.push(cancelAllPendingJobsCommand);
    context.subscriptions.push(cancelNeverRunJobsCommand);
    context.subscriptions.push(cancelAllRunningJobsCommand);
    context.subscriptions.push(submitJobCommand);
    context.subscriptions.push(submitJobWithDependencyCommand);
    context.subscriptions.push(submitCurrentFileCommand);
    context.subscriptions.push(submitCurrentFileWithDependencyCommand);
    context.subscriptions.push(editorChangeListener);
    context.subscriptions.push(docChangeListener);
    context.subscriptions.push(hoverProvider);
    context.subscriptions.push(slurmScriptCompletionRegistration, slurmScriptDiagnostics);
    context.subscriptions.push(partitionUsageProvider, cpuPartitionUsageProvider, { dispose: () => partitionRefreshScheduler.stop() });
    context.subscriptions.push(decorationProvider);
    context.subscriptions.push(decorEditorListener);
    context.subscriptions.push(decorDocListener);
    context.subscriptions.push(windowStateListener);

    context.subscriptions.push(copyJobIdCommand);
    context.subscriptions.push(updateArrayThrottleCommand);
    context.subscriptions.push(updateJobDependencyCommand);
    context.subscriptions.push(holdJobCommand);
    context.subscriptions.push(releaseJobCommand);
    context.subscriptions.push(holdAllPendingJobsCommand);
    context.subscriptions.push(releaseAllPendingJobsCommand);

    // Initialize autorefresh based on saved settings
    startAutoRefresh(slurmJobProvider, jobHistoryProvider, checkedJobIds);

    // Show welcome message on first activation
    vscode.window.showInformationMessage('SLURM Cluster Manager activated. View your jobs in the sidebar.');
}

/**
 * Extension deactivation
 * Called when the extension is deactivated
 */
export async function deactivate(): Promise<void> {
    stopAutoRefresh();
    // Write cache changes made in the last moments before shutdown
    await Promise.all(deferredCaches.map(cache => cache.flush().catch(error => console.error('Failed to save cache:', error))));
    // Ends a sign-in in progress. A connection stays open, for a reloaded window to find
    await activeClusterConnection?.shutdown();
    console.log('SLURM Cluster Manager deactivated');
}

/**
 * Confirms a cancel. Pending jobs that can only run if the job (`jobName`)
 * finishes successfully could never run once it is cancelled, so the dialog
 * names them and offers to cancel them as well. That question is asked even
 * with `confirmCancelJob` off, since its two answers leave different queues
 * behind. Resolves to the jobs to cancel as well (none, or all of `stranded`),
 * or undefined when the user backed out.
 */
async function confirmJobCancel(
    message: string,
    confirmLabel: string,
    jobName: string,
    stranded: readonly SlurmJob[],
    askToConfirm: boolean,
): Promise<readonly SlurmJob[] | undefined> {
    if (stranded.length === 0) {
        if (!askToConfirm) {
            return [];
        }
        const choice = await vscode.window.showWarningMessage(message, { modal: true }, confirmLabel);
        return choice === confirmLabel ? [] : undefined;
    }

    const count = countJobsBestEffort(stranded.map(job => job.jobId));
    const withDependents = `${confirmLabel} and ${count} Dependent${count === 1 ? '' : 's'}`;
    const alone = `${confirmLabel} Only`;
    const choice = await vscode.window.showWarningMessage(
        message,
        { modal: true, detail: describeStrandedJobs(jobName, stranded) },
        withDependents,
        alone,
    );
    if (choice === withDependents) {
        return stranded;
    }
    return choice === alone ? [] : undefined;
}

/**
 * Reports a cancel that went through, first cancelling the dependents the user
 * chose to cancel with it. They go only after it, so none is cancelled for a
 * job that turned out not to be.
 */
async function cancelDependentsAndReport(slurmService: SlurmService, message: string, dependents: readonly SlurmJob[]): Promise<void> {
    if (dependents.length === 0) {
        vscode.window.showInformationMessage(message);
        return;
    }

    // A pending array goes whole, as its dependency holds back every pending
    // task, but only its pending tasks: the ones already running stay
    const result = await slurmService.cancelPendingJobs([...new Set(dependents.map((job) => extractBaseJobId(job.jobId)))]);
    const count = countJobsBestEffort(dependents.map(job => job.jobId));
    if (result.success) {
        vscode.window.showInformationMessage(`${message}, along with ${count} dependent job${count === 1 ? '' : 's'}.`);
    } else {
        const notCancelled = count === 1
            ? 'its dependent job may not have been cancelled'
            : `its ${count} dependent jobs may not all have been cancelled`;
        vscode.window.showWarningMessage(`${message}, but ${notCancelled}: ${result.message}`);
    }
}

/**
 * Prompts the user to configure job dependencies and returns a SLURM dependency string.
 * Returns undefined if no dependencies are configured, or null if the user cancelled.
 */
async function promptAndGetDependencyString(slurmService: SlurmService, excludeJobId?: string): Promise<string | undefined | null> {

    // Step 2: Fetch active jobs to offer as dependency targets
    let activeJobs: SlurmJob[] = [];
    try {
        activeJobs = await slurmService.getJobs();
    } catch (e) {
        console.error('Failed to fetch active jobs for dependency selection:', e);
    }

    let selectedJobIds: string[] = [];

    if (activeJobs.length === 0) {
        // No active jobs, prompt for manual entry directly
        const manualInput = await vscode.window.showInputBox({
            prompt: 'No active jobs found to select. Enter Job ID(s) to depend on (comma-separated):',
            placeHolder: 'e.g. 12345, 12346',
            validateInput: (value) => {
                if (!value.trim()) {
                    return 'Please enter at least one Job ID';
                }
                const ids = value.split(',').map(s => s.trim());
                for (const id of ids) {
                    if (!/^\d+$/.test(id)) {
                        return `Invalid Job ID: "${id}". Must be a number.`;
                    }
                }
                return null;
            }
        });

        if (!manualInput) {
            return null; // User cancelled
        }

        selectedJobIds = manualInput.split(',').map(s => s.trim());
    } else {
        // Show multi-select QuickPick of active jobs + "Enter Custom Job ID(s)..."
        const items = [
            {
                label: '$(edit) Enter Custom Job ID(s)...',
                description: 'Type in Job IDs not listed below',
                jobId: 'custom',
                alwaysShow: true
            },
            ...activeJobs
                .filter(job => extractBaseJobId(job.jobId) !== excludeJobId)
                .map(job => ({
                label: `[${job.jobId}] ${job.name}`,
                description: `State: ${getStateDescription(job.state)} · Partition: ${job.partition}`,
                jobId: job.jobId,
                alwaysShow: false
            }))
        ];

        const selections = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select one or more jobs to depend on',
            title: 'Select Job Dependencies',
            canPickMany: true
        });

        if (!selections || selections.length === 0) {
            return null; // User cancelled or selected nothing
        }

        const isCustomSelected = selections.some(item => item.jobId === 'custom');
        const activeSelectedIds = selections
            .filter(item => item.jobId !== 'custom')
            .map(item => item.jobId);

        if (isCustomSelected) {
            const manualInput = await vscode.window.showInputBox({
                prompt: 'Enter custom SLURM Job ID(s) (comma-separated):',
                placeHolder: 'e.g. 12345, 12346',
                validateInput: (value) => {
                    if (!value.trim() && activeSelectedIds.length === 0) {
                        return 'Please enter at least one Job ID';
                    }
                    if (value.trim()) {
                        const ids = value.split(',').map(s => s.trim());
                        for (const id of ids) {
                            if (!/^\d+$/.test(id)) {
                                return `Invalid Job ID: "${id}". Must be a number.`;
                            }
                        }
                    }
                    return null;
                }
            });

            if (manualInput === undefined) {
                return null; // User cancelled the input box
            }

            const customIds = manualInput.trim()
                ? manualInput.split(',').map(s => s.trim()).filter(Boolean)
                : [];
            selectedJobIds = [...activeSelectedIds, ...customIds];
        } else {
            selectedJobIds = activeSelectedIds;
        }
    }

    if (selectedJobIds.length === 0) {
        vscode.window.showWarningMessage('No job dependencies specified.');
        return null;
    }

    // Step 3: Select dependency condition type
    const depTypeSelection = await vscode.window.showQuickPick(
        [
            {
                label: 'afterok (Recommended)',
                description: 'Starts only after the selected jobs successfully complete (exit code 0)',
                value: 'afterok'
            },
            {
                label: 'afterany',
                description: 'Starts after the selected jobs terminate (regardless of success/failure)',
                value: 'afterany'
            },
            {
                label: 'after',
                description: 'Starts after the selected jobs begin running',
                value: 'after'
            },
            {
                label: 'afternotok',
                description: 'Starts only if the selected jobs fail',
                value: 'afternotok'
            }
        ],
        {
            placeHolder: 'Select dependency condition',
            title: 'Choose Dependency Type'
        }
    );

    if (!depTypeSelection) {
        return null; // User cancelled
    }

    const type = depTypeSelection.value;
    return `${type}:${selectedJobIds.join(':')}`;
}
