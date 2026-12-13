import { describe, it, expect } from "vitest";
import { resolveSubDevicePower, stateWatts, subDeviceCharts, tileRenderedEntityIds } from "../src/helpers/sub-device-power.js";
import type { HomeAssistant, SubDevice, SubDeviceBattery, SubDeviceSolar } from "../src/types.js";
import { BATTERY_CAPACITY, BATTERY_LEVEL, BATTERY_POWER, BATTERY_SOE, METER_POWER, REALISTIC_BESS } from "./realistic-bess.js";

/**
 * One answer to "what is this tile's power". A solar tile's power is what the
 * integration says it is -- its feeding circuit's reading, or the site total
 * when the Solar device describes no single metered inverter -- and is never
 * guessed from names or suffixes.
 */

const SITE_TOTAL = "sensor.span_panel_pv_power";
const CIRCUIT = "sensor.span_panel_commissioned_pv_system_power";

function solar(overrides: Partial<SubDeviceSolar>): SubDeviceSolar {
  return {
    role: "inverter",
    vendor: null,
    model: null,
    feed_circuit_id: null,
    power_entity_id: null,
    site_power_entity_id: null,
    ...overrides,
  };
}

function pv(block: SubDeviceSolar, entities: SubDevice["entities"] = {}): SubDevice {
  return { name: "Span Panel Solar", type: "pv", solar: block, entities };
}

describe("resolveSubDevicePower", () => {
  it("takes an inverter's power from its block, never from its entities", () => {
    const sub = pv(solar({ power_entity_id: CIRCUIT }), {
      "sensor.vendor_power_reading": { domain: "sensor", original_name: "Power", unique_id: "x_power" },
    });
    expect(resolveSubDevicePower(sub)).toEqual({ headlineEid: CIRCUIT, headlineIsSiteTotal: false, siteTotalEid: null });
  });

  it("gives an inverter no circuit feeds no individual reading", () => {
    expect(resolveSubDevicePower(pv(solar({})))).toEqual({ headlineEid: null, headlineIsSiteTotal: false, siteTotalEid: null });
  });

  it("heads the site tile with its inverter's circuit and keeps the site total as a row", () => {
    const sub = pv(solar({ role: "site", power_entity_id: CIRCUIT, site_power_entity_id: SITE_TOTAL }));
    expect(resolveSubDevicePower(sub)).toEqual({ headlineEid: CIRCUIT, headlineIsSiteTotal: false, siteTotalEid: SITE_TOTAL });
  });

  it("heads the site tile with the site total when it describes no metered inverter", () => {
    const sub = pv(solar({ role: "site", site_power_entity_id: SITE_TOTAL }));
    expect(resolveSubDevicePower(sub)).toEqual({ headlineEid: SITE_TOTAL, headlineIsSiteTotal: true, siteTotalEid: null });
  });

  it("falls back to today's lookup without a block", () => {
    expect(resolveSubDevicePower(REALISTIC_BESS).headlineEid).toBe(BATTERY_POWER);
  });
});

describe("tileRenderedEntityIds", () => {
  it("is the headline and the site total for a site tile", () => {
    const sub = pv(solar({ role: "site", power_entity_id: CIRCUIT, site_power_entity_id: SITE_TOTAL }));
    expect(tileRenderedEntityIds(sub)).toEqual(new Set([CIRCUIT, SITE_TOTAL]));
  });

  it("hides what a real battery tile draws, and not its Meter Power or Nameplate Capacity", () => {
    // The old editor rule hid every `_power` sensor; the tile draws only one of the two (spec F15).
    // It also hid Nameplate Capacity, which the tile draws nowhere: no header, chart or row shows it.
    const drawn = tileRenderedEntityIds(REALISTIC_BESS);
    expect(drawn).toEqual(new Set([BATTERY_POWER, BATTERY_LEVEL, BATTERY_SOE]));
    expect(drawn.has(METER_POWER)).toBe(false);
    expect(drawn.has(BATTERY_CAPACITY)).toBe(false);
  });
});

const POWER_FLOW = "sensor.span_panel_battery_power_flow";

/**
 * The Battery card as the integration lists it: Battery Power stays on the
 * card, first in registry order, and Meter Power is there where the battery
 * values its meter. The block names the battery's own reading -- Meter Power,
 * else a Battery Power read from the circuit that feeds it, else null -- and
 * Battery Power Flow, the panel's battery total on the panel's device, as the
 * site total.
 */
function batteryCard(block: SubDeviceBattery, withMeter: boolean): SubDevice {
  const entities = Object.fromEntries(Object.entries(REALISTIC_BESS.entities!).filter(([eid]) => withMeter || eid !== METER_POWER));
  return { ...REALISTIC_BESS, entities, battery: block };
}

const METERED: SubDeviceBattery = { power_entity_id: METER_POWER, site_power_entity_id: POWER_FLOW };
const FED: SubDeviceBattery = { power_entity_id: BATTERY_POWER, site_power_entity_id: POWER_FLOW };
const NEITHER: SubDeviceBattery = { power_entity_id: null, site_power_entity_id: POWER_FLOW };

