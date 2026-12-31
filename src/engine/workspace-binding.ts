import fs from "node:fs";
import path from "node:path";
import type { SwarmHomePaths } from "../shared/constants.js";
import type { GitWorkspaceBinding, SwarmRecord, WorkspaceBinding, WorkspaceSelection } from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import { canonicalizePath, isPathWithinRoots } from "../shared/paths.js";
import type { SwarmStore } from "../store/swarm-store.js";
import { parseWorktrees } from "./git-worktrees.js";
import { directoryIdentity } from "./storage-workspace.js";

type Git = (args: string[]) => Promise<{ stdout: string }>;
type Checkout = { common: string; gitDir: string; head: string; ref: string };
const same = (a: string, b: string) => !path.relative(a, b);

function deny(message: string, details: Record<string, unknown> = {}): never {
  throw new SwarmError("PERMISSION_DENIED", message, details);
}

// Detect metadata before calling Git. An inaccessible, empty or malformed checkout
// must never turn into a plain writable folder because rev-parse failed.
function checkoutRoot(dir: string): string | undefined {
  for (let root = dir; ; root = path.dirname(root)) {
    if (fs.lstatSync(path.join(root, ".git"), { throwIfNoEntry: false })) return root;
    if (fs.existsSync(path.join(root, "HEAD")) && fs.existsSync(path.join(root, "objects"))) {
      deny("Select a working directory, not a bare repository.", { root });
    }
    if (root === path.dirname(root)) return;
  }
}

export class WorkspaceBinder {
  constructor(
    private readonly paths: SwarmHomePaths,
    private readonly store: SwarmStore,
    private readonly git: Git,
    private readonly ignored: (root: string, rel: string) => Promise<boolean>
  ) {}

