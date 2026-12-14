import type { CARD_CONFIG_TYPE } from "./constants.js";
import type { DeviceRegistryEntry, EntityDisplayEntry } from "./core/registry-types.js";

// -- Home Assistant types (subset used by this project) --

export interface HassEntity {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
}

/** Home Assistant's frontend translator: a key and its placeholders to text, "" where it holds no such key. */
export type LocalizeFunc = (key: string, values?: Record<string, string | number>) => string;

/**
 * One part of a name the frontend's `formatEntityName` composes: the entity's own name, the name of its device, of
 * that device's parent, of its area or its floor, or a literal text.
 */
export type EntityNameItem = { type: "entity" | "device" | "parent_device" | "area" | "floor" } | { type: "text"; text: string };

export interface HomeAssistant {
  states: Record<string, HassEntity>;
  /** The enabled entities of the entity registry, by entity id. */
  entities?: Record<string, EntityDisplayEntry>;
  /** The device registry, by device id, a child device's entry completed from its parent's. */
  devices?: Record<string, DeviceRegistryEntry>;
  services: Record<string, Record<string, unknown>>;
  language: string;
  user?: { is_admin: boolean };
  callService: (domain: string, service: string, data?: Record<string, unknown>, target?: Record<string, unknown>) => Promise<void>;
  callWS: <T = unknown>(msg: Record<string, unknown>) => Promise<T>;
  formatEntityState?: (entity: HassEntity) => string;
  /**
   * The frontend's entity naming: the parts `items` asks for, in that order, joined by a space or `separator`.
   * The frontend also accepts a call without items and answers it from the state's attributes; the card always
   * names the parts it wants, so the items are required here.
   */
  formatEntityName?: (stateObj: HassEntity, items: EntityNameItem[], options?: { separator?: string }) => string;
  /** The frontend's translator for the strings it has loaded; "" for a key it does not hold. */
  localize?: LocalizeFunc;
  /** Load a backend translation category, as the frontend does, resolving to a translator that holds it. */
  loadBackendTranslation?: (category: string, integration?: string | string[], configFlow?: boolean) => Promise<LocalizeFunc>;
  /** The frontend's websocket connection, which every Home Assistant it hands a card, a panel or a strategy carries. */
  connection: {
    subscribeEvents: <T = unknown>(callback: (event: T) => void, event: string) => Promise<() => void>;
    /** home-assistant-js-websocket's: replays the subscription on reconnect, and the unsubscribe stays valid. */
    subscribeMessage: <T>(callback: (message: T) => void, subscribeMessage: Record<string, unknown>) => Promise<() => Promise<void>>;
  };
}

// -- SPAN topology types --

/**
 * The form a circuit's copy of a package from the SPAN app takes: the other breaker of a package in one space, or of
 * one across two spaces.
 */
export type PackageRatingsForm = "one_space" | "two_spaces";

/**
 * What the integration does with a stored copy: judges the circuit against it, waits on a value not yet arrived, or
 * keeps it without applying it, the panel reporting only the average of a two-space circuit's legs.
 */
export type PackageRatingsState = "applies" | "pending" | "averaged_legs";

export interface CircuitEntities {
  power?: string;
  current?: string;
  switch?: string;
  select?: string;
  [key: string]: string | undefined;
}

