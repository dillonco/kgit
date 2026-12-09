import { describe, expect, it } from "vitest";
import { defaultSettings, normalizeSettings, type Settings } from "./settings";

function draft(overrides: Partial<Settings>): Settings {
  return { ...defaultSettings, ...overrides };
}

describe("normalizeSettings", () => {
  it("clamps the graph page size to 25–5000 and repairs a blank", () => {
    expect(normalizeSettings(draft({ graphLimit: 3 })).graphLimit).toBe(25);
    expect(normalizeSettings(draft({ graphLimit: 9000 })).graphLimit).toBe(5000);
    expect(normalizeSettings(draft({ graphLimit: 120.6 })).graphLimit).toBe(121);
    expect(normalizeSettings(draft({ graphLimit: "" as unknown as number })).graphLimit).toBe(500);
  });

  it("clamps auto-fetch minutes to 0–1440, a blank meaning off", () => {
    expect(normalizeSettings(draft({ autoFetchMinutes: -4 })).autoFetchMinutes).toBe(0);
    expect(normalizeSettings(draft({ autoFetchMinutes: 5000 })).autoFetchMinutes).toBe(1440);
    expect(normalizeSettings(draft({ autoFetchMinutes: 2.4 })).autoFetchMinutes).toBe(2);
    expect(normalizeSettings(draft({ autoFetchMinutes: "" as unknown as number })).autoFetchMinutes).toBe(0);
  });

  it("clamps stale days to 1–3650 and repairs a blank", () => {
    expect(normalizeSettings(draft({ staleDays: -1 })).staleDays).toBe(1);
    expect(normalizeSettings(draft({ staleDays: 99999 })).staleDays).toBe(3650);
    expect(normalizeSettings(draft({ staleDays: "" as unknown as number })).staleDays).toBe(30);
  });

  it("normalizeSettings is idempotent", () => {
    const once = normalizeSettings(draft({ graphLimit: 1, autoFetchMinutes: 99999, staleDays: 0.2 }));
    expect(normalizeSettings(once)).toEqual(once);
  });

  it("valid settings pass through unchanged", () => {
    const valid = draft({ graphLimit: 200, autoFetchMinutes: 10, staleDays: 60, editorApp: "Zed" });
    expect(normalizeSettings(valid)).toEqual(valid);
    expect(normalizeSettings(defaultSettings)).toEqual(defaultSettings);
  });

  it("does not modify the draft it is given", () => {
    const input = draft({ graphLimit: 1 });
    normalizeSettings(input);
    expect(input.graphLimit).toBe(1);
  });
});