describe("resolveSubDevicePower, the Battery card's battery block", () => {
  it("heads the tile with the meter the block names, not the Battery Power listed first, and keeps Battery Power Flow as the site total", () => {
    expect(resolveSubDevicePower(batteryCard(METERED, true))).toEqual({ headlineEid: METER_POWER, headlineIsSiteTotal: false, siteTotalEid: POWER_FLOW });
  });

  it("heads the tile with a fed battery's Battery Power where the block names it", () => {
    expect(resolveSubDevicePower(batteryCard(FED, false))).toEqual({ headlineEid: BATTERY_POWER, headlineIsSiteTotal: false, siteTotalEid: POWER_FLOW });
  });

  it("heads the tile with Battery Power Flow, captioned and not repeated as a row, where the block names no reading of the battery's own", () => {
    expect(resolveSubDevicePower(batteryCard(NEITHER, false))).toEqual({ headlineEid: POWER_FLOW, headlineIsSiteTotal: true, siteTotalEid: null });
  });

  it("takes no power sensor from the card's entities where the block names none, a meter on the card included", () => {
    expect(resolveSubDevicePower(batteryCard(NEITHER, true))).toEqual({ headlineEid: POWER_FLOW, headlineIsSiteTotal: true, siteTotalEid: null });
  });

  it("keeps the battery's own reading with no site total where the integration resolves no Battery Power Flow", () => {
    const sub = batteryCard({ power_entity_id: METER_POWER, site_power_entity_id: null }, true);
    expect(resolveSubDevicePower(sub)).toEqual({ headlineEid: METER_POWER, headlineIsSiteTotal: false, siteTotalEid: null });
  });

  it("has no power where the block names neither", () => {
    const sub = batteryCard({ power_entity_id: null, site_power_entity_id: null }, false);
    expect(resolveSubDevicePower(sub)).toEqual({ headlineEid: null, headlineIsSiteTotal: false, siteTotalEid: null });
  });
});

describe("tileRenderedEntityIds, the Battery card's battery block", () => {
  it("is the named reading, Battery Power Flow, SoC and SoE, leaving the card's Battery Power and Nameplate Capacity to be offered", () => {
    const drawn = tileRenderedEntityIds(batteryCard(METERED, true));
    expect(drawn).toEqual(new Set([METER_POWER, POWER_FLOW, BATTERY_LEVEL, BATTERY_SOE]));
    expect(drawn.has(BATTERY_POWER)).toBe(false);
    expect(drawn.has(BATTERY_CAPACITY)).toBe(false);
  });

  it("leaves a meter and a Battery Power the block does not name to be offered as rows", () => {
    expect(tileRenderedEntityIds(batteryCard(NEITHER, true))).toEqual(new Set([POWER_FLOW, BATTERY_LEVEL, BATTERY_SOE]));
  });
});

describe("subDeviceCharts", () => {
  it("is the headline's chart for a solar tile with a reading", () => {
    const sub = pv(solar({ role: "site", power_entity_id: CIRCUIT, site_power_entity_id: SITE_TOTAL }));
    expect(subDeviceCharts(sub)).toEqual([{ role: "power", entityId: CIRCUIT }]);
  });

  it("is nothing for an inverter no circuit feeds", () => {
    expect(subDeviceCharts(pv(solar({ vendor: "SolarEdge" })))).toEqual([]);
  });

  it("charts the Battery card's own reading where the block names one, else Battery Power Flow", () => {
    expect(subDeviceCharts(batteryCard(METERED, true))[0]).toEqual({ role: "power", entityId: METER_POWER });
    expect(subDeviceCharts(batteryCard(NEITHER, false))[0]).toEqual({ role: "power", entityId: POWER_FLOW });
  });

  it("is a battery's power, SoC and SoE charts", () => {
    expect(subDeviceCharts(REALISTIC_BESS)).toEqual([
      { role: "power", entityId: BATTERY_POWER },
      { role: "soc", entityId: BATTERY_LEVEL },
      { role: "soe", entityId: BATTERY_SOE },
    ]);
  });
});

describe("stateWatts", () => {
  function hassWith(states: Record<string, string>): HomeAssistant {
    const full = Object.fromEntries(
      Object.entries(states).map(([entity_id, state]) => [entity_id, { entity_id, state, attributes: {}, last_changed: "", last_updated: "" }])
    );
    return { states: full, services: {}, language: "en" } as unknown as HomeAssistant;
  }

  it("reads a published number, zero included", () => {
    expect(stateWatts(hassWith({ [SITE_TOTAL]: "1250" }), SITE_TOTAL)).toBe(1250);
    expect(stateWatts(hassWith({ [SITE_TOTAL]: "0" }), SITE_TOTAL)).toBe(0);
  });

  it("is unknown, never 0, for an unknown, unavailable or missing state", () => {
    expect(stateWatts(hassWith({ [SITE_TOTAL]: "unknown" }), SITE_TOTAL)).toBeNull();
    expect(stateWatts(hassWith({ [SITE_TOTAL]: "unavailable" }), SITE_TOTAL)).toBeNull();
    expect(stateWatts(hassWith({}), SITE_TOTAL)).toBeNull();
  });
});