export interface Circuit {
  /**
   * The circuit's label. The integration sends its name in the SPAN app; discovery replaces that with the name of
   * the circuit's device where it has one, which is what Home Assistant shows and carries the user's rename.
   */
  name: string;
  tabs: number[];
  entities: CircuitEntities;
  /**
   * The circuit's own device, a child of the panel's, by its registry id. Null where the circuit has none; absent
   * from an integration that predates circuit devices.
   */
  device_id?: string | null;
  /** The panel's own breaker rating; null when it publishes none. */
  breaker_rating_a?: number | null;
  /**
   * What monitoring judges the circuit against: both breakers of the package copied from the SPAN app where it
   * applies, else the panel's rating; null where nothing is judged.
   */
  monitoring_rating_a?: number | null;
  /** True when `monitoring_rating_a` comes from the package the user copied. */
  monitoring_rating_user_set?: boolean;
  /**
   * The package's breaker ratings the user copied from the SPAN app, in its order, the first the panel's; kept while
   * it waits on a value not yet arrived. Null where there is none; absent from an integration that predates them.
   */
  package_ratings_a?: number[] | null;
  /**
   * Which form of copy the circuit takes, as the integration decides it; null where it takes none. Absent from an
   * integration that predates forms.
   */
  package_ratings_form?: PackageRatingsForm | null;
  /** What the integration does with the stored copy; null where none is stored. Absent from an integration that predates states. */
  package_ratings_state?: PackageRatingsState | null;
  device_type?: string;
  relay_state?: string;
  relay_state_target?: string;
  /** Shed priority as the panel publishes it: `NEVER`, `SOC_THRESHOLD`, `OFF_GRID` or `UNKNOWN`. */
  priority?: string;
  priority_target?: string;
  is_user_controllable?: boolean;
  always_on?: boolean;
  voltage?: number;
  area?: string;
  /**
   * A meter outside the panel: it occupies no breaker space and has no relay. Its
   * power is import-positive, positive while power flows into the panel.
   */
  outside_panel?: boolean;
  /**
   * Whether the circuit is a source of generation: solar, by its device or by the
   * role the panel reports for it. Absent from a topology that predates it.
   */
  is_generation?: boolean;
  /** The group of circuits that share this circuit's meter, by its key; null when it shares none. */
  shared_meter_group?: string | null;
  /** The group of circuits that share this circuit's relay, by its key; null when it shares none. */
  shared_relay_group?: string | null;
}

/**
 * The `Circuit` fields that follow the panel's live state, not its structure:
 * a topology that differs only in these renders the same view.
 */
export const CIRCUIT_LIVE_FIELDS = ["relay_state", "relay_state_target", "priority", "priority_target"] as const satisfies readonly (keyof Circuit)[];

export interface SubDeviceEntityInfo {
  domain: string;
  original_name?: string;
  unique_id?: string;
}

/**
 * What the integration says about a PV sub-device's tile (`span_panel/panel_topology`).
 * `power_entity_id` is an entity id, not a circuit id, so it survives the
 * favorites merge, which re-keys circuits. `vendor` and `model` are as
 * published, `null` where nothing is.
 */
export interface SubDeviceSolar {
  role: "site" | "inverter";
  vendor: string | null;
  model: string | null;
  feed_circuit_id: string | null;
  power_entity_id: string | null;
  site_power_entity_id: string | null;
  /** `role` where the source is a circuit that reports a solar role, with no inverter published behind it to identify. */
  identity?: "role";
}

/**
 * What the integration says about the Battery card's tile (`span_panel/panel_topology`),
 * on that card's record alone. Like `SubDeviceSolar`, it names entity ids, and
 * `null` where the integration resolves no such entity.
 */
export interface SubDeviceBattery {
  /**
   * The battery's own reading: its Meter Power, or a Battery Power read from
   * the circuit that feeds it. `null` where the device has no reading of its
   * own.
   */
  power_entity_id: string | null;
  /** Battery Power Flow, the panel's battery total, which is on the panel's device rather than the battery's. */
  site_power_entity_id: string | null;
}

export interface SubDevice {
  name?: string;
  type?: string;
  entities?: Record<string, SubDeviceEntityInfo>;
  solar?: SubDeviceSolar;
  battery?: SubDeviceBattery;
}

export interface PanelEntities {
  site_power?: string;
  current_power?: string;
  feedthrough_power?: string;
  pv_power?: string;
  battery_level?: string;
  dsm_state?: string;
  panel_status?: string; // binary_sensor entity for online/offline state
}

