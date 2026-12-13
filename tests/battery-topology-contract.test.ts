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
 * values no battery meter), with an illustrative serial `example-40t-001` and
 * in the sorted order the handler prints. Battery Power stays on the card, and
 * Meter Power is there where the battery values its meter.
 *
 * The `battery` block names the battery's own reading -- Meter Power, else a
 * Battery Power read from the circuit that feeds the battery, else null -- and,
 * as the site total, Battery Power Flow, the panel's battery total, which is on
 * the panel's device and not among the card's entities. Where a block is sent,
 * the tile takes both from it and never looks up the card's entity list. A
 * released integration sends no block, and the tile then takes the first power
 * sensor on the card, Battery Power.
 */

const SERIAL = "example-40t-001";
const DEV = "example-40t-001_bess";
const POWER_FLOW = "sensor.span_panel_battery_power_flow";
const BATTERY_POWER = "sensor.span_panel_battery_battery_power";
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

const STATES: Record<string, string> = { [POWER_FLOW]: "-2400", [BATTERY_POWER]: "-1500", [METER]: "-1800", [LEVEL]: "64", [SOE]: "8.6" };

/** The Battery card's entities: Battery Power always, and Meter Power where the battery values its meter. */
function batteryEntities(withMeter: boolean): Record<string, SubDeviceEntityInfo> {
  const entities: Record<string, SubDeviceEntityInfo> = {
    "binary_sensor.span_panel_battery_bess_connected": {
      domain: "binary_sensor",
      original_name: "BESS Connected",
      unique_id: `span_${SERIAL}_bess_connected`,
    },
    [LEVEL]: { domain: "sensor", original_name: "Battery Level", unique_id: `span_${SERIAL}_storage_battery_percentage` },
    [BATTERY_POWER]: { domain: "sensor", original_name: "Battery Power", unique_id: `span_${SERIAL}_battery_power` },
    "sensor.span_panel_battery_communication_state": {
      domain: "sensor",
      original_name: "Communication State",
      unique_id: `span_${SERIAL}_bess_communication_state`,
    },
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

/** The Battery card with the block given; `undefined` sends no block, as a released integration does. */
function batteryCard(block: SubDeviceBattery | undefined, withMeter: boolean): SubDevice {
  const sub: SubDevice = { name: "Span Panel Battery", type: "bess", entities: batteryEntities(withMeter) };
  if (block) sub.battery = block;
  return sub;
}

/** A battery that values its meter: the block names Meter Power. */
const METERED: SubDeviceBattery = { power_entity_id: METER, site_power_entity_id: POWER_FLOW };
/** A battery with no valued meter, fed by a circuit: the block names the Battery Power that reads it. */
const FED: SubDeviceBattery = { power_entity_id: BATTERY_POWER, site_power_entity_id: POWER_FLOW };
/** A battery with neither: the block names no reading of its own. */
const NEITHER: SubDeviceBattery = { power_entity_id: null, site_power_entity_id: POWER_FLOW };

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

describe("the Battery card's battery block, a battery that values its meter", () => {
  const sub = batteryCard(METERED, true);

  it("heads the tile with the meter, not the Battery Power listed first, and shows Battery Power Flow as the Site total row", () => {
    const el = tile(sub);

    expect(text(el, ".sub-device-type")).toBe("Battery");
    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-1800));
    expect(text(siteTotalRow(el)!, ".sub-entity-name")).toBe("Site total:");
    expect(el.querySelector(`[data-site-total-eid="${POWER_FLOW}"]`)?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(siteTotalRow(el)!.hidden).toBe(false);
  });

  it("places the Site total row between the charts and the entity rows, as the Solar tile does", () => {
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

  it("holds the Site total row hidden while Battery Power Flow is unknown, never showing 0, and shows it once it reads", () => {
    const el = tile(sub, { ...STATES, [POWER_FLOW]: "unknown" });
    const row = siteTotalRow(el)!;
    expect(row.hidden).toBe(true);

    const root = el.parentElement!;
    updateSubDeviceDOM(root, hassWith({ ...STATES, [POWER_FLOW]: "-900", [METER]: "-700" }), topologyOf(sub), {} as CardConfig, new Map(), undefined);
    expect(row.hidden).toBe(false);
    expect(el.querySelector(".sub-site-total-value")?.innerHTML).toBe(formatPowerHTML(-900));
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-700));

    updateSubDeviceDOM(root, hassWith({ ...STATES, [POWER_FLOW]: "unavailable" }), topologyOf(sub), {} as CardConfig, new Map(), undefined);
    expect(row.hidden).toBe(true);
  });

  it("offers the card's Battery Power in the editor, and neither the meter nor Battery Power Flow, which the tile draws", () => {
    expect(editorOptions(sub)).toEqual([
      "binary_sensor.span_panel_battery_bess_connected",
      BATTERY_POWER,
      "sensor.span_panel_battery_communication_state",
      "sensor.span_panel_battery_nameplate_capacity",
    ]);
  });
});

describe("the Battery card's battery block, a battery fed by a circuit with no valued meter", () => {
  const sub = batteryCard(FED, false);

  it("heads the tile with the Battery Power the block names and keeps Battery Power Flow as the Site total row", () => {
    const el = tile(sub);

    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-1500));
    expect(el.querySelector(`[data-site-total-eid="${POWER_FLOW}"]`)?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(collectSubDeviceEntityIds(topologyOf(sub))[0]).toEqual({ entityId: BATTERY_POWER, key: `sub_${DEV}_power`, devId: DEV });
  });

  it("offers neither Battery Power nor Battery Power Flow in the editor", () => {
    expect(editorOptions(sub)).not.toContain(BATTERY_POWER);
    expect(editorOptions(sub)).not.toContain(POWER_FLOW);
  });
});

