import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredDevice } from "./types.js";

// ============================================================
// Spec 003: « Thermostat voyageur » devices. One per room of the setting
// `guest_thermostats`, the blackboard `guest-home` (the guest's wish) and
// `heater-cap` (what the room does) share. The plugin stores, it decides
// nothing — except refusing a wish when no stay occupies the property now.
// ============================================================

export const GUEST_ORDER = "guest_order";
export const STATUS_ORDER = "thermostat_status";
const FILE = "thermostats.json";

export interface ThermostatLine {
  propertyId: number;
  name: string;
  /** Rank among the property's lines, from 1: renaming a room keeps its id. */
  rank: number;
}

/** The values the device carries, as last stored. */
export interface ThermostatValues {
  guestMode: "comfort" | "frost" | "";
  guestSetpoint: number | null;
  guestStay: string;
  preheated: boolean;
  heating: boolean;
  target: number | null;
  cut: "window" | "";
  ownerMode: string;
}

export const EMPTY_VALUES: ThermostatValues = {
  guestMode: "",
  guestSetpoint: null,
  guestStay: "",
  preheated: false,
  heating: false,
  target: null,
  cut: "",
  ownerMode: "",
};

export function thermostatSourceId(line: ThermostatLine): string {
  return `thermostat-${line.propertyId}-${line.rank}`;
}

export function isThermostatId(sourceId: unknown): sourceId is string {
  return typeof sourceId === "string" && /^thermostat-\d+-\d+$/.test(sourceId);
}

/** `propertyId: name`, one per line; a malformed line is returned in `ignored`. */
export function parseThermostats(text: string): { lines: ThermostatLine[]; ignored: string[] } {
  const lines: ThermostatLine[] = [];
  const ignored: string[] = [];
  const ranks = new Map<number, number>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+)\s*:\s*(.+)$/.exec(line);
    const propertyId = m ? Number(m[1]) : NaN;
    const name = m ? m[2].trim() : "";
    if (!m || !Number.isSafeInteger(propertyId) || !name) {
      ignored.push(line);
      continue;
    }
    const rank = (ranks.get(propertyId) ?? 0) + 1;
    ranks.set(propertyId, rank);
    lines.push({ propertyId, name, rank });
  }
  return { lines, ignored };
}

export function describeThermostat(line: ThermostatLine): DiscoveredDevice {
  return {
    friendlyName: thermostatSourceId(line),
    manufacturer: "guestFlow",
    model: `Thermostat voyageur ${line.name}`,
    data: [
      { key: "propertyId", type: "number", category: "generic" },
      { key: "guestMode", type: "text", category: "generic" },
      { key: "guestSetpoint", type: "number", category: "generic" },
      { key: "guestStay", type: "text", category: "generic" },
      { key: "preheated", type: "boolean", category: "generic" },
      { key: "heating", type: "boolean", category: "generic" },
      { key: "target", type: "number", category: "generic" },
      { key: "cut", type: "text", category: "generic" },
      { key: "ownerMode", type: "text", category: "generic" },
    ],
    orders: [
      { key: GUEST_ORDER, type: "text", category: "generic" },
      { key: STATUS_ORDER, type: "text", category: "generic" },
    ],
  };
}

function parseObject(text: unknown, what: string): Record<string, unknown> {
  if (typeof text !== "string") throw new Error(`Unreadable ${what}: JSON text expected`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Unreadable ${what}: not JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Unreadable ${what}: an object is expected`);
  }
  return parsed as Record<string, unknown>;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** `{ mode, setpoint }` from `guest-home`. Shape only: the recipe holds the rules. */
export function parseGuestOrder(text: unknown): { mode: "comfort" | "frost"; setpoint: number | null } {
  const o = parseObject(text, "guest order");
  if (o.mode !== "comfort" && o.mode !== "frost") throw new Error("Unreadable guest order: mode");
  if (o.setpoint !== undefined && o.setpoint !== null && !finite(o.setpoint)) {
    throw new Error("Unreadable guest order: setpoint");
  }
  return { mode: o.mode, setpoint: (o.setpoint as number | null | undefined) ?? null };
}

/** `{ preheated, heating, target, cut, ownerMode }` from `heater-cap`. */
export function parseStatus(
  text: unknown,
): Pick<ThermostatValues, "preheated" | "heating" | "target" | "cut" | "ownerMode"> {
  const o = parseObject(text, "thermostat status");
  if (typeof o.preheated !== "boolean") throw new Error("Unreadable thermostat status: preheated");
  if (typeof o.heating !== "boolean") throw new Error("Unreadable thermostat status: heating");
  if (!finite(o.target)) throw new Error("Unreadable thermostat status: target");
  if (o.cut !== undefined && o.cut !== null && o.cut !== "" && o.cut !== "window") {
    throw new Error("Unreadable thermostat status: cut");
  }
  if (typeof o.ownerMode !== "string") throw new Error("Unreadable thermostat status: ownerMode");
  return {
    preheated: o.preheated,
    heating: o.heating,
    target: o.target,
    cut: o.cut === "window" ? "window" : "",
    ownerMode: o.ownerMode,
  };
}

function valuesFromDisk(raw: unknown): ThermostatValues {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    guestMode: o.guestMode === "comfort" || o.guestMode === "frost" ? o.guestMode : "",
    guestSetpoint: finite(o.guestSetpoint) ? o.guestSetpoint : null,
    guestStay: typeof o.guestStay === "string" ? o.guestStay : "",
    preheated: o.preheated === true,
    heating: o.heating === true,
    target: finite(o.target) ? o.target : null,
    cut: o.cut === "window" ? "window" : "",
    ownerMode: typeof o.ownerMode === "string" ? o.ownerMode : "",
  };
}

/** The last values of every device, by source id: read at start, written whole at each change. */
export function loadThermostats(dataDir: string): Record<string, ThermostatValues> {
  let text: string;
  try {
    text = readFileSync(join(dataDir, FILE), "utf8");
  } catch {
    return {};
  }
  const raw = JSON.parse(text) as { thermostats?: Record<string, unknown> };
  const out: Record<string, ThermostatValues> = {};
  for (const [id, v] of Object.entries(raw.thermostats ?? {})) out[id] = valuesFromDisk(v);
  return out;
}

export function saveThermostats(dataDir: string, thermostats: Record<string, ThermostatValues>): void {
  mkdirSync(dataDir, { recursive: true });
  const target = join(dataDir, FILE);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ savedAt: new Date().toISOString(), thermostats }));
  renameSync(temp, target);
}

/** Data as pushed to the device; an empty number is null. */
export function dataOf(line: ThermostatLine, v: ThermostatValues): Record<string, unknown> {
  return { propertyId: line.propertyId, ...v };
}
