import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { sqliteAtomic } from "@repo/db/atomic";
import { agents as agentRows } from "@repo/db/schema/agents";
import { events as eventRows } from "@repo/db/schema/events";
import { agentLibraryAccess, libraryEntries } from "@repo/db/schema/library";
import { runs as runRows } from "@repo/db/schema/runs";
import { sessions as sessionRows } from "@repo/db/schema/sessions";
import { workspaces as workspaceRows } from "@repo/db/schema/workspaces";
import type { LibraryAccessGrant } from "@repo/db/shared";
import { migrated } from "@repo/db/test-db";
import { createEventsService } from "@repo/services/events";
import { createLibraryService } from "@repo/services/library";
import {
  type MemoryLibraryBlobs,
  memoryLibraryBlobs,
} from "@repo/services/library/memory";
import { librarySyncScope } from "@repo/services/library/sync-paths";
import { systemClock } from "@repo/services/runs/types";
import type { Principal } from "@repo/services/workspaces";
import { asc, eq } from "drizzle-orm";
import { bytesOf, createFakeVm, type FakeVm, textOf } from "./fake-vm.ts";
import {
  libraryCopyOf,
  libraryStateOf,
  saveWhileHeld,
  stopWhenLost,
  syncLibraryIn,
  syncLibraryOut,
  syncLibraryPaths,
  vmLocalPort,
  vmManifestStore,
  withLibraryLock,
} from "./vm-library-sync.ts";
import {
  type LinuxVm,
  VM_LEGACY_LIBRARY_DIR,
  VM_LIBRARY_DIR,
  VM_LIBRARY_MANIFEST,
} from "./vm-port.ts";
import { linuxVmToolsExtension } from "./vm-tools.ts";

const WORKSPACE = "w1";
const AGENT = "a1";
const START = "2026-10-16T10:00:00.000Z";
const LIBRARY_VM = VM_LIBRARY_DIR;
const AGENT_HOME = { mode: "write", path: "agents/ada" } as const;
const WIKI = { mode: "read", path: "wiki" } as const;
/** The memory folder every sync in adds last, as a read root. */
const MEMORY = { mode: "read", path: "agents/ada/memory" } as const;

/** The roots a run starts with: the home, the wiki and the grants. */
const scope = (grants: LibraryAccessGrant[] = []) =>
  librarySyncScope("ada", grants);

const user: Principal = {
  kind: "user",
  userId: "u1",
  via: "session",
  workspaceId: WORKSPACE,
};

/** The runs of the tests: r1 and r2 act for no person, r-a and r-b act for one each. */
const RUNS: { id: string; onBehalfOfUserId: string | null }[] = [
  { id: "r1", onBehalfOfUserId: null },
  { id: "r2", onBehalfOfUserId: null },
  { id: "r-a", onBehalfOfUserId: "user_a" },
  { id: "r-b", onBehalfOfUserId: "user_b" },
];

const PEOPLE_FILE = "agents/ada/memory/people.md";
const PRIVATE_A = "agents/ada/memory/private/user_a.md";
const PRIVATE_B = "agents/ada/memory/private/user_b.md";

const runAs = (runId: string): Principal => ({
  agentId: AGENT,
  kind: "run",
  runId,
  workspaceId: WORKSPACE,
});

let db: ReturnType<typeof migrated>;
let blobs: MemoryLibraryBlobs;
let service: ReturnType<typeof createLibraryService>;

const bytes = (value: string) => bytesOf(value);
const readText = async (path: string) =>
  new TextDecoder().decode((await service.read(user, path)).bytes);

/** The library calls the sync makes, with the principal bound. */
const opsFor = (principal: Principal) => ({
  list: (dir: string) => service.list(principal, dir),
  listTree: (dir: string) => service.listTree(principal, dir),
  read: (path: string) => service.read(principal, path),
  remove: (path: string, options?: { recursive?: boolean }) =>
    service.remove(principal, path, options),
  stat: (path: string) => service.stat(principal, path),
  write: (path: string, content: Uint8Array, options?: { ifEtag?: string }) =>
    service.write(principal, path, content, options),
});

const libraryPaths = () =>
  db
    .select()
    .from(libraryEntries)
    .where(eq(libraryEntries.workspaceId, WORKSPACE))
    .orderBy(asc(libraryEntries.path))
    .all()
    .map((row) => row.path);

/** The events of one type, oldest first, with their run id and payload. */
const eventsOf = (type: string) =>
  db
    .select()
    .from(eventRows)
    .where(eq(eventRows.type, type))
    .orderBy(asc(eventRows.id))
    .all()
    .map((row) => ({
      payload: JSON.parse(row.payload ?? "{}") as unknown,
      runId: row.runId,
    }));

/** A storage object with the run's get and put, kept in a Map. */
const memoryStorage = () => {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string) => Promise.resolve(values.get(key) as T | undefined),
    put: <T>(key: string, value: T) => {
      values.set(key, value);
      return Promise.resolve();
    },
    values,
  };
};

