const vscode = require('vscode');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCHEME = 'git-compass';
const COMMIT_SCHEME = 'git-compass-commit';
const STATUS_SCHEME = 'git-compass-status';
const FS = '\x1f';
const RS = '\x1e';
const END = '\x1d';
const LOG_FORMAT = `--format=${RS}%H${FS}%h${FS}%an${FS}%ae${FS}%ar${FS}%aI${FS}%P${FS}%D${FS}%s${FS}%b${END}`;

const STATUS_LABEL = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Conflict' };
const STATUS_COLOR = {
  A: 'gitDecoration.addedResourceForeground',
  C: 'gitDecoration.addedResourceForeground',
  M: 'gitDecoration.modifiedResourceForeground',
  T: 'gitDecoration.modifiedResourceForeground',
  D: 'gitDecoration.deletedResourceForeground',
  R: 'gitDecoration.renamedResourceForeground',
  U: 'gitDecoration.conflictingResourceForeground',
};

let gitApi;
const baseCache = new Map();
const commitPreviewRoots = new Set();

// Use the git that VS Code's Git extension found (git.path setting, Windows install
// folders, GitHub Desktop, ...), not only whatever is on PATH.
function gitPath() {
  return gitApi?.git?.path || 'git';
}

// LANGUAGE=en keeps git's messages in English so the few we match on (for example
// "not fully merged") work in every locale, without changing the character encoding.
function gitEnv(extra = {}) {
  return { ...process.env, LANGUAGE: 'en', ...extra };
}

function gitError(err, stderr, stdout = '') {
  if (err.code === 'ENOENT') {
    return Object.assign(new Error('Git was not found. Install Git, or set "git.path" to the git executable, then reload the window.'), { code: 'ENOENT' });
  }
  return Object.assign(new Error((stderr || stdout || err.message).trim()), { stdout, stderr, code: err.code });
}

// --no-optional-locks keeps background reads (status, diff) from taking index.lock,
// so they never make the user's own git commands fail with "index.lock exists".
// core.quotePath=false returns non-ASCII file names as-is instead of "caf\303\251.txt",
// color.ui=false keeps ANSI codes out of output when a user forces color on, and
// log.showSignature=false keeps signature checks out of the log output we parse.
const GIT_PREFIX = ['--no-optional-locks', '-c', 'core.quotePath=false', '-c', 'color.ui=false', '-c', 'log.showSignature=false'];

