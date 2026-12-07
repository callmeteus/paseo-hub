import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";

/** Inline JSON that names approver plugins loaded on every boot. */
export const APPROVER_PLUGINS_ENVIRONMENT_VARIABLE = "PASEO_HUB_APPROVER_PLUGINS";
/** Path of the JSON file that names the same plugins. Takes over when the inline value is absent. */
export const APPROVER_PLUGINS_FILE_ENVIRONMENT_VARIABLE = "PASEO_HUB_APPROVER_PLUGINS_FILE";

/** How long a successful plugin answer may be reused. Failures are not cached. */
export const APPROVER_PLUGIN_CACHE_TTL_MS = 30_000;

const PLUGIN_NAME = /^[a-z][a-z0-9_-]*$/u;
const PLUGIN_ENTRY = /^([a-z][a-z0-9_-]*):(.+)$/u;

/**
 * The platform of the click. The plugin returns ids for that platform only.
 */
export interface ApproverResolveContext {
  provider: "slack" | "telegram";
}

/**
 * One install-configured resolver.
 *
 * `resolve` returns the platform ids allowed to answer for this argument.
 * It must not treat a failure as an empty success that the caller could
 * confuse with "anyone".
 */
export interface ApproverPlugin {
  resolve(
    argument: string,
    context: ApproverResolveContext,
  ): Promise<readonly string[]> | readonly string[];
}

export class ApproverPluginConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ApproverPluginConfigurationError";
  }
}

export type ApproverLookup = { ok: true; ids: readonly string[] } | { ok: false; reason: string };

interface CacheEntry {
  ids: readonly string[];
  expiresAt: number;
}

const plugins = new Map<string, ApproverPlugin>();
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<readonly string[]>>();
let clock: () => number = () => Date.now();

const pluginSchema = z
  .object({
    name: z.string().regex(PLUGIN_NAME),
    module: z.string().min(1),
  })
  .strict();

const documentSchema = z
  .object({
    plugins: z.array(pluginSchema),
  })
  .strict();

/**
 * Reads `name:argument` when `name` is a plugin id.
 *
 * Other entries stay ids, usernames, or `*`. A plugin-shaped entry is never
 * also matched as a username, so a missing plugin cannot fall open.
 *
 * @param entry - One approver entry from the trigger
 * @returns The plugin and its argument, or undefined when the entry is literal
 */
export function approverPluginReference(
  entry: string,
): { name: string; argument: string } | undefined {
  const match = PLUGIN_ENTRY.exec(entry);
  if (match === null) return undefined;
  const name = match[1];
  const argument = match[2];
  if (name === undefined || argument === undefined) return undefined;
  return { name, argument };
}

/**
 * Loads the plugins declared for this install.
 *
 * Both variables are optional. With neither set, no plugin is registered and
 * a plugin entry on a card cannot match. The inline value wins, and declaring
 * both is an error so a stale file cannot silently shadow the environment.
 *
 * @param environment - Process environment
 * @returns Nothing. Registered plugins stay for the life of the process.
 */
export async function loadConfiguredApproverPlugins(
  environment: Record<string, string | undefined>,
): Promise<void> {
  const inline = nonEmpty(environment[APPROVER_PLUGINS_ENVIRONMENT_VARIABLE]);
  const file = nonEmpty(environment[APPROVER_PLUGINS_FILE_ENVIRONMENT_VARIABLE]);
  if (inline !== undefined && file !== undefined) {
    throw new ApproverPluginConfigurationError(
      `${APPROVER_PLUGINS_ENVIRONMENT_VARIABLE} and ${APPROVER_PLUGINS_FILE_ENVIRONMENT_VARIABLE} cannot both be set`,
    );
  }
  const document =
    inline ??
    (file === undefined
      ? undefined
      : await readFile(file, "utf8").catch((error: unknown) => {
          throw new ApproverPluginConfigurationError(
            `could not read ${APPROVER_PLUGINS_FILE_ENVIRONMENT_VARIABLE}`,
            { cause: error },
          );
        }));
  if (document === undefined) return;
  const parsed = parseConfiguredApproverPlugins(document);
  const seen = new Set<string>();
  for (const plugin of parsed) {
    if (seen.has(plugin.name)) {
      throw new ApproverPluginConfigurationError(
        `approver plugin ${plugin.name} is declared twice`,
      );
    }
    seen.add(plugin.name);
  }
  for (const plugin of parsed) {
    register(plugin.name, await loadPluginModule(plugin.name, plugin.module));
  }
}

/**
 * Parses the declaration document. A malformed entry rejects the whole document.
 *
 * @param document - JSON text or an already parsed value
 * @returns Declared plugins, in declaration order
 */
export function parseConfiguredApproverPlugins(
  document: unknown,
): readonly { name: string; module: string }[] {
  const parsedDocument = typeof document === "string" ? safeJson(document) : document;
  const root = documentSchema.safeParse(parsedDocument);
  if (!root.success) {
    throw new ApproverPluginConfigurationError(
      "approver plugin declaration must be an object with a plugins array of {name, module}",
    );
  }
  return root.data.plugins;
}

