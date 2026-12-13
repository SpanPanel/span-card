import { SUB_DEVICE_TYPE_BESS } from "../constants.js";
import { findSubDevicePowerEntity, findBatteryLevelEntity, findBatterySoeEntity } from "./entity-finder.js";
import { readNumber } from "./read-number.js";
import type { HomeAssistant, SubDevice } from "../types.js";

export interface SubDevicePower {
  /** The reading the tile's header shows and its chart draws. */
  headlineEid: string | null;
  /** Whether that reading is the site's total rather than the device's own. */
  headlineIsSiteTotal: boolean;
  /** The site total, shown as its own row, when the headline is the device's own reading. */
  siteTotalEid: string | null;
}

/**
 * The one answer to "what is this tile's power", for every reader of it: the
 * renderer, the live updater and the history loader.
 *
 * A solar tile's power is what the integration's `solar` block says: the
 * feeding circuit's reading, or the site total where the Solar device
 * describes no single metered inverter. The Battery card's tile, which carries
 * a `battery` block, heads the same way with the battery's own reading the
 * block names, and keeps the panel's battery flow as the site total. Without a
 * block (another device type, a battery's own card, or an integration that
 * predates the block) the tile keeps today's lookup, which takes the first
 * power-like sensor in registry order.
 */
export function resolveSubDevicePower(sub: SubDevice): SubDevicePower {
  const solar = sub.solar;
  if (solar) {
    if (solar.role === "inverter") return { headlineEid: solar.power_entity_id, headlineIsSiteTotal: false, siteTotalEid: null };
    return headlineWithSiteTotal(solar.power_entity_id, solar.site_power_entity_id);
  }
  const battery = sub.battery;
  if (battery) {
    // An integration that predates `power_entity_id` leaves the battery's own reading to the lookup.
    const ownEid = battery.power_entity_id === undefined ? findSubDevicePowerEntity(sub) : battery.power_entity_id;
    return headlineWithSiteTotal(ownEid, battery.site_power_entity_id);
  }
  return { headlineEid: findSubDevicePowerEntity(sub), headlineIsSiteTotal: false, siteTotalEid: null };
}

/**
 * A tile that describes part of a site flow: its own reading heads it, with the
 * site total as a row; with no reading of its own, the site total heads it,
 * captioned as such.
 */
function headlineWithSiteTotal(ownEid: string | null, siteTotalEid: string | null): SubDevicePower {
  if (ownEid) return { headlineEid: ownEid, headlineIsSiteTotal: false, siteTotalEid };
  return { headlineEid: siteTotalEid, headlineIsSiteTotal: siteTotalEid !== null, siteTotalEid: null };
}

/**
 * The entities a tile draws itself, which its entity rows leave out and the
 * editor offers no checkbox for. One set for both, so the two cannot disagree.
 *
 * It is exactly what the tile draws: the headline, the site total, and a
 * battery's SoC and SoE, which have charts. Anything else is offered, and
 * shown as a row once it is chosen -- a battery's Meter Power and Nameplate
 * Capacity included, which the tile shows nowhere else.
 */
export function tileRenderedEntityIds(sub: SubDevice): Set<string> {
  const { headlineEid, siteTotalEid } = resolveSubDevicePower(sub);
  const ids: (string | null)[] = [headlineEid, siteTotalEid];
  if (sub.type === SUB_DEVICE_TYPE_BESS) {
    ids.push(findBatteryLevelEntity(sub), findBatterySoeEntity(sub));
  }
  return new Set(ids.filter((eid): eid is string => eid !== null));
}

/** One chart a tile draws: the role that names its key, `sub_{devId}_{role}`, and the entity it plots. */
export interface SubDeviceChart {
  role: string;
  entityId: string;
}

/**
 * The charts a tile draws: its headline's power, and a battery's SoC and SoE.
 * The history loader loads exactly these, and a tile with none has no graph
 * horizon to offer.
 */
export function subDeviceCharts(sub: SubDevice): SubDeviceChart[] {
  const charts: { role: string; entityId: string | null }[] = [{ role: "power", entityId: resolveSubDevicePower(sub).headlineEid }];
  if (sub.type === SUB_DEVICE_TYPE_BESS) {
    charts.push({ role: "soc", entityId: findBatteryLevelEntity(sub) }, { role: "soe", entityId: findBatterySoeEntity(sub) });
  }
  return charts.filter((chart): chart is SubDeviceChart => chart.entityId !== null);
}

/** An entity's state as watts, or null where it has no reading. */
export function stateWatts(hass: HomeAssistant, entityId: string): number | null {
  return readNumber(hass.states[entityId]);
}
