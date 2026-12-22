<p align="center">
  <img src="icon.png" alt="SLURM Cluster Manager logo" width="96">
</p>

<h1 align="center">SLURM Cluster Manager</h1>

<p align="center">
  <b>Monitor, submit, and manage Slurm jobs without leaving VS Code.</b>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=DhimitriosDuka.slurm-cluster-manager"><img src="https://vsmarketplacebadges.dev/version/DhimitriosDuka.slurm-cluster-manager.svg?label=Marketplace" alt="Visual Studio Marketplace version"></a>
  <a href="https://open-vsx.org/extension/DhimitriosDuka/slurm-cluster-manager"><img src="https://img.shields.io/open-vsx/v/DhimitriosDuka/slurm-cluster-manager?label=Open%20VSX" alt="Open VSX version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=DhimitriosDuka.slurm-cluster-manager"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdhimitriosduka1%2FsCode%2Fbadges%2Fdownloads.json" alt="Downloads"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=DhimitriosDuka.slurm-cluster-manager&amp;ssr=false#review-details"><img src="https://vsmarketplacebadges.dev/rating/DhimitriosDuka.slurm-cluster-manager.svg?label=Rating" alt="Rating"></a>
  <a href="https://github.com/dhimitriosduka1/sCode/actions/workflows/ci.yml"><img src="https://github.com/dhimitriosduka1/sCode/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/dhimitriosduka1/sCode?label=License" alt="License: MIT"></a>
</p>

<p align="center">
  <a href="#getting-started">Getting started</a> ·
  <a href="#features">Features</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#how-it-uses-your-cluster">Cluster load</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

SLURM Cluster Manager brings your cluster workflow into the editor. Follow running jobs, open their logs, compare partition availability, and check GPU requests before submitting—all from the VS Code sidebar and script editor.

![SLURM Cluster sidebar alongside a submit script, showing active jobs, GPU partition usage, cluster overview, Hall of Shame, and job history](screenshots/full_sidebar_overview.png)

## Highlights

- **Follow every job.** See job states, elapsed time, how long jobs have been queued, pending reasons, and estimated start times.
- **Open logs in a click.** Access stdout and stderr from active jobs and job history.
- **Choose a suitable partition.** Compare GPU availability and get partition suggestions as you write a script.
- **Catch GPU mismatches early.** Get warnings when a requested GPU type is unavailable in the selected partitions.
- **Understand your priority.** Inspect your fair share and the priority components of pending jobs.
- **Manage jobs from the sidebar.** Cancel, hold, release, update dependencies, and adjust job array concurrency.
- **Work from a computer without Slurm.** Connect to a cluster over SSH directly from the sidebar—for full submission on workstations sharing the cluster’s file systems, or for monitoring, job management, and read-only logs from any Linux or macOS machine.

## Getting started

