<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import {
  auth,
  db,
  subscribeToAuth,
  loginWithGoogle,
  logoutUser,
  isUserOwner
} from '../utils/firebase.js';
import { collection, onSnapshot } from 'firebase/firestore';
import { subscribeToPhotoOverrides, recoverOriginalFilenamesFromLogs } from '../utils/uploaderService.js';
import {
  CURATION_AREAS,
  normalizeArea,
  getAreaMeta,
  getOtherAreas,
  getBackupFieldForArea,
  isItemBackupForArea
} from '../utils/curationAreas.js';
import {
  subscribeToCurationItems,
  subscribeToSubGroups,
  addPhotoToCuration,
  batchAddPhotosToCuration,
  updateCurationStatus,
  voteOnCurationItem,
  removeVoteOnCurationItem,
  saveGeminiCritique,
  removeCurationItem,
  createSubGroup,
  updateSubGroup,
  deleteSubGroup,
  assignPhotoToGroup,
  removePhotoFromGroup,
  recommendGroupWinner
} from '../utils/curationService.js';
import {
  getGeminiApiKey,
  saveGeminiApiKey,
  requestPhotoCritique,
  requestGroupComparison
} from '../utils/geminiCurator.js';
import CurationGroupCard from './CurationGroupCard.vue';

const props = defineProps({
  initialPhotos: {
    type: Array,
    required: true
  }
});

// Auth & Permissions
const currentUser = ref(null);
const isOwner = ref(false);
const isAuthLoading = ref(true);
let unsubAuth = null;

// Curation Data
const curationItems = ref([]);
const subGroups = ref([]);
const photoOverrides = ref({});
const customPhotoIds = ref(new Set());
const customPhotosList = ref([]);
const customPhotosLoaded = ref(false);
let unsubItems = null;
let unsubGroups = null;
let unsubOverrides = null;
let unsubCustom = null;

// UI States
const activeArea = ref('exhibition'); // 'exhibition' | 'wall' | 'all'
const activeTab = ref('board'); // 'board' | 'groups' | 'pool'
const searchQuery = ref('');
const sortBy = ref('score_desc'); // 'score_desc' | 'votes_desc' | 'newest' | 'species'

// Modals
const showImportModal = ref(false);
const importSearch = ref('');
const importSelected = ref(new Set());
const importTargetArea = ref('exhibition');
const isImporting = ref(false);

// Sub-group Creation Modal
const showCreateGroupModal = ref(false);
const newGroupName = ref('');
const newGroupArea = ref('exhibition');
const newGroupStatus = ref('maybe'); // 'maybe' | 'sure' | 'pool'

// Sub-Group Decision / Alternative Choice Modal
const showDecisionModal = ref(false);
const activeDecisionGroup = ref(null);

// Assign Photo to Group Modal
const showAssignModal = ref(false);
const assigningPhoto = ref(null);
const assignSelectedGroupId = ref('');
const assignNewGroupName = ref('');

// Add Photo to Group Search (inside decision modal)
const showAddPhotoToGroupModal = ref(false);
const addPhotoSearch = ref('');

// Gemini AI State
const geminiApiKey = ref('');
const showApiKeyModal = ref(false);
const tempApiKey = ref('');
const isAnalyzing = ref(false);
const activeCritiquePhoto = ref(null);
const activeCritiqueText = ref('');
const activeComparisonGroup = ref(null);
const activeComparisonText = ref('');

// Lightbox preview inside curation
const previewPhoto = ref(null);
const previewList = ref([]);
const previewLoadedSize = ref({ width: 0, height: 0 });

// High-res image-only Zoom, Pan, Pinch & Swipe state
const previewZoom = ref(1);
const previewPanX = ref(0);
const previewPanY = ref(0);
const isPreviewDragging = ref(false);
const previewDragStartX = ref(0);
const previewDragStartY = ref(0);
const previewInitPanX = ref(0);
const previewInitPanY = ref(0);
const previewLastTap = ref(0);
const isPreviewPinching = ref(false);
const pinchStartDist = ref(0);
const pinchStartZoom = ref(1);
const swipeStartX = ref(0);
const swipeStartY = ref(0);
const swipeMoved = ref(false);

const resetPreviewZoom = () => {
  previewZoom.value = 1;
  previewPanX.value = 0;
  previewPanY.value = 0;
  isPreviewDragging.value = false;
  isPreviewPinching.value = false;
};

const setPreviewZoom = (nextScale) => {
  const clamped = Math.min(4, Math.max(1, Number(nextScale)));
  previewZoom.value = clamped;
  if (clamped <= 1.02) {
    previewZoom.value = 1;
    previewPanX.value = 0;
    previewPanY.value = 0;
  }
};

const togglePreviewZoom = () => {
  if (previewZoom.value > 1.05) {
    resetPreviewZoom();
  } else {
    previewZoom.value = 2.5;
    previewPanX.value = 0;
    previewPanY.value = 0;
  }
};

const getTouchDistance = (t1, t2) => {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
};

const handleStageTouchStart = (e) => {
  if (e.touches && e.touches.length === 2) {
    isPreviewPinching.value = true;
    isPreviewDragging.value = false;
    pinchStartDist.value = getTouchDistance(e.touches[0], e.touches[1]);
    pinchStartZoom.value = previewZoom.value;
    if (e.cancelable) e.preventDefault();
    return;
  }
  if (e.touches && e.touches.length === 1) {
    const t = e.touches[0];
    // Double-tap on image to toggle zoom
    const now = Date.now();
    if (now - previewLastTap.value < 280) {
      togglePreviewZoom();
      previewLastTap.value = 0;
      if (e.cancelable) e.preventDefault();
      return;
    }
    previewLastTap.value = now;

    swipeStartX.value = t.screenX;
    swipeStartY.value = t.screenY;
    swipeMoved.value = false;

    if (previewZoom.value > 1.05) {
      isPreviewDragging.value = true;
      previewDragStartX.value = t.clientX;
      previewDragStartY.value = t.clientY;
      previewInitPanX.value = previewPanX.value;
      previewInitPanY.value = previewPanY.value;
    }
  }
};

const handleStageTouchMove = (e) => {
  if (e.touches && e.touches.length === 2 && isPreviewPinching.value) {
    if (e.cancelable) e.preventDefault();
    const dist = getTouchDistance(e.touches[0], e.touches[1]);
    if (pinchStartDist.value > 0) {
      setPreviewZoom(pinchStartZoom.value * (dist / pinchStartDist.value));
    }
    return;
  }

  if (e.touches && e.touches.length === 1) {
    const t = e.touches[0];
    swipeMoved.value = true;
    if (previewZoom.value > 1.05 && isPreviewDragging.value) {
      if (e.cancelable) e.preventDefault();
      previewPanX.value = previewInitPanX.value + (t.clientX - previewDragStartX.value);
      previewPanY.value = previewInitPanY.value + (t.clientY - previewDragStartY.value);
    }
  }
};

const handleStageTouchEnd = (e) => {
  if (isPreviewPinching.value) {
    if (!e.touches || e.touches.length < 2) {
      isPreviewPinching.value = false;
    }
    return;
  }

  isPreviewDragging.value = false;

  // NEVER swipe to next/prev photo if zoomed in!
  if (previewZoom.value > 1.05) return;

  if (e.changedTouches && e.changedTouches.length > 0) {
    const diffX = e.changedTouches[0].screenX - swipeStartX.value;
    const diffY = e.changedTouches[0].screenY - swipeStartY.value;
    if (Math.abs(diffX) > Math.abs(diffY) && Math.abs(diffX) > 40) {
      if (diffX > 0) {
        navigatePreview(-1);
      } else {
        navigatePreview(1);
      }
    }
  }
};

const handleStageWheel = (e) => {
  const delta = e.deltaY < 0 ? 0.35 : -0.35;
  setPreviewZoom(previewZoom.value + delta);
};

const handleStageMouseDown = (e) => {
  if (previewZoom.value > 1.05) {
    isPreviewDragging.value = true;
    previewDragStartX.value = e.clientX;
    previewDragStartY.value = e.clientY;
    previewInitPanX.value = previewPanX.value;
    previewInitPanY.value = previewPanY.value;
    e.preventDefault();
  }
};

const handleStageMouseMove = (e) => {
  if (previewZoom.value > 1.05 && isPreviewDragging.value) {
    previewPanX.value = previewInitPanX.value + (e.clientX - previewDragStartX.value);
    previewPanY.value = previewInitPanY.value + (e.clientY - previewDragStartY.value);
  }
};

const handleStageMouseUp = () => {
  isPreviewDragging.value = false;
};

const openPreview = (photoOrItem, list = null) => {
  const photoData = photoOrItem?.photo_data ? photoOrItem.photo_data : photoOrItem;
  if (!photoData) return;
  resetPreviewZoom();
  previewLoadedSize.value = { width: 0, height: 0 };
  previewPhoto.value = photoData;
  if (Array.isArray(list) && list.length > 0) {
    previewList.value = list;
  } else {
    previewList.value = filteredItems.value;
  }
};

const closePreview = () => {
  resetPreviewZoom();
  previewPhoto.value = null;
  previewList.value = [];
};

const handlePreviewImgLoad = (e) => {
  if (e?.target) {
    previewLoadedSize.value = {
      width: e.target.naturalWidth || 0,
      height: e.target.naturalHeight || 0
    };
  }
};

const handlePreviewKeyDown = (e) => {
  if (!previewPhoto.value) return;
  if (e.key === 'Escape') {
    if (previewZoom.value > 1.05) {
      resetPreviewZoom();
    } else {
      closePreview();
    }
  } else if (e.key === 'ArrowLeft') {
    if (previewZoom.value <= 1.05) {
      e.preventDefault();
      navigatePreview(1);
    }
  } else if (e.key === 'ArrowRight') {
    if (previewZoom.value <= 1.05) {
      e.preventDefault();
      navigatePreview(-1);
    }
  }
};

