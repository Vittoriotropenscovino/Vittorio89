/**
 * TravelSphere - EarthGlobe Component
 * Globo 3D futuristico: hex/wireframe holografico con animazioni attraenti
 * Fog of War: paesi visitati illuminati, non visitati spenti
 * Supercluster: clustering dinamico stile Google Maps
 * Flythrough: animazione camera attraverso itinerari
 */

import React, { useRef, useEffect, useCallback, useMemo, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Platform, AppState } from 'react-native';
import { WebView } from 'react-native-webview';
import { Asset } from 'expo-asset';
import * as FileSystem from 'expo-file-system/legacy';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { EarthGlobeProps, Trip, ClusteredPin } from '../types';
import { useApp } from '../contexts/AppContext';
import { shapelessCountryPoints, globeTargetFor } from '../utils/countryPicker';

// Globe HTML and vendor libraries loaded from asset files
// eslint-disable-next-line @typescript-eslint/no-var-requires
const globeHtmlModule = require('../../assets/globe.html');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const topojsonModule = require('../../assets/vendor/topojson-client.min.txt');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const globeGlModule = require('../../assets/vendor/globe.gl.min.txt');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const countriesModule = require('../../assets/vendor/countries-110m.txt');

let globeHtmlCache: string | null = null;

async function loadAssetString(module: number): Promise<string> {
  try {
    const asset = Asset.fromModule(module);
    await asset.downloadAsync();
    if (asset.localUri) {
      return await FileSystem.readAsStringAsync(asset.localUri);
    }
  } catch (e) {
    console.warn('Failed to load asset:', e);
  }
  return '';
}

async function loadGlobeHtml(): Promise<string> {
  if (globeHtmlCache) return globeHtmlCache;
  try {
    const html = await loadAssetString(globeHtmlModule);
    if (!html) return '';

    // Load vendor scripts in parallel
    const [topojsonJs, globeGlJs, countriesJson] = await Promise.all([
      loadAssetString(topojsonModule),
      loadAssetString(globeGlModule),
      loadAssetString(countriesModule),
    ]);

    // Build inline vendor script block
    let vendorBlock = '';
    if (topojsonJs) {
      vendorBlock += `<script>${topojsonJs}</script>\n`;
    }
    if (globeGlJs) {
      vendorBlock += `<script>${globeGlJs}</script>\n`;
    }
    if (countriesJson) {
      vendorBlock += `<script>window.__COUNTRIES_DATA=${countriesJson};</script>\n`;
    }

    // Inject vendor scripts before the main script in the HTML
    // Insert right after the placeholder comment, or before the first <script> tag
    let injectedHtml = html;
    if (vendorBlock) {
      const placeholder = '// <!--VENDOR_SCRIPTS_PLACEHOLDER-->';
      const placeholderIdx = html.indexOf(placeholder);
      if (placeholderIdx !== -1) {
        // Find the <script> tag containing the placeholder and insert vendor scripts before it
        const scriptOpenIdx = html.lastIndexOf('<script>', placeholderIdx);
        if (scriptOpenIdx !== -1) {
          injectedHtml = html.slice(0, scriptOpenIdx) + vendorBlock + html.slice(scriptOpenIdx);
        }
      }
    }

    globeHtmlCache = injectedHtml;
    return injectedHtml;
  } catch (e) {
    console.error('Failed to load globe HTML asset:', e);
  }
  return '';
}

// CDN origins kept for fallback if local vendor files fail to load
const ORIGIN_WHITELIST = ['https://unpkg.com', 'https://cdn.jsdelivr.net', 'about:*'];

const READY_TIMEOUT_MS = 15000;

/**
 * 1.4.1: the black globe. Once, back from ~16 s in the background, the globe
 * stayed black: the page had lost its graphics (WebGL context) or the WebView's
 * page process had been closed by the system. Now the page is loaded again when:
 * - the page says its graphics are lost ('contextLost');
 * - Android closes the page process (onRenderProcessGone), iOS likewise;
 * - back in the foreground, the page does not answer a check from a drawing
 *   frame within PONG_TIMEOUT_MS, or answers that its graphics are lost.
 * At most MAX_RELOADS in RELOAD_WINDOW_MS: after that the usual "try again"
 * message is shown instead of reloading forever.
 */
