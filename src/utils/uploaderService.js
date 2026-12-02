// uploaderService.js - Client-Side Owner Photo Processing & Cloudflare R2 Upload Pipeline
import exifr from 'exifr';
import { auth, db, isUserOwner } from './firebase.js';
import { collection, addDoc, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, onSnapshot, query, orderBy, serverTimestamp } from 'firebase/firestore';
import speciesRegistry from '../data/species_registry.json';
import { logEvent, LOG_LEVELS } from './loggerService.js';

export const R2_CONFIG = {
  workerUrl: 'https://gallery-uploader.roigreenberg.workers.dev',
  publicUrl: 'https://pub-d8a9140bbd28466cb778bf724fb793b0.r2.dev'
};

/**
 * Extract EXIF metadata from raw File
 */
export const extractExifFromFile = async (file) => {
  try {
    const rawExif = await exifr.parse(file, { tiff: true, xmp: true, exif: true });

    if (!rawExif) {
      await logEvent(LOG_LEVELS.WARN, 'exif', `No EXIF metadata found in file: ${file.name}`);
      return {
        camera: 'לא ידוע',
        camera_model: '',
        lens: 'לא צוין',
        lens_model: '',
        focalLength: '',
        focal_length: '',
        aperture: '',
        shutterSpeed: '',
        shutter_speed: '',
        iso: '',
        date: new Date().toLocaleDateString('he-IL'),
        date_time_original: ''
      };
    }

    // Format shutter speed (e.g., 1/1600s or 0.5s)
    let shutterStr = '';
    const expTime = rawExif.ExposureTime || (rawExif.ShutterSpeedValue ? 1 / Math.pow(2, rawExif.ShutterSpeedValue) : null);
    if (expTime) {
      if (expTime < 1) {
        shutterStr = `1/${Math.round(1 / expTime)}s`;
      } else {
        shutterStr = `${expTime}s`;
      }
    }

    const rawAperture = rawExif.FNumber || (rawExif.ApertureValue ? Math.pow(2, rawExif.ApertureValue / 2) : null);
    const apertureStr = rawAperture ? `f/${Number(rawAperture).toFixed(1).replace(/\.0$/, '')}` : '';
    const focalStr = rawExif.FocalLength ? `${Math.round(rawExif.FocalLength)}mm` : '';
    
    const make = (rawExif.Make || '').trim();
    let model = (rawExif.Model || '').trim();
    let cameraStr = model;
    if (make && !model.toLowerCase().includes(make.toLowerCase())) {
      cameraStr = `${make} ${model}`.trim();
    }
    if (!cameraStr) cameraStr = make || 'לא ידוע';

    const lensStr = rawExif.LensModel || rawExif.Lens || rawExif.LensType || 'לא צוין';
    const isoStr = rawExif.ISO ? String(rawExif.ISO) : '';

    let dateStr = '';
    let rawDateStr = '';
    if (rawExif.DateTimeOriginal || rawExif.CreateDate) {
      const d = new Date(rawExif.DateTimeOriginal || rawExif.CreateDate);
      if (!isNaN(d.getTime())) {
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        const hh = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');
        dateStr = `${dd}/${mm}/${yyyy} ${hh}:${min}:${ss}`;
        rawDateStr = `${yyyy}:${mm}:${dd} ${hh}:${min}:${ss}`;
      }
    }

    await logEvent(LOG_LEVELS.INFO, 'exif', `EXIF parsed successfully from ${file.name}`, {
      camera: cameraStr,
      lens: lensStr,
      aperture: apertureStr,
      shutter: shutterStr,
      iso: isoStr
    });

    const embeddedFilename = String(
      rawExif.PreservedFileName ||
      rawExif.OriginalRawFileName ||
      rawExif.DocumentName ||
      ''
    ).trim();

    return {
      camera: cameraStr,
      camera_model: cameraStr,
      lens: lensStr,
      lens_model: lensStr,
      focalLength: focalStr,
      focal_length: focalStr,
      aperture: apertureStr,
      shutterSpeed: shutterStr,
      shutter_speed: shutterStr,
      iso: isoStr,
      date: dateStr || new Date().toLocaleDateString('he-IL'),
      date_time_original: rawDateStr,
      embedded_filename: embeddedFilename
    };
  } catch (err) {
    console.warn('EXIF extraction failed, using fallback:', err);
    return {
      camera: 'לא ידוע',
      camera_model: '',
      lens: 'לא צוין',
      lens_model: '',
      focalLength: '',
      focal_length: '',
      aperture: '',
      shutterSpeed: '',
      shutter_speed: '',
      iso: '',
      date: new Date().toLocaleDateString('he-IL'),
      date_time_original: '',
      embedded_filename: ''
    };
  }
};

