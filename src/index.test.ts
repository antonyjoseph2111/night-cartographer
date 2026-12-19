import { describe, expect, it } from "vitest";
import { projectName } from "./index.js";

describe("projectName", () => {
  it("returns the project name", () => {
    expect(projectName()).toBe("night-cartographer");
  });
});
