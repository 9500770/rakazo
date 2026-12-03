import type { MessageBlock } from "@rakazo/contracts";
import { isToolActivityBlock } from "@rakazo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "../../tools/builtin.tool-definition.js";
import {
  canPostFirstHeadsUp,
  canPublishDurableNarration,
  withSilentLongWorkReminder,
} from "./run-progress.js";
import {
  ANSWER_BEFORE_ASK,
  longWorkProgressGuidance,
  midTaskMessageFromPrompt,
  midTaskMessagePrompt,
  replyGuidanceForOfferedTools,
} from "../assembly/run-replies.prompt.js";
import {
  assistantTurnSeparator,
  botMessageOutcomeFromMidTurn,
  clampUserProgressMessage,
  extractNarrationText,
  finalBlocksAfterMidTurnProgress,
  isProgressMessageTruncated,
  isUserProgressClientNonce,
  MID_TURN_PROGRESS_BUDGET_USED_NOTE,
  MID_TURN_PROGRESS_MAX_PER_RUN,
  MID_TURN_PROGRESS_MIN_TURN_AGE_MS,
  messageUserMaxLength,
  midTurnProgressBudgetAllows,
  midTurnProgressTooSoonNote,
  NARRATION_STATUS_MAX_LENGTH,
  narrationStatusLine,
  SILENT_WORK_REMINDERS_MAX_PER_RUN,
  silentLongWorkNote,
  USER_PROGRESS_MESSAGE_MAX_LENGTH,
  userProgressClientNonce,
} from "./user-progress.js";

describe("clampUserProgressMessage", () => {
  it("trims and rejects empty text", () => {
    expect(clampUserProgressMessage("  hello  ")).toBe("hello");
    expect(clampUserProgressMessage("   ")).toBe("");
  });

  it("clamps long progress beats", () => {
    const clamped = clampUserProgressMessage("x".repeat(USER_PROGRESS_MESSAGE_MAX_LENGTH + 40));
    expect(clamped).toHaveLength(USER_PROGRESS_MESSAGE_MAX_LENGTH);
    expect(clamped.endsWith("…")).toBe(true);
  });

  it("clamps to a caller-supplied cap", () => {
    const clamped = clampUserProgressMessage("x".repeat(4_100), 4_000);
    expect(clamped).toHaveLength(4_000);
    expect(clamped.endsWith("…")).toBe(true);
    expect(clampUserProgressMessage("x".repeat(4_000), 4_000)).toHaveLength(4_000);
  });

  it("does not leave half an emoji before the ellipsis", () => {
    const clamped = clampUserProgressMessage(`${"x".repeat(10)}${"😀".repeat(5)}`, 12);
    expect(clamped).toBe(`${"x".repeat(10)}…`);
    expect(() => encodeURIComponent(clamped)).not.toThrow();
  });
});