export interface PanelTopology {
  circuits: Record<string, Circuit>;
  sub_devices?: Record<string, SubDevice>;
  panel_entities?: PanelEntities;
  device_name?: string;
  serial?: string;
  firmware?: string;
  panel_size?: number;
  /**
   * The panel's first and last breaker positions, which need not start at 1. Null
   * where the panel reports none; absent from an integration that predates them.
   */
  first_position?: number | null;
  last_position?: number | null;
  /** The device id the request carried, echoed as sent. */
  device_id?: string;
  /**
   * The panel's current device. Differs from `device_id` only when that is an id
   * from before Home Assistant 2026.8, which the device list no longer holds.
   */
  panel_device_id?: string;
  /** The config entry that owns the panel. */
  config_entry_id?: string;
  /**
   * Whether the integration takes package ratings on this panel at all: false where the panel publishes each circuit
   * of a multi-load breaker with its own rating. Absent from an integration that predates package ratings, which has
   * no service to take them, so the editor is offered only where this is true.
   */
  monitoring_rating_offered?: boolean;
  /**
   * Each group of circuits that share a meter, by the key its members carry in `shared_meter_group`. A group with no
   * record here, as from an integration that predates the map, falls back to its members' ratings added up.
   */
  shared_meter_groups?: Record<string, SharedMeterGroup>;
  /**
   * Whether the user who asked may operate the panel's controls, its relays and shedding priorities, by the rule the
   * integration's control gate enforces. Absent from an integration that predates it, where the card takes the
   * controls as operable (`controlAccess`).
   */
  control_access?: ControlAccessWire;
}

/**
 * Why the integration lets a user operate none of a panel's controls, as its gate decides, first that applies: control is
 * switched off in the panel's options (`control_disabled`), only an administrator may operate it (`admin_only`), or the
 * user's Home Assistant permissions do not let them control the panel's entities (`read_only`).
 */
export type ControlBlock = "control_disabled" | "admin_only" | "read_only";

/** `control_access` as the integration sends it in `panel_topology`. */
export interface ControlAccessWire {
  /** Whether the user may operate the panel's controls: the authority, whatever `reason` says. */
  may_operate: boolean;
  /** Why not, where the user may not; null otherwise. A value the card does not know reads as null (`controlAccess`). */
  reason: string | null;
}

/** Whether a user may operate a panel's controls, and why not where not, as the card reads it (`controlAccess`). */
export interface ControlAccess {
  readonly mayOperate: boolean;
  readonly reason: ControlBlock | null;
}

/**
 * One shared meter as the integration rates and judges it. The ratings are capacities the integration computes, what
 * the group's heaviest space can carry, so the card reads them and adds nothing up itself; null where unknown. The
 * monitoring fields are absent from an integration that predates monitoring ratings.
 */
export interface SharedMeterGroup {
  members: string[];
  breaker_rating_a: number | null;
  monitoring_rating_a?: number | null;
  monitoring_rating_user_set?: boolean;
}

/**
 * A SPAN panel's device registry entry, or the sidebar's stand-in for one: its
 * Favorites choice. `label` is the name the views show for it (`panelLabel`).
 */
export interface PanelDevice extends DeviceRegistryEntry {
  label: string;
}

/** A panel's topology as `discoverTopology` reads it from `panel_topology`, and the panel's size in breaker spaces. */
export interface DiscoveryResult {
  topology: PanelTopology;
  panelSize: number;
}

// -- Adopted entity curation --

/**
 * One curatable property the panel publishes, as reported by
 * ``span_panel/adopted/list``. Listed whether or not its entity exists yet:
 * adopted entities are created disabled, and curation is keyed on the wire
 * address rather than on a registry id.
 */
export interface AdoptedRow {
  /** The curation key a save is keyed on. */
  key: string;
  /** The ``{node}/{property}`` wire address. */
  path: string;
  /** ``sensor``, ``binary_sensor``, ``switch``, ``select``, or ``number``. */
  platform: string;
  /** Null when the entity is not in the registry yet. */
  entity_id: string | null;
  /** The declared Homie datatype. */
  datatype: string;
  /** The declared unit, verbatim. */
  unit: string | null;
  /** Whether the panel accepts a write to this property. */
  settable: boolean;
  /** The entity's name in wire vocabulary. */
  name: string;
  /** The stored record, as stored; ``{}`` when the row has never been curated. */
  curation: Record<string, string>;
  /** Device classes this platform and unit admit; empty for a control row. */
  allowed_device_classes: string[];
  /** State classes this row admits; empty off a numeric sensor. */
  allowed_state_classes: string[];
  /** Stored fields the current declaration no longer supports. */
  stale_fields: string[];
}

