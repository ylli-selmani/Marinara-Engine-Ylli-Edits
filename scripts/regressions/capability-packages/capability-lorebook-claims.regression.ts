/**
 * Capability API 1.849: a package that injects some lorebooks itself claims them for a chat, and the Engine's scan
 * skips them however they are attached (global here), the World Maps `current_location` entries included. Claims
 * only apply when the caller passes the chat id, die with the package's registration, and a broken or async
 * resolver claims nothing.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CapabilityLorebookProviderFn,
  CapabilityLorebookContributionEntry,
  CapabilityLorebookProviderRequest,
} from "../../../packages/shared/src/types/capability-runtime.js";
import type { AssemblerInput } from "../../../packages/server/src/services/prompt/assembler.js";

const dir = mkdtempSync(join(tmpdir(), "marinara-lorebook-claims-"));
process.env.DATA_DIR = dir;
process.env.FILE_STORAGE_DIR = join(dir, "storage");
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";

const { getDB, closeDB } = await import("../../../packages/server/src/db/connection.js");
const { createLorebooksStorage } = await import("../../../packages/server/src/services/storage/lorebooks.storage.js");
const { processLorebooks, scopeLorebookScanResultToCharacterContext } =
  await import("../../../packages/server/src/services/lorebook/index.js");
const { resolveLorebookScopeExclusions } =
  await import("../../../packages/server/src/services/lorebook/game-lorebook-scope.js");
const {
  registerCapabilityLorebookClaims,
  collectCapabilityLorebookClaims,
  registerCapabilityLorebookProvider,
  hasCapabilityLorebookProviders,
  collectCapabilityLorebookContributions,
} = await import("../../../packages/server/src/services/capability-packages/capability-lorebook-claims.service.js");
const { registerCapabilityPromptContext } =
  await import("../../../packages/server/src/services/capability-packages/capability-prompt-context.service.js");
const { capabilityPromptLocation, createClaimedLorebookRescan, injectCapabilityContexts } =
  await import("../../../packages/server/src/services/generation/capability-prompt-runtime.js");
const { supportedCapabilityApi } = await import("../../../packages/shared/src/schemas/capability-package.schema.js");
const { assemblePrompt, extractPresetOutletNames } =
  await import("../../../packages/server/src/services/prompt/assembler.js");
const { promptSection } = await import("../fixtures/prompt-helpers.js");

const db = await getDB();
try {
  const lorebooks = createLorebooksStorage(db);
  const create = (name: string) =>
    lorebooks.create({ name, isGlobal: true } as Parameters<typeof lorebooks.create>[0]) as unknown as Promise<{
      id: string;
    }>;
  const managed = await create("Fae Courts");
  const plain = await create("Weather");
  const entry = (lorebookId: string, name: string, keys: string[]) =>
    lorebooks.createEntry({ lorebookId, name, keys, content: `${name} lore.` } as Parameters<
      typeof lorebooks.createEntry
    >[0]) as unknown as Promise<{ id: string }>;
  const court = await entry(managed.id, "Unseelie Court", ["court"]);
  const hall = await entry(managed.id, "Moonlit Hall", []);
  const rain = await entry(plain.id, "Rain", ["court"]);

  const scan = (chatId: string | undefined) => {
    const exclusions = resolveLorebookScopeExclusions("roleplay", {}, { chatId });
    return processLorebooks(db, [{ role: "user", content: "We reach the court." }], null, {
      chatId,
      characterIds: [],
      activeLorebookIds: [],
      // World Maps' current location injects this entry through the same scan.
      forcedEntryIds: [hall.id],
      ...exclusions,
    });
  };

  const before = await scan("chat-1");
  assert.deepEqual(before.activatedEntryIds.sort(), [court.id, hall.id, rain.id].sort(), "nothing claimed yet");

  const seen: unknown[] = [];
  const release = registerCapabilityLorebookClaims(
    "lorebook-manager",
    (request) => {
      seen.push(request);
      return request.chatId === "chat-1" ? [managed.id, ` ${managed.id} `, "", 7 as never] : null;
    },
    "Lorebook Manager",
  );
  const brokenRelease = registerCapabilityLorebookClaims("broken", () => {
    throw new Error("boom");
  });
  const asyncRelease = registerCapabilityLorebookClaims("async", (() =>
    Promise.resolve([plain.id])) as unknown as Parameters<typeof registerCapabilityLorebookClaims>[1]);
  // A rejected promise must be swallowed, not left as an unhandled rejection that crashes the server.
  const rejectingRelease = registerCapabilityLorebookClaims("rejecting", (() =>
    Promise.reject(new Error("late boom"))) as unknown as Parameters<typeof registerCapabilityLorebookClaims>[1]);

  assert.deepEqual(collectCapabilityLorebookClaims({ chatId: "chat-1", chatMode: "roleplay", chatMeta: {} }), {
    lorebookIds: [managed.id],
    byPackage: [{ packageId: "lorebook-manager", packageName: "Lorebook Manager", lorebookIds: [managed.id] }],
  });
  assert.deepEqual(seen.at(-1), { chatId: "chat-1", chatMode: "roleplay", chatMeta: {} });

  const claimed = await scan("chat-1");
  assert.deepEqual(claimed.activatedEntryIds, [rain.id], "claimed book skipped, current_location entry included");

  const otherChat = await scan("chat-2");
  assert.deepEqual(otherChat.activatedEntryIds.sort(), [court.id, hall.id, rain.id].sort(), "claims are per chat");

  assert.deepEqual(
    resolveLorebookScopeExclusions("roleplay", { excludedLorebookIds: ["user-off"] }).excludedLorebookIds,
    ["user-off"],
    "without a chat id (membership checks, includes) claims don't apply",
  );
  assert.deepEqual(
    resolveLorebookScopeExclusions("roleplay", { excludedLorebookIds: ["user-off"] }, { chatId: "chat-1" })
      .excludedLorebookIds,
    ["user-off", managed.id],
    "claims add to the user's own exclusions",
  );

  release();
  brokenRelease();
  asyncRelease();
  rejectingRelease();
  const released = await scan("chat-1");
  assert.deepEqual(released.activatedEntryIds.sort(), [court.id, hall.id, rain.id].sort(), "released with the package");

  // Releasing a stale registration must not remove a newer one for the same package.
  const first = registerCapabilityLorebookClaims("lorebook-manager", () => [managed.id]);
  registerCapabilityLorebookClaims("lorebook-manager", () => [plain.id]);
  first();
  assert.deepEqual(
    collectCapabilityLorebookClaims({ chatId: "chat-1", chatMode: "roleplay", chatMeta: {} }).lorebookIds,
    [plain.id],
  );

  // Fallback: a claiming package whose contributor fails gets its claimed books re-scanned, so no lore is lost.
  const rescan = createClaimedLorebookRescan(db, {
    chatId: "chat-1",
    chatMode: "roleplay",
    chatMeta: {},
    scanMessages: () => [{ role: "user", content: "We reach the court." }],
    characterIds: [],
    activeLorebookIds: [],
    forcedEntryIds: [hall.id, rain.id],
    wrapFormat: "xml",
  });
  const fallbackText = await rescan([managed.id]);
  assert.ok(fallbackText?.startsWith("<world_info>"), String(fallbackText));
  assert.match(fallbackText!, /Unseelie Court lore\./);
  assert.match(fallbackText!, /Moonlit Hall lore\./, "current-location entries of claimed books come back too");
  assert.doesNotMatch(fallbackText!, /Rain lore/, "only the claimed books are re-scanned");

  const releaseClaim = registerCapabilityLorebookClaims("lorebook-manager", () => [managed.id]);
  const request = { chatId: "chat-1", chatMeta: {}, mode: "roleplay", wrapFormat: "xml" as const };
  const systemPrompt = () => [{ role: "system" as const, content: "System." }];
  let rescans = 0;
  const countingRescan = async (ids: string[]) => {
    rescans += 1;
    return rescan(ids);
  };

  const releaseBroken = registerCapabilityPromptContext("lorebook-manager", () => {
    throw new Error("retrieval crashed");
  });
  const brokenMessages = systemPrompt();
  await injectCapabilityContexts(brokenMessages, request, db, new Map(), { rescanClaimedLorebooks: countingRescan });
  assert.equal(rescans, 1);
  assert.match(brokenMessages[0]!.content, /Unseelie Court lore\./, "the failed package's lore is put back");
  releaseBroken();

  const releaseWorking = registerCapabilityPromptContext("lorebook-manager", () => "Compendium picks.");
  const workingMessages = systemPrompt();
  await injectCapabilityContexts(workingMessages, request, db, new Map(), { rescanClaimedLorebooks: countingRescan });
  assert.equal(rescans, 1, "no rescan when the package delivered");
  assert.doesNotMatch(workingMessages[0]!.content, /Unseelie Court lore/);
  assert.match(workingMessages[0]!.content, /Compendium picks\./);
  releaseWorking();

  // 1.849: a contributor sees which message a swipe replaces, and where the chat is on its World Maps map.
  const projection = {
    kind: "owner" as const,
    chatId: "chat-claims",
    ownerMode: "roleplay" as const,
    definitionRevision: 1,
    currentLocationId: "loc-hall",
    breadcrumb: [
      { id: "loc-faerie", name: "Faerie" },
      { id: "loc-hall", name: "Moon Hall" },
    ],
    description: "",
    modelMemory: null,
    referenceImageId: null,
    useReferenceImage: false,
    lorebookEntryIds: ["entry-hall"],
    destinations: [],
    omittedDestinationCount: 0,
  };
  assert.equal(capabilityPromptLocation(null, "roleplay"), null);
  assert.equal(capabilityPromptLocation(projection, "game"), null, "a map from another mode is not this chat's place");
  const location = capabilityPromptLocation(projection, "roleplay");
  assert.deepEqual(location, { locationId: "loc-hall", path: "Faerie > Moon Hall", lorebookEntryIds: ["entry-hall"] });
  const seenRequests: Array<{ regenerateMessageId?: string | null; currentLocation?: unknown }> = [];
  const releaseSeeing = registerCapabilityPromptContext("lorebook-manager", (contextRequest) => {
    seenRequests.push(contextRequest);
    return null;
  });
  await injectCapabilityContexts(
    systemPrompt(),
    { ...request, regenerateMessageId: "msg-7", currentLocation: location },
    db,
    new Map(),
  );
  assert.equal(seenRequests[0]?.regenerateMessageId, "msg-7");
  assert.deepEqual(seenRequests[0]?.currentLocation, location);
  releaseSeeing();
  releaseClaim();

  // 1.850 providers use Engine placement, not a second prompt-context block.
  assert.ok(supportedCapabilityApi.major === 1 && supportedCapabilityApi.minor >= 840);
  const chatId = "placement-chat";
  const meta = { mode: "roleplay", excludedLorebookIds: [] as string[] };
  const releasePlacementClaim = registerCapabilityLorebookClaims("placement", (request) =>
    request.chatId === chatId && request.chatMode === "roleplay" ? [managed.id] : null,
  );
  const seenProviderRequests: CapabilityLorebookProviderRequest[] = [];
  let entries: CapabilityLorebookContributionEntry[] = [];
  const register = (
    handler: CapabilityLorebookProviderFn = (request, context) => {
      assert.equal(context.packageId, "placement");
      assert.equal(context.version, "1.0.0");
      seenProviderRequests.push(request);
      return { entries };
    },
  ) => registerCapabilityLorebookProvider({ packageId: "placement", version: "1.0.0", handler });
  let releaseProvider = register();
  assert.equal(hasCapabilityLorebookProviders(), true);
  const inline = (
    content: string,
    overrides: Partial<CapabilityLorebookContributionEntry> = {},
  ): CapabilityLorebookContributionEntry => ({ lorebookId: managed.id, content, ...overrides });
  const run = (
    wrapFormat: "xml" | "markdown" | "none" = "xml",
    userExcludedLorebookIds = meta.excludedLorebookIds,
    options: Partial<NonNullable<Parameters<typeof processLorebooks>[3]>> = {},
  ) => {
    const scope = resolveLorebookScopeExclusions(
      "roleplay",
      { ...meta, excludedLorebookIds: userExcludedLorebookIds },
      { chatId, regenerateMessageId: "msg-7", currentLocation: location },
    );
    return processLorebooks(db, [{ role: "user", content: "court" }], null, {
      chatId,
      characterIds: [],
      activeLorebookIds: [],
      ...scope,
      wrapFormat,
      resolveContent: (content) => content.replaceAll("{{user}}", "Mari").replaceAll("{{empty}}", ""),
      ...options,
    });
  };

  await lorebooks.updateEntry(rain.id, { order: 20 });
  await lorebooks.updateEntry(court.id, {
    position: 1,
    order: 33,
    depth: 3,
    role: "assistant",
    outletName: "DB Outlet",
    ephemeral: 3,
    sticky: 3,
    images: [{ path: "/api/lorebooks/entry-images/00000000-0000-4000-8000-000000000001.png", caption: "Court" }],
  });
  entries = [
    inline("first {{user}}", { order: 10 }),
    inline("last", { order: 30 }),
    { lorebookId: managed.id, entryId: court.id, content: "heading {{user}}", source: "retrieval", score: 0.9 },
    inline("depth-one", { position: "depth", depth: 0, role: "assistant", groupTag: "memories", order: 1 }),
    inline("depth-two", { position: "depth", depth: 0, role: "assistant", groupTag: "memories", order: 2 }),
    inline("user-depth", { position: "depth", depth: 0, role: "user", groupTag: "memories", order: 3 }),
    inline("outlet {{user}}", { position: "outlet", outletName: "Cast" }),
  ];
  const placed = await run();
  assert.equal(placed.worldInfoBefore, "first Mari\n\nRain lore.\n\nlast", "native and provider order interleave");
  assert.equal(placed.worldInfoAfter, "heading Mari", "DB placement defaults and raw content override");
  assert.equal(placed.outlets.Cast, "outlet Mari");
  assert.equal(placed.depthEntries.length, 2, "same depth/role/tag merges, a different role stays separate");
  assert.deepEqual(
    placed.depthEntries.map(({ depth, role }) => ({ depth, role })),
    [
      { depth: 0, role: "assistant" },
      { depth: 0, role: "user" },
    ],
  );
  assert.match(placed.depthEntries[0]!.content, /<memories>[\s\S]*depth-one[\s\S]*depth-two[\s\S]*<\/memories>/);
  assert.equal(placed.activatedEntries.find(({ id }) => id === court.id)?.source, "retrieval");
  assert.equal(placed.activatedEntries.find(({ id }) => id === court.id)?.score, 0.9);
  assert.equal(placed.imageEntries?.[0]?.id, court.id, "provider entries retain stored images");
  assert.equal(placed.imageEntries?.[0]?.content, "heading Mari");
  assert.deepEqual(
    placed.updatedEntryStateOverrides?.[court.id],
    { ephemeral: 2 },
    "stored provider entries consume per-chat ephemeral state",
  );
  assert.equal(seenProviderRequests.at(-1)?.mode, "roleplay");
  assert.equal(seenProviderRequests.at(-1)?.regenerateMessageId, "msg-7");
  assert.deepEqual(seenProviderRequests.at(-1)?.currentLocation, location);
  const authoritativeScope = resolveLorebookScopeExclusions(
    "roleplay",
    { mode: "game", chatMode: "conversation" },
    { chatId },
  );
  assert.equal(authoritativeScope.capabilityProvider?.mode, "roleplay");
  const authoritative = await run("xml", [], authoritativeScope);
  assert.match(authoritative.worldInfoBefore, /first Mari/, "DB mode wins over stale metadata when collecting claims");
  await collectCapabilityLorebookContributions({
    chatId,
    mode: "roleplay",
    chatMeta: { mode: "game", chatMode: "conversation" },
    characterIds: [],
    activeLorebookIds: [],
    excludedLorebookIds: [],
    scanMessages: [],
  });
  assert.equal(
    seenProviderRequests.at(-1)?.mode,
    "roleplay",
    "explicit mode wins over both conflicting metadata fields",
  );
  assert.equal(
    placed.updatedEntryTimingStates?.[court.id],
    undefined,
    "provider entries don't enter native timing state",
  );
  const storedCourt = (await lorebooks.getEntry(court.id)) as unknown as { content: string };
  assert.equal(storedCourt.content, "Unseelie Court lore.", "stored content is untouched");
  const scoped = scopeLorebookScanResultToCharacterContext(
    placed,
    await lorebooks.listEligibleEntriesByIds([rain.id]),
    { characterId: "reader" },
  );
  assert.equal(scoped.worldInfoAfter, placed.worldInfoAfter, "responder filtering retains provider placement");
  assert.deepEqual(scoped.depthEntries, placed.depthEntries, "responder filtering retains inline entries and groups");

  const section = (id: string, content: string, extra: Partial<AssemblerInput["sections"][number]> = {}) =>
    promptSection({ id, identifier: id, name: id, content, skipWrap: "true", ...extra });
  const sections = [
    section("outlet", "{{ OUTLET :: Cast }} {{outlet::Cast}}"),
    section("disabled", "{{outlet::Disabled}}", { enabled: "false" }),
    section("hidden-group", "{{outlet::Hidden}}", { groupId: "off" }),
    section("before", "", { isMarker: "true", markerConfig: JSON.stringify({ type: "world_info_before" }) }),
    section("after", "", { isMarker: "true", markerConfig: JSON.stringify({ type: "world_info_after" }) }),
    section("history", "", { isMarker: "true", markerConfig: JSON.stringify({ type: "chat_history" }) }),
  ];
  const input: AssemblerInput = {
    db,
    chatId,
    characterIds: [],
    personaName: "Mari",
    personaDescription: "",
    chatMessages: [{ role: "user", content: "court" }],
    preset: {
      id: "placement",
      name: "Placement",
      sectionOrder: JSON.stringify(sections.map(({ id }) => id)),
      groupOrder: "[]",
      wrapFormat: "xml",
      parameters: "{}",
      variableGroups: "[]",
      variableValues: "{}",
    },
    sections,
    groups: [
      { id: "off", presetId: "placement", name: "off", parentGroupId: null, order: 0, enabled: "false", createdAt: "" },
    ],
    choiceBlocks: [],
    chatChoices: {},
    previewOnly: true,
    activeLorebookIds: [],
    excludedLorebookIds: [managed.id],
    capabilityLorebookContext: { mode: "roleplay", capabilityContext: meta, userExcludedLorebookIds: [] },
  };
  assert.deepEqual(
    extractPresetOutletNames([
      { content: "{{OUTLET:: Cast }} {{outlet::Cast}} {{outlet::cast}}" },
      { enabled: false, content: "{{outlet::off}}" },
      { content: "{{outlet:: }} {{outlet::broken {{ outlet :: Space }}" },
    ]),
    ["Cast", "cast"],
    "outlets preserve case, trim and deduplicate; disabled sections are ignored",
  );
  const requestCount = seenProviderRequests.length;
  const assembled = await assemblePrompt(input);
  assert.equal(seenProviderRequests.length, requestCount + 1, "outlets and lorebook markers share one provider scan");
  assert.deepEqual(seenProviderRequests.at(-1)?.presetOutletNames, ["Cast"]);
  assert.equal(seenProviderRequests.at(-1)?.previewOnly, true);
  assert.deepEqual(seenProviderRequests.at(-1)?.activeLorebookIds, []);
  assert.deepEqual(seenProviderRequests.at(-1)?.excludedLorebookIds, []);
  const prompt = assembled.messages.map(({ content }) => content).join("\n");
  assert.match(prompt, /outlet Mari/);
  assert.match(prompt, /heading Mari/);
  assert.match(prompt, /first Mari[\s\S]*Rain lore[\s\S]*last/);
  assert.ok(assembled.messages.some(({ role, content }) => role === "assistant" && content.includes("depth-one")));
  assert.ok(assembled.messages.some(({ role, content }) => role === "user" && content.includes("user-depth")));

  for (const position of ["after", "depth", "outlet"] as const) {
    const native = (await lorebooks.createEntry({
      lorebookId: plain.id,
      name: `native ${position}`,
      content: `native-${position}`,
      keys: ["court"],
      position: { after: 1, depth: 2, outlet: 7 }[position],
      depth: 0,
      role: "assistant",
      outletName: "Cast",
      order: 20,
    })) as unknown as { id: string };
    entries = [10, 30].map((order) =>
      inline(`provider-${order}`, { position, depth: 0, role: "assistant", outletName: "Cast", order }),
    );
    const interleaved = await run("none");
    const text =
      position === "after"
        ? interleaved.worldInfoAfter
        : position === "outlet"
          ? interleaved.outlets.Cast!
          : interleaved.depthEntries.map(({ content }) => content).join("\n");
    assert.match(text, new RegExp(`provider-10[\\s\\S]*native-${position}[\\s\\S]*provider-30`));
    const assembledInterleaved = await assemblePrompt({ ...input, preset: { ...input.preset, wrapFormat: "none" } });
    assert.match(
      assembledInterleaved.messages.map(({ content }) => content).join("\n"),
      new RegExp(`provider-10[\\s\\S]*native-${position}[\\s\\S]*provider-30`),
    );
    await lorebooks.removeEntry(native.id);
  }

  // Group only visible, adjacent entries inside each placement bucket, after macro expansion.
  for (const wrapFormat of ["xml", "markdown", "none"] as const) {
    entries = (["before", "after", "outlet", "depth"] as const).flatMap((position) => [
      inline("{{empty}}", { position, outletName: "Cast", groupTag: "empty", order: 1 }),
      inline("A {{user}}", { position, outletName: "Cast", groupTag: " locations ", order: 2 }),
      inline("{{empty}}", { position, outletName: "Cast", groupTag: "locations", order: 3 }),
      inline("B", { position, outletName: "Cast", groupTag: "locations", order: 4 }),
      inline("separator", { position, outletName: "Cast", order: 5 }),
      inline("C", { position, outletName: "Cast", groupTag: "locations", order: 6 }),
    ]);
    const grouped = await run(wrapFormat);
    for (const text of [
      grouped.worldInfoBefore,
      grouped.worldInfoAfter,
      grouped.outlets.Cast!,
      grouped.depthEntries.map(({ content }) => content).join("\n"),
    ]) {
      assert.doesNotMatch(text, /<empty>|## empty/);
      assert.ok(text.indexOf("A Mari") < text.indexOf("B") && text.indexOf("B") < text.indexOf("separator"));
      if (wrapFormat === "xml") assert.equal(text.match(/<locations>/g)?.length, 2);
      if (wrapFormat === "markdown") assert.equal(text.match(/## locations/g)?.length, 2);
      if (wrapFormat === "none") assert.doesNotMatch(text, /locations|<|##/);
    }
  }
  entries = [inline("safe wrapper", { groupTag: "<2 Places!>" })];
  assert.match((await run()).worldInfoBefore, /<group_2_places>/, "group tags produce a valid XML name");

  // Missing content uses the enabled DB entry; explicit placement overrides its saved defaults.
  entries = [{ lorebookId: managed.id, entryId: court.id, position: "depth" }];
  const dbDefaults = await run();
  assert.deepEqual(dbDefaults.depthEntries, [
    { content: "Unseelie Court lore.", depth: 3, role: "assistant", order: 33 },
  ]);
  entries = [{ lorebookId: managed.id, entryId: court.id, position: "outlet" }];
  assert.equal((await run()).outlets["DB Outlet"], "Unseelie Court lore.");
  entries = [
    { lorebookId: managed.id, entryId: court.id, content: "discarded" },
    { lorebookId: managed.id, entryId: court.id, content: "last contribution" },
  ];
  const deduplicated = await run();
  assert.equal(deduplicated.activatedEntryIds.filter((id) => id === court.id).length, 1);
  assert.equal(deduplicated.worldInfoAfter, "last contribution");

  // Includes and macros take the same path for stored and inline contributions.
  entries = [inline("{{include::Moonlit Hall}} {{user}}")];
  assert.match((await run()).worldInfoBefore, /Moonlit Hall lore\. Mari/);
  entries = [inline("{{empty}}", { groupTag: "gone" })];
  assert.doesNotMatch((await run()).worldInfoBefore, /gone/);

  // Scope gates apply to inline and stored contributions, including books claimed by the provider.
  entries = [inline("scoped inline"), { lorebookId: managed.id, entryId: court.id }];
  for (const [scope, allowed] of [
    [{ mode: "all", chatIds: [] }, true],
    [{ mode: "specific", chatIds: [chatId] }, true],
    [{ mode: "specific", chatIds: ["another-chat"] }, false],
    [{ mode: "disabled", chatIds: [] }, false],
  ] as const) {
    await lorebooks.update(managed.id, { scope: { mode: scope.mode, chatIds: [...scope.chatIds] } });
    const scopedScan = await run();
    assert.equal(scopedScan.activatedEntryIds.includes(court.id), allowed);
    assert.equal(scopedScan.worldInfoBefore.includes("scoped inline"), allowed);
  }
  await lorebooks.update(managed.id, { scope: { mode: "all", chatIds: [] } });

  // Native and provider entries validate the same active swipe, even across chats.
  const { createChatsStorage } = await import("../../../packages/server/src/services/storage/chats.storage.js");
  const chatsForAnchors = createChatsStorage(db);
  const anchorChat = await chatsForAnchors.create({ name: "Anchors", mode: "roleplay", characterIds: [] });
  assert(anchorChat);
  const anchor = await chatsForAnchors.createMessage({
    chatId: anchorChat.id,
    role: "assistant",
    content: "Original",
    characterId: null,
  });
  assert(anchor);
  await chatsForAnchors.addSwipe(anchor.id, "Replacement");
  const anchoredProvider = await lorebooks.createEntry({
    lorebookId: managed.id,
    name: "Anchored provider",
    content: "Anchored provider lore",
    sourceMessageRefs: [{ id: anchor.id, swipeIndex: 0 }],
  });
  const anchoredNative = await lorebooks.createEntry({
    lorebookId: plain.id,
    name: "Anchored native",
    content: "Anchored native lore",
    constant: true,
    sourceMessageRefs: [{ id: anchor.id, swipeIndex: 0 }],
  });
  assert(anchoredProvider && anchoredNative);
  entries = [{ lorebookId: managed.id, entryId: anchoredProvider.id }];
  for (const [swipeIndex, allowed] of [
    [0, true],
    [1, false],
    [0, true],
  ] as const) {
    await chatsForAnchors.setActiveSwipe(anchor.id, swipeIndex);
    const anchoredScan = await run();
    for (const id of [anchoredProvider.id, anchoredNative.id])
      assert.equal(anchoredScan.activatedEntryIds.includes(id), allowed, `active swipe ${swipeIndex}`);
  }
  await lorebooks.updateEntry(anchoredProvider.id, {
    sourceAgentId: "placement",
    sourceMessageRefs: [{ id: "missing-anchor", swipeIndex: null }],
  });
  assert.equal((await run()).activatedEntryIds.includes(anchoredProvider.id), false, "missing source fails closed");
  await lorebooks.removeEntry(anchoredProvider.id);
  await lorebooks.removeEntry(anchoredNative.id);

  // Empty text keeps stored images; a truly empty contribution rolls back its macro effects.
  await lorebooks.updateEntry(court.id, { content: "" });
  entries = [{ lorebookId: managed.id, entryId: court.id }];
  assert.ok((await run()).activatedEntryIds.includes(court.id), "blank stored text retains images");
  let commits = 0;
  let rollbacks = 0;
  const resolveEmpty = () => ({
    content: "",
    commit: () => {
      commits++;
    },
    rollback: () => {
      rollbacks++;
    },
  });
  const imageOnly = await run("xml", [], { resolveContent: resolveEmpty, onlyLorebookIds: [managed.id] });
  assert.ok(imageOnly.activatedEntryIds.includes(court.id));
  assert.equal(imageOnly.imageEntries?.[0]?.content, "");
  assert.equal(commits, 1);
  const courtImages = imageOnly.imageEntries![0]!.images;
  await lorebooks.updateEntry(court.id, { images: [] });
  const empty = await run("xml", [], { resolveContent: resolveEmpty, onlyLorebookIds: [managed.id] });
  assert.equal(empty.activatedEntryIds.includes(court.id), false);
  assert.equal(empty.updatedEntryStateOverrides?.[court.id], undefined, "dropped entries do not consume a count");
  assert.equal(rollbacks, 1);
  await lorebooks.updateEntry(court.id, { content: "Unseelie Court lore.", images: courtImages });

  entries = [{ lorebookId: managed.id, entryId: court.id }, inline("no countdown")];
  const entryStateOverrides = { [court.id]: { ephemeral: 1 } };
  const liveEphemeral = await run("xml", [], { entryStateOverrides });
  assert.deepEqual(liveEphemeral.updatedEntryStateOverrides?.[court.id], { ephemeral: 0, enabled: false });
  assert.equal(liveEphemeral.activatedEntries.find(({ id }) => id === court.id)?.providerEntry?.ephemeral, 1);
  assert.deepEqual(
    Object.keys(liveEphemeral.updatedEntryStateOverrides!),
    [court.id],
    "inline entries have no countdown",
  );
  const previewEphemeral = await run("xml", [], { entryStateOverrides, previewOnly: true });
  assert.equal(previewEphemeral.updatedEntryStateOverrides, undefined);
  assert.equal(previewEphemeral.activatedEntries.find(({ id }) => id === court.id)?.providerEntry?.ephemeral, 1);
  assert.deepEqual(entryStateOverrides, { [court.id]: { ephemeral: 1 } }, "input overrides stay untouched");
  assert.equal((await lorebooks.getEntry(court.id))?.ephemeral, 3, "global default stays untouched");
  const nullEphemeral = await run("xml", [], { entryStateOverrides: { [court.id]: { ephemeral: null } } });
  assert.equal(nullEphemeral.updatedEntryStateOverrides?.[court.id]?.ephemeral, null, "null disables countdown");

  const disabledBook = await create("disabled provider book");
  await lorebooks.update(disabledBook.id, { enabled: false });
  const disabledEntry = (await lorebooks.createEntry({
    lorebookId: managed.id,
    name: "off",
    enabled: false,
    content: "BAD",
  })) as unknown as { id: string };
  const folder = (await lorebooks.createFolder(managed.id, { name: "off folder", enabled: false })) as unknown as {
    id: string;
  };
  const folderEntry = (await lorebooks.createEntry({
    lorebookId: managed.id,
    folderId: folder!.id,
    name: "in folder",
    content: "BAD",
  })) as unknown as { id: string };
  const releaseDisabledClaim = registerCapabilityLorebookClaims("disabled-provider", () => [disabledBook.id]);
  const releaseDisabledProvider = registerCapabilityLorebookProvider({
    packageId: "disabled-provider",
    version: "1",
    handler: () => ({ entries: [{ lorebookId: disabledBook.id, content: "BAD" }] }),
  });
  entries = [
    inline("BAD", { lorebookId: plain.id }),
    inline("BAD", { entryId: rain.id }), // lies about the DB entry's book
    inline("BAD", { entryId: disabledEntry!.id }),
    inline("BAD", { entryId: folderEntry!.id }),
    inline("BAD", { entryId: "missing" }),
    inline("BAD", { depth: -1 }),
    inline("BAD", { name: "x".repeat(201) }),
    inline("fallback-named", { name: "   " }),
  ];
  const filteredResult = await run();
  assert.equal(
    filteredResult.worldInfoBefore,
    "Rain lore.\n\nfallback-named",
    "unclaimed, mismatched, disabled, overlong-name and malformed entries drop without failing the scan",
  );
  assert.equal(
    filteredResult.activatedEntries.find((entry) => entry.content === "fallback-named")?.name,
    "Package lore",
    "whitespace inline name keeps fallback name",
  );
  entries = [{ lorebookId: managed.id, entryId: court.id }];
  assert.equal(
    (
      await processLorebooks(db, [], null, {
        chatId,
        characterIds: [],
        entryStateOverrides: { [court.id]: { enabled: false } },
        capabilityProvider: { mode: "roleplay", capabilityContext: meta, userExcludedLorebookIds: [] },
      })
    ).totalEntries,
    0,
    "per-chat entryStateOverrides disable provider-backed entries too",
  );
  entries = [inline("BAD")];
  assert.equal(
    (await run("xml", [managed.id])).worldInfoBefore,
    "Rain lore.",
    "explicit user exclusions also gate inline entries",
  );
  assert.deepEqual(seenProviderRequests.at(-1)?.excludedLorebookIds, [managed.id]);
  releaseDisabledProvider();
  releaseDisabledClaim();
  await lorebooks.update(managed.id, { sourceAgentId: "excluded-source" });
  const sourceScope = resolveLorebookScopeExclusions("roleplay", meta, { chatId });
  const sourceExcluded = await processLorebooks(db, [], null, {
    chatId,
    ...sourceScope,
    excludedSourceAgentIds: ["excluded-source"],
  });
  assert.equal(sourceExcluded.totalEntries, 0, "source exclusions also gate inline contributions");
  await lorebooks.update(managed.id, { sourceAgentId: null });

  // Zero native entries and no active books still reaches the provider, including an inline-only book.
  await lorebooks.update(plain.id, { enabled: false });
  entries = [inline("only provider")];
  assert.equal((await run()).worldInfoBefore, "only provider");
  entries = [];
  assert.equal((await run()).totalEntries, 0, "successful empty result never rescans claimed books");
  const callsBeforeExact = seenProviderRequests.length;
  assert.equal(
    (
      await processLorebooks(db, [], null, {
        chatId,
        activeLorebookIds: [],
        forcedEntriesOnly: true,
        capabilityProvider: { mode: "roleplay", capabilityContext: meta, userExcludedLorebookIds: [] },
      })
    ).totalEntries,
    0,
    "exact player selections do not run providers",
  );
  assert.equal(seenProviderRequests.length, callsBeforeExact, "exact player selections do not call providers");
  const callsBeforeOtherChat = seenProviderRequests.length;
  await processLorebooks(db, [], null, {
    chatId: "other-chat",
    capabilityProvider: { mode: "roleplay", capabilityContext: meta },
  });
  assert.equal(seenProviderRequests.length, callsBeforeOtherChat, "no matching per-chat claim means no provider call");

  // One failed provider restores only its claimed books; a healthy empty provider keeps its books claimed.
  await lorebooks.updateEntry(court.id, { position: 0 });
  await lorebooks.update(plain.id, { enabled: true });
  const releaseHealthyClaim = registerCapabilityLorebookClaims("healthy", () => [plain.id]);
  const releaseHealthyProvider = registerCapabilityLorebookProvider({
    packageId: "healthy",
    version: "1",
    handler: () => ({ entries: [] }),
  });
  releaseProvider();
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    for (const handler of [
      () => {
        throw new Error("broken");
      },
      () => ({ entries: null }) as unknown as ReturnType<CapabilityLorebookProviderFn>,
      () => new Promise<never>(() => {}),
    ] satisfies CapabilityLorebookProviderFn[]) {
      releaseProvider = register(handler);
      const fallback = await run();
      assert.deepEqual(
        fallback.activatedEntryIds,
        [court.id],
        "only the failed package's book returns to native scanning",
      );
      assert.equal((await run("xml", [managed.id])).totalEntries, 0, "fallback cannot undo the user's exclusion");
      releaseProvider();
    }
  } finally {
    clearInterval(keepAlive);
  }
  releaseProvider = register(() => {
    throw new Error("collector failure");
  });
  const failureReport = await collectCapabilityLorebookContributions({
    chatId,
    mode: "roleplay",
    chatMeta: meta,
    characterIds: [],
    activeLorebookIds: [],
    excludedLorebookIds: [],
    scanMessages: [],
  });
  assert.deepEqual(failureReport.failedPackageIds, ["placement"]);
  assert.deepEqual(failureReport.failedLorebookIds, [managed.id]);
  assert.deepEqual(failureReport.handledPackageIds, ["healthy"]);
  releaseProvider();
  releaseProvider = register(() => ({ entries: [], handledLorebookIds: [] }));
  assert.deepEqual((await run()).activatedEntryIds, [court.id], "an explicit unhandled book is scanned natively");
  releaseProvider();
  const staleProvider = register(() => {
    throw new Error("old activation");
  });
  releaseProvider = register(() => ({ entries: [] }));
  staleProvider();
  assert.equal((await run()).totalEntries, 0, "stale cleanup leaves the replacement provider live");
  releaseProvider();
  releaseHealthyProvider();
  releaseHealthyClaim();

  // Overlapping claims: if another provider handles a shared book cleanly, a failed/unhandled peer cannot reopen native scan.
  const releaseOverlapClaim = registerCapabilityLorebookClaims("healthy", () => [plain.id, managed.id]);
  const releaseOverlapProvider = registerCapabilityLorebookProvider({
    packageId: "healthy",
    version: "1",
    handler: () => ({ entries: [] }),
  });
  releaseProvider = register(() => {
    throw new Error("overlapping failure");
  });
  const overlapFailed = await collectCapabilityLorebookContributions({
    chatId,
    mode: "roleplay",
    chatMeta: meta,
    characterIds: [],
    activeLorebookIds: [],
    excludedLorebookIds: [],
    scanMessages: [],
  });
  assert.deepEqual(overlapFailed.failedLorebookIds, []);
  assert.equal((await run()).totalEntries, 0, "healthy overlap suppresses native fallback after peer failure");
  releaseProvider();
  releaseProvider = register(() => ({ entries: [], handledLorebookIds: [] }));
  const overlapUnhandled = await collectCapabilityLorebookContributions({
    chatId,
    mode: "roleplay",
    chatMeta: meta,
    characterIds: [],
    activeLorebookIds: [],
    excludedLorebookIds: [],
    scanMessages: [],
  });
  assert.deepEqual(overlapUnhandled.unhandledLorebookIds, []);
  assert.equal((await run()).totalEntries, 0, "healthy overlap suppresses native fallback after peer leaves unhandled");
  releaseProvider();
  releaseOverlapProvider();
  releaseOverlapClaim();

  // Stored provider entries still obey host character and generation-trigger filters.
  await lorebooks.update(plain.id, { enabled: false });
  const restricted = (await lorebooks.createEntry({
    lorebookId: managed.id,
    name: "Restricted Court",
    keys: ["court"],
    content: "Char A secret.",
    characterFilterMode: "include",
    characterFilterIds: ["char-a"],
    generationTriggerFilterMode: "exclude",
    generationTriggerFilters: ["narrator"],
  } as Parameters<typeof lorebooks.createEntry>[0])) as unknown as { id: string };
  releaseProvider = register(() => ({
    entries: [{ lorebookId: managed.id, entryId: restricted.id }],
  }));
  const forA = await run("xml", meta.excludedLorebookIds, { characterIds: ["char-a"], generationTriggers: ["chat"] });
  assert.deepEqual(forA.activatedEntryIds, [restricted.id]);
  const forB = await run("xml", meta.excludedLorebookIds, { characterIds: ["char-b"], generationTriggers: ["chat"] });
  assert.deepEqual(forB.activatedEntryIds, []);
  const forNarrator = await run("xml", meta.excludedLorebookIds, {
    characterIds: ["char-a"],
    generationTriggers: ["narrator"],
  });
  assert.deepEqual(forNarrator.activatedEntryIds, []);
  await lorebooks.removeEntry(restricted.id);
  await lorebooks.update(plain.id, { enabled: true });
  releaseProvider();

  releasePlacementClaim();
  assert.equal(hasCapabilityLorebookProviders(), false);

  // Exercise the public API through a verified package activation, including permission and stale-API guards.
  const { capabilityModuleRuntime } =
    await import("../../../packages/server/src/services/capability-packages/capability-module-runtime.service.js");
  const { getCapabilityService } =
    await import("../../../packages/server/src/services/capability-packages/capability-service-registry.service.js");
  const { lorebooksRoutes } = await import("../../../packages/server/src/routes/lorebooks.routes.js");
  const requireServer = createRequire(new URL("../../../packages/server/package.json", import.meta.url));
  const Fastify = requireServer("fastify") as typeof import("fastify").default;
  const app = Fastify();
  app.decorate("db", db);
  await app.register(lorebooksRoutes, { prefix: "/api/lorebooks" });
  const source = `export function activate({ api }) {
    api.registerLorebookProvider(() => ({
      entries: [{ lorebookId: ${JSON.stringify(managed.id)}, id: "inline-scan-1", name: "Inline Scan", content: "runtime placement" }],
    }));
    api.registerLorebookClaims(() => [${JSON.stringify(managed.id)}]);
    api.registerService("placement-api", api);
  }`;
  const fixtures = ["allowed-placement", "denied-placement"].map((id) => {
    const manifest = {
      schemaVersion: 2,
      id,
      name: id,
      version: "1.0.0",
      description: "Lorebook placement proof",
      engine: { min: "2.3.0", maxExclusive: "3.0.0" },
      kind: ["agent"],
      capabilityApi: { major: 1, minor: 840 },
      builtAgainst: { engineVersion: "2.5.2", engineCommit: "0".repeat(40) },
      entrypoints: { server: "server.mjs" },
      permissions: id === "allowed-placement" ? ["prompt-context"] : [],
      restartRequired: false,
      files: [
        {
          path: "server.mjs",
          bytes: Buffer.byteLength(source),
          sha256: createHash("sha256").update(source).digest("hex"),
        },
      ],
    };
    const root = join(dir, "capability-packages", "versions", id, "1.0.0");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(root, "server.mjs"), source);
    return {
      id,
      version: "1.0.0",
      manifest,
      installedAt: new Date().toISOString(),
      status: "active",
      readiness: "ready",
      error: null,
      legacy: false,
    };
  });
  writeFileSync(
    join(dir, "capability-packages", "installed.json"),
    JSON.stringify({ schemaVersion: 1, packages: fixtures }),
  );
  try {
    await capabilityModuleRuntime.activatePackage(app, "allowed-placement");
    assert.match((await run()).worldInfoBefore, /runtime placement/);
    const chats = createChatsStorage(db);
    const scanChat = await chats.create({
      name: "Scan route inline proof",
      mode: "roleplay",
      characterIds: [],
      metadata: JSON.stringify(meta),
    });
    assert(scanChat);
    await chats.createMessage({ chatId: scanChat.id, role: "user", content: "Hello", characterId: null });
    const scanResponse = await app.inject({ method: "GET", url: `/api/lorebooks/scan/${scanChat.id}` });
    assert.equal(scanResponse.statusCode, 200, scanResponse.body);
    const scanBody = scanResponse.json() as { entries: Array<{ name: string; content: string; lorebookName: string }> };
    assert.ok(
      scanBody.entries.some((entry) => entry.name === "Inline Scan" && entry.content === "runtime placement"),
      "scan route returns inline provider entries alongside token counts",
    );
    const cachedScan = await run();
    const cachedInline = cachedScan.activatedEntries.find(({ providerEntry }) => providerEntry?.name === "Inline Scan");
    assert(cachedInline?.providerEntry);
    assert.equal(await lorebooks.getEntry(cachedInline.id), null, "inline entries have no stored row");
    const assistant = await chats.createMessage({
      chatId: scanChat.id,
      role: "assistant",
      content: "Cached reply",
      characterId: null,
    });
    assert(assistant);
    // Read the saved snapshot, even after the provider is gone. Unknown fields cannot escape normalization.
    const cachedActivation = {
      ...cachedInline,
      providerEntry: { ...cachedInline.providerEntry, internalOnly: "omit" },
    };
    await chats.updateMessageExtra(assistant.id, {
      lorebookScan: { ...cachedScan, activatedEntries: [cachedActivation] },
    });
    await capabilityModuleRuntime.deactivatePackage("allowed-placement");
    const cachedResponse = await app.inject({ method: "GET", url: `/api/lorebooks/scan/${scanChat.id}` });
    assert.equal(cachedResponse.statusCode, 200, cachedResponse.body);
    const cachedRows = cachedResponse.json().entries;
    assert.equal(cachedRows.length, 1);
    for (const field of ["id", "lorebookId", "name", "content", "order", "keys", "constant", "selective"] as const)
      assert.deepEqual(cachedRows[0][field], cachedInline.providerEntry[field], `cached provider ${field}`);
    assert.equal(cachedRows[0].internalOnly, undefined);
    for (const providerEntry of [
      { ...cachedInline.providerEntry, id: "mismatched" },
      { ...cachedInline.providerEntry, order: "100" },
      { ...cachedInline.providerEntry, keys: [5] },
      { ...cachedInline.providerEntry, constant: "true" },
      null,
    ]) {
      await chats.updateMessageExtra(assistant.id, {
        lorebookScan: { ...cachedScan, activatedEntries: [{ ...cachedInline, providerEntry }] },
      });
      const invalid = await app.inject({ method: "GET", url: `/api/lorebooks/scan/${scanChat.id}` });
      assert.equal(invalid.statusCode, 200, invalid.body);
      assert.deepEqual(invalid.json().entries, [], "malformed cached provider entries drop");
    }
    await capabilityModuleRuntime.activatePackage(app, "allowed-placement");
    const api =
      getCapabilityService<
        import("../../../packages/shared/src/types/capability-runtime.js").CapabilityServerPackageApi
      >("placement-api");
    assert.equal(typeof api?.registerLorebookProvider, "function");
    const publicRequests: CapabilityLorebookProviderRequest[] = [];
    api!.registerLorebookProvider!(
      async (request) => {
        publicRequests.push(request);
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        return { entries: [{ lorebookId: managed.id, content: "slow provider" }] };
      },
      { timeoutMs: 5_000 },
    );
    const publicRequest = {
      chatId: scanChat.id,
      mode: "roleplay",
      chatMeta: { mode: "game", chatMode: "conversation" },
      regenerateMessageId: "msg-7",
      currentLocation: location,
      characterIds: [],
      activeLorebookIds: [],
      excludedLorebookIds: [],
      scanMessages: [],
    };
    const slow = await collectCapabilityLorebookContributions(publicRequest);
    assert.deepEqual(slow.failedPackageIds, [], "public registration timeout extends the default 2 s deadline");
    assert.equal(slow.contributions[0]?.content, "slow provider");
    assert.equal(publicRequests[0]?.mode, "roleplay");
    assert.equal(publicRequests[0]?.regenerateMessageId, "msg-7");
    assert.deepEqual(publicRequests[0]?.currentLocation, location);
    const callerDeadline = await collectCapabilityLorebookContributions({ ...publicRequest, timeoutMs: 2_000 });
    assert.deepEqual(callerDeadline.failedPackageIds, ["allowed-placement"], "caller deadline overrides registration");
    await capabilityModuleRuntime.deactivatePackage("allowed-placement");
    assert.equal(hasCapabilityLorebookProviders(), false, "deactivation releases the provider");
    assert.throws(() => api!.registerLorebookProvider!(() => ({ entries: [] })), /activation ended/);
    await assert.rejects(capabilityModuleRuntime.activatePackage(app, "denied-placement"), /prompt-context/);
    assert.equal(hasCapabilityLorebookProviders(), false, "permission failure cannot leave a provider registered");
  } finally {
    await capabilityModuleRuntime.stop();
    await app.close();
  }

  // Let a swallowed rejection settle before the process could report it as unhandled.
  await new Promise((resolve) => setTimeout(resolve, 20));
  console.log("capability-lorebook-claims regression passed");
} finally {
  await closeDB();
  rmSync(dir, { recursive: true, force: true });
}
