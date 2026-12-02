<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import {
  X,
  ChevronRight,
  ChevronLeft,
  Info,
  Camera,
  Aperture,
  Clock,
  Gauge,
  Calendar,
  MapPin,
  Tag,
  Maximize2,
  Share2,
  Check,
  ZoomIn,
  ZoomOut
} from 'lucide-vue-next';
import PhotoInteractions from './PhotoInteractions.vue';
import { subscribeToAuth, isUserOwner } from '../utils/firebase.js';
import { R2_CONFIG, replacePhotoImage, deletePhotoPermanently, switchPhotoVersion, updatePhotoMetadata, generatePhotoMetadataWithGemini } from '../utils/uploaderService.js';
import { getGeminiApiKey } from '../utils/geminiCurator.js';

const props = defineProps({
  photo: {
    type: Object,
    default: null
  },
  photosList: {
    type: Array,
    required: true
  },
  currentLang: {
    type: String,
    default: 'he'
  }
});

const emit = defineEmits(['close', 'select-tag', 'navigate', 'photo-updated', 'photo-deleted']);

// Drawer toggle state (always open by default so details are immediately visible)
const showDrawer = ref(true);
const isHighResLoaded = ref(false);
const isSlowLoading = ref(false);
let slowTimer = null;
const shareCopied = ref(false);

const handleShare = async () => {
  if (!props.photo || typeof window === 'undefined') return;

  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  const origin = window.location.origin;
  // Use dedicated static page for photo so WhatsApp extracts unique OpenGraph thumbnail & title
  const shareUrl = `${origin}${base}/photo/${encodeURIComponent(props.photo.id)}/`;

  const photoTitle = (props.currentLang === 'en' ? (props.photo.title_en || props.photo.title) : props.photo.title) || 'תמונת טבע';
  const siteBrand = props.currentLang === 'en' ? 'Roi Greenberg Nature Photography' : 'גלריית הצילום של רועי גרינברג';

  const shareData = {
    title: photoTitle,
    text: `${photoTitle} | ${siteBrand}`,
    url: shareUrl
  };

  // 1. Try native Web Share API (mobile devices)
  if (navigator.share && navigator.canShare && navigator.canShare(shareData)) {
    try {
      await navigator.share(shareData);
      return;
    } catch (err) {
      if (err.name === 'AbortError') return; // Cancelled by user
    }
  }

  // 2. Fallback: Copy direct URL to clipboard
  try {
    await navigator.clipboard.writeText(shareUrl);
    shareCopied.value = true;
    setTimeout(() => {
      shareCopied.value = false;
    }, 2500);
  } catch (err) {
    const ta = document.createElement('textarea');
    ta.value = shareUrl;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    shareCopied.value = true;
    setTimeout(() => {
      shareCopied.value = false;
    }, 2500);
  }
};

// Browser cache & preloader tracker
const preloadedUrls = new Set();

const preloadSingleImage = (url) => {
  if (!url || preloadedUrls.has(url)) return;
  preloadedUrls.add(url);
  const img = new Image();
  img.src = url;
};

// Current photo index
const currentIndex = computed(() => {
  if (!props.photo) return -1;
  return props.photosList.findIndex(p => p.id === props.photo.id);
});

const hasNext = computed(() => currentIndex.value < props.photosList.length - 1);
const hasPrev = computed(() => currentIndex.value > 0);

// Preload 2 next and 2 previous photos into browser cache
const preloadAdjacentPhotos = (index) => {
  if (index < 0 || !props.photosList || props.photosList.length === 0) return;

  // Priority order: next 1, previous 1, next 2, previous 2
  const steps = [1, -1, 2, -2];
  for (const step of steps) {
    const targetIdx = index + step;
    if (targetIdx >= 0 && targetIdx < props.photosList.length) {
      const p = props.photosList[targetIdx];
      if (p) {
        if (p.display) preloadSingleImage(p.display);
        if (p.thumbnail) preloadSingleImage(p.thumbnail);
      }
    }
  }
};

const handleHighResLoad = () => {
  isHighResLoaded.value = true;
  isSlowLoading.value = false;
  if (slowTimer) {
    clearTimeout(slowTimer);
    slowTimer = null;
  }
};

const checkAndPreloadCurrent = () => {
  if (!props.photo) return;

  if (slowTimer) {
    clearTimeout(slowTimer);
    slowTimer = null;
  }
  isSlowLoading.value = false;

  // Check if high-res image is already cached in browser
  const displayUrl = props.photo.display;
  if (displayUrl) {
    const testImg = new Image();
    testImg.src = displayUrl;
    if (testImg.complete) {
      isHighResLoaded.value = true;
    } else {
      isHighResLoaded.value = false;
      // If image takes more than 200ms to load, show gentle loading status
      slowTimer = setTimeout(() => {
        if (!isHighResLoaded.value) {
          isSlowLoading.value = true;
        }
      }, 200);
    }
  } else {
    isHighResLoaded.value = false;
  }

  // Preload next and previous photos in the background (microtask delay so current image takes network priority)
  setTimeout(() => {
    preloadAdjacentPhotos(currentIndex.value);
  }, 40);
};

// In RTL layout:
// "Next" image logically moves forward in the sequence
const goNext = () => {
  if (hasNext.value) {
    emit('navigate', props.photosList[currentIndex.value + 1]);
  }
};

const goPrev = () => {
  if (hasPrev.value) {
    emit('navigate', props.photosList[currentIndex.value - 1]);
  }
};

const handleClose = () => {
  emit('close');
};

const handleTagClick = (tag) => {
  emit('select-tag', tag);
};

// Format date strictly to DD/MM/YYYY with time preserved if available
const formatDate = (dateStr) => {
  if (!dateStr || typeof dateStr !== 'string') return '';
  const clean = dateStr.trim();
  if (!clean) return '';

  // If already formatted as DD/MM/YYYY (with or without time)
  if (/^\d{2}\/\d{2}\/\d{4}/.test(clean)) return clean;

  const match = clean.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})(?:[T\s](\d{2}:\d{2}(?::\d{2})?))?/);
  if (match) {
    const [, year, month, day, time] = match;
    return time ? `${day}/${month}/${year} ${time}` : `${day}/${month}/${year}`;
  }
  return clean;
};

// ==========================================
// Zoom & Pan Management (Prevents Swipe Conflict)
// ==========================================
const zoomScale = ref(1);
const panX = ref(0);
const panY = ref(0);
const isDragging = ref(false);
const dragStartX = ref(0);
const dragStartY = ref(0);
const initialPanX = ref(0);
const initialPanY = ref(0);
const lastTapTime = ref(0);
const isMultiTouch = ref(false);

