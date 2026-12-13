import { describe, it, expect } from "vitest";
import { buildSubDevicesHTML, type SubDeviceView } from "../src/core/sub-device-renderer.js";
import { updateSubDeviceDOM } from "../src/core/dom-updater.js";
import { collectSubDeviceEntityIds } from "../src/core/history-loader.js";
import { subEntityGroups } from "../src/editor/sub-entity-groups.js";
import { formatPowerHTML } from "../src/helpers/format.js";
import type { CardConfig, HomeAssistant, PanelTopology, SubDevice, SubDeviceBattery, SubDeviceEntityInfo } from "../src/types.js";

/**
 * The Battery card's record as the integration's topology handler sends it,
 * fed through the renderer, the live updater, the history loader and the
 * editor.
 *
 * The entity lists follow the Battery card of the integration's
 * `main32_r202639` capture (and of `main32_r202639-battery-unvalued`, which
 * publishes no battery meter), with an illustrative serial `example-40t-001`
 * and in the sorted order the handler prints. The `battery` block names the
 * battery's own reading and the panel's battery total, which is on the panel's
 * device rather than the card, as the Solar card's `solar` block names PV Power
 * Flow; where a block is sent, the tile takes both from it and never from the
 * card's entity list. A released integration sends no block and lists Battery
 * Power on the card, which is then the tile's headline.
 */

const SERIAL = "example-40t-001";
const DEV = "example-40t-001_bess";
const SITE_TOTAL = "sensor.span_panel_battery_battery_power";
const METER = "sensor.span_panel_battery_meter_power";
const LEVEL = "sensor.span_panel_battery_battery_level";
const SOE = "sensor.span_panel_battery_state_of_energy";

const CARD_VIEW: SubDeviceView = { showFavorites: false };

function hassWith(states: Record<string, string>): HomeAssistant {
  const full = Object.fromEntries(
    Object.entries(states).map(([entity_id, state]) => [entity_id, { entity_id, state, attributes: {}, last_changed: "", last_updated: "" }])
  );
  return { states: full, services: {}, language: "en" } as unknown as HomeAssistant;
}

const STATES: Record<string, string> = { [SITE_TOTAL]: "-2400", [METER]: "-1800", [LEVEL]: "64", [SOE]: "8.6" };

/** The Battery card's entities, with its meter where the battery publishes one, and Battery Power where the integration predates the block. */
function batteryEntities(withMeter: boolean, withBatteryPower: boolean): Record<string, SubDeviceEntityInfo> {
  const entities: Record<string, SubDeviceEntityInfo> = {
    "binary_sensor.span_panel_battery_bess_connected": {
      domain: "binary_sensor",
      original_name: "BESS Connected",
      unique_id: `span_${SERIAL}_bess_connected`,
    },
    [LEVEL]: { domain: "sensor", original_name: "Battery Level", unique_id: `span_${SERIAL}_storage_battery_percentage` },
  };
  if (withBatteryPower) entities[SITE_TOTAL] = { domain: "sensor", original_name: "Battery Power", unique_id: `span_${SERIAL}_battery_power` };
  entities["sensor.span_panel_battery_communication_state"] = {
    domain: "sensor",
    original_name: "Communication State",
    unique_id: `span_${SERIAL}_bess_communication_state`,
  };
  if (withMeter) entities[METER] = { domain: "sensor", original_name: "Meter Power", unique_id: `span_${SERIAL}_bess_meter_power` };
  entities["sensor.span_panel_battery_nameplate_capacity"] = {
    domain: "sensor",
    original_name: "Nameplate Capacity",
    unique_id: `span_${SERIAL}_bess_nameplate_capacity`,
  };
  entities[SOE] = { domain: "sensor", original_name: "State of Energy", unique_id: `span_${SERIAL}_bess_soe_kwh` };
  return entities;
}

/** The Battery card with a block naming the meter as the battery's own reading where it has one; `undefined` sends no block, as a released integration does. */
function batteryCard(siteTotalEid: string | null | undefined, withMeter: boolean): SubDevice {
  const sub: SubDevice = { name: "Span Panel Battery", type: "bess", entities: batteryEntities(withMeter, siteTotalEid === undefined) };
  if (siteTotalEid !== undefined) sub.battery = { power_entity_id: withMeter ? METER : null, site_power_entity_id: siteTotalEid };
  return sub;
}

function topologyOf(sub: SubDevice): PanelTopology {
  return { circuits: {}, sub_devices: { [DEV]: sub } } as unknown as PanelTopology;
}

function tile(sub: SubDevice, states: Record<string, string> = STATES): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = buildSubDevicesHTML(topologyOf(sub), hassWith(states), {} as CardConfig, CARD_VIEW);
  const el = root.querySelector<HTMLElement>(`[data-subdev="${DEV}"]`);
  if (!el) throw new Error("no Battery tile");
  return el;
}

function text(el: HTMLElement, selector: string): string | undefined {
  return el.querySelector(selector)?.textContent?.trim();
}

function siteTotalRow(el: ParentNode): HTMLElement | null {
  return el.querySelector(".sub-site-total-value")?.closest<HTMLElement>(".sub-entity") ?? null;
}

function editorOptions(sub: SubDevice): string[] {
  return subEntityGroups({ [DEV]: sub }, "bess")[0]!.entities.map(option => option.entityId);
}