beforeEach(() => {
  db = migrated();
  blobs = memoryLibraryBlobs();
  const eventsService = createEventsService({
    blobs: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
    db,
  });
  service = createLibraryService({
    atomic: sqliteAtomic(db),
    blobs,
    clock: systemClock,
    db,
    events: eventsService,
  });
  db.insert(workspaceRows)
    .values({
      clerkOrgId: `org_${WORKSPACE}`,
      createdAt: START,
      id: WORKSPACE,
      name: WORKSPACE,
      timezone: "UTC",
    })
    .run();
  db.insert(agentRows)
    .values({
      createdAt: START,
      createdBy: "u1",
      id: AGENT,
      instructions: "",
      model: "m",
      name: "Ada",
      runtime: "fake",
      runtimeConfig: "{}",
      slug: "ada",
      status: "active",
      workspaceId: WORKSPACE,
    })
    .run();
  // Each run has a ui session of its own, opened by the person it acts for.
  for (const run of RUNS) {
    db.insert(sessionRows)
      .values({
        actorId: run.onBehalfOfUserId ?? "u1",
        actorKind: "user",
        agentId: AGENT,
        createdAt: START,
        id: `s_${run.id}`,
        origin: "ui",
        workspaceId: WORKSPACE,
      })
      .run();
    db.insert(runRows)
      .values({
        actorId: "u1",
        actorKind: "user",
        agentId: AGENT,
        createdAt: START,
        id: run.id,
        inputFileIds: "[]",
        inputText: "hi",
        onBehalfOfUserId: run.onBehalfOfUserId,
        outputFileIds: "[]",
        sessionId: `s_${run.id}`,
        status: "running",
        workspaceId: WORKSPACE,
      })
      .run();
  }
});

afterEach(() => {
  mock.restore();
});

test("sync in copies the agent folder and a named library path, and keeps the rest out", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("notes"));
  await service.write(user, "agents/ada/sub/deep.md", bytes("deep"));
  await service.write(user, "shared/brand/logo.md", bytes("logo"));
  await service.write(user, "other/x.md", bytes("x"));
  db.insert(agentLibraryAccess)
    .values({
      agentId: AGENT,
      createdAt: START,
      mode: "read",
      path: "shared/brand",
      workspaceId: WORKSPACE,
    })
    .run();
  const vm = createFakeVm();
  const storage = memoryStorage();

  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope([{ mode: "read", path: "shared/brand" }]),
    slug: "ada",
    storage,
    vm,
  });

  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/notes.md`))).toBe(
    "notes"
  );
  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/sub/deep.md`))).toBe(
    "deep"
  );
  expect(textOf(vm.files.get(`${LIBRARY_VM}/shared/brand/logo.md`))).toBe(
    "logo"
  );
  expect(vm.files.has(`${LIBRARY_VM}/other/x.md`)).toBe(false);
  expect(vm.files.has(VM_LIBRARY_MANIFEST)).toBe(true);
  expect(await libraryStateOf(storage)).toEqual({
    conflicts: [],
    ready: true,
    roots: [AGENT_HOME, WIKI, { mode: "read", path: "shared/brand" }, MEMORY],
  });
});

test("sync in makes the agent folder in the VM even when the library has none", async () => {
  await service.write(user, "shared/brand/logo.md", bytes("logo"));
  const vm = createFakeVm();

  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope([{ mode: "read", path: "shared/brand" }]),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });

  expect(vm.folders.has(`${LIBRARY_VM}/agents/ada`)).toBe(true);
});

test("the local port makes the parent folders of a new file", async () => {
  const vm = createFakeVm();

  await vmLocalPort(vm).write("agents/ada/new/deep/x.md", bytes("x"));

  expect(vm.folders.has(`${LIBRARY_VM}/agents/ada/new/deep`)).toBe(true);
  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/new/deep/x.md`))).toBe(
    "x"
  );
});

test("the local port makes each folder once, however many files go in it", async () => {
  const vm = createFakeVm();
  const made: string[] = [];
  const { mkdir } = vm;
  vm.mkdir = (path, options) => {
    made.push(path);
    return mkdir(path, options);
  };
  const local = vmLocalPort(vm);

  await Promise.all([
    local.write("agents/ada/a.md", bytes("a")),
    local.write("agents/ada/b.md", bytes("b")),
  ]);
  await local.write("agents/ada/c.md", bytes("c"));

  expect(made).toEqual([`${LIBRARY_VM}/agents/ada`]);
  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/c.md`))).toBe("c");
});

