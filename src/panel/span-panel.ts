import { LitElement, html, css, unsafeCSS } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { INTEGRATION_DOMAIN } from "../constants.js";
import { setLanguage, t } from "../i18n.js";
import { ErrorStore } from "../core/error-store.js";
import "../core/side-panel.js";
import "../core/error-banner.js";
import "../core/span-icon.js";
import "../core/span-switch.js";
import "./span-menu-button.js";
import { DashboardTab } from "./tab-dashboard.js";
import { MonitoringTab } from "./tab-monitoring.js";
import { AdoptedTab } from "./tab-adopted.js";
import { ListViewController, type FavoritesViewStateDetail } from "../core/list-view-controller.js";
import { DashboardController } from "../core/dashboard-controller.js";
import { buildTabBarHTML } from "../core/tab-bar-renderer.js";
import { subscribeAreaUpdates } from "../core/area-resolver.js";
import { DEVICE_REGISTRY_UPDATED, renamedDeviceId, topologyNamesDevice } from "../core/device-rename.js";
import { subscribeEntryReloads } from "../core/entry-reload.js";
import { discoverPanelDevices, sharedEntryTitles } from "../core/panel-devices.js";
import type { EntryTitlesSource } from "../core/panel-devices.js";
import { canHearRatingChanges, mergeCircuitIds, subscribePackageRatingChanges } from "../core/rating-events.js";
import { controlNoteHTML, favoritesPanelAccess, viewControlAccess } from "../core/control-access.js";
import { canEditMonitoring } from "../core/monitoring-access.js";
import { sameTopologyStructure } from "../core/topology-structure.js";
import { discoverTopology } from "../card/card-discovery.js";
import { AWAITING_LOAD, combinedEntryWait, entryWaitLine, entryWaitOf, isConnectionLost, isRefusedUntilEntryLoads, showEntryWait } from "../core/entry-load.js";
import type { EntryLoad, EntryWait } from "../core/entry-load.js";
import { RetryManager } from "../core/retry-manager.js";
import { buildHeaderHTML, buildPanelStatsHTML } from "../core/header-renderer.js";
import { updatePanelStatsBlock } from "../core/dom-updater.js";
import { buildSubDevicesHTML } from "../core/sub-device-renderer.js";
import { escapeHtml } from "../helpers/sanitize.js";
import { errorText } from "../helpers/error-text.js";
import { loadListColumns, saveListColumns } from "../helpers/list-columns.js";
import { attrSelectorValue } from "../helpers/selector.js";
import { CARD_STYLES } from "../card/card-styles.js";
import { FAVORITES_CHANGED_EVENT, FavoritesCache, hasAnyFavorites, panelHasFavorites } from "../core/favorites-store.js";
import { FavoritesController, type FavoritesPanelStatsInfo } from "../core/favorites-controller.js";
import {
  clearFavoritesViewState,
  defaultFavoritesViewState,
  loadFavoritesViewState,
  saveFavoritesViewState,
  type FavoritesViewState,
} from "./favorites-view-state.js";
import { buildFavoritesSummaryHTML } from "./favorites-summary.js";
import { batchCalls, coalesceRuns } from "./coalesce.js";
import type { FavoritesPanelInfo } from "../core/favorites-sections.js";
import type { CardConfig, FavoritesMap, FavoritesTopology, HomeAssistant, PanelDevice, PanelTopology } from "../types.js";

const FAVORITES_PANEL_ID = "favorites";

type TabName = "dashboard" | "activity" | "area" | "monitoring" | "adopted";

/**
 * Tabs that exist only on a real panel: "By Panel" needs a breaker grid, and
 * Adopted curates one panel's own published rows. The Favorites pseudo-panel
 * has neither, so landing on one there re-routes to Activity.
 */
function isPanelOnlyTab(tab: TabName): tab is "dashboard" | "adopted" {
  return tab === "dashboard" || tab === "adopted";
}

/** The tab, and the panel, a render of the tab content is for. */
interface TabView {
  readonly tab: TabName;
  readonly panelId: string | null;
}

/** A render of one panel's view: the tab, and the panel selected as it began. */
interface PanelView extends TabView {
  readonly panelId: string;
}

/**
 * What the dashboard listens to while the frontend shows it. The frontend
 * attaches the element once and discards it as it detaches it, building a new
 * one to show the panel again (`ha-panel-custom`), so this is set once.
 */
interface Attachment {
  readonly deviceRegistry: Promise<() => void>;
  readonly entryReloads: Promise<() => Promise<void>>;
  readonly onFavoritesChanged: () => void;
}

/** One contributing panel's block in the Favorites view's Monitoring stack: its name, and the body its tab draws its table in. */
interface FavoritesMonitoringBlock {
  readonly tab: MonitoringTab;
  readonly block: HTMLElement;
  readonly heading: HTMLElement;
  readonly body: HTMLElement;
}

/** The Favorites view's Monitoring tab: one block per contributing panel's config entry, in the order the view draws them. */
/** A contributing panel's table in the Favorites view's Monitoring tab: its config entry, its device and its heading. */
interface FavoritesMonitoringTable {
  entryId: string;
  panelId: string;
  heading: string;
}

interface FavoritesMonitoringStack {
  readonly wrapper: HTMLElement;
  readonly blocks: Map<string, FavoritesMonitoringBlock>;
}

@customElement("span-panel")
export class SpanPanelElement extends LitElement {
  @property({ attribute: false })
  hass!: HomeAssistant;

  @property({ type: Boolean, reflect: true })
  narrow = false;

  @state() private _panels: PanelDevice[] = [];
  @state() private _selectedPanelId: string | null = null;
  @state() private _activeTab: TabName = "dashboard";
  @state() private _discovered = false;
  /**
   * Whether the list of panels waits for the connection to Home Assistant,
   * which a lost connection kept it from (`isConnectionLost`), as across a
   * restart: the first list (`_discoverPanels`), or a refresh of it
   * (`_refreshPanels`). The frontend hands the dashboard a new Home Assistant
   * as the connection returns, and `updated` asks again then.
   */
  @state() private _awaitingConnection = false;
  @state() private _chartMetric: string | undefined;
  @state() private _listColumns: number = loadListColumns();
  @state() private _favorites: FavoritesMap = {};

  private _favoritesViewState: FavoritesViewState = defaultFavoritesViewState();
  /**
   * Per-contributing-panel stats snapshot for the active Favorites
   * render. Populated from ``FavoritesController.build`` and consumed
   * by ``_updateFavoritesPanelStats`` on each interval tick so every
   * per-panel stats block can read from the correct panel's entities.
   */
  private _favoritesPanelStats: FavoritesPanelStatsInfo[] = [];

  /** Where every view the dashboard draws says what fails in it; the banner shows it. */
  private readonly _errorStore = new ErrorStore();
  private _dashboardTab = new DashboardTab(this._errorStore);
  private _monitoringTab = new MonitoringTab(this._errorStore);
  private _adoptedTab = new AdoptedTab();
  private _listDashCtrl = new DashboardController(this._errorStore);
  private _listCtrl = new ListViewController(this._listDashCtrl);
  private _favCache = new FavoritesCache(this._errorStore);
  private _favCtrl = new FavoritesController();
  /**
   * The Favorites view's Monitoring tab as drawn, one block and tab per
   * contributing panel's config entry; null where that view is not shown. A
   * re-render of the same view draws each panel's table over itself, in place.
   */
  private _favoritesMonitoring: FavoritesMonitoringStack | null = null;
  private _watchedPanelId: string | null = null;
  private _discovering = false;
  /**
   * Monotonic token incremented on each ``_refreshFavorites`` call.
   * Concurrent invocations (rapid heart toggles → multiple
   * ``favorites-changed`` events) compare their token against the latest
   * after each await; superseded callbacks bail out without touching
   * state or scheduling another tab render.
   */
  private _refreshSeq = 0;
  /** Held as the promise it was handed and unsubscribed through it. */
  private _areaSub: Promise<() => void> | null = null;
  /** The topology the area tab last rendered; the area subscription reads it through a getter. */
  private _areaTopology: PanelTopology | null = null;
  /** What the dashboard listens to while it is attached; null until the frontend attaches it. */
  private _attachment: Attachment | null = null;
  /** Where each of the integration's config entries stands, by entry id, as the entry subscription last reported it. */
  private readonly _entryLoads = new Map<string, EntryLoad>();
  /**
   * The config entries the view waits for, as it drew in place of a panel what
   * the wait says (`_showPanelWait`). A change of where one stands draws the view
   * again (`_onEntryStatus`), and its load ends the wait (`_onEntryLoaded`).
   */
  private readonly _waitEntries = new Set<string>();
  /** One package ratings subscription per panel entry, each held as the promise it was handed. */
  private readonly _ratingSubs = new Map<string, Promise<() => void>>();
  /** Per panel, the rating refresh: a burst of events is one fetch in flight and at most one trailing, which sees the last change. */
  private readonly _ratingRefreshes = new Map<string, () => Promise<void>>();
  /** Per panel, the circuits the rating events since its last refresh named; null when one named none. */
  private readonly _ratingChangedIds = new Map<string, ReadonlySet<string> | null>();
  /**
   * The topology the current view rendered, by panel device id. An entry reload,
   * or a rename of a device the topology names, re-renders the view only when
   * its panel's topology changed structure since. The Monitoring tab records
   * one fetched before it; the Adopted tab records none, because a reload
   * refreshes its rows instead.
   */
  private readonly _renderedTopologies = new Map<string, PanelTopology>();
  /**
   * The view `#tab-content` was last rendered for. A re-render of the same
   * view's Monitoring tab, a panel's or the Favorites view's, draws over the
   * tables it shows, so the tab keeps focus, and what is typed and not yet
   * stored, across it.
   */
  private _renderedView: TabView | null = null;
  private readonly _panelsRefresh = coalesceRuns(() => this._refreshPanels());
  /** A re-seed reports every loaded panel in one loop; these collapse it to one request each. */
  private readonly _requestPanelsRefresh = batchCalls(() => {
    void this._panelsRefresh();
  });
  private readonly _requestTabRender = batchCalls(() => {
    void this._scheduleTabRender();
  });
  /** The shown panels a device rename named since the last check, which the next check answers. */
  private readonly _renamedPanelIds = new Set<string>();
  /** A burst of renames is one check in flight and at most one trailing, which sees the last rename. */
  private readonly _renameRefresh = coalesceRuns(async () => {
    // A view that re-rendered meanwhile drew its labels from a topology at least as new.
    const panelIds = [...this._renamedPanelIds].filter(panelId => this._renderedTopologies.has(panelId));
    this._renamedPanelIds.clear();
    // The panels' discoveries name each panel from the one list of entry titles.
    const entryTitles = sharedEntryTitles(this.hass);
    await Promise.all(panelIds.map(panelId => this._renderIfRestructured(panelId, undefined, entryTitles)));
  });
  /**
   * True when a tab re-render was requested while any sidebar (favorites
   * mode, real-panel gear mode, per-circuit, or sub-device) was open.
   * `_onSidePanelClosed` consumes the flag and fires the deferred render
   * so the main view catches up to the changes (un-favorited rows, new
   * column count, horizon edits) the user made inside the sidebar.
   */
  private _pendingTabRender = false;

