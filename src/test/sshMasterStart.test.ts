import { after, afterEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// A stand-in for ssh, first on PATH before sshConnection loads, since that
// copies the environment once. What it does is read from files next to it:
// `mode` for how signing in goes, `master` for the pid of a running master.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'scode-fake-ssh-'));
fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh
dir=$(dirname "$0")
if [ "$1" = "-O" ]; then
    if [ -f "$dir/master" ]; then echo "Master running (pid=$(cat "$dir/master"))" >&2; exit 0; fi
    echo "Control socket connect: No such file or directory" >&2; exit 255
fi
case "$(cat "$dir/mode")" in
    # Signs in, hands the socket to a master it forks (ControlPersist), and returns
    detach) echo 4242 > "$dir/master"; exit 0 ;;
    # Returns as if it had, but nothing answers on the socket
    vanish) exit 0 ;;
    denied) echo "user@raven: Permission denied (publickey,keyboard-interactive)." >&2; exit 255 ;;
    # Another master holds the socket: ssh stays connected without multiplexing
    taken) echo "ControlSocket /tmp/x already exists, disabling multiplexing" >&2; exec sleep 30 ;;
    # Simulates a stalled ProxyJump/helper child inside the detached process group
    hang)
        sleep 30 &
        echo $! > "$dir/child.pid"
        wait
        ;;
esac
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

const { startMasterInBackground } = require('../sshConnection') as typeof import('../sshConnection');

const TARGET = { alias: 'raven', socketPath: path.join(bin, 'socket') };

function setUp(mode: string, runningMasterPid?: number): void {
    fs.writeFileSync(path.join(bin, 'mode'), mode);
    if (runningMasterPid !== undefined) {
        fs.writeFileSync(path.join(bin, 'master'), String(runningMasterPid));
    }
}

describe('startMasterInBackground', () => {
    afterEach(() => {
        fs.rmSync(path.join(bin, 'master'), { force: true });
        fs.rmSync(path.join(bin, 'child.pid'), { force: true });
    });
    after(() => fs.rmSync(bin, { recursive: true, force: true }));

    it('has started the master once ssh signs in, forks it and returns', async () => {
        setUp('detach');
        assert.deepEqual(await startMasterInBackground(TARGET), { status: 'started' });
    });

    it('fails when ssh returns but no master answers', async () => {
        setUp('vanish');
        assert.equal((await startMasterInBackground(TARGET)).status, 'failed');
    });

    it('fails with what ssh said when it cannot sign in without a prompt', async () => {
        setUp('denied');
        const result = await startMasterInBackground(TARGET);
        assert.equal(result.status, 'failed');
        assert.match(result.status === 'failed' ? result.stderr : '', /Permission denied/);
    });

    // Another window took the socket first: ours would sit there signed in with
    // nothing able to reach it, so it is stopped and theirs is used
    it('stops its ssh and shares the master that holds the socket', async () => {
        setUp('taken', 7777);
        const startedAt = Date.now();
        assert.deepEqual(await startMasterInBackground(TARGET), { status: 'shared' });
        assert.ok(Date.now() - startedAt < 10_000, 'did not wait for ssh to give up');
    });

    it('kills the whole detached process group (including helper children) when cancelled', async () => {
        setUp('hang');
        let cancelled = false;
        const promise = startMasterInBackground(TARGET, { isCancelled: () => cancelled, timeoutMs: 10_000 });

        const pidFile = path.join(bin, 'child.pid');
        const deadline = Date.now() + 5_000;
        while (!fs.existsSync(pidFile) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.ok(fs.existsSync(pidFile), 'helper child should have started');
        const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        assert.ok(Number.isInteger(childPid) && childPid > 0);

        cancelled = true;
        const result = await promise;
        assert.deepEqual(result, { status: 'failed', stderr: 'Cancelled' });

        // Give the OS a moment to reap the terminated child in the detached process group
        let alive = true;
        for (let attempt = 0; attempt < 20; attempt++) {
            try {
                process.kill(childPid, 0);
                await new Promise((resolve) => setTimeout(resolve, 25));
            } catch {
                alive = false;
                break;
            }
        }
        assert.equal(alive, false, `helper child pid ${childPid} should have been terminated with the process group`);
    });
});
