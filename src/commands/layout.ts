import { createRequire } from "node:module";
import * as path from "node:path";
import { checkPathShorthand } from "./inputs.js";
import {
  buildRunOptions,
  normaliseCompileInput,
  prepareInputPath,
  requireWorldCapabilities,
  validateInput,
  validateRecord,
  validateRunOptionsObject,
  validateWorldOptions,
  worldArgs,
} from "./shared.js";
import {
  TypstLayoutError,
  TypstLayoutParseError,
  TypstLayoutUnavailableError,
  type TypstLayoutDiagnostic,
} from "../core/errors.js";
import type { TypstProcessResult } from "../core/process.js";
import { withTemporaryScope } from "../core/temp.js";
import { compareExactStableVersions } from "../core/version.js";
import type {
  CompileInput,
  ExactTypstVersion,
  LayoutAdapterInfo,
  LayoutOptions,
  LayoutResult,
  RunOptions,
  TypstLayout,
  TypstVersionInfo,
} from "../types/public.js";

/** The npm package that ships the layout adapter, one release per Typst release. */
export const LAYOUT_PACKAGE_NAME = "@flukxr/typscope";

/** The only output format this release reads. */
const LAYOUT_FORMAT = 1;

const REQUIRE = createRequire(import.meta.url);

export interface LayoutContext {
  readonly cwd: string;
  /** The adapter configured on the client, if any. */
  readonly layoutExecutable: string | undefined;
  version(): Promise<TypstVersionInfo>;
  /** Run an executable other than the compiler with the client's settings. */
  runExecutable(
    executable: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<TypstProcessResult>;
}

/** Test seam: how the adapter package is loaded. */
export interface LayoutAdapterDependencies {
  readonly loadPackage?: () => unknown;
}

/**
 * Find the layout adapter for the client's compiler: the configured one, or
 * the one `@flukxr/typscope` ships. It must report, in its `--version`, a
 * Typst release exactly equal to the compiler's and an output format this
 * release reads; anything else is unavailable rather than guessed at.
 */
export async function resolveLayoutAdapter(
  context: LayoutContext,
  dependencies: LayoutAdapterDependencies = {},
): Promise<LayoutAdapterInfo> {
  const version = await context.version();
  const compilerVersion = version.version;

  let executable: string;
  let source: LayoutAdapterInfo["source"];
  let declared: string | undefined;
  if (context.layoutExecutable !== undefined) {
    executable = path.resolve(context.cwd, context.layoutExecutable);
    source = "explicit";
  } else {
    let loaded: unknown;
    try {
      loaded = (
        dependencies.loadPackage ?? (() => REQUIRE(LAYOUT_PACKAGE_NAME))
      )();
    } catch (error) {
      if (isPackageMissing(error)) {
        throw new TypstLayoutUnavailableError(
          "not-installed",
          `No layout adapter is configured and ${LAYOUT_PACKAGE_NAME} is not installed.`,
          compilerVersion,
        );
      }
      throw new TypstLayoutUnavailableError(
        "probe",
        `Unable to load ${LAYOUT_PACKAGE_NAME}: ${error instanceof Error ? error.message : String(error)}`,
        compilerVersion,
        { cause: error },
      );
    }
    const launcher = launcherOf(loaded);
    if (launcher === undefined) {
      throw new TypstLayoutUnavailableError(
        "probe",
        `${LAYOUT_PACKAGE_NAME} does not expose adapterPath and typstVersion.`,
        compilerVersion,
      );
    }
    executable = launcher.adapterPath;
    declared = launcher.typstVersion;
    source = "package";
  }

  let probe: TypstProcessResult;
  try {
    probe = await context.runExecutable(executable, ["--version"], {
      cwd: context.cwd,
    });
  } catch (error) {
    throw new TypstLayoutUnavailableError(
      "probe",
      `The layout adapter ${executable} could not be run.`,
      compilerVersion,
      { cause: error, adapter: { executable } },
    );
  }
  const reported = probeOf(probe);
  if (reported === undefined) {
    throw new TypstLayoutUnavailableError(
      "probe",
      `The layout adapter ${executable} did not report its version.`,
      compilerVersion,
      { adapter: { executable, probe } },
    );
  }
  const adapter = { executable, probe, ...reported };
  if (declared !== undefined && !sameRelease(declared, reported.typstVersion)) {
    throw new TypstLayoutUnavailableError(
      "integrity",
      `${LAYOUT_PACKAGE_NAME} declares Typst ${declared}, but its adapter reports ${reported.typstVersion}.`,
      compilerVersion,
      { adapter },
    );
  }
  if (
    version.version !== version.stableVersion ||
    !sameRelease(reported.typstVersion, version.stableVersion)
  ) {
    throw new TypstLayoutUnavailableError(
      "version-mismatch",
      `The layout adapter embeds Typst ${reported.typstVersion}, but the compiler is ${compilerVersion}.`,
      compilerVersion,
      { adapter },
    );
  }
  if (reported.format !== LAYOUT_FORMAT) {
    throw new TypstLayoutUnavailableError(
      "format",
      `The layout adapter writes format ${String(reported.format)}; this release reads format ${String(LAYOUT_FORMAT)}.`,
      compilerVersion,
      { adapter },
    );
  }
  return Object.freeze({
    executable,
    source,
    typstVersion: reported.typstVersion as ExactTypstVersion,
    adapterVersion: reported.adapterVersion,
    format: LAYOUT_FORMAT,
  });
}

/** Run the layout adapter on a document and decode what it reports. */
export async function layoutCommand(
  context: LayoutContext,
  adapter: LayoutAdapterInfo,
  input: CompileInput,
  options: LayoutOptions = {},
): Promise<LayoutResult> {
  validateRecord(options, "layout options");
  validateRunOptionsObject(options);
  validateWorldOptions(options);
  const normalised = normaliseCompileInput(input);
  validateInput(normalised);
  await checkPathShorthand(input, options.cwd ?? context.cwd);
  const version = adapter.typstVersion;
  requireWorldCapabilities(version, "compile", options);

  return await withTemporaryScope(async (scope) => {
    const staged = await prepareInputPath(
      scope,
      version,
      normalised,
      options.root,
    );
    const world = worldArgs(
      version,
      "compile",
      options,
      staged.root ?? options.root,
    );
    const args = [...world.beforeCommand, ...world.afterCommand, staged.path];
    const processResult = await context.runExecutable(
      adapter.executable,
      args,
      buildRunOptions(options, staged.stdin),
    );
    const raw = processResult.stdout.toString("utf8");
    const failed =
      processResult.exitCode !== 0 ||
      processResult.signal !== null ||
      processResult.timedOut ||
      processResult.aborted;
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (error) {
      if (failed) {
        throw new TypstLayoutError(
          `The layout adapter exited unsuccessfully (exitCode=${String(processResult.exitCode)}, signal=${String(processResult.signal)}).`,
          processResult,
          version,
        );
      }
      throw new TypstLayoutParseError(
        "The layout adapter's output could not be decoded as JSON.",
        processResult,
        version,
        { rawOutput: raw, cause: error },
      );
    }
    if (failed) {
      const errors = diagnosticsOf(decoded, "errors");
      throw new TypstLayoutError(
        errors.length > 0
          ? `The document did not compile: ${errors[0]!.message}`
          : `The layout adapter exited unsuccessfully (exitCode=${String(processResult.exitCode)}, signal=${String(processResult.signal)}).`,
        processResult,
        version,
        { errors },
      );
    }
    if (!isLayout(decoded)) {
      throw new TypstLayoutParseError(
        "The layout adapter's output is not a format 1 layout.",
        processResult,
        version,
        { rawOutput: raw },
      );
    }
    return Object.freeze({
      layout: decoded,
      raw,
      warnings: decoded.warnings,
      process: processResult,
      compilerVersion: version,
      adapter,
    });
  });
}

function isPackageMissing(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ((error as { code?: unknown }).code !== "MODULE_NOT_FOUND") return false;
  // A missing dependency of the package names that dependency instead.
  return new RegExp(
    `Cannot find module ['"]${LAYOUT_PACKAGE_NAME.replace("/", "\\/")}['"]`,
    "u",
  ).test(error.message);
}

function launcherOf(
  value: unknown,
): { adapterPath: string; typstVersion: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { adapterPath, typstVersion } = value as Record<string, unknown>;
  return typeof adapterPath === "string" &&
    adapterPath.length > 0 &&
    typeof typstVersion === "string"
    ? { adapterPath, typstVersion }
    : undefined;
}

/** What the adapter's `--version` reports: `{ format, typst, adapter }`. */
function probeOf(
  probe: TypstProcessResult,
):
  { typstVersion: string; adapterVersion: string; format: number } | undefined {
  if (probe.exitCode !== 0 || probe.signal !== null) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(probe.stdout.toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { format, typst, adapter } = value as Record<string, unknown>;
  if (
    typeof format !== "number" ||
    typeof typst !== "string" ||
    typeof adapter !== "string"
  )
    return undefined;
  return { typstVersion: typst, adapterVersion: adapter, format };
}

/** Whether two strings name the same exact stable release. */
function sameRelease(left: string, right: string): boolean {
  try {
    return compareExactStableVersions(left, right) === 0;
  } catch {
    // Not an exact stable version: never the same release.
    return false;
  }
}

function diagnosticsOf(
  value: unknown,
  key: "errors" | "warnings",
): TypstLayoutDiagnostic[] {
  if (typeof value !== "object" || value === null) return [];
  const list = (value as Record<string, unknown>)[key];
  return Array.isArray(list) ? list.filter(isDiagnostic) : [];
}

function isDiagnostic(value: unknown): value is TypstLayoutDiagnostic {
  if (typeof value !== "object" || value === null) return false;
  const { severity, message, hints } = value as Record<string, unknown>;
  return (
    (severity === "error" || severity === "warning") &&
    typeof message === "string" &&
    Array.isArray(hints)
  );
}

function isLayout(value: unknown): value is TypstLayout {
  if (typeof value !== "object" || value === null) return false;
  const { format, pages, warnings } = value as Record<string, unknown>;
  return (
    format === LAYOUT_FORMAT &&
    Array.isArray(pages) &&
    Array.isArray(warnings) &&
    pages.every(
      (page) =>
        typeof page === "object" &&
        page !== null &&
        Array.isArray((page as Record<string, unknown>).items),
    )
  );
}