describe("messageUserMaxLength", () => {
  afterEach(() => vi.unstubAllEnvs());

  const messageUserTool = () => {
    const tool = builtinAgentTools.find((entry) => entry.name === "message_user");
    if (!tool) throw new Error("missing message_user");
    return tool as typeof tool & {
      inputSchema: { properties: { message: { maxLength: number } } };
    };
  };

  it("defaults to 500 characters everywhere the model sees the cap", () => {
    vi.stubEnv("RAKAZO_MESSAGE_USER_MAX_CHARS", undefined);
    expect(messageUserMaxLength()).toBe(USER_PROGRESS_MESSAGE_MAX_LENGTH);
    expect(messageUserTool().inputSchema.properties.message.maxLength).toBe(500);
    expect(messageUserTool().description).toContain("cut off silently at 500 characters");
    expect(longWorkProgressGuidance()).toContain("message_user is capped at 500 characters");
    expect(longWorkProgressGuidance().startsWith(ANSWER_BEFORE_ASK)).toBe(true);
    expect(longWorkProgressGuidance()).toContain("with message_user before the first tool call");
    expect(longWorkProgressGuidance()).toContain("not one per tool call");
    expect(longWorkProgressGuidance()).toContain(
      "Do not go silent through a long stretch of tool calls",
    );
    expect(longWorkProgressGuidance()).not.toContain("stay quiet until something changes");
  });

  it("names ask_user only as a card for questions with a few choices, and only when offered", () => {
    expect(ANSWER_BEFORE_ASK).toContain("use ask_user when two to four choices fit");
    const withoutCard = replyGuidanceForOfferedTools(
      longWorkProgressGuidance(),
      new Set(["ask_user"]),
    );
    expect(withoutCard).not.toContain("ask_user");
    expect(withoutCard).toContain("Ask only when the goal or scope is unclear");
    expect(withoutCard).toContain("message_user before the first tool call");
    const neither = replyGuidanceForOfferedTools(
      longWorkProgressGuidance(),
      new Set(["ask_user", "message_user"]),
    );
    expect(neither).not.toMatch(/ask_user|message_user/);
    expect(neither).toContain("Always put the complete final answer in your normal reply.");
  });

  it("applies RAKAZO_MESSAGE_USER_MAX_CHARS to the schema, description, and guidance", () => {
    vi.stubEnv("RAKAZO_MESSAGE_USER_MAX_CHARS", " 4000 ");
    expect(messageUserMaxLength()).toBe(4_000);
    expect(messageUserTool().inputSchema.properties.message.maxLength).toBe(4_000);
    expect(messageUserTool().description).toContain("cut off silently at 4000 characters");
    expect(longWorkProgressGuidance()).toContain("message_user is capped at 4000 characters");
  });

  it.each(["", " ", "0", "-5", "12.5", "NaN", "Infinity", "lots", "4000chars", "1e3", "0x10"])(
    "falls back to 500 for RAKAZO_MESSAGE_USER_MAX_CHARS=%j",
    (value) => {
      vi.stubEnv("RAKAZO_MESSAGE_USER_MAX_CHARS", value);
      expect(messageUserMaxLength()).toBe(USER_PROGRESS_MESSAGE_MAX_LENGTH);
    },
  );
});

describe("isProgressMessageTruncated", () => {
  it("is false for text that fits", () => {
    expect(isProgressMessageTruncated("short update")).toBe(false);
    expect(isProgressMessageTruncated("x".repeat(USER_PROGRESS_MESSAGE_MAX_LENGTH))).toBe(false);
  });

  it("is true for text that would be cut off by clampUserProgressMessage", () => {
    const long = "x".repeat(USER_PROGRESS_MESSAGE_MAX_LENGTH + 1);
    expect(isProgressMessageTruncated(long)).toBe(true);
    expect(clampUserProgressMessage(long).endsWith("…")).toBe(true);
  });

  it("measures against a caller-supplied cap", () => {
    expect(isProgressMessageTruncated("x".repeat(4_000), 4_000)).toBe(false);
    expect(isProgressMessageTruncated("x".repeat(4_001), 4_000)).toBe(true);
  });
});

describe("midTurnProgressBudgetAllows", () => {
  it("stays silent while a turn is still fresh", () => {
    expect(midTurnProgressBudgetAllows(0, MID_TURN_PROGRESS_MIN_TURN_AGE_MS - 1)).toBe(false);
  });

  it("allows a few beats once a turn is long", () => {
    const age = MID_TURN_PROGRESS_MIN_TURN_AGE_MS;
    expect(midTurnProgressBudgetAllows(0, age)).toBe(true);
    expect(midTurnProgressBudgetAllows(MID_TURN_PROGRESS_MAX_PER_RUN - 1, age)).toBe(true);
  });

  it("stops posting once the per-run cap is reached", () => {
    const age = MID_TURN_PROGRESS_MIN_TURN_AGE_MS * 10;
    expect(midTurnProgressBudgetAllows(MID_TURN_PROGRESS_MAX_PER_RUN, age)).toBe(false);
    expect(midTurnProgressBudgetAllows(MID_TURN_PROGRESS_MAX_PER_RUN + 1, age)).toBe(false);
  });
});