const resetZoom = () => {
  zoomScale.value = 1;
  panX.value = 0;
  panY.value = 0;
  isDragging.value = false;
};

const toggleZoom = () => {
  if (zoomScale.value > 1) {
    resetZoom();
  } else {
    zoomScale.value = 2.4;
    panX.value = 0;
    panY.value = 0;
  }
};

// Double-tap, 2-finger pinch-to-zoom, and pan handling on image
const pinchStartDist = ref(0);
const pinchStartScale = ref(1);

const getTouchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

const handleImageTouchStart = (e) => {
  if (e.touches && e.touches.length === 2) {
    isMultiTouch.value = true;
    isDragging.value = false;
    pinchStartDist.value = getTouchDist(e.touches[0], e.touches[1]);
    pinchStartScale.value = zoomScale.value;
    if (e.cancelable) e.preventDefault();
    return;
  }

  const now = Date.now();
  if (now - lastTapTime.value < 300) {
    toggleZoom();
    lastTapTime.value = 0;
    if (e.cancelable) e.preventDefault();
    return;
  }
  lastTapTime.value = now;

  if (zoomScale.value > 1 && e.touches) {
    isDragging.value = true;
    dragStartX.value = e.touches[0].clientX;
    dragStartY.value = e.touches[0].clientY;
    initialPanX.value = panX.value;
    initialPanY.value = panY.value;
  }
};

const handleImageTouchMove = (e) => {
  if (e.touches && e.touches.length === 2) {
    isMultiTouch.value = true;
    if (e.cancelable) e.preventDefault();
    const dist = getTouchDist(e.touches[0], e.touches[1]);
    if (pinchStartDist.value > 0) {
      const next = Math.min(4, Math.max(1, pinchStartScale.value * (dist / pinchStartDist.value)));
      zoomScale.value = next;
      if (next <= 1.02) {
        zoomScale.value = 1;
        panX.value = 0;
        panY.value = 0;
      }
    }
    return;
  }

  if (zoomScale.value > 1 && isDragging.value && e.touches) {
    if (e.cancelable) e.preventDefault();
    const dx = e.touches[0].clientX - dragStartX.value;
    const dy = e.touches[0].clientY - dragStartY.value;
    panX.value = initialPanX.value + dx;
    panY.value = initialPanY.value + dy;
  }
};

const handleImageTouchEnd = () => {
  isDragging.value = false;
};

// Mouse pan for desktop
const handleMouseDown = (e) => {
  if (zoomScale.value > 1) {
    isDragging.value = true;
    dragStartX.value = e.clientX;
    dragStartY.value = e.clientY;
    initialPanX.value = panX.value;
    initialPanY.value = panY.value;
    e.preventDefault();
  }
};

const handleMouseMove = (e) => {
  if (zoomScale.value > 1 && isDragging.value) {
    const dx = e.clientX - dragStartX.value;
    const dy = e.clientY - dragStartY.value;
    panX.value = initialPanX.value + dx;
    panY.value = initialPanY.value + dy;
  }
};

const handleMouseUp = () => {
  isDragging.value = false;
};

// Outer Container Touch gestures / Swipe navigation
const touchStartX = ref(0);
const touchStartY = ref(0);

const handleTouchStart = (e) => {
  if (e.touches && e.touches.length > 1) {
    isMultiTouch.value = true;
    return;
  }
  isMultiTouch.value = false;
  touchStartX.value = e.changedTouches[0].screenX;
  touchStartY.value = e.changedTouches[0].screenY;
};

const handleTouchEnd = (e) => {
  // 1. If multi-touch (pinch) was used, NEVER swipe!
  if (isMultiTouch.value || (e.touches && e.touches.length > 0)) {
    isMultiTouch.value = false;
    return;
  }

  // 2. If browser viewport is zoomed (native mobile pinch zoom), NEVER swipe!
  if (typeof window !== 'undefined' && window.visualViewport && window.visualViewport.scale > 1.05) {
    return;
  }

  // 3. If image zoom is active (scale > 1), NEVER swipe!
  if (zoomScale.value > 1.05) {
    return;
  }

  const diffX = e.changedTouches[0].screenX - touchStartX.value;
  const diffY = e.changedTouches[0].screenY - touchStartY.value;

  // Ensure horizontal swipe is dominant and above threshold (40px)
  if (Math.abs(diffX) > Math.abs(diffY) && Math.abs(diffX) > 40) {
    if (diffX > 0) {
      // Swiped right -> In RTL or standard swipe, go previous
      goPrev();
    } else {
      // Swiped left -> Go next
      goNext();
    }
  }
};

// Keyboard navigation
const handleKeyDown = (e) => {
  if (!props.photo) return;
  if (e.key === 'Escape') {
    if (zoomScale.value > 1) {
      resetZoom();
    } else {
      handleClose();
    }
  } else if (e.key === 'ArrowRight') {
    if (zoomScale.value <= 1.05) {
      if (props.currentLang === 'en') goNext();
      else goPrev();
    }
  } else if (e.key === 'ArrowLeft') {
    if (zoomScale.value <= 1.05) {
      if (props.currentLang === 'en') goPrev();
      else goNext();
    }
  }
};

watch(() => props.photo, () => {
  resetZoom();
  checkAndPreloadCurrent();
}, { immediate: true });

// Owner authentication & controls
const currentUser = ref(null);
const isOwner = computed(() => isUserOwner(currentUser.value));
let unsubAuth = null;

// Replace image state
const replaceFileInput = ref(null);
const isReplacing = ref(false);
const replaceStatus = ref('');
const replaceError = ref('');
const replaceSuccess = ref('');

const triggerReplaceFileInput = () => {
  if (replaceFileInput.value) {
    replaceFileInput.value.click();
  }
};

const handleReplaceFileChange = async (e) => {
  const file = e.target.files?.[0];
  if (!file || !props.photo || !currentUser.value) return;

  isReplacing.value = true;
  replaceError.value = '';
  replaceSuccess.value = '';
  replaceStatus.value = props.currentLang === 'en' 
    ? 'Converting to high-res WebP & uploading to R2...' 
    : 'ממיר ל-WebP ברזולוציה גבוהה ומעלה ל-Cloudflare R2...';

  try {
    const result = await replacePhotoImage(props.photo, file, currentUser.value);
    isHighResLoaded.value = false;
    replaceSuccess.value = props.currentLang === 'en'
      ? 'Image replaced successfully! All likes, comments, and details preserved.'
      : 'התמונה הוחלפה בהצלחה! כל הלייקים, התגובות והפרטים נשמרו.';

    emit('photo-updated', {
      photoId: props.photo.id,
      displayUrl: result.displayUrl,
      thumbUrl: result.thumbUrl,
      exif: result.exif
    });

    setTimeout(() => {
      replaceSuccess.value = '';
    }, 6000);
  } catch (err) {
    console.error('Failed to replace photo image:', err);
    replaceError.value = (props.currentLang === 'en' ? 'Failed to replace image: ' : 'שגיאה בהחלפת התמונה: ') + err.message;
  } finally {
    isReplacing.value = false;
    replaceStatus.value = '';
    if (e.target) e.target.value = '';
  }
};