/** The adopted rows that render on one device card. */
export interface AdoptedDeviceGroup {
  /** Null for an adopted device whose card is not created yet. */
  device_id: string | null;
  /** The card's display name, or the wire label when there is no card yet. */
  name: string | null;
  /** Whether the card is one adoption minted, rather than a curated SPAN device. */
  adopted_device: boolean;
  rows: AdoptedRow[];
}

export interface AdoptedListResponse {
  devices: AdoptedDeviceGroup[];
}

/**
 * The reply to ``span_panel/adopted/curate``: the record as stored, and the
 * consequences of the save that the record does not show on its face
 * (``total_increasing``, ``statistics_removed``).
 */
export interface AdoptedCurateResponse {
  record: Record<string, string>;
  warnings: string[];
}

// -- Card configuration --

export interface CardConfig {
  device_id?: string;
  history_days?: number;
  history_hours?: number;
  history_minutes?: number;
  chart_metric?: string;
  show_panel?: boolean;
  show_battery?: boolean;
  show_evse?: boolean;
  show_solar?: boolean;
  visible_sub_entities?: Record<string, boolean>;
  tab_style?: "text" | "icon";
}

/**
 * How much of a grid section's width a card takes: a number of the section's
 * columns, or `"full"` for all of them however wide the section is.
 */
export interface GridOptions {
  columns?: number | "full";
}

/** The card as a dashboard's config holds it: its type beside its own options, and its place in a grid section. */
export interface DashboardCardConfig extends CardConfig {
  type: typeof CARD_CONFIG_TYPE;
  grid_options?: GridOptions;
}

// -- Chart & history types --

export interface HistoryPoint {
  time: number;
  value: number;
}

export type HistoryMap = Map<string, HistoryPoint[]>;

export interface ChartMetricDef {
  entityRole: string;
  label: () => string;
  unit: (v: number) => string;
  format: (v: number) => string;
  fixedMin?: number;
  fixedMax?: number;
}

// -- Favorites --

export interface PanelFavoritesEntry {
  circuits: string[];
  sub_devices: string[];
}

/**
 * Cross-panel favorites, keyed by the main SPAN panel device id
 * (HA device registry id) and grouping the panel-local circuit uuids
 * and sub-device HA device ids the user has marked.
 */
export interface FavoritesMap {
  [panelDeviceId: string]: PanelFavoritesEntry;
}

export type FavoriteKind = "circuit" | "sub_device";

/**
 * Origin metadata for a favorited circuit or sub-device, used by the
 * Favorites pseudo-panel to route per-target service calls back to the
 * correct SPAN panel/config entry after aggregating across panels.
 */
interface FavoriteRefBase {
  panelDeviceId: string;
  kind: FavoriteKind;
  /** Real circuit uuid (kind ``circuit``) or HA device id (kind ``sub_device``). */
  targetId: string;
  configEntryId: string | null;
}

/** A favorited circuit's origin, with whether the user may operate the controls of the panel it came from. */
export interface FavoriteCircuitRef extends FavoriteRefBase {
  kind: "circuit";
  controlAccess: ControlAccess;
}

/** A favorited sub-device's origin; a sub-device has no relay or priority to operate. */
export interface FavoriteSubDeviceRef extends FavoriteRefBase {
  kind: "sub_device";
}

/** A favorite's origin, told apart by `kind`: a circuit's carries its panel's control access, which the compiler requires of every one built. */
export type FavoriteRef = FavoriteCircuitRef | FavoriteSubDeviceRef;

/**
 * Merged topology for the Favorites pseudo-panel. Circuits and
 * sub-devices are keyed by composite ids ``"{panelDeviceId}|{targetId}"``
 * so identifiers from different panels can't collide.
 * ``_favoriteRefs`` maps composite ids back to their origin for
 * downstream service calls.
 */
