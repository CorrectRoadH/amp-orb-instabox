import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import defaults from "../types.json" with { type: "json" };
import type { Size, Snapshot } from "./instabox.js";

export const defaultImage = "us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest";
export const owner = "amp-orb-instabox";

export function hash(value: string, length: number): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function baseName(ref: string): string {
  return "aoi-img-" + hash(ref, 12);
}

export function snapshotPrefix(id: string): string {
  const sanitized = id.replace(/[^A-Za-z0-9._-]/g, "-");
  // Reserve space for a 13-digit Unix-second suffix.
  const max = 128 - "aoi-snap-".length - 1 - 13;
  const stem = sanitized !== id || sanitized.length > max
    ? sanitized.slice(0, max - 9) + "-" + hash(id, 8)
    : sanitized;
  return "aoi-snap-" + stem + "-";
}

export function projectStem(name: string): string | undefined {
  return /^(aoi-snap-[A-Za-z0-9._-]+-)[0-9]{10,13}$/.exec(name)?.[1];
}

export function readyNewest(snapshots: Snapshot[]): Snapshot | undefined {
  return snapshots.filter(snapshot => snapshot.status === "ready").sort((a, b) =>
    Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.name.localeCompare(a.name),
  )[0];
}

// Image mode: <base>-<digest12>. Template mode: <base>-<digest12>-t-<template>.
export function baseSnapshotName(ref: string, digest: string, template?: string): string {
  return baseName(ref) + "-" + digest.slice(7, 19) + (template ? "-t-" + template : "");
}

export function baseSnapshots(snapshots: Snapshot[], ref: string): Snapshot[] {
  const name = baseName(ref);
  return snapshots.filter(snapshot => snapshot.name === name ||
    (snapshot.name.startsWith(name + "-") && /^[a-f0-9]{12}(-t-[a-z0-9-]+)?$/.test(snapshot.name.slice(name.length + 1))));
}

export const ampDomains = ["ampcode.com", "static.ampcode.com", "tunnel.ampcode.com", "storage.googleapis.com"];

function list(value?: string): string[] {
  return (value ?? "").split(",").map(item => item.trim()).filter(Boolean);
}

// Secrets and network policy for orb sandboxes (not builders).
export function orbPolicy(env: NodeJS.ProcessEnv): string[] {
  return [
    "--secrets", env.AOI_SECRETS || "none",
    ...list(env.AOI_ALLOW_DOMAINS).flatMap(domain => ["--allow-domain", domain]),
  ];
}

export function missingAmpDomains(env: NodeJS.ProcessEnv): string[] {
  const allowed = list(env.AOI_ALLOW_DOMAINS);
  if (!allowed.length) return [];
  return ampDomains.filter(domain => !allowed.some(rule =>
    rule === domain || (rule.startsWith("*.") && domain.endsWith(rule.slice(1)))));
}

export function types(path?: string): Record<string, Size> {
  const values: unknown = path ? JSON.parse(readFileSync(path, "utf8")) : defaults;
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("AOI_TYPES must contain an object keyed by ORB_TYPE");
  }
  const entries = Object.entries(values);
  if (!Object.hasOwn(values, "default") || entries.some(([, size]) =>
    !size || !Number.isSafeInteger(size.vcpus) || size.vcpus < 1 ||
    !Number.isSafeInteger(size.memMiB) || size.memMiB < 1)) {
    throw new Error("types.json needs a default entry and positive integer vcpus / memMiB for each type");
  }
  return Object.fromEntries(entries);
}
