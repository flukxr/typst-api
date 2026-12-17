import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  TypstAbortError,
  TypstInvalidArgumentError,
  TypstLayoutError,
  TypstLayoutParseError,
  TypstLayoutUnavailableError,
  TypstTimeoutError,
} from "../dist/index.js";
import { validateCreateOptions } from "../dist/client/index.js";
import { resolveLayoutAdapter } from "../dist/commands/layout.js";
import { client, result } from "./helpers/mock-typst.mjs";

const ADAPTER = "typscope-test";

function probe(typst = "0.15.1", format = 1, adapter = "0.1.0") {
  return JSON.stringify({ format, typst, adapter });
}

function layoutJson(overrides = {}) {
  return JSON.stringify({
    format: 1,
    typst: "0.15.1",
    adapter: "0.1.0",
    warnings: [],
    pages: [
      {
        width: 595.28,
        height: 841.89,
        items: [
          { t: "start", elem: "heading", id: "1a", x: 0, y: 0, fields: {} },
          {
            t: "text",
            x: 70.87,
            y: 80,
            w: 30,
            size: 11,
            text: "Hello",
            font: "Libertinus Serif",
            weight: 400,
            style: "normal",
            fill: "#000000",
            lang: "en",
          },
          { t: "end", id: "1a" },
        ],
      },
    ],
    ...overrides,
  });
}

/**
 * A mocked client whose compiler reports `version` and whose layout adapter
 * answers `--version` with `probeOutput` and every other call with `onRun`.
 */
function layoutClient(
  version,
  { probeOutput = probe(), onRun = (args) => result(args, layoutJson()) } = {},
) {
  const typst = client(version, undefined, { layoutExecutable: ADAPTER });
  const calls = [];
  typst.runExecutable = async (executable, args, options) => {
    calls.push({ executable, args, options });
    if (args[0] === "--version") return result(args, probeOutput);
    return await onRun(args, options);
  };
  return { typst, calls };
}

async function unavailable(promise, reason) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof TypstLayoutUnavailableError);
    assert.equal(error.code, "ERR_TYPST_LAYOUT_UNAVAILABLE");
    assert.equal(error.reason, reason);
    return true;
  });
}

test("layout runs the adapter on a file and returns the decoded pages", async () => {
  const { typst, calls } = layoutClient("0.15.1");
  const outcome = await typst.layout("main.typ", {
    root: "docs",
    inputs: { mode: "draft" },
  });
  const run = calls.find((call) => call.args[0] !== "--version");
  assert.ok(run.executable.endsWith(ADAPTER));
  assert.deepEqual(run.args, [
    "--root",
    "docs",
    "--input",
    "mode=draft",
    "main.typ",
  ]);
  assert.equal(outcome.layout.pages.length, 1);
  assert.equal(outcome.layout.pages[0].items[1].text, "Hello");
  assert.equal(outcome.raw, layoutJson());
  assert.equal(outcome.compilerVersion, "0.15.1");
  assert.deepEqual(outcome.adapter, {
    executable: run.executable,
    source: "explicit",
    typstVersion: "0.15.1",
    adapterVersion: "0.1.0",
    format: 1,
  });
  assert.ok(Object.isFrozen(outcome));
});

test("layout passes source input through stdin", async () => {
  const { typst, calls } = layoutClient("0.15.1");
  await typst.layout({ kind: "source", data: "= Hi" });
  const run = calls.find((call) => call.args[0] !== "--version");
  assert.deepEqual(run.args, ["-"]);
  assert.equal(run.options.stdin, "= Hi");
});

test("layout keeps a leading-hyphen path from reading as a flag", async () => {
  const { typst, calls } = layoutClient("0.15.1");
  await typst.layout("-odd.typ");
  const run = calls.find((call) => call.args[0] !== "--version");
  assert.deepEqual(run.args, ["./-odd.typ"]);
});

