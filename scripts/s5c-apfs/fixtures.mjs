import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access, appendFile, cp, mkdir, open, readdir, realpath, rename, symlink, truncate, unlink, writeFile,
} from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { writeFileAtomic } from "../../dist/atomic-file.js";

const exec = promisify(execFile);
const families = new WeakSet();
const sourceFixture = resolve(import.meta.dirname, "../../fixtures/java-index-v2");
const javaDirectory = "src/main/java/generated";
const large = `${javaDirectory}/LargeSource.java`;
const unicodeLarge = "src/main/java/样例/大型样例.java";
const filterFile = `${javaDirectory}/Filtered.java`;
const xml = "src/main/resources/mapper/ItemMapper.xml";
const changedBranch = "s5c-changed";
const sameTreeBranch = "s5c-same-tree";

function requireIsolatedValidation() {
  if (process.env.JAVA_LSP_ISOLATED_VALIDATION !== "1") {
    throw new Error("S5c fixtures require JAVA_LSP_ISOLATED_VALIDATION=1");
  }
}

async function git(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const { stdout, stderr } = await exec("git", [
    "-C", root,
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.autocrlf=false",
    "-c", "user.name=S5c Fixture",
    "-c", "user.email=s5c@example.invalid",
    "-c", "commit.gpgSign=false",
    ...args,
  ], {
    timeout: 30_000,
    env: { ...env, TWIG_TRACE: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  if (args[0] === "twig") console.log("Twig trace", stderr.trim(), stdout.trim());
  return stdout.trim();
}

export function head(root) {
  return git(root, "rev-parse", "HEAD");
}

function javaSource(packageName, className, byteLength, methodCount = 0) {
  const methods = Array.from({ length: methodCount }, (_, index) => (
    `    int value${index}(int input) {\n`
    + `        int adjusted = input + ${index};\n`
    + "        return adjusted > 0 ? adjusted : 0;\n"
    + "    }\n"
  ));
  const prefix = `package ${packageName};\n\nclass ${className} {\n${methods.join("")}}\n\n/*\n`;
  const suffix = "\n*/\n";
  return prefix + "a".repeat(byteLength - Buffer.byteLength(prefix + suffix)) + suffix;
}

function generatedFile(index) {
  return `${javaDirectory}/Source${String(index).padStart(4, "0")}.java`;
}

async function populate(root, base) {
  await cp(sourceFixture, root, { recursive: true });
  await mkdir(join(root, javaDirectory));
  await mkdir(join(root, "src/main/java/样例"));

  const indices = Array.from({ length: 1024 }, (_, index) => index);
  for (let start = 0; start < indices.length; start += 32) {
    await Promise.all(indices.slice(start, start + 32).map((index) => {
      const file = generatedFile(index);
      const className = `Source${String(index).padStart(4, "0")}`;
      return writeFile(join(root, file), javaSource("generated", className, 4096, 20), { flag: "wx" });
    }));
  }

  await Promise.all([
    writeFile(join(root, large), javaSource("generated", "LargeSource", 256 * 1024), { flag: "wx" }),
    writeFile(join(root, unicodeLarge), javaSource("样例", "大型样例", 256 * 1024), { flag: "wx" }),
    writeFile(join(root, filterFile), 'package generated;\nclass Filtered { String marker = "SmudgeBefore"; }\n', { flag: "wx" }),
    writeFile(join(base, "symlink-target.java"), "class OutsideWorktree {}\n", { flag: "wx" }),
  ]);
}

async function createTwig(root, destination, commit) {
  try {
    await git(root, "twig", "new", "--detach", destination, commit);
    return "twig";
  } catch (error) {
    if (!error.stderr?.includes("'twig' is not a git command")) {
      throw error;
    }
    try {
      await access(destination, constants.F_OK);
    } catch (accessError) {
      if (accessError.code !== "ENOENT") {
        throw accessError;
      }
      const worktrees = await git(root, "worktree", "list", "--porcelain");
      if (!worktrees.split("\n").includes(`worktree ${destination}`)) {
        await git(root, "worktree", "add", "--detach", destination, commit);
        return "git";
      }
    }
    throw error;
  }
}

export async function createFamily(base, seal) {
  requireIsolatedValidation();
  const root = await realpath(base);
  const worktrees = await realpath(join(userInfo().homedir, ".codex/worktrees"));
  if (!root.startsWith(`${worktrees}${sep}`) || (await readdir(root)).length !== 0) {
    throw new Error("S5c fixtures require an empty directory under ~/.codex/worktrees");
  }

  const main = join(root, "main");
  const twig = join(root, "twig");
  const native = join(root, "native");
  await populate(main, root);
  await git(main, "init", "--template=", "--initial-branch=main");
  await git(main, "add", ".");
  await git(main, "commit", "-m", "Create S5c fixture");
  const commit = await head(main);

  const branchFile = generatedFile(10);
  await git(main, "switch", "-c", changedBranch);
  await appendFile(join(main, branchFile), "\n// Changed branch\n");
  await git(main, "add", "--", branchFile);
  await git(main, "commit", "-m", "Change fixture content");
  await git(main, "switch", "-c", sameTreeBranch, commit);
  await git(main, "commit", "--allow-empty", "-m", "Create independent commit with the original tree");
  await git(main, "switch", "main");

  const snapshot = await seal(main);
  const method = await createTwig(main, twig, commit);
  await git(main, "worktree", "add", "--detach", native, commit);
  // Preserve a controlled clone group through all mutations, even on native Git.
  // This sibling is outside both worktrees and never participates in the census.
  await exec("/bin/cp", ["-c", join(main, large), join(root, "control-clone")], { timeout: 5000 });
  const family = Object.freeze({ main, twig, native, commit, large, method, snapshot });
  families.add(family);
  return family;
}

async function overwrite(root, file, byteOffset, text) {
  const bytes = Buffer.from(text);
  const handle = await open(join(root, file), "r+");
  try {
    const { bytesWritten } = await handle.write(bytes, 0, bytes.length, byteOffset);
    if (bytesWritten !== bytes.length) {
      throw new Error(`Short write for ${file}: ${bytesWritten} of ${bytes.length} bytes`);
    }
  } finally {
    await handle.close();
  }
}

export async function* mutations(family) {
  requireIsolatedValidation();
  if (!families.has(family)) {
    throw new Error("S5c mutations require a family created by createFamily");
  }
  const root = family.twig;
  const pathInTwig = (file) => join(root, file);
  const result = (name, ...files) => ({ name, root, files });
  const restore = (file) => git(root, "restore", "--worktree", "--", file);

  await overwrite(root, family.large, 32 * 1024, "b");
  yield result("one-byte", family.large);
  await restore(family.large);

  await overwrite(root, unicodeLarge, 128 * 1024 - 16, "b".repeat(64));
  yield result("partial-write", unicodeLarge);
  await restore(unicodeLarge);

  await unlink(pathInTwig(family.large));
  await exec("/bin/cp", ["-c", join(family.main, family.large), pathInTwig(family.large)], { timeout: 5000 });
  yield { ...result("truncate", family.large), mutate: () => truncate(pathInTwig(family.large), 64 * 1024) };
  await restore(family.large);

  const replaced = generatedFile(0);
  await writeFileAtomic(pathInTwig(replaced), javaSource("generated", "Source0000", 4232, 21));
  yield result("atomic-replace", replaced);
  await restore(replaced);

  const original = generatedFile(1);
  const renamed = `${javaDirectory}/Renamed.java`;
  await rename(pathInTwig(original), pathInTwig(renamed));
  yield result("rename", original, renamed);
  await rename(pathInTwig(renamed), pathInTwig(original));

  const untracked = `${javaDirectory}/Untracked.java`;
  await writeFile(pathInTwig(untracked), "package generated;\nclass Untracked {}\n", { flag: "wx" });
  yield result("untracked", untracked);
  await unlink(pathInTwig(untracked));

  const caseOriginal = generatedFile(2);
  const caseRenamed = `${javaDirectory}/source0002.java`;
  const caseTemporary = `${javaDirectory}/CaseRenameTemporary.java`;
  await rename(pathInTwig(caseOriginal), pathInTwig(caseTemporary));
  await rename(pathInTwig(caseTemporary), pathInTwig(caseRenamed));
  yield result("case-rename", caseOriginal, caseRenamed);
  await rename(pathInTwig(caseRenamed), pathInTwig(caseTemporary));
  await rename(pathInTwig(caseTemporary), pathInTwig(caseOriginal));

  const linkFile = `${javaDirectory}/OutsideWorktree.java`;
  await symlink(resolve(root, "../symlink-target.java"), pathInTwig(linkFile));
  yield result("symlink", linkFile);
  await unlink(pathInTwig(linkFile));

  await appendFile(pathInTwig(xml), "\n<!-- S5c XML edit -->\n");
  yield result("xml-edit", xml);
  await restore(xml);

  // Checkout-index skips an existing file whose stat still matches the index.
  const attributes = pathInTwig(".gitattributes");
  await writeFile(attributes, `/${filterFile} filter=s5c\n`, { flag: "wx" });
  await unlink(pathInTwig(filterFile));
  await git(root, "-c", "filter.s5c.smudge=sed s/SmudgeBefore/SmudgeAfter/g", "-c",
    "filter.s5c.required=true", "checkout-index", "--", filterFile);
  try {
    yield result("checkout-filter", filterFile);
  } finally {
    await unlink(attributes);
    await unlink(pathInTwig(filterFile));
    await git(root, "checkout-index", "--", filterFile);
  }

  await git(root, "switch", changedBranch);
  yield result("branch-change", generatedFile(10));
  await git(root, "switch", sameTreeBranch);
  yield result("other-commit-same-content", generatedFile(10));
  await git(root, "switch", "--detach", family.commit);
}
