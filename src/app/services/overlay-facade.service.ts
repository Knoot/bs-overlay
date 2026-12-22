import { Injectable } from '@angular/core';
import { PLACEHOLDER_COVER } from '../constants/overlay.constants';
import {
  BeatleaderMapRatings,
  BeatleaderPlayerOverlayDetails,
  GameDataService,
  MapInfoPayload,
  OverlayConfig,
  PpPredictorEntry,
  PpPredictorPayload,
  ScoreEventPayload,
  ViewMode,
  WsPayload
} from '../models/overlay.models';
import { BeatleaderService } from './beatleader.service';
import { LocalApiProxyUnavailableError } from './api-proxy-errors';
import { DataPullerSocketService } from './data-puller-socket.service';
import { OverlayConfigService } from './overlay-config.service';
import { OverlayDebugService } from './overlay-debug.service';
import { OverlayDomService } from './overlay-dom.service';
import { OverlaySocketService } from './overlay-socket.service';
import { OverlayStateService } from './overlay-state.service';
import { ScoresaberService } from './scoresaber.service';

@Injectable({ providedIn: 'root' })
export class OverlayFacadeService {
  private static readonly MAP_RATINGS_CACHE_LIMIT = 200;
  private static readonly BEATLEADER_SCORES_SOCKET_URL = 'wss://sockets.api.beatleader.com/scores';
  private static readonly BEATLEADER_SCORES_RECONNECT_MS = 15000;
  private static readonly BEATLEADER_QUEUED_REFRESH_DELAY_MS = 5000;
  private static readonly LOCAL_API_PROXY_RETRY_MS = 5000;
  private static readonly MINUTE_MS = 60000;
  private config!: OverlayConfig;
  private isGamePlaying = false;
  private duration = 0;
  private lastKnownSongTime = 0;
  private lastTimeAnchorMs = 0;
  private mapTimeMultiplier = 1;
  private progressRafId: number | null = null;
  private isFetchingBL = false;
  private pendingBeatleaderRefresh = false;
  private pendingBeatleaderNextRanksRefresh = false;
  private isFetchingSS = false;
  private currentMapHash = '';
  private currentMapDifficulty = '';
  private currentMapMode = '';
  private lastMapRatingsKey = '';
  private lastSsStarsKey = '';
  private isWsConnected = false;
  private beatleaderScoresSocket: WebSocket | null = null;
  private beatleaderScoresReconnectTimeout: number | null = null;
  private beatleaderProfileRefreshInterval: number | null = null;
  private scoresaberProfileRefreshInterval: number | null = null;
  private ppPredictorSocket: WebSocket | null = null;
  private ppPredictorReconnectTimeout: number | null = null;
  private readonly localApiProxyRetryTimeouts = new Map<string, number>();
  private readonly mapRatingsCache = new Map<string, BeatleaderMapRatings | null>();
  private readonly ssStarsCache = new Map<string, number | null>();
  private readonly keydownHandler = (event: KeyboardEvent) => {
    if (event.key === 'F2') {
      this.state.toggleSettingsVisible();
    }
  };

  constructor(
    private readonly configService: OverlayConfigService,
    private readonly dom: OverlayDomService,
    private readonly debug: OverlayDebugService,
    private readonly state: OverlayStateService,
    private readonly beatleader: BeatleaderService,
    private readonly scoresaber: ScoresaberService,
    private readonly bsPlusSocket: OverlaySocketService,
    private readonly dataPullerSocket: DataPullerSocketService
  ) {}

  init(): void {
    this.debug.initializeElement();
    this.dom.setupInitialView();
    this.config = this.configService.loadConfig();
    this.state.setSettingsConfig(this.config);
    this.applyApiProxySettings();
    this.dom.applyTheme(this.config);
    this.dom.applyLanguage(this.config);
    this.dom.applyModules(this.config);
    this.dom.applyLayout(this.config);
    this.dom.applyGlow(this.config);
    this.dom.applyPanelBackgrounds(this.config);
    this.dom.resetMapRatings();
    this.dom.resetSSStars();
    this.dom.resetPpPredictor();
    this.connectGameDataSource();
    this.connectPpPredictor();
    this.connectBeatleaderScoresSocket();
    this.startBeatleaderProfileRefreshInterval();
    this.startScoresaberProfileRefreshInterval();
    if (this.shouldShowBeatLeaderMenu()) {
      this.requestBeatleaderRefresh('startup');
    }
    if (this.shouldShowScoreSaberMenu()) {
      void this.fetchSS();
    }

    document.addEventListener('keydown', this.keydownHandler);
  }

  destroy(): void {
    document.removeEventListener('keydown', this.keydownHandler);
    this.stopProgressLoop();
    this.bsPlusSocket.destroy();
    this.dataPullerSocket.destroy();
    this.disconnectBeatleaderScoresSocket();
    this.stopBeatleaderProfileRefreshInterval();
    this.stopScoresaberProfileRefreshInterval();
    this.clearLocalApiProxyRetries();
    this.disconnectPpPredictor();
    this.dom.cancelPendingLayout();
  }