describe("the Battery card's battery block, naming no reading of the battery's own", () => {
  const sub = batteryCard(NEITHER, false);

  it("heads the tile with Battery Power Flow, captioned Site total, shown once and not taken from the card's Battery Power", () => {
    const el = tile(sub);

    expect(text(el, ".sub-power-caption")).toBe("Site total");
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-2400));
    expect(el.querySelector("[data-site-total-eid]")).toBeNull();
  });

  it("charts Battery Power Flow under the tile's power key", () => {
    expect(collectSubDeviceEntityIds(topologyOf(sub))[0]).toEqual({ entityId: POWER_FLOW, key: `sub_${DEV}_power`, devId: DEV });
  });

  it("offers the card's Battery Power in the editor, which the tile does not draw", () => {
    expect(editorOptions(sub)).toContain(BATTERY_POWER);
  });
});

describe("the Battery card's battery block, naming no Battery Power Flow", () => {
  it("heads the tile with the meter and has no Site total row", () => {
    const el = tile(batteryCard({ power_entity_id: METER, site_power_entity_id: null }, true));

    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-1800));
    expect(el.querySelector("[data-site-total-eid]")).toBeNull();
  });

  it("naming no reading either, keeps the tile for its SoC and SoE charts, with no power headline or chart", () => {
    const el = tile(batteryCard({ power_entity_id: null, site_power_entity_id: null }, false));

    expect(el.querySelector(".sub-power-value")).toBeNull();
    expect(el.querySelector(`[data-chart-key="sub_${DEV}_power"]`)).toBeNull();
    expect(el.querySelector(`[data-chart-key="sub_${DEV}_soc"]`)).not.toBeNull();
    expect(el.querySelector(`[data-chart-key="sub_${DEV}_soe"]`)).not.toBeNull();
  });
});

describe("the Battery card from a released integration, which sends no battery block", () => {
  const sub = batteryCard(undefined, true);

  it("heads the tile with Battery Power, the first power sensor on the card, with no caption or Site total row", () => {
    const el = tile(sub);

    expect(el.querySelector(".sub-power-caption")).toBeNull();
    expect(el.querySelector(".sub-power-value")?.innerHTML).toBe(formatPowerHTML(-1500));
    expect(el.querySelector("[data-site-total-eid]")).toBeNull();
  });

  it("offers the meter in the editor, which the tile draws nowhere else", () => {
    expect(editorOptions(sub)).toContain(METER);
    expect(editorOptions(sub)).not.toContain(BATTERY_POWER);
  });
});