test("the local port finds a missing file without a stat, which is slow in the VM", async () => {
  const vm = createFakeVm();
  await vm.mkdir(`${LIBRARY_VM}/agents/ada`, { recursive: true });
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/here.md`, bytes("here"));
  const stats: string[] = [];
  const { stat } = vm;
  vm.stat = (path) => {
    stats.push(path);
    return stat(path);
  };
  const local = vmLocalPort(vm);

  expect(await local.stat("agents/ada/gone.md")).toBeNull();
  expect(await local.stat("agents/bob/gone.md")).toBeNull();
  expect(stats).toEqual([]);
  expect(await local.stat("agents/ada/here.md")).toEqual({
    kind: "file",
    size: 4,
  });
});

test("the local port does not list a symlink", async () => {
  const vm = createFakeVm();
  await vm.mkdir(`${LIBRARY_VM}/agents/ada`, { recursive: true });
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("notes"));
  const withLink: LinuxVm = {
    ...vm,
    list: async (path) => [
      ...(await vm.list(path)),
      { kind: "symlink", name: "link" },
    ],
  };

  expect(await vmLocalPort(withLink).list("agents/ada")).toEqual([
    { kind: "file", name: "notes.md" },
  ]);
});

test("the manifest store ignores bad JSON and keeps only valid entries", async () => {
  const vm = createFakeVm();
  const store = vmManifestStore(vm);

  expect(await store.load()).toEqual([]);
  vm.files.set(VM_LIBRARY_MANIFEST, bytes("{not json"));
  expect(await store.load()).toEqual([]);

  vm.files.set(
    VM_LIBRARY_MANIFEST,
    bytes(
      JSON.stringify([
        { etag: "e1", path: "a.md", sha256: "h1" },
        { etag: "e2", path: 7, sha256: "h2" },
        { path: "b.md", sha256: "h3" },
      ])
    )
  );
  expect(await store.load()).toEqual([
    { etag: "e1", path: "a.md", sha256: "h1" },
  ]);
});

test("sync out sends the agent's edits and new files to the library, once", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("notes"));
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });

  vm.files.set(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("agent edit"));
  await vm.mkdir(`${LIBRARY_VM}/agents/ada/drafts`, { recursive: true });
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/drafts/new.md`, bytes("new"));
  const recordConflict = mock(() => Promise.resolve());
  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict,
    runId: "r1",
    storage,
    vm,
  });
  const writesAfterFirst = eventsOf("library.write").length;

  expect(await readText("agents/ada/notes.md")).toBe("agent edit");
  expect(await readText("agents/ada/drafts/new.md")).toBe("new");
  const runWrites = eventsOf("library.write").filter(
    (event) => event.runId === "r1"
  );
  expect(runWrites.map((event) => event.payload)).toEqual([
    { path: "agents/ada/drafts/new.md", size: 3 },
    { path: "agents/ada/notes.md", size: 10 },
  ]);

  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict,
    runId: "r1",
    storage,
    vm,
  });
  expect(eventsOf("library.write")).toHaveLength(writesAfterFirst);
  expect(recordConflict).not.toHaveBeenCalled();
});

/** Syncs a run in, then has a person and the agent both edit notes.md. */
const editedInBoth = async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  await service.write(user, "agents/ada/notes.md", bytes("person"));
  vm.files.set(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("agent"));
  return { storage, vm };
};

test("a change that lost the race becomes a conflict copy and the library keeps the person's version", async () => {
  const { storage, vm } = await editedInBoth();

  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: (conflict) => service.recordConflict(runAs("r1"), conflict),
    runId: "r1",
    storage,
    vm,
  });

  expect(await readText("agents/ada/notes.md")).toBe("person");
  expect(await readText("agents/ada/notes.md.conflict-r1")).toBe("agent");
  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/notes.md`))).toBe(
    "person"
  );
  expect(eventsOf("library.conflict")).toEqual([
    {
      payload: {
        conflictPath: "agents/ada/notes.md.conflict-r1",
        path: "agents/ada/notes.md",
        runId: "r1",
      },
      runId: "r1",
    },
  ]);
});

test("the next run sees the conflict copy, and a second sync out records no new conflict", async () => {
  const { storage, vm } = await editedInBoth();
  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: (conflict) => service.recordConflict(runAs("r1"), conflict),
    runId: "r1",
    storage,
    vm,
  });

  await syncLibraryIn({
    ops: opsFor(runAs("r2")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  expect(await libraryStateOf(storage)).toEqual({
    conflicts: ["agents/ada/notes.md.conflict-r1"],
    ready: true,
    roots: [AGENT_HOME, WIKI, MEMORY],
  });

  const recordConflict = mock(() => Promise.resolve());
  await syncLibraryOut({
    ops: opsFor(runAs("r2")),
    recordConflict,
    runId: "r2",
    storage,
    vm,
  });
  expect(recordConflict).not.toHaveBeenCalled();
  expect(eventsOf("library.conflict")).toHaveLength(1);
});

test("the next run's prompt lists the conflict copy in the VM's library folder", async () => {
  const { storage, vm } = await editedInBoth();
  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: (conflict) => service.recordConflict(runAs("r1"), conflict),
    runId: "r1",
    storage,
    vm,
  });
  await syncLibraryIn({
    ops: opsFor(runAs("r2")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });

  const [section] =
    linuxVmToolsExtension(() => libraryCopyOf(storage)).sections ?? [];
  const text = await section?.render(undefined as never, BACKGROUND_CONTEXT);

  expect(text).toContain(`${LIBRARY_VM}/agents/ada/notes.md.conflict-r1`);
  expect(text).toContain(
    `${LIBRARY_VM} holds a synced copy of agents/ada (write), wiki (read)`
  );
  expect(
    textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/notes.md.conflict-r1`))
  ).toBe("agent");
});