/**
 * Asks a plugin who may answer, reusing a successful answer for a short time.
 *
 * An unknown plugin, a thrown error, or an id list that is not an array of
 * strings is `{ ok: false }` and is not cached. The caller must not treat that
 * as permission.
 *
 * @param name - Plugin id from the entry before the first colon
 * @param argument - Text after the first colon
 * @param context - Platform of the click
 * @returns The ids, or why this entry cannot grant access
 */
export async function lookupApproverIds(
  name: string,
  argument: string,
  context: ApproverResolveContext,
): Promise<ApproverLookup> {
  const plugin = plugins.get(name);
  if (plugin === undefined) {
    return { ok: false, reason: `approver plugin ${name} is not registered` };
  }
  try {
    const ids = await loadIds(name, argument, context, plugin);
    return { ok: true, ids };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "approver plugin failed";
    return { ok: false, reason };
  }
}

/**
 * Registers one plugin. The install loader and tests use this.
 *
 * @param name - Id used before the colon in an approver entry
 * @param plugin - Resolver for that id
 * @returns Nothing
 */
export function registerApproverPlugin(name: string, plugin: ApproverPlugin): void {
  register(name, plugin);
}

/** Drops plugins, cached answers, and the test clock. */
export function resetApproverPluginsForTests(): void {
  plugins.clear();
  cache.clear();
  inflight.clear();
  clock = () => Date.now();
}

/**
 * Replaces the clock used for the cache expiry. Tests advance it.
 *
 * @param next - Clock returning epoch milliseconds
 * @returns Nothing
 */
export function setApproverPluginClockForTests(next: () => number): void {
  clock = next;
}

function register(name: string, plugin: ApproverPlugin): void {
  if (!PLUGIN_NAME.test(name)) throw new Error(`invalid approver plugin name: ${name}`);
  if (plugins.has(name)) throw new Error(`approver plugin ${name} is already registered`);
  plugins.set(name, plugin);
}

async function loadIds(
  name: string,
  argument: string,
  context: ApproverResolveContext,
  plugin: ApproverPlugin,
): Promise<readonly string[]> {
  const key = JSON.stringify([context.provider, name, argument]);
  const cached = cache.get(key);
  if (cached !== undefined && cached.expiresAt > clock()) return cached.ids;
  const pending = inflight.get(key);
  if (pending !== undefined) return pending;
  const promise = Promise.resolve()
    .then(() => plugin.resolve(argument, context))
    .then((value) => {
      const ids = normalizeIds(value, name);
      cache.set(key, { ids, expiresAt: clock() + APPROVER_PLUGIN_CACHE_TTL_MS });
      return ids;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, promise);
  return promise;
}

function isIdList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function normalizeIds(value: unknown, name: string): readonly string[] {
  if (!isIdList(value)) {
    throw new Error(`approver plugin ${name} returned an invalid id list`);
  }
  return [...value];
}

async function loadPluginModule(name: string, modulePath: string): Promise<ApproverPlugin> {
  let loaded: unknown;
  try {
    loaded = await import(pathToFileURL(modulePath).href);
  } catch (error) {
    throw new ApproverPluginConfigurationError(`could not load approver plugin ${name}`, {
      cause: error,
    });
  }
  const resolve = exportedResolve(loaded, name);
  if (resolve === undefined) {
    throw new ApproverPluginConfigurationError(
      `approver plugin ${name} module must export resolve`,
    );
  }
  return {
    resolve: (argument, context) =>
      new Promise((done, fail) => {
        try {
          done(resolve(argument, context));
        } catch (error) {
          fail(error);
        }
      }),
  };
}

function exportedResolve(
  loaded: unknown,
  name: string,
):
  | ((
      argument: string,
      context: ApproverResolveContext,
    ) => Promise<readonly string[]> | readonly string[])
  | undefined {
  if (typeof loaded !== "object" || loaded === null || !("resolve" in loaded)) return undefined;
  if (!isResolveFunction(loaded.resolve)) return undefined;
  const resolve = loaded.resolve;
  return (argument, context) => {
    const value = resolve(argument, context);
    if (isIdList(value)) return value;
    if (isPromise(value)) return value.then((resolved) => normalizeIds(resolved, name));
    throw new Error(`approver plugin ${name} returned an invalid id list`);
  };
}

function isResolveFunction(
  value: unknown,
): value is (
  argument: string,
  context: ApproverResolveContext,
) => Promise<readonly string[]> | readonly string[] {
  return typeof value === "function";
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function safeJson(document: string): unknown {
  try {
    return JSON.parse(document);
  } catch (error) {
    throw new ApproverPluginConfigurationError("approver plugin JSON is invalid", {
      cause: error,
    });
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}