  private static _shellStyles = css`
    :host {
      color: var(--primary-text-color);
    }
    .header {
      background-color: var(--app-header-background-color);
      color: var(--app-header-text-color, white);
      border-bottom: var(--app-header-border-bottom, none);
    }
    .toolbar {
      height: var(--header-height);
      display: flex;
      align-items: center;
      font-size: 20px;
      padding: 0 16px;
      font-weight: 400;
      box-sizing: border-box;
    }
    .main-title {
      margin: 0 0 0 24px;
      line-height: 20px;
      flex-grow: 1;
      display: flex;
      align-items: center;
      gap: 16px;
      min-width: 0;
    }
    .panel-selector select {
      color: inherit;
      font-size: inherit;
      font-weight: inherit;
      cursor: pointer;
      padding: 4px 8px;
      border: 1px solid rgba(255, 255, 255, 0.3);
      border-radius: 6px;
      background-color: rgba(255, 255, 255, 0.1);
    }
    .panel-selector select option {
      background: var(--card-background-color, #333);
      color: var(--primary-text-color);
    }
    .panel-tabs {
      display: flex;
      gap: 0;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .panel-tabs::-webkit-scrollbar {
      display: none;
    }
    .panel-tab {
      padding: 8px 20px;
      cursor: pointer;
      font-size: 0.9em;
      font-weight: 500;
      color: var(--app-header-text-color, white);
      opacity: 0.7;
      border-bottom: 2px solid transparent;
      background: none;
      border-top: none;
      border-left: none;
      border-right: none;
    }
    .panel-tab.active {
      opacity: 1;
      border-bottom-color: var(--app-header-text-color, white);
    }
    .view {
      padding: 16px;
    }
    .view-content {
      width: 100%;
    }
    .tab-content {
      min-height: 400px;
    }
    .shared-tab-bar {
      display: flex;
      gap: 0;
    }
    .shared-tab {
      padding: 8px 20px;
      cursor: pointer;
      font-size: 0.9em;
      font-weight: 500;
      color: var(--app-header-text-color, white);
      opacity: 0.7;
      border-bottom: 2px solid transparent;
      background: none;
      border-top: none;
      border-left: none;
      border-right: none;
    }
    .shared-tab.active {
      opacity: 1;
      border-bottom-color: var(--app-header-text-color, white);
    }
  `;

  /**
   * CARD_STYLES carries the ~700-line stylesheet shared with the
   * Lovelace card (list rows, breaker-grid slots, toggle pill, side
   * panel, etc.). Emit it once via Lit's static styles (scoped to the
   * shadow root) instead of re-injecting it per tab render.
   */
  static override styles = [SpanPanelElement._shellStyles, unsafeCSS(CARD_STYLES)];

  /**
   * Centralised accessor for the shadow root. LitElement guarantees it
   * for any connected component; if it's missing we've hit SSR or a
   * teardown race, both of which should fail loudly rather than be
   * silently bypassed with sprinkled ``!`` assertions.
   */
  private get _root(): ShadowRoot {
    const root = this.shadowRoot;
    if (!root) throw new Error("span-panel: shadow root is not available");
    return root;
  }

  connectedCallback(): void {
    super.connectedCallback();
    const onFavoritesChanged = (): void => {
      this._refreshFavorites();
    };
    document.addEventListener(FAVORITES_CHANGED_EVENT, onFavoritesChanged);
    this._attachment = { deviceRegistry: this._subscribeDeviceRegistry(), entryReloads: this._subscribeEntryReloads(), onFavoritesChanged };
  }

  /**
   * The frontend detaches the dashboard, and discards it (`ha-panel-custom`):
   * every view stops, and everything it listens to is let go. Work in flight
   * lands on a detached element, and a render that does stops its views again
   * (`_tabRenderScheduler`).
   */
  disconnectedCallback(): void {
    const attachment = this._attachment;
    if (!attachment) throw new Error("span-panel: detached before it was attached");
    this._stopViews();
    this._unsubscribeAreaTab();
    document.removeEventListener(FAVORITES_CHANGED_EVENT, attachment.onFavoritesChanged);
    void attachment.deviceRegistry.then(unsubscribe => unsubscribe());
    void attachment.entryReloads.then(unsubscribe => unsubscribe());
    this._unsubscribeRatingChanges();
    if (this._persistFavoritesViewStateTimer) {
      // A change of the Favorites view's state the user made a moment ago is saved now, for the dashboard shown next to open with.
      clearTimeout(this._persistFavoritesViewStateTimer);
      this._persistFavoritesViewStateTimer = null;
      saveFavoritesViewState(this._favoritesViewState);
    }
    this._errorStore.dispose();
    super.disconnectedCallback();
  }

  updated(changedProps: Map<string, unknown>): void {
    if (changedProps.has("hass")) {
      const oldHass = changedProps.get("hass") as HomeAssistant | undefined;
      this._dashboardTab.hass = this.hass;
      this._listDashCtrl.hass = this.hass;
      this._errorStore.updateHass(this.hass);

      // The list is asked for with the first Home Assistant, and again with each the frontend hands over after a lost connection kept it from the dashboard.
      if (!this._discovered) {
        if (!oldHass || this._awaitingConnection) this._discoverPanels();
      } else if (!this._root.getElementById("tab-content")) {
        // Re-render only if the tab-content container was lost
        this._scheduleTabRender();
      } else if (canEditMonitoring(oldHass) !== canEditMonitoring(this.hass)) {
        this._monitoringAccessChanged();
      }
      if (this._discovered && this._awaitingConnection) void this._panelsRefresh();
    }

    if (changedProps.has("_panels") || changedProps.has("hass")) this._syncRatingSubscriptions();

    // Render tab content when discovery completes or active tab/panel/metric changes
    if (
      this._discovered &&
      (changedProps.has("_discovered") ||
        changedProps.has("_activeTab") ||
        changedProps.has("_selectedPanelId") ||
        changedProps.has("_chartMetric") ||
        changedProps.has("_listColumns"))
    ) {
      // Defensive normalization: the Favorites pseudo-panel has no
      // "By Panel" or Adopted tab. ``_onPanelChange`` and
      // ``_discoverPanels`` redirect when they switch into Favorites, but
      // an external navigate-tab event or a stale state could still land
      // here — coerce to the Activity tab and let the resulting state
      // change schedule the single render.
      if (this._isFavoritesView && isPanelOnlyTab(this._activeTab)) {
        this._activeTab = "activity";
        return;
      }
      this._scheduleTabRender();
    }

    if (changedProps.has("_selectedPanelId")) {
      if (this._selectedPanelId === FAVORITES_PANEL_ID || !this._selectedPanelId) {
        // Favorites pseudo-panel has no panel_status — clear the watch
        this._errorStore.clearPanelStatusWatch();
        this._watchedPanelId = null;
      } else {
        // The previous panel's watch goes, though the new one cannot be had until its entry loads.
        this._errorStore.clearPanelStatusWatch();
        void this._updatePanelStatusWatch(this._selectedPanelId);
        // Leaving Favorites for a real panel — clear stale per-panel metadata
        // so an accidental gear click before the new per-panel render finishes
        // cannot open a favorites-mode sidebar with stale data.
        this._listDashCtrl.setFavoritesPerPanelInfo(null);
      }
    }

    // Keep the <select> visually synced with ``_selectedPanelId``.
    // When the options list is rebuilt (e.g. Favorites entry prepended),
    // the browser's ``select.value`` can stick to the previous value or
    // silently slide to the first option, which is wrong when Favorites
    // is prepended or removed. Force the property every update.
    if (this._discovered && (changedProps.has("_panels") || changedProps.has("_selectedPanelId"))) {
      const selectEl = this.shadowRoot?.getElementById("panel-select") as HTMLSelectElement | null;
      if (selectEl && this._selectedPanelId !== null && selectEl.value !== this._selectedPanelId) {
        selectEl.value = this._selectedPanelId;
      }
    }

    // Live-update collapsed rows when hass changes on list view tabs
    if (changedProps.has("hass") && this._discovered && (this._activeTab === "activity" || this._activeTab === "area")) {
      const tabContent = this._root.getElementById("tab-content");
      const topo = this._listDashCtrl.topology;
      if (tabContent && topo) {
        this._listCtrl.updateCollapsedRows(tabContent, this.hass, topo, this._buildDashboardConfig());
        const sidePanel = tabContent.querySelector("span-side-panel") as { hass: HomeAssistant; errorStore: ErrorStore } | null;
        if (sidePanel) {
          sidePanel.hass = this.hass;
          sidePanel.errorStore = this._errorStore;
        }
      }
    }
  }