test("sync in leaves an edit that was not synced out alone", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  vm.files.set(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("local edit"));
  await service.write(user, "agents/ada/notes.md", bytes("v2"));

  await syncLibraryIn({
    ops: opsFor(runAs("r2")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });

  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/notes.md`))).toBe(
    "local edit"
  );
});

test("sync in warns and does not throw when the library fails", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  const failing = {
    ...opsFor(runAs("r1")),
    list: () => Promise.reject(new Error("library down")),
    listTree: () => Promise.reject(new Error("library down")),
  };

  await expect(
    syncLibraryIn({
      ops: failing,
      roots: scope(),
      slug: "ada",
      storage: memoryStorage(),
      vm: createFakeVm(),
    })
  ).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalled();
});

test("the prompt says nothing about a synced copy until a sync in has finished", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  spyOn(console, "warn").mockImplementation(() => undefined);
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: {
      ...opsFor(runAs("r1")),
      list: () => Promise.reject(new Error("down")),
      listTree: () => Promise.reject(new Error("down")),
    },
    roots: scope(),
    slug: "ada",
    storage,
    vm: createFakeVm(),
  });

  expect(await libraryCopyOf(storage)).toBeUndefined();
  // The roots are kept, so the end of the run can still send the agent's files.
  expect((await libraryStateOf(storage))?.roots).toEqual([
    AGENT_HOME,
    WIKI,
    MEMORY,
  ]);
});

test("sync out warns and does not throw when the library fails", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  vm.files.set(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("agent"));
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  const failing = {
    list: () => Promise.reject(new Error("library down")),
    read: () => Promise.reject(new Error("library down")),
    remove: () => Promise.reject(new Error("library down")),
    stat: () => Promise.reject(new Error("library down")),
    write: () => Promise.reject(new Error("library down")),
  };

  await expect(
    syncLibraryOut({
      ops: failing,
      recordConflict: () => Promise.resolve(),
      runId: "r1",
      storage,
      vm,
    })
  ).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalled();
});

test("a conflict that fails to record is warned, and the other conflicts are still recorded", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  await service.write(user, "agents/ada/todo.md", bytes("v1"));
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  await service.write(user, "agents/ada/notes.md", bytes("person"));
  await service.write(user, "agents/ada/todo.md", bytes("person"));
  vm.files.set(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("agent"));
  vm.files.set(`${LIBRARY_VM}/agents/ada/todo.md`, bytes("agent"));
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  const recorded: string[] = [];
  const recordConflict = mock((conflict: { path: string }) => {
    if (recorded.length === 0) {
      recorded.push(`failed ${conflict.path}`);
      return Promise.reject(new Error("event store down"));
    }
    recorded.push(conflict.path);
    return Promise.resolve();
  });

  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict,
    runId: "r1",
    storage,
    vm,
  });

  expect(recordConflict).toHaveBeenCalledTimes(2);
  expect(recorded).toHaveLength(2);
  expect(warn).toHaveBeenCalled();
  expect(await readText("agents/ada/todo.md.conflict-r1")).toBe("agent");
});

test("sync out without stored sync state does nothing", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  const vm = createFakeVm();
  await vm.mkdir(`${LIBRARY_VM}/agents/ada`, { recursive: true });
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("agent"));
  const recordConflict = mock(() => Promise.resolve());
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);

  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict,
    runId: "r1",
    storage: memoryStorage(),
    vm,
  });

  expect(recordConflict).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(await readText("agents/ada/notes.md")).toBe("v1");
  expect(libraryPaths()).toEqual([
    "agents",
    "agents/ada",
    "agents/ada/notes.md",
  ]);
});

const instantSleep = () => Promise.resolve();

test("a sync holds the library lock while it runs and releases it after", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("v1"));
  const vm = createFakeVm();
  const during: (string | null)[] = [];
  const ops = opsFor(runAs("r1"));

  await syncLibraryIn({
    ops: {
      ...ops,
      list: (dir: string) => {
        during.push(vm.libraryLockOwner);
        return ops.list(dir);
      },
      listTree: (dir: string) => {
        during.push(vm.libraryLockOwner);
        return ops.listTree(dir);
      },
    },
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });

  expect(during.length).toBeGreaterThan(0);
  expect(during.every((owner) => owner !== null)).toBe(true);
  expect(vm.libraryLockOwner).toBeNull();
});

test("withLibraryLock makes two syncs take turns", async () => {
  const vm = createFakeVm();
  const order: string[] = [];
  const job = (name: string) => () => {
    order.push(`${name} start`);
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        order.push(`${name} end`);
        resolve();
      }, 5);
    });
  };
  const sleep = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });

  await Promise.all([
    withLibraryLock(vm, job("a"), { sleep, waitMs: 5000 }),
    withLibraryLock(vm, job("b"), { sleep, waitMs: 5000 }),
  ]);

  expect(order).toEqual(["a start", "a end", "b start", "b end"]);
});

test("withLibraryLock gives up while another sync holds the lock", async () => {
  const vm = createFakeVm();
  await vm.lockLibrary("someone else", 60_000);
  const work = mock(() => Promise.resolve("done"));
  let now = 0;

  await expect(
    withLibraryLock(vm, work, {
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return instantSleep();
      },
      waitMs: 1000,
    })
  ).rejects.toThrow("Another sync holds the library lock");

  expect(work).not.toHaveBeenCalled();
  expect(vm.libraryLockOwner).toBe("someone else");
});

test("withLibraryLock releases only its own hold, and also when the work throws", async () => {
  const vm = createFakeVm();

  await expect(
    withLibraryLock(vm, () => Promise.reject(new Error("boom")))
  ).rejects.toThrow("boom");
  expect(vm.libraryLockOwner).toBeNull();

  // A hold taken over by another owner is not released by the old one.
  await withLibraryLock(vm, async () => {
    await vm.unlockLibrary(vm.libraryLockOwner ?? "");
    await vm.lockLibrary("takeover", 60_000);
  });
  expect(vm.libraryLockOwner).toBe("takeover");
});

test("a failed release is warned and does not fail the sync", async () => {
  const vm = createFakeVm();
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  vm.unlockLibrary = () => Promise.reject(new Error("vm gone"));

  await expect(withLibraryLock(vm, () => Promise.resolve(7))).resolves.toBe(7);
  expect(warn).toHaveBeenCalled();
});

test("withLibraryLock renews its hold while a long sync runs", async () => {
  const vm = createFakeVm();
  const renewals: string[] = [];
  const { lockLibrary } = vm;
  vm.lockLibrary = (owner, ttlMs) => {
    renewals.push(owner);
    return lockLibrary(owner, ttlMs);
  };

  await withLibraryLock(
    vm,
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 40);
      }),
    { ttlMs: 15 }
  );

  // One call to take it, at least one more to renew it, all by the same owner.
  expect(renewals.length).toBeGreaterThan(1);
  expect(new Set(renewals).size).toBe(1);
});

const grantReadOnBrand = () =>
  db
    .insert(agentLibraryAccess)
    .values({
      agentId: AGENT,
      createdAt: START,
      mode: "read",
      path: "shared/brand",
      workspaceId: WORKSPACE,
    })
    .run();

test("sync out never sends a change under a read root", async () => {
  await service.write(user, "shared/brand/logo.md", bytes("logo"));
  grantReadOnBrand();
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope([{ mode: "read", path: "shared/brand" }]),
    slug: "ada",
    storage,
    vm,
  });

  vm.files.set(`${LIBRARY_VM}/shared/brand/logo.md`, bytes("edited"));
  await vm.writeFile(`${LIBRARY_VM}/shared/brand/new.md`, bytes("new"));
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/mine.md`, bytes("mine"));
  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: () => Promise.resolve(),
    runId: "r1",
    storage,
    vm,
  });

  expect(await readText("shared/brand/logo.md")).toBe("logo");
  expect(libraryPaths()).not.toContain("shared/brand/new.md");
  expect(await readText("agents/ada/mine.md")).toBe("mine");
});

