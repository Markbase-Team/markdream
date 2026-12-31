import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentError, VaultAgent, WORK_FILE, type AgentOptions, type AgentResult } from "../agent/agent.ts";
import { FolderMemory } from "../dream/memory-dir.ts";
import { StoppedError } from "../pool.ts";
import { KeyOver, VaultSource, withNothingChanged, type AgentSource, type SourceAddress } from "../sources/vault.ts";
import { Markbase, MarkbaseError, signIn, type Keys, type SignInOptions } from "./account.ts";

// The dream of a vault that is in Markbase, done here by its owner.
//
// Markbase starts the run, and gives a key that reads this vault until the run
// ends. The agent works here, with a model the owner pays for. What it found is
// handed in at the end, and Markbase saves it: a correction to a document is a
// change that a person can reject.

export interface OwnedVault {
  id: string;
  name: string;
}

/** What Markbase says a run did, once it is saved. */
export interface SavedRun {
  changes: { documents: { id: string; title: string }[]; pages: { id: string; title: string }[]; findings: string[] };
}

export interface OwnDreamOptions extends Omit<AgentOptions, "source" | "files"> {
  markbase: Markbase;
  vault: OwnedVault;
  /** Where the work is kept until it is handed in, so that a run that was cut off goes on. */
  folder: string;
  /** Milliseconds before Markbase is asked again when it does not answer. */
  retryMs?: number;
  /** Milliseconds before the first try to go on after the connection was lost. Each wait is twice the last. Defaults to 15 seconds, and about an hour in all. */
  offlineMs?: number;
  /** Told that the connection was lost, and that it goes on by itself. */
  onOffline?: () => void;
}

export interface OwnDream {
  result: AgentResult;
  /** Dollars, what an earlier try of the same run spent included. */
  cost: number;
  saved: SavedRun;
}

/** The run this computer is at. */
interface Going {
  run: string;
  source: SourceAddress;
  /** What was spent before this try. */
  spent: number;
}

const RUN_FILE = "run.json";
/** Tries to go on after the connection was lost, without a document done in between. */
const OFFLINE_TRIES = 8;

/** Whether an error says that this computer reached nobody, as one that slept does, and not that somebody refused. */
export function isOffline(error: Error): boolean {
  const cause = error.cause instanceof Error ? ` ${error.cause.message}` : "";
  return /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ENETDOWN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN)\b|Connection error|Unable to connect|could not be reached/i.test(error.message + cause);
}

/** The person's account and the vaults they own. They sign in when this computer has no key for it, or one that was revoked. */
export async function connect(keys: Keys, options: SignInOptions): Promise<{ markbase: Markbase; vaults: OwnedVault[] }> {
  const { base } = options;
  const kept = await keys.get(base);
  if (kept) {
    const markbase = new Markbase(base, kept);
    try {
      return { markbase, vaults: await ownVaults(markbase) };
    } catch (error) {
      if (!(error instanceof MarkbaseError) || error.status !== 401) throw error;
    }
  }
  const key = await signIn(options);
  await keys.set(base, key);
  const markbase = new Markbase(base, key);
  return { markbase, vaults: await ownVaults(markbase) };
}

/** The vaults an account can dream over: its own. */
async function ownVaults(markbase: Markbase): Promise<OwnedVault[]> {
  const { vaults } = await markbase.ask<{ vaults: (OwnedVault & { role: string })[] }>("GET", "/vaults");
  return vaults.filter((v) => v.role === "owner").map(({ id, name }) => ({ id, name }));
}