  saveSettings(nextConfig: OverlayConfig): void {
    const previousConfig = this.config;
    this.config = this.normalizeSettingsConfig(nextConfig, previousConfig);
    const gameDataSourceChanged = this.config.gameDataSource !== previousConfig.gameDataSource;
    const proxyChanged =
      this.config.customProxy !== previousConfig.customProxy ||
      this.config.useLocalApiProxy !== previousConfig.useLocalApiProxy ||
      this.config.localApiProxyPort !== previousConfig.localApiProxyPort;
    const beatLeaderProfileChanged =
      this.config.blId !== previousConfig.blId || this.config.showBL !== previousConfig.showBL || proxyChanged;
    const beatLeaderNextRanksMissing =
      (!previousConfig.showBLNextGlobal && this.config.showBLNextGlobal && !this.dom.hasBeatleaderNextGlobal()) ||
      (!previousConfig.showBLNextRegion && this.config.showBLNextRegion && !this.dom.hasBeatleaderNextRegion());
    const beatLeaderRefreshChanged =
      beatLeaderProfileChanged ||
      this.config.blProfileRefreshStrategy !== previousConfig.blProfileRefreshStrategy ||
      this.config.blProfileRefreshMinutes !== previousConfig.blProfileRefreshMinutes;
    const scoreSaberProfileChanged = this.config.ssId !== previousConfig.ssId || this.config.showSS !== previousConfig.showSS || proxyChanged;
    const scoreSaberRefreshChanged =
      scoreSaberProfileChanged || this.config.ssProfileRefreshMinutes !== previousConfig.ssProfileRefreshMinutes;

    if (beatLeaderProfileChanged) {
      this.cancelLocalApiProxyRetry('bl-profile');
      this.cancelLocalApiProxyRetry('bl-next-ranks');
      this.config.resolvedBlId = '';
      this.config.resolvedBlQuery = '';
      this.lastMapRatingsKey = '';
      this.dom.resetBLDisplay(this.config.lang, 'loading');
      this.dom.resetMapRatings();
    }

    if (scoreSaberProfileChanged) {
      this.cancelLocalApiProxyRetry('ss-profile');
      this.config.resolvedSsId = '';
      this.config.resolvedSsQuery = '';
      this.lastSsStarsKey = '';
      this.dom.resetSSDisplay(this.config.lang, 'loading');
      this.dom.resetSSStars();
    }

    if (proxyChanged) {
      this.clearLocalApiProxyRetries();
    }

    this.configService.setConfig(this.config);
    this.configService.persistConfig();
    this.state.setSettingsConfig(this.config);
    this.configService.syncQueryParams(this.config);
    this.applyApiProxySettings();
    this.dom.applyTheme(this.config);
    this.dom.applyLanguage(this.config);
    this.dom.applyModules(this.config);
    this.dom.applyLayout(this.config);
    this.dom.applyGlow(this.config);
    this.dom.applyPanelBackgrounds(this.config);

    if (gameDataSourceChanged) {
      this.clearLocalApiProxyRetries();
      this.connectGameDataSource();
    }

    if (this.config.showPpPredictor && !previousConfig.showPpPredictor) {
      this.connectPpPredictor();
    } else if (!this.config.showPpPredictor && previousConfig.showPpPredictor) {
      this.disconnectPpPredictor();
      this.dom.resetPpPredictor();
    }

    if (beatLeaderRefreshChanged) {
      this.connectBeatleaderScoresSocket();
      this.startBeatleaderProfileRefreshInterval();
    }

    if (scoreSaberRefreshChanged) {
      this.startScoresaberProfileRefreshInterval();
    }

    if (beatLeaderProfileChanged && this.shouldShowBeatLeaderMenu()) {
      this.requestBeatleaderRefresh('settings');
    } else if (beatLeaderNextRanksMissing && this.shouldShowBeatLeaderMenu()) {
      this.requestBeatleaderNextRanksRefresh('settings-next-ranks');
    }
    if (scoreSaberProfileChanged && this.shouldShowScoreSaberMenu()) {
      void this.fetchSS();
    }

    if (beatLeaderProfileChanged || (!previousConfig.showMapRatings && this.config.showMapRatings)) {
      void this.refreshCurrentMapRatings(false);
    }
    if (scoreSaberProfileChanged || (!previousConfig.showSSStars && this.config.showSSStars)) {
      void this.refreshCurrentScoreSaberStars(false);
    }

    if (!this.isGamePlaying) {
      this.dom.setViewMode('menu', this.shouldShowRankMenuNow());
      this.dom.setAppVisible(this.shouldShowRankMenuNow());
      this.dom.applyLayout(this.config);
    }
  }

  private normalizeSettingsConfig(nextConfig: OverlayConfig, previousConfig: OverlayConfig): OverlayConfig {
    return {
      ...previousConfig,
      ...nextConfig,
      lang: this.configService.isLang(nextConfig.lang) ? nextConfig.lang : previousConfig.lang,
      theme: this.configService.isTheme(nextConfig.theme) ? nextConfig.theme : previousConfig.theme,
      gameDataSource: this.configService.isGameDataSource(nextConfig.gameDataSource)
        ? nextConfig.gameDataSource
        : previousConfig.gameDataSource,
      layout: this.configService.isLayout(nextConfig.layout) ? nextConfig.layout : previousConfig.layout,
      customProxy: nextConfig.customProxy.trim(),
      useLocalApiProxy: nextConfig.useLocalApiProxy === true,
      localApiProxyPort: this.configService.normalizeLocalApiProxyPort(nextConfig.localApiProxyPort),
      proxyImages: nextConfig.proxyImages === true,
      scale: this.configService.clampScale(Number.parseFloat(String(nextConfig.scale))),
      profileScale: this.configService.clampScale(Number.parseFloat(String(nextConfig.profileScale))),
      blId: nextConfig.blId.trim(),
      ssId: nextConfig.ssId.trim(),
      nameSource: nextConfig.nameSource === 'scoresaber' ? 'scoresaber' : 'beatleader',
      avatarSource: nextConfig.avatarSource === 'scoresaber' ? 'scoresaber' : 'beatleader',
      blProfileRefreshStrategy: this.configService.isBeatleaderProfileRefreshStrategy(nextConfig.blProfileRefreshStrategy)
        ? nextConfig.blProfileRefreshStrategy
        : previousConfig.blProfileRefreshStrategy,
      blProfileRefreshMinutes: this.configService.normalizeProfileRefreshMinutes(nextConfig.blProfileRefreshMinutes),
      ssProfileRefreshMinutes: this.configService.normalizeProfileRefreshMinutes(nextConfig.ssProfileRefreshMinutes),
      showBLNextFriends: previousConfig.showBLNextFriends
    };
  }

  private connectGameDataSource(): void {
    this.isWsConnected = false;
    const showRankMenu = this.shouldShowRankMenuNow();
    this.isGamePlaying = false;
    this.duration = 0;
    this.mapTimeMultiplier = 1;
    this.lastKnownSongTime = 0;
    this.currentMapHash = '';
    this.currentMapDifficulty = '';
    this.currentMapMode = '';
    this.lastMapRatingsKey = '';
    this.lastSsStarsKey = '';
    this.clearLocalApiProxyMapRetries();
    this.stopProgressLoop();
    this.dom.resetGameOverlay(this.config.lang);
    this.dom.setViewMode('menu', showRankMenu);
    this.dom.setAppVisible(showRankMenu);
    this.debug.show(`Connecting to ${this.getGameDataSourceName()}...`, this.config.showDebugUI);

    this.bsPlusSocket.destroy();
    this.dataPullerSocket.destroy();

    this.getGameDataService().connect({
      onOpen: () => {
        this.isWsConnected = true;
        this.debug.show(`${this.getGameDataSourceName()} connected`, this.config.showDebugUI);
        if (!this.isGamePlaying) {
          this.setMode('menu');
        }
      },
      onMessage: (payload) => this.handleWsMessage(payload),
      onDisconnect: (error) => {
        this.isWsConnected = false;
        const showRankMenu = this.shouldShowRankMenuNow();
        this.resetMapOverlayState();
        this.dom.setViewMode('menu', showRankMenu);
        this.dom.setAppVisible(showRankMenu);
        const suffix = error ? ` (${this.describeError(error)})` : '';
        this.debug.show(`${this.getGameDataSourceName()} lost. Reconnecting...${suffix}`, this.config.showDebugUI);
      }
    });
  }

  private getGameDataService(): GameDataService {
    return this.config.gameDataSource === 'data-puller' ? this.dataPullerSocket : this.bsPlusSocket;
  }

  private getGameDataSourceName(): string {
    return this.config.gameDataSource === 'data-puller' ? 'DataPuller' : 'BS+ Song Overlay';
  }