const homeUrl = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/`;

const attachFirestoreListeners = () => {
  if (unsubItems) unsubItems();
  if (unsubGroups) unsubGroups();
  if (unsubOverrides) unsubOverrides();
  if (unsubCustom) unsubCustom();

  unsubItems = subscribeToCurationItems((items) => {
    curationItems.value = items;
  });

  unsubGroups = subscribeToSubGroups((groups) => {
    subGroups.value = groups;
  });

  unsubOverrides = subscribeToPhotoOverrides((overrides) => {
    photoOverrides.value = overrides || {};
  });

  if (db) {
    unsubCustom = onSnapshot(collection(db, 'custom_photos'), (snap) => {
      const ids = new Set();
      const list = [];
      snap.forEach(d => {
        ids.add(d.id);
        const data = d.data();
        if (data?.id) ids.add(data.id);
        list.push({ ...data, id: data?.id || d.id });
      });
      customPhotoIds.value = ids;
      customPhotosList.value = list;
      customPhotosLoaded.value = true;
    }, (err) => console.warn('custom_photos listener in curation:', err));
  }
};

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', handlePreviewKeyDown);
  }
  unsubAuth = subscribeToAuth(async (user) => {
    currentUser.value = user;
    isOwner.value = isUserOwner(user);
    isAuthLoading.value = false;

    // Re-attach Firestore listeners on auth state change so signing in immediately loads votes & groups
    attachFirestoreListeners();

    if (user) {
      const key = await getGeminiApiKey(user);
      geminiApiKey.value = key;
    }
  });
});

onUnmounted(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handlePreviewKeyDown);
  }
  if (unsubAuth) unsubAuth();
  if (unsubItems) unsubItems();
  if (unsubGroups) unsubGroups();
  if (unsubOverrides) unsubOverrides();
  if (unsubCustom) unsubCustom();
});

// Computed photo stats & calculations
const calculateScore = (votes = {}) => {
  let score = 0;
  for (const uid in votes) {
    score += (votes[uid]?.score || 0);
  }
  return score;
};

const countVotes = (votes = {}) => {
  return Object.keys(votes).length;
};

// Voter Details Modal State
const showVotersModal = ref(false);
const activeVotersPhoto = ref(null);

const openVotersModal = (photoItem) => {
  activeVotersPhoto.value = photoItem;
  showVotersModal.value = true;
};

const closeVotersModal = () => {
  showVotersModal.value = false;
  activeVotersPhoto.value = null;
};

const getVotersList = (votes = {}) => {
  return Object.entries(votes || {}).map(([uid, v]) => ({
    uid,
    score: v.score,
    name: v.user_name || v.user_email?.split('@')[0] || 'מדרג',
    email: v.user_email || '',
    photo: v.user_photo || '',
    timestamp: v.timestamp ? new Date(v.timestamp).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : ''
  })).sort((a, b) => b.score - a.score);
};

const getScoreEmoji = (score) => {
  if (score === 2) return { emoji: '🔥', text: 'חובה בתערוכה (+2)', color: 'text-amber-400 bg-amber-500/10 border-amber-500/30' };
  if (score === 1) return { emoji: '👍', text: 'מוצלחת מאוד (+1)', color: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30' };
  if (score === 0) return { emoji: '🤔', text: 'מתלבט (0)', color: 'text-slate-400 bg-slate-500/10 border-slate-500/30' };
  return { emoji: '👎', text: 'פחות מתאים (-1)', color: 'text-rose-400 bg-rose-500/10 border-rose-500/30' };
};

const initialPhotoIds = computed(() => {
  return new Set((props.initialPhotos || []).map(p => p.id));
});

// Automatically derive exhibition items from initialPhotos (195 exhibition candidates)
const defaultExhibitionItems = computed(() => {
  const overrides = photoOverrides.value || {};
  return (props.initialPhotos || [])
    .filter(p => (p.is_exhibition_candidate || p.exhibition?.candidate) && !overrides[p.id]?.deleted)
    .map(p => {
      const ov = overrides[p.id] || {};
      const score = p.exhibition_score || p.exhibition?.score || 1;
      // Link 2 / Score 2 (121 photos) -> 'maybe' (מועמדות אפשריות)
      // Link 1 / Score 1 (74 photos) -> 'pool' (מאגר כללי לתערוכה)
      const status = score === 2 ? 'maybe' : 'pool';
      return {
        id: p.id,
        photo_id: p.id,
        photo_data: {
          id: p.id,
          title: p.title || p.ai?.title || p.filename || '',
          title_en: p.title_en || p.ai?.title_en || '',
          thumbnail: ov.thumb_url || p.thumb_url || p.paths?.thumbnail || p.thumbnail || '',
          display: ov.display_url || p.display_url || p.paths?.display || p.display || '',
          species_he: p.species_he || p.ai?.species_hebrew || '',
          species_en: p.species_en || p.ai?.species_en || '',
          species_la: p.species_la || p.ai?.species_latin || '',
          category: p.category || p.ai?.category || 'wildlife',
          humorous_description: p.humorous_description || p.ai?.humorous_description || '',
          humorous_description_en: p.humorous_description_en || p.ai?.humorous_description_en || '',
          exhibition_score: score,
          dimensions: ov.dimensions || p.dimensions || {},
          exif: ov.exif || p.exif || {}
        },
        area: 'exhibition',
        status: status,
        group_id: null,
        group_name: null,
        votes: {},
        ai_critique: null,
        notes: '',
        is_default: true
      };
    });
});

// Merged items: default exhibition candidates + any custom overrides/votes from Firestore
const effectiveCurationItems = computed(() => {
  const overrides = photoOverrides.value || {};
  const map = new Map();
  for (const item of defaultExhibitionItems.value) {
    map.set(item.id, item);
  }

  for (const fireItem of curationItems.value) {
    const key = fireItem.photo_id || fireItem.id;

    // Skip if deleted via photo_overrides or explicitly removed from exhibition
    if (overrides[key]?.deleted || fireItem.status === 'removed') {
      map.delete(key);
      continue;
    }

    // If this was an uploaded custom photo (not in static catalog) and it was deleted from custom_photos, hide it
    if (customPhotosLoaded.value && !initialPhotoIds.value.has(key) && !customPhotoIds.value.has(key)) {
      map.delete(key);
      continue;
    }

    if (map.has(key)) {
      const def = map.get(key);

      // Clean status & area resolution:
      // Status comes from Firestore if present, otherwise from default ('maybe' for score 2, 'pool' for score 1).
      // NEVER force photos into 'sure' automatically! Only manual owner moves belong in 'sure'.
      const finalStatus = fireItem.status || def.status;
      const finalArea = (fireItem.area && fireItem.area !== 'pool') ? fireItem.area : (def.area || 'exhibition');

      map.set(key, {
        ...def,
        ...fireItem,
        area: finalArea,
        status: finalStatus,
        photo_data: { ...def.photo_data, ...(fireItem.photo_data || {}) }
      });
    } else {
      map.set(key, fireItem);
    }
  }

  return Array.from(map.values());
});

// Filtered items: Candidate pool (maybe, pool) is SHARED across all areas!
// Confirmed 'sure' items are filtered by activeArea, PLUS any backup ('potential') items from other areas.
const filteredItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return effectiveCurationItems.value.filter(item => {
    if (item.status === 'sure' && activeArea.value !== 'all') {
      const itemArea = normalizeArea(item.area);
      const isBackupForCurrent = isItemBackupForArea(item, activeArea.value);
      if (itemArea !== activeArea.value && !isBackupForCurrent) return false;
    }
    // Search query match
    if (q) {
      const title = (item.photo_data?.title || '').toLowerCase();
      const species = (item.photo_data?.species_he || item.photo_data?.species_en || '').toLowerCase();
      if (!title.includes(q) && !species.includes(q)) return false;
    }
    return true;
  });
});

// Check whether a 'sure' item/group is currently displayed as a backup/potential from another area
const isBackupInCurrentView = (item) => {
  return isItemBackupForArea(item, activeArea.value);
};

// Cross-area 'sure' awareness: species & items already confirmed in exhibition, wall, and ofra
const showCrossAreaSummary = ref(false);

const sureBreakdown = computed(() => {
  const itemsByArea = {
    exhibition: [],
    wall: [],
    ofra: []
  };
  const speciesByArea = {
    exhibition: new Set(),
    wall: new Set(),
    ofra: new Set()
  };

  const addSpecies = (set, photoData) => {
    const he = (photoData?.species_he || '').trim().toLowerCase();
    const en = (photoData?.species_en || '').trim().toLowerCase();
    if (he && he !== 'כללי' && he !== 'ללא') set.add(he);
    if (en && en !== 'general') set.add(en);
  };

  for (const item of effectiveCurationItems.value) {
    if (item.status !== 'sure') continue;
    const area = normalizeArea(item.area);
    itemsByArea[area].push(item);
    addSpecies(speciesByArea[area], item.photo_data);
  }

  for (const g of subGroups.value) {
    if (g.status !== 'sure') continue;
    const area = normalizeArea(g.area);
    const winner = g.winner_id ? effectiveCurationItems.value.find(i => i.id === g.winner_id || i.photo_id === g.winner_id) : null;
    const photos = winner ? [winner] : effectiveCurationItems.value.filter(i => i.group_id === g.id);
    for (const p of photos) {
      addSpecies(speciesByArea[area], p.photo_data);
    }
  }

  return { itemsByArea, speciesByArea };
});

const otherSureAreasSummary = computed(() => {
  if (activeArea.value === 'all') return [];
  return getOtherAreas(activeArea.value).map(area => ({
    ...area,
    items: sureBreakdown.value.itemsByArea[area.id] || []
  }));
});

const otherSureItemsCombined = computed(() => {
  return otherSureAreasSummary.value.flatMap(a =>
    a.items.map(item => ({ item, areaMeta: a }))
  );
});

const getSureSpeciesMatches = (item, excludeOwnSureArea = false) => {
  if (!item) return [];
  const he = (item.photo_data?.species_he || '').trim().toLowerCase();
  const en = (item.photo_data?.species_en || '').trim().toLowerCase();
  if ((!he || he === 'כללי' || he === 'ללא') && (!en || en === 'general')) return [];

  const ownArea = excludeOwnSureArea && item.status === 'sure' ? normalizeArea(item.area) : null;
  const matches = [];
  for (const area of CURATION_AREAS) {
    if (ownArea && area.id === ownArea) continue;
    const spSet = sureBreakdown.value.speciesByArea[area.id];
    if ((he && spSet?.has(he)) || (en && spSet?.has(en))) {
      matches.push(area);
    }
  }
  return matches;
};

const getGroupSpeciesMatches = (group) => {
  if (!group) return [];
  const winner = group.winner_id ? effectiveCurationItems.value.find(i => i.id === group.winner_id || i.photo_id === group.winner_id) : null;
  const photos = winner ? [winner] : getGroupPhotos(group.id);
  const excludeOwn = group.status === 'sure';
  const ownArea = excludeOwn ? normalizeArea(group.area) : null;
  const foundMap = new Map();
  for (const p of photos) {
    for (const m of getSureSpeciesMatches(p, false)) {
      if (ownArea && m.id === ownArea) continue;
      foundMap.set(m.id, m);
    }
  }
  return Array.from(foundMap.values());
};

// Helper: get all photos assigned to a sub-group
const getGroupPhotos = (groupId) => {
  return effectiveCurationItems.value.filter(i => i.group_id === groupId);
};

// Helper: get the winning photo object for a sub-group (if chosen)
const getGroupWinnerPhoto = (group) => {
  if (!group || !group.winner_id) return null;
  return effectiveCurationItems.value.find(i => (i.photo_id === group.winner_id || i.id === group.winner_id)) || null;
};

// Preview Lightbox Context (Live item, sub-group siblings, resolution & navigation)
const activePreviewItem = computed(() => {
  if (!previewPhoto.value) return null;
  const pid = previewPhoto.value.id;
  return effectiveCurationItems.value.find(i => i.photo_id === pid || i.id === pid) || null;
});

const activePreviewGroup = computed(() => {
  const gid = activePreviewItem.value?.group_id;
  if (!gid) return null;
  return subGroups.value.find(g => g.id === gid) || null;
});

const activePreviewSiblings = computed(() => {
  if (!activePreviewGroup.value) return [];
  return getGroupPhotos(activePreviewGroup.value.id);
});

const activePreviewNavList = computed(() => {
  if (activePreviewSiblings.value.length > 1) return activePreviewSiblings.value;
  if (previewList.value.length > 0) return previewList.value;
  return filteredItems.value;
});

const activePreviewIndex = computed(() => {
  if (!previewPhoto.value) return -1;
  const pid = previewPhoto.value.id;
  return activePreviewNavList.value.findIndex(i => (i.photo_id === pid || i.id === pid || i.photo_data?.id === pid));
});

const navigatePreview = (delta) => {
  const list = activePreviewNavList.value;
  if (!list || list.length <= 1) return;
  const cur = activePreviewIndex.value;
  const nextIdx = cur === -1 ? 0 : (cur + delta + list.length) % list.length;
  const nextItem = list[nextIdx];
  if (nextItem) {
    resetPreviewZoom();
    previewLoadedSize.value = { width: 0, height: 0 };
    previewPhoto.value = nextItem.photo_data || nextItem;
  }
};

const previewResolutionText = computed(() => {
  const p = activePreviewItem.value?.photo_data || previewPhoto.value;
  const w = p?.dimensions?.width || p?.width || previewLoadedSize.value.width || 0;
  const h = p?.dimensions?.height || p?.height || previewLoadedSize.value.height || 0;
  if (!w || !h) return '';
  const mp = ((w * h) / 1000000).toFixed(1);
  return `${w}×${h} (${mp}MP)`;
});

// Sub-group judge recommendations for winner
const getPhotoRecommendations = (group, photoId) => {
  if (!group || !group.winner_recommendations) return [];
  return Object.entries(group.winner_recommendations)
    .filter(([, rec]) => rec && rec.photo_id === photoId)
    .map(([uid, rec]) => ({ uid, ...rec }));
};

const hasUserRecommended = (group, photoId) => {
  if (!currentUser.value || !group?.winner_recommendations) return false;
  return group.winner_recommendations[currentUser.value.uid]?.photo_id === photoId;
};

const handleRecommendWinner = async (group, photo) => {
  let activeUser = currentUser.value;
  if (!activeUser) {
    try {
      activeUser = await loginWithGoogle();
      if (activeUser) currentUser.value = activeUser;
    } catch (e) {
      alert('כדי להמליץ על תמונה מנצחת יש להתחבר עם חשבון Google.');
      return;
    }
    if (!activeUser) return;
  }
  const photoId = photo.photo_id || photo.id;
  try {
    await recommendGroupWinner(group.id, activeUser, photoId);
  } catch (err) {
    console.error('Recommend winner error:', err);
    alert('שגיאה בשמירת ההמלצה: ' + (err.message || err));
  }
};

// Sub-groups: Candidate pool is SHARED; confirmed 'sure' groups are filtered by activeArea (plus backup groups)
const activeSubGroups = computed(() => {
  return subGroups.value.filter(g => {
    if (g.status === 'sure' && activeArea.value !== 'all') {
      const groupArea = normalizeArea(g.area);
      const isBackupForCurrent = isItemBackupForArea(g, activeArea.value);
      if (groupArea !== activeArea.value && !isBackupForCurrent) return false;
    }
    return true;
  });
});

const activeGroupIds = computed(() => new Set(activeSubGroups.value.map(g => g.id)));

// Search filter for groups
const groupMatchesSearch = (group) => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return true;
  if ((group.name || '').toLowerCase().includes(q)) return true;
  const photos = getGroupPhotos(group.id);
  return photos.some(p => {
    const title = (p.photo_data?.title || '').toLowerCase();
    const species = (p.photo_data?.species_he || p.photo_data?.species_en || '').toLowerCase();
    return title.includes(q) || species.includes(q);
  });
};

// Sub-groups categorized by column status (primary items first, backups after)
const sureGroups = computed(() => {
  return activeSubGroups.value
    .filter(g => g.status === 'sure' && groupMatchesSearch(g))
    .sort((a, b) => Number(isBackupInCurrentView(a)) - Number(isBackupInCurrentView(b)));
});
const maybeGroups = computed(() => {
  return activeSubGroups.value.filter(g => (!g.status || g.status === 'maybe') && groupMatchesSearch(g));
});
const poolGroups = computed(() => {
  return activeSubGroups.value.filter(g => g.status === 'pool' && groupMatchesSearch(g));
});
const rejectedGroups = computed(() => {
  return activeSubGroups.value.filter(g => g.status === 'rejected' && groupMatchesSearch(g));
});

// Standalone photos per column (excluding photos that belong to an active sub-group)
const surePhotos = computed(() => {
  return filteredItems.value
    .filter(i => i.status === 'sure' && (!i.group_id || !activeGroupIds.value.has(i.group_id)))
    .sort((a, b) => Number(isBackupInCurrentView(a)) - Number(isBackupInCurrentView(b)));
});
const maybePhotos = computed(() => {
  return filteredItems.value.filter(i => i.status === 'maybe' && (!i.group_id || !activeGroupIds.value.has(i.group_id)));
});
const poolPhotos = computed(() => {
  return filteredItems.value.filter(i => (i.status === 'pool' || !i.status) && (!i.group_id || !activeGroupIds.value.has(i.group_id)));
});
const rejectedPhotos = computed(() => {
  return filteredItems.value.filter(i => i.status === 'rejected' && (!i.group_id || !activeGroupIds.value.has(i.group_id)));
});

// Total count per column (groups + standalone photos)
const sureCount = computed(() => sureGroups.value.length + surePhotos.value.length);
const maybeCount = computed(() => maybeGroups.value.length + maybePhotos.value.length);
const poolCount = computed(() => poolGroups.value.length + poolPhotos.value.length);
const rejectedCount = computed(() => rejectedGroups.value.length + rejectedPhotos.value.length);

// Area counts: candidate pool is shared, only confirmed 'sure' items are partitioned
const areaCounts = computed(() => {
  const allGroupIds = new Set(subGroups.value.map(g => g.id));
  const countFor = (areaTarget) => {
    if (areaTarget === 'all') {
      return effectiveCurationItems.value.filter(i => !i.group_id || !allGroupIds.has(i.group_id)).length + subGroups.value.length;
    }
    const standalone = effectiveCurationItems.value.filter(i => {
      if (i.group_id && allGroupIds.has(i.group_id)) return false;
      if (i.status === 'sure') {
        return normalizeArea(i.area) === areaTarget || isItemBackupForArea(i, areaTarget);
      }
      return true; // shared candidate pool
    }).length;

    const groups = subGroups.value.filter(g => {
      if (g.status === 'sure') {
        return normalizeArea(g.area) === areaTarget || isItemBackupForArea(g, areaTarget);
      }
      return true;
    }).length;

    return standalone + groups;
  };

  return {
    exhibition: countFor('exhibition'),
    wall: countFor('wall'),
    ofra: countFor('ofra'),
    all: countFor('all')
  };
});

// Backward-compatibility aliases
const sureItems = surePhotos;
const maybeItems = maybePhotos;
const poolItems = poolPhotos;
const rejectedItems = rejectedPhotos;
const groupItems = computed(() => filteredItems.value.filter(i => Boolean(i.group_id)));

// Multi-selection state for creating groups easily
const selectedPhotoIds = ref(new Set());
const showCreateGroupFromSelectionModal = ref(false);
const selectionGroupName = ref('');
const selectionGroupArea = ref('exhibition');
const selectionGroupStatus = ref('maybe'); // 'maybe' | 'sure' | 'pool'
const selectionExistingGroupId = ref('');

const isPhotoSelected = (photoId) => {
  return selectedPhotoIds.value.has(photoId);
};

const togglePhotoSelection = (photoId) => {
  const next = new Set(selectedPhotoIds.value);
  if (next.has(photoId)) {
    next.delete(photoId);
  } else {
    next.add(photoId);
  }
  selectedPhotoIds.value = next;
};

const clearSelection = () => {
  selectedPhotoIds.value = new Set();
};

const selectedPhotosList = computed(() => {
  return effectiveCurationItems.value.filter(i => selectedPhotoIds.value.has(i.photo_id || i.id));
});

const openCreateGroupFromSelection = () => {
  if (selectedPhotoIds.value.size === 0) return;
  const species = selectedPhotosList.value.map(p => p.photo_data?.species_he).filter(Boolean);
  const uniqueSpecies = [...new Set(species)];
  if (uniqueSpecies.length === 1) {
    selectionGroupName.value = `${uniqueSpecies[0]} - בחירה`;
  } else if (selectedPhotosList.value[0]?.photo_data?.title) {
    selectionGroupName.value = `${selectedPhotosList.value[0].photo_data.title} - חלופות`;
  } else {
    selectionGroupName.value = 'תת-קבוצה חדשה';
  }

  selectionGroupArea.value = activeArea.value !== 'all' ? normalizeArea(activeArea.value) : 'exhibition';
  selectionGroupStatus.value = 'maybe';
  selectionExistingGroupId.value = '';
  showCreateGroupFromSelectionModal.value = true;
};

const handleConfirmCreateGroupFromSelection = async () => {
  if (selectedPhotoIds.value.size === 0) return;
  try {
    let targetGroupId = selectionExistingGroupId.value;
    let targetGroupName = '';

    if (!targetGroupId) {
      const name = selectionGroupName.value.trim() || 'תת-קבוצה חדשה';
      targetGroupId = await createSubGroup(name, selectionGroupArea.value, selectionGroupStatus.value);
      targetGroupName = name;
    } else {
      const existing = subGroups.value.find(g => g.id === targetGroupId);
      targetGroupName = existing ? existing.name : '';
    }

    for (const photoItem of selectedPhotosList.value) {
      await assignPhotoToGroup(
        photoItem.photo_id || photoItem.id,
        targetGroupId,
        targetGroupName,
        photoItem.photo_data
      );
    }

    clearSelection();
    showCreateGroupFromSelectionModal.value = false;
  } catch (err) {
    console.error('Group creation from selection error:', err);
  }
};

// Voting Actions
const handleVote = async (photoId, score) => {
  let activeUser = currentUser.value;
  if (!activeUser) {
    try {
      activeUser = await loginWithGoogle();
      if (activeUser) {
        currentUser.value = activeUser;
      }
    } catch (e) {
      alert('כדי לדרג תמונות יש להתחבר עם חשבון Google.\nאם חלון ההתחברות נחסם (למשל מתוך וואטסאפ), פתח את הקישור בדפדפן רגיל (Chrome/Safari) ולחץ על "התחבר להצבעה" בראש הדף.');
      return;
    }
    if (!activeUser) return;
  }

  const item = effectiveCurationItems.value.find(i => i.photo_id === photoId || i.id === photoId);
  if (!item) return;
  const currentVote = item?.votes?.[activeUser.uid]?.score;

  try {
    if (currentVote === score) {
      await removeVoteOnCurationItem(photoId, activeUser);
    } else {
      await voteOnCurationItem(photoId, activeUser, score, item.photo_data);
    }
  } catch (err) {
    console.error('Vote error:', err);
    alert('שגיאה בשמירת הדירוג: ' + (err.message || err));
  }
};

// Moving photo between statuses
const handleMoveStatus = async (photoId, newStatus, newArea = null) => {
  if (!isOwner.value) {
    if (!currentUser.value) {
      try { await loginWithGoogle(); } catch (e) {}
    }
    return;
  }
  const item = effectiveCurationItems.value.find(i => i.photo_id === photoId || i.id === photoId);
  try {
    const updates = { status: newStatus, is_manual_move: true };
    if (newStatus === 'sure') {
      updates.area = newArea || (activeArea.value !== 'all' ? normalizeArea(activeArea.value) : 'exhibition');
    } else if (newArea) {
      updates.area = newArea;
    }
    await updateCurationStatus(photoId, updates, item?.photo_data);
  } catch (err) {
    console.error('Status update error:', err);
  }
};

// Remove photo from exhibition curation board (without deleting from main gallery)
const handleRemoveFromCuration = async (item) => {
  if (!isOwner.value || !item) return;
  const title = item.photo_data?.title || item.id || 'תמונה זו';
  if (!confirm(`האם להסיר את "${title}" מלוח התערוכה?\n(התמונה תישאר בגלריה הראשית של האתר)`)) {
    return;
  }
  const photoId = item.photo_id || item.id;
  try {
    if (initialPhotoIds.value.has(photoId)) {
      await updateCurationStatus(photoId, { status: 'removed', groupId: null, groupName: null, is_manual_move: true }, item.photo_data);
    } else {
      await removeCurationItem(photoId);
    }
    if (previewPhoto.value && (previewPhoto.value.id === photoId)) {
      previewPhoto.value = null;
    }
  } catch (err) {
    console.error('Remove from curation error:', err);
    alert('שגיאה בהסרה מהתערוכה: ' + err.message);
  }
};

// Moving group between columns
const handleMoveGroupStatus = async (groupId, newStatus, newArea = null) => {
  if (!isOwner.value) return;
  try {
    const updates = { status: newStatus, is_manual_move: true };
    if (newStatus === 'sure') {
      updates.area = newArea || (activeArea.value !== 'all' ? normalizeArea(activeArea.value) : 'exhibition');
    }
    await updateSubGroup(groupId, updates);
    const g = subGroups.value.find(x => x.id === groupId);
    if (g) {
      g.status = newStatus;
      if (updates.area) g.area = updates.area;
    }
  } catch (err) {
    console.error('Move group status error:', err);
  }
};

// Move item to a specific area ('exhibition' | 'wall' | 'ofra')
const handleMoveItemArea = async (photoId, targetArea) => {
  if (!isOwner.value || !targetArea) return;
  await handleMoveStatus(photoId, 'sure', normalizeArea(targetArea));
};

// Move group to a specific area ('exhibition' | 'wall' | 'ofra')
const handleMoveGroupArea = async (groupId, targetArea) => {
  if (!isOwner.value || !targetArea) return;
  await handleMoveGroupStatus(groupId, 'sure', normalizeArea(targetArea));
};

// Toggle backup/potential flag for a 'sure' photo in a target area
const handleToggleBackup = async (item, targetArea) => {
  if (!isOwner.value || !item || !targetArea || targetArea === 'all') return;
  const photoId = item.photo_id || item.id;
  const field = getBackupFieldForArea(targetArea);
  try {
    await updateCurationStatus(photoId, { [field]: !item[field] }, item.photo_data);
  } catch (err) {
    console.error('Toggle backup error:', err);
  }
};

// Toggle backup/potential flag for a 'sure' sub-group in a target area
const handleToggleGroupBackup = async (group, targetArea) => {
  if (!isOwner.value || !group || !targetArea || targetArea === 'all') return;
  const field = getBackupFieldForArea(targetArea);
  try {
    const next = !group[field];
    await updateSubGroup(group.id, { [field]: next });
    group[field] = next;
  } catch (err) {
    console.error('Toggle group backup error:', err);
  }
};

// Pick sub-group winner
const handleSelectGroupWinner = async (group, winnerPhoto) => {
  if (!isOwner.value) return;
  try {
    await updateSubGroup(group.id, { winner_id: winnerPhoto.id });
    group.winner_id = winnerPhoto.id;
  } catch (err) {
    console.error('Pick winner error:', err);
  }
};

// Clear group winner (revert to undecided)
const handleClearGroupWinner = async (group) => {
  if (!isOwner.value) return;
  try {
    await updateSubGroup(group.id, { winner_id: null });
    group.winner_id = null;
  } catch (err) {
    console.error('Clear winner error:', err);
  }
};

// Remove photo from group (make it standalone again)
const handleRemoveFromGroup = async (photoId) => {
  if (!isOwner.value) return;
  try {
    await removePhotoFromGroup(photoId);
    if (activeDecisionGroup.value && activeDecisionGroup.value.winner_id === photoId) {
      await updateSubGroup(activeDecisionGroup.value.id, { winner_id: null });
      activeDecisionGroup.value.winner_id = null;
    }
  } catch (err) {
    console.error('Remove from group error:', err);
  }
};

// Delete sub-group
const handleDeleteGroup = async (groupId) => {
  if (!isOwner.value) return;
  if (!confirm('האם אתה בטוח שברצונך לפרק תת-קבוצה זו? התמונות יישארו בלוח כעצמאיות.')) return;
  try {
    const photos = getGroupPhotos(groupId);
    for (const p of photos) {
      await removePhotoFromGroup(p.photo_id || p.id);
    }
    await deleteSubGroup(groupId);
    if (activeDecisionGroup.value?.id === groupId) {
      closeDecisionModal();
    }
  } catch (err) {
    console.error('Delete group error:', err);
  }
};

// Decision Modal openers
const openDecisionModal = (group) => {
  activeDecisionGroup.value = group;
  showDecisionModal.value = true;
};

const closeDecisionModal = () => {
  showDecisionModal.value = false;
  activeDecisionGroup.value = null;
};

// Assign Photo Modal openers
const openAssignPhotoModal = (photoItem) => {
  assigningPhoto.value = photoItem;
  assignSelectedGroupId.value = activeSubGroups.value[0]?.id || '';
  assignNewGroupName.value = '';
  showAssignModal.value = true;
};

const closeAssignModal = () => {
  showAssignModal.value = false;
  assigningPhoto.value = null;
};

const handleConfirmAssign = async () => {
  if (!assigningPhoto.value) return;
  try {
    let targetGroupId = assignSelectedGroupId.value;
    let targetGroupName = '';

    if (!targetGroupId && assignNewGroupName.value.trim()) {
      targetGroupId = await createSubGroup(
        assignNewGroupName.value.trim(),
        assigningPhoto.value.area || activeArea.value || 'exhibition',
        assigningPhoto.value.status || 'maybe'
      );
      targetGroupName = assignNewGroupName.value.trim();
    } else {
      const g = subGroups.value.find(x => x.id === targetGroupId);
      targetGroupName = g ? g.name : '';
    }

    if (targetGroupId) {
      await assignPhotoToGroup(
        assigningPhoto.value.photo_id || assigningPhoto.value.id,
        targetGroupId,
        targetGroupName,
        assigningPhoto.value.photo_data
      );
    }
    closeAssignModal();
  } catch (err) {
    console.error('Assign photo error:', err);
  }
};

// Add photo to active group inside decision modal
const addPhotosAvailable = computed(() => {
  if (!activeDecisionGroup.value) return [];
  const existingIds = new Set(getGroupPhotos(activeDecisionGroup.value.id).map(p => p.photo_id || p.id));
  const q = addPhotoSearch.value.trim().toLowerCase();
  return (props.initialPhotos || [])
    .filter(p => !existingIds.has(p.id))
    .filter(p => {
      if (!q) return true;
      const title = (p.title || p.ai?.title || '').toLowerCase();
      const species = (p.species_he || p.ai?.species_hebrew || '').toLowerCase();
      return title.includes(q) || species.includes(q);
    })
    .slice(0, 24);
});

const handleAddPhotoToActiveGroup = async (photo) => {
  if (!activeDecisionGroup.value || !isOwner.value) return;
  try {
    await assignPhotoToGroup(photo.id, activeDecisionGroup.value.id, activeDecisionGroup.value.name, {
      id: photo.id,
      title: photo.title || photo.filename,
      thumbnail: photo.thumb_url || photo.thumbnail,
      display: photo.display_url || photo.display,
      species_he: photo.species_he,
      species_en: photo.species_en,
      category: photo.category,
      exif: photo.exif || {}
    });
    showAddPhotoToGroupModal.value = false;
    addPhotoSearch.value = '';
  } catch (err) {
    console.error('Add photo to active group error:', err);
  }
};

// Drag & Drop
const draggedItem = ref(null); // { type: 'photo' | 'group', id: string }

const handleDragPhotoStart = (e, photoId) => {
  draggedItem.value = { type: 'photo', id: photoId };
  e.dataTransfer.effectAllowed = 'move';
};

const handleDragGroupStart = (e, groupId) => {
  draggedItem.value = { type: 'group', id: groupId };
  e.dataTransfer.effectAllowed = 'move';
};

const handleDrop = async (newStatus) => {
  if (!draggedItem.value || !isOwner.value) return;
  if (draggedItem.value.type === 'photo') {
    await handleMoveStatus(draggedItem.value.id, newStatus);
  } else if (draggedItem.value.type === 'group') {
    await handleMoveGroupStatus(draggedItem.value.id, newStatus);
  }
  draggedItem.value = null;
};

// Sub-group Creation
const handleCreateGroup = async () => {
  const name = newGroupName.value.trim();
  if (!name) return;
  try {
    await createSubGroup(name, newGroupArea.value, newGroupStatus.value);
    newGroupName.value = '';
    newGroupStatus.value = 'maybe';
    showCreateGroupModal.value = false;
  } catch (err) {
    console.error('Create group error:', err);
  }
};

// Gemini AI Critique
const handleRequestCritique = async (item) => {
  if (!isOwner.value) {
    alert('ניתוח AI זמין לבעל האתר בלבד.');
    return;
  }

  isAnalyzing.value = true;
  activeCritiquePhoto.value = item;
  activeCritiqueText.value = '';

  try {
    const text = await requestPhotoCritique(item.photo_data, geminiApiKey.value);
    activeCritiqueText.value = text;
    await saveGeminiCritique(item.photo_id || item.id, text);
  } catch (err) {
    activeCritiqueText.value = `שגיאה בקבלת ניתוח: ${err.message}`;
  } finally {
    isAnalyzing.value = false;
  }
};

// Gemini Head-to-Head Comparison
const handleCompareGroup = async (group) => {
  if (!isOwner.value) {
    alert('השוואת AI זמינה לבעל האתר בלבד.');
    return;
  }

  const photos = getGroupPhotos(group.id);
  if (photos.length < 2) {
    alert('יש להוסיף לפחות 2 תמונות לתת-הקבוצה לפני שניתן להשוות.');
    return;
  }

  isAnalyzing.value = true;
  activeComparisonGroup.value = group;
  activeComparisonText.value = '';

  try {
    const text = await requestGroupComparison(group.name, photos, geminiApiKey.value);
    activeComparisonText.value = text;
    await updateSubGroup(group.id, { ai_comparison: text });
  } catch (err) {
    activeComparisonText.value = `שגיאה בהשוואה: ${err.message}`;
  } finally {
    isAnalyzing.value = false;
  }
};

// Gemini API Key Save
const handleSaveApiKey = async () => {
  if (!tempApiKey.value.trim()) return;
  await saveGeminiApiKey(tempApiKey.value, currentUser.value);
  geminiApiKey.value = tempApiKey.value.trim();
  showApiKeyModal.value = false;
};

// Gallery Import Search & Selection
const importAvailablePhotos = computed(() => {
  const existingIds = new Set(curationItems.value.map(i => i.photo_id || i.id));
  const q = importSearch.value.trim().toLowerCase();

  return props.initialPhotos
    .filter(p => !existingIds.has(p.id))
    .filter(p => {
      if (!q) return true;
      const title = (p.title || p.ai?.title || '').toLowerCase();
      const spHe = (p.ai?.species_hebrew || '').toLowerCase();
      const spEn = (p.ai?.species_en || '').toLowerCase();
      const tags = (p.ai?.tags || []).join(' ').toLowerCase();
      return title.includes(q) || spHe.includes(q) || spEn.includes(q) || tags.includes(q);
    })
    .slice(0, 48);
});

const toggleImportItem = (photo) => {
  if (importSelected.value.has(photo.id)) {
    importSelected.value.delete(photo.id);
  } else {
    importSelected.value.add(photo.id);
  }
  // Trigger reactivity
  importSelected.value = new Set(importSelected.value);
};

const handleExecuteImport = async () => {
  if (importSelected.value.size === 0) return;
  isImporting.value = true;

  try {
    const selectedPhotosList = props.initialPhotos.filter(p => importSelected.value.has(p.id));
    await batchAddPhotosToCuration(selectedPhotosList, importTargetArea.value, 'pool');
    importSelected.value.clear();
    showImportModal.value = false;
  } catch (err) {
    console.error('Import error:', err);
  } finally {
    isImporting.value = false;
  }
};

// Export full list of photo names grouped by their location (Owner only)
const exportPhotoNamesList = async () => {
  if (!isOwner.value) return;

  const isGeneratedPhotoId = (val) => /^photo_\d+_/i.test(String(val || '').trim());
  const cleanOriginalName = (val) => {
    const str = String(val || '').trim();
    return (!str || isGeneratedPhotoId(str)) ? '' : str;
  };

  // Auto-recover any missing original filenames from system_logs before exporting
  const recoveredMap = new Map();
  if ((customPhotosList.value || []).some(p => !p.original_filename)) {
    try {
      const res = await recoverOriginalFilenamesFromLogs(currentUser.value);
      for (const item of (res?.recoveredList || [])) {
        if (item?.id && item?.filename) {
          recoveredMap.set(item.id, item.filename);
        }
      }
    } catch (err) {
      console.warn('Auto-recovery before CSV export failed:', err);
      alert(`שחזור השמות האוטומטי נתקל בשגיאה: ${err.message || err}`);
    }
  }

  const csvCell = (val) => {
    const str = String(val ?? '').replace(/\r?\n/g, ' ');
    return `"${str.replace(/"/g, '""')}"`;
  };

  const groupsById = new Map(subGroups.value.map(g => [g.id, g]));
  const customById = new Map((customPhotosList.value || []).map(p => [p.id, p]));
  const initialById = new Map((props.initialPhotos || []).map(p => [p.id, p]));
  const overrides = photoOverrides.value || {};
  const rows = [];
  const curationIdSet = new Set();

  const getBucketMeta = (status, area) => {
    if (status === 'sure' && area === 'wall') {
      return { order: 2, section: 'קיר תמונות', statusLabel: 'בטוח' };
    }
    if (status === 'sure' && area === 'ofra') {
      return { order: 3, section: 'קיר עפרה', statusLabel: 'בטוח' };
    }
    if (status === 'sure') {
      return { order: 1, section: 'תערוכה ראשית', statusLabel: 'בטוח' };
    }
    if (status === 'maybe') {
      return { order: 4, section: 'מועמדות משותפות', statusLabel: 'אולי / מתלבט' };
    }
    if (status === 'rejected') {
      return { order: 6, section: 'מועמדות משותפות', statusLabel: 'לא נבחרו / נפסלו' };
    }
    return { order: 5, section: 'מועמדות משותפות', statusLabel: 'מאגר מועמדות' };
  };

  for (const item of effectiveCurationItems.value) {
    const pid = item.photo_id || item.id;
    if (pid) curationIdSet.add(pid);
    if (item.id) curationIdSet.add(item.id);
    if (item.photo_data?.id) curationIdSet.add(item.photo_data.id);

    const group = item.group_id ? groupsById.get(item.group_id) : null;
    const status = group ? (group.status || 'maybe') : (item.status || 'pool');
    const area = group ? (group.area || 'exhibition') : (item.area || 'exhibition');
    const bucket = getBucketMeta(status, area);

    let groupLabel = '';
    if (group) {
      const isWinner = group.winner_id && (group.winner_id === item.id || group.winner_id === pid);
      groupLabel = `${group.name || 'תת-קבוצה'} (${isWinner ? 'זוכה' : 'מועמדת בקבוצה'})`;
    }

    const notes = [];
    if (status === 'sure') {
      for (const other of getOtherAreas(area)) {
        if (group?.[other.backupField] || item[other.backupField]) {
          notes.push(`פוטנציאל גם ל${other.label}`);
        }
      }
    }

    const pd = item.photo_data || {};
    const customDoc = customById.get(pid);
    const initDoc = initialById.get(pid);
    const originalFilename =
      cleanOriginalName(recoveredMap.get(pid)) ||
      cleanOriginalName(pd.original_filename) ||
      cleanOriginalName(customDoc?.original_filename) ||
      cleanOriginalName(initDoc?.original_filename) ||
      cleanOriginalName(pd.filename) ||
      cleanOriginalName(customDoc?.filename) ||
      cleanOriginalName(initDoc?.filename) ||
      (isGeneratedPhotoId(pid) ? '' : pid);

    const captureDate =
      pd.exif?.date_time_original ||
      pd.exif?.date ||
      customDoc?.exif?.date_time_original ||
      customDoc?.exif?.date ||
      initDoc?.exif?.date_time_original ||
      '';

    rows.push({
      order: bucket.order,
      section: bucket.section,
      statusLabel: bucket.statusLabel,
      groupLabel,
      titleHe: cleanOriginalName(pd.title) || originalFilename,
      titleEn: pd.title_en || '',
      speciesHe: pd.species_he || '',
      speciesEn: pd.species_en || '',
      originalFilename,
      captureDate,
      notes: notes.join(' | ')
    });
  }

  // Include all remaining photos from the main gallery (initialPhotos + custom_photos)
  const gallerySeen = new Set();
  const allGallery = [...(props.initialPhotos || []), ...(customPhotosList.value || [])];
  for (const p of allGallery) {
    const pid = p?.id;
    if (!pid || gallerySeen.has(pid) || overrides[pid]?.deleted) continue;
    gallerySeen.add(pid);
    if (curationIdSet.has(pid)) continue;

    const originalFilename =
      cleanOriginalName(recoveredMap.get(pid)) ||
      cleanOriginalName(p.original_filename) ||
      cleanOriginalName(p.filename) ||
      (isGeneratedPhotoId(pid) ? '' : pid);

    rows.push({
      order: 6,
      section: 'גלריה ראשית',
      statusLabel: 'בגלריה בלבד (לא באוצרות)',
      groupLabel: '',
      titleHe: cleanOriginalName(p.title) || cleanOriginalName(p.ai?.title) || originalFilename,
      titleEn: p.title_en || p.ai?.title_en || '',
      speciesHe: p.species_he || p.ai?.species_hebrew || '',
      speciesEn: p.species_en || p.ai?.species_en || '',
      originalFilename,
      captureDate: p.exif?.date_time_original || p.exif?.date || '',
      notes: ''
    });
  }

  rows.sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    const gCmp = a.groupLabel.localeCompare(b.groupLabel, 'he');
    if (gCmp !== 0) return gCmp;
    return (a.titleHe || a.titleEn || a.originalFilename).localeCompare(b.titleHe || b.titleEn || b.originalFilename, 'he');
  });

  const headers = [
    'מיקום',
    'סטטוס',
    'תת-קבוצה',
    'שם התמונה (עברית)',
    'שם התמונה (אנגלית)',
    'מין (עברית)',
    'מין (אנגלית)',
    'שם קובץ מקורי',
    'תאריך צילום (EXIF)',
    'הערות'
  ];

  const csvLines = [
    headers.map(csvCell).join(','),
    ...rows.map(r => [
      r.section,
      r.statusLabel,
      r.groupLabel,
      r.titleHe,
      r.titleEn,
      r.speciesHe,
      r.speciesEn,
      r.originalFilename,
      r.captureDate,
      r.notes
    ].map(csvCell).join(','))
  ];

  const blob = new Blob(['\uFEFF' + csvLines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const today = new Date().toISOString().slice(0, 10);
  link.href = url;
  link.download = `gallery-exhibition-photos-${today}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

// Recover original filenames from Firestore system_logs for already-uploaded custom_photos (Owner only)
const isRecoveringNames = ref(false);
const handleRecoverOriginalNames = async () => {
  if (!isOwner.value || isRecoveringNames.value) return;
  isRecoveringNames.value = true;
  try {
    const res = await recoverOriginalFilenamesFromLogs(currentUser.value);
    const preview = res.recoveredList
      .slice(0, 10)
      .map(r => `• ${r.id} -> ${r.filename}`)
      .join('\n');
    const extra = res.recoveredList.length > 10 ? `\n...ועוד ${res.recoveredList.length - 10}` : '';
    alert(
      `שחזור שמות קבצים מקוריים הסתיים:\n` +
      `סה"כ תמונות שהועלו ישירות: ${res.totalCustom}\n` +
      `לוגי EXIF שנמצאו במערכת: ${res.exifLogsCount}\n` +
      `שוחזרו כעת: ${res.recoveredCount}\n` +
      `כבר היו עם שם מקורי: ${res.alreadyHad}\n` +
      `לא נמצאה התאמה בלוגים: ${res.unmatchedCount}` +
      (preview ? `\n\nדוגמאות:\n${preview}${extra}` : '')
    );
  } catch (err) {
    console.error('Recover original filenames error:', err);
    alert(`שגיאה בשחזור שמות הקבצים: ${err.message || err}`);
  } finally {
    isRecoveringNames.value = false;
  }
};
</script>