  /**
   * Draw again what shows monitoring once whether the user may change it
   * changes (`canEditMonitoring`), as where the frontend says who the user is
   * only after the dashboard is drawn: the Monitoring tab, which draws its
   * settings over in place, and a side panel open on any tab, which, given the
   * new Home Assistant, draws its Monitoring section again.
   */
  private _monitoringAccessChanged(): void {
    if (this._activeTab === "monitoring") this._scheduleTabRender();
    const sidePanel = this._root.getElementById("tab-content")?.querySelector("span-side-panel") as { hass: HomeAssistant | null } | null | undefined;
    if (sidePanel) sidePanel.hass = this.hass;
  }

  setConfig(_config: CardConfig): void {
    // Config is set by HA but the dashboard tab builds its own config
  }

  /**
   * Draw the dashboard. Lit draws it first once the frontend has attached it,
   * and the frontend hands it Home Assistant before that (`ha-panel-custom`).
   */
  protected render(): unknown {
    setLanguage(this.hass.language);

    if (!this._discovered) {
      // A lost connection is waited out as the card waits for its panel: with the card's line.
      const status = this._awaitingConnection ? entryWaitLine("waiting").text : t("card.connecting");
      return html`
        <div class="header">
          <div class="toolbar">
            <span-menu-button .narrow=${this.narrow}></span-menu-button>
            <div class="main-title">Span Panel</div>
          </div>
        </div>
        <div class="view">
          <span-error-banner .store=${this._errorStore}></span-error-banner>
          <div class="view-content" role="status" style="padding: 24px; color: var(--secondary-text-color);">${status}</div>
        </div>
      `;
    }

    return html`
      <div class="header">
        <div class="toolbar">
          <span-menu-button .narrow=${this.narrow}></span-menu-button>
          <div class="main-title">
            <span class="panel-selector">
              <select id="panel-select" @change=${this._onPanelChange}>
                ${this._panels.map(p => html` <option value=${p.id} ?selected=${p.id === this._selectedPanelId}>${p.label}</option> `)}
              </select>
            </span>
            <div class="panel-tabs" @click=${this._onTabClick}>${unsafeHTML(buildTabBarHTML(this._buildTabList(), this._activeTab, "text"))}</div>
          </div>
        </div>
      </div>

      <div class="view">
        <span-error-banner .store=${this._errorStore}></span-error-banner>
        <div class="view-content">
          <div
            class="tab-content"
            id="tab-content"
            @click=${this._onTabContentClick}
            @unit-changed=${this._onUnitChanged}
            @side-panel-closed=${this._onSidePanelClosed}
            @graph-settings-changed=${this._onGraphSettingsChanged}
            @list-columns-changed=${this._onListColumnsChanged}
            @navigate-tab=${this._onNavigateTab}
            @favorites-view-state-changed=${this._onFavoritesViewStateChangedEvent}
          ></div>
        </div>
      </div>
    `;
  }

  // ── Event handlers ──────────────────────────────────────────────────

  private _onPanelChange(e: Event): void {
    const select = e.target as HTMLSelectElement;
    this._selectedPanelId = select.value;
    localStorage.setItem("span_panel_selected", select.value);
    // The Favorites pseudo-panel has no "By Panel" or Adopted tab, so
    // re-route away when the user lands on favorites with one active.
    if (this._isFavoritesView && isPanelOnlyTab(this._activeTab)) {
      this._activeTab = "activity";
    }
    this._unsubscribeAreaTab();
    this._areaTopology = null;
    // Reactive updated() handles the re-render via _selectedPanelId
    // (and possibly _activeTab) changes.
  }

  private get _isFavoritesView(): boolean {
    return this._selectedPanelId === FAVORITES_PANEL_ID;
  }

  private _onTabClick(e: Event): void {
    const target = e.target as HTMLElement;
    const btn = target.closest<HTMLElement>(".shared-tab");
    if (!btn) return;
    const tab = btn.dataset.tab as TabName | undefined;
    if (!tab || tab === this._activeTab) return;
    this._activeTab = tab;
    if (this._isFavoritesView && !isPanelOnlyTab(tab)) {
      this._favoritesViewState.activeTab = tab;
      saveFavoritesViewState(this._favoritesViewState);
    }
    // No explicit _scheduleTabRender — Lit's updated() sees
    // _activeTab change and schedules the render. Calling here too
    // would kick off two concurrent renders and produce flashing.
  }

  private _onTabContentClick(e: Event): void {
    const target = e.target as HTMLElement;

    // Unit toggle
    const btn = target.closest<HTMLElement>(".unit-btn");
    if (btn) {
      const metric = btn.dataset.unit;
      if (!metric || metric === this._chartMetric) return;
      this._chartMetric = metric;
      localStorage.setItem("span_panel_metric", metric);
      // Reactive updated() handles the re-render; see _onTabClick.
      return;
    }

    // Gear/toggle clicks handled by DashboardController
    // (DashboardTab registers its own click listeners on the container)
  }

  private _onSidePanelClosed(): void {
    if (this._activeTab === "dashboard") {
      const ctrl = this._dashboardTab["_ctrl"];
      ctrl.monitoringCache.invalidate();
      ctrl.graphSettingsCache.invalidate();
    }
    // The Favorites view uses the multi-entry cache for monitoring; if
    // the side panel adjusted any settings, freshen those too.
    this._listDashCtrl.monitoringMultiCache.invalidate();
    // Replay any tab render that was deferred while the sidebar was open
    // (heart toggle or list-columns change inside a favorites-mode sidebar).
    if (this._pendingTabRender) {
      this._pendingTabRender = false;
      this._scheduleTabRender();
    }
  }

  private _onUnitChanged(e: Event): void {
    const unit = (e as CustomEvent<string>).detail;
    if (!unit || unit === this._chartMetric) return;
    this._chartMetric = unit;
    localStorage.setItem("span_panel_metric", unit);
    // Reactive updated() handles the re-render.
  }

  private _onListColumnsChanged(e: Event): void {
    const n = (e as CustomEvent<number>).detail;
    if (typeof n !== "number" || (n !== 1 && n !== 2 && n !== 3) || n === this._listColumns) return;
    this._listColumns = n;
    saveListColumns(n);
    // Reactive updated() handles the re-render.
  }

  private _onGraphSettingsChanged(): void {
    if (this._activeTab === "dashboard") {
      const container = this._root.getElementById("tab-content");
      if (container) {
        const ctrl = this._dashboardTab["_ctrl"];
        ctrl.onGraphSettingsChanged(container);
      }
    }
  }

  private _onNavigateTab(e: Event): void {
    const tab = (e as CustomEvent<string>).detail;
    if (!tab) return;
    this._activeTab = tab as TabName;
    // Reactive updated() handles the re-render.
  }

  private _persistFavoritesViewStateTimer: ReturnType<typeof setTimeout> | null = null;

  private _onFavoritesViewStateChangedEvent(ev: Event): void {
    if (!this._isFavoritesView) return;
    const detail = (ev as CustomEvent<FavoritesViewStateDetail>).detail;
    if (!detail) return;
    const viewState = this._favoritesViewState;
    viewState.activeTab = detail.view;
    // Prune expansion ids to those still present in the merged topology,
    // but only if we actually have a topology to prune against. An empty
    // ``circuits`` map here usually means the Favorites tab is still
    // re-rendering after a search keystroke; pruning against {} would
    // drop every expansion and the user would lose their open rows.
    const topology = this._listDashCtrl.topology;
    const circuits = topology?.circuits;
    if (circuits && Object.keys(circuits).length > 0) {
      viewState.expanded[detail.view] = detail.expanded.filter(id => id in circuits);
    } else {
      viewState.expanded[detail.view] = detail.expanded;
    }
    viewState.searchQuery = detail.searchQuery;

    // Search-box updates fire on every keystroke; expansion and tab
    // switches are discrete. Debounce localStorage writes so typing a
    // long query doesn't thrash storage.
    if (this._persistFavoritesViewStateTimer) {
      clearTimeout(this._persistFavoritesViewStateTimer);
    }
    this._persistFavoritesViewStateTimer = setTimeout(() => {
      this._persistFavoritesViewStateTimer = null;
      saveFavoritesViewState(viewState);
    }, 250);
  }

  // ── Internal helpers ────────────────────────────────────────────────

  /**
   * Subscribe to the device registry's changes, as the dashboard is attached.
   * The frontend hands the dashboard Home Assistant before it attaches it
   * (`ha-panel-custom`). Core lets any user subscribe to the event, so the
   * subscription fails only where the connection is closed for good, which
   * reloads the frontend.
   */
  private _subscribeDeviceRegistry(): Promise<() => void> {
    return this.hass.connection.subscribeEvents<unknown>(event => this._onDeviceRegistryUpdated(event), DEVICE_REGISTRY_UPDATED);
  }

  /**
   * A device changed. The panel list may have; and where the change is a rename
   * of a device the view shows by name -- a circuit's, a battery's or a
   * charger's, or the panel's -- the view's labels have, which no reload of
   * the panel's entry follows. Each panel that shows the device is checked for
   * a change of structure, which a label is part of.
   */
  private _onDeviceRegistryUpdated(event: unknown): void {
    this._requestPanelsRefresh();
    const deviceId = renamedDeviceId(event);
    if (!deviceId) return;
    for (const [panelId, topology] of this._renderedTopologies) {
      if (topologyNamesDevice(topology, deviceId)) this._renamedPanelIds.add(panelId);
    }
    if (this._renamedPanelIds.size > 0) void this._renameRefresh();
  }

  /**
   * Subscribe to config-entry reloads of every SPAN panel, and to where each
   * entry stands (`_onEntryStatus`), as the dashboard is attached; entries a
   * later `_refreshPanels` adds are accepted too. The subscription starts
   * before the first list of panels, so its first batch only seeds. The
   * frontend hands the dashboard Home Assistant before it attaches it
   * (`ha-panel-custom`). Core refuses `config_entries/subscribe` to no
   * logged-in user, so the subscription fails only where the connection is
   * closed for good, as after a reconnect whose authentication failed, which
   * reloads the frontend.
   */
  private _subscribeEntryReloads(): Promise<() => Promise<void>> {
    return subscribeEntryReloads(
      this.hass,
      entry => entry.domain === INTEGRATION_DOMAIN,
      entryId => this._onEntryLoaded(entryId),
      {
        initialIsReseed: false,
        onStatus: (entryId, load) => this._onEntryStatus(entryId, load),
        onRetitled: (entryId, load) => {
          void this._onEntryRetitled(entryId, load);
        },
      }
    );
  }

