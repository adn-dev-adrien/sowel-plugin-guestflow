/**
 * Sowel Plugin — guestFlow gate keys
 *
 * guestFlow keeps a list of keys to create: a stay enters it seven days before
 * its arrival, and leaves it as a revocation when cancelled. This plugin reads
 * that list every hour (and on the Refresh button), makes each stay a shared
 * access on the default profile (spec 181 R9), and reports every result back —
 * the invitation for the guest emails, or the failure and its reason.
 *
 * Each key may carry its stay (contract v3): the plugin then publishes one
 * device per property — occupied now, and the dates of the current or next
 * stay — flipped at the exact arrival and departure, and remembered on disk so
 * a restart while guestFlow is down keeps them.
 *
 * Home automation (spec 002): a bridge device, `home-bridge`, carries the
 * guest app's « Domotique » page — catalogue, readings and series up, the
 * guests' light commands down — between guestFlow and the `guest-home` recipe.
 * The plugin decides nothing there and sends no order to any equipment.
 *
 * Guest heating (spec 003): one « Thermostat voyageur » device per line of the
 * `guest_thermostats` setting — the blackboard on which `guest-home` writes the
 * guest's wish and `heater-cap` what the room does. The plugin stores, it decides
 * nothing.
 *
 * guestFlow holds no credential on the house; a Sowel that is down is noticed
 * by guestFlow itself, when the list has not been read for three hours.
 */

import { GuestFlowClient, GuestFlowError, checkBaseUrl } from "./client.js";
import { applyKeys } from "./sync.js";
import { BRIDGE_ID, HomeBridge } from "./home.js";
import {
  EMPTY_VALUES,
  GUEST_ORDER,
  STATUS_ORDER,
  dataOf,
  describeThermostat,
  isThermostatId,
  loadThermostats,
  parseGuestOrder,
  parseStatus,
  parseThermostats,
  saveThermostats,
  thermostatSourceId,
  type ThermostatLine,
  type ThermostatValues,
} from "./thermostats.js";
import {
  EMPTY_MEMORY,
  discoveredDeviceOf,
  loadMemory,
  nextBoundary,
  saveMemory,
  sourceIdOf,
  staysFromKeys,
  valuesOf,
  type StaysMemory,
} from "./stays.js";
import type {
  DeviceManager,
  EventBus,
  GateKey,
  GateResult,
  IntegrationPlugin,
  IntegrationSettingDef,
  IntegrationStatus,
  Logger,
  PluginDeps,
  PropertyRef,
  SettingsManager,
  SharedAccessApi,
} from "./types.js";

const PLUGIN_ID = "guestflow";
const POLL_INTERVAL_MS = 60 * 60_000;
const ALARM_SOURCE = "guestflow";
const ALARM_UNREACHABLE = "guestflow:unreachable";
const ALARM_KEYS = "guestflow:keys";
/** setTimeout's ceiling (~24.8 days): a later boundary is reached in several waits. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What the owner reads in the Activity feed and the alarm list (French, as the house). */
const REASONS: Record<string, string> = {
  disabled: "les accès partagés sont désactivés dans Sowel",
  unknown_profile: "le profil « Par défaut » n'est pas accordé au plugin guestFlow",
  profile_incomplete: "le profil « Par défaut » n'a aucun portail",
  no_end: "le séjour n'a pas de fin",
  outside_profile: "le séjour sort des dates du profil",
  implausible_stay: "séjour de plus de 31 jours refusé",
  invalid_stay: "le départ du séjour n'est pas après son arrivée",
  shared_access_off: "les accès partagés ne sont pas disponibles dans ce Sowel",
  internal_error: "erreur interne",
};

export function reasonOf(result: Extract<GateResult, { ok: false }>): string {
  return REASONS[result.error] ?? result.message;
}

const SETTINGS: IntegrationSettingDef[] = [
  {
    key: "base_url",
    label: "guestFlow address",
    type: "text",
    required: true,
    placeholder: "https://guestflow.example.com",
  },
  { key: "api_key", label: "API key (GATE_API_KEY)", type: "password", required: true },
  {
    key: "signing_secret",
    label: "Signing secret (GATE_SIGNING_SECRET)",
    type: "password",
    required: true,
  },
  {
    key: "guest_thermostats",
    label: "Thermostats voyageurs (one per line: propertyId: name)",
    type: "text",
    required: false,
    placeholder: "1: Chambre Nord",
  },
];

class GuestFlowPlugin implements IntegrationPlugin {
  readonly id = PLUGIN_ID;
  readonly name = "guestFlow";
  readonly description = "Gate keys and stays for guestFlow";
  readonly icon = "KeyRound";