1. **Connect to your cluster.** Use [Remote - SSH](https://code.visualstudio.com/docs/remote/ssh) in VS Code to connect to your cluster’s node, then open the folder containing your job scripts. You can also install the extension locally on a Linux or macOS computer and connect over SSH from the sidebar; see [Connecting over SSH](#connecting-over-ssh).

2. **Install the extension on the cluster.** In the connected VS Code window, open **Extensions**, search for **SLURM Cluster Manager**, and install it on the **SSH host**. You can also find it on the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=DhimitriosDuka.slurm-cluster-manager) or [Open VSX](https://open-vsx.org/extension/DhimitriosDuka/slurm-cluster-manager).

3. **Open the SLURM sidebar.** Click **SLURM Cluster** in the Activity Bar on the left. **My Jobs** shows your running and queued jobs; **GPU Partition Usage** helps you compare partitions before submitting.

4. **Submit a script.** Open a script containing `#SBATCH` directives, save your changes, and click **▶** in the editor title bar. To make the new job wait for another job, use the adjacent **link icon** to choose a dependency instead.

5. **Follow your job.** Find it in **My Jobs** and expand it to inspect its status and resources. Once it starts, click **stdout** or **stderr** to open its logs. Use the **refresh button** for an update, or the **watch icon** to enable automatic refresh. Finished jobs appear in **Job History**.

## Connecting over SSH

For clusters whose login nodes can’t host the VS Code server—or when you want to monitor jobs and inspect logs directly from your own machine—let the extension run Slurm over SSH.

When Slurm isn’t installed where VS Code runs, the sidebar shows a **How to Connect** guide above your **SSH Hosts** list (grouped by site from `~/.ssh/config`):

- **Connect to a cluster:** Click any host row (or hover and click its **plug icon**). Once connected, all Slurm views appear and the status bar shows the connected host—click the status bar item to disconnect.
- **Edit `~/.ssh/config`:** Click the **Edit `~/.ssh/config`** button, the **pencil icon** in the top-right of the **SSH Hosts** header, or run **SLURM: Edit SSH Config (~/.ssh/config)** from the Command Palette. If `~/.ssh/config` doesn’t exist yet, the extension creates `~/.ssh` and `~/.ssh/config` with safe permissions and a starter template. Saving your config automatically reloads the host list. You can also right-click any host and choose **Edit SSH Config (~/.ssh/config)** to jump straight to the file declaring that host (including `Include` files).
- **Reload hosts manually:** Click the **refresh icon** in the top-right of the **SSH Hosts** header to re-read `~/.ssh/config`.

- **Shared vs. non-shared file systems.** Connecting checks whether your cluster home folder or open workspace folder is mounted at the same path on this computer. When it is, scripts in your workspace submit as they would on a login node and submit scripts open editable from disk. When it isn’t, the extension still connects for monitoring, job actions (cancel, hold, release, dependencies, array throttle), partition usage, and read-only logs and submit scripts over SSH, while hiding local script submission.
- **Your SSH setup.** Signing in uses the system’s OpenSSH, so keys, the agent, `~/.ssh/config` and jump hosts work as in a terminal. When a password, 2FA code or new host key is needed, a terminal opens for it; what you type never passes through the extension. One connection per host is shared by every command.
- **Staying connected.** A workspace reconnects to its cluster when its window reloads or reopens. The connection stays open for 2 hours after the last window using it closes, so a reload needs no new sign-in. If signing in needs you again, the host list says so, and clicking the host signs in. Disconnecting from the status bar closes the connection at once.
- **Logs from the cluster.** stdout, stderr, and (without a shared file system) submit scripts open read-only over the same connection and update while the job writes to them. Logs over 10 MB show their last 10 MB.

Connecting relies on OpenSSH connection sharing (`ControlMaster`), available on Linux and macOS but not Windows.

## Features

### My Jobs

![My Jobs with running and pending jobs expanded to show resources, pending reasons, submit scripts, and logs](screenshots/active_jobs.png)

Jobs are grouped by status into **Running**, **Pending**, **Held**, **Never Runs**, **Completing**, and **Other** (Running and Pending stay visible even when empty; the rest appear when populated). Running jobs show progress bars for elapsed time against the requested time limit, with jobs nearing their wall-clock limit pinned to the top of **Running** (soonest to end first) and counted in the **Running** header (`N ending soon`). Pending jobs show readable reasons such as “Waiting for resources” and estimated start times when available, with the soonest estimated start surfaced on the **Pending** header (`Next ~14m`, timezone-accurate over SSH) and pinned to the top of **Pending**. A job waiting on others names them with their IDs (`After train-a (1002) + train-b (1003)`), held jobs are grouped under **Held** (without misleading start estimates, and hiding Release on administrator holds), and jobs that cannot run—whether due to failed/circular dependencies or static policy violations such as deleted reservations or exceeded partition time limits—appear under **Never Runs** so you can inspect or cancel them all at once (while keeping downstream `afterany`/`afternotok`/`after` jobs that cancelling unlocks).

The top of the view shows how many GPUs your running jobs hold, by type, for example `GPUs in use: 6   4× A100, 2× H200`, or `GPUs in use: 0` when they hold none.

- **Inspect details:** Expand a job for its partition, resources, time limit, dependencies, and available logs.
- **Find jobs:** Search by name, job ID, state/category (`running`, `pending`, `held`, `never runs`), or pending reason; active searches show a clickable `Filter: "…"` row with match counts and an inline clear button.
- **Cancel jobs:** Cancel one job, checked jobs (with a toolbar **Deselect All** button whenever jobs are checked), all active jobs, or the running, pending, held, or never-run group (group actions apply only to checked jobs in that group when any are selected, or prompt for the whole group otherwise). When cancelling a job would leave pending jobs that need it to succeed unable to run, the confirmation lists them and offers to cancel them too.
- **Hold and release:** Pause pending jobs or release user-held jobs individually, for checked jobs in a group, or for the whole group.
- **Update dependencies:** Change or clear a pending or never-run job’s dependency.
- **Copy IDs:** Copy a job ID; for arrays, the action copies the base array ID.
- **Review scripts:** Open the current submit script and, when available, a copy saved when the extension first reads it for that job. The copy preserves the file at that point; it may differ from the version originally submitted to Slurm.


### Job arrays

Control arrays without entering commands in a terminal:

- **Cancel** an entire array, only the tasks in that row (leaving sibling running, held, or never-run tasks untouched), or specific indices, ranges, stepped ranges, and mixed lists: `3`, `0-10`, `0-20:2`, or `0-2,5,8-12:2`.
- **Hold and release** a compressed array row or specific tasks validated against that row’s indices, without touching sibling tasks in other categories or running tasks, while preserving the array’s `%throttle` label.
- **Update dependencies** on a specific array task or compressed array row without overwriting sibling tasks’ dependencies.
- **Split mixed arrays automatically:** Arrays whose tasks span categories or dependencies split into separate rows under **Pending**, **Held**, and **Never Runs** while keeping just-released tasks merged in **Pending**.
- Validate selected indices against the array’s bounds (including stepped endpoints), with an extra confirmation when acting on more than 100 tasks.
- Change the maximum number of tasks allowed to run at once (`ArrayTaskThrottle`).

Array-level menus appear on compressed pending/held/never-run array rows (`200_[0-9%2]`). Single split array tasks (`200_3`) and running tasks act directly on that single task.

### Job history and logs

![Job History grouped by day, with finished jobs expanded to show exit codes, resources, and log files](screenshots/job_history.png)

Browse completed, failed, timed-out, and cancelled jobs, grouped by day. The default range is **7 days**; choose 1 day, 30 days, or a custom lookback from the toolbar. Search by name, job ID, or how a job ended (`failed`, `timeout`), and page through longer histories.

Expand a job to see its exit code, partition, nodes, CPUs, peak memory when reported, and start and end times. Open available stdout and stderr files from the job’s row or its details, and the copy of its submit script kept while My Jobs listed it.

For running and finished jobs, **Open Stdout and Stderr Side by Side** opens both logs in a split editor. If both streams use the same file, it opens once.

Log paths are resolved from Slurm metadata and cached paths, including relative paths, `~`, filename placeholders such as `%j` and `%a`, and array task IDs. Historical paths depend on what the extension cached or Slurm still retains.

### Submit script assistance

![Partition hover in a submit script, showing GPU capacity, load, jobs, and node availability](screenshots/gpu_submission_submit_script.png)

- **Partition suggestions:** Complete partition names with load and idle capacity alongside them. GPU partitions appear first, with each group ordered by load. Partitions matching the script’s requested GPU types are prioritised.
- **GPU type suggestions:** Get GPU types and idle counts for the selected partitions in `--gres=gpu:`, `--gpus`, `-G`, `--gpus-per-node`, `--gpus-per-task`, and `--gpus-per-socket` options.
- **GPU compatibility warnings:** See an underline when a requested GPU type is absent from the selected partitions, or when a GPU request targets a partition without GPUs.
- **Partition details on hover:** Inspect GPU or CPU capacity, load, jobs, and nodes. The panel includes the data’s age, a refresh action, and a notice for unknown partition names.
- **Editor submission:** Submit the saved script with **▶**, or use the dependency button to choose prerequisite jobs and dependency types.

Partition completion supports `#SBATCH -p` and `--partition=`, unambiguous abbreviations such as `--part=`, options on `srun`/`salloc`/`sbatch` lines, partition environment variables, and comma-separated lists such as `-p a100,h200`.

> **No suggestions inside `#SBATCH` comments?** Press `Ctrl+Space` to open the completion list.

### GPU partition usage

The **GPU Partition Usage** view ranks partitions by allocated GPU share, with queue pressure and idle capacity helping distinguish similarly loaded partitions.

Expand a partition for allocated, idle, available, and total GPU counts, GPU types, node states, and running and pending jobs. Load is measured against **usable capacity**, so down or draining nodes do not make a partition appear less busy.

The **CPU Partition Usage** view lists the CPU-only partitions that GPU Partition Usage leaves out, least busy first, with allocated share, idle CPUs and running/pending jobs. Expand a partition for CPU, memory, node and job counts; memory is what Slurm has allocated (`AllocMem`) out of the schedulable nodes' `RealMemory`. It reads the same background snapshot, so it adds no Slurm queries.

Partition data refreshes at startup and every **5 minutes** by default. Use the refresh button for an immediate update, or the watch icon to change or disable the interval. Script suggestions, hovers, and warnings share this data.

Use these figures to compare current availability; actual start times also depend on job requirements and cluster scheduling policies.

### Fair share and priority

The top of **My Jobs** shows your fair share factor, for example `Your fair share: 0.214`. With Fair Tree, a higher factor indicates a stronger fair share standing. It is one component of [Slurm’s job priority calculation](https://slurm.schedmd.com/priority_multifactor.html), not a queue position or start-time estimate.

Fair share is tracked per account. The view prioritises an account used by your active jobs, then your default account when available. Hover the row to inspect all your accounts.

Hover a pending job to see its weighted fair share, age, QOS, partition, and job size contributions, with the largest displayed contribution identified.

These details require Slurm accounting and the multifactor priority plugin. Disable them with `slurmClusterManager.showFairShare`.

### Cluster activity and maintenance

- **Cluster Overview:** Compare Slurm accounts by allocated GPUs, GPU types, and share of the allocated GPU pool. Hover an account to see its top users.
- **Hall of Shame:** View users ranked by allocated GPUs. Each row shows the user's GPUs, their share of the cluster's GPUs in use, and their fair share (FS) with the partition it applies to, for example `24 GPUs (25%) · FS 0.420 (gpu-h100)`; expand it for their accounts, GPU jobs, GPU types, and the fair share of every account they have, A to Z. The top three get 🦈 Node Nom-Nom, 🐨 CUDA Cuddler and 🐼 Batch Bandit, and your own row remains visible even outside the configured top count.
- **Maintenance warnings:** My Jobs, GPU Partition Usage, and Cluster Overview show upcoming or active reservations flagged `MAINT`, with affected nodes and times on hover.

Cluster Overview and Hall of Shame fetch data on first opening or explicit refresh. My Jobs, Job History, both Partition Usage views, Cluster Overview and Hall of Shame show when their data was last refreshed in their title bar, next to their name.

## Configuration

Open **Settings** (`Cmd+,` on macOS or `Ctrl+,` on Windows/Linux) and search for **SLURM Cluster Manager**.

All settings below use the `slurmClusterManager.` prefix, for example `slurmClusterManager.autoRefreshEnabled`.

| Setting | Default | Description |
| --- | --- | --- |
| `autoRefreshEnabled` | `false` | Automatically refresh My Jobs and Job History. |
| `autoRefreshInterval` | `30` | Seconds between job refreshes, from `5` to `3600`. |
| `partitionRefreshInterval` | `5` | Minutes between partition refreshes; `0` disables background refresh. Maximum: `120`. |
| `confirmCancelJob` | `true` | Ask before cancelling a job. |
| `submitDependencyBehavior` | `"prompt"` | Currently has no effect. Use the editor’s dependency button to submit with dependencies. |
| `showFairShare` | `true` | Show fair share and pending-job priority details. |
| `leaderboardTopUserCount` | `10` | Number of top users in Hall of Shame, from `1` to `100`. Your own row remains visible. |
| `showOpenLogsSideBySideButton` | `true` | Show the split-log button on active and historical jobs. The action remains in the context menu when hidden. |
| `openLogFileInPreview` | `true` | Open logs in reusable preview tabs. Set to `false` for permanent tabs. |
| `mockMode` | `false` | Use built-in sample data without Slurm. |

## How it uses your cluster

The extension runs Slurm commands on the host where it is installed, or over SSH on the cluster it is connected to, and shares cached data between views where possible.

| Feature | When it queries Slurm |
| --- | --- |
| My Jobs and Job History | When views need data, on refresh, and after relevant job actions. Optional auto-refresh defaults to every 30 seconds and is off initially. All active jobs’ details come from one `squeue` request. Expanding a historical job, or opening its logs from its row, may also query its log paths. |
| Partition data | At startup, on manual refresh, and every 5 minutes by default. Suggestions, hovers, and GPU warnings reuse the shared snapshot. |
| Cluster Overview and Hall of Shame | On first opening or explicit refresh; no periodic polling. |
| Fair share | A shared `sshare` result is cached for 5 minutes. Manually refreshing My Jobs or Hall of Shame invalidates it. |
| Pending-job priority | `sprio` is queried when pending jobs are loaded and `showFairShare` is enabled. |

Scheduled job and partition refreshes pause while the VS Code window is unfocused. Increase the intervals or disable background refresh to reduce polling. A refresh asked for while a view loads runs once that load finishes, however many were asked for, and the view’s refresh button is greyed out while it loads. When connected over SSH, open logs are checked for new output every 5 seconds (30 seconds for logs over 10 MB) while the window is focused, in one SSH call for all of them.

Commands that change cluster state—such as `sbatch`, `scancel`, and `scontrol hold`, `release`, or `update`—run only when you choose the corresponding action.

## Requirements

- **VS Code 1.85 or newer**, or a compatible editor that supports extensions from Open VSX.
- **Slurm commands available to the extension host**, or a cluster reachable over SSH from a Linux or macOS computer (see [Connecting over SSH](#connecting-over-ssh)). With Remote - SSH, install the extension on the remote host.

| Commands | Used for |
| --- | --- |
| `squeue`, `sinfo`, `scontrol` | Jobs, partitions, job details, maintenance, and job updates. |
| `sacct` | Job history. |
| `sbatch`, `scancel` | Job submission and cancellation. |
| `sshare`, `sprio` | Optional fair share and priority details. |
| `sacctmgr` | Optional lookup of your default account for fair share. |

GPU Partition Usage requires GPUs to be configured as Slurm **GRES**, as reported by `sinfo -o %G`.

## Troubleshooting

**The sidebar shows “Slurm Not Available.”**

`squeue` was not found on the host running the extension. Check that it works there. With Remote - SSH, confirm that the Extensions view lists the extension under **SSH: your-host**. If Slurm was added to your environment after VS Code started, reload the remote window. On Linux or macOS without local Slurm, click a host from the panel (or use **Open SSH Config** to add one) to connect over SSH.

**Script submission is disabled when connected over SSH.**

Submitting a local file with `sbatch` requires that your cluster home folder or open workspace folder is mounted at the same path on both machines. Without a shared file system, monitoring, job actions, and read-only logs and submit scripts remain available over SSH, while local script submission is hidden.

**No fair share or priority details appear.**

Enable `slurmClusterManager.showFairShare` and check that your cluster provides `sshare` and `sprio`, Slurm accounting, and the multifactor priority plugin.

**A GPU partition is missing.**

Check whether its GPUs appear in `sinfo -o %G`. The GPU view includes partitions that advertise GPUs through Slurm GRES.

**Partition or GPU suggestions do not appear.**

Press `Ctrl+Space`, especially inside `#SBATCH` comments. Check that the file is recognised as a shell script, plain text, `.slurm`, or `.sbatch`, and refresh GPU Partition Usage if the cluster data is unavailable or stale.

**A job has no stdout or stderr file.**

Pending jobs normally have no output yet. For running or finished jobs, check that the log exists and is accessible from the extension host, or from the cluster when connected over SSH. Older jobs may lack log links if their paths were never cached and Slurm no longer retains their details.

## Contributing

Bug reports, feature requests, and pull requests are welcome on [GitHub](https://github.com/dhimitriosduka1/sCode/issues). Explain the change and why it helps, and include a screenshot for visual updates.

## Changelog and license

See [CHANGELOG.md](CHANGELOG.md) for release notes. Licensed under the [MIT License](LICENSE).

---

<p align="center">
  If this extension helps you, consider giving it a ⭐ on <a href="https://github.com/dhimitriosduka1/sCode">GitHub</a>.
  <br>
  Made with ❤️ by <a href="https://github.com/dhimitriosduka1">Dhimitrios Duka</a>
</p>