  /**
   * Config entry `entryId` was renamed, and stands at `load`. The dashboard
   * names each panel by its entry's title where the user did not rename the
   * panel's device (`panelLabel`): the panel list is listed again first, as the
   * Favorites view names its panels from it, and then each shown panel of the
   * entry is checked for a change of structure, which its label is part of.
   * Core's update reloads nothing itself, but this integration reloads the
   * entry on a rename by the user. An entry that has not loaded is its load's
   * to answer (`_onEntryLoaded`), and a check that meets the entry unloading is
   * refused until it loads, which the load answers too (`_renderIfRestructured`).
   */
  private async _onEntryRetitled(entryId: string, load: EntryLoad): Promise<void> {
    try {
      await this._panelsRefresh();
    } finally {
      if (load === "loaded") {
        for (const panel of this._panels) {
          if (panel.config_entry_id === entryId) this._renamedPanelIds.add(panel.id);
        }
        if (this._renamedPanelIds.size > 0) await this._renameRefresh();
      }
    }
  }

  /**
   * Where config entry `entryId` stands changed, or the entry was removed
   * (null). A view that waits for the entry asks again, and so says what the
   * wait now says, or, for an entry removed, the error its panel's request now
   * answers. A load is `_onEntryLoaded`'s to answer.
   */
  private _onEntryStatus(entryId: string, load: EntryLoad | null): void {
    if (load === null) this._entryLoads.delete(entryId);
    else this._entryLoads.set(entryId, load);
    if (load !== "loaded" && this._waitEntries.has(entryId)) this._requestTabRender();
  }

  /**
   * What the view says, in `container`, in place of panels `panelIds`, whose
   * entries it waits for: that it waits while any of them can still load, else
   * why none will, from where each entry stands (`entryWaitOf`,
   * `combinedEntryWait`). A change of where one stands draws the view again
   * (`_onEntryStatus`).
   */
  private _showPanelWait(container: HTMLElement, panelIds: readonly [string, ...string[]]): void {
    const [first, ...rest] = panelIds;
    showEntryWait(container, combinedEntryWait([this._waitFor(first), ...rest.map(panelId => this._waitFor(panelId))]));
  }

  /**
   * What panel `view.panelId`'s view says in `container` while it waits for the
   * panel's entry (`_showPanelWait`), where its render is still the view shown
   * (`_isShown`). A render waits on its requests, and meanwhile the user may
   * choose another tab or panel, or the list lose the panel with its entry and
   * select another or none (`_refreshPanels`). Each change has the view now
   * shown drawn after this render, so this one draws no wait.
   */
  private _showViewWait(container: HTMLElement, view: PanelView): void {
    if (this._isShown(view)) this._showPanelWait(container, [view.panelId]);
  }

  /**
   * Whether `view`, which a render began for, is still the one the dashboard
   * shows: its tab is the active one and its panel the one selected. The panel
   * selected is always one the dashboard lists: each change of the list selects
   * another where it lost that one (`_refreshPanels`).
   */
  private _isShown(view: TabView): boolean {
    return view.tab === this._activeTab && view.panelId === this._selectedPanelId;
  }

  /**
   * What a wait for panel `panelId`'s entry says, from where the entry stands,
   * the entry noted as one the view waits for. The panel is one the dashboard
   * lists, each with the config entry that owns it (`isPanelDevice`): a panel's
   * view waits only while it is shown (`_showViewWait`), for the panel
   * selected, and the Favorites view waits only for the panels still listed.
   */
  private _waitFor(panelId: string): EntryWait {
    const entryId = this._panels.find(p => p.id === panelId)?.config_entry_id;
    if (entryId === undefined) throw new Error(`span-panel: a view waits for panel ${panelId}, which the dashboard does not list`);
    this._waitEntries.add(entryId);
    return entryWaitOf(this._entryLoads.get(entryId));
  }

  /**
   * Keep one package ratings subscription per panel entry, adding those a refreshed
   * panel list brought in and dropping those it lost, for a user who may hear the
   * event (`canHearRatingChanges`): Core refuses it to anyone else, whose views take
   * a changed copy as they next read the topology. Run again on every change of Home
   * Assistant, it subscribes once the frontend says the user is an administrator, and
   * drops every subscription once it says the user is not one.
   *
   * Core can still refuse one. An administrator taken out of the administrators
   * group stops being one to Core at once (`User.invalidate_cache`), while the
   * frontend fetches the user again only as the connection is re-established, so
   * until then it still says the user is one. A subscription asked for meanwhile,
   * as for a panel the list gains, is refused as Unauthorized; the dashboard then
   * hears no rating event of that panel, as for any user who is not an administrator.
   */
  private _syncRatingSubscriptions(): void {
    const hass = this.hass;
    // A panel-list refresh that lands after a detach must not subscribe: nothing would remove it.
    if (!this.isConnected) return;
    // A user no longer an administrator, as a reconnect can find, hears nothing: Core would refuse it again.
    if (!canHearRatingChanges(hass)) {
      this._unsubscribeRatingChanges();
      return;
    }
    const wanted = new Set<string>();
    for (const panel of this._panels) {
      if (panel.id !== FAVORITES_PANEL_ID && panel.config_entry_id) wanted.add(panel.config_entry_id);
    }
    for (const [entryId, sub] of this._ratingSubs) {
      if (wanted.has(entryId)) continue;
      this._ratingSubs.delete(entryId);
      void sub.then(unsubscribe => unsubscribe());
    }
    for (const entryId of wanted) {
      if (this._ratingSubs.has(entryId)) continue;
      this._ratingSubs.set(
        entryId,
        subscribePackageRatingChanges(hass, entryId, circuitIds => this._onRatingChanged(entryId, circuitIds)).catch((err: unknown): (() => void) => {
          console.warn("SPAN Panel: monitoring rating subscription failed", err);
          return () => {};
        })
      );
    }
  }

  private _unsubscribeRatingChanges(): void {
    const subs = [...this._ratingSubs.values()];
    this._ratingSubs.clear();
    for (const sub of subs) void sub.then(unsubscribe => unsubscribe());
  }

  /**
   * A breaker rating changed on `entryId`. Whatever view shows that panel redraws
   * from the integration's answer: the monitoring caches are dropped, the topology
   * is re-fetched through the same check an entry reload uses (a rating is part of
   * the structure it compares, so a changed one re-renders the view), and an open
   * circuit panel has its rating-bearing parts rebuilt in place where the events
   * since the last refresh name a circuit it draws. A re-render waits for an open
   * side panel to close, as any deferred render does.
   */
  private _onRatingChanged(entryId: string, circuitIds: ReadonlySet<string> | null): void {
    const panel = this._panels.find(p => p.id !== FAVORITES_PANEL_ID && p.config_entry_id === entryId);
    if (!panel) return;
    this._dashboardTab.invalidateMonitoring();
    this._listDashCtrl.monitoringCache.invalidate();
    this._listDashCtrl.monitoringMultiCache.invalidate();
    const shown = this._isFavoritesView ? this._renderedTopologies.has(panel.id) : panel.id === this._selectedPanelId;
    // The Adopted tab renders rows of its own, and an open editor keeps what the user typed.
    if (!shown || (!this._isFavoritesView && this._activeTab === "adopted")) return;
    const pending = this._ratingChangedIds.has(panel.id) ? (this._ratingChangedIds.get(panel.id) ?? null) : new Set<string>();
    this._ratingChangedIds.set(panel.id, mergeCircuitIds(pending, circuitIds));
    let refresh = this._ratingRefreshes.get(panel.id);
    if (!refresh) {
      const panelId = panel.id;
      // A run answers the events before it started; one arriving during it is the follow-up's.
      refresh = coalesceRuns(() => {
        const named = this._takeRatingChangedIds(panelId);
        return this._renderIfRestructured(panelId, topology => this._refreshOpenSidePanel(entryId, topology, named));
      });
      this._ratingRefreshes.set(panelId, refresh);
    }
    void refresh();
  }

  /** The circuits the rating events for `panelId` named since its last refresh, which this refresh now answers. */
  private _takeRatingChangedIds(panelId: string): ReadonlySet<string> | null {
    const named = this._ratingChangedIds.has(panelId) ? (this._ratingChangedIds.get(panelId) ?? null) : null;
    this._ratingChangedIds.delete(panelId);
    return named;
  }

  /**
   * Give a circuit side panel open on panel `panelId` the access the user now has
   * to that panel's controls, as `topology`, fetched again, says it
   * (`refreshCircuitControlAccess`).
   */
  private _refreshOpenSidePanelAccess(panelId: string, topology: PanelTopology): void {
    const container = this._root.getElementById("tab-content");
    const entryId = this._panels.find(p => p.id === panelId)?.config_entry_id;
    if (!container || !entryId) return;
    if (this._activeTab === "dashboard" && !this._isFavoritesView) this._dashboardTab.refreshSidePanelControlAccess(entryId, topology);
    else this._listDashCtrl.refreshCircuitControlAccess(container, entryId, topology);
  }

  private async _refreshOpenSidePanel(entryId: string, topology: PanelTopology, circuitIds: ReadonlySet<string> | null): Promise<void> {
    const container = this._root.getElementById("tab-content");
    if (!container) return;
    if (this._activeTab === "dashboard" && !this._isFavoritesView) {
      await this._dashboardTab.refreshSidePanel(entryId, topology, circuitIds);
    } else {
      await this._listDashCtrl.refreshCircuitSidePanel(container, entryId, topology, circuitIds);
    }
  }