  private readonly logger: Logger;
  private readonly eventBus: EventBus;
  private readonly settings: SettingsManager;
  private readonly sharedAccess: SharedAccessApi | undefined;
  private readonly deviceManager: DeviceManager;
  private readonly dataDir: string | undefined;

  private status: IntegrationStatus = "disconnected";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastPollAt: string | null = null;
  private running: Promise<void> | null = null;
  /** Alarm id → message raised: each raise reaches the Activity feed and the notifications. */
  private raised = new Map<string, string>();
  private stopped = true;
  /** The stays behind the devices: the last list read, or the one remembered on disk. */
  private memory: StaysMemory = EMPTY_MEMORY;
  private memoryLoaded = false;
  private boundaryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly home: HomeBridge;
  /** The « Thermostat voyageur » devices of the setting, and their last values. */
  private thermostats = new Map<string, { line: ThermostatLine; values: ThermostatValues }>();

  constructor(deps: PluginDeps) {
    this.logger = deps.logger;
    this.eventBus = deps.eventBus;
    this.settings = deps.settingsManager;
    this.sharedAccess = deps.sharedAccess;
    this.deviceManager = deps.deviceManager;
    this.dataDir = deps.dataDir;
    if (!this.dataDir) {
      this.logger.info("This Sowel gives plugins no data directory: stays are kept in memory only");
    }
    this.home = new HomeBridge({
      logger: this.logger,
      deviceManager: this.deviceManager,
      client: () => this.client(),
      isOccupied: (propertyId, now) => valuesOf(this.memory, propertyId, now).occupied,
      refreshStays: () => this.poll(),
      dataDir: this.dataDir,
    });
  }

  private client(): GuestFlowClient {
    return new GuestFlowClient({
      baseUrl: this.setting("base_url"),
      apiKey: this.setting("api_key"),
      signingSecret: this.setting("signing_secret"),
    });
  }

  private setting(key: string): string {
    return (this.settings.get(`integration.${PLUGIN_ID}.${key}`) ?? "").trim();
  }

  getStatus(): IntegrationStatus {
    return this.status;
  }

  isConfigured(): boolean {
    return Boolean(this.setting("base_url") && this.setting("api_key") && this.setting("signing_secret"));
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return SETTINGS;
  }

  getPollingInfo(): { lastPollAt: string; intervalMs: number } | null {
    return { lastPollAt: this.lastPollAt ?? "", intervalMs: POLL_INTERVAL_MS };
  }

  async start(options?: { pollOffset?: number }): Promise<void> {
    this.stopped = false;
    if (!this.isConfigured()) {
      this.status = "not_configured";
      return;
    }
    try {
      checkBaseUrl(this.setting("base_url"));
    } catch (err) {
      this.status = "error";
      this.logger.error(
        { baseUrl: this.setting("base_url"), err: err instanceof Error ? err.message : String(err) },
        "guestFlow address refused: an https URL is required",
      );
      return;
    }
    if (!this.sharedAccess) {
      this.logger.warn(
        "This Sowel has no shared access (spec 181): stays are published, keys are reported shared_access_off",
      );
    }
    this.restoreMemory();
    this.startThermostats();
    // Connected means « running »: a failed read is an alarm, and the owner
    // keeps the Refresh button to read again.
    this.status = "connected";
    this.eventBus.emit({ type: "system.integration.connected", integrationId: this.id });
    this.schedule(options?.pollOffset ?? 0);
    this.home.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.clearBoundary();
    await this.home.stop();
    await this.running?.catch(() => {});
    this.clearBoundary();
    for (const id of [...Object.keys(this.memory.properties).map(sourceIdOf), ...this.thermostats.keys()]) {
      try {
        this.deviceManager.updateDeviceStatus(PLUGIN_ID, id, "offline");
      } catch {
        // the core is going down with us
      }
    }
    if (this.status === "connected") {
      this.eventBus.emit({ type: "system.integration.disconnected", integrationId: this.id });
    }
    this.status = "disconnected";
  }

  /** Orders: the bridge's (from `guest-home`) and the thermostats' (from `guest-home` and `heater-cap`). */
  async executeOrder(device: unknown, orderKeyOrDispatchConfig: unknown, value: unknown): Promise<void> {
    const sourceId = (device as { sourceDeviceId?: unknown } | null)?.sourceDeviceId;
    const key = orderKeyOf(orderKeyOrDispatchConfig);
    if (isThermostatId(sourceId) && this.thermostats.has(sourceId)) {
      this.thermostatOrder(sourceId, key, value);
      return;
    }
    if (sourceId !== undefined && sourceId !== BRIDGE_ID) {
      throw new Error(`guestFlow device ${String(sourceId)} takes no order`);
    }
    await this.home.order(key, value);
  }

