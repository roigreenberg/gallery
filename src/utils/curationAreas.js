// Shared definitions and helpers for Curation Board areas (Exhibition, Photo Wall, Ofra's Wall)

export const CURATION_AREAS = [
  {
    id: 'exhibition',
    label: 'תערוכה ראשית',
    shortLabel: 'תערוכה',
    emoji: '🖼️',
    backupField: 'exhibition_backup',
    activeBtnClass: 'bg-indigo-600 text-white shadow-lg',
    badgeClass: 'bg-indigo-950/90 text-indigo-300 border-indigo-500/40',
    textClass: 'text-indigo-300',
    speciesBadgeClass: 'bg-indigo-950/75 text-indigo-200 border-indigo-500/40'
  },
  {
    id: 'wall',
    label: 'קיר תמונות',
    shortLabel: 'קיר',
    emoji: '🧱',
    backupField: 'wall_backup',
    activeBtnClass: 'bg-emerald-600 text-white shadow-lg',
    badgeClass: 'bg-emerald-950/90 text-emerald-300 border-emerald-500/40',
    textClass: 'text-emerald-300',
    speciesBadgeClass: 'bg-emerald-950/75 text-emerald-200 border-emerald-500/40'
  },
  {
    id: 'ofra',
    label: 'קיר עפרה',
    shortLabel: 'קיר עפרה',
    emoji: '🎨',
    backupField: 'ofra_backup',
    activeBtnClass: 'bg-cyan-600 text-white shadow-lg',
    badgeClass: 'bg-cyan-950/90 text-cyan-300 border-cyan-500/40',
    textClass: 'text-cyan-300',
    speciesBadgeClass: 'bg-cyan-950/75 text-cyan-200 border-cyan-500/40'
  }
];

export const normalizeArea = (areaId) => {
  return CURATION_AREAS.some(a => a.id === areaId) ? areaId : 'exhibition';
};

export const getAreaMeta = (areaId) => {
  const id = normalizeArea(areaId);
  return CURATION_AREAS.find(a => a.id === id) || CURATION_AREAS[0];
};

export const getOtherAreas = (areaId) => {
  const id = normalizeArea(areaId);
  return CURATION_AREAS.filter(a => a.id !== id);
};

export const getBackupFieldForArea = (areaId) => {
  return getAreaMeta(areaId).backupField;
};

export const isItemBackupForArea = (item, targetArea) => {
  if (!item || item.status !== 'sure' || !targetArea || targetArea === 'all') return false;
  const itemArea = normalizeArea(item.area);
  if (itemArea === targetArea) return false;
  return Boolean(item[getBackupFieldForArea(targetArea)]);
};
