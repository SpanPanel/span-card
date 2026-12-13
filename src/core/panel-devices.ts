import { INTEGRATION_DOMAIN } from "../constants.js";
import { isPanelDevice, panelLabel } from "./registry-types.js";
import type { DeviceRegistryEntry } from "./registry-types.js";
import type { HomeAssistant, PanelDevice } from "../types.js";
import type { RetryManager } from "./retry-manager.js";

/** A config entry as `config_entries/get` lists it; only the fields read here. */
interface ConfigEntryListing {
  entry_id: string;
  title: string;
}

/** The request that lists the integration's config entries. */
const SPAN_ENTRIES_MSG = { type: "config_entries/get", domain: INTEGRATION_DOMAIN };

/**
 * The integration's config entries, as `config_entries/get` lists them: each
 * entry's title by its id. Core registers the command for any logged-in user,
 * administrator or not (`components/config/config_entries.py`, `config_entries_get`),
 * so the request is refused only where the connection is lost. With `retry`,
 * the request goes through it, as the rest of a discovery's requests do.
 */
export async function fetchSpanEntryTitles(hass: HomeAssistant, retry?: RetryManager | null): Promise<Map<string, string>> {
  const entries = retry
    ? await retry.callWS<ConfigEntryListing[]>(hass, SPAN_ENTRIES_MSG, { errorId: "fetch:topology" })
    : await hass.callWS<ConfigEntryListing[]>(SPAN_ENTRIES_MSG);
  return new Map(entries.map(entry => [entry.entry_id, entry.title]));
}

/**
 * The integration's entry titles for the discoveries that share it
 * (`sharedEntryTitles`), fetched at the first ask and answered from that one
 * fetch after.
 */
export type EntryTitlesSource = () => Promise<Map<string, string>>;

/**
 * One fetch of the integration's entry titles (`fetchSpanEntryTitles`), made
 * when it is first asked for, for every discovery of one build or refresh that
 * is handed it: a Favorites build's, or a check of several shown panels', which
 * would otherwise each ask for the same list.
 */
export function sharedEntryTitles(hass: HomeAssistant, retry?: RetryManager | null): EntryTitlesSource {
  let titles: Promise<Map<string, string>> | null = null;
  return () => (titles ??= fetchSpanEntryTitles(hass, retry));
}

/** The ids of the integration's config entries (`fetchSpanEntryTitles`). */
export async function fetchSpanEntryIds(hass: HomeAssistant): Promise<Set<string>> {
  return new Set((await fetchSpanEntryTitles(hass)).keys());
}

/**
 * The SPAN panels Home Assistant holds, in the device registry's order: the
 * devices `isPanelDevice` takes for panels, judged against the integration's
 * own config entries, each labelled as the user named it (`panelLabel`), the
 * title of the entry that owns it included. This answers for a user who is not
 * an administrator too. Neither request is retried: each is refused only where
 * the connection is lost.
 */
export async function discoverPanelDevices(hass: HomeAssistant): Promise<PanelDevice[]> {
  const [devices, titles] = await Promise.all([hass.callWS<DeviceRegistryEntry[]>({ type: "config/device_registry/list" }), fetchSpanEntryTitles(hass)]);
  const spanEntryIds = new Set(titles.keys());
  return devices
    .filter(device => isPanelDevice(device, spanEntryIds))
    .map(device => ({ ...device, label: panelLabel(device, device.config_entry_id === undefined ? undefined : titles.get(device.config_entry_id)) }));
}

/**
 * The integration's config entries as the frontend's registries name them,
 * without asking Home Assistant: the entry that owns the device of each of the
 * integration's entities in `hass.entities`, the integration's entities sitting
 * on devices its own entry registered. `hass.entities` holds enabled entities
 * only, so an entry none of whose entities is enabled is not among them; its
 * panel would have no reading to show.
 */
export function spanEntryIdsOf(hass: HomeAssistant): Set<string> {
  const entryIds = new Set<string>();
  for (const entity of Object.values(hass.entities ?? {})) {
    if (entity.platform !== INTEGRATION_DOMAIN || !entity.device_id) continue;
    const owner = hass.devices?.[entity.device_id]?.config_entry_id;
    if (owner) entryIds.add(owner);
  }
  return entryIds;
}