  // ── Guest thermostats (spec 003) ───────────────────────────

  private startThermostats(): void {
    const { lines, ignored } = parseThermostats(this.setting("guest_thermostats"));
    for (const line of ignored) {
      this.logger.warn({ line }, "guest_thermostats: line ignored (expected « propertyId: name »)");
    }
    let saved: Record<string, ThermostatValues> = {};
    if (this.dataDir) {
      try {
        saved = loadThermostats(this.dataDir);
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "Thermostats memory unreadable: starting empty",
        );
      }
    }
    this.thermostats = new Map();
    for (const line of lines) {
      const id = thermostatSourceId(line);
      const values = saved[id] ?? EMPTY_VALUES;
      this.thermostats.set(id, { line, values });
      try {
        this.deviceManager.upsertFromDiscovery(PLUGIN_ID, PLUGIN_ID, describeThermostat(line));
        this.deviceManager.updateDeviceStatus(PLUGIN_ID, id, "online");
        this.deviceManager.updateDeviceData(PLUGIN_ID, id, dataOf(line, values));
      } catch (err) {
        this.logger.warn(
          { device: id, err: err instanceof Error ? err.message : String(err) },
          "Thermostat device could not be declared",
        );
      }
    }
  }

  private thermostatOrder(sourceId: string, key: string, value: unknown): void {
    const entry = this.thermostats.get(sourceId);
    if (!entry) throw new Error(`guestFlow device ${sourceId} takes no order`);
    let values: ThermostatValues;
    if (key === GUEST_ORDER) {
      const wish = parseGuestOrder(value);
      const now = valuesOf(this.memory, entry.line.propertyId, Date.now());
      if (!now.occupied) throw new Error("not_occupied");
      values = { ...entry.values, guestMode: wish.mode, guestSetpoint: wish.setpoint, guestStay: now.arrival };
    } else if (key === STATUS_ORDER) {
      values = { ...entry.values, ...parseStatus(value) };
    } else {
      throw new Error(`Unsupported order: ${key || "(none)"}`);
    }
    entry.values = values;
    this.deviceManager.updateDeviceData(PLUGIN_ID, sourceId, dataOf(entry.line, values));
    this.saveThermostats();
  }

  private saveThermostats(): void {
    if (!this.dataDir) return;
    const all: Record<string, ThermostatValues> = {};
    for (const [id, e] of this.thermostats) all[id] = e.values;
    try {
      saveThermostats(this.dataDir, all);
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Thermostats memory could not be written",
      );
    }
  }

  /** « Relever maintenant »: the integration's Refresh button. */
  async refresh(): Promise<void> {
    await this.poll();
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.poll();
      this.schedule(POLL_INTERVAL_MS);
    }, delayMs);
  }

  /** One read at a time: a Refresh during an hourly read waits for it. */
  private poll(): Promise<void> {
    if (!this.running) {
      this.running = this.readOnce().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async readOnce(): Promise<void> {
    if (!this.isConfigured()) return;
    const client = this.client();
    let results: GateResult[];
    try {
      const { keys, properties } = await client.list();
      this.takeStays(keys, properties);
      results = this.sharedAccess ? applyKeys(this.sharedAccess, keys) : keys.map(sharedAccessOff);
      await client.results(results);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn({ err: message }, "guestFlow read failed");
      this.raise(
        ALARM_UNREACHABLE,
        "error",
        err instanceof GuestFlowError && err.impostor
          ? "Une réponse ne vient pas de guestFlow (signature invalide) : aucune clé créée, rien envoyé"
          : err instanceof GuestFlowError && (err.status === 401 || err.status === 403)
            ? "guestFlow refuse la clé ou la signature : vérifier les secrets du plugin"
            : "guestFlow ne répond pas : les clés du portail ne sont plus relevées",
      );
      return;
    }
    this.lastPollAt = new Date().toISOString();
    this.resolve(ALARM_UNREACHABLE, "guestFlow répond de nouveau");

    const failed = results.filter((r): r is Extract<GateResult, { ok: false }> => !r.ok);
    this.logger.info(
      { keys: results.length, failed: failed.length },
      "guestFlow keys read and results reported",
    );
    if (failed.length > 0) {
      const reasons = [...new Set(failed.map(reasonOf))].join(" ; ");
      this.raise(
        ALARM_KEYS,
        "warning",
        failed.length === 1
          ? `1 clé de séjour n'a pas pu être créée : ${reasons}`
          : `${failed.length} clés de séjour n'ont pas pu être créées : ${reasons}`,
      );
    } else {
      this.resolve(ALARM_KEYS, "Toutes les clés de séjour sont créées");
    }
  }

  // ── Stays ──────────────────────────────────────────────────

  /** At start: the devices as last read, before guestFlow answers (or if it never does). */
  private restoreMemory(): void {
    if (!this.memoryLoaded && this.dataDir) {
      try {
        const memory = loadMemory(this.dataDir);
        if (memory) {
          this.memory = memory;
          this.logger.info({ stays: memory.stays.length }, "Stays restored from the last list read");
        }
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "Stays memory unreadable: starting empty",
        );
      }
    }
    this.memoryLoaded = true;
    this.publishStays(true);
  }

  private takeStays(keys: GateKey[], properties: PropertyRef[]): void {
    const { memory, ignored } = staysFromKeys(keys, this.memory, properties);
    for (const i of ignored) {
      this.logger.warn({ reservationId: i.reservationId, error: i.error }, "Stay ignored for the devices");
    }
    const changed = JSON.stringify(memory) !== JSON.stringify(this.memory);
    this.memory = memory;
    this.memoryLoaded = true;
    if (changed && this.dataDir) {
      try {
        saveMemory(this.dataDir, memory);
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "Stays memory could not be written",
        );
      }
    }
    this.publishStays(true);
  }

  /** Push every property's values; `discover` also declares the devices. */
  private publishStays(discover: boolean): void {
    const now = Date.now();
    for (const [id, name] of Object.entries(this.memory.properties)) {
      const sourceId = sourceIdOf(id);
      try {
        if (discover) {
          this.deviceManager.upsertFromDiscovery(PLUGIN_ID, PLUGIN_ID, discoveredDeviceOf(name, id));
          this.deviceManager.updateDeviceStatus(PLUGIN_ID, sourceId, "online");
        }
        const values = valuesOf(this.memory, id, now);
        this.deviceManager.updateDeviceData(PLUGIN_ID, sourceId, { ...values, propertyId: Number(id) });
      } catch (err) {
        this.logger.warn(
          { property: id, err: err instanceof Error ? err.message : String(err) },
          "Stay device could not be updated",
        );
      }
    }
    this.scheduleBoundary(now);
  }

  /** Wake at the next arrival or departure, to flip `occupied` on the dot. */
  private scheduleBoundary(now: number): void {
    this.clearBoundary();
    if (this.stopped) return;
    const next = nextBoundary(this.memory, now);
    if (next === null) return;
    const delay = Math.min(next - now, MAX_TIMER_MS);
    this.boundaryTimer = setTimeout(() => {
      this.boundaryTimer = null;
      this.publishStays(false);
    }, delay);
  }

  private clearBoundary(): void {
    if (this.boundaryTimer) clearTimeout(this.boundaryTimer);
    this.boundaryTimer = null;
  }

  private raise(alarmId: string, level: "warning" | "error", message: string): void {
    if (this.raised.get(alarmId) === message) return;
    this.raised.set(alarmId, message);
    this.eventBus.emit({ type: "system.alarm.raised", alarmId, level, source: ALARM_SOURCE, message });
  }

  private resolve(alarmId: string, message: string): void {
    if (!this.raised.delete(alarmId)) return;
    this.eventBus.emit({ type: "system.alarm.resolved", alarmId, source: ALARM_SOURCE, message });
  }
}

/** The core passes the order key, or a dispatch config carrying it. */
function orderKeyOf(orderKeyOrDispatchConfig: unknown): string {
  if (typeof orderKeyOrDispatchConfig === "string") return orderKeyOrDispatchConfig;
  const config = (orderKeyOrDispatchConfig ?? {}) as Record<string, unknown>;
  const candidate = config.orderKey ?? config.key ?? config.alias;
  return typeof candidate === "string" ? candidate : "";
}

/** Without shared access, every key is answered, and none is created. */
function sharedAccessOff(key: GateKey): GateResult {
  return {
    reservationId: key.reservationId,
    action: key.action,
    ok: false,
    error: "shared_access_off",
    message: "This Sowel has no shared access: no key can be created or revoked",
  };
}

export function createPlugin(deps: PluginDeps): IntegrationPlugin {
  return new GuestFlowPlugin(deps);
}