test("a state saved with plain string roots reads as write roots", async () => {
  const storage = memoryStorage();
  storage.values.set("library-sync", {
    conflicts: [],
    ready: true,
    roots: ["agents/ada", "shared/brand"],
  });

  expect((await libraryStateOf(storage))?.roots).toEqual([
    { mode: "write", path: "agents/ada" },
    { mode: "write", path: "shared/brand" },
  ]);
  expect((await libraryCopyOf(storage))?.roots).toEqual([
    { mode: "write", path: "agents/ada" },
    { mode: "write", path: "shared/brand" },
  ]);
});

test("sync in makes the task folder in the VM and keeps it in the state", async () => {
  const vm = createFakeVm();
  const storage = memoryStorage();

  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    taskFolder: "agents/ada/tasks/r1",
    vm,
  });

  expect(vm.folders.has(`${LIBRARY_VM}/agents/ada/tasks/r1`)).toBe(true);
  expect((await libraryCopyOf(storage))?.taskFolder).toBe(
    "agents/ada/tasks/r1"
  );
});

test("a pull of announced paths copies only those paths inside the roots", async () => {
  await service.write(user, "agents/ada/a.md", bytes("a1"));
  await service.write(user, "agents/ada/b.md", bytes("b1"));
  await service.write(user, "other/x.md", bytes("x1"));
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  await service.write(user, "agents/ada/a.md", bytes("a2"));
  await service.write(user, "agents/ada/b.md", bytes("b2"));
  await service.write(user, "other/x.md", bytes("x2"));

  await syncLibraryPaths({
    ops: opsFor(runAs("r1")),
    paths: ["agents/ada/a.md", "other/x.md"],
    storage,
    vm,
  });

  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/a.md`))).toBe("a2");
  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/b.md`))).toBe("b1");
  expect(vm.files.has(`${LIBRARY_VM}/other/x.md`)).toBe(false);
});

test("a pull of announced paths keeps the roots, the task folder and the conflicts of the other paths", async () => {
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    taskFolder: "agents/ada/tasks/r1",
    vm,
  });
  const before = await libraryStateOf(storage);
  await service.write(user, "agents/ada/a.md", bytes("a1"));

  await syncLibraryPaths({
    ops: opsFor(runAs("r1")),
    paths: ["agents/ada/a.md"],
    storage,
    vm,
  });

  expect(await libraryStateOf(storage)).toEqual(before);
  expect(textOf(vm.files.get(`${LIBRARY_VM}/agents/ada/a.md`))).toBe("a1");
});