function git(cwd, args, { input, signal, maxBuffer = 64 * 1024 * 1024, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(gitPath(), [...GIT_PREFIX, ...args], { cwd, maxBuffer, signal, encoding, env: gitEnv(), windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(gitError(err, String(stderr)), { stdout }));
      else resolve(stdout);
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function parseStatus(line) {
  const [code, a, b] = line.split('\t');
  const status = code[0];
  return status === 'R' || status === 'C' ? { status, oldPath: a, path: b } : { status, oldPath: a, path: a };
}

function parseNameStatus(out) {
  return out
    .split('\n')
    .filter((l) => /^[ACDMRTU]\d*\t/.test(l))
    .map(parseStatus);
}

function parseLog(out) {
  return out
    .split(RS)
    .slice(1)
    .map((rec) => {
      const end = rec.indexOf(END);
      const [hash, short, author, email, date, iso, parents, refs, subject, body] = rec.slice(0, end).split(FS);
      const tail = rec.slice(end + 1);
      const changes = parseNameStatus(tail);
      let additions = 0;
      let deletions = 0;
      let numstat = false;
      for (const m of tail.matchAll(/^(\d+|-)\t(\d+|-)\t/gm)) {
        numstat = true;
        additions += Number(m[1]) || 0;
        deletions += Number(m[2]) || 0;
      }
      return {
        hash,
        short,
        author,
        email,
        date,
        iso,
        parents: parents ? parents.split(' ') : [],
        refs: refs ? refs.split(', ') : [],
        subject,
        body: (body || '').trim(),
        changes,
        change: changes[0],
        stats: numstat ? { additions, deletions } : undefined,
      };
    });
}

async function logCommits(root, args) {
  return parseLog(await git(root, ['log', LOG_FORMAT, ...args]));
}

function parseWorktrees(out) {
  return out
    .trim()
    .split(/\n\n+/)
    .filter(Boolean)
    .map((block) => {
      const wt = { path: '', head: '', branch: undefined, detached: false, locked: false, prunable: false };
      for (const line of block.split('\n')) {
        const i = line.indexOf(' ');
        const key = i === -1 ? line : line.slice(0, i);
        const value = i === -1 ? '' : line.slice(i + 1);
        if (key === 'worktree') wt.path = value;
        else if (key === 'HEAD') wt.head = value;
        else if (key === 'branch') wt.branch = value.replace(/^refs\/heads\//, '');
        else if (key in wt) wt[key] = true;
      }
      return wt;
    });
}

function config() {
  return vscode.workspace.getConfiguration('gitCompass');
}

function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

// Remotes used as the main remote of a repository, so shortRef can strip them.
const mainRemotes = new Set(['origin']);

function shortRef(ref) {
  const i = ref.indexOf('/');
  return i > 0 && mainRemotes.has(ref.slice(0, i)) ? ref.slice(i + 1) : ref;
}

function toRel(root, fsPath) {
  return path.relative(root, fsPath).split(path.sep).join('/');
}

function fileUri(root, rel) {
  return vscode.Uri.file(path.join(root, rel));
}

function refUri(root, rel, ref) {
  return vscode.Uri.from({ scheme: SCHEME, path: '/' + rel, query: JSON.stringify({ root, ref: ref || '' }) });
}

function parseRefUri(uri) {
  const { root, ref } = JSON.parse(uri.query);
  return { root, ref, rel: uri.path.slice(1) };
}

function statusUri(rel, status) {
  return vscode.Uri.from({ scheme: STATUS_SCHEME, path: '/' + rel, query: status });
}

// A full SHA always has the same content; HEAD, branches and tags move.
const FIXED_REF = /^[0-9a-f]{40,64}(?:\^\d*)*$/i;
const revisionEmitter = new vscode.EventEmitter();
const watchedRevisions = new Map();
let revisionsChangedAt = 1;

function isFixedRef(ref) {
  return !ref || FIXED_REF.test(ref);
}

// Serves files at a revision as read-only files. Raw bytes (not text), so images open
// in VS Code's image viewer.
const revisionFs = {
  onDidChangeFile: revisionEmitter.event,
  watch(uri) {
    const key = uri.toString();
    watchedRevisions.set(key, uri);
    return { dispose: () => watchedRevisions.delete(key) };
  },
  async stat(uri) {
    const { root, ref, rel } = parseRefUri(uri);
    const size = ref ? Number(await git(root, ['cat-file', '-s', `${ref}:${rel}`]).catch(() => 0)) : 0;
    return { type: vscode.FileType.File, ctime: 0, mtime: isFixedRef(ref) ? 1 : revisionsChangedAt, size };
  },
  // A file that does not exist at the revision reads as empty, so diffs of added files work.
  async readFile(uri) {
    const { root, ref, rel } = parseRefUri(uri);
    if (!ref) return new Uint8Array();
    return git(root, ['cat-file', 'blob', `${ref}:${rel}`], { encoding: 'buffer' }).catch(() => new Uint8Array());
  },
  readDirectory: () => [],
  createDirectory: readOnly,
  writeFile: readOnly,
  delete: readOnly,
  rename: readOnly,
};

function readOnly(uri) {
  throw vscode.FileSystemError.NoPermissions(uri);
}

// Reloads open documents that show HEAD, a branch or a tag, which may have moved.
function refreshRevisions() {
  const open = new Map(watchedRevisions);
  for (const doc of vscode.workspace.textDocuments || []) if (doc.uri.scheme === SCHEME) open.set(doc.uri.toString(), doc.uri);
  const moved = [...open.values()].filter((uri) => !isFixedRef(parseRefUri(uri).ref));
  if (!moved.length) return;
  revisionsChangedAt = Date.now();
  revisionEmitter.fire(moved.map((uri) => ({ type: vscode.FileChangeType.Changed, uri })));
}

// Serves a whole commit as a read-only diff. The path is /<hash>/<short hash>.diff, so the
// tab has a short name.
const commitProvider = {
  async provideTextDocumentContent(uri) {
    const hash = /^\/([0-9a-f]{4,64})\/[0-9a-f]+\.diff$/i.exec(uri.path)?.[1];
    const root = uri.query;
    if (!hash) return undefined;
    const api = await getGitApi();
    if (!commitPreviewRoots.has(root) && !api?.repositories.some((repo) => repo.rootUri.fsPath === root)) return undefined;
    return git(root, ['show', '--no-ext-diff', '--stat', '--patch', '--format=fuller', hash]);
  },
};

const decorationProvider = {
  provideFileDecoration(uri) {
    if (uri.scheme !== STATUS_SCHEME) return undefined;
    const s = uri.query;
    return {
      badge: s,
      tooltip: STATUS_LABEL[s],
      color: STATUS_COLOR[s] ? new vscode.ThemeColor(STATUS_COLOR[s]) : undefined,
    };
  },
};

let gitMissingShown = false;

// Returns undefined (instead of throwing) when the Git extension is missing or disabled,
// or Git itself is not installed, so activation never fails.
async function getGitApi() {
  if (gitApi) return gitApi;
  const ext = vscode.extensions.getExtension('vscode.git');
  if (!ext) return undefined;
  try {
    const exports = ext.isActive ? ext.exports : await ext.activate();
    if (exports && exports.enabled === false) {
      notifyGitUnavailable(exports);
      return undefined;
    }
    gitApi = exports.getAPI(1);
    return gitApi;
  } catch {
    notifyGitUnavailable();
    return undefined;
  }
}

function notifyGitUnavailable(exports) {
  if (gitMissingShown) return;
  gitMissingShown = true;
  exports?.onDidChangeEnablement?.((enabled) => {
    if (!enabled) return;
    vscode.window.showInformationMessage('Git is available now. Reload the window to start Git Compass.', 'Reload Window').then((pick) => {
      if (pick) vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  });
  vscode.window.showWarningMessage('Git Compass needs Git. Install Git, or turn on the "git.enabled" setting, then reload the window.');
}

const AUTH_ERROR = /terminal prompts disabled|could not read (?:username|password)|authentication failed|permission denied \(publickey|askpass|invalid username or password/i;

// Our git processes cannot show VS Code's sign-in prompt. When a fetch or push fails
// for lack of credentials (common in Remote SSH and WSL), retry it through the Git
// extension, which can ask the user.
async function remote(root, args, viaGitExtension, run = git) {
  try {
    return await run(root, args);
  } catch (e) {
    const repo = gitApi?.getRepository(vscode.Uri.file(root));
    if (!repo || !AUTH_ERROR.test(e.message)) throw e;
    await viaGitExtension(repo);
    return '';
  }
}

async function fetchRef(root, ref, run = git) {
  if (String(ref).startsWith('-')) throw new Error(`Refusing to fetch "${ref}": it looks like a git option.`);
  const name = await remoteName(root);
  return remote(root, ['fetch', '--end-of-options', name, ref], (repo) => repo.fetch({ remote: name, ref }), run);
}

const remoteCache = new Map();

// The main remote: origin when there is one, otherwise the only remote, the one the
// current branch tracks, or the first one.
async function remoteName(root) {
  if (remoteCache.has(root)) return remoteCache.get(root);
  const names = await remoteNames(root);
  if (!names.length) return 'origin';
  let name = names.includes('origin') ? 'origin' : names[0];
  if (name !== 'origin' && names.length > 1) {
    const branch = (await git(root, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim();
    const tracked = branch ? (await git(root, ['config', '--get', `branch.${branch}.remote`]).catch(() => '')).trim() : '';
    if (names.includes(tracked)) name = tracked;
  }
  remoteCache.set(root, name);
  mainRemotes.add(name);
  return name;
}

// The commit a branch points at on a remote, or '' when the remote does not have it. The
// full ref name matters: "login" alone would also match "fix/login".
async function remoteSha(root, remoteOrUrl, branch) {
  const out = await git(root, ['ls-remote', '--exit-code', remoteOrUrl, `refs/heads/${branch}`]).catch(() => '');
  return out.split('\t')[0].trim();
}

async function remoteNames(root) {
  return (await git(root, ['remote']).catch(() => '')).split('\n').filter(Boolean);
}

// Where git would push a branch: its own push remote (the GitHub CLI records a contributor's
// fork there), then remote.pushDefault, then the remote it tracks under the same name, and
// otherwise the main remote.
async function pushTarget(root, branch) {
  const read = async (key) => (await git(root, ['config', '--get', key]).catch(() => '')).trim();
  const [main, names, own, pushDefault, tracked, merge] = await Promise.all([
    remoteName(root),
    remoteNames(root),
    read(`branch.${branch}.pushRemote`),
    read('remote.pushDefault'),
    read(`branch.${branch}.remote`),
    read(`branch.${branch}.merge`),
  ]);
  if (/^refs\/(?:pull|merge-requests)\//.test(merge)) throw new Error(`${branch} comes from a fork you cannot push to. Ask the author to allow edits from maintainers, or push your work as a new branch.`);
  const pushRemote = own || pushDefault;
  if (!pushRemote) return tracked !== main && names.includes(tracked) && merge === `refs/heads/${branch}` ? { remote: tracked, ref: branch, label: tracked } : { remote: main, ref: branch, label: main };
  if (pushRemote === main) return { remote: main, ref: branch, label: main };
  const name = merge.replace(/^refs\/heads\//, '');
  // Tracking the push remote itself, by address or as "<owner>/<name>", is how the GitHub CLI
  // sets up a pull request. Any other difference in name means the branch it started from.
  const isRequest = tracked === pushRemote && name && (!names.includes(pushRemote) || branch.endsWith(`/${name}`));
  return { remote: pushRemote, ref: isRequest ? name : branch, fork: true, label: pushRemote.replace(/\/\/[^@/]+@/, '//') };
}

// A branch name, or its full ref when a tag has the same name (git would pick the tag).
async function branchRef(root, name, full = `refs/heads/${name}`) {
  return (await refExists(root, `refs/tags/${name}`)) ? full : name;
}

function repoForUri(uri) {
  if (!gitApi || !uri) return undefined;
  if (uri.scheme === SCHEME) return gitApi.getRepository(vscode.Uri.file(parseRefUri(uri).root));
  return uri.scheme === 'file' ? gitApi.getRepository(uri) : undefined;
}

let lastRoot;

// The repository of the active editor. A webview (graph, pull request form) or a file
// outside any repository has none, so stay on the last one instead of jumping to the first.
function activeRepo() {
  if (!gitApi) return undefined;
  const repo =
    repoForUri(vscode.window.activeTextEditor?.document.uri) || gitApi.repositories.find((r) => r.rootUri.fsPath === lastRoot) || gitApi.repositories[0];
  lastRoot = repo?.rootUri.fsPath;
  return repo;
}

function requireRepo() {
  const repo = activeRepo();
  if (!repo) throw new Error('No git repository is open.');
  return repo.rootUri.fsPath;
}

function targetFile(arg) {
  const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
  if (uri?.scheme === SCHEME) {
    const { root, rel } = parseRefUri(uri);
    return { uri: fileUri(root, rel), root, rel };
  }
  if (!uri || uri.scheme !== 'file') throw new Error('Open a file from the repository first.');
  const repo = gitApi?.getRepository(uri);
  if (!repo) throw new Error('This file is not in a git repository.');
  const root = repo.rootUri.fsPath;
  return { uri, root, rel: toRel(root, uri.fsPath) };
}

function currentBranch(root) {
  const repo = gitApi?.repositories.find((r) => samePath(r.rootUri.fsPath, root));
  const head = repo?.state.HEAD;
  return head?.name || (head?.commit ? `detached @ ${head.commit.slice(0, 7)}` : 'HEAD');
}

async function refExists(root, ref) {
  try {
    await git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function resolveBases(root) {
  if (baseCache.has(root)) return baseCache.get(root);
  const remoteId = await remoteName(root);
  const bases = [];
  const configured = config().get('baseBranches', []);
  for (const name of configured.length ? configured : [await defaultBranch(root, remoteId)].filter(Boolean)) {
    for (const ref of [`${remoteId}/${name}`, name]) {
      if (await refExists(root, ref)) {
        bases.push(ref);
        break;
      }
    }
  }
  // A missing or local-only base can still change (first commit, first push), so only
  // remember bases that are on the remote.
  if (bases.length && bases.every((ref) => ref.startsWith(`${remoteId}/`))) baseCache.set(root, bases);
  return bases;
}

async function defaultBranch(root, remoteId) {
  try {
    return (await git(root, ['symbolic-ref', '--short', `refs/remotes/${remoteId}/HEAD`])).trim().slice(remoteId.length + 1);
  } catch {
    for (const name of ['main', 'master', 'develop']) if ((await refExists(root, `refs/remotes/${remoteId}/${name}`)) || (await refExists(root, name))) return name;
    return undefined;
  }
}

function clearBaseCache() {
  baseCache.clear();
  remoteCache.clear();
}

async function pickRef(root, title) {
  const bases = await resolveBases(root);
  const refs = (await git(root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']))
    .split('\n')
    .filter((r) => r && !r.endsWith('/HEAD'))
    .map((r) => r.replace(/^refs\/(heads|remotes|tags)\//, ''))
    .filter((r) => !bases.includes(r));
  const pick = await vscode.window.showQuickPick(
    [
      ...bases.map((r) => ({ label: r, description: 'base branch' })),
      { label: 'Branches and tags', kind: vscode.QuickPickItemKind.Separator },
      ...refs.map((r) => ({ label: r })),
    ],
    { title, placeHolder: 'Branch, tag or ref' }
  );
  return pick?.label;
}

const IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif)$/i;

function openDiff(left, right, title, options = { preview: true, preserveFocus: true }) {
  // The image viewer cannot show an empty side, so open an added or deleted image on its own.
  if (IMAGE.test(right.path)) {
    const missing = (uri) => uri.scheme === SCHEME && !parseRefUri(uri).ref;
    if (missing(left)) return vscode.commands.executeCommand('vscode.open', right, options, title);
    if (missing(right)) return vscode.commands.executeCommand('vscode.open', left, options, title);
  }
  return vscode.commands.executeCommand('vscode.diff', left, right, title, options);
}

function diffCommitFile(root, commit, change, options) {
  const left = change.status === 'A' ? refUri(root, change.path, '') : refUri(root, change.oldPath, `${commit.hash}^`);
  const right = change.status === 'D' ? refUri(root, change.path, '') : refUri(root, change.path, commit.hash);
  return openDiff(left, right, `${path.basename(change.path)} (${commit.short}^ ↔ ${commit.short})`, options);
}

async function commitFiles(root, hash) {
  // Merge commits are compared with their first parent. This avoids --diff-merges,
  // which needs git 2.31 (Debian 11 and Ubuntu 20.04 ship older versions).
  const parents = (await git(root, ['rev-list', '--parents', '-n', '1', hash, '--'])).trim().split(/\s+/).slice(1);
  const args = parents.length > 1 ? [`${parents[0]}`, hash] : ['--root', hash];
  return parseNameStatus(await git(root, ['diff-tree', '-r', '-M', '--no-commit-id', '--name-status', ...args]));
}

async function showWholeCommit(root, hash) {
  commitPreviewRoots.add(root);
  const uri = vscode.Uri.from({ scheme: COMMIT_SCHEME, path: `/${hash}/${hash.slice(0, 7)}.diff`, query: root });
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: true });
}

const LINK_ICONS = {
  'Open Changes': 'git-compare',
  'Open Previous Revision': 'history',
  'Show Commit': 'git-commit',
  'Copy SHA': 'copy',
};

// Hover card for a commit: who and when, the message, refs and size, then actions.
function commitTooltip(commit, links = []) {
  const md = new vscode.MarkdownString('', true);
  // Only the commands this card links to may run from it.
  md.isTrusted = { enabledCommands: [...new Set(links.map((l) => l.command))] };
  md.appendMarkdown('$(account) **');
  md.appendText(commit.author);
  md.appendMarkdown(`** · ${commit.date}`);
  if (commit.iso) md.appendMarkdown(` · _${new Date(commit.iso).toLocaleString()}_`);
  md.appendMarkdown('\n\n**');
  md.appendText(commit.subject);
  md.appendMarkdown('**');
  if (commit.body) {
    md.appendMarkdown('\n\n');
    md.appendText(commit.body);
  }
  const facts = [`$(git-commit) \`${commit.short}\``];
  if (commit.stats) facts.push(`$(diff) +${commit.stats.additions} −${commit.stats.deletions}`);
  const refs = (commit.refs || []).filter((r) => r && r !== 'HEAD').map((r) => r.replace(/^HEAD -> /, ''));
  if (refs.length) facts.push(`$(tag) ${refs.map((r) => `\`${r}\``).join(' ')}`);
  md.appendMarkdown(`\n\n${facts.join(' &nbsp;·&nbsp; ')}`);
  if (links.length) {
    md.appendMarkdown('\n\n---\n\n');
    md.appendMarkdown(
      links
        .map((l) => {
          const icon = l.icon || LINK_ICONS[l.title];
          return `[${icon ? `$(${icon}) ` : ''}${l.title}](${commandLink(l.command, l.args)} "${l.title}")`;
        })
        .join(' &nbsp;&nbsp; ')
    );
  }
  return md;
}

function commandLink(command, args) {
  return `command:${command}?${encodeURIComponent(JSON.stringify(args ?? []))}`;
}

function onRepoChange(context, listener, delay = 500) {
  let timer;
  const fire = () => {
    clearTimeout(timer);
    timer = setTimeout(listener, delay);
  };
  const watched = new Set();
  const watch = (repo) => {
    if (watched.has(repo)) return;
    watched.add(repo);
    context.subscriptions.push(repo.state.onDidChange(fire));
  };
  gitApi.repositories.forEach(watch);
  context.subscriptions.push(
    gitApi.onDidOpenRepository((repo) => {
      watch(repo);
      fire();
    })
  );
}

function registerShared(context) {
  context.subscriptions.push(
    revisionEmitter,
    vscode.workspace.registerFileSystemProvider(SCHEME, revisionFs, { isReadonly: true, isCaseSensitive: true }),
    vscode.workspace.registerTextDocumentContentProvider(COMMIT_SCHEME, commitProvider),
    vscode.window.registerFileDecorationProvider(decorationProvider)
  );
}

module.exports = {
  SCHEME,
  gitPath,
  gitEnv,
  gitError,
  remote,
  remoteName,
  remoteNames,
  remoteSha,
  pushTarget,
  branchRef,
  fetchRef,
  revisionFs,
  refreshRevisions,
  LOG_FORMAT,
  STATUS_LABEL,
  git,
  parseLog,
  parseNameStatus,
  parseWorktrees,
  logCommits,
  config,
  samePath,
  shortRef,
  toRel,
  fileUri,
  refUri,
  parseRefUri,
  statusUri,
  getGitApi,
  repoForUri,
  activeRepo,
  requireRepo,
  targetFile,
  currentBranch,
  refExists,
  resolveBases,
  clearBaseCache,
  pickRef,
  openDiff,
  diffCommitFile,
  commitFiles,
  showWholeCommit,
  commitTooltip,
  commandLink,
  onRepoChange,
  registerShared,
};
