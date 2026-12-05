import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { createPlugin } from "../src/index.js";
import { signResponse } from "../src/client.js";
import { BRIDGE_ID } from "../src/home.js";
import { parseThermostats } from "../src/thermostats.js";
import type { DeviceManager, DiscoveredDevice, PluginDeps } from "../src/types.js";

// Spec 003 — « Thermostat voyageur » devices and heating commands. The plugin stores, it decides nothing.

const NOW = "2026-10-07T12:00:00+02:00";
const ARRIVAL = "2026-10-06T16:00:00+02:00";
const stayKey = (propertyId: number, arrival: string, departure: string) => ({
  reservationId: `r${propertyId}`,
  action: "create",
  label: "L",
  startsAt: arrival,
  endsAt: departure,
  stay: { propertyId, propertyName: `P${propertyId}`, arrival, departure },
});
/** Property 1 occupied now, property 2 arrives tomorrow. */
const KEYS = [
  stayKey(1, ARRIVAL, "2026-10-09T10:00:00+02:00"),
  stayKey(2, "2026-10-08T16:00:00+02:00", "2026-10-10T10:00:00+02:00"),
];

function guestFlow(opts: { commands?: unknown[][]; contract1?: boolean } = {}) {
  const results: unknown[] = [];
  const batches = [...(opts.commands ?? [])];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      const u = new URL(String(url));
      const reqSig = (init.headers as Record<string, string>)["X-Gate-Signature"];
      const answer = (json: unknown) => {
        const text = JSON.stringify(json);
        return new Response(text, { status: 200, headers: { "X-Gate-Response-Signature": signResponse("s", reqSig, text) } });
      };
      if (u.pathname.endsWith("/gate/keys")) return answer({ keys: KEYS });
      if (u.pathname.endsWith("/home/commands")) return answer({ commands: batches.shift() ?? [] });
      if (u.pathname.endsWith("/commands/results")) results.push(JSON.parse(String(init.body)));
      return answer({ selection: [], stored: 1 });
    }),
  );
  return { results };
}

function build(opts: { thermostats?: string; dataDir?: string } = {}) {
  const settings = new Map<string, string>([
    ["integration.guestflow.base_url", "https://gf.example.org"],
    ["integration.guestflow.api_key", "k"],
    ["integration.guestflow.signing_secret", "s"],
  ]);
  if (opts.thermostats !== undefined) settings.set("integration.guestflow.guest_thermostats", opts.thermostats);
  const discovered = new Map<string, DiscoveredDevice>();
  const writes: { id: string; payload: Record<string, unknown> }[] = [];
  const status = new Map<string, string>();
  const warnings: unknown[] = [];
  const manager: DeviceManager = {
    upsertFromDiscovery: (_i, _s, d) => void discovered.set(d.friendlyName, d),
    updateDeviceData: (_i, id, payload) => void writes.push({ id, payload }),
    updateDeviceStatus: (_i, id, s) => void status.set(id, s),
  };
  const noop = () => {};
  const deps: PluginDeps = {
    logger: { info: noop, warn: (o: unknown) => void warnings.push(o), error: noop, debug: noop },
    eventBus: { emit: noop },
    settingsManager: { get: (k) => settings.get(k), set: (k, v) => void settings.set(k, v) },
    deviceManager: manager,
    pluginDir: "/tmp",
    dataDir: opts.dataDir,
    sharedAccess: { profiles: () => [], upsert: (id) => ({ id, code: "C", invitationUrl: "U" }), revoke: noop, list: () => [] },
  };
  const last = (id: string) =>
    Object.assign({}, ...writes.filter((w) => w.id === id).map((w) => w.payload)) as Record<string, unknown>;
  return { plugin: createPlugin(deps), discovered, writes, status, warnings, last };
}

const dev = (id: string) => ({ sourceDeviceId: id });
const wish = (mode: string, setpoint?: number | null) => JSON.stringify({ mode, setpoint });
const STATUS = { preheated: true, heating: true, target: 21, cut: "window", ownerMode: "auto" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the guest_thermostats setting", () => {
  it("parses one room per line, ranks per property, and ignores malformed lines", () => {
    const { lines, ignored } = parseThermostats(
      "1: Chambre Nord\n\n1:Chambre Est\r\n2 : Grenier\nnope\n: x\n3:\nabc: y\n",
    );
    expect(lines).toEqual([
      { propertyId: 1, name: "Chambre Nord", rank: 1 },
      { propertyId: 1, name: "Chambre Est", rank: 2 },
      { propertyId: 2, name: "Grenier", rank: 1 },
    ]);
    expect(ignored).toEqual(["nope", ": x", "3:", "abc: y"]);
  });

  it("empty or absent: no device", async () => {
    const a = build();
    await a.plugin.start();
    const b = build({ thermostats: "  \n" });
    await b.plugin.start();
    expect([...a.discovered.keys(), ...b.discovered.keys()].filter((k) => k.startsWith("thermostat"))).toEqual([]);
    await a.plugin.stop();
    await b.plugin.stop();
  });

  it("is declared in the settings schema, optional", () => {
    const def = build().plugin.getSettingsSchema().find((s) => s.key === "guest_thermostats");
    expect(def).toMatchObject({ type: "text", required: false });
  });
});