  /**
   * A panel's entry finished loading, so its controls may have changed. A panel
   * the view shows -- the selected one, or any in the favorites view -- is
   * checked for a change of structure; any other panel may have been added or
   * renamed. A view that waited for the entry, or drew without the monitoring
   * status the entry refused until it loaded (`_monitoringAwaitsLoad`), or
   * rendered no topology for the panel, is drawn again; the Adopted tab reads
   * its rows again, which ends a wait of its own (`AdoptedTab.refresh`); a
   * circuit panel left open on the panel, which the view does not draw over
   * while it is open, takes its monitoring again, as one opened while the entry
   * had not loaded read none (`_refreshOpenSidePanel`); and the selected
   * panel's status is watched where the watch found no topology
   * (`_updatePanelStatusWatch`).
   */
  private _onEntryLoaded(entryId: string): void {
    // The entry's load ends the view's wait for it: the view is drawn again below, or the Adopted tab reads its rows again.
    const waited = this._waitEntries.delete(entryId) || this._monitoringAwaitsLoad(entryId);
    const panel = this._panels.find(p => p.id !== FAVORITES_PANEL_ID && p.config_entry_id === entryId);
    if (!this._isFavoritesView && (!panel || panel.id !== this._selectedPanelId)) {
      this._requestPanelsRefresh();
      return;
    }
    if (!panel) {
      this._requestTabRender();
      return;
    }
    // Asks nothing where the panel's status is watched already.
    if (!this._isFavoritesView) void this._updatePanelStatusWatch(panel.id);
    if (this._isFavoritesView && !this._renderedTopologies.has(panel.id) && !panelHasFavorites(this._favorites, panel.id)) {
      // Not shown here. A panel with favorites and no baseline is one whose fetch
      // failed, or whose entry had not loaded, when the view was built; it may
      // be had now, so it rebuilds.
      return;
    }
    if (!this._isFavoritesView && this._activeTab === "adopted") {
      // The rows it renders are its own, not the topology's; an open editor
      // keeps what the user typed.
      void this._adoptedTab.refresh();
      return;
    }
    if (waited) {
      this._requestTabRender();
      return;
    }
    void this._renderIfRestructured(panel.id, topology => this._refreshOpenSidePanel(entryId, topology, null));
  }

  /**
   * Whether the view drew without the monitoring status of config entry
   * `entryId`, which the integration refused while the entry had not loaded
   * (`isRefusedUntilEntryLoads`), and says nothing of the wait: the Monitoring
   * tab, a panel's or a block of the Favorites view's, where a redraw of its own
   * after a save read it (`MonitoringTab.awaitsLoadOf`); or the Favorites view's
   * list, which draws every panel's favorites with the statuses it could read.
   */
  private _monitoringAwaitsLoad(entryId: string): boolean {
    if (this._activeTab === "monitoring") {
      const tab = this._isFavoritesView ? this._favoritesMonitoring?.blocks.get(entryId)?.tab : this._monitoringTab;
      return tab?.awaitsLoadOf(entryId) === true;
    }
    return this._isFavoritesView && this._listDashCtrl.monitoringMultiCache.awaitingLoad(entryId);
  }

  /**
   * Re-render the view only when the panel's topology changed structure since
   * the view rendered it. Most reloads, every re-seed after a reconnect, as
   * across a Home Assistant restart, among them, change nothing, and a re-render reloads
   * history and re-locks the switches. A breaker or priority change is not
   * structure. A view that rendered no topology for the panel re-renders; a
   * failed fetch keeps the view and is only logged. A fetch refused until the
   * panel's entry loads, as one that meets the entry unloading for a reload is,
   * keeps the view too, and logs nothing: the load checks the panel again
   * (`_onEntryLoaded`). `entryTitles` is the entry titles' source the checks of
   * one refresh share (`discoverTopology`).
   */
  private async _renderIfRestructured(
    panelId: string,
    onTopology?: (topology: PanelTopology) => Promise<void>,
    entryTitles?: EntryTitlesSource
  ): Promise<void> {
    const rendered = this._renderedTopologies.get(panelId);
    if (!rendered) {
      this._requestTabRender();
      return;
    }
    let topology: PanelTopology;
    try {
      ({ topology } = await discoverTopology(this.hass, panelId, null, entryTitles));
    } catch (err) {
      if (!isRefusedUntilEntryLoads(err)) console.warn("SPAN Panel: topology refresh failed; keeping the current view:", errorText(err));
      return;
    }
    // The view re-rendered meanwhile, from a topology at least as new.
    if (this._renderedTopologies.get(panelId) !== rendered) return;
    // A change of access is a change of structure, but the view waits for an
    // open side panel to close, so that panel takes the access now.
    this._refreshOpenSidePanelAccess(panelId, topology);
    if (onTopology) {
      await onTopology(topology);
      if (this._renderedTopologies.get(panelId) !== rendered) return;
    }
    if (sameTopologyStructure(topology, rendered)) return;
    this._requestTabRender();
  }

  /**
   * Panel `panelId`'s topology in one attempt, for a view that renders none:
   * null where it cannot be had, and `AWAITING_LOAD` where it is not available
   * until the panel's entry loads (`isRefusedUntilEntryLoads`), for the view to
   * say what the wait says.
   */
  private async _fetchBaselineTopology(panelId: string): Promise<PanelTopology | null | typeof AWAITING_LOAD> {
    try {
      return (await discoverTopology(this.hass, panelId, null)).topology;
    } catch (err) {
      if (isRefusedUntilEntryLoads(err)) return AWAITING_LOAD;
      console.warn("SPAN Panel: no topology baseline for this view:", errorText(err));
      return null;
    }
  }

  /**
   * Remember the topology panel `view.panelId`'s view rendered, where it
   * rendered one, and where its render is still the view shown (`_isShown`):
   * the render of the view now shown records its own.
   */
  private _recordRenderedTopology(view: PanelView, topology: PanelTopology | null): void {
    if (topology && this._isShown(view)) this._renderedTopologies.set(view.panelId, topology);
  }

  /**
   * One area subscription per attachment, reading whichever topology the area
   * tab rendered last. Core lets any user subscribe to each registry event it
   * listens to, so it fails only where the connection is closed for good, which
   * reloads the frontend.
   */
  private _subscribeAreaTab(): void {
    if (this._areaSub) return;
    this._areaSub = subscribeAreaUpdates(
      this.hass,
      () => this._areaTopology,
      () => {
        if (this._activeTab === "area") void this._scheduleTabRender();
      },
      this._errorStore
    );
  }

  private _unsubscribeAreaTab(): void {
    const sub = this._areaSub;
    this._areaSub = null;
    void sub?.then(unsubscribe => unsubscribe());
  }

  /**
   * List the panels again, as a device changed or a panel's entry loaded, and
   * select another panel where the selected one left the list. A change before
   * the first list lands is that list's to show (`_discoverPanels`). A lost
   * connection keeps the list from the dashboard here as it does the first one:
   * it waits for the connection (`_awaitingConnection`), and the next Home
   * Assistant the frontend hands over asks again (`updated`).
   */
  private async _refreshPanels(): Promise<void> {
    if (!this._discovered) return;

    let realPanels: PanelDevice[];
    try {
      realPanels = await discoverPanelDevices(this.hass);
    } catch (err) {
      if (!isConnectionLost(err)) throw err;
      this._awaitingConnection = true;
      return;
    }
    this._awaitingConnection = false;

    const prevPanels = this._panels.filter(p => p.id !== FAVORITES_PANEL_ID);
    const prevById = new Map(prevPanels.map(p => [p.id, p]));
    const newIds = new Set(realPanels.map(p => p.id));
    const idsChanged = prevById.size !== newIds.size || [...prevById.keys()].some(id => !newIds.has(id));
    // A rename of a panel's device or of its entry changes its label, which the
    // dropdown shows without a reload.
    const namesChanged = !idsChanged && realPanels.some(next => prevById.get(next.id)?.label !== next.label);
    if (!idsChanged && !namesChanged) return;

    this._panels = this._buildPanelList(realPanels, this._favorites);
    if (!this._panels.some(p => p.id === this._selectedPanelId)) {
      // The selected panel is gone. The first one left takes its place; with none
      // left, Favorites where it is listed, else no panel, so that no view asks
      // for, or waits for, a panel the dashboard no longer lists (`_waitFor`).
      const next = realPanels[0]?.id ?? (hasAnyFavorites(this._favorites) ? FAVORITES_PANEL_ID : null);
      this._selectedPanelId = next;
      if (next !== null) localStorage.setItem("span_panel_selected", next);
    }
  }

  /**
   * Watch the status entity of panel `panelId`, the one selected, which its
   * topology names, for the banner that says the panel is unreachable. A panel
   * whose entry has not loaded (`isRefusedUntilEntryLoads`) is asked once, with
   * no retry and no error, and watched once the entry loads (`_onEntryLoaded`).
   */
  private async _updatePanelStatusWatch(panelId: string): Promise<void> {
    if (this._watchedPanelId === panelId) return;

    const targetPanelId = panelId;
    this._watchedPanelId = targetPanelId;
    try {
      const retry = new RetryManager(this._errorStore, { passThrough: isRefusedUntilEntryLoads });
      const result = await discoverTopology(this.hass, targetPanelId, retry);
      // Guard against supersession: user may have switched panels during fetch.
      if (this._selectedPanelId !== targetPanelId) return;
      const entityId = result.topology.panel_entities?.panel_status;
      if (entityId) {
        this._errorStore.watchPanelStatus(entityId);
        this._errorStore.updateHass(this.hass);
      }
    } catch (err) {
      if (!isRefusedUntilEntryLoads(err)) console.warn("SPAN Panel: unable to fetch topology for panel status watching", err);
      // Reset so a retry (the entry loading, or the user re-selecting the same panel) can attempt the fetch again.
      if (this._watchedPanelId === targetPanelId) {
        this._watchedPanelId = null;
      }
    }
  }

