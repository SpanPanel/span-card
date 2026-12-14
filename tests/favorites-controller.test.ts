import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HomeAssistant, PanelDevice, PanelTopology } from "../src/types.js";

vi.mock("../src/card/card-discovery.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../src/card/card-discovery.js")>()),
  discoverTopology: vi.fn(),
}));

import { discoverTopology } from "../src/card/card-discovery.js";
import { ErrorStore } from "../src/core/error-store.js";
import { FavoritesController, buildCompositeId } from "../src/core/favorites-controller.js";
import { RetryManager } from "../src/core/retry-manager.js";
import { meterSlots } from "../src/helpers/shared-meters.js";

const mockDiscover = vi.mocked(discoverTopology);

const hass = { states: {} } as unknown as HomeAssistant;

/** A panel as the dashboard lists it, labelled as `discoverPanelDevices` labels it: by its device's name unless `label` says otherwise. */
function makePanel(id: string, name: string, entryId: string, label = name): PanelDevice {
  return {
    id,
    name,
    name_by_user: undefined,
    config_entry_id: entryId,
    label,
  } as unknown as PanelDevice;
}

function makeTopology(circuits: Record<string, { name: string }>, deviceName = "SPAN Panel"): PanelTopology {
  const fullCircuits = Object.fromEntries(
    Object.entries(circuits).map(([uuid, c]) => [uuid, { name: c.name, tabs: [], entities: {} } as unknown as PanelTopology["circuits"][string]])
  );
  return {
    circuits: fullCircuits,
    device_name: deviceName,
    panel_entities: {},
  };
}