// Delete photo state
const showDeleteConfirm = ref(false);
const isDeleting = ref(false);
const deleteError = ref('');

const confirmDeletePhoto = async () => {
  if (!props.photo || !currentUser.value) return;

  isDeleting.value = true;
  deleteError.value = '';

  try {
    await deletePhotoPermanently(props.photo, currentUser.value);
    showDeleteConfirm.value = false;
    emit('photo-deleted', props.photo.id);
  } catch (err) {
    console.error('Failed to delete photo:', err);
    deleteError.value = (props.currentLang === 'en' ? 'Failed to delete photo: ' : 'שגיאה במחיקת התמונה: ') + err.message;
  } finally {
    isDeleting.value = false;
  }
};

// Switch version
const isSwitchingVersion = ref(false);
const handleSwitchVersion = async (targetVersionId) => {
  if (!props.photo || !currentUser.value || isSwitchingVersion.value) return;
  isSwitchingVersion.value = true;
  replaceError.value = '';
  try {
    const v = await switchPhotoVersion(props.photo, targetVersionId, currentUser.value);
    isHighResLoaded.value = false;
    emit('photo-updated', {
      photoId: props.photo.id,
      displayUrl: v.display_url,
      thumbUrl: v.thumb_url
    });
    replaceSuccess.value = props.currentLang === 'en'
      ? `Switched to ${v.label || 'version'}`
      : `התמונה הוחלפה בהצלחה ל-${v.label || 'גרסה נבחרת'}`;
    setTimeout(() => { replaceSuccess.value = ''; }, 4000);
  } catch (err) {
    console.error('Failed to switch version:', err);
    replaceError.value = (props.currentLang === 'en' ? 'Failed to switch version: ' : 'שגיאה במעבר גרסה: ') + err.message;
  } finally {
    isSwitchingVersion.value = false;
  }
};

// Edit Photo Metadata (Owner Only)
const isEditingMeta = ref(false);
const isSavingMeta = ref(false);
const isRunningAiMeta = ref(false);
const editForm = ref({
  title: '',
  title_en: '',
  species_he: '',
  species_en: '',
  species_la: '',
  category: 'wildlife',
  is_featured: false,
  description: '',
  description_en: '',
  humorous_description: '',
  humorous_description_en: '',
  tags: ''
});

const openEditMeta = () => {
  if (!props.photo) return;
  const p = props.photo;
  editForm.value = {
    title: p.title || '',
    title_en: p.title_en || '',
    species_he: p.species_he || '',
    species_en: p.species_en || '',
    species_la: p.species_la || '',
    category: p.categoryKey || 'wildlife',
    is_featured: Boolean(p.is_featured),
    description: p.description || '',
    description_en: p.description_en || '',
    humorous_description: p.humorous_description || '',
    humorous_description_en: p.humorous_description_en || '',
    tags: Array.isArray(p.tags) ? p.tags.join(', ') : ''
  };
  replaceError.value = '';
  replaceSuccess.value = '';
  isEditingMeta.value = true;
};

const handleRunAiMeta = async () => {
  if (!props.photo || !currentUser.value || isRunningAiMeta.value) return;
  isRunningAiMeta.value = true;
  replaceError.value = '';
  try {
    const imgUrl = props.photo.display || props.photo.thumbnail;
    let blob = null;
    try {
      const bustUrl = imgUrl + (imgUrl.includes('?') ? '&' : '?') + 'cors=1';
      const imgRes = await fetch(bustUrl, { mode: 'cors', cache: 'no-store' });
      if (imgRes.ok) blob = await imgRes.blob();
    } catch (corsErr) {
      // Fallback via Cloudflare Worker if R2 bucket doesn't have CORS GET enabled yet
      try {
        const idToken = await currentUser.value.getIdToken();
        const proxyRes = await fetch(`${R2_CONFIG.workerUrl}/fetch-image?url=${encodeURIComponent(imgUrl)}`, {
          headers: { 'Authorization': `Bearer ${idToken}` }
        });
        if (proxyRes.ok) blob = await proxyRes.blob();
      } catch (e) {}
    }

    if (!blob) {
      throw new Error('חסימת CORS בגישה לתמונה ב-R2. יש להפעיל CORS Policy (GET) בדלי R2 ב-Cloudflare.');
    }

    const userEditedSpeciesHe = editForm.value.species_he.trim() !== (props.photo.species_he || '').trim() && editForm.value.species_he.trim() !== '';
    const userEditedSpeciesEn = editForm.value.species_en.trim() !== (props.photo.species_en || '').trim() && editForm.value.species_en.trim() !== '';
    const userEditedSpeciesLa = editForm.value.species_la.trim() !== (props.photo.species_la || '').trim() && editForm.value.species_la.trim() !== '';

    // Only send the species fields the user actually edited/provided — NEVER send stale old wrong names!
    const hasAnySpeciesEdit = userEditedSpeciesHe || userEditedSpeciesEn || userEditedSpeciesLa;
    const speciesHint = hasAnySpeciesEdit
      ? {
          species_he: userEditedSpeciesHe ? editForm.value.species_he.trim() : '',
          species_en: userEditedSpeciesEn ? editForm.value.species_en.trim() : '',
          species_la: userEditedSpeciesLa ? editForm.value.species_la.trim() : ''
        }
      : {
          species_he: editForm.value.species_he.trim(),
          species_en: editForm.value.species_en.trim(),
          species_la: editForm.value.species_la.trim()
        };

    const key = await getGeminiApiKey(currentUser.value);
    const aiData = await generatePhotoMetadataWithGemini(blob, props.photo.exif || {}, key, speciesHint);

    editForm.value.title = aiData.title || editForm.value.title;
    editForm.value.title_en = aiData.title_en || editForm.value.title_en;
    if (!userEditedSpeciesHe) editForm.value.species_he = aiData.species_hebrew || editForm.value.species_he;
    if (!userEditedSpeciesEn) editForm.value.species_en = aiData.species_en || editForm.value.species_en;
    if (!userEditedSpeciesLa) editForm.value.species_la = aiData.species_latin || editForm.value.species_la;
    editForm.value.category = aiData.category || editForm.value.category;
    editForm.value.description = aiData.description || editForm.value.description;
    editForm.value.description_en = aiData.description_en || editForm.value.description_en;
    editForm.value.humorous_description = aiData.humorous_description || editForm.value.humorous_description;
    editForm.value.humorous_description_en = aiData.humorous_description_en || editForm.value.humorous_description_en;
    if (Array.isArray(aiData.tags) && aiData.tags.length > 0) {
      editForm.value.tags = aiData.tags.join(', ');
    }
    replaceSuccess.value = 'ניתוח ה-AI הושלם! בדוק את השדות ולחץ "שמור שינויים".';
  } catch (err) {
    console.error('AI re-analysis error:', err);
    replaceError.value = `שגיאה בניתוח AI: ${err.message}`;
  } finally {
    isRunningAiMeta.value = false;
  }
};