describe("canPostFirstHeadsUp", () => {
  const ctx = (trigger: string, count = 0) =>
    ({
      run: { trigger },
      state: { reply: { midTurnProgressCount: count } },
    }) as never;

  it("allows the first conversational message_user before any long tool", () => {
    expect(canPostFirstHeadsUp(ctx("user"))).toBe(true);
    expect(canPostFirstHeadsUp(ctx("messaging"))).toBe(true);
  });

  it("does not skip the 60s wait after the first interim", () => {
    expect(canPostFirstHeadsUp(ctx("user", 1))).toBe(false);
  });

  it("keeps silent runs on the fresh-turn rule", () => {
    for (const trigger of ["routine", "webhook", "reaction", "bot_message"]) {
      expect(canPostFirstHeadsUp(ctx(trigger))).toBe(false);
    }
  });
});

describe("canPublishDurableNarration", () => {
  const ctx = (
    trigger: string,
    options: { count?: number; turnAgeMs?: number; steering?: boolean } = {},
  ) =>
    ({
      run: { trigger },
      replyMode: "chat",
      state: {
        reply: {
          midTurnProgressCount: options.count ?? 0,
          progressBudgetStart: 0,
          turnStartedAtMs: Date.now() - (options.turnAgeMs ?? 0),
          steeringReplyPending: options.steering ?? false,
        },
      },
    }) as never;

  it("keeps a fresh turn's first narration off durable chat", () => {
    expect(canPublishDurableNarration(ctx("user"))).toBe(false);
    expect(canPublishDurableNarration(ctx("messaging"))).toBe(false);
    expect(canPublishDurableNarration(ctx("user", { steering: true }))).toBe(true);
  });

  it("keeps narration on the 60s / max-3 budget", () => {
    expect(
      canPublishDurableNarration(ctx("user", { turnAgeMs: MID_TURN_PROGRESS_MIN_TURN_AGE_MS })),
    ).toBe(true);
    expect(canPublishDurableNarration(ctx("user", { count: 1 }))).toBe(false);
    expect(
      canPublishDurableNarration(
        ctx("user", { count: 1, turnAgeMs: MID_TURN_PROGRESS_MIN_TURN_AGE_MS }),
      ),
    ).toBe(true);
    expect(
      canPublishDurableNarration(
        ctx("user", {
          count: MID_TURN_PROGRESS_MAX_PER_RUN,
          turnAgeMs: MID_TURN_PROGRESS_MIN_TURN_AGE_MS,
        }),
      ),
    ).toBe(false);
  });

  it("does not promote narration on held-back or background runs", () => {
    for (const trigger of ["routine", "bot_message", "tickets"]) {
      expect(
        canPublishDurableNarration(ctx(trigger, { turnAgeMs: MID_TURN_PROGRESS_MIN_TURN_AGE_MS })),
      ).toBe(false);
    }
  });
});