test("a pull of announced paths does nothing before the run has synced in", async () => {
  await service.write(user, "agents/ada/a.md", bytes("a1"));
  const vm = createFakeVm();

  await syncLibraryPaths({
    ops: opsFor(runAs("r1")),
    paths: ["agents/ada/a.md"],
    storage: memoryStorage(),
    vm,
  });

  expect(vm.files.has(`${LIBRARY_VM}/agents/ada/a.md`)).toBe(false);
});

test("a push with no wait does nothing and says nothing while another sync holds the lock", async () => {
  await service.write(user, "agents/ada/notes.md", bytes("notes"));
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  vm.files.set(`${LIBRARY_VM}/agents/ada/notes.md`, bytes("edit"));
  await vm.lockLibrary("another-sync", 60_000);

  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: () => Promise.resolve(),
    runId: "r1",
    storage,
    vm,
    waitMs: 0,
  });

  expect(await readText("agents/ada/notes.md")).toBe("notes");
  expect(warn).not.toHaveBeenCalled();

  await vm.unlockLibrary("another-sync");
  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: () => Promise.resolve(),
    runId: "r1",
    storage,
    vm,
    waitMs: 0,
  });
  expect(await readText("agents/ada/notes.md")).toBe("edit");
});

/** Writes one memory file as a person, through the memory service. */
const writeMemoryAs = (userId: string, path: string, text: string) =>
  service.writeMemoryFiles(
    { kind: "user", userId, via: "session", workspaceId: WORKSPACE },
    [{ bytes: bytes(text), path }],
    () => []
  );

/** A shared people file and one private file for each of two people. */
const writeMemory = async () => {
  await writeMemoryAs("user_a", PEOPLE_FILE, "people notes");
  await writeMemoryAs("user_a", PRIVATE_A, "a notes");
  await writeMemoryAs("user_b", PRIVATE_B, "b notes");
};

test("private memory files never enter the copy, whichever person the run acts for", async () => {
  await writeMemory();

  await Promise.all(
    ["r1", "r-a", "r-b"].map(async (runId) => {
      const vm = createFakeVm();
      await syncLibraryIn({
        ops: opsFor(runAs(runId)),
        roots: scope(),
        slug: "ada",
        storage: memoryStorage(),
        vm,
      });

      expect(textOf(vm.files.get(`${LIBRARY_VM}/${PEOPLE_FILE}`))).toBe(
        "people notes"
      );
      expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
      expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_B}`)).toBe(false);
    })
  );
});

test("a pull of announced paths never copies a private memory file, whichever person the run acts for", async () => {
  await writeMemory();

  await Promise.all(
    ["r1", "r-a", "r-b"].map(async (runId) => {
      const vm = createFakeVm();
      const storage = memoryStorage();
      await syncLibraryIn({
        ops: opsFor(runAs(runId)),
        roots: scope(),
        slug: "ada",
        storage,
        vm,
      });
      await writeMemoryAs("user_a", PEOPLE_FILE, "people notes v2");
      await writeMemoryAs("user_a", PRIVATE_A, "a notes v2");
      await writeMemoryAs("user_b", PRIVATE_B, "b notes v2");

      await syncLibraryPaths({
        ops: opsFor(runAs(runId)),
        paths: [PEOPLE_FILE, PRIVATE_A, PRIVATE_B],
        storage,
        vm,
      });

      expect(textOf(vm.files.get(`${LIBRARY_VM}/${PEOPLE_FILE}`))).toBe(
        "people notes v2"
      );
      expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
      expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_B}`)).toBe(false);
    })
  );
});

/** Puts a file in the VM's copy as an earlier sync or a person's edit left it, with its folders. */
const leftoverIn = async (vm: FakeVm, path: string, text: string) => {
  const target = `${LIBRARY_VM}/${path}`;
  await vm.mkdir(target.slice(0, target.lastIndexOf("/")), {
    recursive: true,
  });
  vm.files.set(target, bytes(text));
};

test("a sync in for one run and then another leaves no private memory file in the shared copy", async () => {
  await writeMemory();
  const vm = createFakeVm();

  await syncLibraryIn({
    ops: opsFor(runAs("r-a")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });
  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_B}`)).toBe(false);

  await syncLibraryIn({
    ops: opsFor(runAs("r-b")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });
  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_B}`)).toBe(false);
});