/**
 * Resize and convert an Image to WebP Blob using HTML5 Canvas
 */
export const resizeImageToWebP = (file, maxDimension, quality = 0.85) => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;

      if (width > maxDimension || height > maxDimension) {
        if (width >= height) {
          height = Math.round((height * maxDimension) / width);
          width = maxDimension;
        } else {
          width = Math.round((width * maxDimension) / height);
          height = maxDimension;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;

      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, width, height);

      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error('Canvas WebP export failed'));
          return;
        }
        resolve({
          blob,
          width,
          height,
          aspectRatio: (width / height).toFixed(2)
        });
      }, 'image/webp', quality);
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to load image file'));
    };

    img.src = url;
  });
};

/**
 * Upload WebP Blob securely to Cloudflare R2 via authenticated Cloudflare Worker proxy
 */
export const uploadBlobToR2 = async (blob, objectKey) => {
  const cleanKey = objectKey.replace(/^\//, '');

  if (!auth?.currentUser) {
    throw new Error('יש להתחבר עם חשבון מנהל (Google) על מנת להעלות תמונות לגלריה');
  }

  try {
    const idToken = await auth.currentUser.getIdToken();

    const response = await fetch(`${R2_CONFIG.workerUrl}?key=${encodeURIComponent(cleanKey)}`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${idToken}`,
        'Content-Type': 'image/webp'
      },
      body: blob
    });

    if (!response.ok) {
      let errMsg = `Upload failed with status ${response.status}`;
      try {
        const errorData = await response.json();
        if (errorData.error) errMsg = errorData.error;
      } catch (e) {}
      throw new Error(errMsg);
    }

    const data = await response.json();
    const publicUrl = data.url || `${R2_CONFIG.publicUrl}/${cleanKey}`;
    await logEvent(LOG_LEVELS.SUCCESS, 'r2', `Uploaded to R2 via Worker: ${cleanKey}`, { publicUrl });
    return publicUrl;
  } catch (err) {
    console.error(`Worker upload error for ${cleanKey}:`, err);
    await logEvent(LOG_LEVELS.ERROR, 'r2', `Worker upload failed for ${cleanKey}`, { error: err.message });
    throw err;
  }
};

const buildSpeciesHintText = (speciesHint) => {
  if (!speciesHint) return '';
  const parts = [speciesHint.species_he, speciesHint.species_en, speciesHint.species_la].filter(Boolean);
  if (parts.length === 0) return '';
  return `\n\nחשוב מאוד — תיקון/זיהוי ודאי מהצלם: המין המצולם בתמונה הוא "${parts.join(' / ')}". חובה להשתמש בזיהוי המין הזה בכל השדות — כולל תרגום ועדכון מדויק של species_hebrew, species_en, species_latin, הכותרות, התיאור, הכיתוב ההומוריסטי והתגיות — ולא לנחש מין אחר!`;
};

/**
 * Direct Gemini API fallback for owner when Worker AI is unconfigured or fails
 */
const callGeminiDirectlyForPhoto = async (base64Data, exifData, apiKey, speciesHint = null) => {
  const prompt = `אתה בוט מומחה לצילום טבע, זואולוגיה ובוטניקה בישראל עבור גלריית הצילום של רועי גרינברג.
נתח את התצלום המצורף והחזר אך ורק אובייקט JSON תקין (ללא markdown וללא הערות) במבנה הבא:

{
  "title": "כותרת קולעת בעברית",
  "title_en": "Fitting Title in English",
  "species_hebrew": "שם המין בעברית (מדויק)",
  "species_latin": "Scientific Latin Name",
  "species_en": "Official English Name",
  "category": "wildlife",
  "description": "תיאור טבעי ומקצועי של הפריים, ההתנהגות והאור (2-3 משפטים בעברית)",
  "description_en": "Professional and evocative description of the scene in English (2-3 sentences)",
  "humorous_description": "משפט משעשע, שנון והומוריסטי בגוף ראשון או מנקודת מבט הומוריסטית של בעל החיים",
  "humorous_description_en": "Witty, humorous English caption capturing the exact same comedic spirit",
  "tags": ["תגית1", "תגית2", "תגית3"],
  "tags_en": ["tag1", "tag2", "tag3"]
}

נתוני צילום נוספים לחילוץ הקשר:
מצלמה: ${exifData?.camera || ''}, עדשה: ${exifData?.lens || ''}, תאריך: ${exifData?.date || ''}.${buildSpeciesHintText(speciesHint)}

כללי בדיקה עצמית מחייבים לפני החזרת התשובה (חובה לוודא התאמה מלאה!):
1. זהה את בעל החיים/צמח המדויק (שים לב להבדלים בין מינים נפוצים בישראל, למשל חרדון מצוי מול חרדון צב, מיני עופות דומים וכו').
2. בדוק ששם המין ב-"species_hebrew", "species_en" ו-"species_latin" מתארים בדיוק את אותו מין ביולוגי.
3. בדוק ש-"title", "title_en", "description", "description_en", "humorous_description", "humorous_description_en", והתגיות תואמים ב-100% לאותו מין בדיוק! אסור בשום אופן שיופיע מין אחד ב-"species_hebrew" ומין או חיה אחרת בכותרת או בתיאור.`;

  const payload = {
    contents: [{
      parts: [
        { text: prompt },
        {
          inlineData: {
            mimeType: 'image/webp',
            data: base64Data
          }
        }
      ]
    }],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.2
    }
  };

  const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.0-flash'];
  let lastErr = '';

  for (const model of models) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (res.ok) {
      const result = await res.json();
      const rawText = result.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const match = rawText.trim().match(/\{[\s\S]*\}/);
      return JSON.parse(match ? match[0] : rawText.trim());
    }
    lastErr = `${model} (${res.status}): ${await res.text()}`;
  }

  throw new Error(`Direct Gemini API error: ${lastErr}`);
};

/**
 * Analyze image and generate bilingual metadata using Gemini AI via secure Worker proxy
 * (with automatic fallback to owner's Firestore Gemini key if Worker fails)
 */
export const generatePhotoMetadataWithGemini = async (imageDisplayBlob, exifData, optionalKey = '', speciesHint = null) => {
  if (!auth?.currentUser) {
    throw new Error('יש להתחבר עם חשבון מנהל (Google) על מנת להשתמש ב-AI');
  }

  // Convert blob to base64
  const base64Data = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64 = reader.result.split(',')[1];
      resolve(base64);
    };
    reader.readAsDataURL(imageDisplayBlob);
  });

  const idToken = await auth.currentUser.getIdToken();

  await logEvent(LOG_LEVELS.INFO, 'ai', 'Sending photo to Cloudflare Worker for Gemini AI analysis...', {
    camera: exifData?.camera,
    lens: exifData?.lens,
    speciesHint: speciesHint?.species_he || speciesHint?.species_en || ''
  });

  const hintText = buildSpeciesHintText(speciesHint);
  const workerExifData = hintText
    ? { ...(exifData || {}), date: `${exifData?.date || ''}${hintText}` }
    : exifData;

  let parsed = null;
  let workerError = '';

  try {
    const response = await fetch(`${R2_CONFIG.workerUrl}/analyze`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${idToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        base64Data,
        exifData: workerExifData,
        speciesHint
      })
    });

    if (response.ok) {
      parsed = await response.json();
    } else {
      let errText = `Status ${response.status}`;
      try {
        const errJson = await response.json();
        if (errJson.error) errText = errJson.error;
      } catch (e) {
        errText = await response.text();
      }
      workerError = errText;
    }
  } catch (netErr) {
    workerError = netErr.message;
  }

  if (!parsed) {
    if (optionalKey && optionalKey.trim().length > 10) {
      await logEvent(LOG_LEVELS.WARN, 'ai', `Worker AI failed (${workerError}), falling back to owner Gemini key...`, { error: workerError });
      parsed = await callGeminiDirectlyForPhoto(base64Data, exifData, optionalKey.trim(), speciesHint);
    } else {
      await logEvent(LOG_LEVELS.ERROR, 'ai', `Worker AI analysis returned error: ${workerError}`, { error: workerError });
      throw new Error(`AI error: ${workerError}`);
    }
  }

  // Cross-reference species with species_registry.json if possible
  if (parsed.species_latin) {
    const latKey = parsed.species_latin.trim().toLowerCase();
    const reg = speciesRegistry.by_latin?.[latKey];
    if (reg) {
      if (reg.hebrew) parsed.species_hebrew = reg.hebrew;
      if (reg.english) parsed.species_en = reg.english;
      if (reg.latin) parsed.species_latin = reg.latin;
    }
  }

  await logEvent(LOG_LEVELS.SUCCESS, 'ai', `Gemini AI analysis complete: ${parsed.title || ''}`, {
    species: parsed.species_hebrew || '',
    category: parsed.category || ''
  });

  return parsed;
};

/**
 * Save new photo to Firestore (instantly visible on website)
 */
export const saveNewPhotoRecord = async (photoData, user) => {
  if (!db || !isUserOwner(user)) throw new Error('Only the owner can upload photos');

  const colRef = collection(db, 'custom_photos');
  const docRef = await addDoc(colRef, {
    ...photoData,
    uploaded_by: user.email,
    created_at: serverTimestamp()
  });

  await logEvent(LOG_LEVELS.SUCCESS, 'firestore', `Saved new photo to Firestore: ${photoData.title || docRef.id}`, {
    id: docRef.id,
    photo_id: photoData.id
  });

  return docRef.id;
};

/**
 * Extract photo signature from filename and EXIF date
 */
export const extractPhotoSignature = (filename, exifDateStr) => {
  const clean = (filename || '').replace(/\.[^/.]+$/, '').trim();

  // 1. Camera pattern: e.g. RG5_4584, RG7_1437, RG5-1234
  const camMatch = clean.match(/(RG\d*[-_]\d{4,5})/i);
  // 2. Phone pattern: e.g. 20261005_182529 or 20261005-182529
  const phoneMatch = clean.match(/(\d{8}[-_]\d{6})/);
  // 3. Generic camera code: e.g. DSC_1234, IMG_1234
  const genMatch = clean.match(/([A-Z]{2,4}[-_]\d{3,5})/i);

  let baseToken = '';
  if (camMatch) {
    baseToken = camMatch[1].replace('-', '_').toUpperCase();
  } else if (phoneMatch) {
    baseToken = phoneMatch[1].replace('-', '_');
  } else if (genMatch) {
    baseToken = genMatch[1].replace('-', '_').toUpperCase();
  } else {
    baseToken = clean.toLowerCase();
  }

  // Extract date (YYYYMMDD) and time (HHMM)
  let datePart = '';
  let timePart = '';
  if (exifDateStr && typeof exifDateStr === 'string') {
    const m = exifDateStr.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})\s*(\d{2})?[:\-]?(\d{2})?/);
    if (m) {
      datePart = `${m[1]}${m[2]}${m[3]}`;
      timePart = m[4] && m[5] ? `${m[4]}${m[5]}` : '';
    }
  }

  if (!datePart) {
    const dm = clean.match(/^(\d{8})/);
    if (dm) datePart = dm[1];
  }

  return { baseToken, datePart, timePart, clean };
};

/**
 * Check if an uploaded file matches an existing photo in the gallery
 */
export const findExistingPhotoMatch = (file, exifData, catalogPhotos) => {
  if (!catalogPhotos || !catalogPhotos.length) return null;

  const newSig = extractPhotoSignature(file.name, exifData?.date_time_original || exifData?.date);

  for (const p of catalogPhotos) {
    const pId = p.id || '';
    const pDate = p.exif?.date_time_original || p.exif?.date || '';
    const pSig = extractPhotoSignature(pId, pDate);

    // Exact ID match (case-insensitive)
    if (pId.toLowerCase() === newSig.clean.toLowerCase()) {
      return p;
    }

    // Camera/Phone base token match (e.g. both RG5_4584)
    if (newSig.baseToken && pSig.baseToken && newSig.baseToken === pSig.baseToken) {
      if (newSig.datePart && pSig.datePart) {
        if (newSig.datePart === pSig.datePart) {
          // If both have timePart (HHMM), check if within same hour or close
          if (newSig.timePart && pSig.timePart) {
            const diff = Math.abs(parseInt(newSig.timePart, 10) - parseInt(pSig.timePart, 10));
            if (diff <= 30 || newSig.timePart.slice(0, 2) === pSig.timePart.slice(0, 2)) {
              return p;
            }
          } else {
            return p;
          }
        }
      } else {
        return p;
      }
    }
  }

  return null;
};

/**
 * Replace the image file of an existing photo (preserving all metadata, likes, comments & ID, and archiving history)
 */
export const replacePhotoImage = async (photo, newFile, user) => {
  if (!db || !isUserOwner(user)) throw new Error('Only the site owner can replace photos');

  await logEvent(LOG_LEVELS.INFO, 'replace', `Starting photo image replacement for: ${photo.id}`);

  // 1. Generate new high-res & thumb WebP files
  const displayWebP = await resizeImageToWebP(newFile, 2048, 0.88);
  const thumbWebP = await resizeImageToWebP(newFile, 600, 0.82);

  // 2. Upload to Cloudflare R2 with cache-busting timestamp
  const versionTs = Date.now();
  const displayKey = `photos/display/${photo.id}_v${versionTs}.webp`;
  const thumbKey = `photos/thumbs/${photo.id}_v${versionTs}.webp`;

  const newDisplayUrl = await uploadBlobToR2(displayWebP.blob, displayKey);
  const newThumbUrl = await uploadBlobToR2(thumbWebP.blob, thumbKey);

  // 3. Extract new EXIF if available from the new file
  let newExif = null;
  try {
    newExif = await extractExifFromFile(newFile);
  } catch (e) {
    console.warn('Could not extract EXIF from replacement file:', e);
  }

  // 4. Build version history
  const existingVersions = Array.isArray(photo.versions) && photo.versions.length > 0 
    ? [...photo.versions] 
    : [
        {
          version_id: 'v_original',
          display_url: photo.display || photo.display_url || '',
          thumb_url: photo.thumbnail || photo.thumb_url || '',
          width: photo.width || 2048,
          height: photo.height || 1366,
          aspect_ratio: photo.aspectRatio || '3/2',
          created_at: 'מקורית',
          label: 'גרסה מקורית'
        }
      ];

  const newVersionId = `v_${versionTs}`;
  const newVersionObj = {
    version_id: newVersionId,
    display_url: newDisplayUrl,
    thumb_url: newThumbUrl,
    width: displayWebP.width,
    height: displayWebP.height,
    aspect_ratio: displayWebP.aspectRatio,
    created_at: new Date().toLocaleDateString('he-IL') + ' ' + new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }),
    filename: newFile.name,
    label: `גרסה ${existingVersions.length + 1}`
  };

  const updatedVersions = [...existingVersions, newVersionObj];

  const updatePayload = {
    display_url: newDisplayUrl,
    thumb_url: newThumbUrl,
    width: displayWebP.width,
    height: displayWebP.height,
    aspect_ratio: displayWebP.aspectRatio,
    versions: updatedVersions,
    active_version_id: newVersionId,
    updated_at: serverTimestamp()
  };

  if (newExif && newExif.camera && newExif.camera !== 'לא ידוע') {
    updatePayload.exif = newExif;
  }

  // 5. Update in Firestore
  if (photo.is_custom || photo.firestore_id) {
    const docId = photo.firestore_id || photo.id;
    await updateDoc(doc(db, 'custom_photos', docId), updatePayload);
  } else {
    // Static catalog photo override
    await setDoc(doc(db, 'photo_overrides', photo.id), updatePayload, { merge: true });
  }

  await logEvent(LOG_LEVELS.SUCCESS, 'replace', `Photo image replaced successfully: ${photo.id}`, {
    displayUrl: newDisplayUrl,
    versionId: newVersionId
  });

  return {
    displayUrl: newDisplayUrl,
    thumbUrl: newThumbUrl,
    width: displayWebP.width,
    height: displayWebP.height,
    aspectRatio: displayWebP.aspectRatio,
    versions: updatedVersions,
    activeVersionId: newVersionId,
    exif: newExif || photo.exif
  };
};

/**
 * Switch which version of a photo is displayed on the website
 */
export const switchPhotoVersion = async (photo, targetVersionId, user) => {
  if (!db || !isUserOwner(user)) throw new Error('Only the owner can switch photo versions');

  const targetVersion = (photo.versions || []).find(v => v.version_id === targetVersionId);
  if (!targetVersion) throw new Error('Target version not found');

  const updatePayload = {
    active_version_id: targetVersionId,
    display_url: targetVersion.display_url,
    thumb_url: targetVersion.thumb_url,
    width: targetVersion.width || photo.width,
    height: targetVersion.height || photo.height,
    aspect_ratio: targetVersion.aspect_ratio || photo.aspectRatio,
    updated_at: serverTimestamp()
  };

  if (photo.is_custom || photo.firestore_id) {
    const docId = photo.firestore_id || photo.id;
    await updateDoc(doc(db, 'custom_photos', docId), updatePayload);
  } else {
    await setDoc(doc(db, 'photo_overrides', photo.id), updatePayload, { merge: true });
  }

  await logEvent(LOG_LEVELS.INFO, 'version', `Switched photo ${photo.id} to version ${targetVersionId}`);

  return targetVersion;
};

/**
 * Permanently delete a photo from the gallery (requires owner confirmation)
 */
export const deletePhotoPermanently = async (photo, user) => {
  if (!db || !isUserOwner(user)) throw new Error('Only the site owner can delete photos');

  await logEvent(LOG_LEVELS.WARN, 'delete', `Deleting photo: ${photo.id}`);

  if (photo.is_custom || photo.firestore_id) {
    const docId = photo.firestore_id || photo.id;
    await deleteDoc(doc(db, 'custom_photos', docId));
  } else {
    await setDoc(doc(db, 'photo_overrides', photo.id), {
      deleted: true,
      deleted_at: serverTimestamp()
    }, { merge: true });
  }

  // Also remove from curation_items so deleted photos do not remain on the exhibition board
  try {
    const cleanId = String(photo.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    await deleteDoc(doc(db, 'curation_items', cleanId));
  } catch (e) {
    console.warn('Could not delete curation_items entry:', e);
  }

  await logEvent(LOG_LEVELS.SUCCESS, 'delete', `Photo deleted successfully: ${photo.id}`);
  return true;
};

/**
 * Update metadata (title, species, descriptions, humor, category, tags, featured)
 * for an existing uploaded or catalog photo
 */
export const updatePhotoMetadata = async (photo, metadata, user) => {
  if (!db || !isUserOwner(user)) throw new Error('Only the site owner can edit photo metadata');

  const tagsList = Array.isArray(metadata.tags)
    ? metadata.tags
    : String(metadata.tags || '').split(',').map(t => t.trim()).filter(Boolean);

  const tagsEnList = Array.isArray(metadata.tags_en)
    ? metadata.tags_en
    : String(metadata.tags_en || '').split(',').map(t => t.trim()).filter(Boolean);

  const updatePayload = {
    title: (metadata.title || '').trim() || photo.title || 'תמונת טבע',
    title_en: (metadata.title_en || '').trim(),
    category: metadata.category || photo.categoryKey || 'wildlife',
    is_featured: Boolean(metadata.is_featured),
    ai: {
      title: (metadata.title || '').trim(),
      title_en: (metadata.title_en || '').trim(),
      species_hebrew: (metadata.species_he || '').trim(),
      species_latin: (metadata.species_la || '').trim(),
      species_en: (metadata.species_en || '').trim(),
      category: metadata.category || photo.categoryKey || 'wildlife',
      description: (metadata.description || '').trim(),
      description_en: (metadata.description_en || '').trim(),
      humorous_description: (metadata.humorous_description || '').trim(),
      humorous_description_en: (metadata.humorous_description_en || '').trim(),
      tags: tagsList,
      tags_en: tagsEnList
    },
    updated_at: serverTimestamp()
  };

  if (photo.is_custom || photo.firestore_id) {
    const docId = photo.firestore_id || photo.id;
    await updateDoc(doc(db, 'custom_photos', docId), updatePayload);
  } else {
    await setDoc(doc(db, 'photo_overrides', photo.id), updatePayload, { merge: true });
  }

  // Sync curation_items if this photo exists on the exhibition board
  try {
    const cleanId = String(photo.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    const curRef = doc(db, 'curation_items', cleanId);
    const curSnap = await getDoc(curRef);
    if (curSnap.exists()) {
      const existingData = curSnap.data().photo_data || {};
      await updateDoc(curRef, {
        photo_data: {
          ...existingData,
          title: updatePayload.title,
          title_en: updatePayload.title_en,
          species_he: updatePayload.ai.species_hebrew,
          species_en: updatePayload.ai.species_en,
          species_la: updatePayload.ai.species_latin,
          category: updatePayload.category,
          humorous_description: updatePayload.ai.humorous_description,
          humorous_description_en: updatePayload.ai.humorous_description_en
        },
        updated_at: serverTimestamp()
      });
    }
  } catch (e) {
    console.warn('Could not sync curation_items metadata:', e);
  }

  await logEvent(LOG_LEVELS.SUCCESS, 'edit', `Updated photo metadata: ${photo.id}`, {
    title: updatePayload.title,
    species: updatePayload.ai.species_hebrew
  });

  return updatePayload;
};

/**
 * Real-time listener for photo overrides (replaced images or deleted photos)
 */
export const subscribeToPhotoOverrides = (callback) => {
  if (!db) {
    callback({});
    return () => {};
  }
  return onSnapshot(collection(db, 'photo_overrides'), (snapshot) => {
    const overrides = {};
    snapshot.forEach((docSnap) => {
      overrides[docSnap.id] = docSnap.data();
    });
    callback(overrides);
  }, (err) => {
    console.warn('photo_overrides listener error:', err);
  });
};

/**
 * Recover original filenames for previously uploaded `custom_photos` using `system_logs`
 */
export const recoverOriginalFilenamesFromLogs = async (user) => {
  if (!db || !isUserOwner(user)) {
    throw new Error('Only the owner can recover original filenames');
  }

  const toMs = (ts, fallbackId) => {
    if (ts && typeof ts.toMillis === 'function') return ts.toMillis();
    if (ts && typeof ts.seconds === 'number') return ts.seconds * 1000;
    const m = String(fallbackId || '').match(/^photo_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_/);
    if (m) {
      return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    }
    return 0;
  };

  // 1. Load all system_logs and sort chronologically in JS
  const logsSnap = await getDocs(collection(db, 'system_logs'));
  const rawLogs = [];
  logsSnap.forEach((d) => {
    rawLogs.push(d.data() || {});
  });
  rawLogs.sort((a, b) => toMs(a.created_at) - toMs(b.created_at));

  const exifLogs = [];
  const saveTimeByPhotoId = new Map();

  for (const data of rawLogs) {
    const msg = String(data.message || '');
    const tsMs = toMs(data.created_at);

    if (data.category === 'exif') {
      let filename = '';
      const parsedMatch = msg.match(/^EXIF parsed successfully from (.+)$/);
      const noExifMatch = msg.match(/^No EXIF metadata found in file: (.+)$/);
      if (parsedMatch) filename = parsedMatch[1].trim();
      else if (noExifMatch) filename = noExifMatch[1].trim();

      if (filename) {
        const det = data.details || {};
        exifLogs.push({
          filename,
          tsMs,
          camera: String(det.camera || ''),
          lens: String(det.lens || ''),
          aperture: String(det.aperture || ''),
          shutter: String(det.shutter || ''),
          iso: String(det.iso || ''),
          used: false
        });
      }
    } else if (data.category === 'firestore' && data.details?.photo_id) {
      saveTimeByPhotoId.set(data.details.photo_id, tsMs);
    }
  }

  // 2. Load all custom_photos
  const customSnap = await getDocs(collection(db, 'custom_photos'));
  const customDocs = [];
  customSnap.forEach((d) => {
    customDocs.push({ docId: d.id, data: d.data() || {} });
  });

  // Sort custom docs chronologically so earlier uploads claim earlier EXIF logs
  customDocs.sort((a, b) => {
    const ta = saveTimeByPhotoId.get(a.data.id) || toMs(a.data.created_at, a.data.id);
    const tb = saveTimeByPhotoId.get(b.data.id) || toMs(b.data.created_at, b.data.id);
    return ta - tb;
  });

  let alreadyHad = 0;
  let recoveredCount = 0;
  let unmatchedCount = 0;
  const recoveredList = [];

  for (const { docId, data } of customDocs) {
    if (data.original_filename) {
      alreadyHad++;
      continue;
    }

    const photoTs = saveTimeByPhotoId.get(data.id) || toMs(data.created_at, data.id);
    const ex = data.exif || {};
    const pCam = String(ex.camera || ex.camera_model || '');
    const pLens = String(ex.lens || ex.lens_model || '');
    const pAp = String(ex.aperture || '');
    const pSh = String(ex.shutter || ex.shutter_speed || ex.shutterSpeed || '');
    const pIso = String(ex.iso || '');

    const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

    // Pass 1: Match unused EXIF log with same EXIF fingerprint prior to save time
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < exifLogs.length; i++) {
      const log = exifLogs[i];
      if (log.used) continue;
      if (photoTs && log.tsMs && (log.tsMs > photoTs + 5000 || photoTs - log.tsMs > MAX_WINDOW_MS)) continue;

      const sameExif =
        (log.camera || pCam) &&
        log.camera === pCam &&
        log.lens === pLens &&
        log.aperture === pAp &&
        log.shutter === pSh &&
        log.iso === pIso;

      if (sameExif) {
        const diff = photoTs && log.tsMs ? Math.abs(photoTs - log.tsMs) : 0;
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
    }

    // Pass 2: Fallback to closest preceding unused EXIF log within 60 minutes
    if (bestIdx === -1 && photoTs) {
      const FALLBACK_WINDOW_MS = 60 * 60 * 1000;
      for (let i = 0; i < exifLogs.length; i++) {
        const log = exifLogs[i];
        if (log.used || !log.tsMs) continue;
        if (log.tsMs <= photoTs + 5000 && photoTs - log.tsMs <= FALLBACK_WINDOW_MS) {
          const diff = photoTs - log.tsMs;
          if (diff < bestDiff) {
            bestDiff = diff;
            bestIdx = i;
          }
        }
      }
    }

    if (bestIdx !== -1) {
      const matched = exifLogs[bestIdx];
      matched.used = true;
      await updateDoc(doc(db, 'custom_photos', docId), {
        original_filename: matched.filename,
        filename: matched.filename
      });
      recoveredCount++;
      recoveredList.push({ id: data.id || docId, filename: matched.filename });
    } else {
      unmatchedCount++;
    }
  }

  return {
    totalCustom: customDocs.length,
    alreadyHad,
    recoveredCount,
    unmatchedCount,
    exifLogsCount: exifLogs.length,
    recoveredList
  };
};
