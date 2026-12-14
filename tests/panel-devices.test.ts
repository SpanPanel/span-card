import { describe, it, expect } from "vitest";
import { discoverPanelDevices, spanEntryIdsOf } from "../src/core/panel-devices.js";
import {
  BATTERY_DEVICE,
  BATTERY_LEVEL,
  CIRCUIT_DEVICE,
  CIRCUIT_POWER,
  HELPER_ENTRY,
  HELPER_SENSOR,
  OTHER_DEVICE,
  PANEL,
  PANEL_STATUS,
  PANEL_TWIN,
  SECOND_PANEL,
  SECOND_SPAN_ENTRY,
  SPAN_ENTRY,
  THERMOSTAT,
  hassWithRegistries,
} from "./hass-registries.js";

describe("discoverPanelDevices", () => {
  it("lists the panels the integration's entries own, in the device registry's order", async () => {
    const hass = hassWithRegistries([OTHER_DEVICE, PANEL_TWIN, CIRCUIT_DEVICE, SECOND_PANEL, BATTERY_DEVICE, PANEL]);
    expect((await discoverPanelDevices(hass)).map(device => device.id)).toEqual([SECOND_PANEL.id, PANEL.id]);
  });

  it("labels each panel by the title of its entry where the user renamed the entry and not the device", async () => {
    const hass = hassWithRegistries([PANEL], [], undefined, { [SPAN_ENTRY]: "Workshop Panel" });
    expect((await discoverPanelDevices(hass)).map(panel => panel.label)).toEqual(["Workshop Panel"]);
  });

  it("labels a panel whose device the user renamed by that name, whatever its entry's title", async () => {
    const hass = hassWithRegistries([SECOND_PANEL], [], undefined, { [SECOND_SPAN_ENTRY]: "Workshop Panel" });
    expect((await discoverPanelDevices(hass)).map(panel => panel.label)).toEqual([SECOND_PANEL.name_by_user]);
  });

  it("labels a panel by its device's name where its entry has no title", async () => {
    const hass = hassWithRegistries([PANEL]);
    expect((await discoverPanelDevices(hass)).map(panel => panel.label)).toEqual([PANEL.name]);
  });
});

describe("spanEntryIdsOf", () => {
  it("is the entries that own the devices the integration's entities are on", () => {
    const hass = hassWithRegistries(
      [PANEL, PANEL_TWIN, SECOND_PANEL, CIRCUIT_DEVICE, BATTERY_DEVICE, OTHER_DEVICE],
      [PANEL_STATUS, CIRCUIT_POWER, BATTERY_LEVEL, THERMOSTAT, HELPER_SENSOR]
    );
    expect(spanEntryIdsOf(hass)).toEqual(new Set([SPAN_ENTRY]));
  });

  it("names a panel's entry by an entity on any of its devices", () => {
    const secondPanelCircuit = { ...CIRCUIT_DEVICE, id: "circuit-device-2", config_entry_id: SECOND_SPAN_ENTRY, parent_device_id: SECOND_PANEL.id };
    const hass = hassWithRegistries(
      [SECOND_PANEL, secondPanelCircuit],
      [{ entity_id: "sensor.garage_dryer_power", device_id: secondPanelCircuit.id, platform: "span_panel" }]
    );
    expect(spanEntryIdsOf(hass)).toEqual(new Set([SECOND_SPAN_ENTRY]));
  });

  it("never names the entry of a helper whose entity sits on its copy of the panel's device", () => {
    const hass = hassWithRegistries([PANEL, PANEL_TWIN], [PANEL_STATUS, HELPER_SENSOR]);
    expect(spanEntryIdsOf(hass).has(HELPER_ENTRY)).toBe(false);
  });

  it("names nothing for an entity of the integration's on no device, or on one the registry does not hold", () => {
    const hass = hassWithRegistries(
      [PANEL],
      [
        { entity_id: "sensor.span_deviceless", platform: "span_panel" },
        { ...PANEL_STATUS, device_id: "missing-device" },
      ]
    );
    expect(spanEntryIdsOf(hass)).toEqual(new Set());
  });

  it("names nothing before the frontend has loaded the registries", () => {
    const hass = hassWithRegistries([]);
    delete hass.devices;
    delete hass.entities;
    expect(spanEntryIdsOf(hass)).toEqual(new Set());
  });
});
