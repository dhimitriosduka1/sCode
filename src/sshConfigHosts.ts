import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A host the user can `ssh` to by name, as declared in their SSH config. */
export interface SshConfigHost {
    /** The alias from the `Host` line, which is what `ssh <alias>` takes. */
    alias: string;
    /** The file whose `Host` line declared the alias, which may be an Include. */
    configFile: string;
    hostName?: string;
    user?: string;
    port?: string;
}

/** Reads the file at a path, or returns undefined when it cannot be read. */
export type SshConfigFileReader = (filePath: string) => string | undefined;

/** Lists the paths an `Include` pattern matches, in the order ssh reads them. */
export type SshConfigGlob = (pattern: string) => string[];

export interface SshConfigReadOptions {
    readFile?: SshConfigFileReader;
    glob?: SshConfigGlob;
    homeDir?: string;
}

// ssh itself refuses to nest Includes deeper than this
const MAX_INCLUDE_DEPTH = 16;

/** The user's SSH config, which is where `ssh` and Remote - SSH take host aliases from. */
export function getDefaultSshConfigPath(homeDir: string = os.homedir()): string {
    return path.join(homeDir, '.ssh', 'config');
}

/** Starter content written when creating a new `~/.ssh/config` file from the extension. */
export const DEFAULT_SSH_CONFIG_TEMPLATE = [
    '# Add a Slurm cluster host, then save this file to list it in the SLURM Cluster sidebar.',
    '# Example:',
    '# Host my-cluster',
    '#     HostName login.cluster.example.edu',
    '#     User your-username',
    '',
].join('\n');

export interface EnsureSshConfigResult {
    path: string;
    created: boolean;
}

/** Whether an SSH config file exists and is a readable regular file (following symlinks). */
export function hasSshConfigFile(configPath: string = getDefaultSshConfigPath()): boolean {
    try {
        return fs.statSync(configPath).isFile();
    } catch {
        return false;
    }
}

/**
 * Ensures an SSH config file exists on disk so the editor can open it directly.
 * When missing, creates its parent directory (`0700`) and the file (`0600`) with a
 * commented starter template so OpenSSH accepts its permissions on POSIX systems.
 */
export function ensureSshConfigFile(
    configPath: string = getDefaultSshConfigPath(),
    template: string = DEFAULT_SSH_CONFIG_TEMPLATE,
): EnsureSshConfigResult {
    try {
        const stat = fs.statSync(configPath);
        if (stat.isDirectory()) {
            throw new Error(`SSH config path is a directory: ${configPath}`);
        }
        return { path: configPath, created: false };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'ENOENT') {
            throw error;
        }
    }

    // Distinguish a broken symlink from a genuinely missing file so we never clobber it
    try {
        if (fs.lstatSync(configPath).isSymbolicLink()) {
            throw new Error(`SSH config path is a broken symlink: ${configPath}`);
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'ENOENT') {
            throw error;
        }
    }

    const sshDir = path.dirname(configPath);
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });

    try {
        fs.writeFileSync(configPath, template, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        return { path: configPath, created: true };
    } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') {
            if (fs.statSync(configPath).isDirectory()) {
                throw new Error(`SSH config path is a directory: ${configPath}`);
            }
            return { path: configPath, created: false };
        }
        throw error;
    }
}

/** Whether saving `filePath` could affect the hosts read from the user's SSH config. */
export function isSshConfigPath(
    filePath: string,
    extraConfigFiles: Iterable<string> = [],
    homeDir: string = os.homedir(),
): boolean {
    const resolved = path.resolve(filePath);
    const defaultConfig = path.resolve(getDefaultSshConfigPath(homeDir));
    if (resolved === defaultConfig) {
        return true;
    }

    const sshDir = path.resolve(homeDir, '.ssh');
    const rel = path.relative(sshDir, resolved);
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return true;
    }

    for (const extra of extraConfigFiles) {
        if (path.resolve(extra) === resolved) {
            return true;
        }
    }

    return false;
}

/**
 * Lists the hosts an SSH config declares, following its `Include`s, in the order
 * ssh reads them. Patterns (`*`, `?`, `!negated`) name no single host and are
 * left out, as are `Match` blocks. An alias declared twice keeps its first block,
 * since that is the one ssh applies first.
 */