describe("the Battery card's battery block, with the battery's own meter", () => {
  const sub = batteryCard(SITE_TOTAL, true);

  it("heads the tile with the meter and shows the panel's battery flow as the site total row", () => {
    const el = tile(sub);

    expect(text(el, ".sub-device-type")).toBe("Battery");
    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-1800));
    expect(text(siteTotalRow(el)!, ".sub-entity-name")).toBe("Site total:");
    expect(el.querySelector(`[data-site-total-eid="${SITE_TOTAL}"]`)?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(siteTotalRow(el)!.hidden).toBe(false);
  });

  it("places the site total row between the charts and the entity rows, as the Solar tile does", () => {
    const html = tile(sub).innerHTML;
    expect(html.indexOf("bess-charts")).toBeLessThan(html.indexOf("sub-site-total-value"));
  });

  it("charts the meter, SoC and SoE under the keys the tile always had", () => {
    expect(collectSubDeviceEntityIds(topologyOf(sub))).toEqual([
      { entityId: METER, key: `sub_${DEV}_power`, devId: DEV },
      { entityId: LEVEL, key: `sub_${DEV}_soc`, devId: DEV },
      { entityId: SOE, key: `sub_${DEV}_soe`, devId: DEV },
    ]);
  });

  it("holds the site total row hidden while the battery flow is unknown, never showing 0, and shows it once it reads", () => {
    const el = tile(sub, { ...STATES, [SITE_TOTAL]: "unknown" });
    const row = siteTotalRow(el)!;
    expect(row.hidden).toBe(true);

    const root = el.parentElement!;
    updateSubDeviceDOM(root, hassWith({ ...STATES, [SITE_TOTAL]: "-900", [METER]: "-700" }), topologyOf(sub), {} as CardConfig, new Map(), undefined);
    expect(row.hidden).toBe(false);
    expect(el.querySelector(".sub-site-total-value")?.innerHTML).toBe(formatPowerHTML(-900));
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-700));

    updateSubDeviceDOM(root, hassWith({ ...STATES, [SITE_TOTAL]: "unavailable" }), topologyOf(sub), {} as CardConfig, new Map(), undefined);
    expect(row.hidden).toBe(true);
  });

  it("offers neither the meter nor the battery flow in the editor, since the tile draws both", () => {
    expect(editorOptions(sub)).toEqual([
      "binary_sensor.span_panel_battery_bess_connected",
      "sensor.span_panel_battery_communication_state",
      "sensor.span_panel_battery_nameplate_capacity",
    ]);
  });
});

describe("the Battery card's battery block, with no battery meter", () => {
  const sub = batteryCard(SITE_TOTAL, false);

  it("heads the tile with the panel's battery flow, captioned as the site total, and no row", () => {
    const el = tile(sub);

    expect(text(el, ".sub-power-caption")).toBe("Site total");
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(el.querySelector("[data-site-total-eid]")).toBeNull();
  });

  it("charts the panel's battery flow under the tile's power key", () => {
    expect(collectSubDeviceEntityIds(topologyOf(sub))[0]).toEqual({ entityId: SITE_TOTAL, key: `sub_${DEV}_power`, devId: DEV });
  });
});

describe("the Battery card's battery block, naming no entity", () => {
  it("heads the tile with the meter and has no site total row", () => {
    const el = tile(batteryCard(null, true));

    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-1800));
    expect(el.querySelector("[data-site-total-eid]")).toBeNull();
  });

  it("with no meter either, keeps the tile for its SoC and SoE charts, with no power headline or chart", () => {
    const sub = batteryCard(null, false);
    const el = tile(sub);

    expect(el.querySelector(".sub-power-value")).toBeNull();
    expect(el.querySelector(`[data-chart-key="sub_${DEV}_power"]`)).toBeNull();
    expect(el.querySelector(`[data-chart-key="sub_${DEV}_soc"]`)).not.toBeNull();
    expect(el.querySelector(`[data-chart-key="sub_${DEV}_soe"]`)).not.toBeNull();
  });
});

describe("the Battery card from an integration that predates the battery block", () => {
  const sub = batteryCard(undefined, true);

  it("heads the tile with Battery Power, the first power sensor on the card, with no caption or site total row", () => {
    const el = tile(sub);

    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(el.querySelector("[data-site-total-eid]")).toBeNull();
  });

  it("offers the meter in the editor, which the tile draws nowhere else", () => {
    expect(editorOptions(sub)).toContain(METER);
    expect(editorOptions(sub)).not.toContain(SITE_TOTAL);
  });
});

describe("the Battery card's battery block naming the battery's own reading", () => {
  /** The block with `power_entity_id`, on a device that still lists Battery Power first, so only the block decides. */
  function namedCard(powerEid: string | null, withMeter: boolean): SubDevice {
    const block: SubDeviceBattery = { power_entity_id: powerEid, site_power_entity_id: SITE_TOTAL };
    return { name: "Span Panel Battery", type: "bess", entities: batteryEntities(withMeter, true), battery: block };
  }

  it("heads the tile with the named reading and keeps the battery flow as the site total row", () => {
    const sub = namedCard(METER, true);
    const el = tile(sub);

    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-1800));
    expect(el.querySelector(`[data-site-total-eid="${SITE_TOTAL}"]`)?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(collectSubDeviceEntityIds(topologyOf(sub))[0]).toEqual({ entityId: METER, key: `sub_${DEV}_power`, devId: DEV });
  });

  it("heads the tile with the battery flow, captioned, and shows it once, where the block names no reading", () => {
    const el = tile(namedCard(null, false));

    expect(text(el, ".sub-power-caption")).toBe("Site total");
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(el.querySelector("[data-site-total-eid]")).toBeNull();
  });
});