describe("silent long-work reminder", () => {
  const long = MID_TURN_PROGRESS_MIN_TURN_AGE_MS;
  const ctx = (
    options: {
      trigger?: string;
      count?: number;
      heardAgoMs?: number;
      reminders?: number;
      disabled?: string[];
    } = {},
  ) =>
    ({
      run: { trigger: options.trigger ?? "user" },
      state: {
        reply: {
          midTurnProgressCount: options.count ?? 0,
          progressBudgetStart: 0,
          turnStartedAtMs: Date.now() - (options.heardAgoMs ?? long),
          lastDurablePostAtMs: Date.now() - (options.heardAgoMs ?? long),
          lastSilentWorkReminderAt: 0,
          silentWorkReminders: options.reminders ?? 0,
        },
      },
      tools: { disabled: new Set(options.disabled ?? []) },
    }) as never;

  it("offers a heads-up without forcing one when the work is done", () => {
    const note = silentLongWorkNote(long);
    expect(note).toContain("message_user");
    expect(note).toContain("if you are done, just reply");
    expect(note).not.toMatch(/Keep working/i);
  });

  it("attaches the note after a silent minute, whatever the tool", () => {
    const first = ctx();
    expect(withSilentLongWorkReminder(first, { ok: true })).toEqual({
      ok: true,
      note: silentLongWorkNote(long),
    });
    expect(withSilentLongWorkReminder(first, { stdout: "" })).toEqual({ stdout: "" });
    expect(withSilentLongWorkReminder(ctx(), { note: "Saved." })).toEqual({
      note: `Saved.\n${silentLongWorkNote(long)}`,
    });
  });

  it("keeps nudging a turn that acked once and went quiet again", () => {
    expect(withSilentLongWorkReminder(ctx({ count: 1 }), { ok: true })).toMatchObject({
      ok: true,
      note: expect.stringContaining("message_user"),
    });
  });

  it("waits another quiet minute after each reminder and caps the run", () => {
    const reminded = ctx({ reminders: 1 }) as {
      state: { reply: { lastSilentWorkReminderAt: number } };
    };
    reminded.state.reply.lastSilentWorkReminderAt = Date.now();
    expect(withSilentLongWorkReminder(reminded as never, { ok: true })).toEqual({ ok: true });
    const capped = ctx({ reminders: SILENT_WORK_REMINDERS_MAX_PER_RUN });
    expect(withSilentLongWorkReminder(capped, { ok: true })).toEqual({ ok: true });
  });

  it("leaves fresh turns, spent budgets, and silent runs alone", () => {
    expect(withSilentLongWorkReminder(ctx({ heardAgoMs: long - 1_000 }), { ok: true })).toEqual({
      ok: true,
    });
    expect(
      withSilentLongWorkReminder(ctx({ count: MID_TURN_PROGRESS_MAX_PER_RUN }), { ok: true }),
    ).toEqual({ ok: true });
    expect(withSilentLongWorkReminder(ctx({ trigger: "routine" }), { ok: true })).toEqual({
      ok: true,
    });
    expect(withSilentLongWorkReminder(ctx({ disabled: ["message_user"] }), { ok: true })).toEqual({
      ok: true,
    });
    expect(withSilentLongWorkReminder(ctx(), { terminate: true })).toEqual({ terminate: true });
  });
});

describe("mid-turn progress rejection notes", () => {
  it("points at a later milestone or the final reply instead of telling the model to stay quiet", () => {
    expect(midTurnProgressTooSoonNote()).toContain("later milestone");
    expect(midTurnProgressTooSoonNote()).toContain(
      `${MID_TURN_PROGRESS_MIN_TURN_AGE_MS / 1000} seconds`,
    );
    expect(MID_TURN_PROGRESS_BUDGET_USED_NOTE).toContain("Put remaining points in the final reply");
    expect(`${midTurnProgressTooSoonNote()}\n${MID_TURN_PROGRESS_BUDGET_USED_NOTE}`).not.toMatch(
      /Keep working|Do not send more progress updates/i,
    );
  });
});

describe("extractNarrationText", () => {
  it("pulls text blocks and current text while keeping tool activity", () => {
    const { text, remaining } = extractNarrationText(
      [
        { kind: "text", text: "Checking calendars. " },
        { kind: "steps", steps: [{ label: "Web search", count: 1 }] },
        { kind: "text", text: "Found three options." },
      ],
      " Still looking.",
    );
    expect(text).toBe("Checking calendars. Found three options. Still looking.");
    expect(remaining).toEqual([{ kind: "steps", steps: [{ label: "Web search", count: 1 }] }]);
  });
});

describe("finalBlocksAfterMidTurnProgress", () => {
  it("drops a hollow final message that is only hidden tool activity", () => {
    const steps: MessageBlock = { kind: "steps", steps: [{ label: "Shell", count: 2 }] };
    expect(finalBlocksAfterMidTurnProgress([steps], true)).toEqual([]);
    expect(finalBlocksAfterMidTurnProgress([steps], false)).toEqual([steps]);
  });

  it("keeps a final answer alongside tool activity", () => {
    const blocks: MessageBlock[] = [
      { kind: "steps", steps: [{ label: "Web search", count: 1 }] },
      { kind: "text", text: "You are free Tuesday afternoon." },
    ];
    expect(finalBlocksAfterMidTurnProgress(blocks, true)).toEqual(blocks);
    expect(isToolActivityBlock(blocks[0]!)).toBe(true);
  });
});