<template>
  <div class="min-h-screen bg-[#07090e] text-slate-100 selection:bg-indigo-500 selection:text-white" dir="rtl">
    
    <!-- Loading State -->
    <div v-if="isAuthLoading" class="min-h-[70vh] flex flex-col items-center justify-center space-y-4">
      <div class="w-10 h-10 rounded-full border-3 border-indigo-500 border-t-transparent animate-spin"></div>
      <p class="text-sm text-slate-400">טוען נתונים...</p>
    </div>

    <!-- Main Curation Workspace (Accessible to everyone, sign-in enables voting & curating) -->
    <div v-else class="max-w-[1700px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      
      <!-- Top Bar: Header & Controls -->
      <header class="bg-slate-900/80 border border-slate-800/80 rounded-2xl p-4 sm:p-5 backdrop-blur-xl flex flex-wrap items-center justify-between gap-4">
        <!-- Brand & Context -->
        <div class="flex items-center gap-3.5">
          <a
            :href="homeUrl"
            class="w-10 h-10 rounded-xl bg-slate-800 hover:bg-slate-700 flex items-center justify-center text-slate-300 hover:text-white transition cursor-pointer text-sm font-semibold"
            title="חזרה לגלריה הראשית"
          >
            ←
          </a>
          <div>
            <div class="flex items-center gap-2">
              <h1 class="text-xl sm:text-2xl font-black text-white tracking-tight">מועמדות לתערוכה וקיר תמונות</h1>
              <span v-if="isOwner" class="px-2 py-0.5 text-[11px] bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded-full font-bold">
                👑 בעלים ואוצר ראשי
              </span>
              <span v-else-if="currentUser" class="px-2 py-0.5 text-[11px] bg-sky-500/20 text-sky-300 border border-sky-500/30 rounded-full font-semibold">
                🗳️ שופט / מדרג
              </span>
              <span v-else class="px-2 py-0.5 text-[11px] bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 rounded-full font-semibold">
                🏛️ תצוגת מועמדות
              </span>
            </div>
            <p v-if="currentUser" class="text-xs text-slate-400 mt-0.5">
              שלום <strong class="text-slate-200">{{ currentUser.displayName || currentUser.email }}</strong> • דרג תמונות, הוסף הערות ובחר מועמדות.
            </p>
            <p v-else class="text-xs text-slate-400 mt-0.5">
              צפייה במועמדות לתערוכה ולקיר התמונות. התחבר עם חשבון Google כדי להצביע ולהשפיע.
            </p>
          </div>
        </div>

        <!-- Area Switcher (Exhibition vs Photo Wall vs Ofra's Wall vs All) -->
        <div class="flex flex-wrap items-center bg-slate-950 p-1 rounded-xl border border-slate-800 gap-1">
          <button
            v-for="area in CURATION_AREAS"
            :key="'area-tab-' + area.id"
            type="button"
            @click="activeArea = area.id"
            class="px-3.5 py-2 rounded-lg text-xs sm:text-sm font-semibold transition cursor-pointer flex items-center gap-2"
            :class="activeArea === area.id ? area.activeBtnClass : 'text-slate-400 hover:text-slate-200'"
          >
            <span>{{ area.emoji }}</span>
            <span>{{ area.label }}</span>
            <span class="px-1.5 py-0.2 bg-black/30 rounded-full text-[11px]">
              {{ areaCounts[area.id] }}
            </span>
          </button>

          <button
            type="button"
            @click="activeArea = 'all'"
            class="px-3.5 py-2 rounded-lg text-xs font-medium transition cursor-pointer"
            :class="activeArea === 'all' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'"
          >
            <span>הכל ({{ areaCounts.all }})</span>
          </button>
        </div>

        <!-- Action Buttons -->
        <div class="flex items-center gap-2">
          <!-- Sign in button if not logged in -->
          <button
            v-if="!currentUser"
            type="button"
            @click="loginWithGoogle"
            class="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-100 text-slate-900 text-xs font-bold transition shadow-sm flex items-center gap-2 cursor-pointer"
          >
            <svg class="w-4 h-4" viewBox="0 0 24 24">
              <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
              <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
              <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/>
              <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/>
            </svg>
            <span>התחבר להצבעה</span>
          </button>

          <!-- Import Photos (Owner only) -->
          <button
            v-if="isOwner"
            type="button"
            @click="showImportModal = true"
            class="px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold transition shadow-sm flex items-center gap-1.5 cursor-pointer"
          >
            <span>➕</span>
            <span>ייבא תמונות נוספות</span>
          </button>

          <!-- Create Sub-Group (Owner only) -->
          <button
            v-if="isOwner"
            type="button"
            @click="showCreateGroupModal = true"
            class="px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold transition shadow-sm flex items-center gap-1.5 cursor-pointer"
          >
            <span>⚔️</span>
            <span>תת-קבוצה (ראש בראש)</span>
          </button>

          <!-- Export All Photo Names (Owner only) -->
          <button
            v-if="isOwner"
            type="button"
            @click="exportPhotoNamesList"
            class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition shadow-sm flex items-center gap-1.5 cursor-pointer"
            title="הורד קובץ CSV עם שמות כל התמונות בתערוכה ובגלריה לפי המיקום של כל אחת"
          >
            <span>📥</span>
            <span>הורד רשימת תמונות</span>
          </button>

          <!-- Recover Original Filenames from Logs (Owner only) -->
          <button
            v-if="isOwner"
            type="button"
            @click="handleRecoverOriginalNames"
            :disabled="isRecoveringNames"
            class="px-3 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-xs font-bold transition shadow-sm flex items-center gap-1.5 cursor-pointer"
            title="שחזר שמות קבצים מקוריים מתוך לוגי המערכת עבור תמונות שהועלו ישירות לאתר"
          >
            <span>{{ isRecoveringNames ? '⏳' : '🔄' }}</span>
            <span>{{ isRecoveringNames ? 'משחזר...' : 'שחזר שמות מקוריים' }}</span>
          </button>

          <!-- Gemini Key Config -->
          <button
            type="button"
            @click="showApiKeyModal = true"
            class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-indigo-300 text-xs font-medium border border-indigo-500/30 transition flex items-center gap-1.5 cursor-pointer"
            title="הגדרות Gemini AI"
          >
            <span>🤖</span>
            <span class="hidden sm:inline">אוצר AI</span>
          </button>
        </div>
      </header>

      <!-- Guest Notice Banner (Shown when not signed in) -->
      <div
        v-if="!currentUser"
        class="bg-sky-950/50 border border-sky-500/40 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3"
      >
        <div class="flex items-center gap-3 text-xs sm:text-sm text-sky-100">
          <span class="text-xl shrink-0">🔒</span>
          <div>
            <p class="font-bold text-white">כדי לראות את הדירוגים הקיימים ולהצביע על התמונות יש להתחבר עם Google</p>
            <p class="text-[11px] text-sky-200/80">ללא התחברות מוצגות המועמדויות הבסיסיות בלבד, והדירוגים של המשתתפים האחרים מוסתרים. (בוואטסאפ/פייסבוק מומלץ לפתוח בדפדפן Chrome/Safari)</p>
          </div>
        </div>
        <button
          type="button"
          @click="loginWithGoogle"
          class="px-4 py-2 rounded-xl bg-white hover:bg-slate-100 text-slate-900 text-xs font-bold transition shadow-md cursor-pointer shrink-0"
        >
          התחבר עם Google לדירוג
        </button>
      </div>

      <!-- View Navigation Tabs: Board Columns vs Sub-Groups ("Head to Head") vs Pool -->
      <div class="flex items-center justify-between border-b border-slate-800/80 pb-3">
        <div class="flex items-center gap-2">
          <button
            type="button"
            @click="activeTab = 'board'"
            class="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer flex items-center gap-2"
            :class="activeTab === 'board' ? 'bg-slate-800 text-white border border-slate-700' : 'text-slate-400 hover:text-slate-200'"
          >
            <span>📋</span>
            <span>לוח מועמדויות (Kanban)</span>
          </button>

          <button
            type="button"
            @click="activeTab = 'groups'"
            class="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer flex items-center gap-2"
            :class="activeTab === 'groups' ? 'bg-slate-800 text-white border border-slate-700' : 'text-slate-400 hover:text-slate-200'"
          >
            <span>⚔️</span>
            <span>זירת השוואות ראש בראש ({{ activeSubGroups.length }})</span>
          </button>

          <button
            type="button"
            @click="activeTab = 'pool'"
            class="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer flex items-center gap-2"
            :class="activeTab === 'pool' ? 'bg-slate-800 text-white border border-slate-700' : 'text-slate-400 hover:text-slate-200'"
          >
            <span>📥</span>
            <span>כל המאגר הממתין ({{ poolItems.length }})</span>
          </button>
        </div>

        <!-- Quick Search Filter -->
        <div class="w-64">
          <input
            v-model="searchQuery"
            type="text"
            placeholder="סנן לפי שם חיה או כותרת..."
            class="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition"
          />
        </div>
      </div>

      <!-- Cross-Area Sure Summary Bar (Helps avoid duplicates across Exhibition, Photo Wall & Ofra's Wall) -->
      <div
        v-if="activeTab === 'board' && activeArea !== 'all'"
        class="bg-slate-900/70 border border-slate-800 rounded-2xl px-4 py-2.5 flex flex-col gap-2.5"
      >
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex items-center gap-3 flex-wrap">
            <span
              v-for="otherArea in otherSureAreasSummary"
              :key="'sum-' + otherArea.id"
              class="font-bold inline-flex items-center gap-1"
              :class="otherArea.textClass"
            >
              <span>{{ otherArea.emoji }} כבר בבטוחות ל{{ otherArea.label }} ({{ otherArea.items.length }})</span>
            </span>
            <span class="text-slate-400 text-[11px]">
              • מינים שכבר נבחרו לבטוחות מסומנים אוטומטית על הכרטיסים כדי למנוע כפילויות
            </span>
          </div>
          <button
            v-if="otherSureItemsCombined.length > 0"
            type="button"
            @click="showCrossAreaSummary = !showCrossAreaSummary"
            class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold cursor-pointer transition shrink-0"
          >
            {{ showCrossAreaSummary ? 'הסתר רשימה ▲' : 'הצג תמונות משאר האיזורים ▼' }}
          </button>
        </div>

        <div
          v-if="showCrossAreaSummary"
          class="flex flex-wrap gap-2 pt-2 border-t border-slate-800/80 max-h-44 overflow-y-auto"
        >
          <button
            v-for="entry in otherSureItemsCombined"
            :key="'cross-' + entry.areaMeta.id + '-' + entry.item.id"
            type="button"
            @click="openPreview(entry.item, otherSureItemsCombined.map(e => e.item))"
            class="flex items-center gap-2 px-2 py-1 rounded-xl bg-slate-950 border border-slate-800 hover:border-slate-600 text-[11px] text-slate-200 cursor-pointer transition"
            :title="`${entry.areaMeta.label}: ${entry.item.photo_data?.title || ''}`"
          >
            <img :src="entry.item.photo_data?.thumbnail || entry.item.photo_data?.display" class="w-6 h-6 rounded object-cover shrink-0" />
            <span class="px-1.5 py-0.2 rounded text-[9px] font-bold border" :class="entry.areaMeta.badgeClass">{{ entry.areaMeta.emoji }} {{ entry.areaMeta.shortLabel }}</span>
            <span class="font-semibold max-w-[140px] truncate">{{ entry.item.photo_data?.species_he || entry.item.photo_data?.title }}</span>
            <span v-if="entry.item[getBackupFieldForArea(activeArea)]" class="text-[10px] text-amber-300" title="מסומן גם כגיבוי לכאן">⏳</span>
          </button>
        </div>
      </div>

      <!-- ======================================================== -->
      <!-- TAB 1: KANBAN BOARD VIEW                                 -->
      <!-- ======================================================== -->
      <div v-if="activeTab === 'board'" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
        
        <!-- Column 1: 🌟 מועמדות בטוחות (Sure) -->
        <div
          class="bg-slate-900/60 border border-amber-500/30 rounded-2xl p-4 flex flex-col space-y-3 backdrop-blur-md"
          @dragover.prevent
          @drop="handleDrop('sure')"
        >
          <div class="flex items-center justify-between pb-2 border-b border-amber-500/20">
            <div class="flex items-center gap-2">
              <span class="text-base">🌟</span>
              <h3 class="font-bold text-amber-300 text-sm">
                {{ activeArea === 'all' ? 'מועמדות בטוחות' : `בטוחות ל${getAreaMeta(activeArea).label}` }}
              </h3>
            </div>
            <span class="px-2 py-0.5 bg-amber-950/80 text-amber-300 border border-amber-500/40 rounded-full text-xs font-bold font-mono">
              {{ sureCount }}
            </span>
          </div>

          <div class="space-y-3 flex-1 overflow-y-auto max-h-[75vh] pr-1">
            <!-- Group Candidates in Sure -->
            <CurationGroupCard
              v-for="group in sureGroups"
              :key="'group-' + group.id"
              :group="group"
              :photos="getGroupPhotos(group.id)"
              :winner="getGroupWinnerPhoto(group)"
              column="sure"
              :activeArea="activeArea"
              :speciesMatches="getGroupSpeciesMatches(group)"
              :isOwner="isOwner"
              :currentUser="currentUser"
              @preview="openPreview($event)"
              @open-decision="openDecisionModal"
              @select-winner="({ group, photo }) => handleSelectGroupWinner(group, photo)"
              @clear-winner="handleClearGroupWinner"
              @compare-ai="handleCompareGroup"
              @move-status="({ groupId, newStatus }) => handleMoveGroupStatus(groupId, newStatus)"
              @drag-start="handleDragGroupStart"
              @vote="handleVote"
              @toggle-area="({ groupId, targetArea }) => handleMoveGroupArea(groupId, targetArea)"
              :isBackup="isBackupInCurrentView(group)"
              @toggle-backup="(targetArea) => handleToggleGroupBackup(group, targetArea)"
            />

            <!-- Standalone Photos in Sure -->
            <div
              v-for="item in surePhotos"
              :key="item.id"
              :draggable="isOwner"
              @dragstart="handleDragPhotoStart($event, item.id)"
              class="group bg-slate-950 border rounded-xl p-3 space-y-2.5 transition shadow-lg relative"
              :class="[
                isPhotoSelected(item.id) ? 'ring-2 ring-purple-500 border-purple-500 shadow-purple-900/40' : (isBackupInCurrentView(item) ? 'border-dashed border-amber-500/50 hover:border-amber-400' : 'border-slate-800 hover:border-amber-500/50'),
                isBackupInCurrentView(item) ? 'opacity-55 hover:opacity-95' : ''
              ]"
            >
              <!-- Backup / Potential Banner -->
              <div
                v-if="isBackupInCurrentView(item)"
                class="flex items-center justify-between gap-1.5 px-2 py-1 rounded-lg bg-amber-950/70 border border-amber-500/40 text-[10px] text-amber-200 font-semibold"
              >
                <span class="truncate">
                  ⏳ פוטנציאל ל{{ getAreaMeta(activeArea).label }} (בטוח ב{{ getAreaMeta(item.area).label }} — רק אם ירד משם)
                </span>
                <button
                  v-if="isOwner"
                  type="button"
                  @click.stop="handleToggleBackup(item, activeArea)"
                  class="text-rose-300 hover:text-white shrink-0 cursor-pointer font-bold"
                  title="הסר מרשימת הפוטנציאל (יישאר בבטוחות של האיזור הראשי)"
                >
                  ✕
                </button>
              </div>
              <!-- Image Preview -->
              <div
                class="relative aspect-[3/2] rounded-lg overflow-hidden bg-slate-950 cursor-pointer"
                @click="openPreview(item, surePhotos)"
              >
                <img :src="item.photo_data?.thumbnail || item.photo_data?.display" class="w-full h-full object-contain group-hover:scale-105 transition duration-300" />
                
                <!-- Multi-select checkbox button -->
                <button
                  type="button"
                  @click.stop="togglePhotoSelection(item.id)"
                  class="absolute top-2 left-2 z-20 w-6 h-6 rounded-lg flex items-center justify-center transition-all cursor-pointer shadow-md"
                  :class="isPhotoSelected(item.id)
                    ? 'bg-purple-600 text-white ring-2 ring-purple-400 scale-110 shadow-purple-500/50'
                    : 'bg-slate-950/80 hover:bg-purple-900/60 text-slate-400 hover:text-purple-200 border border-slate-700/80'"
                  :title="isPhotoSelected(item.id) ? 'בטל סימון' : 'סמן לאיחוד בקבוצה'"
                >
                  <span v-if="isPhotoSelected(item.id)" class="text-xs font-black">✓</span>
                  <span v-else class="text-[11px] font-bold">+</span>
                </button>

                <span class="absolute top-2 right-2 px-2 py-0.5 bg-slate-950/80 backdrop-blur-md rounded-full text-[10px] text-amber-300 border border-amber-500/40 font-bold">
                  {{ item.photo_data?.species_he || 'תמונה' }}
                </span>

                <!-- Net Score Badge (Clickable for voter details) -->
                <button
                  type="button"
                  @click.stop="openVotersModal(item)"
                  class="absolute bottom-2 left-2 px-2 py-0.5 rounded-full text-xs font-bold flex items-center gap-1 shadow-md hover:scale-105 transition cursor-pointer"
                  :class="calculateScore(item.votes) > 0 ? 'bg-emerald-950/90 text-emerald-300 border border-emerald-500/40' : (calculateScore(item.votes) < 0 ? 'bg-rose-950/90 text-rose-300 border border-rose-500/40' : 'bg-slate-900 text-slate-300 border border-slate-700')"
                  title="לחץ לצפייה בפירוט מי סימן ומה הציון"
                >
                  <span>ציון:</span>
                  <span class="font-mono">{{ calculateScore(item.votes) }}</span>
                  <span v-if="countVotes(item.votes) > 0" class="text-[10px] text-slate-300">({{ countVotes(item.votes) }}) 👥</span>
                </button>
              </div>

              <!-- Title & EXIF -->
              <div>
                <div class="flex items-center justify-between gap-1 flex-wrap">
                  <h4 class="text-xs font-bold text-slate-100 truncate">{{ item.photo_data?.title }}</h4>
                  <!-- Clear Area Badge (Always visible so location is obvious) -->
                  <span
                    class="px-1.5 py-0.2 rounded text-[9px] font-bold border shrink-0"
                    :class="getAreaMeta(item.area).badgeClass"
                  >
                    {{ getAreaMeta(item.area).emoji }} {{ getAreaMeta(item.area).shortLabel }}
                  </span>
                </div>
                <!-- Owner: Backup/Potential toggles & 1-click Area Move -->
                <div v-if="isOwner" class="flex items-center justify-between gap-1 flex-wrap mt-1">
                  <div class="flex items-center gap-1 flex-wrap">
                    <button
                      v-for="other in getOtherAreas(item.area)"
                      :key="'bkp-' + item.id + '-' + other.id"
                      type="button"
                      @click="handleToggleBackup(item, other.id)"
                      class="px-1.5 py-0.2 rounded text-[9px] font-bold transition cursor-pointer border"
                      :class="item[other.backupField]
                        ? 'bg-amber-950/90 text-amber-300 border-amber-500/50'
                        : 'bg-slate-900 text-slate-400 hover:text-amber-200 border-slate-700'"
                      :title="`סמן כפוטנציאל ל${other.label} (גיבוי בשקיפות)`"
                    >
                      {{ item[other.backupField] ? `✓ פוטנציאל ל${other.shortLabel}` : `+ ל${other.shortLabel}` }}
                    </button>
                  </div>
                  <div class="flex items-center gap-1 flex-wrap">
                    <button
                      v-for="other in getOtherAreas(item.area)"
                      :key="'mv-' + item.id + '-' + other.id"
                      type="button"
                      @click="handleMoveItemArea(item.id, other.id)"
                      class="px-1.5 py-0.2 rounded text-[9px] font-bold transition cursor-pointer border bg-slate-900 hover:bg-slate-800"
                      :class="[other.textClass, 'border-slate-700']"
                      :title="`העבר אל ${other.label}`"
                    >
                      ל{{ other.shortLabel }} {{ other.emoji }}
                    </button>
                  </div>
                </div>
                <!-- Same species also confirmed in another area -->
                <div
                  v-if="getSureSpeciesMatches(item, true).length > 0"
                  class="mt-1 flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-bold bg-amber-950/60 text-amber-200 border-amber-500/40"
                >
                  <span class="truncate">
                    ⚠️ מין זה כבר בבטוחות: {{ getSureSpeciesMatches(item, true).map(m => `${m.emoji} ${m.shortLabel}`).join(' • ') }}
                  </span>
                </div>
                <p class="text-[10px] text-slate-400 truncate mt-0.5">
                  {{ item.photo_data?.exif?.camera_model }} • {{ item.photo_data?.exif?.lens_model }}
                </p>
              </div>

              <!-- Voting Bar (4 options) -->
              <div class="flex items-center justify-between bg-slate-900/80 p-1.5 rounded-lg border border-slate-800 text-xs">
                <button
                  type="button"
                  @click="handleVote(item.id, 2)"
                  class="p-1 rounded hover:bg-slate-800 transition cursor-pointer"
                  :class="{ 'ring-1 ring-amber-400 bg-amber-500/20': currentUser && item.votes?.[currentUser.uid]?.score === 2 }"
                  title="🔥 חובה בתערוכה (+2)"
                >
                  🔥
                </button>
                <button
                  type="button"
                  @click="handleVote(item.id, 1)"
                  class="p-1 rounded hover:bg-slate-800 transition cursor-pointer"
                  :class="{ 'ring-1 ring-emerald-400 bg-emerald-500/20': currentUser && item.votes?.[currentUser.uid]?.score === 1 }"
                  title="👍 מוצלחת מאוד (+1)"
                >
                  👍
                </button>
                <button
                  type="button"
                  @click="handleVote(item.id, 0)"
                  class="p-1 rounded hover:bg-slate-800 transition cursor-pointer"
                  :class="{ 'ring-1 ring-slate-400 bg-slate-700': currentUser && item.votes?.[currentUser.uid]?.score === 0 }"
                  title="🤔 מתלבט (0)"
                >
                  🤔
                </button>
                <button
                  type="button"
                  @click="handleVote(item.id, -1)"
                  class="p-1 rounded hover:bg-slate-800 transition cursor-pointer"
                  :class="{ 'ring-1 ring-rose-400 bg-rose-500/20': currentUser && item.votes?.[currentUser.uid]?.score === -1 }"
                  title="👎 פחות מתאים (-1)"
                >
                  👎
                </button>
                <button
                  type="button"
                  @click.stop="openVotersModal(item)"
                  class="text-[10px] text-slate-400 hover:text-amber-300 font-mono pr-1 flex items-center gap-0.5 cursor-pointer transition"
                  title="לחץ לצפייה בפירוט מי סימן"
                >
                  <span>({{ countVotes(item.votes) }})</span>
                  <span v-if="countVotes(item.votes) > 0" class="text-amber-400">👥</span>
                </button>
              </div>

              <!-- Voter preview chip -->
              <div
                v-if="countVotes(item.votes) > 0"
                @click.stop="openVotersModal(item)"
                class="flex items-center gap-1.5 px-2 py-1 bg-slate-950/60 rounded-lg border border-slate-800/80 hover:border-slate-700 cursor-pointer transition text-[10px]"
                title="לחץ לצפייה בפירוט המלא של המדרגים"
              >
                <span class="text-slate-400 shrink-0 font-medium">סומן ע״י:</span>
                <span class="text-slate-200 truncate font-semibold">
                  {{ getVotersList(item.votes).map(v => `${v.name} ${getScoreEmoji(v.score).emoji}`).join(', ') }}
                </span>
                <span class="text-amber-400/80 mr-auto text-[9px] shrink-0 font-bold">פירוט ❯</span>
              </div>

              <!-- Gemini Consultation Button -->
              <button
                type="button"
                @click="handleRequestCritique(item)"
                class="w-full py-1 px-2 rounded-lg bg-indigo-950/60 hover:bg-indigo-900/80 text-indigo-300 border border-indigo-600/40 text-[11px] font-medium flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <span>✨</span>
                <span>חוות דעת ג'ימיני</span>
                <span v-if="item.ai_critique" class="text-[10px] text-emerald-400">✓ מוכן</span>
              </button>

              <!-- Owner Quick Actions -->
              <div v-if="isOwner" class="pt-1 flex items-center justify-between text-[10px] text-slate-400 border-t border-slate-900">
                <button
                  type="button"
                  @click="handleMoveStatus(item.id, 'maybe')"
                  class="hover:text-amber-300 cursor-pointer"
                >
                  העבר לאפשרית ⬅
                </button>
                <button
                  type="button"
                  @click="togglePhotoSelection(item.id)"
                  class="text-purple-400 hover:text-purple-200 cursor-pointer flex items-center gap-0.5 font-semibold"
                  title="סמן תמונה זו לאיחוד בקבוצה"
                >
                  <span>{{ isPhotoSelected(item.id) ? '✓ סומן' : '+ סמן לקבוצה' }}</span>
                </button>
                <button
                  type="button"
                  @click="handleMoveStatus(item.id, 'pool')"
                  class="hover:text-slate-200 cursor-pointer"
                >
                  למאגר ➡
                </button>
                <button
                  type="button"
                  @click.stop="handleRemoveFromCuration(item)"
                  class="text-rose-400/80 hover:text-rose-300 cursor-pointer"
                  title="הסר מהתערוכה"
                >
                  🗑️
                </button>
              </div>
            </div>

            <div v-if="sureCount === 0" class="text-center py-12 px-2 text-xs text-slate-500 italic border border-dashed border-slate-800 rounded-xl space-y-1">
              <p>טרם נבחרו מועמדות סופיות.</p>
              <p class="text-[10px] text-slate-600">סמן תמונות, גרור לכאן, או לחץ ״🌟 קדם לבטוחה״ מתוך המועמדות האפשריות.</p>
            </div>
          </div>
        </div>

        <!-- Column 2: 🤔 מועמדות אפשריות (Maybe) -->
        <div
          class="bg-slate-900/60 border border-sky-500/30 rounded-2xl p-4 flex flex-col space-y-3 backdrop-blur-md"
          @dragover.prevent
          @drop="handleDrop('maybe')"
        >
          <div class="flex items-center justify-between pb-2 border-b border-sky-500/20">
            <div class="flex items-center gap-2">
              <span class="text-base">🤔</span>
              <h3 class="font-bold text-sky-300 text-sm">מועמדות אפשריות</h3>
            </div>
            <span class="px-2 py-0.5 bg-sky-950/80 text-sky-300 border border-sky-500/40 rounded-full text-xs font-bold font-mono">
              {{ maybeCount }}
            </span>
          </div>

          <div class="space-y-3 flex-1 overflow-y-auto max-h-[75vh] pr-1">
            <!-- Group Candidates in Maybe -->
            <CurationGroupCard
              v-for="group in maybeGroups"
              :key="'group-' + group.id"
              :group="group"
              :photos="getGroupPhotos(group.id)"
              :winner="getGroupWinnerPhoto(group)"
              column="maybe"
              :activeArea="activeArea"
              :speciesMatches="getGroupSpeciesMatches(group)"
              :isOwner="isOwner"
              :currentUser="currentUser"
              @preview="openPreview($event)"
              @open-decision="openDecisionModal"
              @select-winner="({ group, photo }) => handleSelectGroupWinner(group, photo)"
              @clear-winner="handleClearGroupWinner"
              @compare-ai="handleCompareGroup"
              @move-status="({ groupId, newStatus }) => handleMoveGroupStatus(groupId, newStatus)"
              @drag-start="handleDragGroupStart"
              @vote="handleVote"
              @toggle-area="({ groupId, targetArea }) => handleMoveGroupArea(groupId, targetArea)"
              @toggle-backup="(targetArea) => handleToggleGroupBackup(group, targetArea)"
            />

            <!-- Standalone Photos in Maybe -->
            <div
              v-for="item in maybePhotos"
              :key="item.id"
              :draggable="isOwner"
              @dragstart="handleDragPhotoStart($event, item.id)"
              class="group bg-slate-950 border rounded-xl p-3 space-y-2.5 transition shadow-lg relative"
              :class="isPhotoSelected(item.id) ? 'ring-2 ring-purple-500 border-purple-500 shadow-purple-900/40' : 'border-slate-800 hover:border-sky-500/50'"
            >
              <!-- Species already in Sure indicator -->
              <div
                v-if="getSureSpeciesMatches(item).length > 0"
                class="px-2 py-0.5 rounded-lg text-[10px] font-bold flex items-center justify-between border bg-amber-950/60 text-amber-200 border-amber-500/40"
              >
                <span class="truncate">⚠️ מין זה כבר בבטוחות: {{ getSureSpeciesMatches(item).map(m => `${m.emoji} ${m.shortLabel}`).join(' • ') }}</span>
              </div>

              <div
                class="relative aspect-[3/2] rounded-lg overflow-hidden bg-slate-950 cursor-pointer"
                @click="openPreview(item, maybePhotos)"
              >
                <img :src="item.photo_data?.thumbnail || item.photo_data?.display" class="w-full h-full object-contain group-hover:scale-105 transition duration-300" />
                
                <!-- Multi-select checkbox button -->
                <button
                  type="button"
                  @click.stop="togglePhotoSelection(item.id)"
                  class="absolute top-2 left-2 z-20 w-6 h-6 rounded-lg flex items-center justify-center transition-all cursor-pointer shadow-md"
                  :class="isPhotoSelected(item.id)
                    ? 'bg-purple-600 text-white ring-2 ring-purple-400 scale-110 shadow-purple-500/50'
                    : 'bg-slate-950/80 hover:bg-purple-900/60 text-slate-400 hover:text-purple-200 border border-slate-700/80'"
                  :title="isPhotoSelected(item.id) ? 'בטל סימון' : 'סמן לאיחוד בקבוצה'"
                >
                  <span v-if="isPhotoSelected(item.id)" class="text-xs font-black">✓</span>
                  <span v-else class="text-[11px] font-bold">+</span>
                </button>

                <span class="absolute top-2 right-2 px-2 py-0.5 bg-slate-950/80 backdrop-blur-md rounded-full text-[10px] text-sky-300 border border-sky-500/40 font-bold">
                  {{ item.photo_data?.species_he || 'תמונה' }}
                </span>
                <button
                  type="button"
                  @click.stop="openVotersModal(item)"
                  class="absolute bottom-2 left-2 px-2 py-0.5 rounded-full text-xs font-bold flex items-center gap-1 shadow-md hover:scale-105 transition cursor-pointer"
                  :class="calculateScore(item.votes) > 0 ? 'bg-emerald-950/90 text-emerald-300 border border-emerald-500/40' : (calculateScore(item.votes) < 0 ? 'bg-rose-950/90 text-rose-300 border border-rose-500/40' : 'bg-slate-900 text-slate-300 border border-slate-700')"
                  title="לחץ לצפייה בפירוט מי סימן ומה הציון"
                >
                  <span>ציון:</span>
                  <span class="font-mono">{{ calculateScore(item.votes) }}</span>
                  <span v-if="countVotes(item.votes) > 0" class="text-[10px] text-slate-300">({{ countVotes(item.votes) }}) 👥</span>
                </button>
              </div>

              <div>
                <h4 class="text-xs font-bold text-slate-100 truncate">{{ item.photo_data?.title }}</h4>
                <p class="text-[10px] text-slate-400 truncate">{{ item.photo_data?.exif?.camera_model }}</p>
              </div>

              <!-- Voting Bar -->
              <div class="flex items-center justify-between bg-slate-900/80 p-1.5 rounded-lg border border-slate-800 text-xs">
                <button @click="handleVote(item.id, 2)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-amber-400 bg-amber-500/20': currentUser && item.votes?.[currentUser.uid]?.score === 2 }" title="🔥 חובה (+2)">🔥</button>
                <button @click="handleVote(item.id, 1)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-emerald-400 bg-emerald-500/20': currentUser && item.votes?.[currentUser.uid]?.score === 1 }" title="👍 מוצלחת (+1)">👍</button>
                <button @click="handleVote(item.id, 0)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-slate-400 bg-slate-700': currentUser && item.votes?.[currentUser.uid]?.score === 0 }" title="🤔 מתלבט (0)">🤔</button>
                <button @click="handleVote(item.id, -1)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-rose-400 bg-rose-500/20': currentUser && item.votes?.[currentUser.uid]?.score === -1 }" title="👎 פחות מתאים (-1)">👎</button>
                <button
                  type="button"
                  @click.stop="openVotersModal(item)"
                  class="text-[10px] text-slate-400 hover:text-amber-300 font-mono pr-1 flex items-center gap-0.5 cursor-pointer transition"
                  title="לחץ לצפייה בפירוט מי סימן"
                >
                  <span>({{ countVotes(item.votes) }})</span>
                  <span v-if="countVotes(item.votes) > 0" class="text-amber-400">👥</span>
                </button>
              </div>

              <!-- Voter preview chip -->
              <div
                v-if="countVotes(item.votes) > 0"
                @click.stop="openVotersModal(item)"
                class="flex items-center gap-1.5 px-2 py-1 bg-slate-950/60 rounded-lg border border-slate-800/80 hover:border-slate-700 cursor-pointer transition text-[10px]"
                title="לחץ לצפייה בפירוט המלא של המדרגים"
              >
                <span class="text-slate-400 shrink-0 font-medium">סומן ע״י:</span>
                <span class="text-slate-200 truncate font-semibold">
                  {{ getVotersList(item.votes).map(v => `${v.name} ${getScoreEmoji(v.score).emoji}`).join(', ') }}
                </span>
                <span class="text-amber-400/80 mr-auto text-[9px] shrink-0 font-bold">פירוט ❯</span>
              </div>

              <button
                type="button"
                @click="handleRequestCritique(item)"
                class="w-full py-1 px-2 rounded-lg bg-indigo-950/60 hover:bg-indigo-900/80 text-indigo-300 border border-indigo-600/40 text-[11px] font-medium flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <span>✨</span>
                <span>חוות דעת ג'ימיני</span>
                <span v-if="item.ai_critique" class="text-[10px] text-emerald-400">✓ מוכן</span>
              </button>

              <div v-if="isOwner" class="pt-1 flex items-center justify-between text-[10px] text-slate-400 border-t border-slate-900">
                <button type="button" @click="handleMoveStatus(item.id, 'sure')" class="text-amber-300 hover:underline cursor-pointer font-bold">
                  🌟 קדם לבטוחה
                </button>
                <button
                  type="button"
                  @click="togglePhotoSelection(item.id)"
                  class="text-purple-400 hover:text-purple-200 cursor-pointer flex items-center gap-0.5 font-semibold"
                  title="סמן תמונה זו לאיחוד בקבוצה"
                >
                  <span>{{ isPhotoSelected(item.id) ? '✓ סומן' : '+ סמן לקבוצה' }}</span>
                </button>
                <button type="button" @click="handleMoveStatus(item.id, 'pool')" class="text-slate-400 hover:underline cursor-pointer">
                  העבר למאגר ➡
                </button>
                <button
                  type="button"
                  @click.stop="handleRemoveFromCuration(item)"
                  class="text-rose-400/80 hover:text-rose-300 cursor-pointer"
                  title="הסר מהתערוכה"
                >
                  🗑️
                </button>
              </div>
            </div>

            <div v-if="maybeCount === 0" class="text-center py-12 text-xs text-slate-500 italic border border-dashed border-slate-800 rounded-xl">
              אין מועמדות אפשריות כרגע
            </div>
          </div>
        </div>

        <!-- Column 3: 📥 מאגר לתערוכה (Pool) -->
        <div
          class="bg-slate-900/60 border border-slate-700/60 rounded-2xl p-4 flex flex-col space-y-3 backdrop-blur-md"
          @dragover.prevent
          @drop="handleDrop('pool')"
        >
          <div class="flex items-center justify-between pb-2 border-b border-slate-700/40">
            <div class="flex items-center gap-2">
              <span class="text-base">📥</span>
              <h3 class="font-bold text-slate-200 text-sm">מאגר לתערוכה</h3>
            </div>
            <span class="px-2 py-0.5 bg-slate-800 text-slate-300 border border-slate-700 rounded-full text-xs font-bold font-mono">
              {{ poolCount }}
            </span>
          </div>

          <p class="text-[11px] text-slate-400">
            תמונות נוספות מועמדות לתערוכה (קישור 1). ניתן לקדם לאפשרית או לבטוחה.
          </p>

          <div class="space-y-3 flex-1 overflow-y-auto max-h-[75vh] pr-1">
            <!-- Group Candidates in Pool -->
            <CurationGroupCard
              v-for="group in poolGroups"
              :key="'group-' + group.id"
              :group="group"
              :photos="getGroupPhotos(group.id)"
              :winner="getGroupWinnerPhoto(group)"
              column="pool"
              :activeArea="activeArea"
              :speciesMatches="getGroupSpeciesMatches(group)"
              :isOwner="isOwner"
              :currentUser="currentUser"
              @preview="openPreview($event)"
              @open-decision="openDecisionModal"
              @select-winner="({ group, photo }) => handleSelectGroupWinner(group, photo)"
              @clear-winner="handleClearGroupWinner"
              @compare-ai="handleCompareGroup"
              @move-status="({ groupId, newStatus }) => handleMoveGroupStatus(groupId, newStatus)"
              @drag-start="handleDragGroupStart"
              @vote="handleVote"
              @toggle-area="({ groupId, targetArea }) => handleMoveGroupArea(groupId, targetArea)"
              @toggle-backup="(targetArea) => handleToggleGroupBackup(group, targetArea)"
            />

            <!-- Standalone Photos in Pool -->
            <div
              v-for="item in poolPhotos"
              :key="item.id"
              :draggable="isOwner"
              @dragstart="handleDragPhotoStart($event, item.id)"
              class="group bg-slate-950 border rounded-xl p-3 space-y-2.5 transition shadow-lg relative"
              :class="isPhotoSelected(item.id) ? 'ring-2 ring-purple-500 border-purple-500 shadow-purple-900/40' : 'border-slate-800 hover:border-slate-600'"
            >
              <!-- Species already in Sure indicator -->
              <div
                v-if="getSureSpeciesMatches(item).length > 0"
                class="px-2 py-0.5 rounded-lg text-[10px] font-bold flex items-center justify-between border bg-amber-950/60 text-amber-200 border-amber-500/40"
              >
                <span class="truncate">⚠️ מין זה כבר בבטוחות: {{ getSureSpeciesMatches(item).map(m => `${m.emoji} ${m.shortLabel}`).join(' • ') }}</span>
              </div>
              <div
                class="relative aspect-[3/2] rounded-lg overflow-hidden bg-slate-950 cursor-pointer"
                @click="openPreview(item, poolPhotos)"
              >
                <img :src="item.photo_data?.thumbnail || item.photo_data?.display" class="w-full h-full object-contain group-hover:scale-105 transition duration-300" />
                
                <!-- Multi-select checkbox button -->
                <button
                  type="button"
                  @click.stop="togglePhotoSelection(item.id)"
                  class="absolute top-2 left-2 z-20 w-6 h-6 rounded-lg flex items-center justify-center transition-all cursor-pointer shadow-md"
                  :class="isPhotoSelected(item.id)
                    ? 'bg-purple-600 text-white ring-2 ring-purple-400 scale-110 shadow-purple-500/50'
                    : 'bg-slate-950/80 hover:bg-purple-900/60 text-slate-400 hover:text-purple-200 border border-slate-700/80'"
                  :title="isPhotoSelected(item.id) ? 'בטל סימון' : 'סמן לאיחוד בקבוצה'"
                >
                  <span v-if="isPhotoSelected(item.id)" class="text-xs font-black">✓</span>
                  <span v-else class="text-[11px] font-bold">+</span>
                </button>

                <span class="absolute top-2 right-2 px-2 py-0.5 bg-slate-950/80 backdrop-blur-md rounded-full text-[10px] text-slate-300 border border-slate-700 font-bold">
                  {{ item.photo_data?.species_he || 'תמונה' }}
                </span>
                <button
                  type="button"
                  @click.stop="openVotersModal(item)"
                  class="absolute bottom-2 left-2 px-2 py-0.5 rounded-full text-xs font-bold flex items-center gap-1 shadow-md bg-slate-900 text-slate-300 border border-slate-700 hover:scale-105 transition cursor-pointer"
                  title="לחץ לצפייה בפירוט מי סימן ומה הציון"
                >
                  <span class="font-mono">{{ calculateScore(item.votes) }}</span>
                  <span v-if="countVotes(item.votes) > 0" class="text-[10px] text-slate-400">({{ countVotes(item.votes) }}) 👥</span>
                </button>
              </div>

              <div>
                <h4 class="text-xs font-bold text-slate-100 truncate">{{ item.photo_data?.title }}</h4>
                <p class="text-[10px] text-slate-400 truncate">{{ item.photo_data?.exif?.camera_model }}</p>
              </div>

              <!-- Voting Bar -->
              <div class="flex items-center justify-between bg-slate-900/80 p-1.5 rounded-lg border border-slate-800 text-xs">
                <button @click="handleVote(item.id, 2)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-amber-400 bg-amber-500/20': currentUser && item.votes?.[currentUser.uid]?.score === 2 }" title="🔥 חובה (+2)">🔥</button>
                <button @click="handleVote(item.id, 1)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-emerald-400 bg-emerald-500/20': currentUser && item.votes?.[currentUser.uid]?.score === 1 }" title="👍 מוצלחת (+1)">👍</button>
                <button @click="handleVote(item.id, 0)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-slate-400 bg-slate-700': currentUser && item.votes?.[currentUser.uid]?.score === 0 }" title="🤔 מתלבט (0)">🤔</button>
                <button @click="handleVote(item.id, -1)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-rose-400 bg-rose-500/20': currentUser && item.votes?.[currentUser.uid]?.score === -1 }" title="👎 פחות מתאים (-1)">👎</button>
                <button
                  type="button"
                  @click.stop="openVotersModal(item)"
                  class="text-[10px] text-slate-400 hover:text-amber-300 font-mono pr-1 flex items-center gap-0.5 cursor-pointer transition"
                  title="לחץ לצפייה בפירוט מי סימן"
                >
                  <span>({{ countVotes(item.votes) }})</span>
                  <span v-if="countVotes(item.votes) > 0" class="text-amber-400">👥</span>
                </button>
              </div>

              <!-- Voter preview chip -->
              <div
                v-if="countVotes(item.votes) > 0"
                @click.stop="openVotersModal(item)"
                class="flex items-center gap-1.5 px-2 py-1 bg-slate-950/60 rounded-lg border border-slate-800/80 hover:border-slate-700 cursor-pointer transition text-[10px]"
                title="לחץ לצפייה בפירוט המלא של המדרגים"
              >
                <span class="text-slate-400 shrink-0 font-medium">סומן ע״י:</span>
                <span class="text-slate-200 truncate font-semibold">
                  {{ getVotersList(item.votes).map(v => `${v.name} ${getScoreEmoji(v.score).emoji}`).join(', ') }}
                </span>
                <span class="text-amber-400/80 mr-auto text-[9px] shrink-0 font-bold">פירוט ❯</span>
              </div>

              <div v-if="isOwner" class="pt-1 flex items-center justify-between text-[10px] text-slate-400 border-t border-slate-900">
                <button type="button" @click="handleMoveStatus(item.id, 'maybe')" class="text-sky-300 hover:underline cursor-pointer">
                  🤔 קדם לאפשרית ⬅
                </button>
                <button
                  type="button"
                  @click="togglePhotoSelection(item.id)"
                  class="text-purple-400 hover:text-purple-200 cursor-pointer flex items-center gap-0.5 font-semibold"
                  title="סמן תמונה זו לאיחוד בקבוצה"
                >
                  <span>{{ isPhotoSelected(item.id) ? '✓ סומן' : '+ סמן לקבוצה' }}</span>
                </button>
                <button type="button" @click="handleMoveStatus(item.id, 'sure')" class="text-amber-300 hover:underline cursor-pointer">
                  🌟 בטוחה ⬅
                </button>
                <button
                  type="button"
                  @click.stop="handleRemoveFromCuration(item)"
                  class="text-rose-400/80 hover:text-rose-300 cursor-pointer"
                  title="הסר מהתערוכה"
                >
                  🗑️
                </button>
              </div>
            </div>

            <div v-if="poolCount === 0" class="text-center py-12 text-xs text-slate-500 italic border border-dashed border-slate-800 rounded-xl">
              אין תמונות במאגר כרגע
            </div>
          </div>
        </div>

        <!-- Column 4: ❌ נפסלו / בארכיון (Rejected) -->
        <div
          class="bg-slate-900/60 border border-slate-800 rounded-2xl p-4 flex flex-col space-y-3 backdrop-blur-md opacity-85 hover:opacity-100 transition"
          @dragover.prevent
          @drop="handleDrop('rejected')"
        >
          <div class="flex items-center justify-between pb-2 border-b border-slate-800">
            <div class="flex items-center gap-2">
              <span class="text-base">❌</span>
              <h3 class="font-bold text-slate-400 text-sm">נפסלו / בארכיון</h3>
            </div>
            <span class="px-2 py-0.5 bg-slate-950 text-slate-400 border border-slate-800 rounded-full text-xs font-mono">
              {{ rejectedCount }}
            </span>
          </div>

          <div class="space-y-2.5 flex-1 overflow-y-auto max-h-[75vh] pr-1">
            <!-- Group Candidates in Rejected -->
            <CurationGroupCard
              v-for="group in rejectedGroups"
              :key="'group-' + group.id"
              :group="group"
              :photos="getGroupPhotos(group.id)"
              :winner="getGroupWinnerPhoto(group)"
              column="rejected"
              :activeArea="activeArea"
              :speciesMatches="getGroupSpeciesMatches(group)"
              :isOwner="isOwner"
              :currentUser="currentUser"
              @preview="openPreview($event)"
              @open-decision="openDecisionModal"
              @select-winner="({ group, photo }) => handleSelectGroupWinner(group, photo)"
              @clear-winner="handleClearGroupWinner"
              @compare-ai="handleCompareGroup"
              @move-status="({ groupId, newStatus }) => handleMoveGroupStatus(groupId, newStatus)"
              @drag-start="handleDragGroupStart"
              @vote="handleVote"
              @toggle-area="({ groupId, targetArea }) => handleMoveGroupArea(groupId, targetArea)"
              @toggle-backup="(targetArea) => handleToggleGroupBackup(group, targetArea)"
            />

            <!-- Standalone Photos in Rejected -->
            <div
              v-for="item in rejectedPhotos"
              :key="item.id"
              class="flex items-center gap-3 bg-slate-950/60 border border-slate-800/80 rounded-xl p-2"
            >
              <img :src="item.photo_data?.thumbnail" class="w-12 h-12 rounded-lg object-cover cursor-pointer shrink-0 filter grayscale hover:grayscale-0 transition" @click="openPreview(item, rejectedPhotos)" />
              <div class="flex-1 min-w-0">
                <h4 class="text-xs text-slate-300 truncate">{{ item.photo_data?.title }}</h4>
                <p class="text-[10px] text-slate-500 truncate">{{ item.photo_data?.species_he }}</p>
              </div>
              <div v-if="isOwner" class="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  @click="handleMoveStatus(item.id, 'maybe')"
                  class="text-xs text-sky-400 hover:text-white px-2 py-1 bg-slate-800 rounded cursor-pointer"
                  title="החזר לאפשרית"
                >
                  ↩
                </button>
                <button
                  type="button"
                  @click.stop="handleRemoveFromCuration(item)"
                  class="text-xs text-rose-400 hover:text-rose-200 px-2 py-1 bg-slate-800 rounded cursor-pointer"
                  title="הסר מהתערוכה"
                >
                  🗑️
                </button>
              </div>
            </div>

            <div v-if="rejectedCount === 0" class="text-center py-12 text-xs text-slate-500 italic border border-dashed border-slate-800 rounded-xl">
              אין תמונות שנפסלו
            </div>
          </div>
        </div>

      </div>

      <!-- ======================================================== -->
      <!-- TAB 2: SUB-GROUPS ("זירת השוואות ראש בראש")              -->
      <!-- ======================================================== -->
      <div v-else-if="activeTab === 'groups'" class="space-y-6">
        <div class="flex items-center justify-between">
          <div>
            <h2 class="text-lg font-bold text-white flex items-center gap-2">
              <span>⚔️</span>
              <span>זירת השוואות ראש בראש (תתי-קבוצות)</span>
            </h2>
            <p class="text-xs text-slate-400">
              כשיש לך כמה תמונות של אותו בעל חיים או זווית וצריך להכריע מי האחת שתעלה לתערוכה.
            </p>
          </div>
          <button
            v-if="isOwner"
            type="button"
            @click="showCreateGroupModal = true"
            class="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs transition cursor-pointer shadow-md"
          >
            + צור תת-קבוצה חדשה
          </button>
        </div>

        <div v-if="activeSubGroups.length === 0" class="text-center py-20 bg-slate-900/40 border border-dashed border-slate-800 rounded-3xl space-y-3">
          <span class="text-4xl block">⚔️</span>
          <h3 class="text-base font-bold text-slate-300">אין תתי-קבוצות פתוחות כרגע</h3>
          <p class="text-xs text-slate-500 max-w-sm mx-auto">
            צור קבוצה (למשל: "שלדג לבן-חזה - בחירת תנוחה") ושייך אליה 2-4 תמונות כדי להשוות ביניהן ולבקש את הכרעת ג'ימיני.
          </p>
        </div>

        <!-- Groups List -->
        <div v-else class="space-y-6">
          <div
            v-for="group in activeSubGroups"
            :key="group.id"
            class="bg-slate-900/80 border border-purple-500/30 rounded-2xl p-5 space-y-4 backdrop-blur-xl"
          >
            <!-- Group Header -->
            <div class="flex items-center justify-between flex-wrap gap-2 pb-3 border-b border-slate-800">
              <div class="flex items-center gap-2.5">
                <span class="text-xl">⚔️</span>
                <div>
                  <h3 class="font-bold text-base text-white">{{ group.name }}</h3>
                  <span class="text-xs text-purple-300 font-medium">
                    מסלול: {{ group.area === 'exhibition' ? 'תערוכה ראשית' : 'קיר תמונות' }} • {{ getGroupPhotos(group.id).length }} תמונות מתחרות
                  </span>
                </div>
              </div>

              <div class="flex items-center gap-2">
                <!-- Gemini Compare Button -->
                <button
                  type="button"
                  @click="handleCompareGroup(group)"
                  class="px-3.5 py-1.5 rounded-xl bg-indigo-950 text-indigo-300 border border-indigo-500/40 hover:bg-indigo-900/80 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
                >
                  <span>✨</span>
                  <span>שאל את ג'ימיני מי המנצחת</span>
                </button>

                <button
                  v-if="isOwner"
                  type="button"
                  @click="deleteSubGroup(group.id)"
                  class="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 transition cursor-pointer text-xs"
                  title="מחק קבוצה"
                >
                  🗑️
                </button>
              </div>
            </div>

            <!-- AI Comparison Verdict if exists -->
            <div v-if="group.ai_comparison" class="bg-indigo-950/40 border border-indigo-500/30 rounded-xl p-4 text-xs text-indigo-100 leading-relaxed space-y-1">
              <div class="font-bold text-indigo-300 flex items-center gap-1.5">
                <span>🤖</span>
                <span>הכרעת האוצר הדיגיטלי (Gemini):</span>
              </div>
              <p class="whitespace-pre-wrap">{{ group.ai_comparison }}</p>
            </div>

            <!-- Competing Photos Grid -->
            <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
              <div
                v-for="photo in getGroupPhotos(group.id)"
                :key="photo.id"
                class="bg-slate-950 rounded-xl border p-3 space-y-2.5 transition relative"
                :class="group.winner_id === photo.id ? 'border-amber-400 ring-2 ring-amber-400/30 shadow-amber-500/20 shadow-lg' : 'border-slate-800 hover:border-slate-700'"
              >
                <!-- Winner Crown -->
                <div v-if="group.winner_id === photo.id" class="absolute -top-3 -right-2 z-10 px-2 py-0.5 bg-amber-500 text-slate-950 font-black rounded-full text-xs shadow-lg flex items-center gap-1">
                  <span>🏆 המנצחת שנבחרה!</span>
                </div>

                <div
                  class="aspect-[3/2] rounded-lg overflow-hidden bg-slate-950 cursor-pointer"
                  @click="openPreview(photo, getGroupPhotos(group.id))"
                >
                  <img :src="photo.photo_data?.thumbnail || photo.photo_data?.display" class="w-full h-full object-contain hover:scale-105 transition" />
                </div>

                <div>
                  <h4 class="text-xs font-bold text-slate-100 truncate">{{ photo.photo_data?.title }}</h4>
                  <p class="text-[10px] text-slate-400">{{ photo.photo_data?.exif?.camera_model }} • {{ photo.photo_data?.exif?.aperture }}</p>
                </div>

                <!-- Score & Votes inside group -->
                <div class="flex items-center justify-between text-xs bg-slate-900 p-1.5 rounded-lg border border-slate-800">
                  <span class="text-slate-400 text-[10px]">דירוג:</span>
                  <div class="flex items-center gap-1">
                    <button @click="handleVote(photo.id, 2)" class="p-0.5 hover:scale-110 cursor-pointer">🔥</button>
                    <button @click="handleVote(photo.id, 1)" class="p-0.5 hover:scale-110 cursor-pointer">👍</button>
                    <button @click="handleVote(photo.id, -1)" class="p-0.5 hover:scale-110 cursor-pointer">👎</button>
                    <span class="font-mono font-bold text-amber-300 pr-1">{{ calculateScore(photo.votes) }}</span>
                  </div>
                </div>

                <!-- Pick as winner button (Owner only) -->
                <button
                  v-if="isOwner && group.winner_id !== photo.id"
                  type="button"
                  @click="handleSelectGroupWinner(group, photo)"
                  class="w-full py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500 text-amber-300 hover:text-slate-950 border border-amber-500/50 text-xs font-bold transition cursor-pointer flex items-center justify-center gap-1"
                >
                  <span>🏆</span>
                  <span>בחר כמנצחת</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ======================================================== -->
      <!-- TAB 3: POOL VIEW (ממתינות במאגר)                         -->
      <!-- ======================================================== -->
      <div v-else-if="activeTab === 'pool'" class="space-y-4">
        <div class="flex items-center justify-between">
          <div>
            <h2 class="text-lg font-bold text-white flex items-center gap-2">
              <span>📥</span>
              <span>מאגר תמונות ממתין להחלטה ({{ poolItems.length }})</span>
            </h2>
            <p class="text-xs text-slate-400">
              תמונות שהוצעו לתערוכה וטרם מוינו. בחר האם להעביר אותן לבטוחה, אפשרית, תת-קבוצה, או לפסול.
            </p>
          </div>
        </div>

        <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
          <div
            v-for="item in poolItems"
            :key="item.id"
            class="bg-slate-900 border border-slate-800 rounded-xl p-2.5 space-y-2 hover:border-slate-700 transition"
          >
            <div class="aspect-[3/2] rounded-lg overflow-hidden bg-slate-950 cursor-pointer" @click="openPreview(item, poolItems)">
              <img :src="item.photo_data?.thumbnail" class="w-full h-full object-contain hover:scale-105 transition" />
            </div>

            <h4 class="text-xs font-bold text-slate-100 truncate">{{ item.photo_data?.title }}</h4>
            <p class="text-[10px] text-slate-400 truncate">{{ item.photo_data?.species_he }}</p>

            <!-- Quick Move Buttons -->
            <div v-if="isOwner" class="grid grid-cols-2 gap-1 pt-1 text-[10px]">
              <button
                type="button"
                @click="handleMoveStatus(item.id, 'sure')"
                class="py-1 bg-amber-500/20 text-amber-300 rounded hover:bg-amber-500 hover:text-black font-semibold cursor-pointer"
              >
                🌟 בטוחה
              </button>
              <button
                type="button"
                @click="handleMoveStatus(item.id, 'maybe')"
                class="py-1 bg-sky-500/20 text-sky-300 rounded hover:bg-sky-500 hover:text-black font-semibold cursor-pointer"
              >
                🤔 אפשרית
              </button>
            </div>
          </div>
        </div>
      </div>

    </div>

    <!-- ======================================================== -->
    <!-- MODAL: IMPORT PHOTOS FROM EXISTING GALLERY               -->
    <!-- ======================================================== -->
    <div
      v-if="showImportModal"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md"
    >
      <div class="bg-slate-900 border border-slate-700 rounded-3xl max-w-4xl w-full max-h-[85vh] flex flex-col overflow-hidden shadow-2xl">
        <header class="p-5 border-b border-slate-800 flex items-center justify-between">
          <div>
            <h3 class="font-bold text-lg text-white">ייבוא תמונות מתוך הגלריה למאגר התערוכה</h3>
            <p class="text-xs text-slate-400">חפש וסמן תמונות להוספה. נבחרו: {{ importSelected.size }} תמונות.</p>
          </div>
          <button @click="showImportModal = false" class="text-slate-400 hover:text-white p-1 cursor-pointer">✕</button>
        </header>

        <div class="p-4 border-b border-slate-800 flex items-center gap-3">
          <input
            v-model="importSearch"
            type="text"
            placeholder="חפש לפי מין חיה, כותרת, תגית (לדוגמה: שלדג, שקיעה)..."
            class="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500"
          />
          <select
            v-model="importTargetArea"
            class="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200"
          >
            <option value="exhibition">יעד: תערוכה ראשית</option>
            <option value="wall">יעד: קיר תמונות</option>
            <option value="ofra">יעד: קיר עפרה</option>
          </select>
        </div>

        <div class="flex-1 overflow-y-auto p-4 grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-3">
          <div
            v-for="photo in importAvailablePhotos"
            :key="photo.id"
            @click="toggleImportItem(photo)"
            class="group relative aspect-[3/2] rounded-xl overflow-hidden cursor-pointer border-2 transition bg-slate-950"
            :class="importSelected.has(photo.id) ? 'border-sky-400 ring-2 ring-sky-400/40 scale-95' : 'border-slate-800 hover:border-slate-600'"
          >
            <img :src="photo.thumbnail || photo.display_url || photo.paths?.thumbnail" class="w-full h-full object-contain" />
            <div class="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent flex flex-col justify-end p-2 text-right">
              <span class="text-[11px] font-bold text-white truncate">{{ photo.title || photo.ai?.title }}</span>
            </div>
            <span
              v-if="importSelected.has(photo.id)"
              class="absolute top-1.5 right-1.5 w-5 h-5 bg-sky-500 text-slate-950 font-black rounded-full flex items-center justify-center text-xs"
            >
              ✓
            </span>
          </div>
        </div>

        <footer class="p-4 border-t border-slate-800 flex items-center justify-between">
          <span class="text-xs text-slate-400">נבחרו: {{ importSelected.size }} תמונות</span>
          <div class="flex items-center gap-2">
            <button
              @click="showImportModal = false"
              class="px-4 py-2 rounded-xl text-slate-400 hover:text-white text-xs cursor-pointer"
            >
              ביטול
            </button>
            <button
              @click="handleExecuteImport"
              :disabled="importSelected.size === 0 || isImporting"
              class="px-5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white font-bold text-xs transition cursor-pointer shadow-lg"
            >
              {{ isImporting ? 'מייבא...' : `הוסף ${importSelected.size} תמונות למאגר` }}
            </button>
          </div>
        </footer>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: CREATE SUB-GROUP                                  -->
    <!-- ======================================================== -->
    <div
      v-if="showCreateGroupModal"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md"
    >
      <div class="bg-slate-900 border border-slate-700 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
        <h3 class="font-bold text-lg text-white">יצירת תת-קבוצה חדשה (ראש בראש)</h3>
        <p class="text-xs text-slate-400">
          תן שם לקבוצת התמונות המתחרות (למשל: "שלדג לבן-חזה - בחירת זווית").
        </p>
        <input
          v-model="newGroupName"
          type="text"
          placeholder="שם הקבוצה..."
          class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-purple-500"
          @keydown.enter="handleCreateGroup"
        />
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-[11px] text-slate-400">שייך אל:</label>
            <select v-model="newGroupArea" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200">
              <option value="exhibition">🖼️ תערוכה ראשית</option>
              <option value="wall">🧱 קיר תמונות</option>
              <option value="ofra">🎨 קיר עפרה</option>
            </select>
          </div>
          <div class="space-y-1">
            <label class="text-[11px] text-slate-400">הצב בטור:</label>
            <select v-model="newGroupStatus" class="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200">
              <option value="maybe">🤔 מועמדות אפשריות</option>
              <option value="sure">🌟 מועמדות בטוחות</option>
              <option value="pool">📥 מאגר לתערוכה</option>
            </select>
          </div>
        </div>
        <div class="flex items-center justify-end gap-2 pt-2">
          <button @click="showCreateGroupModal = false" class="px-4 py-2 text-xs text-slate-400 hover:text-white cursor-pointer">ביטול</button>
          <button @click="handleCreateGroup" :disabled="!newGroupName.trim()" class="px-5 py-2 bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs rounded-xl cursor-pointer">צור קבוצה</button>
        </div>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: DECISION & ALTERNATIVE SELECTION IN SUB-GROUP     -->
    <!-- ======================================================== -->
    <div
      v-if="showDecisionModal && activeDecisionGroup"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md"
      @click="closeDecisionModal"
    >
      <div
        class="bg-slate-900 border border-purple-500/40 rounded-3xl max-w-5xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-2xl"
        @click.stop
      >
        <!-- Modal Header -->
        <header class="p-5 border-b border-slate-800 flex items-center justify-between bg-purple-950/20">
          <div class="flex items-center gap-3">
            <span class="text-2xl">⚔️</span>
            <div>
              <div class="flex items-center gap-2">
                <h3 class="font-bold text-lg text-white">{{ activeDecisionGroup.name }}</h3>
                <span
                  class="px-2 py-0.5 rounded-full text-xs font-bold"
                  :class="activeDecisionGroup.winner_id ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40' : 'bg-purple-900/60 text-purple-300 border border-purple-500/30'"
                >
                  {{ activeDecisionGroup.winner_id ? '✓ הוכרעה מנצחת' : '🤔 טרם הוכרע' }}
                </span>
              </div>
              <p class="text-xs text-purple-300">
                {{ getGroupPhotos(activeDecisionGroup.id).length }} תמונות מתחרות על משבצת זו • לחץ ״בחר כמנצחת״ להכרעה
              </p>
            </div>
          </div>

          <div class="flex items-center gap-2">
            <!-- AI Compare button inside modal -->
            <button
              type="button"
              @click="handleCompareGroup(activeDecisionGroup)"
              class="px-3 py-1.5 rounded-xl bg-indigo-950 text-indigo-300 border border-indigo-500/40 hover:bg-indigo-900/80 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
            >
              <span>🤖</span>
              <span>שאל את ג'ימיני מי המנצחת</span>
            </button>
            <button @click="closeDecisionModal" class="text-slate-400 hover:text-white p-1 cursor-pointer text-lg">✕</button>
          </div>
        </header>

        <!-- AI Comparison Result if available -->
        <div v-if="activeDecisionGroup.ai_comparison" class="px-5 pt-4">
          <div class="bg-indigo-950/40 border border-indigo-500/30 rounded-xl p-3 text-xs text-indigo-100 leading-relaxed space-y-1">
            <div class="font-bold text-indigo-300 flex items-center gap-1.5">
              <span>🤖</span>
              <span>המלצת ג'ימיני לתערוכה:</span>
            </div>
            <p class="whitespace-pre-wrap">{{ activeDecisionGroup.ai_comparison }}</p>
          </div>
        </div>

        <!-- Photos Comparison Grid -->
        <div class="flex-1 overflow-y-auto p-5">
          <div v-if="getGroupPhotos(activeDecisionGroup.id).length === 0" class="text-center py-16 text-slate-500 text-xs space-y-2">
            <p>אין תמונות בקבוצה זו כרגע.</p>
            <button
              v-if="isOwner"
              type="button"
              @click="showAddPhotoToGroupModal = true"
              class="px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl text-xs font-bold cursor-pointer"
            >
              + צרף תמונה מתמונות הגלריה
            </button>
          </div>

          <div v-else class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            <div
              v-for="photo in getGroupPhotos(activeDecisionGroup.id)"
              :key="photo.id"
              class="bg-slate-950 rounded-2xl border p-3.5 space-y-3 transition relative shadow-lg"
              :class="activeDecisionGroup.winner_id === photo.id ? 'border-amber-400 ring-2 ring-amber-400/40 bg-gradient-to-b from-amber-950/20 to-slate-950' : 'border-slate-800 hover:border-slate-700'"
            >
              <!-- Winner Crown / Status Badge -->
              <div v-if="activeDecisionGroup.winner_id === photo.id" class="absolute -top-3 -right-2 z-10 px-2.5 py-0.5 bg-amber-500 text-slate-950 font-black rounded-full text-xs shadow-lg flex items-center gap-1">
                <span>👑 המנצחת שנבחרה!</span>
              </div>

              <!-- Media Preview -->
              <div
                class="relative aspect-[3/2] rounded-xl overflow-hidden bg-slate-950 cursor-pointer"
                @click="openPreview(photo, getGroupPhotos(activeDecisionGroup.id))"
              >
                <img :src="photo.photo_data?.thumbnail || photo.photo_data?.display" class="w-full h-full object-contain hover:scale-105 transition duration-300" />
                <span class="absolute top-2 right-2 px-2 py-0.5 bg-slate-950/80 backdrop-blur-md rounded-full text-[10px] text-purple-300 border border-purple-500/40 font-bold">
                  {{ photo.photo_data?.species_he || 'תמונה' }}
                </span>
                <span
                  class="absolute bottom-2 left-2 px-2 py-0.5 rounded-full text-xs font-bold flex items-center gap-1 shadow-md bg-slate-900 text-slate-300 border border-slate-700"
                >
                  <span>ציון:</span>
                  <span class="font-mono">{{ calculateScore(photo.votes) }}</span>
                </span>
              </div>

              <!-- Title & EXIF -->
              <div>
                <h4 class="text-sm font-bold text-white truncate">{{ photo.photo_data?.title }}</h4>
                <p class="text-xs text-slate-400 truncate">
                  {{ photo.photo_data?.exif?.camera_model }} • {{ photo.photo_data?.exif?.lens_model }}
                </p>
                <p v-if="photo.photo_data?.humorous_description" class="text-[11px] text-purple-300 italic mt-1 line-clamp-2">
                  "{{ photo.photo_data?.humorous_description }}"
                </p>
              </div>

              <!-- Voting buttons inside modal -->
              <div class="flex items-center justify-between bg-slate-900/80 p-1.5 rounded-lg border border-slate-800 text-xs">
                <button @click="handleVote(photo.id, 2)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-amber-400 bg-amber-500/20': currentUser && photo.votes?.[currentUser.uid]?.score === 2 }" title="🔥 חובה (+2)">🔥</button>
                <button @click="handleVote(photo.id, 1)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-emerald-400 bg-emerald-500/20': currentUser && photo.votes?.[currentUser.uid]?.score === 1 }" title="👍 מוצלחת (+1)">👍</button>
                <button @click="handleVote(photo.id, 0)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-slate-400 bg-slate-700': currentUser && photo.votes?.[currentUser.uid]?.score === 0 }" title="🤔 מתלבט (0)">🤔</button>
                <button @click="handleVote(photo.id, -1)" class="p-1 rounded hover:bg-slate-800 cursor-pointer" :class="{ 'ring-1 ring-rose-400 bg-rose-500/20': currentUser && photo.votes?.[currentUser.uid]?.score === -1 }" title="👎 פחות מתאים (-1)">👎</button>
                <span class="text-[10px] text-slate-400 font-mono pr-1">({{ countVotes(photo.votes) }})</span>
              </div>

              <!-- Judge Recommendations Display + Recommend Button (for everyone) -->
              <div class="space-y-1.5">
                <div
                  v-if="getPhotoRecommendations(activeDecisionGroup, photo.photo_id || photo.id).length > 0"
                  class="px-2.5 py-1.5 rounded-lg bg-sky-950/50 border border-sky-500/30 text-[11px] text-sky-200 flex items-center gap-1.5 flex-wrap"
                >
                  <span>⭐ המלצת שופטים ({{ getPhotoRecommendations(activeDecisionGroup, photo.photo_id || photo.id).length }}):</span>
                  <strong class="text-white">
                    {{ getPhotoRecommendations(activeDecisionGroup, photo.photo_id || photo.id).map(r => r.user_name).join(', ') }}
                  </strong>
                </div>

                <button
                  type="button"
                  @click="handleRecommendWinner(activeDecisionGroup, photo)"
                  class="w-full py-1.5 rounded-xl text-xs font-bold transition cursor-pointer flex items-center justify-center gap-1.5 border"
                  :class="hasUserRecommended(activeDecisionGroup, photo.photo_id || photo.id)
                    ? 'bg-sky-500/20 text-sky-200 border-sky-400/60'
                    : 'bg-slate-900 hover:bg-sky-950/60 text-slate-300 hover:text-sky-200 border-slate-700'"
                >
                  <span>{{ hasUserRecommended(activeDecisionGroup, photo.photo_id || photo.id) ? '⭐ המלצת על תמונה זו כמנצחת ✓' : '⭐ המלץ על תמונה זו כמנצחת' }}</span>
                </button>
              </div>

              <!-- Decision Selection Action (Owner only) -->
              <div v-if="isOwner" class="space-y-1.5 pt-1">
                <button
                  v-if="activeDecisionGroup.winner_id === photo.id"
                  type="button"
                  @click="handleClearGroupWinner(activeDecisionGroup)"
                  class="w-full py-2 bg-amber-500 text-slate-950 font-bold text-xs rounded-xl hover:bg-amber-400 transition cursor-pointer flex items-center justify-center gap-1.5 shadow-md"
                >
                  <span>✓ נבחרה כמנצחת (לחץ לביטול)</span>
                </button>
                <button
                  v-else
                  type="button"
                  @click="handleSelectGroupWinner(activeDecisionGroup, photo)"
                  class="w-full py-2 bg-purple-600/30 hover:bg-purple-600 text-purple-200 hover:text-white border border-purple-500/40 font-bold text-xs rounded-xl transition cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <span>🏆 בחר בתמונה זו כמנצחת</span>
                </button>

                <div class="flex items-center justify-end pt-1">
                  <button
                    type="button"
                    @click="handleRemoveFromGroup(photo.photo_id || photo.id)"
                    class="text-[11px] text-slate-400 hover:text-rose-400 transition cursor-pointer"
                  >
                    ✕ הסר מתת-קבוצה זו
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Modal Footer -->
        <footer class="p-4 border-t border-slate-800 flex items-center justify-between bg-slate-950/60">
          <div class="flex items-center gap-2">
            <button
              v-if="isOwner"
              type="button"
              @click="showAddPhotoToGroupModal = true"
              class="px-3.5 py-2 rounded-xl bg-purple-600/30 hover:bg-purple-600/60 text-purple-200 border border-purple-500/40 text-xs font-semibold transition cursor-pointer flex items-center gap-1"
            >
              <span>➕</span>
              <span>צרף תמונה נוספת</span>
            </button>
            <button
              v-if="isOwner"
              type="button"
              @click="handleDeleteGroup(activeDecisionGroup.id)"
              class="px-3 py-2 rounded-xl text-rose-400 hover:bg-rose-950/40 text-xs transition cursor-pointer"
            >
              🗑️ פרק תת-קבוצה
            </button>
          </div>

          <button
            type="button"
            @click="closeDecisionModal"
            class="px-5 py-2 bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs rounded-xl cursor-pointer"
          >
            סגור
          </button>
        </footer>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: ASSIGN A PHOTO TO A SUB-GROUP                     -->
    <!-- ======================================================== -->
    <div
      v-if="showAssignModal && assigningPhoto"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md"
      @click="closeAssignModal"
    >
      <div
        class="bg-slate-900 border border-purple-500/40 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl"
        @click.stop
      >
        <div class="flex items-center justify-between border-b border-slate-800 pb-3">
          <div class="flex items-center gap-2">
            <span class="text-xl">⚔️</span>
            <h3 class="font-bold text-base text-white">צירוף תמונה לתת-קבוצה (ראש בראש)</h3>
          </div>
          <button @click="closeAssignModal" class="text-slate-400 hover:text-white cursor-pointer">✕</button>
        </div>

        <!-- Photo being assigned preview -->
        <div class="flex items-center gap-3 bg-slate-950 p-2.5 rounded-xl border border-slate-800">
          <img :src="assigningPhoto.photo_data?.thumbnail" class="w-14 h-14 rounded-lg object-cover" />
          <div class="min-w-0">
            <h4 class="text-xs font-bold text-white truncate">{{ assigningPhoto.photo_data?.title }}</h4>
            <p class="text-[10px] text-slate-400">{{ assigningPhoto.photo_data?.species_he }}</p>
          </div>
        </div>

        <!-- Option 1: Existing Group -->
        <div v-if="activeSubGroups.length > 0" class="space-y-1.5">
          <label class="text-xs text-slate-300 font-semibold">בחר תת-קבוצה קיימת:</label>
          <select
            v-model="assignSelectedGroupId"
            class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-purple-500"
          >
            <option value="">-- בחר קבוצה --</option>
            <option v-for="g in activeSubGroups" :key="g.id" :value="g.id">
              {{ g.name }} ({{ getGroupPhotos(g.id).length }} תמונות)
            </option>
          </select>
        </div>

        <div class="text-center text-xs text-slate-500">או</div>

        <!-- Option 2: Create New Group -->
        <div class="space-y-1.5">
          <label class="text-xs text-slate-300 font-semibold">צור תת-קבוצה חדשה עם תמונה זו:</label>
          <input
            v-model="assignNewGroupName"
            type="text"
            placeholder="לדוגמה: שלדג לבן-חזה - בחירת תנוחה"
            class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-purple-500"
          />
        </div>

        <div class="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
          <button @click="closeAssignModal" class="px-4 py-2 text-xs text-slate-400 hover:text-white cursor-pointer">ביטול</button>
          <button
            @click="handleConfirmAssign"
            :disabled="!assignSelectedGroupId && !assignNewGroupName.trim()"
            class="px-5 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white font-bold text-xs rounded-xl cursor-pointer"
          >
            שייך לתת-קבוצה
          </button>
        </div>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: ADD PHOTO SEARCH (INSIDE DECISION MODAL)           -->
    <!-- ======================================================== -->
    <div
      v-if="showAddPhotoToGroupModal && activeDecisionGroup"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md"
      @click="showAddPhotoToGroupModal = false"
    >
      <div
        class="bg-slate-900 border border-purple-500/40 rounded-3xl max-w-2xl w-full max-h-[85vh] flex flex-col overflow-hidden shadow-2xl"
        @click.stop
      >
        <header class="p-4 border-b border-slate-800 flex items-center justify-between">
          <h3 class="font-bold text-base text-white">הוספת תמונה לתת-הקבוצה ״{{ activeDecisionGroup.name }}״</h3>
          <button @click="showAddPhotoToGroupModal = false" class="text-slate-400 hover:text-white cursor-pointer">✕</button>
        </header>

        <div class="p-4 border-b border-slate-800">
          <input
            v-model="addPhotoSearch"
            type="text"
            placeholder="חפש לפי שם תמונה או חיה (למשל: ינשוף, שלדג)..."
            class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-purple-500"
          />
        </div>

        <div class="flex-1 overflow-y-auto p-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div
            v-for="photo in addPhotosAvailable"
            :key="photo.id"
            @click="handleAddPhotoToActiveGroup(photo)"
            class="group bg-slate-950 border border-slate-800 hover:border-purple-500 rounded-xl p-2 space-y-1.5 cursor-pointer transition"
          >
            <div class="aspect-[3/2] rounded-lg overflow-hidden bg-slate-950">
              <img :src="photo.thumb_url || photo.thumbnail || photo.paths?.thumbnail" class="w-full h-full object-contain group-hover:scale-105 transition" />
            </div>
            <h5 class="text-xs font-bold text-white truncate">{{ photo.title || photo.filename }}</h5>
            <p class="text-[10px] text-slate-400 truncate">{{ photo.species_he }}</p>
            <button
              type="button"
              class="w-full py-1 bg-purple-600/30 group-hover:bg-purple-600 text-purple-200 group-hover:text-white rounded text-[10px] font-semibold transition"
            >
              + צרף
            </button>
          </div>
        </div>

        <footer class="p-3 border-t border-slate-800 flex justify-end">
          <button @click="showAddPhotoToGroupModal = false" class="px-4 py-1.5 bg-slate-800 text-slate-300 rounded-xl text-xs cursor-pointer">
            סגור
          </button>
        </footer>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: GEMINI CRITIQUE & REVIEW                          -->
    <!-- ======================================================== -->
    <div
      v-if="activeCritiquePhoto"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md"
    >
      <div class="bg-slate-900 border border-indigo-500/40 rounded-3xl max-w-2xl w-full max-h-[85vh] flex flex-col overflow-hidden shadow-2xl">
        <header class="p-5 border-b border-slate-800 flex items-center justify-between bg-indigo-950/30">
          <div class="flex items-center gap-2.5">
            <span class="text-xl">🤖</span>
            <div>
              <h3 class="font-bold text-base text-white">חוות דעת אוצר (Gemini AI)</h3>
              <p class="text-xs text-indigo-300">{{ activeCritiquePhoto.photo_data?.title }}</p>
            </div>
          </div>
          <button @click="activeCritiquePhoto = null" class="text-slate-400 hover:text-white p-1 cursor-pointer">✕</button>
        </header>

        <div class="flex-1 overflow-y-auto p-5 space-y-4">
          <div v-if="isAnalyzing" class="text-center py-12 space-y-3">
            <div class="w-8 h-8 rounded-full border-2 border-indigo-400 border-t-transparent animate-spin mx-auto"></div>
            <p class="text-xs text-indigo-300">האוצר הדיגיטלי בוחן את הפריים, הקומפוזיציה והתאמתו לתערוכה...</p>
          </div>
          <div v-else class="text-xs sm:text-sm text-slate-200 leading-relaxed whitespace-pre-wrap bg-slate-950/50 p-4 rounded-xl border border-indigo-500/20">
            {{ activeCritiqueText || activeCritiquePhoto.ai_critique || 'לא נמצא ניתוח' }}
          </div>
        </div>

        <footer class="p-4 border-t border-slate-800 flex justify-end">
          <button @click="activeCritiquePhoto = null" class="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl cursor-pointer">
            סגור
          </button>
        </footer>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: GEMINI API KEY SETUP                              -->
    <!-- ======================================================== -->
    <div
      v-if="showApiKeyModal"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md"
    >
      <div class="bg-slate-900 border border-slate-700 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
        <h3 class="font-bold text-lg text-white flex items-center gap-2">
          <span>🤖</span>
          <span>הגדרת Gemini API Key לאוצר הדיגיטלי</span>
        </h3>
        <p class="text-xs text-slate-400 leading-relaxed">
          מפתח זה מאפשר לג'ימיני לנתח את התצלומים, להעריך איכות הדפסה ולהכריע בתתי-קבוצות.
        </p>
        <input
          v-model="tempApiKey"
          type="password"
          placeholder="הדבק כאן מפתח (AIzaSy...)"
          class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
        />
        <div class="flex items-center justify-end gap-2 pt-2">
          <button @click="showApiKeyModal = false" class="px-4 py-2 text-xs text-slate-400 hover:text-white cursor-pointer">ביטול</button>
          <button @click="handleSaveApiKey" class="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl cursor-pointer">שמור מפתח</button>
        </div>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: RICH PHOTO LIGHTBOX PREVIEW                       -->
    <!-- ======================================================== -->
    <div
      v-if="previewPhoto"
      class="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/95 backdrop-blur-xl"
      @click="closePreview"
    >
      <div
        class="relative max-w-6xl w-full max-h-[95vh] flex flex-col bg-slate-950/90 border border-slate-800 rounded-3xl overflow-hidden shadow-2xl"
        @click.stop
      >
        <!-- Top Bar -->
        <div class="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-800/80 bg-slate-900/80 text-xs">
          <div class="flex items-center gap-2 min-w-0">
            <span class="font-bold text-white truncate text-sm">{{ previewPhoto.title }}</span>
            <span v-if="previewPhoto.species_he" class="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[11px] font-bold shrink-0">
              {{ previewPhoto.species_he }}
            </span>
            <span v-if="activePreviewNavList.length > 1 && activePreviewIndex !== -1" class="text-[11px] text-slate-400 font-mono shrink-0">
              ({{ activePreviewIndex + 1 }} / {{ activePreviewNavList.length }})
            </span>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <!-- Image-only High-Res Zoom Controls -->
            <div class="flex items-center bg-slate-950 border border-slate-800 rounded-lg p-0.5 text-[11px]">
              <button
                type="button"
                @click="setPreviewZoom(previewZoom - 0.5)"
                :disabled="previewZoom <= 1"
                class="px-2 py-0.5 text-slate-300 hover:text-white disabled:opacity-35 cursor-pointer font-bold"
                title="הקטן"
              >
                −
              </button>
              <button
                type="button"
                @click="togglePreviewZoom"
                class="px-2 py-0.5 font-mono font-bold cursor-pointer"
                :class="previewZoom > 1.05 ? 'text-sky-400' : 'text-slate-300 hover:text-white'"
                title="לחץ להגדלה / איפוס זום"
              >
                🔍 {{ previewZoom.toFixed(1) }}x
              </button>
              <button
                type="button"
                @click="setPreviewZoom(previewZoom + 0.5)"
                :disabled="previewZoom >= 4"
                class="px-2 py-0.5 text-slate-300 hover:text-white disabled:opacity-35 cursor-pointer font-bold"
                title="הגדל תמונה"
              >
                +
              </button>
            </div>
            <button
              v-if="previewZoom > 1.05"
              type="button"
              @click="resetPreviewZoom"
              class="px-2 py-1 rounded-lg bg-sky-500/20 text-sky-300 border border-sky-500/40 hover:bg-sky-500/30 text-[11px] font-bold cursor-pointer"
            >
              אפס זום
            </button>
            <button
              type="button"
              @click="closePreview"
              class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white cursor-pointer font-semibold shrink-0"
            >
              ✕ סגור
            </button>
          </div>
        </div>

        <!-- Main Image Stage + High-Res Zoom/Pan/Pinch + Left/Right Navigation -->
        <div
          class="relative flex-1 min-h-[42vh] flex items-center justify-center bg-black/70 p-2 sm:p-4 overflow-hidden touch-none select-none"
          @touchstart="handleStageTouchStart"
          @touchmove="handleStageTouchMove"
          @touchend="handleStageTouchEnd"
          @wheel.prevent="handleStageWheel"
          @mousedown="handleStageMouseDown"
          @mousemove="handleStageMouseMove"
          @mouseup="handleStageMouseUp"
          @mouseleave="handleStageMouseUp"
          @dblclick="togglePreviewZoom"
        >
          <!-- Previous (Right in RTL) -->
          <button
            v-if="activePreviewNavList.length > 1 && previewZoom <= 1.05"
            type="button"
            @click.stop="navigatePreview(-1)"
            class="absolute right-2 sm:right-4 top-1/2 -translate-y-1/2 z-20 w-10 h-10 rounded-full bg-slate-900/85 hover:bg-slate-800 border border-slate-700 text-white text-xl flex items-center justify-center shadow-lg cursor-pointer transition hover:scale-105"
            title="תמונה קודמת (חץ ימינה / החלקה)"
          >
            ›
          </button>

          <img
            :src="previewPhoto.display || previewPhoto.thumbnail"
            @load="handlePreviewImgLoad"
            draggable="false"
            class="max-h-[52vh] sm:max-h-[58vh] w-auto max-w-full rounded-xl shadow-2xl object-contain transition-transform duration-100 will-change-transform"
            :class="previewZoom > 1.05 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'"
            :style="{
              transform: `translate3d(${previewPanX}px, ${previewPanY}px, 0) scale(${previewZoom})`
            }"
          />

          <!-- Next (Left in RTL) -->
          <button
            v-if="activePreviewNavList.length > 1 && previewZoom <= 1.05"
            type="button"
            @click.stop="navigatePreview(1)"
            class="absolute left-2 sm:left-4 top-1/2 -translate-y-1/2 z-20 w-10 h-10 rounded-full bg-slate-900/85 hover:bg-slate-800 border border-slate-700 text-white text-xl flex items-center justify-center shadow-lg cursor-pointer transition hover:scale-105"
            title="תמונה הבאה (חץ שמאלה / החלקה)"
          >
            ‹
          </button>

          <!-- Floating Zoom Hint when Zoomed -->
          <div
            v-if="previewZoom > 1.05"
            class="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-3 py-1 rounded-full bg-slate-900/90 border border-sky-500/40 text-[11px] text-sky-200 shadow-lg pointer-events-none"
          >
            זום {{ previewZoom.toFixed(1) }}x • גרור להזזה בתוך התמונה • הקש פעמיים לאיפוס
          </div>
        </div>

        <!-- Bottom Details, Technical Specs, Voting & Selection Controls -->
        <div class="border-t border-slate-800 bg-slate-900/95 p-3 sm:p-4 space-y-3 overflow-y-auto max-h-[34vh]">
          <!-- Humorous Caption if present -->
          <p v-if="previewPhoto.humorous_description" class="text-xs text-amber-200/90 italic text-center">
            🎭 "{{ previewPhoto.humorous_description }}"
          </p>

          <!-- Technical Specs (EXIF + Resolution) -->
          <div class="flex flex-wrap items-center justify-center gap-1.5 text-[11px]">
            <span v-if="previewPhoto.exif?.camera_model" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-slate-300">
              📷 {{ previewPhoto.exif.camera_model }}
            </span>
            <span v-if="previewPhoto.exif?.lens_model" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-slate-300">
              🔭 {{ previewPhoto.exif.lens_model }}
            </span>
            <span v-if="previewPhoto.exif?.focal_length" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-sky-300 font-mono">
              {{ previewPhoto.exif.focal_length }}
            </span>
            <span v-if="previewPhoto.exif?.aperture" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-emerald-300 font-mono">
              {{ previewPhoto.exif.aperture }}
            </span>
            <span v-if="previewPhoto.exif?.shutter_speed || previewPhoto.exif?.shutterSpeed" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-amber-300 font-mono">
              ⏱️ {{ previewPhoto.exif.shutter_speed || previewPhoto.exif.shutterSpeed }}
            </span>
            <span v-if="previewPhoto.exif?.iso" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-purple-300 font-mono">
              ISO {{ previewPhoto.exif.iso }}
            </span>
          </div>

          <!-- Voting & Owner Selection Actions -->
          <div v-if="activePreviewItem" class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80">
            <!-- Voting Bar -->
            <div class="flex items-center gap-1.5 bg-slate-950 p-1.5 rounded-xl border border-slate-800 text-xs">
              <span class="text-[11px] text-slate-400 px-1">דירוג:</span>
              <button
                type="button"
                @click="handleVote(activePreviewItem.id, 2)"
                class="px-2 py-1 rounded-lg hover:bg-slate-800 cursor-pointer transition"
                :class="{ 'ring-1 ring-amber-400 bg-amber-500/20': currentUser && activePreviewItem.votes?.[currentUser.uid]?.score === 2 }"
                title="🔥 חובה בתערוכה (+2)"
              >🔥</button>
              <button
                type="button"
                @click="handleVote(activePreviewItem.id, 1)"
                class="px-2 py-1 rounded-lg hover:bg-slate-800 cursor-pointer transition"
                :class="{ 'ring-1 ring-emerald-400 bg-emerald-500/20': currentUser && activePreviewItem.votes?.[currentUser.uid]?.score === 1 }"
                title="👍 מוצלחת מאוד (+1)"
              >👍</button>
              <button
                type="button"
                @click="handleVote(activePreviewItem.id, 0)"
                class="px-2 py-1 rounded-lg hover:bg-slate-800 cursor-pointer transition"
                :class="{ 'ring-1 ring-slate-400 bg-slate-700': currentUser && activePreviewItem.votes?.[currentUser.uid]?.score === 0 }"
                title="🤔 מתלבט (0)"
              >🤔</button>
              <button
                type="button"
                @click="handleVote(activePreviewItem.id, -1)"
                class="px-2 py-1 rounded-lg hover:bg-slate-800 cursor-pointer transition"
                :class="{ 'ring-1 ring-rose-400 bg-rose-500/20': currentUser && activePreviewItem.votes?.[currentUser.uid]?.score === -1 }"
                title="👎 פחות מתאים (-1)"
              >👎</button>
              <button
                type="button"
                @click.stop="openVotersModal(activePreviewItem)"
                class="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-[11px] font-mono text-amber-300 cursor-pointer"
                title="פירוט מדרגים"
              >
                ציון: {{ calculateScore(activePreviewItem.votes) }} ({{ countVotes(activePreviewItem.votes) }}) 👥
              </button>
            </div>

            <!-- Owner Placement Controls -->
            <div v-if="isOwner" class="flex flex-wrap items-center gap-1.5 text-[11px]">
              <button
                type="button"
                @click="handleMoveStatus(activePreviewItem.id, 'sure')"
                class="px-2.5 py-1.5 rounded-xl font-bold cursor-pointer transition border"
                :class="activePreviewItem.status === 'sure' ? 'bg-amber-500 text-slate-950 border-amber-400' : 'bg-amber-500/15 hover:bg-amber-500/30 text-amber-300 border-amber-500/40'"
              >
                🌟 בטוחה
              </button>
              <button
                type="button"
                @click="handleMoveStatus(activePreviewItem.id, 'maybe')"
                class="px-2.5 py-1.5 rounded-xl font-bold cursor-pointer transition border"
                :class="activePreviewItem.status === 'maybe' ? 'bg-sky-500 text-slate-950 border-sky-400' : 'bg-sky-500/15 hover:bg-sky-500/30 text-sky-300 border-sky-500/40'"
              >
                🤔 אפשרית
              </button>
              <button
                type="button"
                @click="handleMoveStatus(activePreviewItem.id, 'pool')"
                class="px-2.5 py-1.5 rounded-xl font-bold cursor-pointer transition border"
                :class="activePreviewItem.status === 'pool' ? 'bg-slate-200 text-slate-950 border-white' : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'"
              >
                📥 מאגר
              </button>
              <button
                type="button"
                @click="handleMoveStatus(activePreviewItem.id, 'rejected')"
                class="px-2.5 py-1.5 rounded-xl font-bold cursor-pointer transition border"
                :class="activePreviewItem.status === 'rejected' ? 'bg-rose-600 text-white border-rose-500' : 'bg-rose-950/50 hover:bg-rose-900/70 text-rose-300 border-rose-600/40'"
              >
                ❌ פסול
              </button>
              <template v-if="activePreviewItem.status === 'sure'">
                <span
                  class="px-2.5 py-1.5 rounded-xl font-bold border"
                  :class="getAreaMeta(activePreviewItem.area).badgeClass"
                >
                  {{ getAreaMeta(activePreviewItem.area).emoji }} {{ getAreaMeta(activePreviewItem.area).label }}
                </span>
                <button
                  v-for="other in getOtherAreas(activePreviewItem.area)"
                  :key="'pv-mv-' + other.id"
                  type="button"
                  @click="handleMoveItemArea(activePreviewItem.id, other.id)"
                  class="px-2 py-1.5 rounded-xl font-bold cursor-pointer transition border bg-slate-900 hover:bg-slate-800 border-slate-700"
                  :class="other.textClass"
                  :title="`העבר אל ${other.label}`"
                >
                  ל{{ other.shortLabel }} {{ other.emoji }}
                </button>
                <button
                  v-for="other in getOtherAreas(activePreviewItem.area)"
                  :key="'pv-bkp-' + other.id"
                  type="button"
                  @click="handleToggleBackup(activePreviewItem, other.id)"
                  class="px-2 py-1.5 rounded-xl font-bold cursor-pointer transition border"
                  :class="activePreviewItem[other.backupField]
                    ? 'bg-amber-950 text-amber-300 border-amber-500/60'
                    : 'bg-slate-900 text-slate-300 hover:text-amber-200 border-slate-700'"
                >
                  {{ activePreviewItem[other.backupField] ? `✓ פוטנציאל ל${other.shortLabel}` : `+ ל${other.shortLabel}` }}
                </button>
              </template>
              <span
                v-if="getSureSpeciesMatches(activePreviewItem, activePreviewItem.status === 'sure').length > 0"
                class="px-2.5 py-1 rounded-xl font-bold border bg-amber-950/70 text-amber-200 border-amber-500/40"
              >
                ⚠️ מין זה כבר בבטוחות: {{ getSureSpeciesMatches(activePreviewItem, activePreviewItem.status === 'sure').map(m => `${m.emoji} ${m.shortLabel}`).join(' • ') }}
              </span>
              <button
                type="button"
                @click="handleRemoveFromCuration(activePreviewItem)"
                class="px-2 py-1.5 rounded-xl bg-slate-900 hover:bg-rose-950 text-rose-400 border border-slate-800 cursor-pointer"
                title="הסר מהתערוכה"
              >
                🗑️
              </button>
            </div>
          </div>

          <!-- Sub-Group Siblings & Winner Recommendations -->
          <div v-if="activePreviewGroup && activePreviewSiblings.length > 0" class="pt-2 border-t border-purple-500/30 space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-bold text-purple-300">⚔️ תת-קבוצה: {{ activePreviewGroup.name }} ({{ activePreviewSiblings.length }} תמונות)</span>
                <span
                  v-if="getPhotoRecommendations(activePreviewGroup, activePreviewItem?.id).length > 0"
                  class="px-2 py-0.5 rounded-full bg-sky-950 text-sky-200 border border-sky-500/40 text-[11px]"
                >
                  ⭐ המלצות למנצחת: {{ getPhotoRecommendations(activePreviewGroup, activePreviewItem?.id).map(r => r.user_name).join(', ') }}
                </span>
              </div>
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  @click="handleRecommendWinner(activePreviewGroup, activePreviewItem)"
                  class="px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer border transition"
                  :class="hasUserRecommended(activePreviewGroup, activePreviewItem?.id)
                    ? 'bg-sky-500/20 text-sky-200 border-sky-400/60'
                    : 'bg-slate-950 hover:bg-sky-950 text-slate-300 border-slate-700'"
                >
                  {{ hasUserRecommended(activePreviewGroup, activePreviewItem?.id) ? '⭐ המלצת כמנצחת ✓' : '⭐ המלץ כמנצחת' }}
                </button>
                <button
                  v-if="isOwner"
                  type="button"
                  @click="activePreviewGroup.winner_id === activePreviewItem?.id ? handleClearGroupWinner(activePreviewGroup) : handleSelectGroupWinner(activePreviewGroup, activePreviewItem)"
                  class="px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer transition"
                  :class="activePreviewGroup.winner_id === activePreviewItem?.id ? 'bg-amber-500 text-slate-950' : 'bg-purple-600 hover:bg-purple-500 text-white'"
                >
                  {{ activePreviewGroup.winner_id === activePreviewItem?.id ? '👑 מנצחת נבחרה (בטל)' : '🏆 בחר כמנצחת' }}
                </button>
              </div>
            </div>

            <!-- Sibling Thumbnails Strip -->
            <div class="flex gap-2 overflow-x-auto pb-1">
              <button
                v-for="sib in activePreviewSiblings"
                :key="'sib-' + sib.id"
                type="button"
                @click="openPreview(sib, activePreviewSiblings)"
                class="relative w-24 shrink-0 rounded-xl overflow-hidden border-2 transition cursor-pointer bg-slate-950 p-1"
                :class="sib.id === activePreviewItem?.id ? 'border-purple-400 ring-2 ring-purple-500/40' : 'border-slate-800 hover:border-slate-600 opacity-75 hover:opacity-100'"
              >
                <div class="aspect-[3/2] rounded-lg overflow-hidden bg-slate-950">
                  <img :src="sib.photo_data?.thumbnail || sib.photo_data?.display" class="w-full h-full object-contain" />
                </div>
                <div class="flex items-center justify-between text-[9px] text-slate-300 mt-0.5 px-0.5">
                  <span class="font-mono">{{ calculateScore(sib.votes) }}</span>
                  <span v-if="activePreviewGroup.winner_id === sib.id" title="מנצחת">👑</span>
                  <span v-else-if="getPhotoRecommendations(activePreviewGroup, sib.id).length > 0" class="text-sky-300" title="המלצות שופטים">
                    ⭐{{ getPhotoRecommendations(activePreviewGroup, sib.id).length }}
                  </span>
                </div>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- FLOATING MULTI-SELECT BAR (BOTTOM OF SCREEN)             -->
    <!-- ======================================================== -->
    <transition
      enter-active-class="transition duration-300 ease-out"
      enter-from-class="transform translate-y-20 opacity-0"
      enter-to-class="transform translate-y-0 opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="transform translate-y-0 opacity-100"
      leave-to-class="transform translate-y-20 opacity-0"
    >
      <div
        v-if="selectedPhotoIds.size > 0"
        class="fixed bottom-6 inset-x-0 z-40 max-w-xl mx-auto px-4"
      >
        <div class="bg-slate-900/95 border border-purple-500/50 backdrop-blur-xl rounded-2xl p-3 shadow-2xl flex items-center justify-between gap-3 ring-1 ring-purple-500/30">
          <div class="flex items-center gap-3 min-w-0">
            <!-- Count badge -->
            <span class="px-2.5 py-1 bg-purple-600 text-white font-black rounded-xl text-xs shrink-0 shadow">
              {{ selectedPhotoIds.size }} נבחרו
            </span>

            <!-- Mini thumbnail previews of selected photos -->
            <div class="flex items-center -space-x-2 space-x-reverse overflow-hidden py-0.5">
              <img
                v-for="p in selectedPhotosList.slice(0, 5)"
                :key="p.id"
                :src="p.photo_data?.thumbnail"
                class="w-8 h-8 rounded-full object-cover border-2 border-slate-900 shrink-0 shadow"
              />
              <span
                v-if="selectedPhotosList.length > 5"
                class="w-8 h-8 rounded-full bg-slate-800 text-slate-300 border-2 border-slate-900 flex items-center justify-center text-[10px] font-bold shrink-0"
              >
                +{{ selectedPhotosList.length - 5 }}
              </span>
            </div>
          </div>

          <div class="flex items-center gap-2 shrink-0">
            <!-- Action Button: Create Group -->
            <button
              type="button"
              @click="openCreateGroupFromSelection"
              class="px-4 py-2 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white font-bold text-xs rounded-xl shadow-lg transition cursor-pointer flex items-center gap-1.5"
            >
              <span>⚔️</span>
              <span>צור תת-קבוצה...</span>
            </button>

            <!-- Clear Selection -->
            <button
              type="button"
              @click="clearSelection"
              class="p-2 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800 transition cursor-pointer text-xs"
              title="בטל סימון"
            >
              ✕
            </button>
          </div>
        </div>
      </div>
    </transition>

    <!-- ======================================================== -->
    <!-- MODAL: CREATE SUB-GROUP FROM SELECTED PHOTOS             -->
    <!-- ======================================================== -->
    <div
      v-if="showCreateGroupFromSelectionModal"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md"
      @click="showCreateGroupFromSelectionModal = false"
    >
      <div
        class="bg-slate-900 border border-purple-500/50 rounded-3xl max-w-lg w-full p-6 space-y-4 shadow-2xl"
        @click.stop
      >
        <!-- Header -->
        <div class="flex items-center justify-between pb-3 border-b border-slate-800">
          <div class="flex items-center gap-2">
            <span class="text-2xl">⚔️</span>
            <div>
              <h3 class="font-bold text-lg text-white">איחוד {{ selectedPhotosList.length }} תמונות לתת-קבוצה</h3>
              <p class="text-xs text-purple-300">התמונות יוצגו כמשבצת אחת בלוח ויתחרו ראש בראש</p>
            </div>
          </div>
          <button @click="showCreateGroupFromSelectionModal = false" class="text-slate-400 hover:text-white cursor-pointer">✕</button>
        </div>

        <!-- Selected Photos Preview Grid -->
        <div class="grid grid-cols-4 gap-2 bg-slate-950 p-2.5 rounded-xl border border-slate-800 max-h-36 overflow-y-auto">
          <div
            v-for="p in selectedPhotosList"
            :key="p.id"
            class="relative aspect-[3/2] rounded-lg overflow-hidden bg-slate-900 border border-slate-800"
          >
            <img :src="p.photo_data?.thumbnail" class="w-full h-full object-cover" />
            <span class="absolute bottom-0 inset-x-0 bg-black/70 text-[9px] text-white truncate px-1">
              {{ p.photo_data?.title }}
            </span>
          </div>
        </div>

        <!-- Form: Name -->
        <div class="space-y-1">
          <label class="text-xs font-semibold text-slate-300">שם תת-הקבוצה:</label>
          <input
            v-model="selectionGroupName"
            type="text"
            placeholder="לדוגמה: שלדג לבן-חזה - בחירת תנוחה"
            class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-purple-500"
            @keydown.enter="handleConfirmCreateGroupFromSelection"
          />
        </div>

        <!-- Form: Where to place it (Column & Area) -->
        <div class="grid grid-cols-2 gap-3 pt-1">
          <div class="space-y-1">
            <label class="text-xs font-semibold text-slate-300">איפה למקם בלוח?</label>
            <select
              v-model="selectionGroupStatus"
              class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-purple-500"
            >
              <option value="maybe">🤔 מועמדות אפשריות (מומלץ)</option>
              <option value="sure">🌟 מועמדות בטוחות</option>
              <option value="pool">📥 מאגר לתערוכה</option>
            </select>
          </div>

          <div class="space-y-1">
            <label class="text-xs font-semibold text-slate-300">שייך אל:</label>
            <select
              v-model="selectionGroupArea"
              class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-purple-500"
            >
              <option value="exhibition">🖼️ תערוכה ראשית</option>
              <option value="wall">🧱 קיר תמונות</option>
              <option value="ofra">🎨 קיר עפרה</option>
            </select>
          </div>
        </div>

        <!-- Existing Group Alternative (if groups exist) -->
        <div v-if="activeSubGroups.length > 0" class="pt-2 border-t border-slate-800 space-y-1">
          <label class="text-[11px] text-slate-400">או הוסף לתת-קבוצה קיימת:</label>
          <select
            v-model="selectionExistingGroupId"
            class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-slate-300"
          >
            <option value="">-- בחר קבוצה קיימת במקום ליצור חדשה --</option>
            <option v-for="g in activeSubGroups" :key="g.id" :value="g.id">
              {{ g.name }} ({{ getGroupPhotos(g.id).length }} תמונות)
            </option>
          </select>
        </div>

        <!-- Footer Actions -->
        <div class="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
          <button
            @click="showCreateGroupFromSelectionModal = false"
            class="px-4 py-2 text-xs text-slate-400 hover:text-white cursor-pointer"
          >
            ביטול
          </button>
          <button
            @click="handleConfirmCreateGroupFromSelection"
            :disabled="!selectionGroupName.trim() && !selectionExistingGroupId"
            class="px-5 py-2.5 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 disabled:opacity-40 text-white font-bold text-xs rounded-xl shadow-lg transition cursor-pointer"
          >
            {{ selectionExistingGroupId ? 'הוסף לקבוצה קיימת' : 'צור תת-קבוצה ואחד' }}
          </button>
        </div>
      </div>
    </div>

    <!-- ======================================================== -->
    <!-- MODAL: DETAILED VOTER BREAKDOWN FOR A PHOTO              -->
    <!-- ======================================================== -->
    <div
      v-if="showVotersModal && activeVotersPhoto"
      class="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200"
      @click="closeVotersModal"
    >
      <div
        class="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200"
        @click.stop
      >
        <!-- Modal Header -->
        <header class="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-950/60">
          <div class="flex items-center gap-3">
            <img
              :src="activeVotersPhoto.photo_data?.thumbnail || activeVotersPhoto.photo_data?.display"
              class="w-12 h-12 rounded-xl object-cover border border-slate-700 shadow"
            />
            <div>
              <h3 class="text-sm font-bold text-white flex items-center gap-2">
                <span>{{ activeVotersPhoto.photo_data?.title || 'תמונה' }}</span>
              </h3>
              <p class="text-[11px] text-slate-400">
                {{ activeVotersPhoto.photo_data?.species_he || 'תמונה' }} • {{ countVotes(activeVotersPhoto.votes) }} מדרגים
              </p>
            </div>
          </div>
          <button @click="closeVotersModal" class="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 cursor-pointer text-lg">✕</button>
        </header>

        <!-- Score summary banner -->
        <div class="p-3 bg-slate-950/40 border-b border-slate-800 flex items-center justify-between text-xs">
          <span class="text-slate-400 font-medium">ציון משוקלל מצטבר:</span>
          <span
            class="px-2.5 py-1 rounded-full font-mono font-bold text-xs shadow-sm"
            :class="calculateScore(activeVotersPhoto.votes) > 0 ? 'bg-emerald-950 text-emerald-300 border border-emerald-500/40' : (calculateScore(activeVotersPhoto.votes) < 0 ? 'bg-rose-950 text-rose-300 border border-rose-500/40' : 'bg-slate-800 text-slate-300 border border-slate-700')"
          >
            {{ calculateScore(activeVotersPhoto.votes) > 0 ? '+' : '' }}{{ calculateScore(activeVotersPhoto.votes) }}
          </span>
        </div>

        <!-- Modal Body: Voters List -->
        <div class="p-4 max-h-[60vh] overflow-y-auto space-y-2.5">
          <div v-if="countVotes(activeVotersPhoto.votes) === 0" class="text-center py-8 text-xs text-slate-500 italic">
            עדיין אין דירוגים לתמונה זו
          </div>
          <div
            v-for="voter in getVotersList(activeVotersPhoto.votes)"
            :key="voter.uid"
            class="flex items-center justify-between p-3 rounded-xl bg-slate-950/70 border border-slate-800/80 hover:border-slate-700 transition"
          >
            <!-- Voter Identity -->
            <div class="flex items-center gap-2.5 min-w-0">
              <img
                v-if="voter.photo"
                :src="voter.photo"
                class="w-9 h-9 rounded-full border border-slate-700 object-cover shrink-0"
              />
              <div
                v-else
                class="w-9 h-9 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-xs font-bold text-slate-300 shrink-0"
              >
                {{ voter.name.slice(0, 1) }}
              </div>
              <div class="min-w-0">
                <p class="text-xs font-bold text-white truncate flex items-center gap-1.5">
                  <span>{{ voter.name }}</span>
                  <span v-if="voter.email === 'roigreenberg@gmail.com'" class="text-[9px] px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">אוצר ראשי</span>
                </p>
                <p class="text-[10px] text-slate-400 truncate">{{ voter.email }}</p>
                <p v-if="voter.timestamp" class="text-[9px] text-slate-500">{{ voter.timestamp }}</p>
              </div>
            </div>

            <!-- Score Badge -->
            <div
              class="px-2.5 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 shrink-0"
              :class="getScoreEmoji(voter.score).color"
            >
              <span>{{ getScoreEmoji(voter.score).emoji }}</span>
              <span class="text-[11px]">{{ getScoreEmoji(voter.score).text }}</span>
            </div>
          </div>
        </div>

        <!-- Modal Footer -->
        <footer class="p-3 border-t border-slate-800 flex justify-end bg-slate-950/30">
          <button @click="closeVotersModal" class="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-xl cursor-pointer">
            סגור
          </button>
        </footer>
      </div>
    </div>

  </div>
</template>