  private applyApiProxySettings(): void {
    const proxyConfig = this.configService.getApiProxyPrefixes(this.config);
    const proxyOptions = { localApiProxy: this.config.useLocalApiProxy };
    this.beatleader.setCustomProxy(proxyConfig, proxyOptions);
    this.scoresaber.setCustomProxy(proxyConfig, proxyOptions);
  }

  private scheduleLocalApiProxyRetry(key: string, action: () => void): void {
    if (!this.config.useLocalApiProxy || this.localApiProxyRetryTimeouts.has(key)) {
      return;
    }

    const timeout = window.setTimeout(() => {
      this.localApiProxyRetryTimeouts.delete(key);
      if (this.config.useLocalApiProxy) {
        action();
      }
    }, OverlayFacadeService.LOCAL_API_PROXY_RETRY_MS);

    this.localApiProxyRetryTimeouts.set(key, timeout);
  }

  private cancelLocalApiProxyRetry(key: string): void {
    const timeout = this.localApiProxyRetryTimeouts.get(key);
    if (timeout === undefined) {
      return;
    }

    window.clearTimeout(timeout);
    this.localApiProxyRetryTimeouts.delete(key);
  }

  private clearLocalApiProxyRetries(): void {
    this.localApiProxyRetryTimeouts.forEach((timeout) => window.clearTimeout(timeout));
    this.localApiProxyRetryTimeouts.clear();
  }

  private clearLocalApiProxyMapRetries(): void {
    for (const key of Array.from(this.localApiProxyRetryTimeouts.keys())) {
      if (key.startsWith('bsr:') || key.startsWith('bl-map-ratings:') || key.startsWith('ss-stars:')) {
        this.cancelLocalApiProxyRetry(key);
      }
    }
  }

  private getCurrentMapLookupKey(): string {
    if (!this.currentMapHash || !this.currentMapDifficulty || !this.currentMapMode) {
      return '';
    }

    return `${this.currentMapHash}|${this.currentMapDifficulty}|${this.currentMapMode}`;
  }

  private connectPpPredictor(): void {
    if (!this.config.showPpPredictor) {
      return;
    }

    this.disconnectPpPredictor();

    const url = this.getPpPredictorUrl();
    let socket: WebSocket;

    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.schedulePpPredictorReconnect();
      this.debug.show(`PP Predictor error: ${this.describeError(error)}`, this.config.showDebugUI);
      return;
    }

    this.ppPredictorSocket = socket;

    socket.onopen = () => {
      if (this.ppPredictorSocket !== socket) return;
      this.debug.show('PP Predictor connected', this.config.showDebugUI);
    };

    socket.onmessage = (event) => {
      if (this.ppPredictorSocket !== socket) return;

      try {
        this.handlePpPredictorMessage(JSON.parse(event.data) as PpPredictorPayload);
      } catch (error) {
        this.debug.show(`PP Predictor handler error: ${this.describeError(error)}`, this.config.showDebugUI);
      }
    };

    const disconnectHandler = (eventOrError: Event) => {
      if (this.ppPredictorSocket !== socket) return;
      this.ppPredictorSocket = null;
      this.dom.resetPpPredictor();
      this.dom.applyModules(this.config);
      this.schedulePpPredictorReconnect();
      this.debug.show(`PP Predictor disconnected: ${this.describeError(eventOrError)}`, this.config.showDebugUI);
    };