describe("botMessageOutcomeFromMidTurn", () => {
  it("prefers the final reply as a result", () => {
    expect(botMessageOutcomeFromMidTurn("All set.", ["Checking calendars…"])).toEqual({
      text: "All set.",
      intent: "result",
    });
  });

  it("returns mid-turn progress as status when there is no final reply", () => {
    expect(
      botMessageOutcomeFromMidTurn("", ["Checking calendars…", "Found three free slots."]),
    ).toEqual({
      text: "Checking calendars…\n\nFound three free slots.",
      intent: "status",
    });
  });

  it("returns null when nothing was posted", () => {
    expect(botMessageOutcomeFromMidTurn("  ", [])).toBeNull();
  });
});

describe("userProgressClientNonce", () => {
  it("tags mid-turn progress messages for reconciler detection", () => {
    const nonce = userProgressClientNonce("run-1", 0);
    expect(nonce.startsWith("user-progress:run-1:0:")).toBe(true);
    expect(isUserProgressClientNonce(nonce)).toBe(true);
    expect(userProgressClientNonce("run-1", 0)).not.toBe(nonce);
    expect(isUserProgressClientNonce(null)).toBe(false);
    expect(isUserProgressClientNonce("other")).toBe(false);
  });
});

describe("assistantTurnSeparator", () => {
  it("adds a paragraph break between turns that would run together", () => {
    expect(
      assistantTurnSeparator("posted at https://example.com/drafts/42", "Nothing changed."),
    ).toBe("\n\n");
    expect(assistantTurnSeparator("Nothing changed.", "NO_RESPONSE")).toBe("\n\n");
  });

  it("adds nothing when there is no earlier text or a side has whitespace", () => {
    expect(assistantTurnSeparator("", "Hello.")).toBe("");
    expect(assistantTurnSeparator("Done.", "")).toBe("");
    expect(assistantTurnSeparator("Done.\n", "Next.")).toBe("");
    expect(assistantTurnSeparator("Done.", " Next.")).toBe("");
  });
});

describe("narrationStatusLine", () => {
  it("makes one short line of a note", () => {
    expect(narrationStatusLine("  Checking\nthe   totals.  ")).toBe("Checking the totals.");
    const line = narrationStatusLine("x".repeat(NARRATION_STATUS_MAX_LENGTH + 5));
    expect(line).toBe(`${"x".repeat(NARRATION_STATUS_MAX_LENGTH)}…`);
  });

  it("does not leave half an emoji before the ellipsis", () => {
    const line = narrationStatusLine(`${"a".repeat(59)}😀 tail`);
    expect(line).toBe(`${"a".repeat(59)}…`);
    expect(() => encodeURIComponent(line)).not.toThrow();
  });
});

describe("midTaskMessagePrompt", () => {
  it("asks for a short answer through message_user, then the rest of the task", () => {
    expect(midTaskMessagePrompt("Still working?", true)).toBe(
      "The person sent this while you were working:\n\nStill working?\n\nIf it asks something or changes the plan, answer briefly with message_user, then continue the task.",
    );
  });

  it("asks for no plain-text answer, which would end the task, when message_user is off", () => {
    const prompt = midTaskMessagePrompt("Still working?", false);
    expect(prompt).toContain("\n\nStill working?\n\n");
    expect(prompt).toContain("continue the task");
    expect(prompt).not.toMatch(/reply|answer/);
  });
});

describe("midTaskMessageFromPrompt", () => {
  it("labels where the message came from", () => {
    expect(midTaskMessageFromPrompt("Hi", undefined)).toMatchInlineSnapshot(`
      "A message arrived from another member of this chat while you were working:

      Hi"
    `);
    expect(midTaskMessageFromPrompt("Hi", "messaging")).toMatchInlineSnapshot(`
      "A message arrived from a connected chat while you were working:

      Hi"
    `);
    expect(midTaskMessageFromPrompt("Hi", "webhook")).toMatchInlineSnapshot(`
      "A message arrived from a webhook while you were working:

      Hi"
    `);
  });
});