  private directory(cwd: string, input: string): string {
    if (!input.trim() || input.includes("\0") || (process.platform === "win32" && /^[a-z]:(?![\\/])/i.test(input))) {
      deny("Expected an absolute local path or a path relative to the original chat.");
    }
    const dir = canonicalizePath(path.resolve(cwd, input));
    if (dir === path.parse(dir).root || dir.split(path.sep).some(part => part.toLowerCase() === ".git") ||
        isPathWithinRoots(dir, [this.paths.homeDir, this.paths.worktreesDir, this.paths.clonesDir])) {
      deny("Select a project directory, not a filesystem root, Git metadata or Swarm-managed storage.", { path: dir });
    }
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      deny("Expected an existing directory. Check the selected path.", { path: dir });
    }
    return dir;
  }

  private async inspect(root: string): Promise<Checkout> {
    const { stdout } = await this.git([
      "-C", root, "rev-parse", "--show-toplevel", "--path-format=absolute",
      "--git-common-dir", "--absolute-git-dir", "HEAD", "--symbolic-full-name", "HEAD"
    ]);
    const [top, common, gitDir, head, ref] = stdout.trimEnd().split(/\r?\n/);
    if (!top || !same(root, top) || !common || !gitDir || !head || !ref) {
      deny("Expected the exact Git checkout root with a commit.", { root });
    }
    return { common: canonicalizePath(common), gitDir: canonicalizePath(gitDir), head, ref };
  }

  private async verify(binding: GitWorkspaceBinding, pinnedHead: boolean, inspected?: Checkout) {
    const target = binding.checkout_path ?? binding.workspace_path;
    const { repo_path: repo, workspace_path: workspace } = binding;
    if (!same(target, this.directory(target, target)) || !same(workspace, this.directory(target, workspace)) ||
        !isPathWithinRoots(workspace, [target]) || checkoutRoot(workspace) !== target) {
      deny("Integration directory moved or was redirected.", { target, workspace });
    }
    const id = binding.checkout_path ? directoryIdentity(workspace) : undefined;
    if (binding.directory_id && binding.directory_id !== id) {
      deny("The selected Git subdirectory changed. Restore the original directory.", { workspace });
    }
    const tree = inspected ?? await this.inspect(target);
    if (!same(path.join(repo, ".git"), tree.common) || same(tree.common, tree.gitDir) ||
        !tree.ref.startsWith("refs/heads/") || tree.ref.startsWith("refs/heads/swarm/")) {
      deny("Expected a linked project worktree on its own local branch.", { target, repo });
    }
    // A copied .git file is not a registration. Recheck branch ownership on every dispatch.
    const { stdout } = await this.git(["-C", repo, "worktree", "list", "--porcelain", "-z"]);
    const owners = parseWorktrees(stdout).filter(entry => entry.ref === tree.ref);
    if (owners.length !== 1 || !same(target, owners[0].root) || owners[0].head !== tree.head) {
      deny("Integration requires a registered worktree with an exclusive branch.",
        { target, branch: tree.ref, checkouts: owners.map(entry => entry.root) });
    }
    const branch = tree.ref.slice("refs/heads/".length);
    if (binding.git_branch !== branch || (pinnedHead && binding.base_commit !== tree.head)) {
      deny("Integration checkout changed. Restore the expected branch before continuing.",
        { expected: binding, actual: { branch, head: tree.head } });
    }
    if (id && directoryIdentity(workspace) !== id) deny("The selected Git subdirectory changed during binding.", { workspace });
    return id ? { ...binding, directory_id: id } : binding;
  }

  private async create(swarm: SwarmRecord, repo: string, head: string, relative: string) {
    const pending = swarm.pendingBinding;
    const base = pending?.base_commit ?? head;
    if (relative) {
      const spec = base + ":" + relative.split(path.sep).join("/");
      const type = await this.git(["-C", repo, "cat-file", "-t", spec]).catch(() => null);
      if (type?.stdout.trim() !== "tree") {
        deny("The selected subdirectory must exist in the committed Git tree. No files were copied.", { repo, relative, base });
      }
    }

    // Preserve the old location for parent-folder chats. Never require another
    // project's .gitignore to change, and keep integrations outside --purge-data.
    const leaf = "swarm-" + swarm.swarmId.slice(0, 12);
    const local = path.join(swarm.cwd, ".worktrees");
    const external = this.paths.homeDir + "-integrations";
    const localChat = !swarm.repoRoot || ((same(repo, swarm.repoRoot) || isPathWithinRoots(repo, [swarm.cwd])) &&
      await this.ignored(swarm.cwd, ".worktrees/" + leaf));
    const parent = pending ? path.dirname(pending.checkout_path ?? pending.workspace_path)
      : localChat && !isPathWithinRoots(local, [this.paths.homeDir]) ? local : external;
    const target = path.join(parent, leaf);
    const receipt: GitWorkspaceBinding = {
      repo_path: repo, workspace_path: path.join(target, relative),
      ...(relative ? { checkout_path: target } : {}),
      git_branch: "swarm-integration/" + swarm.swarmId, base_commit: base
    };
    if (pending && ((!same(parent, local) && !same(parent, external)) ||
        !same(pending.workspace_path, receipt.workspace_path) || pending.git_branch !== receipt.git_branch)) {
      deny("Retry the original automatic bind.", { ...pending });
    }

    if (!same(path.dirname(parent), canonicalizePath(path.dirname(parent))) ||
        isPathWithinRoots(parent, [this.paths.homeDir])) deny("Integration parent is redirected or managed.", { parent });
    // Different teams may be the first to use this parent at the same time.
    try {
      fs.mkdirSync(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const st = fs.lstatSync(parent);
    if (!st.isDirectory() || st.isSymbolicLink()) deny("Expected a local integration directory, not a link.", { parent });
    const occupied = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!same(parent, canonicalizePath(parent)) || (occupied && !pending)) {
      deny("Integration path is occupied or redirected.", { target });
    }
    // Reserve before the non-transactional Git operation. A retry never replaces files.
    if (!pending) this.store.reserveBinding(swarm.swarmId, receipt);
    if (!occupied) await this.git(["-C", repo, "worktree", "add", "-b", receipt.git_branch, target, base]);
    return this.verify(pending ?? receipt, true);
  }

  public async resolve(swarm: SwarmRecord, input: WorkspaceSelection): Promise<WorkspaceBinding> {
    const { repo_path: repoPath, worktree_path: worktreePath, workspace_path: workspacePath } = input;
    if (Boolean(workspacePath) === Boolean(repoPath || worktreePath)) {
      throw new SwarmError("INVALID_NAME", "Use workspace_path alone or repo_path and/or worktree_path.");
    }
    const previous = swarm.binding;
    const pending = swarm.pendingBinding;
    try {
      const selected = this.directory(swarm.cwd, (workspacePath ?? worktreePath ?? repoPath)!);
      const root = workspacePath ? checkoutRoot(selected) : selected;
      if (!root) {
        const id = directoryIdentity(selected);
        if (pending || (previous && (previous.kind !== "directory" ||
            !same(previous.workspace_path, selected) || previous.directory_id !== id))) {
          deny("The bound directory changed. Restore the original directory before continuing.", { path: selected });
        }
        return previous ?? { kind: "directory", workspace_path: selected, directory_id: id };
      }
      const source = await this.inspect(root);
      const linked = !same(source.common, source.gitDir);
      const repo = this.directory(swarm.cwd, repoPath ?? path.dirname(source.common));
      if (!same(path.join(repo, ".git"), source.common) || (worktreePath && !linked) || (!linked && !same(root, repo))) {
        deny("Select the exact primary repository or a registered linked worktree of that repository.", { repo, root });
      }
      const relative = path.relative(root, selected);
      if (pending && (linked || !same(pending.repo_path, repo))) deny("Retry the original automatic bind.", { ...pending });
      if (previous) {
        const integration = previous.checkout_path ?? previous.workspace_path;
        if (previous.kind === "directory" || !same(previous.repo_path, repo) ||
            (linked && !same(integration, root)) ||
            !same(previous.workspace_path, path.join(integration, relative))) {
          deny("This team is already bound.", { ...previous });
        }
        return await this.verify(previous, false, linked ? source : undefined);
      }
      if (!linked) return await this.create(swarm, repo, source.head, relative);
      return await this.verify({
        repo_path: repo, workspace_path: selected, ...(relative ? { checkout_path: root } : {}),
        git_branch: source.ref.slice("refs/heads/".length), base_commit: source.head
      }, true, source);
    } catch (error) {
      if (error instanceof SwarmError) throw error;
      throw new SwarmError("PERMISSION_DENIED", "Could not bind the workspace: " + (error as Error).message,
        { repo_path: repoPath, worktree_path: worktreePath, workspace_path: workspacePath });
    }
  }
}