describe("FavoritesController.build", () => {
  let controller: FavoritesController;
  /** The dashboard's error store, which it hands every build. */
  let store: ErrorStore;

  beforeEach(() => {
    controller = new FavoritesController();
    store = new ErrorStore();
    mockDiscover.mockReset();
  });

  it("empty favorites → empty topology, no entries, no stats", async () => {
    const result = await controller.build(hass, {}, [], store);
    expect(Object.keys(result.topology.circuits)).toHaveLength(0);
    expect(result.topology.sub_devices).toBeDefined();
    expect(Object.keys(result.topology.sub_devices!)).toHaveLength(0);
    expect(result.entryIds).toEqual([]);
    expect(result.perPanelStats).toEqual([]);
  });

  it("single panel with 2 favorited circuits → 2 composite-id circuits, no name prefix", async () => {
    const panel = makePanel("panel-1", "Home Panel", "entry-1");
    const topology = makeTopology({ "uuid-a": { name: "Kitchen" }, "uuid-b": { name: "Living Room" } });
    mockDiscover.mockResolvedValue({ topology, panelSize: 200 });

    const favorites = {
      "panel-1": { circuits: ["uuid-a", "uuid-b"], sub_devices: [] },
    };

    const result = await controller.build(hass, favorites, [panel], store);

    const circuitKeys = Object.keys(result.topology.circuits);
    expect(circuitKeys).toHaveLength(2);
    expect(circuitKeys).toContain(buildCompositeId("panel-1", "uuid-a"));
    expect(circuitKeys).toContain(buildCompositeId("panel-1", "uuid-b"));

    // No prefix when only one panel contributes
    expect(result.topology.circuits[buildCompositeId("panel-1", "uuid-a")].name).toBe("Kitchen");
    expect(result.topology.circuits[buildCompositeId("panel-1", "uuid-b")].name).toBe("Living Room");

    expect(result.entryIds).toEqual(["entry-1"]);
    expect(result.perPanelStats).toHaveLength(1);
    expect(result.perPanelStats[0].panelDeviceId).toBe("panel-1");
    expect(result.perPanelStats[0].topology).toBe(topology);
  });

  it("two panels each with 1 favorite → 2 circuits, names prefixed with panel label", async () => {
    const panel1 = makePanel("panel-1", "Span Panel 1", "entry-1");
    const panel2 = makePanel("panel-2", "Span Panel 2", "entry-2");
    const topology1 = makeTopology({ "uuid-a": { name: "Garage" } }, "SPAN 1");
    const topology2 = makeTopology({ "uuid-b": { name: "Kitchen" } }, "SPAN 2");

    mockDiscover.mockImplementation((_hass, deviceId) => {
      if (deviceId === "panel-1") return Promise.resolve({ topology: topology1, panelSize: 200 });
      if (deviceId === "panel-2") return Promise.resolve({ topology: topology2, panelSize: 200 });
      return Promise.reject(new Error("unknown panel"));
    });

    const favorites = {
      "panel-1": { circuits: ["uuid-a"], sub_devices: [] },
      "panel-2": { circuits: ["uuid-b"], sub_devices: [] },
    };

    const result = await controller.build(hass, favorites, [panel1, panel2], store);

    expect(Object.keys(result.topology.circuits)).toHaveLength(2);

    // Names should be prefixed when more than one panel contributes
    const circuit1 = result.topology.circuits[buildCompositeId("panel-1", "uuid-a")];
    const circuit2 = result.topology.circuits[buildCompositeId("panel-2", "uuid-b")];
    expect(circuit1.name).toBe("Span Panel 1 · Garage");
    expect(circuit2.name).toBe("Span Panel 2 · Kitchen");

    expect(result.entryIds.sort()).toEqual(["entry-1", "entry-2"].sort());
    expect(result.perPanelStats).toHaveLength(2);
  });

  it("prefixes names, and names each panel's stats, by the panel's label, its entry's title where the user renamed the entry", async () => {
    const panel1 = makePanel("panel-1", "Span Panel", "entry-1", "Workshop Panel");
    const panel2 = makePanel("panel-2", "Span Panel 2", "entry-2");
    mockDiscover.mockImplementation((_hass, deviceId) => {
      if (deviceId === "panel-1") return Promise.resolve({ topology: makeTopology({ "uuid-a": { name: "Garage" } }), panelSize: 32 });
      return Promise.resolve({ topology: makeTopology({ "uuid-b": { name: "Kitchen" } }), panelSize: 32 });
    });
    const favorites = {
      "panel-1": { circuits: ["uuid-a"], sub_devices: [] },
      "panel-2": { circuits: ["uuid-b"], sub_devices: [] },
    };

    const result = await controller.build(hass, favorites, [panel1, panel2], store);

    expect(result.topology.circuits[buildCompositeId("panel-1", "uuid-a")]!.name).toBe("Workshop Panel · Garage");
    expect(result.perPanelStats.map(stats => stats.panelName)).toEqual(["Workshop Panel", "Span Panel 2"]);
    expect(result.perPanelStats.map(stats => stats.configEntryId)).toEqual(["entry-1", "entry-2"]);
  });

  it("hands every panel's discovery one source of entry titles, which lists them once", async () => {
    const callWS = vi.fn(async () => [{ entry_id: "entry-1", domain: "span_panel", title: "Workshop Panel" }]);
    const listing = { ...hass, callWS } as unknown as HomeAssistant;
    mockDiscover.mockImplementation(async (_hass, _deviceId, _retry, entryTitles) => {
      await entryTitles?.();
      return { topology: makeTopology({ "uuid-a": { name: "Garage" }, "uuid-b": { name: "Kitchen" } }), panelSize: 32 };
    });
    const favorites = {
      "panel-1": { circuits: ["uuid-a"], sub_devices: [] },
      "panel-2": { circuits: ["uuid-b"], sub_devices: [] },
    };

    await controller.build(listing, favorites, [makePanel("panel-1", "Span Panel", "entry-1"), makePanel("panel-2", "Span Panel 2", "entry-2")], store);

    expect(mockDiscover).toHaveBeenCalledTimes(2);
    expect(mockDiscover.mock.calls[0]![3]).toBe(mockDiscover.mock.calls[1]![3]);
    expect(callWS).toHaveBeenCalledTimes(1);
    expect(callWS).toHaveBeenCalledWith({ type: "config_entries/get", domain: "span_panel" });
  });

  it("panel missing from panels list → its favorites are dropped", async () => {
    const panel = makePanel("panel-1", "Home Panel", "entry-1");
    // "panel-2" is NOT in the panels array
    const topology = makeTopology({ "uuid-a": { name: "Kitchen" } });
    mockDiscover.mockResolvedValue({ topology, panelSize: 200 });

    const favorites = {
      "panel-1": { circuits: ["uuid-a"], sub_devices: [] },
      "panel-2": { circuits: ["uuid-z"], sub_devices: [] },
    };

    const result = await controller.build(hass, favorites, [panel], store);

    // Only panel-1's circuit appears; panel-2 was dropped before fetch
    expect(Object.keys(result.topology.circuits)).toHaveLength(1);
    expect(result.topology.circuits[buildCompositeId("panel-1", "uuid-a")]).toBeDefined();
    expect(mockDiscover).toHaveBeenCalledTimes(1);
    expect(mockDiscover).toHaveBeenCalledWith(hass, "panel-1", expect.any(RetryManager), expect.any(Function));
  });

  it("discoverTopology rejection for one panel → that panel dropped, others still merge", async () => {
    const panel1 = makePanel("panel-1", "Good Panel", "entry-1");
    const panel2 = makePanel("panel-2", "Bad Panel", "entry-2");
    const topology1 = makeTopology({ "uuid-a": { name: "Office" } });

    mockDiscover.mockImplementation((_hass, deviceId) => {
      if (deviceId === "panel-1") return Promise.resolve({ topology: topology1, panelSize: 200 });
      return Promise.reject(new Error("fetch failed"));
    });

    const favorites = {
      "panel-1": { circuits: ["uuid-a"], sub_devices: [] },
      "panel-2": { circuits: ["uuid-b"], sub_devices: [] },
    };

    const result = await controller.build(hass, favorites, [panel1, panel2], store);

    // Only panel-1 contributes; panel-2 fetch rejected and was dropped
    expect(Object.keys(result.topology.circuits)).toHaveLength(1);
    expect(result.topology.circuits[buildCompositeId("panel-1", "uuid-a")]).toBeDefined();
    expect(result.entryIds).toEqual(["entry-1"]);
    expect(result.perPanelStats).toHaveLength(1);
    expect(result.awaitingPanelIds).toEqual([]);
  });

  it("leaves out a panel whose config entry has not loaded, and says the build waits for it to load", async () => {
    const panel1 = makePanel("panel-1", "Good Panel", "entry-1");
    const panel2 = makePanel("panel-2", "Loading Panel", "entry-2");
    const topology1 = makeTopology({ "uuid-a": { name: "Office" } });
    mockDiscover.mockImplementation((_hass, deviceId) => {
      if (deviceId === "panel-1") return Promise.resolve({ topology: topology1, panelSize: 200 });
      return Promise.reject({ code: "not_loaded", message: "SPAN Panel integration is not loaded" });
    });

    const result = await controller.build(
      hass,
      { "panel-1": { circuits: ["uuid-a"], sub_devices: [] }, "panel-2": { circuits: ["uuid-b"], sub_devices: [] } },
      [panel1, panel2],
      store
    );

    expect(Object.keys(result.topology.circuits)).toEqual([buildCompositeId("panel-1", "uuid-a")]);
    expect(result.entryIds).toEqual(["entry-1"]);
    expect(result.awaitingPanelIds).toEqual(["panel-2"]);
  });

  it("favorited uuid not present in topology → silently dropped", async () => {
    const panel = makePanel("panel-1", "Home Panel", "entry-1");
    // Topology only has "uuid-a"; "uuid-missing" is not in it
    const topology = makeTopology({ "uuid-a": { name: "Kitchen" } });
    mockDiscover.mockResolvedValue({ topology, panelSize: 200 });

    const favorites = {
      "panel-1": { circuits: ["uuid-a", "uuid-missing"], sub_devices: [] },
    };

    const result = await controller.build(hass, favorites, [panel], store);

    expect(Object.keys(result.topology.circuits)).toHaveLength(1);
    expect(result.topology.circuits[buildCompositeId("panel-1", "uuid-a")]).toBeDefined();
    expect(result.topology.circuits[buildCompositeId("panel-1", "uuid-missing")]).toBeUndefined();
  });

  it("favorited sub_device → appears under composite id, refs populated correctly", async () => {
    const panel = makePanel("panel-1", "Home Panel", "entry-1");
    const topology: PanelTopology = {
      circuits: {},
      sub_devices: {
        "sub-uuid-1": { name: "Solar Inverter", type: "solar" },
      },
      device_name: "SPAN Panel",
      panel_entities: {},
    };
    mockDiscover.mockResolvedValue({ topology, panelSize: 200 });

    const favorites = {
      "panel-1": { circuits: [], sub_devices: ["sub-uuid-1"] },
    };

    const result = await controller.build(hass, favorites, [panel], store);

    const compositeId = buildCompositeId("panel-1", "sub-uuid-1");
    expect(result.topology.sub_devices![compositeId]).toBeDefined();
    expect(result.topology.sub_devices![compositeId].name).toBe("Solar Inverter");
    expect(result.topology._favoriteRefs[compositeId]).toMatchObject({
      panelDeviceId: "panel-1",
      kind: "sub_device",
      targetId: "sub-uuid-1",
      configEntryId: "entry-1",
    });
  });

  it("_favoriteRefs records origin for circuits", async () => {
    const panel = makePanel("panel-1", "Home Panel", "entry-1");
    const topology = makeTopology({ "uuid-a": { name: "Kitchen" } });
    mockDiscover.mockResolvedValue({ topology, panelSize: 200 });

    const favorites = {
      "panel-1": { circuits: ["uuid-a"], sub_devices: [] },
    };

    const result = await controller.build(hass, favorites, [panel], store);

    const compositeId = buildCompositeId("panel-1", "uuid-a");
    expect(result.topology._favoriteRefs[compositeId]).toMatchObject({
      panelDeviceId: "panel-1",
      kind: "circuit",
      targetId: "uuid-a",
      configEntryId: "entry-1",
      // The panel says nothing of the controls, so the card takes them as operable.
      controlAccess: { mayOperate: true, reason: null },
    });
  });

  it("keeps each favorited group's rating, under a group key of its own panel's, so two panels' groups never merge", async () => {
    const panel1 = makePanel("panel-1", "Span Panel 1", "entry-1");
    const panel2 = makePanel("panel-2", "Span Panel 2", "entry-2");
    const grouped = (rating: number): PanelTopology => {
      const topology = makeTopology({ "circuit-52": { name: "Bath" }, "circuit-53": { name: "Fan" } });
      for (const uuid of ["circuit-52", "circuit-53"]) topology.circuits[uuid]!.shared_meter_group = "circuit-52";
      topology.shared_meter_groups = {
        "circuit-52": { members: ["circuit-52", "circuit-53"], breaker_rating_a: rating, monitoring_rating_a: rating, monitoring_rating_user_set: false },
      };
      return topology;
    };
    const topologies: Record<string, PanelTopology> = { "panel-1": grouped(30), "panel-2": grouped(25) };
    mockDiscover.mockImplementation((_hass, deviceId) => Promise.resolve({ topology: topologies[deviceId]!, panelSize: 48 }));
    const favorites = {
      "panel-1": { circuits: ["circuit-52", "circuit-53"], sub_devices: [] },
      "panel-2": { circuits: ["circuit-52"], sub_devices: [] },
    };

    const merged = (await controller.build(hass, favorites, [panel1, panel2], store)).topology;

    const key1 = buildCompositeId("panel-1", "circuit-52");
    const key2 = buildCompositeId("panel-2", "circuit-52");
    expect(merged.circuits[buildCompositeId("panel-1", "circuit-53")]!.shared_meter_group).toBe(key1);
    expect(merged.circuits[key2]!.shared_meter_group).toBe(key2);
    expect(merged.shared_meter_groups?.[key1]).toEqual({
      members: [key1, buildCompositeId("panel-1", "circuit-53")],
      breaker_rating_a: 30,
      monitoring_rating_a: 30,
      monitoring_rating_user_set: false,
    });
    expect(merged.shared_meter_groups?.[key2]?.breaker_rating_a).toBe(25);
  });

  it("leaves a favorited group whose panel publishes no record to its members' sum, as from an older integration", async () => {
    const panel = makePanel("panel-1", "Home Panel", "entry-1");
    const topology = makeTopology({ "circuit-52": { name: "Bath" }, "circuit-53": { name: "Fan" } });
    for (const [uuid, rating] of [
      ["circuit-52", 15],
      ["circuit-53", 10],
    ] as const) {
      Object.assign(topology.circuits[uuid]!, { tabs: [52], breaker_rating_a: rating, shared_meter_group: "circuit-52" });
    }
    mockDiscover.mockResolvedValue({ topology, panelSize: 48 });

    const merged = (await controller.build(hass, { "panel-1": { circuits: ["circuit-52", "circuit-53"], sub_devices: [] } }, [panel], store)).topology;

    expect(merged.shared_meter_groups).toEqual({});
    expect(meterSlots(merged).map(slot => slot.circuit.breaker_rating_a)).toEqual([25]);
  });
});