test("layout probes the adapter once per client", async () => {
  const { typst, calls } = layoutClient("0.15.1");
  await typst.layout("a.typ");
  await typst.layout("b.typ");
  assert.equal(calls.filter((call) => call.args[0] === "--version").length, 1);
});

test("layout without a usable adapter is unavailable, not a crash", async () => {
  const { typst } = layoutClient("0.15.1", { probeOutput: "garbage" });
  await unavailable(typst.layout("main.typ"), "probe");
});

test("an adapter for the neighbouring patch release is refused", async () => {
  for (const [compiler, adapter] of [
    ["0.15.0", "0.15.1"],
    ["0.15.1", "0.15.0"],
    ["0.15.1", "0.15.2"],
    ["0.14.2", "0.15.0"],
  ]) {
    const { typst } = layoutClient(compiler, { probeOutput: probe(adapter) });
    await unavailable(typst.layoutAdapter(), "version-mismatch");
  }
});

test("a prerelease compiler has no matching adapter", async () => {
  const { typst } = layoutClient("0.15.0-rc1", {
    probeOutput: probe("0.15.0"),
  });
  await unavailable(typst.layoutAdapter(), "version-mismatch");
});

test("an adapter with another output format is refused", async () => {
  for (const format of [0, 2]) {
    const { typst } = layoutClient("0.15.1", {
      probeOutput: probe("0.15.1", format),
    });
    await unavailable(typst.layoutAdapter(), "format");
  }
});

test("an adapter whose --version is not understood is refused", async () => {
  for (const probeOutput of ["typscope 0.1.0", "{}", '{"format":1}']) {
    const { typst } = layoutClient("0.15.1", { probeOutput });
    await unavailable(typst.layoutAdapter(), "probe");
  }
});

test("an adapter that cannot be started is refused with the cause", async () => {
  const typst = client("0.15.1", undefined, { layoutExecutable: ADAPTER });
  typst.runExecutable = async () => {
    throw new Error("spawn ENOENT");
  };
  await assert.rejects(typst.layoutAdapter(), (error) => {
    assert.ok(error instanceof TypstLayoutUnavailableError);
    assert.equal(error.reason, "probe");
    assert.equal(error.cause.message, "spawn ENOENT");
    return true;
  });
});

test("a failed probe is not cached", async () => {
  const { typst } = layoutClient("0.15.1", { probeOutput: "garbage" });
  await unavailable(typst.layoutAdapter(), "probe");
  typst.runExecutable = async (executable, args) =>
    result(args, probe("0.15.1"));
  const adapter = await typst.layoutAdapter();
  assert.equal(adapter.typstVersion, "0.15.1");
});

test("the adapter package is used when it matches", async () => {
  const context = {
    cwd: process.cwd(),
    layoutExecutable: undefined,
    version: async () => ({ version: "0.15.1", stableVersion: "0.15.1" }),
    runExecutable: async (executable, args) => result(args, probe("0.15.1")),
  };
  const adapter = await resolveLayoutAdapter(context, {
    loadPackage: () => ({
      adapterPath: "/x/typscope",
      typstVersion: "0.15.1",
    }),
  });
  assert.equal(adapter.source, "package");
  assert.equal(adapter.executable, "/x/typscope");

  await unavailable(
    resolveLayoutAdapter(context, {
      loadPackage: () => ({
        adapterPath: "/x/typscope",
        typstVersion: "0.15.0",
      }),
    }),
    "integrity",
  );
  await unavailable(
    resolveLayoutAdapter(context, { loadPackage: () => ({}) }),
    "probe",
  );
  // Looked for where no package is, so that Node itself reports it missing
  const requireElsewhere = createRequire(join(tmpdir(), "typst-api.js"));
  await unavailable(
    resolveLayoutAdapter(context, {
      loadPackage: () => requireElsewhere("@flukxr/typscope"),
    }),
    "not-installed",
  );
  // A dependency of the package missing is a broken install, not an absent one.
  const broken = Object.assign(new Error("Cannot find module 'other'"), {
    code: "MODULE_NOT_FOUND",
  });
  await unavailable(
    resolveLayoutAdapter(context, {
      loadPackage: () => {
        throw broken;
      },
    }),
    "probe",
  );
});