  /**
   * List the panels from the device registry list and the integration's config
   * entries. Both answer every logged-in user, and fail on no state of Home
   * Assistant's: `config` registers them, a dependency of the frontend, and
   * neither handler has a path that refuses. A lost connection, as across a
   * restart, is what keeps the list from the dashboard: it waits for the
   * connection (`_awaitingConnection`), and the next Home Assistant the frontend
   * hands over asks again (`updated`).
   */
  private async _discoverPanels(): Promise<void> {
    if (this._discovering) return;
    this._discovering = true;
    try {
      let realPanels: PanelDevice[];
      try {
        realPanels = await discoverPanelDevices(this.hass);
      } catch (err) {
        if (!isConnectionLost(err)) throw err;
        this._awaitingConnection = true;
        return;
      }

      this._awaitingConnection = false;
      this._favorites = await this._loadFavorites();
      this._panels = this._buildPanelList(realPanels, this._favorites);
      this._favoritesViewState = loadFavoritesViewState();

      this._discovered = true;

      const stored = localStorage.getItem("span_panel_selected");
      if (stored && this._panels.some(p => p.id === stored)) {
        this._selectedPanelId = stored;
      } else if (realPanels.length > 0) {
        this._selectedPanelId = realPanels[0]!.id;
      }

      // Restore the user's favorites tab when re-entering the pseudo-panel.
      if (this._selectedPanelId === FAVORITES_PANEL_ID) {
        const restoredTab = this._favoritesViewState.activeTab;
        if (restoredTab === "activity" || restoredTab === "area" || restoredTab === "monitoring") {
          this._activeTab = restoredTab;
        } else if (isPanelOnlyTab(this._activeTab)) {
          this._activeTab = "activity";
        }
      }

      this._chartMetric = localStorage.getItem("span_panel_metric") || "power";
    } finally {
      this._discovering = false;
    }
  }

  /**
   * Build the dropdown list, optionally prepending a synthetic Favorites
   * entry when at least one favorite is configured.
   */
  private _buildPanelList(realPanels: PanelDevice[], favorites: FavoritesMap): PanelDevice[] {
    if (!hasAnyFavorites(favorites)) return realPanels;
    const favoritesEntry: PanelDevice = {
      id: FAVORITES_PANEL_ID,
      name: t("panel.favorites"),
      model: "__favorites__",
      label: t("panel.favorites"),
    };
    return [favoritesEntry, ...realPanels];
  }

  private async _loadFavorites(): Promise<FavoritesMap> {
    return this._favCache.fetch(this.hass);
  }

  /**
   * React to a ``favorites-changed`` event dispatched by a heart toggle
   * in the side panel. Re-fetches the favorites map and updates the
   * dropdown entry. Re-renders the tab only when needed:
   *
   * - Favorites view: always re-render so removed targets disappear
   *   immediately. The open side panel is destroyed as a side effect,
   *   which is acceptable UX since the user just un-favorited the
   *   target they were inspecting.
   * - Real panel view: skip the re-render so the open Graph Settings
   *   side panel stays interactive while the user toggles hearts on
   *   multiple targets in a row.
   */
  private async _refreshFavorites(): Promise<void> {
    const myToken = ++this._refreshSeq;
    this._favCache.invalidate();
    const favorites = await this._loadFavorites();
    // Bail out if a newer refresh has superseded us — its reload + render
    // will land with the latest data; don't double-render or fight it.
    if (myToken !== this._refreshSeq) return;
    const wasOnFavorites = this._selectedPanelId === FAVORITES_PANEL_ID;
    this._favorites = favorites;

    const realPanels = this._panels.filter(p => p.id !== FAVORITES_PANEL_ID);
    this._panels = this._buildPanelList(realPanels, favorites);

    if (wasOnFavorites && !hasAnyFavorites(favorites)) {
      // Last favorite removed — fall back to the first real panel and
      // drop the persisted Favorites view state so a fresh return opens
      // with defaults. The selectedPanelId change reactively re-renders
      // the tab content via ``updated()``.
      clearFavoritesViewState();
      this._favoritesViewState = defaultFavoritesViewState();
      const fallback = realPanels[0];
      if (fallback) {
        this._selectedPanelId = fallback.id;
        localStorage.setItem("span_panel_selected", fallback.id);
      } else {
        this._selectedPanelId = null;
      }
    } else if (this._isFavoritesView) {
      // Re-render the favorites view so newly un-favorited rows /
      // sub-device tiles are removed from the list.
      this._scheduleTabRender();
    } else {
      // Keep per-panel favorites fresh so the next gear click (or a
      // re-opened side panel) reflects the current heart state.
      this._applyPanelFavorites();
    }
  }

  /**
   * Build the tab list for the current panel selection. The Favorites
   * pseudo-panel drops "By Panel" because its merged topology has no
   * physical breaker grid to render, and drops Adopted because curation
   * is one panel's business.
   *
   * Adopted is admin-only: every command behind it is ``@require_admin``
   * (both new ones, and Core's own registry update), so a non-admin would
   * meet a tab whose every action is refused.
   */
  private _buildTabList(): { id: string; label: string; icon: string }[] {
    const tabs: { id: string; label: string; icon: string }[] = [];
    if (!this._isFavoritesView) {
      tabs.push({ id: "dashboard", label: t("tab.by_panel"), icon: "mdi:view-dashboard" });
    }
    tabs.push(
      { id: "activity", label: t("tab.by_activity"), icon: "mdi:sort-descending" },
      { id: "area", label: t("tab.by_area"), icon: "mdi:home-group" },
      { id: "monitoring", label: t("tab.monitoring"), icon: "mdi:monitor-eye" }
    );
    if (!this._isFavoritesView && this.hass.user?.is_admin === true) {
      tabs.push({ id: "adopted", label: t("tab.adopted"), icon: "mdi:tune" });
    }
    return tabs;
  }

  /**
   * Build the Favorites view summary strip — gear icon, slide-to-arm
   * control, shedding legend, and W/A unit toggle. Styles live in
   * ``CARD_STYLES`` under ``.favorites-summary`` +
   * ``.favorites-summary-right``. The actual HTML is produced by the
   * pure ``buildFavoritesSummaryHTML`` helper in
   * ``src/panel/favorites-summary.ts`` so it can be unit-tested
   * without a DOM; this wrapper threads the current amps-mode flag through,
   * and the access the merged view's slider answers for (`viewControlAccess`).
   */
  private _buildFavoritesSummaryHTML(merged: FavoritesTopology): string {
    const isAmpsMode = (this._chartMetric || "power") === "current";
    return buildFavoritesSummaryHTML(isAmpsMode, viewControlAccess(merged));
  }

  /**
   * Render a responsive grid of per-contributing-panel status cards
   * (Site/Grid/Upstream/Downstream/Solar/Battery). Auto-fits 1-3
   * columns based on viewport width. Live values are filled in by
   * ``_updateFavoritesPanelStats`` on each interval tick.
   */
  private _buildFavoritesPanelStatsGridHTML(perPanelStats: FavoritesPanelStatsInfo[], merged: FavoritesTopology, config: CardConfig): string {
    if (perPanelStats.length === 0) return "";
    // Under its name, each panel the user may not operate says why: the view mixes panels, so its slider cannot say it for all.
    const panelAccess = favoritesPanelAccess(merged);
    const noteFor = (panelDeviceId: string): string => {
      const access = panelAccess.get(panelDeviceId);
      return access ? controlNoteHTML(access) : "";
    };
    const cards = perPanelStats
      .map(
        info => `
      <div class="favorites-panel-card">
        <div class="favorites-panel-card-title">${escapeHtml(info.panelName)}</div>
        ${noteFor(info.panelDeviceId)}
        ${buildPanelStatsHTML(info.topology, config, info.panelDeviceId)}
      </div>
    `
      )
      .join("");
    return `<div class="favorites-panel-stats-grid">${cards}</div>`;
  }

  /**
   * Update each per-panel stats block in the Favorites view from its
   * originating panel's entities. Runs on startIntervals ticks so the
   * Site/Grid/Upstream/... values stay live.
   */
  private _updateFavoritesPanelStats(container: HTMLElement, config: CardConfig): void {
    for (const info of this._favoritesPanelStats) {
      const block = container.querySelector(`.panel-stats[data-stats-panel-id="${attrSelectorValue(info.panelDeviceId)}"]`);
      if (!block) continue;
      updatePanelStatsBlock(block, this.hass, info.topology, config, null);
    }
  }

  private _buildDashboardConfig(): CardConfig {
    return {
      chart_metric: this._chartMetric,
      history_minutes: 5,
      show_panel: true,
      show_battery: true,
      show_evse: true,
      show_solar: true,
    };
  }

  /**
   * Coalesces concurrent tab-render requests so at most one render is
   * in-flight at a time, with exactly one follow-up if more requests
   * arrived while the current one was running.
   */
  private readonly _tabRenderScheduler = coalesceRuns(async () => {
    await this._renderTab();
    // The frontend discarded the dashboard while the render was in flight, and the render started intervals and tabs again.
    if (!this.isConnected) this._stopViews();
  });

  /**
   * Stop every view: the By Panel tab's and the list views' intervals and
   * observers, and each tab, whose waiting saves are sent (`MonitoringTab.stop`).
   */
  private _stopViews(): void {
    this._dashboardTab.stop();
    this._monitoringTab.stop();
    this._adoptedTab.stop();
    this._listCtrl.stop();
    this._listDashCtrl.stopIntervals();
    this._dropFavoritesMonitoring();
  }

  /**
   * Coalesce tab-render requests. If a render is in-flight, remember
   * that another was requested and run exactly one follow-up once the
   * current render completes. Running two ``_renderTab`` calls
   * concurrently causes the tab container to be cleared and rewritten
   * twice in rapid succession, which is visible as flashing.
   */
  private async _scheduleTabRender(): Promise<void> {
    await this.updateComplete;
    // While any sidebar is open, a tab re-render would wipe
    // `#tab-content` and destroy the live sidebar. Defer the render until
    // the sidebar closes (handled by `_onSidePanelClosed`). A modal
    // backdrop prevents tab/panel clicks while the sidebar is open, so
    // only sidebar-originated state changes (heart toggle, list-columns
    // change, horizon edit) take this path. Covers both favorites-mode
    // and real-panel-mode sidebars — any open sidebar qualifies.
    if (this._sidePanelOpen()) {
      this._pendingTabRender = true;
      return;
    }
    await this._tabRenderScheduler();
  }

  private _sidePanelOpen(): boolean {
    const container = this.shadowRoot?.getElementById("tab-content");
    return !!container?.querySelector("span-side-panel[open]");
  }

