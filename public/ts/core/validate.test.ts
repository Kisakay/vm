import { test, expect } from "bun:test";
import { passwordProblem, validEmail, validName, validUsername, sshKeyLines } from "./validate.js";
import { backoffDelay } from "./live.js";
import { withNode, isSessionGone } from "./api.js";

test("password policy mirrors the server", () => {
  expect(passwordProblem("short")).toBe("pw_short");
  expect(passwordProblem("alllowercase1234")).toBe("pw_case");
  expect(passwordProblem("NoDigitsHereAtAll")).toBe("pw_digit");
  expect(passwordProblem("GoodPassword123")).toBeNull();
  expect(passwordProblem("A1" + "a".repeat(300))).toBe("pw_long");
});

test("names, emails, users, ssh keys", () => {
  expect(validEmail("a@b.com")).toBe(true);
  expect(validEmail("a@b")).toBe(false);
  expect(validName("web-prod.1")).toBe(true);
  expect(validName("web prod")).toBe(false);
  expect(validUsername("admin")).toBe(true);
  expect(validUsername("Admin")).toBe(false);
  expect(sshKeyLines("ssh-ed25519 AAA a\n\n# comment\n  ssh-rsa BBB  ")).toEqual(["ssh-ed25519 AAA a", "ssh-rsa BBB"]);
});

test("live backoff grows, is capped and jittered", () => {
  expect(backoffDelay(0, () => 0.5)).toBe(1000);
  expect(backoffDelay(3, () => 0.5)).toBe(8000);
  expect(backoffDelay(20, () => 0.5)).toBe(30000);
  expect(backoffDelay(0, () => 0)).toBe(800);
  expect(backoffDelay(0, () => 1)).toBe(1200);
});

test("api: ?hv= only on node-scoped routes, 401 rule", () => {
  expect(withNode("/api/vms", "h2")).toBe("/api/vms?hv=h2");
  expect(withNode("/api/vms/a/history?range=live", "h2")).toBe("/api/vms/a/history?range=live&hv=h2");
  expect(withNode("/api/vms?hv=x", "h2")).toBe("/api/vms?hv=x");
  expect(withNode("/api/auth/verify", "h2")).toBe("/api/auth/verify");
  expect(withNode("/api/hypervisors", "h2")).toBe("/api/hypervisors");
  expect(withNode("/api/vms", "")).toBe("/api/vms");
  expect(withNode("/health", "h2")).toBe("/health");
  expect(isSessionGone(401, "unauthorized")).toBe(true);
  expect(isSessionGone(401, undefined)).toBe(true);
  expect(isSessionGone(401, "invalid TOTP code")).toBe(false);
  expect(isSessionGone(403, "unauthorized")).toBe(false);
});
