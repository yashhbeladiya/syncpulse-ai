import test from "node:test";
import assert from "node:assert/strict";
import { AnalysisSchema, MemberSchema } from "./schemas.js";

test("AnalysisSchema rejects an out-of-range fit score", () => {
  const parsed = AnalysisSchema.safeParse({
    fitScore: 150,
    insights: ["a"],
    recommendations: ["b"],
  });
  assert.equal(parsed.success, false);
});

test("AnalysisSchema rejects a non-integer fit score", () => {
  const parsed = AnalysisSchema.safeParse({
    fitScore: 61.5,
    insights: ["a"],
    recommendations: ["b"],
  });
  assert.equal(parsed.success, false);
});

test("AnalysisSchema accepts a well-formed analysis", () => {
  const parsed = AnalysisSchema.safeParse({
    fitScore: 70,
    insights: ["a"],
    recommendations: ["b"],
  });
  assert.equal(parsed.success, true);
});

test("MemberSchema requires a name", () => {
  assert.equal(MemberSchema.safeParse({}).success, false);
});

test("MemberSchema accepts a minimal member", () => {
  assert.equal(MemberSchema.safeParse({ name: "Ada" }).success, true);
});
