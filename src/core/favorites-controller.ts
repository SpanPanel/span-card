// src/core/favorites-controller.ts
import { discoverTopology } from "../card/card-discovery.js";
import { isRefusedUntilEntryLoads } from "./entry-load.js";
import { sharedEntryTitles } from "./panel-devices.js";
import { RetryManager } from "./retry-manager.js";
import { controlAccess } from "./control-access.js";
import type { ErrorStore } from "./error-store.js";
import type { FavoriteRef, FavoritesMap, FavoritesTopology, HomeAssistant, PanelDevice, PanelTopology } from "../types.js";

const COMPOSITE_SEPARATOR = "|";

/** Build the composite circuit id used by the Favorites view. */
export function buildCompositeId(panelDeviceId: string, circuitUuid: string): string {
  return `${panelDeviceId}${COMPOSITE_SEPARATOR}${circuitUuid}`;
}

export interface FavoritesPanelStatsInfo {
  panelDeviceId: string;
  /** The panel's label (`panelLabel`), which the integration never leaves blank. */
  panelName: string;
  /** The config entry that owns the panel. */
  configEntryId: string | null;
  topology: PanelTopology;
}

export interface FavoritesBuildResult {
  topology: FavoritesTopology;
  /** Unique contributing config entry ids (for monitoring tab stacking). */
  entryIds: string[];
  /**
   * Per-contributing-panel info used to render the Favorites view's
   * panel-status grid. Each entry carries the originating topology so
   * ``updatePanelStatsBlock`` can pull values from the correct panel's
   * entities without re-fetching.
   */
  perPanelStats: FavoritesPanelStatsInfo[];
  /**
   * The panels with favorites left out because their config entry has not
   * loaded (`isRefusedUntilEntryLoads`), by device id. Their favorites join the
   * view once the entry loads.
   */
  awaitingPanelIds: string[];
}

/**
 * Aggregate the topologies of every panel that has at least one
 * favorited circuit into a single ``FavoritesTopology``. Circuit keys in
 * the merged topology are composite ids so uuids from different panels
 * cannot collide; ``_favoriteRefs`` records the origin of each.
 *
 * A panel whose topology cannot be had is left out. One whose config entry
 * has not loaded is asked once, with no retry and no error, as the card asks
 * (`RetryPolicy.passThrough`), so the panels that have loaded are drawn at once.
 */
export class FavoritesController {
  async build(hass: HomeAssistant, favorites: FavoritesMap, panels: PanelDevice[], errorStore: ErrorStore): Promise<FavoritesBuildResult> {
    const panelsById = new Map<string, PanelDevice>();
    for (const p of panels) panelsById.set(p.id, p);

    const retry = new RetryManager(errorStore, { passThrough: isRefusedUntilEntryLoads });
    // Every panel's discovery names its panel from the one list of entry titles.
    const entryTitles = sharedEntryTitles(hass, retry);

    const fetches: Promise<{
      panelDeviceId: string;
      panel: PanelDevice;
      topology: PanelTopology | null;
      pending: boolean;
    }>[] = [];
    for (const [panelDeviceId, entry] of Object.entries(favorites)) {
      const hasAny = (entry?.circuits?.length ?? 0) > 0 || (entry?.sub_devices?.length ?? 0) > 0;
      if (!hasAny) continue;
      const panel = panelsById.get(panelDeviceId);
      if (!panel) continue;
      fetches.push(
        (async () => {
          try {
            const result = await discoverTopology(hass, panelDeviceId, retry, entryTitles);
            return { panelDeviceId, panel, topology: result.topology, pending: false };
          } catch (err) {
            if (isRefusedUntilEntryLoads(err)) return { panelDeviceId, panel, topology: null, pending: true };
            console.warn("SPAN Panel: favorites topology fetch failed", panelDeviceId, err);
            return { panelDeviceId, panel, topology: null, pending: false };
          }
        })()
      );
    }

    const results = await Promise.all(fetches);
    const contributing = results.filter(r => r.topology !== null);
    const includePanelPrefix = contributing.length > 1;

    const mergedCircuits: FavoritesTopology["circuits"] = {};
    const mergedGroups: NonNullable<FavoritesTopology["shared_meter_groups"]> = {};
    const mergedSubDevices: NonNullable<FavoritesTopology["sub_devices"]> = {};
    const refs: Record<string, FavoriteRef> = {};
    const entryIds = new Set<string>();
    const perPanelStats: FavoritesPanelStatsInfo[] = [];

    for (const { panelDeviceId, panel, topology } of contributing) {
      if (!topology) continue;
      const configEntryId = panel.config_entry_id ?? null;
      if (configEntryId) entryIds.add(configEntryId);

      const panelName = panel.label;
      perPanelStats.push({ panelDeviceId, panelName, configEntryId, topology });
      const entry = favorites[panelDeviceId];
      const favoriteCircuitUuids = entry?.circuits ?? [];
      const favoriteSubDeviceIds = entry?.sub_devices ?? [];

      for (const uuid of favoriteCircuitUuids) {
        const circuit = topology.circuits?.[uuid];
        if (!circuit) continue;
        const compositeId = buildCompositeId(panelDeviceId, uuid);
        const name = includePanelPrefix && panelName ? `${panelName} \u00b7 ${circuit.name}` : circuit.name;
        // A group key is one panel's circuit id, so it is made composite as the circuit's own is: two panels'
        // groups then never draw as one, and the group's ratings, which the integration computes, come along.
        const groupKey = circuit.shared_meter_group;
        const compositeGroup = groupKey ? buildCompositeId(panelDeviceId, groupKey) : groupKey;
        const group = groupKey ? topology.shared_meter_groups?.[groupKey] : undefined;
        if (compositeGroup && group) {
          mergedGroups[compositeGroup] = { ...group, members: group.members.map(member => buildCompositeId(panelDeviceId, member)) };
        }
        mergedCircuits[compositeId] = { ...circuit, name, shared_meter_group: compositeGroup };
        // Each panel says whether the user may operate its controls, so a favorite keeps its own panel's word.
        refs[compositeId] = {
          panelDeviceId,
          kind: "circuit",
          targetId: uuid,
          configEntryId,
          controlAccess: controlAccess(topology),
        };
      }

      for (const subDevId of favoriteSubDeviceIds) {
        const sub = topology.sub_devices?.[subDevId];
        if (!sub) continue;
        const compositeId = buildCompositeId(panelDeviceId, subDevId);
        const name = includePanelPrefix && panelName && sub.name ? `${panelName} \u00b7 ${sub.name}` : (sub.name ?? subDevId);
        mergedSubDevices[compositeId] = { ...sub, name };
        refs[compositeId] = {
          panelDeviceId,
          kind: "sub_device",
          targetId: subDevId,
          configEntryId,
        };
      }
    }

    const topology: FavoritesTopology = {
      circuits: mergedCircuits,
      shared_meter_groups: mergedGroups,
      sub_devices: mergedSubDevices,
      panel_entities: {},
      device_name: "",
      _favoriteRefs: refs,
    };

    return {
      topology,
      entryIds: Array.from(entryIds),
      perPanelStats,
      awaitingPanelIds: results.filter(r => r.pending).map(r => r.panelDeviceId),
    };
  }
}