describe("the thermostat devices", () => {
  it("declares one per line with stable ids, the nine data and the two orders, online", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    guestFlow();
    const { plugin, discovered, status, last, warnings } = build({ thermostats: "1: Chambre Nord\nbad\n1: Grenier" });
    await plugin.start();
    expect([...discovered.keys()].filter((k) => k.startsWith("thermostat"))).toEqual([
      "thermostat-1-1",
      "thermostat-1-2",
    ]);
    const d = discovered.get("thermostat-1-1")!;
    expect(d.model).toBe("Thermostat voyageur Chambre Nord");
    expect(d.data.map((x) => `${x.key}:${x.type}`)).toEqual([
      "propertyId:number",
      "guestMode:text",
      "guestSetpoint:number",
      "guestStay:text",
      "preheated:boolean",
      "heating:boolean",
      "target:number",
      "cut:text",
      "ownerMode:text",
    ]);
    expect(d.orders.map((x) => x.key)).toEqual(["guest_order", "thermostat_status"]);
    expect(status.get("thermostat-1-2")).toBe("online");
    expect(last("thermostat-1-1")).toMatchObject({ propertyId: 1, guestMode: "", guestSetpoint: null, preheated: false });
    expect(warnings).toHaveLength(1);
    await plugin.stop();
    expect(status.get("thermostat-1-1")).toBe("offline");
  });

  it("keeps the id when a room is renamed", async () => {
    const a = build({ thermostats: "1: Chambre Nord" });
    await a.plugin.start();
    const b = build({ thermostats: "1: Chambre du Nord" });
    await b.plugin.start();
    expect([...b.discovered.keys()]).toEqual([...a.discovered.keys()]);
    await a.plugin.stop();
    await b.plugin.stop();
  });

  it("stamps a guest order with the arrival of the stay occupying the property now", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    guestFlow();
    const { plugin, last } = build({ thermostats: "1: Nord" });
    await plugin.refresh!();
    await plugin.start();
    await plugin.executeOrder(dev("thermostat-1-1"), "guest_order", wish("comfort", 20.5));
    expect(last("thermostat-1-1")).toMatchObject({ guestMode: "comfort", guestSetpoint: 20.5, guestStay: ARRIVAL });
    await plugin.executeOrder(dev("thermostat-1-1"), { orderKey: "guest_order" }, wish("frost"));
    expect(last("thermostat-1-1")).toMatchObject({ guestMode: "frost", guestSetpoint: null });
    await plugin.stop();
  });

  it("refuses a guest order when no stay occupies the property, and stores nothing", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    guestFlow();
    const { plugin, writes } = build({ thermostats: "2: Est" });
    await plugin.refresh!();
    await plugin.start();
    const before = writes.length;
    await expect(plugin.executeOrder(dev("thermostat-2-1"), "guest_order", wish("comfort", 20))).rejects.toThrow(
      "not_occupied",
    );
    expect(writes).toHaveLength(before);
    await plugin.stop();
  });

  it("stores the five values of thermostat_status", async () => {
    const { plugin, last } = build({ thermostats: "1: Nord" });
    await plugin.start();
    await plugin.executeOrder(dev("thermostat-1-1"), "thermostat_status", JSON.stringify(STATUS));
    expect(last("thermostat-1-1")).toMatchObject(STATUS);
    await plugin.executeOrder(dev("thermostat-1-1"), "thermostat_status", JSON.stringify({ ...STATUS, cut: null, heating: false }));
    expect(last("thermostat-1-1")).toMatchObject({ cut: "", heating: false });
    await plugin.stop();
  });

  it("refuses any other shape, and stores nothing", async () => {
    vi.useFakeTimers({ now: new Date(NOW) });
    guestFlow();
    const { plugin, writes } = build({ thermostats: "1: Nord" });
    await plugin.refresh!();
    await plugin.start();
    const before = writes.length;
    const t = dev("thermostat-1-1");
    for (const bad of ["not json", "[]", "null", "{}", wish("hot", 20), JSON.stringify({ mode: "comfort", setpoint: "20" })]) {
      await expect(plugin.executeOrder(t, "guest_order", bad)).rejects.toThrow(/Unreadable/);
    }
    for (const bad of ["{}", JSON.stringify({ ...STATUS, preheated: "yes" }), JSON.stringify({ ...STATUS, target: null }), JSON.stringify({ ...STATUS, cut: "door" }), JSON.stringify({ ...STATUS, ownerMode: 3 })]) {
      await expect(plugin.executeOrder(t, "thermostat_status", bad)).rejects.toThrow(/Unreadable/);
    }
    await expect(plugin.executeOrder(t, "unknown", "{}")).rejects.toThrow(/Unsupported/);
    await expect(plugin.executeOrder(dev("thermostat-9-9"), "guest_order", "{}")).rejects.toThrow(/takes no order/);
    expect(writes).toHaveLength(before);
    await plugin.stop();
  });

  it("restores the last values from the data directory at start", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "gf-thermo-"));
    try {
      vi.useFakeTimers({ now: new Date(NOW) });
      guestFlow();
      const first = build({ thermostats: "1: Nord", dataDir });
      await first.plugin.refresh!();
      await first.plugin.start();
      await first.plugin.executeOrder(dev("thermostat-1-1"), "guest_order", wish("comfort", 19));
      await first.plugin.executeOrder(dev("thermostat-1-1"), "thermostat_status", JSON.stringify(STATUS));
      await first.plugin.stop();
      const second = build({ thermostats: "1: Nord", dataDir });
      await second.plugin.start();
      expect(second.last("thermostat-1-1")).toMatchObject({ guestMode: "comfort", guestSetpoint: 19, guestStay: ARRIVAL, ...STATUS });
      await second.plugin.stop();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("heating commands", () => {
  const heating = (id: number, propertyId: number, payload: unknown = { mode: "comfort", setpoint: 20 }) => ({
    id,
    kind: "heating",
    propertyId,
    equipmentId: "heater1",
    payload,
    issuedAt: "2026-10-07T09:59:55Z",
  });
  const light = { id: 3, propertyId: 1, equipmentId: "light1", value: "on", issuedAt: "2026-10-07T09:59:55Z" };

  async function run(commands: unknown[]) {
    vi.useFakeTimers({ now: new Date(NOW) });
    const gf = guestFlow({ commands: [commands] });
    const b = build({ thermostats: "1: Nord" });
    await b.plugin.refresh!();
    await b.plugin.start();
    await vi.advanceTimersByTimeAsync(0);
    const published = b.writes.filter((w) => w.id === BRIDGE_ID && "home_command" in w.payload).map((w) => JSON.parse(String(w.payload.home_command)));
    await b.plugin.stop();
    return { published, results: gf.results };
  }

  it("publishes a heating command with its kind and payload, like a light", async () => {
    const { published } = await run([heating(1, 1, { mode: "frost" }), light]);
    expect(published).toEqual([
      { id: 1, kind: "heating", propertyId: 1, equipmentId: "heater1", payload: { mode: "frost", setpoint: null }, issuedAt: "2026-10-07T09:59:55Z" },
      { id: 3, propertyId: 1, equipmentId: "light1", value: "on", issuedAt: "2026-10-07T09:59:55Z" },
    ]);
  });

  it("applies the occupancy guard to a heating command unchanged", async () => {
    const { published, results } = await run([heating(5, 2)]);
    expect(published).toEqual([]);
    expect(results).toEqual([{ results: [{ id: 5, ok: false, reason: "not_occupied" }] }]);
  });

  it("answers invalid_command for a malformed heating command or an unknown kind", async () => {
    const { published, results } = await run([
      heating(6, 1, { mode: "hot", setpoint: 20 }),
      heating(7, 1, null),
      { ...light, id: 8, kind: "blind" },
    ]);
    expect(published).toEqual([]);
    expect(results).toEqual([
      {
        results: [
          { id: 6, ok: false, reason: "invalid_command" },
          { id: 7, ok: false, reason: "invalid_command" },
          { id: 8, ok: false, reason: "invalid_command" },
        ],
      },
    ]);
  });

  it("keeps working with a guestFlow of contract 1: a command without kind is a light", async () => {
    const { published } = await run([light]);
    expect(published).toHaveLength(1);
    expect(published[0]).not.toHaveProperty("kind");
  });
});
