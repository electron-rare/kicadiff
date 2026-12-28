import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../kicadiff", import.meta.url));

const ROOT_ID = "10000000-0000-0000-0000-000000000001";
const CHILD_ID = "10000000-0000-0000-0000-000000000002";
const LEAF_ID = "10000000-0000-0000-0000-000000000003";
const CHILD_INSTANCE = "20000000-0000-0000-0000-000000000001";
const LEAF_INSTANCE = "20000000-0000-0000-0000-000000000002";

// Tiny real KiCad schematics: the leaf is empty or contains one dangling
// label. Only the leaf changes, not the root or the intermediate sheet.
function schematic(uuid: string, body = ""): string {
  return `(kicad_sch (version 20250114) (generator "kicadiff-test")
    (uuid "${uuid}") (paper "A4") (lib_symbols)
    ${body}
  )\n`;
}

function sheet(file: string, name: string, uuid: string, parent: string, page: number): string {
  return `(sheet (at 30 30) (size 20 20) (fields_autoplaced yes)
    (stroke (width 0.1524) (type default)) (fill (color 0 0 0 0))
    (uuid "${uuid}")
    (property "Sheetname" "${name}" (at 30 29 0)
      (effects (font (size 1.27 1.27)) (justify left bottom)))
    (property "Sheetfile" "${file}" (at 30 51 0)
      (effects (font (size 1.27 1.27)) (justify left top)))
    (instances (project "root" (path "${parent}" (page "${page}"))))
  )`;
}

function leaf(label?: string): string {
  return schematic(LEAF_ID, label ? `(label "${label}" (at 80 80 0)
    (effects (font (size 1.27 1.27)) (justify left bottom))
    (uuid "30000000-0000-0000-0000-000000000001"))` : "");
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [
    "-c", `core.hooksPath=${os.devNull}`, "-c", "commit.gpgsign=false",
    "-c", "user.name=t", "-c", "user.email=t@t", ...args,
  ], { cwd, env: cleanGitEnv(), encoding: "utf8", stdio: "pipe" });
}

function setup(dir: string, inRepo = true) {
  const root = path.join(dir, "project/root.kicad_sch");
  const child = path.join(dir, "project/nested/child (power).kicad_sch");
  const grandchild = path.join(dir, "shared/leaf.kicad_sch");
  fs.mkdirSync(path.dirname(child), { recursive: true });
  fs.mkdirSync(path.dirname(grandchild), { recursive: true });
  fs.writeFileSync(root, schematic(ROOT_ID,
    sheet("nested/child (power).kicad_sch", "Child", CHILD_INSTANCE, "/" + ROOT_ID, 2)
    + '(sheet_instances (path "/" (page "1")))'));
  fs.writeFileSync(child, schematic(CHILD_ID,
    sheet("../../shared/leaf.kicad_sch", "Leaf", LEAF_INSTANCE,
      "/" + ROOT_ID + "/" + CHILD_INSTANCE, 3)));
  fs.writeFileSync(grandchild, leaf());
  if (inRepo) {
    git(dir, "init", "-q", "--template=", "-b", "main");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "clean hierarchy");
  }
  return { root, child, grandchild };
}

function check(dir: string, ...args: string[]) {
  return spawnSync(CLI, ["check", ...args], {
    cwd: dir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  });
}

function expectNewLabel(result: ReturnType<typeof check>, label: string) {
  expect(result.stdout, result.stderr).toMatch(/\(erc\): \+1 -0/);
  expect(result.stdout).toContain("label_dangling");
  expect(result.stdout).toContain(label);
  expect(result.status).toBe(1);
}

