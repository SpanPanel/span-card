import { LitElement, html, unsafeCSS, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { CARD_ELEMENT, DEFAULT_CHART_METRIC } from "../constants.js";
import { setLanguage, t } from "../i18n.js";
import { loadListColumns } from "../helpers/list-columns.js";
import { buildHeaderHTML } from "../core/header-renderer.js";
import { buildGridHTML } from "../core/grid-renderer.js";
import { buildMetersStripHTML, metersStripCardSize } from "../core/meters-strip.js";
import { buildSubDevicesHTML } from "../core/sub-device-renderer.js";
import { buildMonitoringSummaryHTML } from "../core/monitoring-status.js";
import { DashboardController } from "../core/dashboard-controller.js";
import { ListViewController } from "../core/list-view-controller.js";
import { buildTabBarHTML, bindTabBarEvents } from "../core/tab-bar-renderer.js";
import { subscribeAreaUpdates } from "../core/area-resolver.js";
import { subscribeDeviceRenames } from "../core/device-rename.js";
import { subscribeEntryReloads } from "../core/entry-reload.js";
import { canHearRatingChanges, subscribePackageRatingChanges } from "../core/rating-events.js";
import { batchCalls, coalesceRuns, makeRenderToken } from "../panel/coalesce.js";
import { ErrorStore } from "../core/error-store.js";
import { discoverTopology, subscribePanelEntryLoads } from "./card-discovery.js";
import { entryWaitLine, entryWaitOf, isRefusedUntilEntryLoads } from "../core/entry-load.js";
import type { EntryLoad } from "../core/entry-load.js";
import { RetryManager } from "../core/retry-manager.js";
import { errorText } from "../helpers/error-text.js";
import { deepEqual } from "../helpers/deep-equal.js";
import { positionRange, positionRowCount, type PositionRange } from "../helpers/layout.js";
import { sameTopologyStructure } from "../core/topology-structure.js";
import { CARD_STYLES } from "./card-styles.js";
import "../core/side-panel.js";
import "../core/error-banner.js";
import "../core/span-icon.js";
import "../core/span-switch.js";
import type { HomeAssistant, PanelTopology, CardConfig, DiscoveryResult } from "../types.js";

interface SpanSidePanelElement extends HTMLElement {
  hass: HomeAssistant;
  errorStore: ErrorStore;
}

const PREVIEW_CIRCUITS = [
  {
    name: "Kitchen",
    watts: "120",
    path: "M0,28 L8,26 L16,24 L24,22 L32,25 L40,20 L48,18 L56,22 L64,19 L72,16 L80,18 L88,15 L96,17 L104,14 L112,16 L120,13",
  },
  {
    name: "Living Room",
    watts: "85",
    path: "M0,22 L8,24 L16,20 L24,26 L32,18 L40,22 L48,16 L56,20 L64,24 L72,18 L80,22 L88,20 L96,16 L104,22 L112,18 L120,20",
  },
  {
    name: "Master Bed",
    watts: "193",
    path: "M0,8 L8,10 L16,8 L24,12 L32,10 L40,8 L48,10 L56,8 L64,10 L72,8 L80,12 L88,10 L96,8 L104,10 L112,8 L120,10",
  },
  {
    name: "HVAC",
    watts: "64",
    path: "M0,30 L8,28 L16,26 L24,22 L32,18 L40,14 L48,18 L56,22 L64,26 L72,22 L80,18 L88,22 L96,26 L104,22 L112,18 L120,22",
  },
];

@customElement(CARD_ELEMENT)
export class SpanPanelCard extends LitElement {
  @property({ attribute: false })
  hass!: HomeAssistant;

  @state() private _config: CardConfig = {};
  @state() private _discovered = false;
  /** From first discovery's start until it ends, the wait for the panel's entry to load included. */
  @state() private _discovering = false;
  /**
   * Whether first discovery waits for the panel's config entry to load, the
   * topology not being available until it has (`isRefusedUntilEntryLoads`). It
   * outlasts a detach, so the card waits again when it returns.
   */
  @state() private _awaitingLoad = false;
  /**
   * Where the panel's config entry stands, as the wait for it last heard
   * (`PanelEntryWatch.onStatus`); undefined before it has heard, and where the
   * panel's entry is not known. The card says what the wait says of it
   * (`entryWaitOf`): that it waits, or that setup failed or the panel is disabled.
   */
  @state() private _entryLoad: EntryLoad | undefined = undefined;
  /**
   * Whether first discovery failed for good. It holds until Retry or a
   * `setConfig`: no change of Home Assistant asks again, and a detach keeps it,
   * so the card shows the error, with its Retry, again when it returns.
   */
  @state() private _discoveryFailed = false;
  @state() private _topology: PanelTopology | null = null;
  @state() private _activeTab: "panel" | "activity" | "area" = "panel";

  /** The breaker positions the grid draws; null until a topology places one. */
  private _positions: PositionRange | null = null;
  private _historyLoaded = false;
  private readonly _errorStore = new ErrorStore();
  private readonly _ctrl = new DashboardController(this._errorStore);
  private readonly _listCtrl = new ListViewController(this._ctrl);
  /**
   * Each subscription is held as the promise it was handed, stored synchronously,
   * and unsubscribed through it -- the pattern `span-panel.ts` uses for its
   * device-registry subscription. A flag cannot tell one attachment from the next.
   */
  private _areaSub: Promise<() => void> | null = null;
  private _renameSub: Promise<() => void> | null = null;
  private _reloadSub: Promise<() => Promise<void>> | null = null;
  private _ratingSub: Promise<() => void> | null = null;
  /** The wait for the panel's config entry to load, held while `_awaitingLoad` and the card is attached. */
  private _loadWait: Promise<() => Promise<void>> | null = null;
  /** At most one re-fetch in flight, and at most one more after it. */
  private readonly _topologyRefresh = coalesceRuns(() => this._refreshTopology());
  /**
   * First discovery asked again as the panel's entry loads: the loads one batch
   * reports become one ask, with at most one in flight and one more after it.
   */
  private readonly _askOnEntryLoad = batchCalls(() => {
    void this._discoveryOnEntryLoad();
  });
  private readonly _discoveryOnEntryLoad = coalesceRuns(async () => {
    if (this._awaitingLoad) await this._runDiscovery();
  });
  /**
   * Starts a new first-discovery run: `setConfig` starts one, and so does each
   * attempt, which drops its outcome once a later run has begun. A detach does
   * not: a card detached while it discovers keeps what it found, and attaches,
   * or waits, when it returns.
   */
  private readonly _beginDiscoveryRun = makeRenderToken();
  /**
   * Starts a new topology epoch: `setConfig` and a detach each start one, and so
   * does every refresh, which drops its result once a later epoch has begun.
   */
  private readonly _beginTopologyEpoch = makeRenderToken();
  private _tabBarCleanup: (() => void) | null = null;

  static override styles = unsafeCSS(CARD_STYLES);

  /** The config entry that owns the panel, as its topology names it; null before discovery. */
  private get _configEntryId(): string | null {
    return this._topology?.config_entry_id ?? null;
  }

  /**
   * The panel device the card is configured for. Only a card with one
   * discovers, waits for or re-fetches its panel: one without draws its
   * preview, and only a `setConfig` changes the id, which starts discovery
   * over.
   */
  private get _deviceId(): string {
    const deviceId = this._config.device_id;
    if (!deviceId) throw new Error("span-panel-card: no device_id is configured");
    return deviceId;
  }

  /**
   * Centralised accessor for the shadow root. LitElement guarantees this
   * is set for a connected component; a null here means SSR or a teardown
   * race, both of which we want to surface loudly rather than paper over
   * with `!` assertions sprinkled at every use site.
   */
  private get _root(): ShadowRoot {
    const root = this.shadowRoot;
    if (!root) throw new Error("span-panel-card: shadow root is not available");
    return root;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._ctrl.startIntervals(this._root);
    // Lovelace detaches and re-attaches a cached card on every view switch. The
    // card cannot know what it missed meanwhile, so a loaded entry re-fetches once,
    // and a card that waits for its entry to load takes one that loaded meanwhile.
    // The detach disposed the error store, so a failed card reports its failure again.
    if (this._discovered) this._attachSubscriptions(true);
    else if (this._awaitingLoad) this._waitForEntryLoad();
    else if (this._discoveryFailed) this._reportDiscoveryFailed();
  }

  disconnectedCallback(): void {
    this._ctrl.stopIntervals();
    this._listCtrl.stop();
    this._detachSubscriptions();
    this._beginTopologyEpoch();
    if (this._tabBarCleanup) {
      this._tabBarCleanup();
      this._tabBarCleanup = null;
    }
    this._errorStore.dispose();
    super.disconnectedCallback();
  }

  setConfig(config: CardConfig): void {
    this._detachSubscriptions();
    this._beginTopologyEpoch();
    this._beginDiscoveryRun();
    this._errorStore.clear();
    this._config = config;
    this._discovered = false;
    this._discovering = false;
    this._awaitingLoad = false;
    this._discoveryFailed = false;
    this._historyLoaded = false;
    this._topology = null;
    this._positions = null;
    this._activeTab = "panel";
    this._ctrl.reset();
    this._ctrl.setConfig(config);
  }

  getCardSize(): number {
    const meters = this._topology ? metersStripCardSize(this._topology, this._config) : 0;
    return (this._positions ? positionRowCount(this._positions) : 0) + 3 + meters;
  }

  static getConfigElement(): HTMLElement {
    return document.createElement("span-panel-card-editor");
  }

  static getStubConfig(): CardConfig {
    return {
      device_id: "",
      history_days: 0,
      history_hours: 0,
      history_minutes: 5,
      chart_metric: DEFAULT_CHART_METRIC,
      show_panel: true,
      show_battery: true,
      show_evse: true,
      show_solar: true,
    };
  }

  protected render(): unknown {
    setLanguage(this.hass?.language);

    // State 1: No device_id — show placeholder preview
    if (!this._config.device_id) {
      return this._renderPreview();
    }

    // State 2: Not yet discovered -- connecting, or waiting for the panel's entry
    // to load; or failed, which the banner says, with a retry.
    if (!this._discovered) {
      return html`
        <div class="span-card">
          <span-error-banner .store=${this._errorStore}></span-error-banner>
          ${this._discoveryFailed ? nothing : this._renderStatusLine()}
        </div>
      `;
    }

    // State 3: Discovered — render card shell; content populated imperatively
    return html`
      <div
        class="span-card"
        @click=${this._onCardClick}
        @graph-settings-changed=${this._onGraphSettingsChanged}
        @unit-changed=${this._onListUnitChanged}
        @list-columns-changed=${this._onListColumnsChanged}
        @side-panel-closed=${this._onSidePanelClosed}
      >
        <span-error-banner .store=${this._errorStore}></span-error-banner>
        <div id="card-tabs"></div>
        <div id="card-content"></div>
      </div>
      <span-side-panel @side-panel-closed=${this._onSidePanelClosed}></span-side-panel>
    `;
  }

  /**
   * The line the card shows until it draws its panel: that it is connecting, or
   * what its wait for the panel's entry says (`entryWaitLine`), a wait that will
   * not end by itself as an alert that says where to set it right.
   */
  private _renderStatusLine(): unknown {
    if (!this._awaitingLoad) return html`<div role="status" style="padding: 24px; color: var(--secondary-text-color);">${t("card.connecting")}</div>`;
    const line = entryWaitLine(entryWaitOf(this._entryLoad));
    return html`<div role=${line.role} style=${`padding: 24px; color: ${line.color};`}>${line.text}</div>`;
  }

  updated(changedProps: Map<string, unknown>): void {
    if (!changedProps.has("hass") || !this.hass) return;

    setLanguage(this.hass.language);
    this._ctrl.hass = this.hass;
    this._errorStore.updateHass(this.hass);

    if (!this._config.device_id) return;

    if (!this._discovered && !this._discovering && !this._discoveryFailed) {
      this._startDiscovery();
      return;
    }

    if (this._discovered) {
      this._ctrl.recordSamples();
      this._ctrl.updateDOM(this._root);
      this._syncRatingSubscription();

      const sidePanel = this._root.querySelector("span-side-panel") as SpanSidePanelElement | null;
      if (sidePanel) {
        sidePanel.hass = this.hass;
        sidePanel.errorStore = this._errorStore;
      }
    }

    if (this._discovered && this._activeTab !== "panel" && this._topology) {
      this._listCtrl.updateCollapsedRows(this._root, this.hass, this._topology, this._config);
    }
  }

  // ── Discovery ──────────────────────────────────────────────────────────

  private async _startDiscovery(): Promise<void> {
    if (this._discovering) return;
    this._discovering = true;
    await this._runDiscovery();
  }

  /**
   * One attempt at first discovery, from `panel_topology`. A failure that means
   * the topology is not available yet (`isRefusedUntilEntryLoads`) is not retried on a
   * timer: the card says it is waiting, and asks again as the panel's entry
   * loads. Any other failure is final (`_failDiscovery`). A `setConfig`, or a
   * later attempt, drops the outcome of one that straddles it.
   */
  private async _runDiscovery(): Promise<void> {
    const hass = this.hass;
    const superseded = this._beginDiscoveryRun();
    const retry = new RetryManager(this._errorStore, { passThrough: isRefusedUntilEntryLoads });
    let result: DiscoveryResult;
    try {
      result = await discoverTopology(hass, this._deviceId, retry);
    } catch (err) {
      if (superseded()) return;
      if (isRefusedUntilEntryLoads(err)) {
        this._awaitEntryLoad();
        return;
      }
      console.error("SPAN Panel: topology fetch failed", err);
      this._failDiscovery();
      return;
    }
    if (superseded()) return;

    this._endEntryLoadWait();
    this._adoptTopology(result);
    this._discovered = true;
    this._discovering = false;
    this._ctrl.init(this._topology, this._config, this.hass, this._configEntryId);
    // A card detached during the discovery await attaches nothing;
    // `connectedCallback` attaches when it returns.
    if (this.isConnected) this._attachSubscriptions(false);

    // Wait for lit to render the card-content div
    await this.updateComplete;

    this._populateCardContent();
    this._loadHistory();

    this._ctrl.monitoringCache.fetch(this.hass, this._configEntryId).then(() => {
      if (this._discovered) this._ctrl.updateDOM(this._root);
    });
  }

  private _adoptTopology(result: DiscoveryResult): void {
    this._topology = result.topology;
    this._positions = positionRange(result.topology, result.panelSize);
  }

  /**
   * First discovery failed for good, for a reason waiting does not end, or as
   * the panel's entry was removed while the card waited. The failure is final:
   * the card shows the error until Retry (`_retryDiscovery`) or a `setConfig`,
   * and asks nothing more meanwhile, so no later answer draws the panel under
   * the error or starts a wait it hides. An ask still in flight, as one on the
   * entry's load when the entry is then removed, is dropped with its answer.
   */
  private _failDiscovery(): void {
    this._beginDiscoveryRun();
    this._endEntryLoadWait();
    this._discovering = false;
    this._discoveryFailed = true;
    this._reportDiscoveryFailed();
  }

  /** Show the failure, persistent, with its Retry. */
  private _reportDiscoveryFailed(): void {
    this._errorStore.add({
      key: "discovery-failed",
      level: "error",
      message: t("error.discovery_failed"),
      persistent: true,
      retryFn: () => this._retryDiscovery(),
    });
  }

  /** Retry: clear the failure and its error, and discover again. */
  private _retryDiscovery(): void {
    this._errorStore.remove("discovery-failed");
    this._discoveryFailed = false;
    void this._startDiscovery();
  }

  // ── Waiting for the panel's entry to load ──────────────────────────────

  /**
   * Wait for the panel's config entry to load, which `panel_topology` said it
   * has not. A detached card waits once it returns (`connectedCallback`). A wait
   * already held is kept, so an ask that the entry's load answered too early
   * goes on waiting on the same subscription, whose first batch is not reported
   * again.
   */
  private _awaitEntryLoad(): void {
    this._awaitingLoad = true;
    if (this.isConnected && !this._loadWait) this._waitForEntryLoad();
  }

  /**
   * Subscribe to the panel's entry reaching `loaded` (`subscribePanelEntryLoads`),
   * each report asking first discovery again, and to where the entry stands,
   * which the card says (`_entryLoad`). An entry that failed to set up, needs a
   * restart or is disabled is said so, and still waited for, so the card draws
   * its panel once the user has set it right, as after a reauth. A panel with no
   * entry, as once its entry is removed, ends the wait as a failed discovery. A
   * report to a wait no longer held asks nothing. The subscription is refused
   * only where the connection is closed for good, as after a reconnect whose
   * authentication failed, which reloads the frontend.
   */
  private _waitForEntryLoad(): void {
    this._dropEntryLoadWait();
    const wait: Promise<() => Promise<void>> = subscribePanelEntryLoads(this.hass, this._deviceId, {
      onLoaded: () => {
        if (this._loadWait === wait) this._askOnEntryLoad();
      },
      onStatus: load => {
        if (this._loadWait !== wait) return;
        if (load === null) this._failDiscovery();
        else this._entryLoad = load;
      },
    });
    this._loadWait = wait;
  }

  /** The wait is over: the panel's topology arrived, or discovery failed for good. */
  private _endEntryLoadWait(): void {
    this._awaitingLoad = false;
    this._dropEntryLoadWait();
  }

  /**
   * Unsubscribe the wait for the panel's entry, through the promise held,
   * whenever it resolves, and forget where the entry stood: the next wait's
   * subscription says it again as it starts.
   */
  private _dropEntryLoadWait(): void {
    const wait = this._loadWait;
    this._loadWait = null;
    this._entryLoad = undefined;
    void wait?.then(unsubscribe => unsubscribe());
  }

  /**
   * Re-fetch after the panel's entry reloads, which is how the integration adds
   * or removes a circuit's controls, and after a device the card shows by name
   * is renamed, which no reload follows. It asks `panel_topology` in one
   * attempt: the entry has already reached `loaded`, so retries buy nothing. A
   * failure keeps the rendered topology and is only logged; it is a background
   * refresh.
   * No subscription is re-created -- the area and rename ones read the topology
   * through their getter -- and history, keyed by entity id, is kept.
   */
  private async _refreshTopology(): Promise<void> {
    // A setConfig between the request and this run left the card with no panel to refresh.
    if (!this._discovered) return;
    const superseded = this._beginTopologyEpoch();
    let result: DiscoveryResult;
    try {
      result = await discoverTopology(this.hass, this._deviceId, null);
    } catch (err) {
      // Refused until the panel's entry loads, as a refresh that meets the entry
      // unloading for a reload is: the load re-fetches (`_onEntryReloaded`).
      if (!isRefusedUntilEntryLoads(err)) console.warn("SPAN Panel: topology refresh failed; keeping the current topology:", errorText(err));
      return;
    }
    // A setConfig to another panel, or a detach, while this awaited: the result
    // may belong to a panel the card no longer shows.
    if (superseded()) return;
    if (deepEqual(result.topology, this._topology)) return;
    // A re-render re-locks the switches the user unlocked, so only a change of
    // structure gets one. A breaker or priority that changed since the last
    // adoption -- the usual difference on a re-attach -- is adopted quietly,
    // which keeps the topology's relay and priority fallbacks current.
    const restructured = !sameTopologyStructure(result.topology, this._topology);
    this._adoptTopology(result);
    this._ctrl.init(this._topology, this._config, this.hass, this._configEntryId);
    // The access the user has to the panel's controls arrives with each topology.
    // The view draws again at once below; the By Panel side panel sits outside it,
    // so an open one takes the access here. A list view's side panel goes with its list.
    this._ctrl.refreshCircuitControlAccess(this._root, this._configEntryId, result.topology);
    if (restructured) {
      this._watchPanelStatus();
      this._populateCardContent();
    }
    this._ctrl.updateDOM(this._root);
  }

  // ── Subscriptions ──────────────────────────────────────────────────────

  /**
   * Subscribe to area changes, device renames, and entry reloads and renames, and watch the
   * panel status. Detaches first, so attaches never stack. Core refuses none of
   * these subscriptions to a logged-in user: the registry events are among those
   * it lets anyone subscribe to, and `config_entries/subscribe` takes no
   * permission. home-assistant-js-websocket 9.8.0 rejects one otherwise only
   * where the connection is closed for good, as after a reconnect whose
   * authentication failed, which reloads the frontend.
   */
  private _attachSubscriptions(initialIsReseed: boolean): void {
    this._detachSubscriptions();
    this._areaSub = subscribeAreaUpdates(
      this.hass,
      () => this._topology,
      () => {
        if (this._activeTab === "area" && this._discovered) this._populateCardContent();
      },
      this._errorStore
    );
    // A circuit is labelled by its device, and discovery wrote that label: a rename re-fetches.
    this._renameSub = subscribeDeviceRenames(
      this.hass,
      () => this._topology,
      () => {
        void this._topologyRefresh();
      }
    );
    // The card's title names the panel by its entry's title where the user did not rename the panel's device: a rename of
    // the entry re-fetches. One that has not loaded is its load's to answer, which re-fetches (`_onEntryReloaded`).
    this._reloadSub = subscribeEntryReloads(
      this.hass,
      entry => entry.entry_id === this._configEntryId,
      () => {
        void this._onEntryReloaded();
      },
      {
        initialIsReseed,
        onRetitled: (_entryId, load) => {
          if (load === "loaded") void this._topologyRefresh();
        },
      }
    );
    this._syncRatingSubscription();
    this._watchPanelStatus();
  }

  /**
   * The panel's entry reloaded. A monitoring status the integration refused
   * while the entry had not loaded (`MonitoringStatusCache.awaitingLoad`), as
   * one read while an options reload sets the entry up again, is read again
   * first, so a re-render the topology refresh makes draws it; then the
   * topology is fetched again (`_refreshTopology`).
   */
  private async _onEntryReloaded(): Promise<void> {
    const monitoring = this._ctrl.monitoringCache;
    if (monitoring.awaitingLoad) {
      await monitoring.fetch(this.hass, this._configEntryId);
      // A setConfig while it read left the card discovering another panel.
      if (this._discovered) this._ctrl.updateDOM(this._root);
    }
    await this._topologyRefresh();
  }

  /**
   * Subscribe to the panel's rating changes where the card is attached, holds
   * none, its topology names the panel's entry, and the user may hear the event
   * (`canHearRatingChanges`): Core refuses it to anyone else, whose card takes a
   * changed copy as it next reads the topology. Run as the card attaches, and on
   * every change of Home Assistant, so it subscribes once the frontend says the
   * user is an administrator, and drops the subscription once it says the user
   * is not one, as a reconnect can find.
   *
   * Core can still refuse it. An administrator taken out of the administrators
   * group stops being one to Core at once (`User.invalidate_cache`), while the
   * frontend fetches the user again only as the connection is re-established,
   * so until then it still says the user is one. A subscription asked for
   * meanwhile is refused as Unauthorized; the card then hears no rating event,
   * as for any user who is not an administrator.
   */
  private _syncRatingSubscription(): void {
    if (!canHearRatingChanges(this.hass)) {
      this._dropRatingSubscription();
      return;
    }
    const entryId = this._configEntryId;
    if (!this.isConnected || this._ratingSub || !entryId) return;
    this._ratingSub = subscribePackageRatingChanges(this.hass, entryId, () => {
      void this._onRatingChanged();
    }).catch((err: unknown): (() => void) => {
      console.warn("SPAN Panel: monitoring rating subscription failed", err);
      return () => {};
    });
  }

  /** Unsubscribe from the panel's rating changes, through the promise held, whenever it resolves. */
  private _dropRatingSubscription(): void {
    const rating = this._ratingSub;
    this._ratingSub = null;
    void rating?.then(unsubscribe => unsubscribe());
  }

  /**
   * A breaker rating changed on this panel: redraw from the integration's answer.
   * The monitoring status is fetched first, so the re-render the coalesced topology
   * refresh makes (a rating is part of the structure it compares) reads the new rating.
   * The card's circuit panel shows no Monitoring section, and its subtitle reads the
   * panel's ratings, which a copied package does not change, so it has nothing to redraw.
   */
  private async _onRatingChanged(): Promise<void> {
    if (!this.hass || !this._discovered) return;
    this._ctrl.monitoringCache.invalidate();
    await this._ctrl.monitoringCache.fetch(this.hass, this._configEntryId);
    await this._topologyRefresh();
  }

  /**
   * The only teardown path: unsubscribe through each held promise, whenever it
   * resolves, the wait for the panel's entry to load included.
   */
  private _detachSubscriptions(): void {
    const area = this._areaSub;
    const rename = this._renameSub;
    const reload = this._reloadSub;
    this._areaSub = null;
    this._renameSub = null;
    this._reloadSub = null;
    void area?.then(unsubscribe => unsubscribe());
    void rename?.then(unsubscribe => unsubscribe());
    void reload?.then(unsubscribe => unsubscribe());
    this._dropRatingSubscription();
    this._dropEntryLoadWait();
  }

  /** `watchPanelStatus` replaces the watch set wholesale and keeps `wasOffline`, so calling it again is safe. */
  private _watchPanelStatus(): void {
    const entityId = this._topology?.panel_entities?.panel_status;
    if (!entityId || !this.hass) return;
    this._errorStore.watchPanelStatus(entityId);
    this._errorStore.updateHass(this.hass);
  }

  private async _loadHistory(): Promise<void> {
    if (this._historyLoaded || !this._topology || !this.hass) return;
    this._historyLoaded = true;

    await this._ctrl.fetchAndBuildHorizonMaps();

    try {
      await this._ctrl.loadHistory();
      this._ctrl.updateDOM(this._root);
    } catch (err) {
      console.warn("SPAN Panel: history fetch failed, charts will populate live", err);
    }
  }

  // ── Imperative card content ────────────────────────────────────────────

  private _populateCardContent(): void {
    const container = this._root.querySelector("#card-content");
    if (!container || !this.hass || !this._topology || !this._positions) return;

    // Populate tab bar
    const tabsContainer = this._root.querySelector("#card-tabs");
    if (tabsContainer) {
      const tabDefs = [
        { id: "panel", label: t("tab.by_panel"), icon: "mdi:view-dashboard" },
        { id: "activity", label: t("tab.by_activity"), icon: "mdi:sort-descending" },
        { id: "area", label: t("tab.by_area"), icon: "mdi:home-group" },
      ];
      tabsContainer.innerHTML = buildTabBarHTML(tabDefs, this._activeTab, this._config.tab_style ?? "text");

      // Clean up previous tab bar events
      if (this._tabBarCleanup) {
        this._tabBarCleanup();
        this._tabBarCleanup = null;
      }
      // Bind new tab bar events
      this._tabBarCleanup = bindTabBarEvents(tabsContainer, tabId => {
        const validTabs = ["panel", "activity", "area"] as const;
        type ValidTab = (typeof validTabs)[number];
        if (validTabs.includes(tabId as ValidTab)) {
          this._activeTab = tabId as ValidTab;
          this._listCtrl.stop();
          this._populateCardContent();
        }
      });
    }

    if (this._activeTab === "panel") {
      const totalRows = positionRowCount(this._positions);
      const headerHTML = buildHeaderHTML(this._topology, this._config);
      const monitoringStatus = this._ctrl.monitoringCache.status;
      const monitoringSummaryHTML = buildMonitoringSummaryHTML(monitoringStatus);
      const gridHTML = buildGridHTML(this._topology, this._positions, this.hass, this._config, monitoringStatus);
      const subDevHTML = buildSubDevicesHTML(this._topology, this.hass, this._config, { showFavorites: this._ctrl.showFavorites });
      const metersHTML = buildMetersStripHTML(this._topology, this.hass, this._config);

      container.innerHTML = `
        ${headerHTML}
        ${monitoringSummaryHTML}
        ${subDevHTML ? `<div class="sub-devices">${subDevHTML}</div>` : ""}
        ${metersHTML}
        ${this._config.show_panel !== false ? `<div class="panel-grid" style="grid-template-rows: repeat(${totalRows}, auto);">${gridHTML}</div>` : ""}
      `;

      const slideEl = container.querySelector(".slide-confirm");
      if (slideEl) {
        const haCard = this._root.querySelector(".span-card");
        this._ctrl.bindSlideConfirm(slideEl, haCard);
        if (haCard) haCard.classList.add("switches-disabled");
      }

      const sidePanel = this._root.querySelector("span-side-panel") as SpanSidePanelElement | null;
      if (sidePanel) {
        sidePanel.hass = this.hass;
        sidePanel.errorStore = this._errorStore;
      }

      this._ctrl.recordSamples();
      this._ctrl.updateDOM(this._root);
      this._ctrl.setupResizeObserver(this._root, this._root.querySelector(".span-card"));
    } else if (this._activeTab === "activity") {
      container.innerHTML = "";
      const listHeaderHTML = buildHeaderHTML(this._topology, this._config);
      this._listCtrl.setColumns(loadListColumns());
      this._listCtrl.renderActivityView(container as HTMLElement, this.hass, this._topology, this._config, this._ctrl.monitoringCache.status, listHeaderHTML);
      this._ctrl.updateDOM(this._root);
    } else if (this._activeTab === "area") {
      container.innerHTML = "";
      const listHeaderHTML = buildHeaderHTML(this._topology, this._config);
      this._listCtrl.setColumns(loadListColumns());
      this._listCtrl.renderAreaView(container as HTMLElement, this.hass, this._topology, this._config, this._ctrl.monitoringCache.status, listHeaderHTML);
      this._ctrl.updateDOM(this._root);
    }
  }

  // ── Event handlers ─────────────────────────────────────────────────────

  private _onCardClick(ev: Event): void {
    if (this._activeTab !== "panel") return;
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    // Unit toggle
    const unitBtn = target.closest(".unit-btn") as HTMLElement | null;
    if (unitBtn) {
      this._onUnitToggle(unitBtn);
      return;
    }

    // Toggle pill
    const togglePill = target.closest(".toggle-pill");
    if (togglePill) {
      this._ctrl.onToggleClick(ev, this._root);
      return;
    }

    // Gear icon
    const gearBtn = target.closest(".gear-icon") as HTMLElement | null;
    if (gearBtn) {
      this._ctrl.onGearClick(ev, this._root);
      return;
    }
  }

  private async _onUnitToggle(btn: HTMLElement): Promise<void> {
    const unit = btn.dataset.unit;
    if (!unit || unit === (this._config.chart_metric ?? "power")) return;

    this._config = { ...this._config, chart_metric: unit };
    this._ctrl.setConfig(this._config);
    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config: this._config },
        bubbles: true,
        composed: true,
      })
    );

    this._ctrl.powerHistory.clear();
    this._historyLoaded = false;
    this._populateCardContent();
    await this._loadHistory();
    this._ctrl.updateDOM(this._root);
  }

  private async _onListUnitChanged(e: Event): Promise<void> {
    const unit = (e as CustomEvent<string>).detail;
    if (!unit || unit === (this._config.chart_metric ?? "power")) return;

    this._config = { ...this._config, chart_metric: unit };
    this._ctrl.setConfig(this._config);
    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config: this._config },
        bubbles: true,
        composed: true,
      })
    );

    this._ctrl.powerHistory.clear();
    this._historyLoaded = false;
    this._populateCardContent();
    await this._loadHistory();
    this._ctrl.updateDOM(this._root);
  }

  private _onGraphSettingsChanged(): void {
    this._ctrl.onGraphSettingsChanged(this._root);
  }

  private _onListColumnsChanged(e: Event): void {
    const n = (e as CustomEvent<number>).detail;
    if (typeof n !== "number" || (n !== 1 && n !== 2 && n !== 3)) return;
    // Re-render the active list view so the grid reflows. The setting
    // is already persisted by the side panel; loadListColumns() reads
    // the new value during _populateCardContent.
    if (this._activeTab === "activity" || this._activeTab === "area") {
      this._populateCardContent();
    }
  }

  private _onSidePanelClosed(): void {
    this._ctrl.monitoringCache.invalidate();
    this._ctrl.graphSettingsCache.invalidate();
  }

  // ── Preview render ─────────────────────────────────────────────────────

  private _renderPreview(): unknown {
    const cards = PREVIEW_CIRCUITS.map(
      c => html`
        <div style="background:var(--card-background-color,#1c1c1c);border:1px solid var(--divider-color,#333);border-radius:8px;padding:8px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
            <span style="font-size:0.7em;color:var(--primary-text-color);">${c.name}</span>
            <span style="font-size:0.7em;font-weight:600;color:var(--primary-text-color);"
              >${c.watts}<span style="font-size:0.8em;color:var(--secondary-text-color);">W</span></span
            >
          </div>
          <svg viewBox="0 0 120 32" style="width:100%;height:24px;" preserveAspectRatio="none">
            <path d="${c.path}" fill="none" stroke="var(--primary-color,#4dd9af)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </div>
      `
    );

    return html`
      <div class="span-card">
        <div style="padding: 16px;">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;">
            <span style="font-weight:600;font-size:1.1em;color:var(--primary-text-color);">SPAN Panel</span>
            <span style="font-size:0.75em;color:var(--secondary-text-color);">Live Power</span>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">${cards}</div>
          <div style="margin-top:8px;font-size:0.7em;color:var(--secondary-text-color);">${t("card.no_device")}</div>
        </div>
      </div>
    `;
  }
}