test("compile errors carry the adapter's diagnostics", async () => {
  const { typst } = layoutClient("0.15.1", {
    onRun: (args) =>
      result(
        args,
        JSON.stringify({
          format: 1,
          typst: "0.15.1",
          adapter: "0.1.0",
          errors: [
            { severity: "error", message: "unknown variable: x", hints: [] },
          ],
          warnings: [],
        }),
        1,
      ),
  });
  await assert.rejects(typst.layout("main.typ"), (error) => {
    assert.ok(error instanceof TypstLayoutError);
    assert.equal(error.code, "ERR_TYPST_LAYOUT");
    assert.equal(error.errors[0].message, "unknown variable: x");
    assert.equal(error.process.exitCode, 1);
    return true;
  });
});

test("a usage failure keeps the raw process evidence", async () => {
  const { typst } = layoutClient("0.15.1", {
    onRun: (args) => result(args, "", 2, "unknown flag"),
  });
  await assert.rejects(typst.layout("main.typ"), (error) => {
    assert.ok(error instanceof TypstLayoutError);
    assert.deepEqual(error.errors, []);
    assert.equal(error.process.stderr.toString(), "unknown flag");
    return true;
  });
});

test("timeouts and aborts keep their own errors", async () => {
  for (const ErrorClass of [TypstTimeoutError, TypstAbortError]) {
    const { typst } = layoutClient("0.15.1", {
      onRun: (args) => {
        throw new ErrorClass("stopped", result(args, "", null));
      },
    });
    await assert.rejects(typst.layout("main.typ"), (error) => {
      assert.ok(error instanceof ErrorClass);
      assert.ok(!(error instanceof TypstLayoutError));
      return true;
    });
  }
});

test("output that is not a format 1 layout is a parse error", async () => {
  for (const stdout of [
    "not json",
    layoutJson({ format: 2 }),
    layoutJson({ pages: "x" }),
    JSON.stringify({ format: 1, pages: [] }),
  ]) {
    const { typst } = layoutClient("0.15.1", {
      onRun: (args) => result(args, stdout),
    });
    await assert.rejects(typst.layout("main.typ"), (error) => {
      assert.ok(error instanceof TypstLayoutParseError);
      assert.equal(error.code, "ERR_TYPST_LAYOUT_PARSE");
      assert.equal(error.rawOutput, stdout);
      return true;
    });
  }
});

test("staged sources are removed on success and on failure", async () => {
  for (const exitCode of [0, 1]) {
    let staged;
    const { typst } = layoutClient("0.15.1", {
      onRun: (args) => {
        staged = args.at(-1);
        assert.ok(existsSync(staged));
        return result(args, exitCode === 0 ? layoutJson() : "{}", exitCode);
      },
    });
    await typst
      .layout({ kind: "source", data: "= Hi", virtualPath: "doc.typ" })
      .catch(() => {});
    assert.equal(existsSync(staged), false);
  }
});

test("layout validates its options before running anything", async () => {
  const { typst, calls } = layoutClient("0.15.1");
  await assert.rejects(
    typst.layout("main.typ", null),
    TypstInvalidArgumentError,
  );
  await assert.rejects(
    typst.layout("main.typ", { root: 1 }),
    TypstInvalidArgumentError,
  );
  assert.equal(calls.filter((call) => call.args[0] !== "--version").length, 0);
});

test("layoutExecutable must be a non-empty string", () => {
  assert.throws(
    () => validateCreateOptions({ layoutExecutable: "" }),
    TypstInvalidArgumentError,
  );
});