  private async _renderTab(): Promise<void> {
    const container = this._root.getElementById("tab-content");
    const shown = this._renderedView;
    const view: TabView = { tab: this._activeTab, panelId: this._selectedPanelId };
    const sameView = container !== null && shown !== null && shown.tab === view.tab && shown.panelId === view.panelId;

    this._dashboardTab.stop();
    // A Monitoring tab is stopped only as the user leaves it: a re-render of the
    // view it shows draws over its tables, and what it is saving still lands.
    if (!sameView) {
      this._monitoringTab.stop();
      this._dropFavoritesMonitoring();
    }
    this._adoptedTab.stop();
    this._listCtrl.stop();
    this._listDashCtrl.stopIntervals();
    this._favoritesPanelStats = [];
    this._renderedTopologies.clear();
    this._waitEntries.clear();

    if (!container) return;
    this._renderedView = view;

    if (this._isFavoritesView) {
      await this._renderFavoritesTab(container, sameView);
      return;
    }

    this._listDashCtrl.clearFavoriteRefs();
    this._listCtrl.setViewName(null);
    this._applyPanelFavorites();

    const panelId = view.panelId;
    if (panelId === null) {
      this._showNoPanel(container);
      return;
    }
    const panelView: PanelView = { tab: view.tab, panelId };

    switch (this._activeTab) {
      case "dashboard": {
        container.innerHTML = "";
        const config = this._buildDashboardConfig();
        const dashDevice = this._panels.find(p => p.id === this._selectedPanelId);
        const dashEntryId = dashDevice?.config_entry_id ?? null;
        const rendered = await this._dashboardTab.render(container, this.hass, panelId, config, dashEntryId);
        if (rendered === AWAITING_LOAD) this._showViewWait(container, panelView);
        else this._recordRenderedTopology(panelView, rendered);
        break;
      }
      case "activity": {
        container.innerHTML = "";
        const device = this._panels.find(p => p.id === this._selectedPanelId);
        const entryId = device?.config_entry_id ?? null;
        try {
          const retry = new RetryManager(this._errorStore, { passThrough: isRefusedUntilEntryLoads });
          const result = await discoverTopology(this.hass, panelId, retry);
          const config = this._buildDashboardConfig();
          this._listDashCtrl.init(result.topology, config, this.hass, entryId);
          // A full re-render (including on W/A switch) needs fresh
          // history: ``loadHistory`` merges into ``powerHistory``, so
          // leftover points from the previous metric would contaminate
          // the new chart.
          this._listDashCtrl.powerHistory.clear();
          await this._listDashCtrl.monitoringCache.fetch(this.hass, entryId);
          // The integration refuses the status of a panel whose entry has not loaded: the view waits for it.
          if (this._listDashCtrl.monitoringCache.awaitingLoad) {
            this._showViewWait(container, panelView);
            break;
          }
          await this._listDashCtrl.fetchAndBuildHorizonMaps();
          const headerHTML = buildHeaderHTML(result.topology, config);
          this._listCtrl.setColumns(this._listColumns);
          this._listCtrl.renderActivityView(container, this.hass, result.topology, config, this._listDashCtrl.monitoringCache.status, headerHTML);
          await this._listDashCtrl.loadHistory();
          this._listDashCtrl.updateDOM(container);
          this._listDashCtrl.startIntervals(container);
          this._recordRenderedTopology(panelView, result.topology);
        } catch (err) {
          this._showListViewFailure(container, panelView, err);
        }
        break;
      }
      case "area": {
        container.innerHTML = "";
        const areaDevice = this._panels.find(p => p.id === this._selectedPanelId);
        const areaEntryId = areaDevice?.config_entry_id ?? null;
        try {
          const retry = new RetryManager(this._errorStore, { passThrough: isRefusedUntilEntryLoads });
          const result = await discoverTopology(this.hass, panelId, retry);
          const config = this._buildDashboardConfig();
          this._listDashCtrl.init(result.topology, config, this.hass, areaEntryId);
          this._listDashCtrl.powerHistory.clear();
          await this._listDashCtrl.monitoringCache.fetch(this.hass, areaEntryId);
          // The integration refuses the status of a panel whose entry has not loaded: the view waits for it.
          if (this._listDashCtrl.monitoringCache.awaitingLoad) {
            this._showViewWait(container, panelView);
            break;
          }
          await this._listDashCtrl.fetchAndBuildHorizonMaps();
          const headerHTML = buildHeaderHTML(result.topology, config);
          this._listCtrl.setColumns(this._listColumns);
          this._listCtrl.renderAreaView(container, this.hass, result.topology, config, this._listDashCtrl.monitoringCache.status, headerHTML);
          await this._listDashCtrl.loadHistory();
          this._listDashCtrl.updateDOM(container);
          this._listDashCtrl.startIntervals(container);
          this._recordRenderedTopology(panelView, result.topology);

          this._areaTopology = result.topology;
          // The frontend discarded the dashboard during the awaits above: nothing would remove a subscription made now.
          if (this.isConnected) this._subscribeAreaTab();
        } catch (err) {
          this._showListViewFailure(container, panelView, err);
        }
        break;
      }
      case "monitoring": {
        // A re-render of this panel's tab, as a ratings change or an entry reload
        // makes, is the tab's to draw over whole: it keeps focus, and what is typed
        // in any row, across it (`MonitoringTab.render`). Another tab's content, or
        // another panel's, is cleared so none of it shows while the status loads.
        if (!sameView) container.innerHTML = "";
        const monDevice = this._panels.find(p => p.id === this._selectedPanelId);
        const monEntryId = monDevice?.config_entry_id ?? null;
        // Monitoring is a pure configuration view — no panel-stats header. It
        // renders no topology, but one is fetched before it. Its circuits'
        // labels are the rows', as every other view names a circuit; and it
        // is the baseline an entry reload or a device rename compares
        // against, so one that changed nothing keeps a threshold the user
        // has not saved yet, and a rename draws the rows by their new labels.
        // Where the topology, or then the monitoring status, is refused until
        // the panel's entry loads, the tab waits for the entry, as every other
        // view does.
        const baseline = await this._fetchBaselineTopology(panelId);
        if (baseline === AWAITING_LOAD || (await this._monitoringTab.render(container, this.hass, monEntryId ?? undefined, baseline)) === AWAITING_LOAD) {
          // The tab is left: what it is saving still lands, and draws nothing over the wait.
          this._monitoringTab.stop();
          this._showViewWait(container, panelView);
          break;
        }
        this._recordRenderedTopology(panelView, baseline);
        break;
      }
      case "adopted": {
        container.innerHTML = "";
        // Curation is keyed on the panel device, the same handle
        // ``panel_topology`` takes — not on the config entry.
        const adopted = await this._adoptedTab.render(container, this.hass, panelId);
        if (adopted === AWAITING_LOAD) this._showViewWait(container, panelView);
        break;
      }
    }
  }

  /**
   * Say, in place of a panel's view, that the dashboard lists no panel: none is
   * selected only where none is listed, as before the first panel is added or
   * once every one is removed (`_discoverPanels`, `_refreshPanels`).
   */
  private _showNoPanel(container: HTMLElement): void {
    const line = document.createElement("p");
    line.style.padding = "24px";
    line.style.color = "var(--secondary-text-color)";
    line.textContent = t("panel.no_panels");
    container.replaceChildren(line);
  }

  /**
   * Say, in panel `view.panelId`'s Activity or Area view, why it could not be
   * drawn: what the wait for the panel's config entry says, where the topology
   * is not available until the entry loads (`isRefusedUntilEntryLoads`), the
   * view drawn again as the entry loads (`_onEntryLoaded`); else the error.
   */
  private _showListViewFailure(container: HTMLElement, view: PanelView, err: unknown): void {
    if (isRefusedUntilEntryLoads(err)) {
      this._showViewWait(container, view);
      return;
    }
    const errEl = document.createElement("p");
    errEl.style.color = "var(--error-color)";
    errEl.textContent = errorText(err);
    container.appendChild(errEl);
  }