test.describe("kicadiff check: hierarchical ERC", () => {
  let dir: string;
  test.beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kicadiff-erc-hierarchy-")));
  });
  test.afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("working tree: detects a violation in a nested relative sheet", () => {
    const { root, grandchild } = setup(dir);
    fs.writeFileSync(grandchild, leaf("DISK_ONLY"));
    expectNewLabel(check(dir, "HEAD", root), "DISK_ONLY");
    expect(git(dir, "status", "--porcelain").trim()).toBe("M shared/leaf.kicad_sch");
  });

  test("index: uses staged leaf bytes, not the working-tree bytes", () => {
    const { root, grandchild } = setup(dir);
    fs.writeFileSync(grandchild, leaf("STAGED_ONLY"));
    git(dir, "add", "shared/leaf.kicad_sch");
    fs.writeFileSync(grandchild, leaf("DISK_ONLY"));
    const result = check(dir, "--cached", root);
    expectNewLabel(result, "STAGED_ONLY");
    expect(result.stdout).not.toContain("DISK_ONLY");
  });

  test("Git refs: use committed hierarchy even if the child files are absent on disk", () => {
    const { root, child, grandchild } = setup(dir);
    fs.writeFileSync(grandchild, leaf("COMMITTED_ONLY"));
    git(dir, "add", "shared/leaf.kicad_sch");
    git(dir, "commit", "-qm", "new leaf violation");
    fs.unlinkSync(child);
    fs.unlinkSync(grandchild);
    expectNewLabel(check(dir, "HEAD~1", "HEAD", root), "COMMITTED_ONLY");
    const same = check(dir, "HEAD", "HEAD", root);
    expect(same.stdout, same.stderr).toMatch(/\(erc\): \+0 -0 =1/);
    expect(same.status).toBe(0);
  });

  test("a missing staged leaf is an error even if it exists on disk", () => {
    const { root } = setup(dir);
    git(dir, "rm", "--cached", "shared/leaf.kicad_sch");
    const result = check(dir, "--cached", root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("leaf.kicad_sch");
  });

  test("index: follows a staged Sheetfile change, not the live parent", () => {
    const { root, child } = setup(dir);
    const original = fs.readFileSync(child, "utf8");
    fs.writeFileSync(child, original.replace("shared/leaf.kicad_sch", "shared/staged.kicad_sch"));
    fs.writeFileSync(path.join(dir, "shared/staged.kicad_sch"), leaf("STAGED_SHEET"));
    git(dir, "add", ".");
    fs.writeFileSync(child, original);
    expectNewLabel(check(dir, "--cached", root), "STAGED_SHEET");
  });

  test("rejects a cyclic hierarchy rather than recursing forever", () => {
    const { root, child } = setup(dir);
    fs.writeFileSync(child, fs.readFileSync(child, "utf8")
      .replace("../../shared/leaf.kicad_sch", "../root.kicad_sch"));
    const result = check(dir, "HEAD", root);
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("cyclic schematic hierarchy");
  });

  test("rejects absolute Sheetfile paths rather than reading the live tree", () => {
    const { root, child, grandchild } = setup(dir);
    fs.writeFileSync(child, fs.readFileSync(child, "utf8")
      .replace("../../shared/leaf.kicad_sch", grandchild.split(path.sep).join("/")));
    const result = check(dir, "HEAD", root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unsupported Sheetfile");
  });

  test("malformed sheet does not hang the S-expression parser", () => {
    const { root, grandchild } = setup(dir);
    fs.appendFileSync(grandchild, ")");
    const result = check(dir, "HEAD", root);
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unexpected closing parenthesis");
  });

  test("accepts a root schematic reached through a symlinked directory", () => {
    const repo = path.join(dir, "repo");
    const { root, grandchild } = setup(repo);
    fs.writeFileSync(grandchild, leaf("VIA_SYMLINK"));
    const link = path.join(dir, "link");
    fs.symlinkSync(repo, link, "dir");
    expectNewLabel(check(link, "HEAD", path.join(link, path.relative(repo, root))), "VIA_SYMLINK");
  });

  test("working tree outside Git: preserves parent-relative paths", () => {
    const { root, grandchild } = setup(dir, false);
    fs.writeFileSync(grandchild, leaf("NO_REPO"));
    expectNewLabel(check(dir, root), "NO_REPO");
  });
});