const handleSaveMeta = async () => {
  if (!props.photo || !currentUser.value || isSavingMeta.value) return;
  isSavingMeta.value = true;
  replaceError.value = '';
  try {
    const payload = await updatePhotoMetadata(props.photo, editForm.value, currentUser.value);
    emit('photo-updated', {
      photoId: props.photo.id,
      metadata: {
        title: payload.title,
        title_en: payload.title_en,
        species_he: payload.ai.species_hebrew,
        species_en: payload.ai.species_en,
        species_la: payload.ai.species_latin,
        categoryKey: payload.category,
        is_featured: payload.is_featured,
        description: payload.ai.description,
        description_en: payload.ai.description_en,
        humorous_description: payload.ai.humorous_description,
        humorous_description_en: payload.ai.humorous_description_en,
        tags: payload.ai.tags
      }
    });
    isEditingMeta.value = false;
    replaceSuccess.value = props.currentLang === 'en' ? 'Details updated!' : 'הפרטים עודכנו בהצלחה!';
    setTimeout(() => { replaceSuccess.value = ''; }, 4000);
  } catch (err) {
    console.error('Failed to save metadata:', err);
    replaceError.value = `שגיאה בשמירת הפרטים: ${err.message}`;
  } finally {
    isSavingMeta.value = false;
  }
};

watch(() => props.photo?.id, () => {
  isEditingMeta.value = false;
});

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', handleKeyDown);
  }
  checkAndPreloadCurrent();
  unsubAuth = subscribeToAuth((user) => {
    currentUser.value = user;
  });
});

onUnmounted(() => {
  if (slowTimer) clearTimeout(slowTimer);
  window.removeEventListener('keydown', handleKeyDown);
  if (unsubAuth) unsubAuth();
});
</script>