  /**
   * Render the Favorites pseudo-panel for the current active tab.
   * Skips the "By Panel" tab entirely — that tab is filtered out of the
   * tab bar and ``_onPanelChange`` auto-reroutes to Activity when the
   * user switches panels while it was active.
   *
   * A re-render of the Monitoring tab the container shows (`sameView`) leaves
   * each panel's table for its tab to draw over in place
   * (`_renderFavoritesMonitoring`); any other view starts from a cleared
   * container, so nothing stale shows while it loads.
   */
  private async _renderFavoritesTab(container: HTMLElement, sameView: boolean): Promise<void> {
    const shownStack = sameView ? this._shownFavoritesMonitoring(container) : null;
    if (!shownStack) {
      this._dropFavoritesMonitoring();
      container.innerHTML = "";
    }

    const realPanels = this._panels.filter(p => p.id !== FAVORITES_PANEL_ID);
    const build = await this._favCtrl.build(this.hass, this._favorites, realPanels, this._errorStore);
    for (const p of build.perPanelStats) this._renderedTopologies.set(p.panelDeviceId, p.topology);

    // Drive the offline-banner watch for every contributing panel whose
    // topology resolved. Each row in <span-error-banner> is scoped per
    // panel_status entity, so the Favorites view shows one banner row per
    // offline contributing panel, labeled with the panel's name.
    const panelStatusEntries = build.perPanelStats
      .map(p => {
        const entityId = p.topology.panel_entities?.panel_status;
        return typeof entityId === "string" ? { entityId, panelName: p.panelName } : null;
      })
      .filter((e): e is { entityId: string; panelName: string } => e !== null);
    this._errorStore.watchPanelStatuses(panelStatusEntries);
    this._errorStore.updateHass(this.hass);

    // Register per-panel metadata for the Favorites sidebar. The
    // controller's `onGearClick` uses this to build one sidebar
    // section per contributing panel.
    const perPanelInfoMap = new Map<string, FavoritesPanelInfo>();
    for (const p of build.perPanelStats) {
      perPanelInfoMap.set(p.panelDeviceId, { panelName: p.panelName, topology: p.topology, configEntryId: p.configEntryId });
    }
    this._listDashCtrl.setFavoritesPerPanelInfo(perPanelInfoMap);

    const merged = build.topology;
    const primaryEntryId = build.entryIds[0] ?? null;

    const hasCircuits = Object.keys(merged.circuits).length > 0;
    const hasSubDevices = Object.keys(merged.sub_devices ?? {}).length > 0;
    if (!hasCircuits && !hasSubDevices) {
      this._dropFavoritesMonitoring();
      // A panel whose entry has not loaded may yet bring favorites, which it
      // does as the entry loads (`_onEntryLoaded`): the view says what the wait
      // for those panels says. One a device registry update took out of the
      // list while the view was built, as its entry was removed, brings none.
      const [awaiting, ...alsoAwaiting] = build.awaitingPanelIds.filter(panelId => this._panels.some(p => p.id === panelId));
      if (awaiting !== undefined) {
        this._showPanelWait(container, [awaiting, ...alsoAwaiting]);
        return;
      }
      container.innerHTML = "";
      const empty = document.createElement("p");
      empty.style.color = "var(--secondary-text-color)";
      empty.style.padding = "24px";
      empty.textContent = t("list.no_results");
      container.appendChild(empty);
      return;
    }

    this._listDashCtrl.setFavoriteRefs(merged._favoriteRefs);
    this._listDashCtrl.setPanelFavorites(null);

    if (this._activeTab === "monitoring") {
      this._listCtrl.setViewName(null);
      // Each contributing panel's topology by its config entry, which its table's rows take their labels from.
      const topologies = new Map<string, PanelTopology>();
      for (const info of perPanelInfoMap.values()) {
        if (info.configEntryId) topologies.set(info.configEntryId, info.topology);
      }
      // Each contributing panel's table, under the panel's name, by its config entry.
      const tables = build.perPanelStats.flatMap(p =>
        p.configEntryId === null ? [] : [{ entryId: p.configEntryId, panelId: p.panelDeviceId, heading: p.panelName }]
      );
      await this._renderFavoritesMonitoring(container, tables, shownStack, topologies);
      return;
    }

    const viewName = this._activeTab as "activity" | "area";
    const validCircuitIds = new Set(Object.keys(merged.circuits));
    const storedExpanded = this._favoritesViewState.expanded[viewName].filter(id => validCircuitIds.has(id));
    this._listCtrl.setViewName(viewName);
    this._listCtrl.setInitialExpansion(storedExpanded);
    this._listCtrl.setInitialSearchQuery(this._favoritesViewState.searchQuery ?? "");
    this._listCtrl.setColumns(this._listColumns);

    const config = this._buildDashboardConfig();
    this._listDashCtrl.init(merged, config, this.hass, primaryEntryId);
    this._listDashCtrl.powerHistory.clear();
    await this._listDashCtrl.fetchAndBuildHorizonMaps();
    const monitoringStatus = await this._listDashCtrl.fetchMergedMonitoringStatus(build.entryIds);

    this._favoritesPanelStats = build.perPanelStats;
    try {
      await this._listDashCtrl.loadHistory();
      const summaryHTML = this._buildFavoritesSummaryHTML(merged);
      const panelStatsHTML = this._buildFavoritesPanelStatsGridHTML(build.perPanelStats, merged, config);
      const subDevicesHTML = hasSubDevices
        ? `<div class="favorites-subdevices-section">
             <div class="sub-devices">${buildSubDevicesHTML(merged, this.hass, config, { showFavorites: this._listDashCtrl.showFavorites })}</div>
           </div>`
        : "";
      const headerHTML = summaryHTML + panelStatsHTML + subDevicesHTML;
      if (viewName === "activity") {
        this._listCtrl.renderActivityView(container, this.hass, merged as FavoritesTopology, config, monitoringStatus, headerHTML);
      } else {
        this._listCtrl.renderAreaView(container, this.hass, merged as FavoritesTopology, config, monitoringStatus, headerHTML);
      }
      this._updateFavoritesPanelStats(container, config);
      this._listDashCtrl.setupResizeObserver(container, container);
      this._listDashCtrl.startIntervals(container, () => {
        this._updateFavoritesPanelStats(container, config);
      });
    } catch (err) {
      const errEl = document.createElement("p");
      errEl.style.color = "var(--error-color)";
      errEl.textContent = errorText(err);
      container.appendChild(errEl);
    }
  }

  /**
   * Draw the Favorites view's Monitoring tab: under each contributing panel's
   * name, that panel's table, drawn by a tab of its own. `shown` is the stack the
   * container shows, on a re-render of the same view: each panel still in the
   * view keeps its block, and its tab draws over its table in place, keeping
   * focus and what is typed across it, as a panel's own Monitoring tab does. A
   * panel that left the view goes with its tab; one that joined it is added in
   * its place. `tables` names each contributing panel's table, in the view's
   * order: the panel's config entry, its device and the heading it is shown
   * under. `topologies` holds each panel's topology by its config entry, which
   * its table's rows take their labels from.
   */
  private async _renderFavoritesMonitoring(
    container: HTMLElement,
    tables: readonly FavoritesMonitoringTable[],
    shown: FavoritesMonitoringStack | null,
    topologies: ReadonlyMap<string, PanelTopology>
  ): Promise<void> {
    const hass = this.hass;

    // Monitoring is a pure configuration view — no panel-stats header,
    // matching the real-panel Monitoring tab (see ``_renderTab`` case
    // "monitoring"). The gear/slide-to-enable/legend/W-A summary belongs
    // on the dashboard views (Activity, Area), not here.
    const stack = shown ?? this._newFavoritesMonitoringStack(container);
    // The stack is the instance's before any tab draws, so `_renderTab` and a detach stop every tab in it.
    this._favoritesMonitoring = stack;

    for (const [entryId, gone] of stack.blocks) {
      if (tables.some(table => table.entryId === entryId)) continue;
      gone.tab.stop();
      gone.block.remove();
      stack.blocks.delete(entryId);
    }

    for (const [index, { entryId, panelId, heading }] of tables.entries()) {
      // The frontend discarded the dashboard while the stack was drawn: no more tables are read or drawn for it.
      if (!this.isConnected) return;
      if (this._favoritesMonitoring !== stack) return;
      const block = stack.blocks.get(entryId) ?? this._newFavoritesMonitoringBlock();
      stack.blocks.set(entryId, block);
      if (block.heading.textContent !== heading) block.heading.textContent = heading;
      // A block already in its place stays there: moving it would take focus from a field in it.
      const at = stack.wrapper.children.item(index);
      if (at !== block.block) stack.wrapper.insertBefore(block.block, at);
      try {
        if ((await block.tab.render(block.body, hass, entryId, topologies.get(entryId) ?? null)) === AWAITING_LOAD) this._showBlockWait(block, panelId);
      } catch (err) {
        console.warn("SPAN Panel: favorites monitoring render failed", entryId, err);
        const errEl = document.createElement("p");
        errEl.style.color = "var(--error-color)";
        errEl.textContent = errorText(err);
        block.body.appendChild(errEl);
      }
    }
  }

  /**
   * The integration refused the status of panel `panelId`, a block's, until its
   * entry loads: the block's tab is left, and the block says what the wait for
   * the entry says, which its load ends by drawing the view again
   * (`_onEntryLoaded`). A panel a device registry update took out of the list
   * while the stack was drawn, as its entry was removed, has nothing to wait for.
   */
  private _showBlockWait(block: FavoritesMonitoringBlock, panelId: string): void {
    block.tab.stop();
    if (this._panels.some(p => p.id === panelId)) this._showPanelWait(block.body, [panelId]);
    else block.body.replaceChildren();
  }

  /** A new, empty Monitoring stack for the Favorites view, drawn in `container`. */
  private _newFavoritesMonitoringStack(container: HTMLElement): FavoritesMonitoringStack {
    const wrapper = document.createElement("div");
    wrapper.className = "favorites-monitoring-stack";
    container.appendChild(wrapper);
    return { wrapper, blocks: new Map() };
  }

  /** A contributing panel's block for the Favorites view's Monitoring stack, with a tab of its own to draw its table. */
  private _newFavoritesMonitoringBlock(): FavoritesMonitoringBlock {
    const block = document.createElement("div");
    block.className = "favorites-monitoring-block";
    block.style.marginBottom = "24px";

    const heading = document.createElement("h2");
    heading.style.margin = "8px 0 12px";
    heading.style.fontSize = "1em";
    block.appendChild(heading);

    const body = document.createElement("div");
    block.appendChild(body);

    return { tab: new MonitoringTab(this._errorStore), block, heading, body };
  }

  /** The Favorites view's Monitoring stack where `container` shows it, for a re-render of that view to draw over; else null. */
  private _shownFavoritesMonitoring(container: HTMLElement): FavoritesMonitoringStack | null {
    const stack = this._favoritesMonitoring;
    return stack !== null && stack.wrapper.parentElement === container ? stack : null;
  }

  /** Stop every tab of the Favorites view's Monitoring stack, and let the stack go: the view is left, or drawn afresh. */
  private _dropFavoritesMonitoring(): void {
    for (const { tab } of this._favoritesMonitoring?.blocks.values() ?? []) tab.stop();
    this._favoritesMonitoring = null;
  }

  /**
   * For real-panel renders, push the current panel's favorited circuit
   * uuids and sub-device ids into the shared list controller so hearts
   * render with the right fill state when a side panel opens from any
   * gear click on the dashboard.
   */
  private _applyPanelFavorites(): void {
    if (!this._selectedPanelId || this._isFavoritesView) {
      this._listDashCtrl.setPanelFavorites(null);
      this._dashboardTab.setPanelFavorites(null);
      return;
    }
    const entry = this._favorites[this._selectedPanelId];
    const info = {
      panelDeviceId: this._selectedPanelId,
      circuitUuids: new Set(entry?.circuits ?? []),
      subDeviceIds: new Set(entry?.sub_devices ?? []),
    };
    this._listDashCtrl.setPanelFavorites(info);
    this._dashboardTab.setPanelFavorites(info);
  }
}