export function readSshConfigHosts(
    configPath: string = getDefaultSshConfigPath(),
    options: SshConfigReadOptions = {},
): SshConfigHost[] {
    const homeDir = options.homeDir ?? os.homedir();
    const readFile = options.readFile ?? readFileIfPresent;
    const glob = options.glob ?? globPaths;
    // Relative Include paths in the user config resolve against ~/.ssh
    const sshDir = path.join(homeDir, '.ssh');

    const hosts = new Map<string, SshConfigHost>();
    const visit = (filePath: string, depth: number) => {
        const text = depth <= MAX_INCLUDE_DEPTH ? readFile(filePath) : undefined;
        if (text === undefined) {
            return;
        }

        // Settings apply to every alias of the Host line they follow
        let currentBlock: SshConfigHost[] = [];
        for (const { keyword, args } of parseSshConfigLines(text)) {
            if (keyword === 'host') {
                currentBlock = [];
                for (const alias of args) {
                    if (isHostPattern(alias) || hosts.has(alias)) {
                        continue;
                    }
                    const host: SshConfigHost = { alias, configFile: filePath };
                    hosts.set(alias, host);
                    currentBlock.push(host);
                }
            } else if (keyword === 'match') {
                currentBlock = [];
            } else if (keyword === 'include') {
                for (const pattern of args) {
                    for (const includedPath of glob(resolveIncludePath(pattern, homeDir, sshDir))) {
                        visit(includedPath, depth + 1);
                    }
                }
            } else if (args.length > 0) {
                for (const host of currentBlock) {
                    applyHostSetting(host, keyword, args[0]);
                }
            }
        }
    };

    visit(configPath, 0);
    return [...hosts.values()];
}

/** Where an alias leads, as `user@hostname:port`, leaving out what the config does not set. */
export function formatSshHostTarget(host: SshConfigHost): string {
    const user = host.user ? `${host.user}@` : '';
    const port = host.port ? `:${host.port}` : '';
    return `${user}${host.hostName ?? host.alias}${port}`;
}

interface SshConfigLine {
    /** Lower-cased, since ssh matches keywords case-insensitively. */
    keyword: string;
    args: string[];
}

/** Splits an SSH config into keyword lines, skipping blanks and comments. */
export function parseSshConfigLines(text: string): SshConfigLine[] {
    const lines: SshConfigLine[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line === '' || line.startsWith('#')) {
            continue;
        }

        // Keyword and arguments are split by whitespace or a single `=`
        const match = line.match(/^([^\s=]+)\s*(?:=\s*|\s+)(.*)$/);
        if (!match) {
            continue;
        }
        lines.push({ keyword: match[1].toLowerCase(), args: splitSshConfigArgs(match[2]) });
    }

    return lines;
}

/** Splits arguments on whitespace, keeping double-quoted ones whole. */
function splitSshConfigArgs(value: string): string[] {
    const args: string[] = [];
    const pattern = /"([^"]*)"|(\S+)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(value)) !== null) {
        const arg = match[1] ?? match[2];
        // An unquoted `#` starts a trailing comment
        if (match[2] !== undefined && arg.startsWith('#')) {
            break;
        }
        args.push(arg);
    }

    return args;
}

/**
 * Whether a Host value names no single host to list: a pattern (`*`, `?`,
 * `!negated`), or something ssh would read as an option (`-oProxyCommand=…`).
 */
function isHostPattern(alias: string): boolean {
    return alias.includes('*') || alias.includes('?') || alias.startsWith('!') || alias.startsWith('-');
}

function applyHostSetting(host: SshConfigHost, keyword: string, value: string): void {
    // The first value for each setting wins, as in ssh
    if (keyword === 'hostname') {
        // ssh expands %h to the alias here, as in `HostName %h.example.org`
        host.hostName ??= value.replace(/%(%|h)/g, (_, token: string) => token === 'h' ? host.alias : '%');
    } else if (keyword === 'user') {
        host.user ??= value;
    } else if (keyword === 'port') {
        host.port ??= value;
    }
}

function resolveIncludePath(pattern: string, homeDir: string, sshDir: string): string {
    if (pattern === '~' || pattern.startsWith('~/')) {
        return path.join(homeDir, pattern.slice(1));
    }

    return path.isAbsolute(pattern) ? pattern : path.join(sshDir, pattern);
}

function readFileIfPresent(filePath: string): string | undefined {
    try {
        return fs.readFileSync(filePath, 'utf8');
    } catch {
        return undefined;
    }
}

/**
 * Expands `*` and `?` in any part of an absolute path, as ssh's Include does,
 * listing matches in sorted order. A path without wildcards is returned as is,
 * whether or not it exists, since reading it is what decides.
 */
export function globPaths(pattern: string): string[] {
    const { root } = path.parse(pattern);
    const segments = pattern.slice(root.length).split(/[\\/]+/).filter(Boolean);

    let matches = [root];
    for (const segment of segments) {
        if (!/[*?]/.test(segment)) {
            matches = matches.map((dir) => path.join(dir, segment));
            continue;
        }

        const segmentPattern = new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
        matches = matches.flatMap((dir) => {
            try {
                return fs.readdirSync(dir)
                    // As in shell globs, a wildcard does not match a leading dot
                    .filter((name) => segmentPattern.test(name) && (!name.startsWith('.') || segment.startsWith('.')))
                    .sort()
                    .map((name) => path.join(dir, name));
            } catch {
                return [];
            }
        });
    }

    return matches;
}