test("a sync in removes a leftover private memory file that has no manifest entry", async () => {
  await writeMemory();
  const vm = createFakeVm();
  await syncLibraryIn({
    ops: opsFor(runAs("r-a")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });
  await leftoverIn(vm, PRIVATE_A, "a edited locally");

  await syncLibraryIn({
    ops: opsFor(runAs("r-b")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });

  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
});

test("a sync in removes a leftover private memory file that was edited locally, manifest entry or not", async () => {
  await writeMemory();
  const vm = createFakeVm();
  await syncLibraryIn({
    ops: opsFor(runAs("r-a")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });
  await leftoverIn(vm, PRIVATE_A, "a edited locally");
  // The manifest knows the file, with a hash the local bytes do not have.
  await vm.writeFile(
    VM_LIBRARY_MANIFEST,
    bytes(
      JSON.stringify([{ etag: "e1", path: PRIVATE_A, sha256: "0".repeat(64) }])
    )
  );

  await syncLibraryIn({
    ops: opsFor(runAs("r-b")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });

  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
});

test("a sync in that times out waiting for the lock still removes a leftover private memory file", async () => {
  await writeMemory();
  spyOn(console, "warn").mockImplementation(() => undefined);
  const vm = createFakeVm();
  await syncLibraryIn({
    ops: opsFor(runAs("r-a")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });
  await leftoverIn(vm, PRIVATE_A, "a edited locally");
  await vm.lockLibrary("another-sync", 60_000);
  const storage = memoryStorage();

  await syncLibraryIn({
    ops: opsFor(runAs("r-b")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
    waitMs: 0,
  });

  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
  expect((await libraryStateOf(storage))?.ready).toBe(false);
});

test("a sync in that fails at the library still removes a leftover private memory file", async () => {
  spyOn(console, "warn").mockImplementation(() => undefined);
  const vm = createFakeVm();
  await leftoverIn(vm, PRIVATE_A, "a edited locally");

  await expect(
    syncLibraryIn({
      ops: {
        ...opsFor(runAs("r-b")),
        list: () => Promise.reject(new Error("down")),
      },
      roots: scope(),
      slug: "ada",
      storage: memoryStorage(),
      vm,
    })
  ).resolves.toBeUndefined();

  expect(vm.files.has(`${LIBRARY_VM}/${PRIVATE_A}`)).toBe(false);
});

test("a sync in rejects when a private memory folder cannot be removed", async () => {
  const vm = createFakeVm();
  await leftoverIn(vm, PRIVATE_A, "a edited locally");
  vm.remove = () => Promise.reject(new Error("disk"));

  await expect(
    syncLibraryIn({
      ops: opsFor(runAs("r-b")),
      roots: scope(),
      slug: "ada",
      storage: memoryStorage(),
      vm,
    })
  ).rejects.toThrow();
});

test("the memory folder is a read root: a local edit to a people file is replaced and never sent back", async () => {
  await writeMemory();
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r-a")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  expect((await libraryStateOf(storage))?.roots).toEqual([
    AGENT_HOME,
    WIKI,
    MEMORY,
  ]);

  vm.files.set(`${LIBRARY_VM}/${PEOPLE_FILE}`, bytes("local edit"));
  await syncLibraryIn({
    ops: opsFor(runAs("r-a")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  expect(textOf(vm.files.get(`${LIBRARY_VM}/${PEOPLE_FILE}`))).toBe(
    "people notes"
  );

  vm.files.set(`${LIBRARY_VM}/${PEOPLE_FILE}`, bytes("local edit"));
  await syncLibraryOut({
    ops: opsFor(runAs("r-a")),
    recordConflict: () => Promise.resolve(),
    runId: "r-a",
    storage,
    vm,
  });
  expect(await readText(PEOPLE_FILE)).toBe("people notes");
});

const LINK_COMMAND = "ln -sfnT";
const linkCalls = (vm: FakeVm) =>
  vm.execCalls.filter((call) => call.command.includes(LINK_COMMAND));

test("every sync links /workspace/library to /library before it touches the copy", async () => {
  const vm = createFakeVm();
  const storage = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage,
    vm,
  });
  expect(linkCalls(vm)).toHaveLength(1);

  // A VM that was up across the move gets its old copy moved before a push or pull reads the new place.
  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: () => Promise.resolve(),
    runId: "r1",
    storage,
    vm,
  });
  await syncLibraryPaths({
    ops: opsFor(runAs("r1")),
    paths: ["agents/ada"],
    storage,
    vm,
  });
  expect(linkCalls(vm)).toHaveLength(3);
});

test("when the link fails, the old copy's private memory files are purged too", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  const vm = createFakeVm();
  vm.onExec = () => ({
    exitCode: 1,
    stderr: "no",
    stdout: "",
    timedOut: false,
    truncated: false,
  });
  const leftover = `${VM_LEGACY_LIBRARY_DIR}/${PRIVATE_A}`;
  await vm.mkdir(leftover.slice(0, leftover.lastIndexOf("/")), {
    recursive: true,
  });
  vm.files.set(leftover, bytes("a notes"));

  await syncLibraryIn({
    ops: opsFor(runAs("r-a")),
    roots: scope(),
    slug: "ada",
    storage: memoryStorage(),
    vm,
  });

  expect(vm.files.has(leftover)).toBe(false);
  warn.mockRestore();
});

/** Two runs of one agent synced into one VM, each with its own task folder. */
const twoRunsInOneVm = async () => {
  await service.write(user, "agents/ada/tasks/r2/old.md", bytes("old"));
  const vm = createFakeVm();
  const first = memoryStorage();
  const second = memoryStorage();
  await syncLibraryIn({
    ops: opsFor(runAs("r1")),
    roots: scope(),
    slug: "ada",
    storage: first,
    taskFolder: "agents/ada/tasks/r1",
    vm,
  });
  await syncLibraryIn({
    ops: opsFor(runAs("r2")),
    roots: scope(),
    slug: "ada",
    storage: second,
    taskFolder: "agents/ada/tasks/r2",
    vm,
  });
  return { first, second, vm };
};

test("sync out does not push another run's task folder, and does not delete its library files", async () => {
  const { first, second, vm } = await twoRunsInOneVm();
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/tasks/r1/out.md`, bytes("mine"));
  await vm.writeFile(
    `${LIBRARY_VM}/agents/ada/tasks/r2/half.md`,
    bytes("half written")
  );
  await vm.remove(`${LIBRARY_VM}/agents/ada/tasks/r2/old.md`);

  await syncLibraryOut({
    ops: opsFor(runAs("r1")),
    recordConflict: () => Promise.resolve(),
    runId: "r1",
    storage: first,
    vm,
  });

  expect(libraryPaths()).toContain("agents/ada/tasks/r1/out.md");
  expect(libraryPaths()).not.toContain("agents/ada/tasks/r2/half.md");
  expect(libraryPaths()).toContain("agents/ada/tasks/r2/old.md");

  // The run that owns the folder still sends its own changes, the delete included.
  await syncLibraryOut({
    ops: opsFor(runAs("r2")),
    recordConflict: () => Promise.resolve(),
    runId: "r2",
    storage: second,
    vm,
  });
  expect(libraryPaths()).toContain("agents/ada/tasks/r2/half.md");
  expect(libraryPaths()).not.toContain("agents/ada/tasks/r2/old.md");
});

test("two syncs out of one VM take turns, and both land", async () => {
  const { first, second, vm } = await twoRunsInOneVm();
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/tasks/r1/a.md`, bytes("a"));
  await vm.writeFile(`${LIBRARY_VM}/agents/ada/tasks/r2/b.md`, bytes("b"));

  await Promise.all([
    syncLibraryOut({
      ops: opsFor(runAs("r1")),
      recordConflict: () => Promise.resolve(),
      runId: "r1",
      storage: first,
      vm,
    }),
    syncLibraryOut({
      ops: opsFor(runAs("r2")),
      recordConflict: () => Promise.resolve(),
      runId: "r2",
      storage: second,
      vm,
    }),
  ]);

  expect(libraryPaths()).toContain("agents/ada/tasks/r1/a.md");
  expect(libraryPaths()).toContain("agents/ada/tasks/r2/b.md");
  expect(vm.libraryLockOwner).toBeNull();
});

test("a renewal that answers false marks the lease lost, and the work is told", async () => {
  const vm = createFakeVm();
  let calls = 0;
  const { lockLibrary } = vm;
  vm.lockLibrary = (owner, ttlMs) => {
    calls += 1;
    return calls === 1 ? lockLibrary(owner, ttlMs) : Promise.resolve(false);
  };
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);

  const held = await withLibraryLock(
    vm,
    (lease) =>
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(lease.held()), 40);
      }),
    { ttlMs: 15 }
  );

  expect(held).toBe(false);
  expect(warn.mock.calls.some((call) => call.join(" ").includes("lost"))).toBe(
    true
  );
});