/** The one a person means, by its name or its id. With one vault there is nothing to name. */
export function vaultNamed(vaults: readonly OwnedVault[], name: string | undefined): OwnedVault {
  if (vaults.length === 0) throw new Error("This account has no vault of its own. Only a vault's owner can run its dream.");
  const list = vaults.map((v) => `  ${v.name}`).join("\n");
  if (name === undefined) {
    if (vaults.length > 1) throw new Error(`Which vault? Add its name:\n${list}`);
    return vaults[0]!;
  }
  const named = vaults.filter((v) => v.id === name || v.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (named.length === 1) return named[0]!;
  throw new Error(named.length ? `More than one vault is called "${name}". Give its id:\n${named.map((v) => `  ${v.id}`).join("\n")}` : `You own no vault called "${name}". Yours are:\n${list}`);
}

/** Run a vault's dream here, and hand in what it found. One that is stopped hands in what it was through with. */
export async function dreamOwnVault({ markbase, vault, folder, retryMs = 1000, offlineMs = 15_000, onOffline, spent, ...options }: OwnDreamOptions): Promise<OwnDream> {
  const root = join(folder, vault.id);
  // It holds what the documents say, for as long as the run goes on.
  await mkdir(root, { recursive: true, mode: 0o700 });
  const files = new FolderMemory(root);
  const forget = async () => {
    for (const path of await files.list()) await files.remove(path);
  };
  const going = (await goOn(files, retryMs)) ?? (await start(markbase, vault, files));
  const source = new VaultSource(going.source, retryMs);
  const keepSpent = () => files.write(RUN_FILE, JSON.stringify({ ...going, spent: going.spent + spent() }));
  // What it is through with is in its files, so a try begins where the last one was cut off.
  const run = async (over: AgentSource): Promise<AgentResult> => {
    for (let tries = 0, kept = await files.read(WORK_FILE); ; tries++) {
      try {
        return await new VaultAgent({ ...options, spent, source: over, files }).run();
      } catch (error) {
        const now = await files.read(WORK_FILE);
        if (now !== kept) [tries, kept] = [0, now];
        if (!isOffline(error as Error) || tries === OFFLINE_TRIES || options.stopping?.()) throw error;
        await keepSpent();
        onOffline?.();
        await sleep(offlineMs * 2 ** tries);
      }
    }
  };
  let result: AgentResult;
  try {
    result = await run(source).catch((error: Error) => {
      if (error instanceof StoppedError) return run(withNothingChanged(source));
      throw error;
    });
  } catch (error) {
    if (error instanceof AgentError) {
      await source.handIn(going.run, { error: error.message });
      await forget();
    } else if (error instanceof KeyOver) {
      await forget();
      throw new Error("The run was stopped in Markbase, so nothing was saved.");
    } else await keepSpent();
    throw error;
  }
  if (result.endedBy === "model" && result.done.length === 0) {
    const error = `The model did not answer: ${result.failed[0]!.error}`;
    await source.handIn(going.run, { error });
    await forget();
    throw new Error(error);
  }
  const cost = going.spent + spent();
  await keepSpent();
  // Whatever goes wrong from here, the work is still there: the next try hands it in.
  const taken = await source.handIn(going.run, { result, cost });
  await forget();
  if (!taken) throw new Error("Markbase had ended this run already, so what it found was not saved.");
  return { result, cost, saved: await markbase.ask<SavedRun>("GET", `/vaults/${vault.id}/runs/${going.run}`) };
}

/** The run that was cut off here, when its key still works. */
async function goOn(files: FolderMemory, retryMs: number): Promise<Going | null> {
  const kept = await files.read(RUN_FILE);
  if (kept === null) return null;
  const going = JSON.parse(kept) as Going;
  try {
    await new VaultSource(going.source, retryMs).pages();
    return going;
  } catch (error) {
    if (!(error instanceof KeyOver)) throw error;
    await files.remove(RUN_FILE);
    return null;
  }
}

async function start(markbase: Markbase, vault: OwnedVault, files: FolderMemory): Promise<Going> {
  // Work of a run that is over is not this one's.
  await files.remove(WORK_FILE);
  try {
    const { id, source } = await markbase.ask<{ id: string; source: SourceAddress }>("POST", `/vaults/${vault.id}/own-runs`);
    const going = { run: id, source, spent: 0 };
    await files.write(RUN_FILE, JSON.stringify(going));
    return going;
  } catch (error) {
    if (error instanceof MarkbaseError && error.code === "already_running") throw new Error(`A dream of ${vault.name} is running already, here or on another computer. Wait for it, or stop it in Markbase.`);
    throw error;
  }
}