    socket.onclose = disconnectHandler;
    socket.onerror = disconnectHandler;
  }

  private disconnectPpPredictor(): void {
    if (this.ppPredictorReconnectTimeout !== null) {
      window.clearTimeout(this.ppPredictorReconnectTimeout);
      this.ppPredictorReconnectTimeout = null;
    }

    if (!this.ppPredictorSocket) {
      return;
    }

    try {
      this.ppPredictorSocket.onopen = null;
      this.ppPredictorSocket.onmessage = null;
      this.ppPredictorSocket.onclose = null;
      this.ppPredictorSocket.onerror = null;
      this.ppPredictorSocket.close();
    } catch {
      // Ignore cleanup errors during settings changes.
    }

    this.ppPredictorSocket = null;
  }

  private schedulePpPredictorReconnect(): void {
    if (!this.config.showPpPredictor || this.ppPredictorReconnectTimeout !== null) {
      return;
    }

    this.ppPredictorReconnectTimeout = window.setTimeout(() => {
      this.ppPredictorReconnectTimeout = null;
      this.connectPpPredictor();
    }, 3000);
  }

  private connectBeatleaderScoresSocket(): void {
    this.disconnectBeatleaderScoresSocket();

    if (!this.shouldUseBeatleaderScoresSocket()) {
      return;
    }

    let socket: WebSocket;

    try {
      socket = new WebSocket(OverlayFacadeService.BEATLEADER_SCORES_SOCKET_URL);
    } catch (error) {
      this.scheduleBeatleaderScoresReconnect();
      this.debug.show(`BL scores socket error: ${this.describeError(error)}`, this.config.showDebugUI);
      return;
    }

    this.beatleaderScoresSocket = socket;

    socket.onopen = () => {
      if (this.beatleaderScoresSocket !== socket) return;
      this.debug.show('BL scores socket connected', this.config.showDebugUI);
    };

    socket.onmessage = (event) => {
      if (this.beatleaderScoresSocket !== socket) return;

      try {
        this.handleBeatleaderScoresMessage(this.parseSocketMessage(event.data));
      } catch (error) {
        this.debug.show(`BL scores socket handler error: ${this.describeError(error)}`, this.config.showDebugUI);
      }
    };

    const disconnectHandler = (eventOrError: Event) => {
      if (this.beatleaderScoresSocket !== socket) return;
      this.beatleaderScoresSocket = null;
      this.scheduleBeatleaderScoresReconnect();
      this.debug.show(`BL scores socket disconnected: ${this.describeError(eventOrError)}`, this.config.showDebugUI);
    };

    socket.onclose = disconnectHandler;
    socket.onerror = disconnectHandler;
  }

  private disconnectBeatleaderScoresSocket(): void {
    if (this.beatleaderScoresReconnectTimeout !== null) {
      window.clearTimeout(this.beatleaderScoresReconnectTimeout);
      this.beatleaderScoresReconnectTimeout = null;
    }

    if (!this.beatleaderScoresSocket) {
      return;
    }

    try {
      this.beatleaderScoresSocket.onopen = null;
      this.beatleaderScoresSocket.onmessage = null;
      this.beatleaderScoresSocket.onclose = null;
      this.beatleaderScoresSocket.onerror = null;
      this.beatleaderScoresSocket.close();
    } catch {
      // Ignore cleanup errors during settings changes.
    }

    this.beatleaderScoresSocket = null;
  }

  private scheduleBeatleaderScoresReconnect(): void {
    if (!this.shouldUseBeatleaderScoresSocket() || this.beatleaderScoresReconnectTimeout !== null) {
      return;
    }

    this.beatleaderScoresReconnectTimeout = window.setTimeout(() => {
      this.beatleaderScoresReconnectTimeout = null;
      this.connectBeatleaderScoresSocket();
    }, OverlayFacadeService.BEATLEADER_SCORES_RECONNECT_MS);
  }

  private handleBeatleaderScoresMessage(payload: unknown): void {
    const matched = this.matchesConfiguredBeatleaderPlayer(payload);
    this.logBeatleaderScoresMessageDebug(payload, matched);

    if (!this.shouldShowBeatLeaderMenu() || !matched) {
      return;
    }

    this.debug.show('BL score event matched current profile', this.config.showDebugUI);
    this.requestBeatleaderRefresh('score-event');
  }

  private parseSocketMessage(data: unknown): unknown {
    if (typeof data !== 'string') {
      return data;
    }

    const text = data.trim();
    if (!text) {
      return null;
    }

    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  private handlePpPredictorMessage(data: PpPredictorPayload): void {
    switch (data.messageType) {
      case 'OnGameplayInfoChanged':
        this.renderPpPredictorPayload(data.payload);
        break;
      case 'OnSongFinished':
        this.dom.resetPpPredictor();
        this.dom.applyModules(this.config);
        break;
      case 'OnSongStarted':
      case 'OnFirstNoteHit':
        break;
      default:
        break;
    }
  }

  private renderPpPredictorPayload(entries: PpPredictorEntry[] | undefined): void {
    if (!Array.isArray(entries)) {
      this.dom.resetPpPredictor();
      this.dom.applyModules(this.config);
      return;
    }

    this.dom.renderPpPredictor(
      {
        beatleader: this.findPpPredictorValue(entries, 'beatleader'),
        scoresaber: this.findPpPredictorValue(entries, 'scoresaber')
      },
      this.config
    );
    this.dom.applyModules(this.config);
  }

  private findPpPredictorValue(entries: PpPredictorEntry[], leaderboardName: 'beatleader' | 'scoresaber'): number | null {
    const entry = entries.find((item) => item.isRanked && this.normalizeLeaderboardName(item.leaderboardName) === leaderboardName);
    const pp = Number(entry?.pp);
    return Number.isFinite(pp) ? pp : null;
  }

  private normalizeLeaderboardName(value: string | undefined): string {
    return String(value ?? '').toLowerCase().replace(/\s+/g, '');
  }

  private getPpPredictorUrl(): string {
    return `ws://localhost:6558/socket`;
  }

  private handleWsMessage(data: WsPayload): void {
    try {
      const eventName = data._event;

      if (eventName === 'gameState') {
        this.setMode(data.gameStateChanged === 'Playing' ? 'playing' : 'menu');
      }

      if (eventName === 'mapInfo' && data.mapInfoChanged) {
        this.handleMapInfo(data.mapInfoChanged);
      }

      if (eventName === 'mapCover' && data.mapCoverChanged) {
        this.state.patchSong({ coverSrc: this.resolveCoverSource(data.mapCoverChanged) });
      }

      if (eventName === 'score' && data.scoreEvent) {
        this.handleScore(data.scoreEvent);
      }

      if (eventName === 'pause') {
        this.isGamePlaying = false;
        this.stopProgressLoop();
        if (data.pauseTime !== undefined) {
          this.syncSongTime(data.pauseTime);
        }
      }

      if (eventName === 'resume') {
        if (data.resumeTime !== undefined) {
          this.syncSongTime(data.resumeTime);
        } else {
          this.lastTimeAnchorMs = performance.now();
        }

        this.isGamePlaying = true;
        this.startProgressLoop();
      }
    } catch (error) {
      this.debug.show(`WS handler error: ${this.describeError(error)}`, this.config.showDebugUI);
    }
  }

  private handleMapInfo(mapInfo: MapInfoPayload): void {
    const mapper = mapInfo.mapper && mapInfo.mapper !== 'Not mapped' ? mapInfo.mapper : '';
    const diffStyle = this.getDifficultyStyle(mapInfo.difficulty || '');

    this.dom.updateSongBasics({
      title: mapInfo.sub_name ? `${mapInfo.name} ${mapInfo.sub_name}` : mapInfo.name || '',
      artist: mapper ? `${mapInfo.artist} // ${mapper}` : mapInfo.artist || '-',
      difficultyHtml: this.formatDifficultyDisplay(mapInfo.characteristic || '', mapInfo.difficulty || ''),
      diffColor: diffStyle.color,
      diffShadow: diffStyle.shadow,
      bpm: mapInfo.BPM || 0,
      coverSrc: this.resolveCoverSource(mapInfo.coverRaw)
    });

    this.duration = (mapInfo.duration || 0) / 1000;
    this.mapTimeMultiplier = Math.max(0, Number(mapInfo.timeMultiplier) || 1);
    this.syncSongTime(mapInfo.time !== undefined ? mapInfo.time : 0);

    if (!(this.duration > 0)) {
      this.dom.setDefaultTime();
    }

    if (mapInfo.BSRKey) {
      this.dom.updateBsrLine(`BSR: ${mapInfo.BSRKey}`, '');
      if (mapInfo.level_id?.startsWith('custom_level_')) {
        void this.fetchBSR(mapInfo.level_id.substring(13));
      }
    } else if (mapInfo.level_id?.startsWith('custom_level_')) {
      void this.fetchBSR(mapInfo.level_id.substring(13));
    } else {
      this.dom.updateBsrLine('OST/DLC', '');
    }

    this.currentMapHash = mapInfo.level_id?.startsWith('custom_level_') ? mapInfo.level_id.substring(13) : '';
    this.currentMapDifficulty = mapInfo.difficulty || '';
    this.currentMapMode = mapInfo.characteristic || '';
    void this.refreshCurrentMapRatings();
    void this.refreshCurrentScoreSaberStars();

    if (this.isGamePlaying) {
      this.startProgressLoop();
    }
  }

  private handleScore(score: ScoreEventPayload): void {
    if (score.accuracy !== undefined) {
      const accObj = this.getGrade(score.accuracy);
      this.dom.updateAccuracy(score.accuracy, accObj.grade, accObj.color);
    }

    if (score.combo !== undefined) {
      this.dom.updateCombo(score.combo);
    }

    if (score.missCount !== undefined) {
      this.dom.updateMiss(score.missCount);
    }

    if (score.currentHealth !== undefined) {
      this.dom.updateHealth(score.currentHealth);
    }

    if (score.time !== undefined) {
      this.syncSongTime(score.time);
      if (this.isGamePlaying) {
        this.startProgressLoop();
      }
    }
  }

  private resolveCoverSource(cover: string | undefined): string {
    const value = String(cover ?? '').trim();

    if (!value) {
      return PLACEHOLDER_COVER;
    }

    if (/^(data:image\/|https?:\/\/)/i.test(value)) {
      return value;
    }

    return `data:image/png;base64,${value}`;
  }

  private async fetchBSR(hash: string): Promise<void> {
    const retryKey = `bsr:${hash}`;
    try {
      this.dom.updateBsrLine('BSR: Loading...', '');
      const data = await this.beatleader.fetchBsr(hash);
      this.cancelLocalApiProxyRetry(retryKey);
      const dateText = data.uploaded ? new Date(data.uploaded).toLocaleDateString() : '';
      this.dom.updateBsrLine(`BSR: ${data.id ?? 'N/A'}`, dateText);
      if (this.config.gameDataSource === 'data-puller' && this.state.ui().playingActive &&
          this.currentMapHash.toLowerCase() === hash.toLowerCase() && this.state.song().coverSrc === PLACEHOLDER_COVER) {
        const cover = Array.isArray(data.versions)
          ? data.versions.find((version) => typeof version?.hash === 'string' && version.hash.toLowerCase() === hash.toLowerCase())?.coverURL
          : undefined;
        if (typeof cover === 'string' && /^https:\/\//i.test(cover)) {
          this.state.patchSong({ coverSrc: cover });
        }
      }
    } catch (error) {
      if (this.isLocalApiProxyUnavailable(error)) {
        this.debug.show('BSOverlayProxy unavailable. BSR request skipped.', this.config.showDebugUI);
        this.scheduleLocalApiProxyRetry(retryKey, () => {
          if (this.currentMapHash === hash) {
            void this.fetchBSR(hash);
          }
        });
        return;
      }
      this.cancelLocalApiProxyRetry(retryKey);
      this.dom.updateBsrLine('BSR: N/A', '');
    }
  }

  private requestBeatleaderRefresh(reason: string): void {
    if (!this.shouldShowBeatLeaderMenu()) {
      this.debug.show(`BL refresh skipped: hidden (${reason})`, this.config.showDebugUI);
      return;
    }

    if (this.isFetchingBL) {
      this.pendingBeatleaderRefresh = true;
      this.debug.show(`BL refresh queued: ${reason}`, this.config.showDebugUI);
      return;
    }

    void this.fetchBL(reason);
  }

  private requestBeatleaderNextRanksRefresh(reason: string): void {
    if (!this.shouldShowBeatLeaderMenu()) {
      this.debug.show(`BL next ranks refresh skipped: hidden (${reason})`, this.config.showDebugUI);
      return;
    }

    if (this.isFetchingBL) {
      this.pendingBeatleaderNextRanksRefresh = true;
      this.debug.show(`BL next ranks refresh queued: ${reason}`, this.config.showDebugUI);
      return;
    }

    void this.fetchBeatleaderNextRanks(reason);
  }

  private requestScoreSaberRefresh(reason: string): void {
    if (!this.shouldShowScoreSaberMenu()) {
      this.debug.show(`SS refresh skipped: hidden (${reason})`, this.config.showDebugUI);
      return;
    }

    if (this.isFetchingSS) {
      this.scheduleLocalApiProxyRetry('ss-profile', () => this.requestScoreSaberRefresh(reason));
      return;
    }

    void this.fetchSS();
  }

  private async fetchBL(reason = 'manual'): Promise<void> {
    if (!this.shouldShowBeatLeaderMenu()) {
      return;
    }

    this.isFetchingBL = true;
    this.debug.show(`BL refresh started: ${reason}`, this.config.showDebugUI);

    try {
      const result = await this.beatleader.fetchPlayer(this.config.blId, this.config.resolvedBlId, this.config.resolvedBlQuery, {
        includeGlobal: this.config.showBLNextGlobal,
        includeRegion: this.config.showBLNextRegion,
        includeFriends: false
      });

      if (!result.player?.name) {
        throw new Error('Player not found');
      }

      this.cancelLocalApiProxyRetry('bl-profile');
      this.config = {
        ...this.config,
        resolvedBlId: result.resolvedBlId,
        resolvedBlQuery: result.resolvedBlQuery
      };
      this.configService.setConfig(this.config);
      this.configService.persistConfig();

      this.dom.renderBLPlayer(result.player, result.details, this.config);
      this.showBeatleaderDetailsDebug(result.details);

      if (result.bestMatchName) {
        this.debug.show(`BL best match: ${result.bestMatchName}`, this.config.showDebugUI);
      }

      this.debug.show('BL Profile Loaded Successfully!', this.config.showDebugUI);
    } catch (error) {
      const message = this.describeError(error);
      if (message === 'Player not found') {
        this.cancelLocalApiProxyRetry('bl-profile');
        this.dom.resetBLDisplay(this.config.lang, 'profileNotFound');
      } else if (this.isLocalApiProxyUnavailable(error)) {
        this.debug.show(`BL local proxy unavailable: ${message}`, this.config.showDebugUI);
        this.scheduleLocalApiProxyRetry('bl-profile', () => this.requestBeatleaderRefresh('local-proxy-retry'));
      } else {
        this.cancelLocalApiProxyRetry('bl-profile');
        this.dom.setBLStatus(this.config.lang, 'profileLoadError');
      }
      this.debug.show(`BL Error: ${message}`, this.config.showDebugUI);
    } finally {
      this.isFetchingBL = false;
      this.flushPendingBeatleaderRefresh();
    }
  }

  private async fetchBeatleaderNextRanks(reason: string): Promise<void> {
    const player = this.dom.getBeatleaderPlayer();

    if (!player) {
      this.requestBeatleaderRefresh(`${reason}-profile-missing`);
      return;
    }

    this.isFetchingBL = true;
    this.debug.show(`BL next ranks refresh started: ${reason}`, this.config.showDebugUI);

    try {
      const details = await this.beatleader.fetchPlayerDetails(player, {
        includeGlobal: this.config.showBLNextGlobal,
        includeRegion: this.config.showBLNextRegion,
        includeFriends: false
      });
      this.cancelLocalApiProxyRetry('bl-next-ranks');
      this.dom.renderBLDetails(details, this.config);
      this.showBeatleaderDetailsDebug(details);
      this.debug.show('BL next ranks loaded successfully', this.config.showDebugUI);
    } catch (error) {
      const message = this.describeError(error);
      if (this.isLocalApiProxyUnavailable(error)) {
        this.debug.show(`BL next ranks local proxy unavailable: ${message}`, this.config.showDebugUI);
        this.scheduleLocalApiProxyRetry('bl-next-ranks', () => this.requestBeatleaderNextRanksRefresh('local-proxy-retry'));
      } else {
        this.cancelLocalApiProxyRetry('bl-next-ranks');
        this.debug.show(`BL next ranks error: ${message}`, this.config.showDebugUI);
      }
    } finally {
      this.isFetchingBL = false;
      this.flushPendingBeatleaderRefresh();
    }
  }

  private flushPendingBeatleaderRefresh(): void {
    if (this.pendingBeatleaderRefresh) {
      this.pendingBeatleaderRefresh = false;
      this.pendingBeatleaderNextRanksRefresh = false;
      window.setTimeout(() => this.requestBeatleaderRefresh('queued-score-event'), OverlayFacadeService.BEATLEADER_QUEUED_REFRESH_DELAY_MS);
      return;
    }

    if (this.pendingBeatleaderNextRanksRefresh) {
      this.pendingBeatleaderNextRanksRefresh = false;
      window.setTimeout(
        () => this.requestBeatleaderNextRanksRefresh('queued-next-ranks'),
        OverlayFacadeService.BEATLEADER_QUEUED_REFRESH_DELAY_MS
      );
    }
  }

  private showBeatleaderDetailsDebug(details: BeatleaderPlayerOverlayDetails): void {
    if (details.global.status === 'failed') {
      this.debug.show('BL Next Global load failed', this.config.showDebugUI);
    }

    if (details.region.status === 'failed') {
      this.debug.show('BL Next Region load failed', this.config.showDebugUI);
    }
  }

  private async fetchSS(): Promise<void> {
    if (!this.shouldShowScoreSaberMenu() || this.isFetchingSS) {
      return;
    }

    this.isFetchingSS = true;

    try {
      const result = await this.scoresaber.fetchPlayer(this.config.ssId, this.config.resolvedSsId, this.config.resolvedSsQuery);

      if (!result.player?.name) {
        throw new Error('Player not found');
      }

      this.cancelLocalApiProxyRetry('ss-profile');
      this.config = {
        ...this.config,
        resolvedSsId: result.resolvedSsId,
        resolvedSsQuery: result.resolvedSsQuery
      };
      this.configService.setConfig(this.config);
      this.configService.persistConfig();

      this.dom.renderSSPlayer(result.player);

      if (result.bestMatchName) {
        this.debug.show(`SS best match: ${result.bestMatchName}`, this.config.showDebugUI);
      }

      this.debug.show('SS Profile Loaded Successfully!', this.config.showDebugUI);
    } catch (error) {
      const message = this.describeError(error);
      if (message === 'Player not found') {
        this.cancelLocalApiProxyRetry('ss-profile');
        this.dom.resetSSDisplay(this.config.lang, 'profileNotFound');
      } else if (this.isLocalApiProxyUnavailable(error)) {
        this.debug.show(`SS local proxy unavailable: ${message}`, this.config.showDebugUI);
        this.scheduleLocalApiProxyRetry('ss-profile', () => this.requestScoreSaberRefresh('local-proxy-retry'));
      } else {
        this.cancelLocalApiProxyRetry('ss-profile');
        this.dom.setSSStatus(this.config.lang, 'profileLoadError');
      }
      this.debug.show(`SS Error: ${message}`, this.config.showDebugUI);
    } finally {
      this.isFetchingSS = false;
    }
  }

  private setMode(mode: ViewMode): void {
    const showRankMenu = this.shouldShowRankMenuNow();

    if (mode === 'playing') {
      this.isGamePlaying = true;
      this.lastTimeAnchorMs = performance.now();
      this.dom.setViewMode('playing', showRankMenu);
      this.dom.setAppVisible(true);
      this.dom.applyLayout(this.config);
      this.startProgressLoop();
      return;
    }

    this.isGamePlaying = false;
    this.stopProgressLoop();
    this.dom.setViewMode('menu', showRankMenu);
    this.dom.setAppVisible(showRankMenu);
    this.dom.applyLayout(this.config);
  }

  private startBeatleaderProfileRefreshInterval(): void {
    this.stopBeatleaderProfileRefreshInterval();

    if (!this.shouldUseBeatleaderProfileRefreshInterval()) {
      return;
    }

    this.beatleaderProfileRefreshInterval = window.setInterval(() => {
      this.requestBeatleaderRefresh('interval');
    }, this.getProfileRefreshIntervalMs(this.config.blProfileRefreshMinutes));
  }

  private stopBeatleaderProfileRefreshInterval(): void {
    if (this.beatleaderProfileRefreshInterval === null) {
      return;
    }

    window.clearInterval(this.beatleaderProfileRefreshInterval);
    this.beatleaderProfileRefreshInterval = null;
  }

  private startScoresaberProfileRefreshInterval(): void {
    this.stopScoresaberProfileRefreshInterval();

    if (!this.shouldShowScoreSaberMenu()) {
      return;
    }

    this.scoresaberProfileRefreshInterval = window.setInterval(() => {
      void this.fetchSS();
    }, this.getProfileRefreshIntervalMs(this.config.ssProfileRefreshMinutes));
  }

  private stopScoresaberProfileRefreshInterval(): void {
    if (this.scoresaberProfileRefreshInterval === null) {
      return;
    }

    window.clearInterval(this.scoresaberProfileRefreshInterval);
    this.scoresaberProfileRefreshInterval = null;
  }

  private getProfileRefreshIntervalMs(minutes: number): number {
    return this.configService.normalizeProfileRefreshMinutes(minutes) * OverlayFacadeService.MINUTE_MS;
  }

  private resetMapOverlayState(): void {
    this.isGamePlaying = false;
    this.stopProgressLoop();
    this.duration = 0;
    this.lastKnownSongTime = 0;
    this.lastTimeAnchorMs = 0;
    this.mapTimeMultiplier = 1;
    this.currentMapHash = '';
    this.currentMapDifficulty = '';
    this.currentMapMode = '';
    this.lastMapRatingsKey = '';
    this.lastSsStarsKey = '';
    this.clearLocalApiProxyMapRetries();
    this.dom.resetGameOverlay(this.config.lang);
    this.dom.resetMapRatings();
    this.dom.resetSSStars();
    this.dom.applyModules(this.config);
  }

  private shouldShowBeatLeaderMenu(): boolean {
    return this.config.showBL && this.config.blId.trim().length > 0;
  }

  private shouldShowScoreSaberMenu(): boolean {
    return this.config.showSS && this.config.ssId.trim().length > 0;
  }

  private shouldUseBeatleaderScoresSocket(): boolean {
    return this.shouldShowBeatLeaderMenu() && this.config.blProfileRefreshStrategy === 'score';
  }

  private shouldUseBeatleaderProfileRefreshInterval(): boolean {
    return this.shouldShowBeatLeaderMenu() && this.config.blProfileRefreshStrategy === 'interval';
  }

  private shouldShowRankMenu(): boolean {
    return this.shouldShowBeatLeaderMenu() || this.shouldShowScoreSaberMenu();
  }

  private shouldShowRankMenuNow(): boolean {
    return this.shouldShowRankMenu() && (this.config.showProfileAlways !== false || this.isWsConnected);
  }

  private matchesConfiguredBeatleaderPlayer(payload: unknown): boolean {
    const configuredIds = this.getConfiguredBeatleaderPlayerIds();
    const payloadIds = this.getBeatleaderSocketPayloadPlayerIds(payload);

    if (payloadIds.some((id) => configuredIds.has(id))) {
      return true;
    }

    return false;
  }

  private logBeatleaderScoresMessageDebug(payload: unknown, matched: boolean): void {
    if (!this.config.showDebugUI) {
      return;
    }

    console.debug('[BS Overlay] BL score socket message', {
      matched,
      configuredIds: Array.from(this.getConfiguredBeatleaderPlayerIds()),
      payloadIds: this.getBeatleaderSocketPayloadPlayerIds(payload),
      payload
    });
  }

  private getConfiguredBeatleaderPlayerIds(): Set<string> {
    return new Set(
      [this.config.blId, this.config.resolvedBlId].filter((value) => this.isNumericPlayerId(value)).map((value) => value.trim())
    );
  }

  private getBeatleaderSocketPayloadPlayerIds(payload: unknown): string[] {
    if (!this.isRecord(payload)) {
      return [];
    }

    const player = this.isRecord(payload['player']) ? payload['player'] : null;
    return [payload['playerId'], player?.['id']]
      .map((value) => this.normalizePlayerId(value))
      .filter((value) => value.length > 0);
  }

  private isNumericPlayerId(value: string): boolean {
    return /^\d+$/.test(value.trim());
  }

  private normalizePlayerId(value: unknown): string {
    if (typeof value === 'string') {
      return value.trim();
    }

    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }

    return '';
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private syncSongTime(timeSec: number): void {
    const safeTime = Math.max(0, Number(timeSec) || 0);
    this.lastKnownSongTime = safeTime;
    this.lastTimeAnchorMs = performance.now();

    if (this.duration > 0) {
      this.dom.renderProgress(safeTime, this.duration);
    }
  }

  private startProgressLoop(): void {
    if (this.progressRafId !== null) {
      return;
    }

    const tick = () => {
      this.progressRafId = null;

      if (!this.isGamePlaying || !(this.duration > 0)) {
        return;
      }

      const now = performance.now();
      const elapsedSec = Math.max(0, (now - this.lastTimeAnchorMs) / 1000);
      const predictedTime = this.lastKnownSongTime + elapsedSec * this.mapTimeMultiplier;
      this.dom.renderProgress(predictedTime, this.duration);
      this.progressRafId = requestAnimationFrame(tick);
    };

    this.progressRafId = requestAnimationFrame(tick);
  }

  private stopProgressLoop(): void {
    if (this.progressRafId !== null) {
      cancelAnimationFrame(this.progressRafId);
      this.progressRafId = null;
    }
  }

  private escapeHtml(value: unknown): string {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private normalizeCharacteristic(value: string): string {
    return String(value ?? '').toLowerCase().replace(/\s+/g, '');
  }

  private getCharacteristicIconSvg(characteristic: string): string {
    const normalized = this.normalizeCharacteristic(characteristic);
    const icons: Record<string, string> = {
      standard: '<svg class="difficulty-char-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13L7 9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M9 7L13 3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M2.4 13.6l1.3-1.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M12.3 3.7l1.3-1.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M3 3l10 10" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M2.3 2.3l1.5 1.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M12.2 12.2l1.5 1.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
      onesaber: '<svg class="difficulty-char-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13L13 3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M2.2 13.8l1.5-1.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M12.3 3.7l1.5-1.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
      lawless: '<svg class="difficulty-char-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.2 6.3c0-.8.6-1.5 1.4-1.5.6 0 1.1.3 1.4.8.3-.5.8-.8 1.4-.8.8 0 1.4.7 1.4 1.5 0 .5-.2.9-.6 1.2v1c0 1.9-1.6 3.5-3.6 3.5S4.8 10.4 4.8 8.5v-1c-.4-.3-.6-.7-.6-1.2Z" fill="currentColor"/><circle cx="6.5" cy="7.5" r="0.8" fill="#0b0b10"/><circle cx="9.5" cy="7.5" r="0.8" fill="#0b0b10"/><path d="M7.1 9.5 8 10.4l.9-.9" stroke="#0b0b10" stroke-width="0.9" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    };

    return icons[normalized] || '';
  }

  private formatCharacteristicBadge(characteristic: string): string {
    const icon = this.getCharacteristicIconSvg(characteristic);
    return icon || `<span class="difficulty-text">${this.escapeHtml(characteristic)}</span>`;
  }

  private formatDifficultyLabel(difficulty: string): string {
    return String(difficulty ?? '')
      .replace(/^ExpertPlus$/i, 'Expert+')
      .replace(/^Expert Plus$/i, 'Expert+');
  }

  private formatDifficultyDisplay(characteristic: string, difficulty: string): string {
    const safeDifficulty = this.escapeHtml(this.formatDifficultyLabel(difficulty));
    const characteristicPart = this.formatCharacteristicBadge(characteristic);
    return `<span class="difficulty-badge" title="${this.escapeHtml(characteristic)} ${safeDifficulty}">${characteristicPart}<span class="difficulty-text">${safeDifficulty}</span></span>`;
  }

  private getGrade(acc: number): { grade: string; color: string } {
    let grade = 'E';
    if (acc >= 0.9) grade = 'SS';
    else if (acc >= 0.8) grade = 'S';
    else if (acc >= 0.65) grade = 'A';
    else if (acc >= 0.5) grade = 'B';
    else if (acc >= 0.35) grade = 'C';
    else if (acc >= 0.2) grade = 'D';

    let color = '#e0e0e0';
    if (acc >= 0.95) color = '#b046ff';
    else if (acc >= 0.9) color = '#ff3b3b';
    else if (acc >= 0.85) color = '#ff9800';
    else if (acc >= 0.8) color = '#00e5ff';
    else if (acc >= 0.7) color = '#39ff14';

    return { grade, color };
  }

  private getDifficultyStyle(diff: string): { color: string; shadow: string } {
    const value = String(diff || '').toLowerCase();
    if (value.includes('easy')) return { color: '#3cb371', shadow: 'rgba(60, 179, 113, 0.5)' };
    if (value.includes('normal')) return { color: '#59b0f4', shadow: 'rgba(89, 176, 244, 0.5)' };
    if (value.includes('hard')) return { color: '#ff9800', shadow: 'rgba(255, 152, 0, 0.5)' };
    if (value.includes('expert+') || value.includes('expertplus')) return { color: '#8f48db', shadow: 'rgba(143, 72, 219, 0.5)' };
    if (value.includes('expert')) return { color: '#e53935', shadow: 'rgba(229, 57, 53, 0.5)' };
    return { color: '#fff', shadow: 'rgba(255, 255, 255, 0.5)' };
  }

  private describeError(error: unknown): string {
    if (error instanceof Error && error.message) {
      return error.message;
    }

    if (typeof error === 'string' && error) {
      return error;
    }

    return 'Unknown error';
  }

  private isLocalApiProxyUnavailable(error: unknown): boolean {
    return this.config.useLocalApiProxy && error instanceof LocalApiProxyUnavailableError;
  }

  private async refreshCurrentMapRatings(force: boolean = false): Promise<void> {
    if (!this.config.showMapRatings || !this.config.showCover) {
      return;
    }

    if (!this.currentMapHash || !this.currentMapDifficulty || !this.currentMapMode) {
      this.lastMapRatingsKey = '';
      this.dom.resetMapRatings();
      return;
    }

    const lookupKey = `${this.currentMapHash}|${this.currentMapDifficulty}|${this.currentMapMode}`;
    const retryKey = `bl-map-ratings:${lookupKey}`;
    const ratingsState = this.state.mapRatings().blState;
    const hasCachedResult = ratingsState === 'ready' || ratingsState === 'missing';

    if (!force && this.lastMapRatingsKey === lookupKey && hasCachedResult) {
      return;
    }

    const cachedRatings = this.getCachedMapRatings(lookupKey);
    if (cachedRatings !== undefined) {
      this.lastMapRatingsKey = lookupKey;

      if (cachedRatings === null) {
        this.dom.setMapRatingsUnavailable();
        return;
      }

      this.dom.renderMapRatings(cachedRatings, this.config);
      this.cancelLocalApiProxyRetry(retryKey);
      return;
    }

    this.lastMapRatingsKey = lookupKey;
    this.dom.resetMapRatings();

    let ratings: BeatleaderMapRatings | null;
    try {
      ratings = await this.beatleader.fetchMapRatings(this.currentMapHash, this.currentMapDifficulty, this.currentMapMode);
      this.cancelLocalApiProxyRetry(retryKey);
    } catch (error) {
      if (this.lastMapRatingsKey === lookupKey) {
        this.lastMapRatingsKey = '';
      }
      if (this.isLocalApiProxyUnavailable(error)) {
        this.debug.show('BSOverlayProxy unavailable. BL map ratings request skipped.', this.config.showDebugUI);
        this.scheduleLocalApiProxyRetry(retryKey, () => {
          if (this.getCurrentMapLookupKey() === lookupKey) {
            void this.refreshCurrentMapRatings(true);
          }
        });
        return;
      }
      this.cancelLocalApiProxyRetry(retryKey);
      this.dom.resetMapRatings();
      return;
    }

    if (this.lastMapRatingsKey !== lookupKey) {
      return;
    }

    this.setCachedMapRatings(lookupKey, ratings);

    if (!ratings) {
      this.dom.setMapRatingsUnavailable();
      return;
    }

    this.dom.renderMapRatings(ratings, this.config);
  }

  private async refreshCurrentScoreSaberStars(force: boolean = false): Promise<void> {
    if (!this.config.showSSStars || !this.config.showCover) {
      return;
    }

    if (!this.currentMapHash || !this.currentMapDifficulty || !this.currentMapMode) {
      this.lastSsStarsKey = '';
      this.dom.resetSSStars();
      return;
    }

    const lookupKey = `${this.currentMapHash}|${this.currentMapDifficulty}|${this.currentMapMode}`;
    const retryKey = `ss-stars:${lookupKey}`;
    const starsState = this.state.mapRatings().ssState;
    const hasCachedResult = starsState === 'ready' || starsState === 'missing';

    if (!force && this.lastSsStarsKey === lookupKey && hasCachedResult) {
      return;
    }

    const cachedStars = this.getCachedSsStars(lookupKey);
    if (cachedStars !== undefined) {
      this.lastSsStarsKey = lookupKey;

      if (cachedStars === null) {
        this.dom.setSSStarsUnavailable();
        return;
      }

      this.dom.renderSSStars(cachedStars, this.config);
      this.cancelLocalApiProxyRetry(retryKey);
      return;
    }

    this.lastSsStarsKey = lookupKey;
    this.dom.resetSSStars();

    let stars: number | null;
    try {
      stars = await this.scoresaber.fetchMapStars(this.currentMapHash, this.currentMapDifficulty, this.currentMapMode);
      this.cancelLocalApiProxyRetry(retryKey);
    } catch (error) {
      if (this.lastSsStarsKey === lookupKey) {
        this.lastSsStarsKey = '';
      }
      if (this.isLocalApiProxyUnavailable(error)) {
        this.debug.show('BSOverlayProxy unavailable. SS stars request skipped.', this.config.showDebugUI);
        this.scheduleLocalApiProxyRetry(retryKey, () => {
          if (this.getCurrentMapLookupKey() === lookupKey) {
            void this.refreshCurrentScoreSaberStars(true);
          }
        });
        return;
      }
      this.cancelLocalApiProxyRetry(retryKey);
      this.dom.resetSSStars();
      return;
    }

    if (this.lastSsStarsKey !== lookupKey) {
      return;
    }

    this.setCachedSsStars(lookupKey, stars);

    if (stars === null) {
      this.dom.setSSStarsUnavailable();
      return;
    }

    this.dom.renderSSStars(stars, this.config);
  }

  private getCachedMapRatings(lookupKey: string): BeatleaderMapRatings | null | undefined {
    const cached = this.mapRatingsCache.get(lookupKey);
    if (cached === undefined) {
      return undefined;
    }

    this.mapRatingsCache.delete(lookupKey);
    this.mapRatingsCache.set(lookupKey, cached);
    return cached;
  }

  private setCachedMapRatings(lookupKey: string, ratings: BeatleaderMapRatings | null): void {
    if (this.mapRatingsCache.has(lookupKey)) {
      this.mapRatingsCache.delete(lookupKey);
    }

    this.mapRatingsCache.set(lookupKey, ratings);

    if (this.mapRatingsCache.size <= OverlayFacadeService.MAP_RATINGS_CACHE_LIMIT) {
      return;
    }

    const oldestKey = this.mapRatingsCache.keys().next().value;
    if (oldestKey) {
      this.mapRatingsCache.delete(oldestKey);
    }
  }

  private getCachedSsStars(lookupKey: string): number | null | undefined {
    const cached = this.ssStarsCache.get(lookupKey);
    if (cached === undefined) {
      return undefined;
    }

    this.ssStarsCache.delete(lookupKey);
    this.ssStarsCache.set(lookupKey, cached);
    return cached;
  }

  private setCachedSsStars(lookupKey: string, stars: number | null): void {
    if (this.ssStarsCache.has(lookupKey)) {
      this.ssStarsCache.delete(lookupKey);
    }

    this.ssStarsCache.set(lookupKey, stars);

    if (this.ssStarsCache.size <= OverlayFacadeService.MAP_RATINGS_CACHE_LIMIT) {
      return;
    }

    const oldestKey = this.ssStarsCache.keys().next().value;
    if (oldestKey) {
      this.ssStarsCache.delete(oldestKey);
    }
  }
}