test("a remote port behind a lost lease refuses writes and deletes, and still reads", async () => {
  const calls: string[] = [];
  const remote = stopWhenLost(
    {
      delete: (path) => {
        calls.push(`delete ${path}`);
        return Promise.resolve();
      },
      list: () => Promise.resolve([]),
      read: () => Promise.resolve(null),
      stat: () => Promise.resolve(null),
      write: (path) => {
        calls.push(`write ${path}`);
        return Promise.resolve({ etag: "e" });
      },
    },
    { held: () => false }
  );

  await expect(remote.write("a.md", bytes("a"))).rejects.toThrow("lease");
  await expect(remote.delete("a.md")).rejects.toThrow("lease");
  await expect(remote.read("a.md")).resolves.toBeNull();
  expect(calls).toEqual([]);
});

test("a follow-up run of the same session still sends its edits to the earlier run's task folder", async () => {
  const { second, vm } = await twoRunsInOneVm();
  await service.write(user, "agents/ada/tasks/r1/report.md", bytes("v1"));
  await syncLibraryPaths({
    ops: opsFor(runAs("r2")),
    paths: ["agents/ada/tasks/r1/report.md"],
    storage: second,
    vm,
  });
  await vm.writeFile(
    `${LIBRARY_VM}/agents/ada/tasks/r1/report.md`,
    bytes("v2 from the follow-up")
  );

  await syncLibraryOut({
    ops: opsFor(runAs("r2")),
    recordConflict: () => Promise.resolve(),
    runId: "r2",
    sessionRunIds: ["r1", "r2"],
    storage: second,
    vm,
  });

  expect(await readText("agents/ada/tasks/r1/report.md")).toBe(
    "v2 from the follow-up"
  );
});

test("a manifest behind a lost lease is not saved, so it cannot overwrite the new holder's", async () => {
  const vm = createFakeVm();
  let held = true;
  const manifest = saveWhileHeld(vmManifestStore(vm), { held: () => held });
  const entry = { etag: "e1", path: "agents/ada/a.md", sha256: "s1" };

  await manifest.save([entry]);
  held = false;
  await expect(manifest.save([])).rejects.toThrow("lease");

  expect(await manifest.load()).toEqual([entry]);
});