<template>
  <Transition
    enter-active-class="transition duration-300 ease-out"
    enter-from-class="opacity-0"
    enter-to-class="opacity-100"
    leave-active-class="transition duration-200 ease-in"
    leave-from-class="opacity-100"
    leave-to-class="opacity-0"
  >
    <div
      v-if="photo"
      class="fixed inset-0 z-50 flex flex-col bg-slate-950/95 backdrop-blur-xl select-none"
      @touchstart="handleTouchStart"
      @touchend="handleTouchEnd"
    >
      <!-- Top Action Bar -->
      <header class="shrink-0 flex items-center justify-between px-4 sm:px-6 py-3.5 z-20 border-b border-slate-800/80 bg-slate-950/60 backdrop-blur-md">
        <!-- Title & Counter -->
        <div class="flex items-center gap-3">
          <span class="text-xs px-2.5 py-1 rounded-full bg-slate-800/80 text-sky-400 font-mono">
            {{ currentIndex + 1 }} / {{ photosList.length }}
          </span>
          <h2 class="text-sm sm:text-base font-semibold text-slate-100 truncate max-w-[200px] sm:max-w-md">
            {{ currentLang === 'en' ? (photo.title_en || photo.title) : photo.title }}
          </h2>
        </div>

        <!-- Controls -->
        <div class="flex items-center gap-2">
          <!-- Toggle Zoom Button -->
          <button
            @click="toggleZoom"
            :class="[
              'flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition cursor-pointer',
              zoomScale > 1
                ? 'bg-sky-500/20 text-sky-300 border-sky-500/50 ring-1 ring-sky-500/30'
                : 'border-slate-800 bg-slate-900/90 text-slate-300 hover:text-white hover:border-slate-700'
            ]"
            :title="currentLang === 'en'
              ? (zoomScale > 1 ? 'Reset zoom' : 'Zoom into photo')
              : (zoomScale > 1 ? 'אפס זום' : 'הגדל תמונה (זום)')"
          >
            <ZoomOut v-if="zoomScale > 1" class="w-3.5 h-3.5 text-sky-400" />
            <ZoomIn v-else class="w-3.5 h-3.5" />
            <span class="hidden sm:inline">
              {{ currentLang === 'en' ? (zoomScale > 1 ? 'Reset Zoom' : 'Zoom') : (zoomScale > 1 ? 'אפס זום' : 'זום') }}
            </span>
          </button>

          <!-- Share Direct Link Button -->
          <button
            @click="handleShare"
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border border-slate-800 bg-slate-900/90 text-slate-300 hover:text-white hover:border-slate-700 transition cursor-pointer"
            :title="currentLang === 'en' ? 'Share direct link to photo' : 'שתף קישור ישיר לתמונה'"
          >
            <Check v-if="shareCopied" class="w-3.5 h-3.5 text-emerald-400" />
            <Share2 v-else class="w-3.5 h-3.5" />
            <span class="text-xs">
              {{ currentLang === 'en' ? (shareCopied ? 'Copied!' : 'Share') : (shareCopied ? 'הועתק!' : 'שתף') }}
            </span>
          </button>

          <!-- Toggle Metadata Drawer Button -->
          <button
            @click="showDrawer = !showDrawer"
            :class="[
              'flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition cursor-pointer',
              showDrawer
                ? 'bg-sky-500/10 text-sky-400 border-sky-500/40'
                : 'bg-slate-900 text-slate-400 hover:text-slate-200 border-slate-800'
            ]"
            :title="currentLang === 'en' ? 'Show / hide photo info and EXIF' : 'הצג / הסתר פרטי EXIF ומידע'"
          >
            <Info class="w-3.5 h-3.5" />
            <span class="hidden sm:inline">
              {{ currentLang === 'en'
                ? (showDrawer ? 'Hide Info' : 'Photo Info')
                : (showDrawer ? 'הסתר מידע' : 'פרטי תמונה') }}
            </span>
          </button>

          <!-- Close Lightbox -->
          <button
            @click="handleClose"
            class="p-2 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/80 transition cursor-pointer"
            :aria-label="currentLang === 'en' ? 'Close viewer' : 'סגור תצוגה מוגדלת'"
          >
            <X class="w-5 h-5" />
          </button>
        </div>
      </header>

      <!-- Main Content Area: Image + Floating Navigation + Metadata Drawer -->
      <div class="relative flex-1 min-h-0 min-w-0 flex flex-col lg:flex-row overflow-hidden">
        
        <!-- Large Image Stage -->
        <div class="relative flex-1 min-h-0 min-w-0 w-full h-full flex items-center justify-center p-2 sm:p-4 lg:p-6 overflow-hidden touch-none select-none">
          
          <!-- Floating Zoom Reset Bar when zoomed in -->
          <div
            v-if="zoomScale > 1"
            class="absolute top-4 left-1/2 -translate-x-1/2 z-30 px-4 py-1.5 rounded-full bg-slate-950/85 text-white border border-white/20 shadow-2xl backdrop-blur-md flex items-center gap-3 text-xs pointer-events-auto"
          >
            <span class="text-sky-400 font-bold font-mono">{{ zoomScale.toFixed(1) }}x</span>
            <span class="text-slate-300 text-[11px] hidden sm:inline">
              {{ currentLang === 'en' ? 'Drag to pan • Double-click to reset' : 'גרור להזזה • הקש פעמיים לאיפוס' }}
            </span>
            <button
              type="button"
              @click.stop="resetZoom"
              class="px-2.5 py-0.5 rounded-full bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold transition cursor-pointer"
            >
              {{ currentLang === 'en' ? 'Reset' : 'אפס גודל' }}
            </button>
          </div>

          <!-- Previous Arrow (Left in LTR, Right in RTL) -->
          <button
            v-if="hasPrev && zoomScale <= 1.05"
            @click.stop="goPrev"
            class="hidden md:flex absolute top-1/2 -translate-y-1/2 z-20 p-3 rounded-full bg-slate-900/70 hover:bg-slate-800 text-slate-300 hover:text-white border border-white/10 shadow-xl backdrop-blur-md transition-transform hover:scale-110 active:scale-95 cursor-pointer items-center justify-center"
            :class="currentLang === 'en' ? 'left-3 sm:left-6' : 'right-3 sm:right-6'"
            :aria-label="currentLang === 'en' ? 'Previous photo' : 'התמונה הקודמת'"
          >
            <ChevronLeft v-if="currentLang === 'en'" class="w-6 h-6" />
            <ChevronRight v-else class="w-6 h-6" />
          </button>

          <!-- Next Arrow (Right in LTR, Left in RTL) -->
          <button
            v-if="hasNext && zoomScale <= 1.05"
            @click.stop="goNext"
            class="hidden md:flex absolute top-1/2 -translate-y-1/2 z-20 p-3 rounded-full bg-slate-900/70 hover:bg-slate-800 text-slate-300 hover:text-white border border-white/10 shadow-xl backdrop-blur-md transition-transform hover:scale-110 active:scale-95 cursor-pointer items-center justify-center"
            :class="currentLang === 'en' ? 'right-3 sm:right-6' : 'left-3 sm:left-6'"
            :aria-label="currentLang === 'en' ? 'Next photo' : 'התמונה הבאה'"
          >
            <ChevronRight v-if="currentLang === 'en'" class="w-6 h-6" />
            <ChevronLeft v-else class="w-6 h-6" />
          </button>

          <!-- Image Container with Progressive Fade-in & Full Vertical/Horizontal Fit -->
          <div
            class="relative flex items-center justify-center w-full h-full max-w-full max-h-full min-h-0 min-w-0 overflow-hidden select-none"
            @mousedown="handleMouseDown"
            @mousemove="handleMouseMove"
            @mouseup="handleMouseUp"
            @touchstart="handleImageTouchStart"
            @touchmove="handleImageTouchMove"
            @touchend="handleImageTouchEnd"
            @dblclick="toggleZoom"
          >
            <!-- Zoom transform wrapper: full container fit to strictly bound vertical & horizontal images -->
            <div
              class="relative w-full h-full min-h-0 min-w-0 flex items-center justify-center"
              :style="{
                transform: `scale(${zoomScale}) translate(${panX / zoomScale}px, ${panY / zoomScale}px)`,
                transition: isDragging ? 'none' : 'transform 200ms cubic-bezier(0.2, 0, 0, 1)',
                cursor: zoomScale > 1 ? (isDragging ? 'grabbing' : 'grab') : 'zoom-in'
              }"
            >
              <!-- Low-res thumbnail placeholder while display image loads (instant LQIP) -->
              <img
                :src="photo.thumbnail"
                :alt="currentLang === 'en' ? (photo.title_en || photo.title) : photo.title"
                class="absolute inset-0 m-auto max-w-full max-h-full w-auto h-auto object-contain rounded-lg sm:rounded-xl shadow-2xl transition-all duration-300 filter select-none pointer-events-none"
                :class="isHighResLoaded ? 'opacity-0 blur-0' : 'opacity-100 blur-sm'"
                style="max-height: 100%; max-width: 100%; object-fit: contain;"
                loading="eager"
                decoding="sync"
                draggable="false"
              />

              <!-- High-Res Display Image: strictly clamped to 100% stage height & width -->
              <img
                :src="photo.display"
                :alt="currentLang === 'en' ? (photo.title_en || photo.title) : photo.title"
                @load="handleHighResLoad"
                class="absolute inset-0 m-auto max-w-full max-h-full w-auto h-auto object-contain rounded-lg sm:rounded-xl shadow-2xl transition-opacity duration-300 select-none pointer-events-none"
                :class="isHighResLoaded ? 'opacity-100' : 'opacity-0'"
                style="max-height: 100%; max-width: 100%; object-fit: contain;"
                loading="eager"
                decoding="async"
                draggable="false"
              />
            </div>

            <!-- Subtle loading badge if high-res takes more than 200ms -->
            <Transition
              enter-active-class="transition duration-200 ease-out"
              enter-from-class="opacity-0 translate-y-2"
              enter-to-class="opacity-100 translate-y-0"
              leave-active-class="transition duration-150 ease-in"
              leave-from-class="opacity-100 translate-y-0"
              leave-to-class="opacity-0 translate-y-2"
            >
              <div
                v-if="!isHighResLoaded && isSlowLoading"
                class="absolute bottom-4 z-20 px-4 py-1.5 rounded-full bg-slate-950/80 backdrop-blur-md border border-white/10 shadow-xl flex items-center gap-2 pointer-events-none"
              >
                <span class="w-2 h-2 rounded-full bg-sky-400 animate-pulse"></span>
                <span class="text-xs text-slate-300 font-medium">
                  {{ currentLang === 'en' ? 'Loading full resolution...' : 'טוען באיכות מלאה...' }}
                </span>
              </div>
            </Transition>
          </div>
        </div>

        <!-- Metadata Drawer (Side on Desktop, Bottom sheet on Mobile) -->
        <Transition
          enter-active-class="transition duration-300 ease-out"
          enter-from-class="translate-x-full lg:translate-x-full lg:translate-y-0 translate-y-full"
          enter-to-class="translate-x-0 translate-y-0"
          leave-active-class="transition duration-200 ease-in"
          leave-from-class="translate-x-0 translate-y-0"
          leave-to-class="translate-x-full lg:translate-x-full lg:translate-y-0 translate-y-full"
        >
          <aside
            v-if="showDrawer"
            class="w-full lg:w-96 shrink-0 max-h-[32vh] lg:max-h-full overflow-y-auto bg-slate-900/90 border-t lg:border-t-0 backdrop-blur-2xl p-4 sm:p-6 space-y-5 z-30 shadow-2xl"
            :class="currentLang === 'en' ? 'text-left lg:border-l border-slate-800/90' : 'text-right lg:border-r border-slate-800/90'"
            :dir="currentLang === 'en' ? 'ltr' : 'rtl'"
          >
            <!-- Title and taxonomy -->
            <div>
              <div class="flex items-center gap-2 flex-wrap mb-2">
                <span class="inline-block px-2.5 py-1 text-xs font-medium text-sky-400 bg-sky-950/60 border border-sky-800/50 rounded-full">
                  {{ currentLang === 'en' ? (photo.categoryEn || photo.category) : (photo.categoryHe || photo.category) }}
                </span>
                <span
                  v-if="photo.is_shortlisted"
                  class="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold text-amber-200 bg-amber-950/80 border border-amber-400/60 rounded-full"
                  :title="currentLang === 'en' ? 'Shortlisted for Exhibition (+1)' : 'מועמדת מובילה לתערוכה (+1)'"
                >
                  <span>🏆</span>
                  <span>{{ currentLang === 'en' ? 'Exhibition Shortlist (+1)' : 'מועמדת מובילה לתערוכה (+1)' }}</span>
                </span>
                <span
                  v-else-if="photo.is_exhibition_candidate"
                  class="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold text-sky-200 bg-sky-950/80 border border-sky-400/60 rounded-full"
                  :title="currentLang === 'en' ? 'Exhibition Candidate' : 'מועמדת לתערוכה'"
                >
                  <span>🏛️</span>
                  <span>{{ currentLang === 'en' ? 'Exhibition Candidate' : 'מועמדת לתערוכה' }}</span>
                </span>
                <span
                  v-if="photo.is_featured"
                  class="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold text-amber-300 bg-amber-950/80 border border-amber-500/50 rounded-full"
                >
                  <span>⭐</span>
                  <span>{{ currentLang === 'en' ? 'Featured' : 'נבחרת' }}</span>
                </span>
              </div>
              <h3 class="text-xl font-bold text-white tracking-tight leading-snug">
                {{ currentLang === 'en' ? (photo.title_en || photo.title) : photo.title }}
              </h3>
              <p class="text-sm text-sky-300 font-medium mt-1">
                {{ currentLang === 'en' ? (photo.species_en || photo.species_la || photo.species_he) : photo.species_he }}
                <span v-if="photo.species_la && currentLang !== 'en'" class="text-slate-400 font-normal italic block text-xs">
                  ({{ photo.species_la }})
                </span>
                <span v-else-if="photo.species_la && currentLang === 'en' && photo.species_en" class="text-slate-400 font-normal italic block text-xs">
                  ({{ photo.species_la }})
                </span>
              </p>
            </div>

            <!-- Description -->
            <p
              v-if="currentLang === 'en' ? (photo.description_en || photo.description) : photo.description"
              class="text-xs sm:text-sm text-slate-300 leading-relaxed bg-slate-950/40 p-3.5 rounded-xl border border-white/5"
            >
              {{ currentLang === 'en' ? (photo.description_en || photo.description) : photo.description }}
            </p>

            <!-- Humorous Description (always shown if present, icon followed immediately by text) -->
            <div
              v-if="currentLang === 'en' ? (photo.humorous_description_en || photo.humorous_description) : photo.humorous_description"
              class="text-xs sm:text-sm text-amber-100/95 leading-relaxed bg-amber-950/30 p-3.5 rounded-xl border border-amber-500/30 shadow-sm"
            >
              <p class="leading-relaxed">
                <span class="text-base select-none align-baseline" :class="currentLang === 'en' ? 'mr-1.5' : 'ml-1.5'">🎭</span>
                <span class="italic font-medium align-baseline">"{{ currentLang === 'en' ? (photo.humorous_description_en || photo.humorous_description) : photo.humorous_description }}"</span>
              </p>
            </div>

            <!-- EXIF & Gear Specs Grid -->
            <div class="space-y-3">
              <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Camera class="w-3.5 h-3.5 text-sky-400" />
                <span>{{ currentLang === 'en' ? 'Exposure & Gear (EXIF)' : 'נתוני חשיפה וציוד (EXIF)' }}</span>
              </h4>

              <div class="grid grid-cols-2 gap-2 text-xs">
                <!-- Camera Model -->
                <div class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80 col-span-2">
                  <span class="text-slate-500 block text-[10px]">{{ currentLang === 'en' ? 'Camera Body' : 'גוף מצלמה' }}</span>
                  <span class="text-slate-200 font-medium truncate block">{{ photo.exif.camera }}</span>
                </div>

                <!-- Lens -->
                <div class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80 col-span-2">
                  <span class="text-slate-500 block text-[10px]">{{ currentLang === 'en' ? 'Lens' : 'עדשה' }}</span>
                  <span class="text-slate-200 font-medium truncate block">{{ photo.exif.lens }}</span>
                </div>

                <!-- Focal Length -->
                <div class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80">
                  <span class="text-slate-500 block text-[10px]">{{ currentLang === 'en' ? 'Focal Length' : 'אורך מוקד' }}</span>
                  <span class="text-slate-200 font-mono">{{ photo.exif.focalLength }}</span>
                </div>

                <!-- Aperture -->
                <div class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80">
                  <span class="text-slate-500 block text-[10px]">{{ currentLang === 'en' ? 'Aperture' : 'צמצם' }}</span>
                  <span class="text-slate-200 font-mono">{{ photo.exif.aperture }}</span>
                </div>

                <!-- Shutter Speed -->
                <div class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80">
                  <span class="text-slate-500 block text-[10px]">{{ currentLang === 'en' ? 'Shutter Speed' : 'מהירות תריס' }}</span>
                  <span class="text-slate-200 font-mono">{{ photo.exif.shutterSpeed }}</span>
                </div>

                <!-- ISO -->
                <div class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80">
                  <span class="text-slate-500 block text-[10px]">{{ currentLang === 'en' ? 'ISO Sensitivity' : 'רגישות ISO' }}</span>
                  <span class="text-slate-200 font-mono">{{ photo.exif.iso }}</span>
                </div>

                <!-- Location -->
                <div v-if="photo.exif.location" class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80 col-span-2 flex items-center gap-2">
                  <MapPin class="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span class="text-slate-300 text-xs truncate">{{ photo.exif.location }}</span>
                </div>

                <!-- Date -->
                <div v-if="photo.exif.date" class="bg-slate-950/50 p-2.5 rounded-lg border border-slate-800/80 col-span-2 flex items-center gap-2">
                  <Calendar class="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  <span class="text-slate-400 text-xs font-mono">{{ formatDate(photo.exif.date) }}</span>
                </div>
              </div>
            </div>

            <!-- Tags / Behaviors -->
            <div class="space-y-2">
              <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Tag class="w-3.5 h-3.5 text-sky-400" />
                <span>{{ currentLang === 'en' ? 'Tags & Behaviors' : 'תגיות והתנהגויות' }}</span>
              </h4>
              <div class="flex flex-wrap gap-1.5">
                <button
                  v-for="t in (currentLang === 'en' && photo.tags_en && photo.tags_en.length ? photo.tags_en : photo.tags)"
                  :key="t"
                  @click="handleTagClick(t)"
                  class="px-2.5 py-1 text-xs rounded-lg bg-slate-800/90 text-slate-300 hover:bg-sky-500 hover:text-white transition duration-150 border border-slate-700/60 cursor-pointer"
                  :title="currentLang === 'en' ? ('Filter gallery by #' + t) : ('סנן גלריה לפי ' + t)"
                >
                  #{{ t }}
                </button>
              </div>
            </div>

            <!-- Social Interactions: Likes, Comments, Add to Curation -->
            <PhotoInteractions :photo="photo" :current-lang="currentLang" />

            <!-- Owner Management Actions (Replace image / Delete photo) -->
            <div v-if="isOwner" class="p-3.5 bg-amber-950/20 border border-amber-500/30 rounded-2xl space-y-3">
              <div class="flex items-center justify-between text-xs font-bold text-amber-300">
                <span class="flex items-center gap-1.5">
                  <span>👑</span>
                  <span>{{ currentLang === 'en' ? 'Owner Photo Studio' : 'ניהול תמונה (בעלים)' }}</span>
                </span>
                <span class="text-[10px] bg-amber-500/20 text-amber-300 px-2 py-0.5 rounded-full font-mono">{{ photo.id }}</span>
              </div>

              <!-- Notifications -->
              <div v-if="replaceStatus" class="p-2.5 rounded-lg bg-sky-950/70 border border-sky-600/40 text-sky-200 text-xs flex items-center gap-2">
                <span class="w-3 h-3 rounded-full border-2 border-sky-400 border-t-transparent animate-spin shrink-0"></span>
                <span>{{ replaceStatus }}</span>
              </div>
              <div v-if="replaceSuccess" class="p-2.5 rounded-lg bg-emerald-950/70 border border-emerald-600/40 text-emerald-200 text-xs">
                ✓ {{ replaceSuccess }}
              </div>
              <div v-if="replaceError" class="p-2.5 rounded-lg bg-rose-950/70 border border-rose-600/40 text-rose-200 text-xs">
                ⚠️ {{ replaceError }}
              </div>

              <!-- Hidden file input for replacement -->
              <input
                ref="replaceFileInput"
                type="file"
                accept="image/*"
                class="hidden"
                @change="handleReplaceFileChange"
              />

              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                <!-- Edit Metadata Button -->
                <button
                  type="button"
                  @click="isEditingMeta ? (isEditingMeta = false) : openEditMeta()"
                  :disabled="isReplacing"
                  class="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 hover:text-white font-medium text-xs transition cursor-pointer disabled:opacity-50"
                >
                  <span>✏️</span>
                  <span>{{ currentLang === 'en' ? 'Edit Details' : 'ערוך פרטים' }}</span>
                </button>

                <!-- Replace Image Button -->
                <button
                  type="button"
                  @click="triggerReplaceFileInput"
                  :disabled="isReplacing"
                  class="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 hover:text-white font-medium text-xs transition cursor-pointer disabled:opacity-50"
                  :title="currentLang === 'en' ? 'Upload a newly edited file to replace this photo while keeping all likes & comments' : 'העלה גרסה חדשה לתמונה זו תוך שמירת כל הלייקים, התגובות והפרטים'"
                >
                  <span>🔄</span>
                  <span>{{ currentLang === 'en' ? 'Replace Image' : 'החלף תמונה' }}</span>
                </button>

                <!-- Delete Photo Button -->
                <button
                  type="button"
                  @click="showDeleteConfirm = true"
                  :disabled="isReplacing"
                  class="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-rose-950/40 hover:bg-rose-900/60 border border-rose-600/40 text-rose-300 hover:text-rose-100 font-medium text-xs transition cursor-pointer disabled:opacity-50"
                  :title="currentLang === 'en' ? 'Delete this photo from the website' : 'מחק תמונה זו מהאתר'"
                >
                  <span>🗑️</span>
                  <span>{{ currentLang === 'en' ? 'Delete Photo' : 'מחק תמונה' }}</span>
                </button>
              </div>

              <!-- Inline Edit Photo Metadata Form -->
              <div v-if="isEditingMeta" class="pt-3 border-t border-amber-500/20 space-y-2.5 text-xs">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-bold text-sky-300">עריכת פרטי תמונה</span>
                  <button
                    type="button"
                    @click="handleRunAiMeta"
                    :disabled="isRunningAiMeta || isSavingMeta"
                    class="px-2.5 py-1 rounded-lg bg-indigo-600/40 hover:bg-indigo-600/60 border border-indigo-400/40 text-indigo-200 text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition"
                  >
                    <span v-if="isRunningAiMeta" class="w-3 h-3 rounded-full border-2 border-white border-t-transparent animate-spin"></span>
                    <span v-else>🤖</span>
                    <span>{{ isRunningAiMeta ? 'מנתח...' : 'נתח מחדש עם AI' }}</span>
                  </button>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input v-model="editForm.title" type="text" placeholder="כותרת (עברית)" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400" />
                  <input v-model="editForm.title_en" type="text" placeholder="Title (English)" dir="ltr" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400" />
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input v-model="editForm.species_he" type="text" placeholder="מין (עברית)" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400" />
                  <input v-model="editForm.species_en" type="text" placeholder="Species (EN)" dir="ltr" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400" />
                  <input v-model="editForm.species_la" type="text" placeholder="Latin name" dir="ltr" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400" />
                </div>

                <div class="flex items-center gap-3">
                  <select v-model="editForm.category" class="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400">
                    <option value="wildlife">חיות בר (Wildlife)</option>
                    <option value="landscape">נוף (Landscape)</option>
                    <option value="macro">מאקרו (Macro)</option>
                    <option value="astrophotography">אסטרונומיה (Astro)</option>
                  </select>
                  <label class="flex items-center gap-1.5 text-xs text-amber-300 cursor-pointer select-none">
                    <input v-model="editForm.is_featured" type="checkbox" class="rounded accent-amber-400" />
                    <span>נבחרת ⭐</span>
                  </label>
                </div>

                <textarea v-model="editForm.description" rows="2" placeholder="תיאור בעברית..." class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400"></textarea>
                <textarea v-model="editForm.description_en" rows="2" dir="ltr" placeholder="Description in English..." class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-sky-400"></textarea>

                <input v-model="editForm.humorous_description" type="text" placeholder="כיתוב הומוריסטי (עברית)" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-amber-100 focus:outline-none focus:border-sky-400" />
                <input v-model="editForm.humorous_description_en" type="text" dir="ltr" placeholder="Humorous caption (English)" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-amber-100 focus:outline-none focus:border-sky-400" />

                <input v-model="editForm.tags" type="text" placeholder="תגיות (מופרדות בפסיק)" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-400" />

                <div class="flex items-center justify-end gap-2 pt-1">
                  <button type="button" @click="isEditingMeta = false" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs cursor-pointer">ביטול</button>
                  <button type="button" @click="handleSaveMeta" :disabled="isSavingMeta" class="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-xs cursor-pointer flex items-center gap-1.5">
                    <span v-if="isSavingMeta" class="w-3 h-3 rounded-full border-2 border-white border-t-transparent animate-spin"></span>
                    <span>{{ isSavingMeta ? 'שומר...' : 'שמור שינויים' }}</span>
                  </button>
                </div>
              </div>

              <!-- Version History (Owner Only) -->
              <div v-if="photo.versions && photo.versions.length > 1" class="pt-2 border-t border-amber-500/20 space-y-1.5">
                <span class="text-[11px] font-bold text-amber-200 block flex items-center gap-1.5">
                  <span>📜</span>
                  <span>{{ currentLang === 'en' ? `Version History (${photo.versions.length})` : `היסטוריית גרסאות (${photo.versions.length})` }}</span>
                </span>
                <div class="space-y-1 max-h-36 overflow-y-auto">
                  <div
                    v-for="v in photo.versions"
                    :key="v.version_id"
                    class="flex items-center justify-between p-1.5 rounded-lg border text-xs"
                    :class="(photo.active_version_id === v.version_id || (!photo.active_version_id && v.version_id === 'v_original')) ? 'bg-amber-500/20 border-amber-500/50 text-amber-200' : 'bg-slate-900 border-slate-800 text-slate-300'"
                  >
                    <div class="flex items-center gap-2 truncate">
                      <img :src="v.thumb_url || v.display_url" class="w-7 h-7 object-cover rounded shrink-0 border border-slate-700" />
                      <div class="truncate text-[11px]">
                        <span class="font-medium block truncate">{{ v.label || v.filename || 'גרסה' }}</span>
                        <span class="text-[9px] text-slate-400 block">{{ v.created_at }}</span>
                      </div>
                    </div>

                    <span v-if="photo.active_version_id === v.version_id || (!photo.active_version_id && v.version_id === 'v_original')" class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-bold shrink-0">
                      {{ currentLang === 'en' ? 'Active ✓' : 'מוצגת באתר ✓' }}
                    </span>
                    <button
                      v-else
                      type="button"
                      @click="handleSwitchVersion(v.version_id)"
                      :disabled="isSwitchingVersion"
                      class="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-sky-300 transition cursor-pointer shrink-0"
                    >
                      {{ currentLang === 'en' ? 'Show this' : 'הצג גרסה זו' }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </aside>
        </Transition>
      </div>

      <!-- Delete Confirmation Dialog -->
      <div
        v-if="showDeleteConfirm"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4"
        @click.self="showDeleteConfirm = false"
      >
        <div class="bg-slate-900 border border-slate-700/80 rounded-2xl max-w-sm w-full p-5 space-y-4 shadow-2xl text-right" :dir="currentLang === 'en' ? 'ltr' : 'rtl'">
          <div class="flex items-center gap-3">
            <span class="w-10 h-10 rounded-full bg-rose-950/80 border border-rose-600/40 flex items-center justify-center text-rose-400 text-lg shrink-0">⚠️</span>
            <div>
              <h4 class="text-sm font-bold text-white">
                {{ currentLang === 'en' ? 'Permanently Delete Photo?' : 'מחיקת תמונה לצמיתות' }}
              </h4>
              <p class="text-xs text-slate-400">
                {{ currentLang === 'en' ? 'This action cannot be undone.' : 'פעולה זו אינה ניתנת לביטול.' }}
              </p>
            </div>
          </div>

          <p class="text-xs text-slate-300 leading-relaxed bg-slate-950 p-3 rounded-xl border border-slate-800">
            {{ currentLang === 'en' 
              ? `Are you sure you want to remove "${photo.title_en || photo.title}" from the gallery?` 
              : `האם אתה בטוח שברצונך להסיר את התמונה "${photo.title}" מהאתר?` }}
          </p>

          <div v-if="deleteError" class="text-xs text-rose-300 bg-rose-950/60 p-2 rounded border border-rose-700">
            {{ deleteError }}
          </div>

          <div class="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              @click="showDeleteConfirm = false"
              :disabled="isDeleting"
              class="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition cursor-pointer"
            >
              {{ currentLang === 'en' ? 'Cancel' : 'ביטול' }}
            </button>
            <button
              type="button"
              @click="confirmDeletePhoto"
              :disabled="isDeleting"
              class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition flex items-center gap-2 cursor-pointer shadow-lg shadow-rose-900/40 disabled:opacity-50"
            >
              <span v-if="isDeleting" class="w-3.5 h-3.5 rounded-full border-2 border-white border-t-transparent animate-spin"></span>
              <span>{{ currentLang === 'en' ? 'Yes, Delete Photo' : 'כן, מחק תמונה' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>