const PING_DELAY_MS = 800;
const PONG_TIMEOUT_MS = 6000;
const MAX_RELOADS = 3;
const RELOAD_WINDOW_MS = 60000;

function EarthGlobe({ trips, clusteredPins, onPinClick, onCountryClick, targetCoordinates, homeLocation, itineraries, showTravelLines, visitedCountries, flythroughStops, selectedTripId, recenterOn }: EarthGlobeProps) {
  const { t } = useApp();
  const webViewRef = useRef<WebView>(null);
  const isReady = useRef(false);
  const pendingPins = useRef<ClusteredPin[] | null>(null);
  const clusteredPinsRef = useRef<ClusteredPin[]>(clusteredPins);
  const tripsRef = useRef<Trip[]>(trips);
  const onCountryClickRef = useRef(onCountryClick);
  onCountryClickRef.current = onCountryClick;
  const [globeHtml, setGlobeHtml] = useState<string | null>(globeHtmlCache);
  const [globeReady, setGlobeReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const readyTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // 1.4.1: changing the key mounts a brand-new WebView (see remountGlobe).
  const [webViewKey, setWebViewKey] = useState(0);
  const reloadTimes = useRef<number[]>([]);
  const pingTimer = useRef<NodeJS.Timeout | null>(null);
  const pongTimer = useRef<NodeJS.Timeout | null>(null);
  const pingId = useRef(0);
  const reloadWhenBack = useRef(false);

  // Keep refs in sync so message handler always has latest data
  useEffect(() => { clusteredPinsRef.current = clusteredPins; }, [clusteredPins]);
  useEffect(() => { tripsRef.current = trips; }, [trips]);

  // Load HTML from asset on mount
  useEffect(() => {
    if (!globeHtml) {
      loadGlobeHtml().then((html) => {
        if (html) setGlobeHtml(html);
      });
    }
  }, [globeHtml]);

  // Timeout: if WebView doesn't send "ready" within 15s, show error
  const armReadyTimeout = useCallback(() => {
    if (readyTimeoutRef.current) clearTimeout(readyTimeoutRef.current);
    readyTimeoutRef.current = setTimeout(() => {
      if (!isReady.current) {
        setLoadError(true);
        console.error('[TravelSphere] Globe WebView failed to load within 15s');
      }
    }, READY_TIMEOUT_MS);
  }, []);

  useEffect(() => {
    armReadyTimeout();
    return () => {
      if (readyTimeoutRef.current) clearTimeout(readyTimeoutRef.current);
    };
  }, [armReadyTimeout]);

  const clearPing = useCallback(() => {
    if (pingTimer.current) clearTimeout(pingTimer.current);
    if (pongTimer.current) clearTimeout(pongTimer.current);
    pingTimer.current = null;
    pongTimer.current = null;
  }, []);

  // 1.4.1: a brand-new WebView (a reload is not enough when the page process is
  // gone). The trips, countries and settings are sent again on 'ready'.
  const freshWebView = useCallback(() => {
    clearPing();
    isReady.current = false;
    setGlobeReady(false);
    setLoadError(false);
    pendingPins.current = clusteredPinsRef.current;
    setWebViewKey((k) => k + 1);
    armReadyTimeout();
  }, [armReadyTimeout, clearPing]);

  // Automatic reload (black globe), limited so that it can never loop.
  const remountGlobe = useCallback((why: string) => {
    const now = Date.now();
    reloadTimes.current = reloadTimes.current.filter((at) => now - at < RELOAD_WINDOW_MS);
    if (reloadTimes.current.length >= MAX_RELOADS) {
      console.warn('[TravelSphere] globe keeps failing, asking the user:', why);
      clearPing();
      setLoadError(true);
      return;
    }
    reloadTimes.current.push(now);
    console.warn('[TravelSphere] globe reloaded:', why);
    freshWebView();
  }, [freshWebView, clearPing]);

  // In the background a new page could lose its graphics again: wait until the
  // app is back in the foreground.
  const reloadSoon = useCallback((why: string) => {
    if (AppState.currentState === 'active') remountGlobe(why);
    else reloadWhenBack.current = true;
  }, [remountGlobe]);

  const retryLoad = useCallback(() => {
    reloadTimes.current = [];
    freshWebView();
  }, [freshWebView]);

  const webViewSource = useMemo(() => {
    if (!globeHtml) return null;
    return { html: globeHtml, baseUrl: 'https://unpkg.com' };
  }, [globeHtml]);

  const sendToWebView = useCallback((data: Record<string, unknown>) => {
    if (!webViewRef.current) return;
    const json = JSON.stringify(data);
    webViewRef.current.injectJavaScript(
      `try{handleMessageFromRN(${JSON.stringify(json)});}catch(e){}true;`
    );
  }, []);

  // 1.4.0: the globe box changes size (portrait 58% / landscape full screen, and
  // on rotation). The globe page sizes itself from window.innerWidth/innerHeight
  // and its own 'resize' listener; when the WebView is laid out after the page
  // has started (cold start in portrait) that event never comes and the globe
  // stays black. So every time the box is laid out, and when the page is ready,
  // the page is told to measure itself again (now and once more a moment later).
  const refit = useCallback(() => {
    const js = "try{window.dispatchEvent(new Event('resize'));}catch(e){}true;";
    webViewRef.current?.injectJavaScript(js);
    setTimeout(() => webViewRef.current?.injectJavaScript(js), 400);
  }, []);

  // 1.4.1: back in the foreground, measure again and check that the page still
  // draws (see the note on PING_DELAY_MS). Not while it is still starting.
  useEffect(() => {
    let wasAway = false;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        wasAway = true;
        clearPing();
        return;
      }
      if (state !== 'active') return;
      if (reloadWhenBack.current) {
        reloadWhenBack.current = false;
        wasAway = false;
        remountGlobe('graphics lost in the background');
        return;
      }
      if (!wasAway) return;
      wasAway = false;
      clearPing();
      pingTimer.current = setTimeout(() => {
        if (!isReady.current) return;
        refit();
        const id = ++pingId.current;
        sendToWebView({ type: 'ping', id });
        pongTimer.current = setTimeout(() => remountGlobe('no answer after the background'), PONG_TIMEOUT_MS);
      }, PING_DELAY_MS);
    });
    return () => {
      sub.remove();
      clearPing();
    };
  }, [refit, sendToWebView, remountGlobe, clearPing]);

  const pinData = useCallback((pins: ClusteredPin[]) => pins.map((p) => ({
    id: p.id,
    latitude: p.latitude,
    longitude: p.longitude,
    isWishlist: p.isWishlist,
    isCluster: p.isCluster,
    clusterCount: p.tripIds.length,
    showArc: p.showArc,
    label: p.title,
  })), []);

  const itineraryData = useCallback((pins: ClusteredPin[]) =>
    (itineraries || []).map((it) => {
      const stops: { lat: number; lng: number }[] = [];
      const seen = new Set<string>();
      for (const tripId of it.tripIds) {
        const cluster = pins.find((c) => c.tripIds.indexOf(tripId) !== -1);
        if (!cluster || seen.has(cluster.id)) continue;
        seen.add(cluster.id);
        stops.push({ lat: cluster.latitude, lng: cluster.longitude });
      }
      return { id: it.id, name: it.name, stops };
    }),
  [itineraries]);

  useEffect(() => {
    const pd = pinData(clusteredPins);
    const itinData = itineraryData(clusteredPins);
    if (isReady.current) {
      sendToWebView({ type: 'updateTrips', trips: pd, itineraries: itinData });
    } else {
      pendingPins.current = clusteredPins;
    }
  }, [clusteredPins, itineraryData, sendToWebView, pinData]);

  useEffect(() => {
    if (isReady.current) {
      sendToWebView({ type: 'updateHome', home: homeLocation || null });
    }
  }, [homeLocation, sendToWebView]);

  useEffect(() => {
    if (isReady.current) {
      sendToWebView({ type: 'updateTravelLines', show: showTravelLines !== false });
    }
  }, [showTravelLines, sendToWebView]);

  // Fog of War - update visited countries
  useEffect(() => {
    if (isReady.current && visitedCountries) {
      sendToWebView({ type: 'updateVisitedCountries', countries: visitedCountries, points: shapelessCountryPoints(visitedCountries) });
    }
  }, [visitedCountries, sendToWebView]);

  useEffect(() => {
    if (targetCoordinates && isReady.current) {
      sendToWebView({ type: 'flyTo', lat: targetCoordinates.latitude, lng: targetCoordinates.longitude });
    }
  }, [targetCoordinates, sendToWebView]);

  // Flythrough animation
  useEffect(() => {
    if (flythroughStops && flythroughStops.length >= 2 && isReady.current) {
      sendToWebView({ type: 'flythrough', stops: flythroughStops });
    }
  }, [flythroughStops, sendToWebView]);

  // Clear pin selection highlight when no trip is selected. 1.4.0: and when a
  // trip is closed, back to the normal distance (opening it flew in close; in
  // portrait the globe stayed bigger than its box, under "Menu").
  const prevSelectedTrip = useRef<string | null | undefined>(selectedTripId);
  useEffect(() => {
    if (!selectedTripId && isReady.current) {
      sendToWebView({ type: 'clearSelection' });
      if (prevSelectedTrip.current) sendToWebView({ type: 'zoomHome' });
    }
    prevSelectedTrip.current = selectedTripId;
  }, [selectedTripId, sendToWebView]);

  // 1.4.0: after a change of language (or anything passed as recenterOn) the
  // globe turns back to the visited countries instead of staying wherever the
  // slow automatic rotation took it. Not on the first render.
  const prevRecenter = useRef(recenterOn);
  useEffect(() => {
    if (prevRecenter.current === recenterOn) return;
    prevRecenter.current = recenterOn;
    const target = visitedCountries ? globeTargetFor(visitedCountries) : null;
    if (target && isReady.current) sendToWebView({ type: 'turnTo', lat: target.latitude, lng: target.longitude });
  }, [recenterOn, visitedCountries, sendToWebView]);

  const handleMessage = useCallback(
    (event: { nativeEvent: { data: string } }) => {
      try {
        const data = JSON.parse(event.nativeEvent.data);
        if (data.type === 'ready') {
          if (readyTimeoutRef.current) clearTimeout(readyTimeoutRef.current);
          isReady.current = true;
          refit();
          setGlobeReady(true);
          setLoadError(false);
          const src = pendingPins.current !== null ? pendingPins.current : clusteredPins;
          sendToWebView({
            type: 'updateTrips',
            trips: pinData(src),
            itineraries: itineraryData(src),
          });
          if (homeLocation) {
            sendToWebView({ type: 'updateHome', home: homeLocation });
          }
          sendToWebView({ type: 'updateTravelLines', show: showTravelLines !== false });
          if (visitedCountries) {
            sendToWebView({ type: 'updateVisitedCountries', countries: visitedCountries, points: shapelessCountryPoints(visitedCountries) });
          }
          // 1.3.0: at startup the globe already faces the biggest group of
          // visited countries (same choice as after «Conferma»), instead of a
          // random ocean. No countries: unchanged. The globe is mounted only
          // after the saved data is loaded, so visitedCountries is final here.
          const start = !targetCoordinates && visitedCountries ? globeTargetFor(visitedCountries) : null;
          if (start) {
            sendToWebView({ type: 'setView', lat: start.latitude, lng: start.longitude });
          }
          pendingPins.current = null;
        } else if (data.type === 'pong') {
          if (data.id !== pingId.current) return;
          if (pongTimer.current) clearTimeout(pongTimer.current);
          pongTimer.current = null;
          if (data.lost) remountGlobe('graphics lost (check)');
        } else if (data.type === 'contextLost') {
          reloadSoon('graphics lost');
        } else if (data.type === 'countryClick' && typeof data.code === 'string') {
          onCountryClickRef.current?.(data.code);
        } else if (data.type === 'pinClick') {
          if (Platform.OS !== 'web') {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
          }
          const cluster = clusteredPinsRef.current.find((c) => c.id === data.tripId);
          const allTrips = tripsRef.current;
          if (cluster) {
            const clusterTrips = cluster.tripIds
              .map((id) => allTrips.find((t) => t.id === id))
              .filter((t): t is Trip => t !== undefined);
            if (clusterTrips.length > 0) {
              onPinClick(clusterTrips[0], clusterTrips);
            }
          } else {
            const trip = allTrips.find((t) => t.id === data.tripId);
            if (trip) onPinClick(trip);
          }
        }
      } catch (e) {
        console.warn('[TravelSphere] WebView message parse error:', e);
      }
    },
    [clusteredPins, onPinClick, sendToWebView, homeLocation, showTravelLines, visitedCountries, targetCoordinates, pinData, itineraryData, remountGlobe, reloadSoon]
  );

  useEffect(() => {
    return () => {
      if (webViewRef.current) {
        try {
          webViewRef.current.injectJavaScript(
            `try{handleMessageFromRN('{"type":"cleanup"}')}catch(e){}true;`
          );
        } catch (e) {}
      }
    };
  }, []);

  // Show loading while HTML asset is being loaded
  if (!webViewSource) {
    return (
      <View style={[styles.container, styles.loading]}>
        <ActivityIndicator size="large" color="#60A5FA" />
      </View>
    );
  }

  return (
    <View style={styles.container} onLayout={refit}>
      <WebView
        key={webViewKey}
        ref={webViewRef}
        source={webViewSource}
        style={styles.webview}
        onMessage={handleMessage}
        // 1.4.1: the system closed the page process (black globe): new WebView.
        onRenderProcessGone={() => reloadSoon('page process gone')}
        onContentProcessDidTerminate={() => reloadSoon('page process gone')}
        // emulator test build only: lets the PC inspect the globe page (never in store builds)
        webviewDebuggingEnabled={process.env.EXPO_PUBLIC_ROTAZIONE_LIBERA === '1'}
        javaScriptEnabled
        domStorageEnabled
        originWhitelist={ORIGIN_WHITELIST}
        mixedContentMode="never"
        allowFileAccess={false}
        allowUniversalAccessFromFileURLs={false}
        scrollEnabled={false}
        overScrollMode="never"
        androidLayerType="hardware"
        setBuiltInZoomControls={false}
        setDisplayZoomControls={false}
        nestedScrollEnabled={false}
      />
      {loadError && (
        <View style={styles.globeError}>
          <Ionicons name="globe-outline" size={48} color="#6B7280" />
          <Text style={styles.errorTitle}>{t('globeLoadError')}</Text>
          <Text style={styles.errorSubtitle}>{t('globeLoadErrorHint')}</Text>
          <TouchableOpacity onPress={retryLoad} style={styles.retryButton}>
            <Ionicons name="refresh" size={18} color="#fff" />
            <Text style={styles.retryText}>{t('retry')}</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#050510' },
  webview: { flex: 1, backgroundColor: '#050510' },
  loading: { justifyContent: 'center', alignItems: 'center' },
  globeError: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(5,5,16,0.85)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 40,
    gap: 12,
  },
  errorTitle: { color: '#E5E7EB', fontSize: 16, fontWeight: '700', textAlign: 'center' },
  errorSubtitle: { color: '#6B7280', fontSize: 13, textAlign: 'center' },
  retryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#3B82F6',
    borderRadius: 12,
    paddingHorizontal: 20,
    paddingVertical: 10,
    marginTop: 8,
  },
  retryText: { color: '#fff', fontSize: 14, fontWeight: '600' },
});

export default React.memo(EarthGlobe);