export interface FavoritesTopology extends PanelTopology {
  _favoriteRefs: Record<string, FavoriteRef>;
}

/** Whether `topology` is the Favorites view's, merged from several panels, each circuit and sub-device with its ref. */
export function isFavoritesTopology(topology: PanelTopology): topology is FavoritesTopology {
  return "_favoriteRefs" in topology;
}

// -- Graph settings --

export interface CircuitGraphOverride {
  horizon: string;
  has_override: boolean;
}

export interface GraphSettings {
  global_horizon?: string;
  circuits?: Record<string, CircuitGraphOverride>;
  sub_devices?: Record<string, CircuitGraphOverride>;
}

// -- Monitoring --

export interface MonitoringPointInfo {
  name?: string;
  /**
   * The monitored point this entry's judgement is: the group's key for every member of a shared meter, else the
   * circuit's own id. Absent from an integration that predates it.
   */
  point_id?: string;
  /** The panel's own breaker rating (for a shared meter, the group's capacity over those ratings); null when it publishes none. */
  breaker_rating_a?: number | null;
  /** What monitoring judges this point against; null when nothing is judged. */
  monitoring_rating_a?: number | null;
  /** True when `monitoring_rating_a` comes from a package the user copied; always false for the mains. */
  monitoring_rating_user_set?: boolean;
  /** The package the user copied from the SPAN app for this circuit; null for none, a shared meter and the mains. */
  package_ratings_a?: number[] | null;
  /** Which form of copy the circuit takes; null where it takes none, a shared meter and the mains. Absent from an older integration. */
  package_ratings_form?: PackageRatingsForm | null;
  /** What the integration does with the stored copy; null where none is stored. Absent from an older integration. */
  package_ratings_state?: PackageRatingsState | null;
  monitoring_enabled?: boolean;
  /** Null while the circuit has no current reading or no breaker rating. */
  utilization_pct?: number | null;
  over_threshold_since?: string | null;
  has_override?: boolean;
  continuous_threshold_pct?: number;
  spike_threshold_pct?: number;
  window_duration_m?: number;
  cooldown_duration_m?: number;
}

export interface MonitoringGlobalSettings {
  continuous_threshold_pct?: number;
  spike_threshold_pct?: number;
  window_duration_m?: number;
  cooldown_duration_m?: number;
  notify_targets?: string | string[];
  notification_title_template?: string;
  notification_message_template?: string;
  enable_persistent_notifications?: boolean;
  enable_event_bus?: boolean;
  notification_priority?: string;
}

export interface MonitoringStatusResponse {
  enabled?: boolean;
  /**
   * Whether the integration takes package ratings on this panel, as the topology's `monitoring_rating_offered` says.
   * Absent from an integration that predates it, which offers none.
   */
  monitoring_rating_offered?: boolean;
  global_settings?: MonitoringGlobalSettings;
  circuits?: Record<string, MonitoringPointInfo>;
  mains?: Record<string, MonitoringPointInfo>;
}

export interface CallServiceResponse {
  response?: unknown;
}

export interface MonitoringStatus {
  circuits?: Record<string, MonitoringPointInfo>;
  mains?: Record<string, MonitoringPointInfo>;
  /** The panel's global settings, from one panel's answer; absent where statuses of several panels are merged. */
  global_settings?: MonitoringGlobalSettings;
}

// -- Graph horizon preset --

export interface GraphHorizonPreset {
  ms: number;
  refreshMs: number;
  useRealtime: boolean;
}

// -- Shedding priority --

export interface SheddingPriorityDef {
  icon: string;
  icon2?: string;
  color: string;
  label: () => string;
  textLabel?: string;
}

// -- Sub-device entity collection --

export interface SubDeviceEntityRef {
  entityId: string;
  key: string;
  devId: string;
}

// -- Entity descriptor for sub-device entity finder --

export interface EntityDescriptor {
  names: string[];
  suffixes: string[];
}

// -- Dual-tab layout classification --

export type DualTabLayout = "row-span" | "col-span" | null;
