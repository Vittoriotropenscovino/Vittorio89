import React, { useState, useEffect, useRef } from 'react';
import {
    View, Text, TextInput, TouchableOpacity, Modal, StyleSheet,
    Alert, ActivityIndicator, ScrollView, useWindowDimensions, Platform, Switch, Keyboard,
} from 'react-native';

import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImageManipulator from 'expo-image-manipulator';
import * as Haptics from 'expo-haptics';
import * as Crypto from 'expo-crypto';
import { Ionicons } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { TripFormProps, MediaItem, TripTag, TAG_CONFIG, Itinerary } from '../types';
import { useApp } from '../contexts/AppContext';
import { getDistanceKm } from '../utils/clusterTrips';
import { MEDIA_DIR, generateThumbnail } from '../services/StorageService';
import NetInfo from '@react-native-community/netinfo';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ALL_ORIENTATIONS } from '../hooks/useOrientation';
import { MODAL_BACKDROP, MODAL_CARD } from '../utils/surfaces';
import { formatTripDate } from '../utils/formatDate';
import { keyboardOverlap } from '../utils/keyboardOverlap';
import { titleNeedsScroll } from '../utils/formReveal';

const NOMINATIM_MIN_INTERVAL = 1100;

const TripForm: React.FC<TripFormProps & { itineraries?: Itinerary[] }> = ({ visible, onClose, onSave, editTrip, itineraries, prefillCountry }) => {
    const { t, language, settings } = useApp();
    const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = useWindowDimensions();
    const isTablet = SCREEN_WIDTH >= 768;
    const isSmallPhone = SCREEN_WIDTH < 400;
    // 1.4.0: in portrait the form is a full page that comes up from the bottom,
    // in landscape it stays the centred card of 1.3.0.
    const isPortrait = SCREEN_HEIGHT >= SCREEN_WIDTH;
    const insets = useSafeAreaInsets();
    // The opening animation is chosen when the form opens and never changes while it
    // is open: switching it on rotation left the form blank (content not drawn).
    const openAnim = useRef<'slide' | 'fade'>(isPortrait ? 'slide' : 'fade');
    if (!visible) openAnim.current = isPortrait ? 'slide' : 'fade';
    // The Modal does not shrink when the keyboard opens: in portrait the page moves its
    // bottom up to the keyboard's top edge, so "Add Pin" stays in sight while typing
    // (src/utils/keyboardOverlap.ts: the height alone was not enough on Samsung).
    const [keyboard, setKeyboard] = useState<{ height: number; screenY?: number } | null>(null);
    const [pageH, setPageH] = useState(0);
    useEffect(() => {
        const show = Keyboard.addListener('keyboardDidShow', (e) =>
            setKeyboard({ height: e.endCoordinates.height, screenY: e.endCoordinates.screenY }));
        const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboard(null));
        return () => { show.remove(); hide.remove(); };
    }, []);
    const pageHeight = pageH || SCREEN_HEIGHT;
    const keyboardH = keyboard ? keyboardOverlap(pageHeight, keyboard.height, keyboard.screenY) : 0;

    const [locationQuery, setLocationQuery] = useState('');
    const [isSearching, setIsSearching] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [foundLocation, setFoundLocation] = useState<{
        latitude: number; longitude: number; displayName: string;
    } | null>(null);
    const [title, setTitle] = useState('');
    const [date, setDate] = useState('');
    const [notes, setNotes] = useState('');
    const [media, setMedia] = useState<MediaItem[]>([]);
    const [selectedTags, setSelectedTags] = useState<TripTag[]>([]);
    const [showDatePicker, setShowDatePicker] = useState(false);
    const [dateYear, setDateYear] = useState(new Date().getFullYear());
    const [dateMonth, setDateMonth] = useState(new Date().getMonth());
    const [dateDay, setDateDay] = useState(new Date().getDate());
    const [foundCountry, setFoundCountry] = useState('');
    const [foundCountryCode, setFoundCountryCode] = useState('');
    const [selectedItineraryId, setSelectedItineraryId] = useState<string | undefined>(undefined);
    const [showArc, setShowArc] = useState(false);
    const [isWishlist, setIsWishlist] = useState(false);
    const [isProcessingMedia, setIsProcessingMedia] = useState(false);
    const [processedCount, setProcessedCount] = useState(0);
    const [totalMediaCount, setTotalMediaCount] = useState(0);

    const lastGeocodingTime = useRef(0);
    const isSavingRef = useRef(false);
    // 1.4.0 block N: on a short screen (landscape, large text) the title field ended up
    // under the fixed "Add Pin" button after the search. Once the place is found the form
    // scrolls just enough to show it; if the field is already in sight it does not move.
    const formScrollRef = useRef<ScrollView>(null);
    const formScrollY = useRef(0);
    const [formScrollH, setFormScrollH] = useState(0);
    const [detailsY, setDetailsY] = useState(0);
    const [titleBox, setTitleBox] = useState<{ y: number; h: number } | null>(null);
    const [revealTitle, setRevealTitle] = useState(0);
    useEffect(() => {
        if (!revealTitle || !titleBox || formScrollH <= 0) return;
        const target = titleNeedsScroll(detailsY + titleBox.y, titleBox.h, formScrollY.current, formScrollH);
        if (target !== null) formScrollRef.current?.scrollTo({ y: target, animated: true });
    }, [revealTitle, detailsY, titleBox, formScrollH]);

    // 1.4.0 block N (seen on the S25 in landscape): when the form opens Android puts the
    // cursor in the title and the scroll moves by itself to show it, hiding "Where have
    // you been?". Right after opening the form goes back to the top, unless the user has
    // already moved it.
    const userMovedForm = useRef(false);
    useEffect(() => {
        if (!visible) return;
        userMovedForm.current = false;
        const toTop = () => {
            if (!userMovedForm.current && formScrollY.current > 0) {
                formScrollRef.current?.scrollTo({ y: 0, animated: false });
            }
        };
        const timers = [150, 450, 900].map((ms) => setTimeout(toTop, ms));
        return () => timers.forEach(clearTimeout);
    }, [visible]);

    useEffect(() => {
        if (editTrip && visible) {
            setTitle(editTrip.title);
            setDate(editTrip.date);
            setNotes(editTrip.notes || '');
            setMedia(editTrip.media);
            setLocationQuery(editTrip.locationName);
            setSelectedTags(editTrip.tags || []);
            setFoundCountry(editTrip.country || '');
            setFoundCountryCode(editTrip.countryCode || '');
            setSelectedItineraryId(editTrip.itineraryId);
            setShowArc(editTrip.showArc || false);
            setIsWishlist(editTrip.isWishlist || false);
            setFoundLocation({
                latitude: editTrip.latitude,
                longitude: editTrip.longitude,
                displayName: editTrip.locationName,
            });
            if (editTrip.date) {
                const parts = editTrip.date.split('-');
                if (parts.length === 3) {
                    setDateYear(parseInt(parts[0], 10));
                    setDateMonth(parseInt(parts[1], 10) - 1);
                    setDateDay(parseInt(parts[2], 10));
                }
            }
        }
    }, [editTrip, visible]);

    // "Add a trip here" from a marked country: the country is already written,
    // the user only adds the city in front of it and searches.
    useEffect(() => {
        if (visible && !editTrip && prefillCountry) {
            setLocationQuery(prefillCountry.name);
        }
    }, [visible, editTrip, prefillCountry]);

    useEffect(() => {
        if (!editTrip && foundLocation && settings.homeLocation) {
            const dist = getDistanceKm(
                foundLocation.latitude, foundLocation.longitude,
                settings.homeLocation.latitude, settings.homeLocation.longitude
            );
            setShowArc(dist > 100);
        }
    }, [foundLocation, settings.homeLocation, editTrip]);

    const resetForm = () => {
        setLocationQuery(''); setFoundLocation(null); setTitle('');
        setDate(''); setNotes(''); setMedia([]); setSelectedTags([]);
        setIsSearching(false); setIsSaving(false); isSavingRef.current = false; setIsProcessingMedia(false); setProcessedCount(0); setTotalMediaCount(0); setShowDatePicker(false);
        setDateYear(new Date().getFullYear());
        setDateMonth(new Date().getMonth());
        setDateDay(new Date().getDate());
        setFoundCountry(''); setFoundCountryCode('');
        setSelectedItineraryId(undefined);
        setShowArc(false);
        setIsWishlist(false);
    };

    const handleClose = () => {
        if (isProcessingMedia) {
            Alert.alert(t('waitTitle') as string, t('waitMessage') as string);
            return;
        }
        resetForm(); onClose();
    };

    const fetchWithTimeout = async (url: string, timeoutMs = 10000): Promise<Response> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(url, {
                method: 'GET',
                headers: { 'User-Agent': 'TravelSphere/1.0 (travel-app)', 'Accept': 'application/json' },
                signal: controller.signal,
            });
            return res;
        } finally {
            clearTimeout(timer);
        }
    };

    const geocodeWithNominatim = async (query: string): Promise<{ lat: number; lon: number; name: string; country?: string; countryCode?: string } | null> => {
        try {
            const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=1&accept-language=${language},en&addressdetails=1`;
            const response = await fetchWithTimeout(url);
            if (!response.ok) return null;
            const data = await response.json();
            if (Array.isArray(data) && data.length > 0) {
                const p = data[0];
                const parts = p.display_name.split(', ');
                return {
                    lat: parseFloat(p.lat), lon: parseFloat(p.lon),
                    name: parts.slice(0, 3).join(', '),
                    country: p.address?.country || '',
                    countryCode: p.address?.country_code?.toUpperCase() || '',
                };
            }
        } catch { /* nominatim failed */ }
        return null;
    };

    // Photon only indexes these languages. It used to fall back to lang=en for
    // every other one, which does not degrade gracefully: it returns confidently
    // WRONG places — searching エジプト (Egypt) came back as "エジプトゾーン, Japan".
    // Showing no result beats showing a wrong one, so for unsupported languages
    // we skip Photon entirely and rely on Nominatim, which honours accept-language
    // for all of them.
    const PHOTON_LANGS = ['en', 'de', 'fr', 'it', 'es'];
    const photonSupportsLanguage = PHOTON_LANGS.indexOf(language) !== -1;

    const geocodeWithPhoton = async (query: string): Promise<{ lat: number; lon: number; name: string; country?: string; countryCode?: string } | null> => {
        if (!photonSupportsLanguage) return null;
        try {
            const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=1&lang=${language}`;
            const response = await fetchWithTimeout(url);
            if (!response.ok) return null;
            const data = await response.json();
            if (data?.features?.length > 0) {
                const f = data.features[0];
                const [lon, lat] = f.geometry.coordinates;
                const pr = f.properties;
                const parts = [pr.name, pr.state || pr.county, pr.country].filter(Boolean);
                return {
                    lat, lon, name: parts.slice(0, 3).join(', '),
                    country: pr.country || '',
                    countryCode: (pr.countrycode || '').toUpperCase(),
                };
            }
        } catch { /* photon failed */ }
        return null;
    };

    const handleGeocode = async () => {
        if (!locationQuery.trim()) { Alert.alert(t('error') as string, t('enterLocation') as string); return; }
        // Check network connectivity before geocoding
        const netState = await NetInfo.fetch();
        if (!netState.isConnected) {
            Alert.alert(t('error') as string, t('offlineGeocode') as string);
            return;
        }
        const now = Date.now();
        if (now - lastGeocodingTime.current < NOMINATIM_MIN_INTERVAL) {
            return;
        }
        lastGeocodingTime.current = now;
        setIsSearching(true); setFoundLocation(null);
        try {
            // 1. Try Nominatim + Photon in parallel (no permissions needed)
            const [nominatim, photon] = await Promise.all([
                geocodeWithNominatim(locationQuery),
                geocodeWithPhoton(locationQuery),
            ]);
            const httpResult = nominatim || photon;
            if (httpResult) {
                setFoundLocation({ latitude: httpResult.lat, longitude: httpResult.lon, displayName: httpResult.name });
                if ('country' in httpResult && httpResult.country) {
                    setFoundCountry(String(httpResult.country));
                    setFoundCountryCode(String((httpResult as any).countryCode || ''));
                }
                if (!title) setTitle(locationQuery);
                userMovedForm.current = true;
                setRevealTitle((n) => n + 1);
                return;
            }

            // 2. Both HTTP geocoders failed
            Alert.alert(t('locationNotFound') as string, t('locationNotFoundText') as string);
        } catch (error) {
            Alert.alert(t('error') as string, t('searchError') as string);
        } finally {
            setIsSearching(false);
        }
    };

    const ensureMediaDir = async () => {
        if (Platform.OS === 'web') return;
        const dirInfo = await FileSystem.getInfoAsync(MEDIA_DIR);
        if (!dirInfo.exists) await FileSystem.makeDirectoryAsync(MEDIA_DIR, { intermediates: true });
    };

    const compressImage = async (uri: string): Promise<string> => {
        try {
            const result = await ImageManipulator.manipulateAsync(
                uri,
                [{ resize: { width: 1920 } }],
                { compress: 0.7, format: ImageManipulator.SaveFormat.JPEG }
            );
            return result.uri;
        } catch (e) {
            console.warn('[TripForm] compressImage failed, using original', e);
            return uri;
        }
    };

    const processSingleMedia = async (item: MediaItem): Promise<MediaItem> => {
        if (Platform.OS === 'web' || item.uri.startsWith(MEDIA_DIR)) return item;
        await ensureMediaDir();
        const sourceUri = item.type === 'image' ? await compressImage(item.uri) : item.uri;
        const filename = `${Crypto.randomUUID()}${item.type === 'video' ? '.mp4' : '.jpg'}`;
        const newUri = MEDIA_DIR + filename;
        await FileSystem.copyAsync({ from: sourceUri, to: newUri });
        let thumbnailUri: string | undefined;
        if (item.type === 'image') {
            thumbnailUri = await generateThumbnail(newUri, filename);
        }
        return { ...item, uri: newUri, thumbnailUri };
    };

    const handlePickImages = async () => {
        // Activate processing overlay immediately so the user cannot press Save
        // or close the form between tapping "Gallery" and the picker returning.
        setIsProcessingMedia(true);
        setProcessedCount(0);
        setTotalMediaCount(0);
        try {
            // Android 13+ uses the system Photo Picker (no runtime permission needed).
            // expo-image-picker v16 routes through it automatically.
            const result = await ImagePicker.launchImageLibraryAsync({
                mediaTypes: ['images', 'videos'] as ImagePicker.MediaType[],
                allowsMultipleSelection: true, quality: 0.8, aspect: [16, 9],
                exif: true,
            });
            if (result.canceled || !result.assets) {
                setIsProcessingMedia(false);
                return;
            }
            const MAX_MEDIA = 100;
            const currentCount = media.length;
            const available = MAX_MEDIA - currentCount;
            if (available <= 0) {
                setIsProcessingMedia(false);
                Alert.alert(t('warning') as string, t('mediaLimitReached') as string);
                return;
            }
            const assetsToUse = result.assets.slice(0, available);
            if (assetsToUse.length < result.assets.length) {
                Alert.alert(t('warning') as string, t('mediaLimitReached') as string);
            }

            const newMedia: MediaItem[] = assetsToUse.map((asset) => ({
                uri: asset.uri, type: asset.type === 'video' ? 'video' : 'image',
                width: asset.width, height: asset.height,
            }));

            setTotalMediaCount(newMedia.length);

            const processed: MediaItem[] = [];
            const CONCURRENCY = 3;
            for (let i = 0; i < newMedia.length; i += CONCURRENCY) {
                const batch = newMedia.slice(i, i + CONCURRENCY);
                const results = await Promise.allSettled(
                    batch.map((item) => processSingleMedia(item))
                );
                for (const r of results) {
                    if (r.status === 'fulfilled') {
                        processed.push(r.value);
                    }
                }
                setProcessedCount(Math.min(i + CONCURRENCY, newMedia.length));
            }

            setMedia((prev) => [...prev, ...processed]);
            setIsProcessingMedia(false);

            // EXIF auto-fill: extract GPS and date from first image with EXIF data
            if (!foundLocation) {
                for (const asset of assetsToUse) {
                    const exif = (asset as any).exif;
                    if (exif) {
                        const gpsLat = exif.GPSLatitude;
                        const gpsLng = exif.GPSLongitude;
                        if (gpsLat && gpsLng && !isNaN(gpsLat) && !isNaN(gpsLng)) {
                            const lat = exif.GPSLatitudeRef === 'S' ? -Math.abs(gpsLat) : Math.abs(gpsLat);
                            const lng = exif.GPSLongitudeRef === 'W' ? -Math.abs(gpsLng) : Math.abs(gpsLng);
                            if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
                                try {
                                    const res = await fetchWithTimeout(
                                        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=10&addressdetails=1&accept-language=${language},en`
                                    );
                                    const data = await res.json();
                                    if (data && data.display_name) {
                                        const parts = data.display_name.split(', ');
                                        const name = parts.slice(0, 3).join(', ');
                                        setFoundLocation({ latitude: lat, longitude: lng, displayName: name });
                                        setLocationQuery(name);
                                        if (!title) setTitle(parts[0] || name);
                                        if (data.address) {
                                            setFoundCountry(data.address.country || '');
                                            setFoundCountryCode((data.address.country_code || '').toUpperCase());
                                        }
                                        if (Platform.OS !== 'web') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                                        Alert.alert('', t('exifAutoFill') as string);
                                    }
                                } catch { /* reverse geocode failed */ }
                            }
                        }
                        if (!date && exif.DateTimeOriginal) {
                            const dtStr = String(exif.DateTimeOriginal);
                            const match = dtStr.match(/(\d{4})[:\-](\d{2})[:\-](\d{2})/);
                            if (match) {
                                const exifDate = `${match[1]}-${match[2]}-${match[3]}`;
                                setDate(exifDate);
                                setDateYear(parseInt(match[1], 10));
                                setDateMonth(parseInt(match[2], 10) - 1);
                                setDateDay(parseInt(match[3], 10));
                            }
                        }
                        break;
                    }
                }
            }
        } catch (error) {
            setIsProcessingMedia(false);
            Alert.alert(t('error') as string, t('galleryPermission') as string);
        }
    };

    const handleCameraCapture = async () => {
        // Activate processing overlay immediately so the Save button and form
        // close are locked from the moment the user taps "Camera".
        setIsProcessingMedia(true);
        setProcessedCount(0);
        setTotalMediaCount(0);
        try {
            if (media.length >= 100) {
                setIsProcessingMedia(false);
                Alert.alert(t('warning') as string, t('mediaLimitReached') as string);
                return;
            }
            const { status } = await ImagePicker.requestCameraPermissionsAsync();
            if (status !== 'granted') {
                setIsProcessingMedia(false);
                Alert.alert(t('permissionDenied') as string, t('cameraPermission') as string);
                return;
            }
            const result = await ImagePicker.launchCameraAsync({
                mediaTypes: ['images', 'videos'] as ImagePicker.MediaType[],
                quality: 0.8, aspect: [16, 9],
            });
            if (result.canceled || !result.assets) {
                setIsProcessingMedia(false);
                return;
            }
            const newMedia: MediaItem[] = result.assets.map((asset) => ({
                uri: asset.uri, type: asset.type === 'video' ? 'video' : 'image',
                width: asset.width, height: asset.height,
            }));
            setTotalMediaCount(newMedia.length);
            const processed: MediaItem[] = [];
            for (const item of newMedia) {
                try {
                    processed.push(await processSingleMedia(item));
                } catch {
                    // skip failed
                }
                setProcessedCount((c) => c + 1);
            }
            setMedia((prev) => [...prev, ...processed]);
            setIsProcessingMedia(false);
        } catch (error) {
            setIsProcessingMedia(false);
            Alert.alert(t('error') as string, t('cameraPermission') as string);
        }
    };

    const removeMedia = (index: number) => setMedia((prev) => prev.filter((_, i) => i !== index));

    const toggleTag = (tag: TripTag) => {
        setSelectedTags((prev) => prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]);
    };

    const confirmDatePicker = () => {
        const maxDays = new Date(dateYear, dateMonth + 1, 0).getDate();
        const clampedDay = Math.min(dateDay, maxDays);
        const d = `${dateYear}-${String(dateMonth + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
        setDateDay(clampedDay);
        setDate(d);
        setShowDatePicker(false);
    };

    // Calendar helpers for the date picker modal. Weeks start on Monday;
    // month/weekday names come from Intl via the app language (no extra i18n strings).
    const goToMonth = (delta: number) => {
        const d = new Date(dateYear, dateMonth + delta, 1);
        setDateYear(d.getFullYear());
        setDateMonth(d.getMonth());
    };
    const calendarMonthTitle = new Date(dateYear, dateMonth, 1)
        .toLocaleDateString(language, { month: 'long', year: 'numeric' });
    // Jan 1 2024 is a Monday, so day i+1 of that week yields Monday-first labels.
    const calendarWeekdays = Array.from({ length: 7 }, (_, i) =>
        new Date(2024, 0, i + 1).toLocaleDateString(language, { weekday: 'narrow' })
    );
    const calendarCells: (number | null)[] = (() => {
        const firstDayOffset = (new Date(dateYear, dateMonth, 1).getDay() + 6) % 7;
        const daysInMonth = new Date(dateYear, dateMonth + 1, 0).getDate();
        return [
            ...Array.from({ length: firstDayOffset }, () => null),
            ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
        ];
    })();
    const today = new Date();
    const isTodayInView = today.getFullYear() === dateYear && today.getMonth() === dateMonth;

    const handleSubmit = async () => {
        if (isSavingRef.current || isProcessingMedia) return;
        if (!foundLocation) { Alert.alert(t('error') as string, t('searchLocation') as string); return; }
        if (!title.trim()) { Alert.alert(t('error') as string, t('enterTitle') as string); return; }
        const lat = foundLocation.latitude;
        const lng = foundLocation.longitude;
        if (lat == null || lng == null || isNaN(lat) || isNaN(lng) ||
            lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            Alert.alert(t('error') as string, t('invalidCoordinates') as string);
            return;
        }
        isSavingRef.current = true;
        setIsSaving(true);
        try {
            if (Platform.OS !== 'web') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            onSave({
                title: title.trim(),
                locationName: foundLocation.displayName,
                latitude: foundLocation.latitude,
                longitude: foundLocation.longitude,
                date: date || new Date().toISOString().split('T')[0],
                notes: notes.trim(),
                media,
                isFavorite: editTrip?.isFavorite || false,
                tags: selectedTags,
                country: foundCountry || undefined,
                countryCode: foundCountryCode || undefined,
                itineraryId: selectedItineraryId,
                showArc,
                isWishlist,
            });
            resetForm();
        } catch (error) {
            Alert.alert(t('error') as string, t('saveError') as string);
            setIsSaving(false);
            isSavingRef.current = false;
        }
    };

    const isEditMode = !!editTrip;
    const allTags: TripTag[] = ['sea', 'mountain', 'city', 'adventure', 'culture', 'food', 'nature', 'romantic'];

    // Portrait: photos in a grid of 3 per row, as wide as the page allows.
    // Landscape: the horizontal strip of 1.3.0.
    const MEDIA_GAP = 10;
    const mediaThumbSize = isPortrait
        ? Math.floor((SCREEN_WIDTH - 40 - 2 - 2 * MEDIA_GAP) / 3) - 1 // 40 padding, 2 border, 1 for rounding
        : (isSmallPhone ? 60 : 80);
    const dynamicStyles = {
        blurContainer: isPortrait
            ? { width: SCREEN_WIDTH, maxWidth: SCREEN_WIDTH, minWidth: 0 }
            : { width: isTablet ? SCREEN_WIDTH * 0.5 : SCREEN_WIDTH * 0.85, maxWidth: 550, minWidth: 300 },
        scrollContent: isPortrait
            ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 }
            : { maxHeight: Math.max(160, SCREEN_HEIGHT - insets.top - insets.bottom - 190) },
        mediaItem: { width: mediaThumbSize, height: mediaThumbSize },
    };

    return (
        <Modal supportedOrientations={ALL_ORIENTATIONS} visible={visible} animationType={openAnim.current} transparent statusBarTranslucent hardwareAccelerated onRequestClose={handleClose}>
            <BlurView intensity={30} tint="dark" style={[styles.overlay, isPortrait && styles.overlayPortrait]}
                onLayout={(e) => setPageH(e.nativeEvent.layout.height)}>
                <View testID="trip-form" style={[styles.blurContainer, dynamicStyles.blurContainer, styles.formContainer, isPortrait && styles.formPortrait, isPortrait && { height: pageHeight - insets.top - 8 - keyboardH, marginBottom: keyboardH }]}>
                        <View style={styles.header}>
                            <View style={styles.headerTitle}>
                                <Ionicons name={isEditMode ? 'create' : 'location'} size={isSmallPhone ? 20 : 24} color="#60A5FA" />
                                <Text style={[styles.title, isSmallPhone && { fontSize: 18 }]}>
                                    {isEditMode ? t('editTrip') : t('newTrip')}
                                </Text>
                            </View>
                            <TouchableOpacity testID="trip-form-close" onPress={handleClose} style={styles.closeBtn}
                                accessibilityRole="button" accessibilityLabel={t('close') as string}>
                                <Ionicons name="close" size={18} color="#D1D5DB" />
                                <Text style={styles.closeBtnText}>{t('close')}</Text>
                            </TouchableOpacity>
                        </View>

                        <ScrollView ref={formScrollRef} style={[styles.scrollContent, dynamicStyles.scrollContent]} testID="trip-form-scroll"
                            onLayout={(e) => setFormScrollH(e.nativeEvent.layout.height)}
                            onScroll={(e) => { formScrollY.current = e.nativeEvent.contentOffset.y; }} scrollEventThrottle={64}
                            onScrollBeginDrag={() => { userMovedForm.current = true; }}
                            showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
                            {/* Location Search */}
                            <View style={styles.section}>
                                <Text style={styles.label}>{t('whereWere')}</Text>
                                <View style={styles.searchRow}>
                                    <TextInput testID="trip-location-input" style={styles.input} placeholder={t('searchPlaceholder') as string}
                                        placeholderTextColor="#6B7280" value={locationQuery}
                                        onChangeText={setLocationQuery} onSubmitEditing={handleGeocode}
                                        returnKeyType="search" autoCorrect={false} />
                                    <TouchableOpacity testID="trip-location-search" style={styles.searchBtn} onPress={handleGeocode} disabled={isSearching}>
                                        {isSearching ? <ActivityIndicator color="#fff" size="small" /> : (
                                            <>
                                                <Ionicons name="search" size={18} color="#fff" />
                                                <Text style={styles.searchBtnText}>{t('searchHome')}</Text>
                                            </>
                                        )}
                                    </TouchableOpacity>
                                </View>
                                {foundLocation && (
                                    <View style={styles.foundLocation}>
                                        <Ionicons name="checkmark-circle" size={18} color="#10B981" />
                                        <Text style={styles.foundText} numberOfLines={2}>{foundLocation.displayName}</Text>
                                    </View>
                                )}
                            </View>

                            {/* Trip Details */}
                            <View style={[styles.detailsSection, !foundLocation && styles.disabled]}
                                onLayout={(e) => setDetailsY(e.nativeEvent.layout.y)}>
                                <View style={styles.section}
                                    onLayout={(e) => setTitleBox({ y: e.nativeEvent.layout.y, h: e.nativeEvent.layout.height })}>
                                    <Text style={styles.label}>{t('tripTitle')}</Text>
                                    <TextInput testID="trip-title" style={styles.input} placeholder={t('titlePlaceholder') as string}
                                        placeholderTextColor="#6B7280" value={title} onChangeText={setTitle}
                                        editable={!!foundLocation} />
                                </View>

                                {/* Date Picker */}
                                <View style={styles.section}>
                                    <Text style={styles.label}>{t('date')}</Text>
                                    <TouchableOpacity testID="trip-date" style={styles.dateButton} onPress={() => setShowDatePicker(true)}
                                        disabled={!foundLocation}>
                                        <Ionicons name="calendar-outline" size={18} color="#60A5FA" />
                                        <Text style={[styles.dateButtonText, !date && { color: '#6B7280' }]}>
                                            {date ? formatTripDate(date, language) : (t('selectDate') as string)}
                                        </Text>
                                    </TouchableOpacity>
                                </View>

                                {/* Tags */}
                                <View style={styles.section}>
                                    <Text style={styles.label}>{t('tags')}</Text>
                                    <View style={styles.tagsRow}>
                                        {allTags.map((tag) => {
                                            const cfg = TAG_CONFIG[tag];
                                            const selected = selectedTags.includes(tag);
                                            return (
                                                <TouchableOpacity key={tag}
                                                    style={[styles.tagChip, selected && { borderColor: cfg.color, backgroundColor: cfg.color + '20' }]}
                                                    onPress={() => toggleTag(tag)} disabled={!foundLocation}>
                                                    <Ionicons name={cfg.icon as any} size={14} color={selected ? cfg.color : '#6B7280'} />
                                                    <Text style={[styles.tagText, selected && { color: cfg.color }]}>
                                                        {t(tag as any)}
                                                    </Text>
                                                </TouchableOpacity>
                                            );
                                        })}
                                    </View>
                                </View>

                                {/* Itinerary selector */}
                                {itineraries && itineraries.length > 0 && (
                                    <View style={styles.section}>
                                        <Text style={styles.label}>{t('addToItinerary')}</Text>
                                        <View style={styles.tagsRow}>
                                            <TouchableOpacity
                                                style={[styles.tagChip, !selectedItineraryId && { borderColor: '#00d4ff', backgroundColor: 'rgba(0,212,255,0.15)' }]}
                                                onPress={() => setSelectedItineraryId(undefined)}
                                                disabled={!foundLocation}>
                                                <Ionicons name="remove-circle-outline" size={14} color={!selectedItineraryId ? '#00d4ff' : '#6B7280'} />
                                                <Text style={[styles.tagText, !selectedItineraryId && { color: '#00d4ff' }]}>{t('noItinerary')}</Text>
                                            </TouchableOpacity>
                                            {itineraries.map((it) => (
                                                <TouchableOpacity key={it.id}
                                                    style={[styles.tagChip, selectedItineraryId === it.id && { borderColor: '#F59E0B', backgroundColor: 'rgba(245,158,11,0.15)' }]}
                                                    onPress={() => setSelectedItineraryId(it.id)}
                                                    disabled={!foundLocation}>
                                                    <Ionicons name="git-merge-outline" size={14} color={selectedItineraryId === it.id ? '#F59E0B' : '#6B7280'} />
                                                    <Text style={[styles.tagText, selectedItineraryId === it.id && { color: '#F59E0B' }]}>{it.name}</Text>
                                                </TouchableOpacity>
                                            ))}
                                        </View>
                                    </View>
                                )}

                                <View style={styles.section}>
                                    <View style={styles.arcToggleRow}>
                                        <View style={styles.arcToggleInfo}>
                                            <Ionicons name="git-network-outline" size={18} color={showArc ? '#F59E0B' : '#6B7280'} />
                                            <Text style={[styles.arcToggleLabel, showArc && { color: '#F59E0B' }]}>
                                                {t('showArcToHome')}
                                            </Text>
                                        </View>
                                        <Switch
                                            value={showArc}
                                            onValueChange={setShowArc}
                                            trackColor={{ false: '#374151', true: 'rgba(245,158,11,0.4)' }}
                                            thumbColor={showArc ? '#F59E0B' : '#6B7280'}
                                            disabled={!foundLocation}
                                        />
                                    </View>
                                </View>

                                {/* Wishlist toggle */}
                                <View style={styles.section}>
                                    <View style={[styles.arcToggleRow, isWishlist && { borderColor: 'rgba(236,72,153,0.3)', backgroundColor: 'rgba(236,72,153,0.08)' }]}>
                                        <View style={styles.arcToggleInfo}>
                                            <Ionicons name="heart-outline" size={18} color={isWishlist ? '#EC4899' : '#6B7280'} />
                                            <View>
                                                <Text style={[styles.arcToggleLabel, isWishlist && { color: '#EC4899' }]}>
                                                    {t('markAsWishlist')}
                                                </Text>
                                                <Text style={{ color: '#6B7280', fontSize: 10, marginTop: 2 }}>
                                                    {t('wishlistDesc')}
                                                </Text>
                                            </View>
                                        </View>
                                        <Switch
                                            value={isWishlist}
                                            onValueChange={setIsWishlist}
                                            trackColor={{ false: '#374151', true: 'rgba(236,72,153,0.4)' }}
                                            thumbColor={isWishlist ? '#EC4899' : '#6B7280'}
                                            disabled={!foundLocation}
                                        />
                                    </View>
                                </View>

                                <View style={styles.section}>
                                    <Text style={styles.label}>{t('notes')}</Text>
                                    <TextInput style={[styles.input, styles.notesInput]}
                                        placeholder={t('notesPlaceholder') as string} placeholderTextColor="#6B7280"
                                        value={notes} onChangeText={setNotes} editable={!!foundLocation}
                                        multiline numberOfLines={3} textAlignVertical="top" />
                                </View>

                                {/* Media */}
                                <View style={styles.section}>
                                    <Text style={styles.label}>{t('photosVideos')}</Text>
                                    <View style={styles.mediaPickerRow}>
                                        <TouchableOpacity style={[styles.mediaPicker, { flex: 1 }]}
                                            onPress={handlePickImages} disabled={!foundLocation} activeOpacity={0.7}>
                                            <View style={styles.mediaPickerIcon}>
                                                <Ionicons name="images" size={isSmallPhone ? 18 : 20} color="#60A5FA" />
                                            </View>
                                            <Text style={styles.mediaPickerText}>{t('gallery')}</Text>
                                        </TouchableOpacity>
                                        {Platform.OS !== 'web' && (
                                            <TouchableOpacity style={[styles.mediaPicker, { flex: 1 }]}
                                                onPress={handleCameraCapture} disabled={!foundLocation} activeOpacity={0.7}>
                                                <View style={styles.mediaPickerIcon}>
                                                    <Ionicons name="camera" size={isSmallPhone ? 18 : 20} color="#60A5FA" />
                                                </View>
                                                <Text style={styles.mediaPickerText}>{t('camera')}</Text>
                                            </TouchableOpacity>
                                        )}
                                    </View>
                                    {media.length > 0 && (
                                        <Text style={styles.mediaCountLabel}>
                                            {String(t('photosSelected')).replace('{count}', String(media.length))}
                                        </Text>
                                    )}
                                    {media.length > 0 && (
                                        <ScrollView horizontal={!isPortrait} scrollEnabled={!isPortrait} style={styles.mediaPreview}
                                            contentContainerStyle={isPortrait ? styles.mediaGrid : undefined}
                                            showsHorizontalScrollIndicator={false}>
                                            {media.map((item, index) => (
                                                <View key={index} style={[styles.mediaItem, dynamicStyles.mediaItem, isPortrait && { marginRight: (index % 3 === 2) ? 0 : MEDIA_GAP, marginBottom: MEDIA_GAP }]}>
                                                    <Image source={{ uri: item.uri }} style={{ width: mediaThumbSize, height: mediaThumbSize }} contentFit="cover" />
                                                    <TouchableOpacity style={[styles.removeMediaBtn, isPortrait && styles.removeMediaBtnBig]} onPress={() => removeMedia(index)}
                                                        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                                        accessibilityRole="button" accessibilityLabel={t('delete') as string}>
                                                        <Ionicons name="close" size={isPortrait ? 16 : 12} color="#fff" />
                                                    </TouchableOpacity>
                                                    {item.type === 'video' && (
                                                        <View style={styles.videoTag}><Text style={styles.videoTagText}>{t('videoTag')}</Text></View>
                                                    )}
                                                </View>
                                            ))}
                                        </ScrollView>
                                    )}
                                </View>

                            </View>
                        </ScrollView>

                        {/* "Add Pin" stays in sight at the bottom, outside the scroll */}
                        <View style={[styles.footer, isPortrait && { paddingBottom: 12 + (keyboardH > 0 ? 0 : insets.bottom) }]}>
                            <TouchableOpacity
                                testID="trip-save"
                                style={[styles.submitBtn, (!foundLocation || isSaving || isProcessingMedia) && styles.submitBtnDisabled]}
                                onPress={handleSubmit} disabled={!foundLocation || isSaving || isProcessingMedia} activeOpacity={0.8}>
                                {isSaving ? <ActivityIndicator color="#fff" size="small" /> : (
                                    <>
                                        <Ionicons name={isEditMode ? 'checkmark' : 'pin'} size={20} color="#fff" />
                                        <Text style={styles.submitBtnText}>
                                            {isEditMode ? t('saveChanges') : t('addPin')}
                                        </Text>
                                    </>
                                )}
                            </TouchableOpacity>
                        </View>
                </View>

                {/* Media Processing Overlay */}
                {isProcessingMedia && (
                    <Modal supportedOrientations={ALL_ORIENTATIONS} visible transparent animationType="fade" statusBarTranslucent hardwareAccelerated>
                        <View style={styles.processingOverlay}>
                            <View style={styles.processingCard}>
                                <ActivityIndicator color="#60A5FA" size="large" />
                                <Text style={styles.processingTitle}>{t('loadingMedia')}</Text>
                                <View style={styles.progressBarBg}>
                                    <View style={[styles.progressBarFill, { width: `${totalMediaCount > 0 ? (processedCount / totalMediaCount) * 100 : 0}%` }]} />
                                </View>
                                <Text style={styles.processingHint}>
                                    {processedCount}/{totalMediaCount} — {t('loadingMediaHint')}
                                </Text>
                            </View>
                        </View>
                    </Modal>
                )}

                {/* Custom Date Picker Modal */}
                {showDatePicker && (
                    <Modal supportedOrientations={ALL_ORIENTATIONS} visible transparent animationType="fade" statusBarTranslucent hardwareAccelerated>
                        <View style={styles.datePickerOverlay}>
                            <View style={styles.datePickerCard}>
                                {/* Month navigation: ‹ › month, « » year */}
                                <View style={styles.calendarHeader}>
                                    <TouchableOpacity onPress={() => goToMonth(-12)} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}>
                                        <Ionicons name="play-back" size={16} color="#60A5FA" />
                                    </TouchableOpacity>
                                    <TouchableOpacity onPress={() => goToMonth(-1)} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}>
                                        <Ionicons name="chevron-back" size={20} color="#60A5FA" />
                                    </TouchableOpacity>
                                    <Text style={styles.calendarMonthTitle}>{calendarMonthTitle}</Text>
                                    <TouchableOpacity onPress={() => goToMonth(1)} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}>
                                        <Ionicons name="chevron-forward" size={20} color="#60A5FA" />
                                    </TouchableOpacity>
                                    <TouchableOpacity onPress={() => goToMonth(12)} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}>
                                        <Ionicons name="play-forward" size={16} color="#60A5FA" />
                                    </TouchableOpacity>
                                </View>
                                <View style={styles.calendarWeekRow}>
                                    {calendarWeekdays.map((wd, i) => (
                                        <Text key={i} style={styles.calendarWeekday}>{wd}</Text>
                                    ))}
                                </View>
                                <View style={styles.calendarGrid}>
                                    {calendarCells.map((d, i) => d === null ? (
                                        <View key={i} style={styles.calendarCell} />
                                    ) : (
                                        <TouchableOpacity
                                            key={i}
                                            style={[
                                                styles.calendarCell,
                                                isTodayInView && d === today.getDate() && styles.calendarCellToday,
                                                d === dateDay && styles.calendarCellSelected,
                                            ]}
                                            onPress={() => setDateDay(d)}
                                        >
                                            <Text style={[styles.calendarCellText, d === dateDay && styles.calendarCellTextSelected]}>
                                                {d}
                                            </Text>
                                        </TouchableOpacity>
                                    ))}
                                </View>
                                <View style={styles.datePickerButtons}>
                                    <TouchableOpacity style={styles.datePickerCancel} onPress={() => setShowDatePicker(false)}>
                                        <Text style={styles.datePickerCancelText}>{t('cancel')}</Text>
                                    </TouchableOpacity>
                                    <TouchableOpacity testID="trip-date-confirm" style={styles.datePickerConfirm} onPress={confirmDatePicker}>
                                        <Text style={styles.datePickerConfirmText}>{t('confirm')}</Text>
                                    </TouchableOpacity>
                                </View>
                            </View>
                        </View>
                    </Modal>
                )}
            </BlurView>
        </Modal>
    );
};

const styles = StyleSheet.create({
    overlay: { flex: 1, backgroundColor: MODAL_BACKDROP, justifyContent: 'center', alignItems: 'center' },
    overlayPortrait: { justifyContent: 'flex-end' },
    formPortrait: { borderBottomLeftRadius: 0, borderBottomRightRadius: 0, borderBottomWidth: 0, paddingBottom: 0 },
    footer: { paddingTop: 10 },
    // no overflow: 'hidden' here: with the corners changing on rotation (square at the
    // bottom in portrait, round in landscape) Android kept the old clip and the whole
    // form came out blank after turning the phone. The ScrollView clips by itself.
    blurContainer: { borderRadius: 24, borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)' },
    formContainer: { padding: 20, backgroundColor: MODAL_CARD },
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 },
    headerTitle: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    title: { fontSize: 22, fontWeight: '700', color: '#fff' },
    closeBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.08)' },
    closeBtnText: { color: '#D1D5DB', fontSize: 14, fontWeight: '600' },
    scrollContent: { flexGrow: 0 },
    section: { marginBottom: 14 },
    label: { fontSize: 13, color: '#9CA3AF', marginBottom: 8, fontWeight: '500' },
    searchRow: { flexDirection: 'row', gap: 10 },
    input: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, color: '#fff', fontSize: 15 },
    notesInput: { minHeight: 70, paddingTop: 12 },
    searchBtn: { backgroundColor: '#3B82F6', borderRadius: 12, paddingHorizontal: 12, minWidth: 48, flexDirection: 'row', gap: 6, justifyContent: 'center', alignItems: 'center' },
    searchBtnText: { color: '#fff', fontSize: 14, fontWeight: '600' },
    foundLocation: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10, paddingHorizontal: 4 },
    foundText: { color: '#10B981', fontSize: 13, flex: 1 },
    detailsSection: { opacity: 1 },
    disabled: { opacity: 0.5 },
    dateButton: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: 'rgba(0,0,0,0.4)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 },
    dateButtonText: { color: '#fff', fontSize: 15 },
    tagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    tagChip: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 20, borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)', backgroundColor: 'rgba(0,0,0,0.3)' },
    tagText: { fontSize: 11, color: '#6B7280', fontWeight: '500' },
    mediaPickerRow: { flexDirection: 'row', gap: 10 },
    mediaPicker: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: 'rgba(0,0,0,0.4)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)', borderRadius: 12, padding: 12 },
    mediaPickerIcon: { backgroundColor: 'rgba(96,165,250,0.2)', padding: 6, borderRadius: 8 },
    mediaPickerText: { color: '#9CA3AF', fontSize: 13 },
    mediaPreview: { marginTop: 12 },
    mediaGrid: { flexDirection: 'row', flexWrap: 'wrap' },
    mediaItem: { marginRight: 10, borderRadius: 10, overflow: 'hidden', position: 'relative' },
    removeMediaBtn: { position: 'absolute', top: 4, right: 4, backgroundColor: 'rgba(239,68,68,0.9)', borderRadius: 10, padding: 4 },
    removeMediaBtnBig: { top: 6, right: 6, borderRadius: 14, padding: 6 },
    mediaCountLabel: { color: '#9CA3AF', fontSize: 12, marginTop: 8, marginBottom: 6, opacity: 0.7, fontWeight: '500' },
    videoTag: { position: 'absolute', bottom: 4, left: 4, backgroundColor: 'rgba(0,0,0,0.7)', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
    videoTagText: { color: '#fff', fontSize: 8, fontWeight: '700' },
    submitBtn: { backgroundColor: '#3B82F6', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, paddingVertical: 14, borderRadius: 14 },
    submitBtnDisabled: { backgroundColor: '#374151' },
    submitBtnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
    datePickerOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', alignItems: 'center' },
    // 7 cells of 36 + 2*1.5 = 273 must fit in width - 2*16 padding - 2*1 border: with
    // 296 the 7th day wrapped and every date sat under the wrong weekday (test in
    // datePickerGrid.test.ts).
    datePickerCard: { backgroundColor: '#1a1a2e', borderRadius: 20, borderWidth: 1, borderColor: 'rgba(0,212,255,0.2)', padding: 16, width: 310 },
    calendarHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, paddingHorizontal: 4 },
    calendarMonthTitle: { flex: 1, color: '#F0F0F0', fontSize: 15, fontWeight: '700', textAlign: 'center', textTransform: 'capitalize' },
    calendarWeekRow: { flexDirection: 'row', marginBottom: 4 },
    calendarWeekday: { width: 36, marginHorizontal: 1.5, textAlign: 'center', color: '#6B7280', fontSize: 11, fontWeight: '600' },
    calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
    calendarCell: { width: 36, height: 32, marginHorizontal: 1.5, marginVertical: 1.5, borderRadius: 8, justifyContent: 'center', alignItems: 'center' },
    calendarCellToday: { borderWidth: 1, borderColor: 'rgba(0,212,255,0.5)' },
    calendarCellSelected: { backgroundColor: '#3B82F6' },
    calendarCellText: { color: '#D1D5DB', fontSize: 13, fontWeight: '500' },
    calendarCellTextSelected: { color: '#fff', fontWeight: '700' },
    datePickerButtons: { flexDirection: 'row', justifyContent: 'center', gap: 16, marginTop: 14 },
    datePickerCancel: { paddingVertical: 10, paddingHorizontal: 24, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.1)' },
    datePickerCancelText: { color: '#9CA3AF', fontSize: 15, fontWeight: '500' },
    datePickerConfirm: { paddingVertical: 10, paddingHorizontal: 24, borderRadius: 12, backgroundColor: '#3B82F6' },
    datePickerConfirmText: { color: '#fff', fontSize: 15, fontWeight: '600' },
    processingOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', alignItems: 'center' },
    processingCard: { backgroundColor: '#1a1a2e', borderRadius: 20, borderWidth: 1, borderColor: 'rgba(96,165,250,0.2)', padding: 28, minWidth: 260, alignItems: 'center', gap: 16 },
    processingTitle: { color: '#F0F0F0', fontSize: 16, fontWeight: '700' },
    progressBarBg: { width: '100%', height: 6, backgroundColor: 'rgba(255,255,255,0.1)', borderRadius: 3, overflow: 'hidden' },
    progressBarFill: { height: '100%', backgroundColor: '#60A5FA', borderRadius: 3 },
    processingHint: { color: '#6B7280', fontSize: 12 },
    arcToggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: 'rgba(0,0,0,0.3)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10 },
    arcToggleInfo: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    arcToggleLabel: { color: '#9CA3AF', fontSize: 14, fontWeight: '500' },
});

export default TripForm;
