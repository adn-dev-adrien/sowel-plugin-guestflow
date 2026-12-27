// ============================================================
// Local copies of the Sowel types this plugin touches (no import from the
// core: a plugin ships alone).
// ============================================================

export interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  info(msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  warn(msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  error(msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
  debug(msg: string): void;
}

export interface EventBus {
  emit(event: unknown): void;
}

export interface SettingsManager {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

/** Sowel's access status (spec 181). */
export type AccessState =
  | "live"
  | "outside_hours"
  | "not_yet"
  | "ended"
  | "suspended"
  | "revoked"
  | "no_gate";

/** `deps.sharedAccess`, bound to this plugin (spec 181 R9). */
export interface SharedAccessApi {
  profiles(): { id: string; name: string; isDefault: boolean; complete: boolean }[];
  upsert(
    externalId: string,
    input: { profileId?: string; label: string; from: string | null; until: string },
  ): { id: string; code: string | null; invitationUrl: string | null };
  revoke(externalId: string): void;
  list(): {
    externalId: string;
    state: AccessState;
    code: string | null;
    invitationUrl: string | null;
  }[];
}

export interface DiscoveredDevice {
  friendlyName: string;
  manufacturer?: string;
  model?: string;
  data: { key: string; type: "boolean" | "number" | "enum" | "text"; category: string; unit?: string }[];
  orders: { key: string; type: "boolean" | "number" | "enum" | "text"; category: string; enumValues?: string[] }[];
}

/** The part of `deps.deviceManager` this plugin calls (scoped to its own id). */
export interface DeviceManager {
  upsertFromDiscovery(integrationId: string, source: string, discovered: DiscoveredDevice): void;
  updateDeviceData(
    integrationId: string,
    sourceDeviceId: string,
    payload: Record<string, unknown>,
    sourceTimestamp?: number,
  ): void;
  updateDeviceStatus(integrationId: string, sourceDeviceId: string, status: "online" | "offline"): void;
}

export interface PluginDeps {
  logger: Logger;
  eventBus: EventBus;
  settingsManager: SettingsManager;
  deviceManager: DeviceManager;
  pluginDir: string;
  /** Where the plugin may keep state across updates. Absent on an engine that has none. */
  dataDir?: string;
  sharedAccess?: SharedAccessApi;
}

export type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

export interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
  placeholder?: string;
  defaultValue?: string;
}

export interface IntegrationPlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  getStatus(): IntegrationStatus;
  isConfigured(): boolean;
  getSettingsSchema(): IntegrationSettingDef[];
  start(options?: { pollOffset?: number }): Promise<void>;
  stop(): Promise<void>;
  executeOrder(device: unknown, orderKey: unknown, value: unknown): Promise<void>;
  refresh?(): Promise<void>;
  getPollingInfo?(): { lastPollAt: string; intervalMs: number } | null;
}

// ── The wire contract with guestFlow ─────────────────────────

/** The stay behind a key (contract v3). Optional: older guestFlows do not send it. */
export interface Stay {
  propertyId: number;
  propertyName: string;
  /** ISO-8601 with offset. */
  arrival: string;
  departure: string;
}

/** A property guestFlow names beside the keys (contract v4), with or without a stay in sight. */
export interface PropertyRef {
  propertyId: number;
  propertyName: string;
}

export interface GateKey {
  reservationId: string;
  action: "create" | "revoke";
  label: string;
  startsAt: string;
  endsAt: string;
  stay?: Stay;
}

export type GateResult =
  | {
      reservationId: string;
      action: "create" | "revoke";
      ok: true;
      state: AccessState;
      code?: string | null;
      url?: string | null;
    }
  | {
      reservationId: string;
      action: "create" | "revoke";
      ok: false;
      error: string;
      message: string;
    };

// ── Home automation (spec 002), `/public/v1/home/**` ─────────

export interface HomeCatalogEntry {
  id: string;
  name: string;
  zonePath: string;
  type: string;
  guestSwitchable?: boolean;
  readings: { alias: string; category: string; unit: string | null }[];
}

export interface HomeSelectionPair {
  equipmentId: string;
  alias: string;
}

export interface HomeReading {
  equipmentId: string;
  alias: string;
  value: unknown;
  unit: string | null;
  measuredAt: string;
}

export interface HomeSeries {
  equipmentId: string;
  alias: string;
  buckets: { time: string; value: number }[];
}

/** What the guest asked of a heating (contract 2): the wish, validated by the recipe, not here. */
export interface HeatingPayload {
  mode: "comfort" | "frost";
  setpoint: number | null;
}

interface HomeCommandBase {
  id: number;
  propertyId: number;
  equipmentId: string;
  issuedAt: string;
}

/** A light's command; `kind` is absent from a guestFlow that speaks contract 1. */
export interface LightCommand extends HomeCommandBase {
  kind?: "light";
  value: "on" | "off";
}

export interface HeatingCommand extends HomeCommandBase {
  kind: "heating";
  payload: HeatingPayload;
}

export type HomeCommand = LightCommand | HeatingCommand;

export interface HomeResult {
  id: number;
  ok: boolean;
  reason?: string;
}
